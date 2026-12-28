/**
 * A particle manager's runtime state: its pool, its emitter table, its effect
 * table and what is waiting to be released.
 *
 * Like decals, none of this is component data. It lives at module level in a
 * set keyed by the manager's RAW object -- always
 * `particleSetOf(rawOf(manager))`, since a Proxy is a different key and would
 * silently yield a second, empty set.
 *
 * Three tables, each laid out exactly as the RGBA32F texture the shader reads:
 *
 *  - the particle POOL (pool.ts): one record per particle, written at spawn.
 *  - the EMITTER table: one row per emitter -- its clock, and what the
 *    renderer decides about it each frame (fog visibility, lights). Row 0 is
 *    the manager itself, whose clock bursts run on; every emitter (component
 *    or static, see emitters.ts) has a row of its own.
 *  - the EFFECT table: one packed row per effect in use (effect.ts).
 *
 * EVERY EMITTER HAS ITS OWN CLOCK. A particle's age is `clock - birth` on the
 * clock of the emitter that spawned it, so an emitter under a `speed-dial` or
 * a paused nexus slows or freezes exactly its own particles, with no
 * per-particle work.
 *
 * The emitter row layout is hard-coded again in particle.vert -- change both
 * together.
 *
 * A leaf module (imports only other leaf modules), so it runs headless.
 */
import {
  PARTICLE_EFFECT_FLOATS,
  normalizeEffect,
  packEffect,
  registeredParticleEffect,
} from './effect';
import type { NormalizedEffect, ParticleEffect, Vec3 } from './effect';
import {
  createRng,
  sampleRange,
  sampleSpawnOffset,
  sampleVelocity,
} from './emit';
import type { Rng } from './emit';
import { emitterReach } from './motion';
import {
  allocateSlab,
  createParticlePool,
  freeSlab,
  rebaseEmitterClock,
  spawnOverlayRecord,
  spawnSlabRecord,
} from './pool';
import type { ParticlePool, ParticleRecordInit, ParticleSlab } from './pool';

// ---------------------------------------------------------------------------
// Emitter table
// ---------------------------------------------------------------------------

/** Texels (RGBA32F) per emitter row. */
export const PARTICLE_EMITTER_TEXELS = 4;
export const PARTICLE_EMITTER_FLOATS = PARTICLE_EMITTER_TEXELS * 4;
/**
 * Emitters per row of the emitter texture. A power of two: particle.vert
 * addresses a row with a shift and a mask.
 */
export const PARTICLE_EMITTERS_PER_ROW = 64;

/** Float offsets within an emitter row. */
export const EMITTER_OFFSET_CLOCK = 0; // clock ms
export const EMITTER_OFFSET_FOG = 1; // fog visibility 0..1 (renderer)
export const EMITTER_OFFSET_OPACITY = 2;
export const EMITTER_OFFSET_FLAGS = 3;
export const EMITTER_OFFSET_POSITION = 4; // world x, y, z (local-space emitters)
export const EMITTER_OFFSET_TINT = 8; // r, g, b, a
export const EMITTER_OFFSET_LIGHTS = 12; // four light indices, -1 = none (renderer)

/**
 * Flag bits, stored as one float. particle.vert reads the first; the others
 * are for the renderer only.
 */
/** Records hold positions relative to the emitter, which they follow. */
export const EMITTER_FLAG_LOCAL = 1;
/**
 * The renderer works out this row's fog visibility each frame, at the row's
 * position (an effect with `fog: 'emitter'`).
 */
export const EMITTER_FLAG_FOG = 2;
/**
 * The renderer picks this row's nearest scene lights each frame, at the
 * row's position (an effect with `lit: true`).
 */
export const EMITTER_FLAG_LIT = 4;

/** The manager's own row: the clock for bursts and static emitters. */
export const MANAGER_EMITTER_INDEX = 0;

/**
 * A clock is rebased once it passes this many milliseconds (about 17.5
 * minutes). Float32 still resolves 1/16 ms at this size.
 */
export const CLOCK_REBASE_MS = 1 << 20;

// ---------------------------------------------------------------------------
// The set
// ---------------------------------------------------------------------------

/**
 * A group of world-layer particles drawn together and sorted against sprites
 * as one item: a world emitter, or one world-layer burst.
 */
export interface ParticleDrawUnit {
  slab: ParticleSlab;
  /** World position used as the unit's depth key and culling centre. */
  position: Vec3;
  /** How far its particles can be from `position` (see `emitterReach`). */
  reach: number;
}

interface PendingRelease {
  /** The clock `due` is measured on. */
  emitterIndex: number;
  /** Release once that clock reaches this, in ms. */
  due: number;
  /** A draw unit to remove and whose slab to free. */
  unit: ParticleDrawUnit | null;
  /** Return `emitterIndex`'s row to the free list. */
  freeEmitter: boolean;
  /**
   * The emitter's owner is gone, so nothing advances its clock any more: the
   * set advances it until its last particles have died.
   */
  orphan: boolean;
}

interface EffectSlot {
  index: number;
  effect: NormalizedEffect;
}

export interface ParticleSetOptions {
  /** Total particle records. Default 65536. */
  maxParticles?: number;
  /** Fraction (0-1) of the pool reserved for world-layer emitters. Default 0.5. */
  worldShare?: number;
  /** Seed for spawn randomness. Default: a fixed constant. */
  seed?: number;
}

export interface ParticleSet {
  pool: ParticlePool;

  /** Emitter rows; grows as needed. */
  emitterData: Float32Array;
  /** Rows in use, including freed ones below the high-water mark. */
  emitterCount: number;
  freeEmitters: number[];

  /** Effect rows; grows as needed. */
  effectData: Float32Array;
  /** Rows in use. */
  effectCount: number;
  /** Bumped whenever a row is (re)packed, so a GL context knows to re-upload. */
  effectVersion: number;
  effectSlots: Map<string, EffectSlot>;

  /** This manager's own effects, which take precedence over the registry. */
  localEffects: Map<string, NormalizedEffect>;
  /** Their definitions as given, for saving. */
  localDefinitions: Map<string, ParticleEffect>;

  /**
   * Where the camera is, for `camera-volume` effects; null until the
   * manager's `update` has been told. See `spawnCentre`.
   */
  cameraFocus: Vec3 | null;

  /** World-layer groups the renderer draws and sorts. */
  drawUnits: Set<ParticleDrawUnit>;

  releases: PendingRelease[];
  rng: Rng;
  /** Effect keys already reported missing, so the warning fires once each. */
  warned: Set<string>;
}

const DEFAULT_MAX_PARTICLES = 65536;
const DEFAULT_WORLD_SHARE = 0.5;
const DEFAULT_SEED = 0x9e3779b9;
// A whole number of emitter-texture rows (see PARTICLE_EMITTERS_PER_ROW), and
// growth doubles it, so the table is always uploadable row by row.
const INITIAL_EMITTER_ROWS = PARTICLE_EMITTERS_PER_ROW;
const INITIAL_EFFECT_ROWS = 8;

function initEmitterRow(set: ParticleSet, index: number): void {
  const o = index * PARTICLE_EMITTER_FLOATS;
  const d = set.emitterData;
  // The clock is kept, not reset. Records left behind by the row's last
  // owner are dead only because their end time is behind this clock; a reset
  // to zero would bring every one of them back to life and replay it.
  const clock = d[o + EMITTER_OFFSET_CLOCK];
  d.fill(0, o, o + PARTICLE_EMITTER_FLOATS);
  d[o + EMITTER_OFFSET_CLOCK] = clock;
  d[o + EMITTER_OFFSET_FOG] = 1;
  d[o + EMITTER_OFFSET_OPACITY] = 1;
  d[o + EMITTER_OFFSET_TINT] = 1;
  d[o + EMITTER_OFFSET_TINT + 1] = 1;
  d[o + EMITTER_OFFSET_TINT + 2] = 1;
  d[o + EMITTER_OFFSET_TINT + 3] = 1;
  d[o + EMITTER_OFFSET_LIGHTS] = -1;
  d[o + EMITTER_OFFSET_LIGHTS + 1] = -1;
  d[o + EMITTER_OFFSET_LIGHTS + 2] = -1;
  d[o + EMITTER_OFFSET_LIGHTS + 3] = -1;
}

export function createParticleSet(
  options: ParticleSetOptions = {},
): ParticleSet {
  const maxParticles =
    typeof options.maxParticles === 'number' && options.maxParticles > 0
      ? options.maxParticles
      : DEFAULT_MAX_PARTICLES;
  const worldShare =
    typeof options.worldShare === 'number' &&
    Number.isFinite(options.worldShare)
      ? options.worldShare
      : DEFAULT_WORLD_SHARE;
  const set: ParticleSet = {
    pool: createParticlePool(maxParticles, worldShare),
    emitterData: new Float32Array(
      INITIAL_EMITTER_ROWS * PARTICLE_EMITTER_FLOATS,
    ),
    emitterCount: 1,
    freeEmitters: [],
    effectData: new Float32Array(INITIAL_EFFECT_ROWS * PARTICLE_EFFECT_FLOATS),
    effectCount: 0,
    effectVersion: 0,
    effectSlots: new Map(),
    cameraFocus: null,
    localEffects: new Map(),
    localDefinitions: new Map(),
    drawUnits: new Set(),
    releases: [],
    rng: createRng(
      typeof options.seed === 'number' ? options.seed : DEFAULT_SEED,
    ),
    warned: new Set(),
  };
  initEmitterRow(set, MANAGER_EMITTER_INDEX);
  return set;
}

const sets = new WeakMap<object, ParticleSet>();

/**
 * The particle set belonging to a manager, created on first use. `owner` must
 * be the manager's RAW object (`rawOf(manager)`), never its Proxy.
 * `options` apply only when this call creates the set.
 */
export function particleSetOf(
  owner: object,
  options?: ParticleSetOptions,
): ParticleSet {
  let set = sets.get(owner);
  if (!set) {
    set = createParticleSet(options);
    sets.set(owner, set);
  }
  return set;
}

/** Drops a manager's set (on dispose). */
export function deleteParticleSet(owner: object): void {
  sets.delete(owner);
}

// ---------------------------------------------------------------------------
// Emitters
// ---------------------------------------------------------------------------

/** Takes an emitter row, reset to its defaults with its clock at 0. */
export function allocateEmitter(set: ParticleSet): number {
  let index = set.freeEmitters.pop();
  if (index === undefined) {
    index = set.emitterCount++;
    const needed = set.emitterCount * PARTICLE_EMITTER_FLOATS;
    if (needed > set.emitterData.length) {
      const grown = new Float32Array(set.emitterData.length * 2);
      grown.set(set.emitterData);
      set.emitterData = grown;
    }
  }
  initEmitterRow(set, index);
  return index;
}

/** An emitter's clock, in ms. */
export function emitterClock(set: ParticleSet, index: number): number {
  return set.emitterData[
    index * PARTICLE_EMITTER_FLOATS + EMITTER_OFFSET_CLOCK
  ];
}

/** Advances one emitter's clock by `dtMs` (already scaled by any speed-dial). */
export function advanceEmitterClock(
  set: ParticleSet,
  index: number,
  dtMs: number,
): void {
  if (dtMs > 0) {
    set.emitterData[index * PARTICLE_EMITTER_FLOATS + EMITTER_OFFSET_CLOCK] +=
      dtMs;
  }
}

/** Sets where a local-space emitter is, and whether it is one. */
export function setEmitterPosition(
  set: ParticleSet,
  index: number,
  position: Vec3,
  local: boolean,
): void {
  const o = index * PARTICLE_EMITTER_FLOATS;
  set.emitterData[o + EMITTER_OFFSET_POSITION] = position.x;
  set.emitterData[o + EMITTER_OFFSET_POSITION + 1] = position.y;
  set.emitterData[o + EMITTER_OFFSET_POSITION + 2] = position.z;
  const flags = set.emitterData[o + EMITTER_OFFSET_FLAGS];
  set.emitterData[o + EMITTER_OFFSET_FLAGS] =
    (flags & ~EMITTER_FLAG_LOCAL) | (local ? EMITTER_FLAG_LOCAL : 0);
}

/**
 * Says whether the renderer should fog-test this row at its position (see
 * `EMITTER_FLAG_FOG`). Turning it off leaves the row fully visible.
 */
export function setEmitterFogTracked(
  set: ParticleSet,
  index: number,
  tracked: boolean,
): void {
  const o = index * PARTICLE_EMITTER_FLOATS;
  const flags = set.emitterData[o + EMITTER_OFFSET_FLAGS];
  set.emitterData[o + EMITTER_OFFSET_FLAGS] =
    (flags & ~EMITTER_FLAG_FOG) | (tracked ? EMITTER_FLAG_FOG : 0);
  if (!tracked) set.emitterData[o + EMITTER_OFFSET_FOG] = 1;
}

/** Marks an emitter row as shaded by scene lights, or not. */
export function setEmitterLit(
  set: ParticleSet,
  index: number,
  lit: boolean,
): void {
  const o = index * PARTICLE_EMITTER_FLOATS;
  const flags = set.emitterData[o + EMITTER_OFFSET_FLAGS];
  set.emitterData[o + EMITTER_OFFSET_FLAGS] =
    (flags & ~EMITTER_FLAG_LIT) | (lit ? EMITTER_FLAG_LIT : 0);
  if (!lit) {
    for (let i = 0; i < 4; i++) {
      set.emitterData[o + EMITTER_OFFSET_LIGHTS + i] = -1;
    }
  }
}

/**
 * Gives up an emitter row once its last particle has died, `lingerMs` from
 * now on its own clock. The set keeps that clock running in the meantime
 * (with the manager's `dt`), so particles already in the air finish their
 * lives; `unit`, if any, is removed and its slab freed at the same moment.
 *
 * The row is not reused before then: a particle reads its emitter's clock,
 * and would jump if a new emitter took the row over.
 */
export function retireEmitter(
  set: ParticleSet,
  index: number,
  lingerMs: number,
  unit: ParticleDrawUnit | null,
): void {
  if (index === MANAGER_EMITTER_INDEX) return;
  set.releases.push({
    emitterIndex: index,
    due: emitterClock(set, index) + Math.max(0, lingerMs),
    unit,
    freeEmitter: true,
    orphan: true,
  });
}

// ---------------------------------------------------------------------------
// Effects
// ---------------------------------------------------------------------------

/**
 * Adds, replaces or (with `null`) removes one of this manager's own effects.
 * Particles already alive pick up a replaced effect's new look at once: they
 * hold the effect's row index, not a copy.
 */
export function setLocalEffect(
  set: ParticleSet,
  key: string,
  definition: ParticleEffect | null,
): void {
  if (definition === null) {
    set.localEffects.delete(key);
    set.localDefinitions.delete(key);
    return;
  }
  set.localEffects.set(key, normalizeEffect(definition, `effect "${key}"`));
  set.localDefinitions.set(key, definition);
  set.warned.delete(key);
  // Repack now if the key is in use, so live particles change at once.
  if (set.effectSlots.has(key)) resolveEffect(set, key);
}

/**
 * The effect `key` names -- this manager's own first, then the global
 * registry -- with its row in the effect table, (re)packing the row if the
 * effect is new or was replaced. Returns null, with one warning per key, when
 * there is no such effect.
 */
export function resolveEffect(
  set: ParticleSet,
  key: string,
): { index: number; effect: NormalizedEffect } | null {
  const effect = set.localEffects.get(key) ?? registeredParticleEffect(key);
  if (!effect) {
    if (!set.warned.has(key)) {
      set.warned.add(key);
      console.warn(
        `[particles] effect "${key}" is not registered -- call ` +
          `registerParticleEffect('${key}', {...}) or pass it in the ` +
          "particle-manager's `effects`. Nothing was spawned.",
      );
    }
    return null;
  }

  let slot = set.effectSlots.get(key);
  if (slot && slot.effect === effect) return slot;

  if (!slot) {
    slot = { index: set.effectCount++, effect };
    set.effectSlots.set(key, slot);
    const needed = set.effectCount * PARTICLE_EFFECT_FLOATS;
    if (needed > set.effectData.length) {
      const grown = new Float32Array(set.effectData.length * 2);
      grown.set(set.effectData);
      set.effectData = grown;
    }
  } else {
    slot.effect = effect;
  }
  packEffect(effect, set.effectData, slot.index * PARTICLE_EFFECT_FLOATS);
  set.effectVersion++;
  return slot;
}

// ---------------------------------------------------------------------------
// Spawning
// ---------------------------------------------------------------------------

export interface SpawnOptions {
  /** As returned by `resolveEffect`. */
  effect: NormalizedEffect;
  effectIndex: number;
  /** The emitter whose clock these particles live on. */
  emitterIndex: number;
  /**
   * Where the slab's records go, or null for the shared overlay ring. A
   * world-layer effect needs a slab to be sorted against sprites.
   */
  slab: ParticleSlab | null;
  count: number;
  /**
   * The emitter's position: world space, or the origin `(0, 0, 0)` for a
   * local-space emitter (whose row carries its position).
   */
  position: Vec3;
  /** Centre of the emission cone; defaults to the effect's own. Unit length. */
  direction?: Vec3;
  /** Multiplies every spawned particle's size. Default 1. */
  sizeScale?: number;
  /**
   * Spread birth times back over this many ms. A continuous emitter passes
   * the frame's `dt`, so particles born in one frame are staggered along
   * their path and the stream has no per-frame clumps.
   */
  spreadMs?: number;
  /** Random source; defaults to the set's. */
  rng?: Rng;
}

const offsetScratch: Vec3 = { x: 0, y: 0, z: 0 };
const velocityScratch: Vec3 = { x: 0, y: 0, z: 0 };

/** Tells the set where the camera is (world space), for `camera-volume` effects. */
export function setCameraFocus(set: ParticleSet, focus: Vec3 | null): void {
  if (!focus) {
    set.cameraFocus = null;
    return;
  }
  if (!set.cameraFocus) set.cameraFocus = { x: 0, y: 0, z: 0 };
  set.cameraFocus.x = focus.x;
  set.cameraFocus.y = focus.y;
  set.cameraFocus.z = focus.z;
}

/**
 * The point an emitter of `effect` at `position` spawns around, written to
 * `out`. That is `position` itself, except for a `camera-volume` effect once
 * the camera is known: then it is the camera's X and Z at the emitter's own
 * height, so weather follows the view while falling from a fixed altitude.
 */
export function spawnCentre(
  set: ParticleSet,
  effect: NormalizedEffect,
  position: Vec3,
  out: Vec3,
): Vec3 {
  const focus = effect.spawnShape === 'camera-volume' ? set.cameraFocus : null;
  out.x = focus ? focus.x : position.x;
  out.y = position.y;
  out.z = focus ? focus.z : position.z;
  return out;
}
const burstCentre: Vec3 = { x: 0, y: 0, z: 0 };
const recordScratch: ParticleRecordInit = {
  x: 0,
  y: 0,
  z: 0,
  vx: 0,
  vy: 0,
  vz: 0,
  birth: 0,
  lifetime: 0,
  seed: 0,
  effectIndex: 0,
  emitterIndex: 0,
  sizeScale: 1,
};

/** Writes `count` new particle records. Returns how many were written. */
export function spawnParticles(
  set: ParticleSet,
  options: SpawnOptions,
): number {
  const count = Math.floor(options.count);
  if (count <= 0) return 0;
  const effect = options.effect;
  const rng = options.rng ?? set.rng;
  const direction = options.direction ?? effect.direction;
  const clock = emitterClock(set, options.emitterIndex);
  const spreadMs =
    options.spreadMs && options.spreadMs > 0 ? options.spreadMs : 0;
  const record = recordScratch;
  record.effectIndex = options.effectIndex;
  record.emitterIndex = options.emitterIndex;
  record.sizeScale = options.sizeScale ?? 1;

  for (let i = 0; i < count; i++) {
    sampleSpawnOffset(effect, rng, offsetScratch);
    sampleVelocity(effect, direction, offsetScratch, rng, velocityScratch);
    record.x = options.position.x + offsetScratch.x;
    record.y = options.position.y + offsetScratch.y;
    record.z = options.position.z + offsetScratch.z;
    record.vx = velocityScratch.x;
    record.vy = velocityScratch.y;
    record.vz = velocityScratch.z;
    record.birth = spreadMs > 0 ? clock - rng() * spreadMs : clock;
    record.lifetime = sampleRange(effect.lifetimeMin, effect.lifetimeMax, rng);
    record.seed = rng();
    if (options.slab) spawnSlabRecord(set.pool, options.slab, record);
    else spawnOverlayRecord(set.pool, record);
  }
  return count;
}

export interface BurstOptions {
  /** World position. */
  position: Vec3;
  /** Particles to spawn. Default 16. */
  count?: number;
  /** Centre of the emission cone; defaults to the effect's own. */
  direction?: Vec3;
  /** Multiplies every particle's size. Default 1. */
  sizeScale?: number;
}

const directionScratch: Vec3 = { x: 0, y: 1, z: 0 };

/**
 * Spawns a one-shot group of particles on the manager's clock. Nothing to
 * keep and nothing to clean up: a world-layer burst's slab is released on its
 * own once its longest-lived particle has died.
 *
 * Returns how many particles were spawned (0 for an unknown effect).
 */
export function burstParticles(
  set: ParticleSet,
  effectKey: string,
  options: BurstOptions,
): number {
  const resolved = resolveEffect(set, effectKey);
  if (!resolved) return 0;
  const effect = resolved.effect;
  const count = Math.max(0, Math.floor(options.count ?? 16));
  if (count === 0) return 0;
  const position = spawnCentre(set, effect, options.position, burstCentre);

  let direction: Vec3 | undefined;
  if (options.direction) {
    const d = options.direction;
    const length = Math.hypot(d.x, d.y, d.z);
    if (length > 1e-9) {
      directionScratch.x = d.x / length;
      directionScratch.y = d.y / length;
      directionScratch.z = d.z / length;
      direction = directionScratch;
    }
  }

  let slab: ParticleSlab | null = null;
  let unit: ParticleDrawUnit | null = null;
  if (effect.layer === 'world') {
    slab = allocateSlab(set.pool, count);
    if (slab) {
      unit = {
        slab,
        position: { x: position.x, y: position.y, z: position.z },
        reach: emitterReach(effect),
      };
      set.drawUnits.add(unit);
    } else if (!set.warned.has('\u0000world-full')) {
      // Degrade, don't drop: the burst still appears, over sprites instead
      // of among them.
      set.warned.add('\u0000world-full');
      console.warn(
        '[particles] the world-layer region of the pool is full; a burst ' +
          "was drawn in the overlay layer instead. Raise the manager's " +
          '`maxParticles` or `worldShare`.',
      );
    }
  }

  // A burst hidden with its place in the fog, or shaded by the lights near
  // its place, needs a row of its own to carry that place and the renderer's
  // answers for it; the row is given up, like a retired emitter's, once the
  // last particle has died. Any other burst runs on the manager's row and
  // costs none.
  let emitterIndex = MANAGER_EMITTER_INDEX;
  if (effect.fog === 'emitter' || effect.lit) {
    emitterIndex = allocateEmitter(set);
    setEmitterPosition(set, emitterIndex, position, false);
    setEmitterFogTracked(set, emitterIndex, effect.fog === 'emitter');
    setEmitterLit(set, emitterIndex, effect.lit);
    retireEmitter(set, emitterIndex, effect.lifetimeMax, unit);
  } else if (unit) {
    set.releases.push({
      emitterIndex: MANAGER_EMITTER_INDEX,
      due: emitterClock(set, MANAGER_EMITTER_INDEX) + effect.lifetimeMax,
      unit,
      freeEmitter: false,
      orphan: false,
    });
  }

  return spawnParticles(set, {
    effect,
    effectIndex: resolved.index,
    emitterIndex,
    slab,
    count,
    position,
    direction,
    sizeScale: options.sizeScale,
  });
}

// ---------------------------------------------------------------------------
// Per-frame upkeep
// ---------------------------------------------------------------------------

/**
 * Advances the manager's clock by `dtMs`, keeps retired emitters' clocks
 * running, releases what is due, and rebases any clock that has grown large.
 * Call once per frame from the manager's `update`.
 */
export function advanceParticleSet(set: ParticleSet, dtMs: number): void {
  advanceEmitterClock(set, MANAGER_EMITTER_INDEX, dtMs);

  const releases = set.releases;
  let kept = 0;
  for (let i = 0; i < releases.length; i++) {
    const release = releases[i];
    if (release.orphan) advanceEmitterClock(set, release.emitterIndex, dtMs);
    if (emitterClock(set, release.emitterIndex) < release.due) {
      releases[kept++] = release;
      continue;
    }
    if (release.unit) {
      set.drawUnits.delete(release.unit);
      freeSlab(set.pool, release.unit.slab);
    }
    if (release.freeEmitter) {
      // Cleared now, not at reuse: the renderer fog-tests every flagged row.
      set.emitterData[
        release.emitterIndex * PARTICLE_EMITTER_FLOATS + EMITTER_OFFSET_FLAGS
      ] = 0;
      set.freeEmitters.push(release.emitterIndex);
    }
  }
  releases.length = kept;

  for (let index = 0; index < set.emitterCount; index++) {
    const clock = emitterClock(set, index);
    if (clock < CLOCK_REBASE_MS) continue;
    rebaseEmitterClock(set.pool, index, clock, CLOCK_REBASE_MS);
    set.emitterData[index * PARTICLE_EMITTER_FLOATS + EMITTER_OFFSET_CLOCK] =
      clock - CLOCK_REBASE_MS;
    for (const release of releases) {
      if (release.emitterIndex === index) release.due -= CLOCK_REBASE_MS;
    }
  }
}
