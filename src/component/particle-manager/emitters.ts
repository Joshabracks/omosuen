/**
 * Continuous emitters: what turns an effect's `rate` into particle records,
 * frame after frame.
 *
 * There are two ways to have one, and both run on the code in this module:
 *
 *  - a `particle-emitter` COMPONENT, which follows its nexus's transform and
 *    takes its time from its own `update` -- so a speed-dial slows it and a
 *    paused nexus freezes it, particles included;
 *  - a STATIC EMITTER, a plain record on the manager at a fixed world
 *    position (a torch, a vent, a waterfall), with no nexus, no transform and
 *    no component behind it. Hundreds are cheap. They are saved with the
 *    manager.
 *
 * Every emitter has its own row in the emitter table, and so its own clock.
 * Emitting costs one record write per particle spawned and nothing else: no
 * live particle is ever visited.
 *
 * A leaf module (imports only other leaf modules), so it runs headless.
 */
import type { NormalizedEffect, Vec3 } from './effect';
import { spawnCountForFrame } from './emit';
import type { RateState } from './emit';
import { emitterReach } from './motion';
import { allocateSlab } from './pool';
import {
  advanceEmitterClock,
  allocateEmitter,
  resolveEffect,
  retireEmitter,
  setEmitterFogTracked,
  setEmitterLit,
  setEmitterPosition,
  spawnCentre,
  spawnParticles,
} from './records';
import type { ParticleDrawUnit, ParticleSet } from './records';

/**
 * The longest stretch of time one frame may spawn for. `dt` is uncapped in
 * this engine -- a tab that was in the background returns one very large
 * frame -- and without this that frame would spawn seconds' worth of
 * particles in one go.
 */
export const MAX_SPAWN_WINDOW_MS = 100;

/**
 * `emitting`: spawning (when asked to). `draining`: its `duration` has run
 * out and its last particles are still alive. `finished`: they have died.
 */
export type EmitterPhase = 'emitting' | 'draining' | 'finished';

export interface EmitterRuntime {
  /** This emitter's row in the emitter table. */
  emitterIndex: number;
  effectKey: string;
  /** Records hold positions relative to the emitter, which they follow. */
  local: boolean;
  rate: RateState;
  /** Set once the effect has resolved, if it is a world-layer effect. */
  unit: ParticleDrawUnit | null;
  /** Whether the effect has resolved (and `unit` been decided). */
  resolved: boolean;
  phase: EmitterPhase;
  /** Milliseconds spent emitting in this run. */
  elapsedMs: number;
  /** Milliseconds left until the last particle of a finished run has died. */
  drainMs: number;
  /** The effect's longest lifetime, as last resolved. */
  lingerMs: number;
  /** How far a particle can get from the emitter, as last resolved. */
  reach: number;
}

export function createEmitterRuntime(
  set: ParticleSet,
  effectKey: string,
  local: boolean,
): EmitterRuntime {
  return {
    emitterIndex: allocateEmitter(set),
    effectKey,
    local,
    rate: { carry: 0 },
    unit: null,
    resolved: false,
    phase: 'emitting',
    elapsedMs: 0,
    drainMs: 0,
    lingerMs: 0,
    reach: 0,
  };
}

/**
 * The emitter's effect and its row, or null while the key names nothing
 * (`resolveEffect` warns once). The first success decides the layer: a
 * world-layer effect gets a slab of its own, so it can be sorted against
 * sprites as a unit; if the world region has no room it falls back to the
 * overlay layer, with one warning.
 */
function resolveRuntimeEffect(
  set: ParticleSet,
  runtime: EmitterRuntime,
  position: Vec3,
): { index: number; effect: NormalizedEffect } | null {
  const resolved = resolveEffect(set, runtime.effectKey);
  if (!resolved) return null;
  const effect = resolved.effect;
  runtime.lingerMs = effect.lifetimeMax;
  runtime.reach = emitterReach(effect);
  if (runtime.unit) runtime.unit.reach = runtime.reach;
  // Hidden with its place in the fog, or not: the effect says.
  setEmitterFogTracked(set, runtime.emitterIndex, effect.fog === 'emitter');
  setEmitterLit(set, runtime.emitterIndex, effect.lit);
  if (runtime.resolved) return resolved;
  runtime.resolved = true;

  if (effect.layer === 'world') {
    const slab = allocateSlab(set.pool, effect.maxParticles);
    if (slab) {
      runtime.unit = {
        slab,
        position: { x: position.x, y: position.y, z: position.z },
        reach: runtime.reach,
      };
      set.drawUnits.add(runtime.unit);
    } else if (!set.warned.has('\u0000world-full')) {
      set.warned.add('\u0000world-full');
      console.warn(
        '[particles] the world-layer region of the pool is full; an emitter ' +
          "was drawn in the overlay layer instead. Raise the manager's " +
          '`maxParticles` or `worldShare`.',
      );
    }
  }
  return resolved;
}

export interface EmitterStep {
  /** World position of the emitter this frame. */
  position: Vec3;
  /** Whether it should be spawning. */
  emitting: boolean;
  /**
   * Nothing it spawned could be seen: the clock still runs, so particles
   * already alive age, but no record is written.
   */
  culled: boolean;
  /** Particles per second; null uses the effect's own rate. */
  rate: number | null;
  /** Milliseconds of emitting after which the run ends; 0 = never. */
  durationMs: number;
  /** Centre of the emission cone (unit length); null uses the effect's. */
  direction: Vec3 | null;
  sizeScale: number;
}

const ORIGIN: Vec3 = { x: 0, y: 0, z: 0 };
const centreScratch: Vec3 = { x: 0, y: 0, z: 0 };

/**
 * Advances one emitter by `dtMs` (already scaled by any speed-dial): moves
 * its clock, follows its position, spawns what its rate calls for.
 *
 * Returns true on the one frame its run FINISHES -- its `duration` ran out
 * and the last particle it spawned has since died.
 */
export function stepEmitter(
  set: ParticleSet,
  runtime: EmitterRuntime,
  dtMs: number,
  step: EmitterStep,
): boolean {
  if (!(dtMs > 0)) return false;
  advanceEmitterClock(set, runtime.emitterIndex, dtMs);
  // A `camera-volume` effect spawns around the camera, not around the
  // emitter, and is never off screen. (Meaningless for a local-space emitter,
  // whose particles are placed relative to the emitter itself.)
  const known = resolveEffect(set, runtime.effectKey);
  const follows =
    !runtime.local && !!known && known.effect.spawnShape === 'camera-volume';
  const position = known
    ? spawnCentre(set, known.effect, step.position, centreScratch)
    : step.position;
  const culled = step.culled && !follows;
  setEmitterPosition(set, runtime.emitterIndex, position, runtime.local);
  if (runtime.unit) {
    runtime.unit.position.x = position.x;
    runtime.unit.position.y = position.y;
    runtime.unit.position.z = position.z;
  }

  if (runtime.phase === 'draining') {
    runtime.drainMs -= dtMs;
    if (runtime.drainMs > 0) return false;
    runtime.phase = 'finished';
    return true;
  }
  if (runtime.phase !== 'emitting' || !step.emitting) {
    // Not carried across a pause: resuming must not owe a backlog.
    runtime.rate.carry = 0;
    return false;
  }

  // The part of this frame that falls inside the run.
  let emitMs = dtMs;
  if (step.durationMs > 0) {
    emitMs = Math.min(dtMs, step.durationMs - runtime.elapsedMs);
  }
  runtime.elapsedMs += dtMs;

  // Resolved even when culled, so `reach` is known for the next cull test.
  const resolved =
    emitMs > 0 ? resolveRuntimeEffect(set, runtime, position) : null;
  if (culled) {
    runtime.rate.carry = 0;
  } else if (emitMs > 0) {
    if (resolved) {
      const rate = step.rate ?? resolved.effect.rate;
      const windowMs = Math.min(emitMs, MAX_SPAWN_WINDOW_MS);
      const count = spawnCountForFrame(
        runtime.rate,
        rate,
        windowMs,
        // A whole window's worth, and never fewer than one.
        Math.max(1, Math.ceil((rate * MAX_SPAWN_WINDOW_MS) / 1000)),
      );
      if (count > 0) {
        spawnParticles(set, {
          effect: resolved.effect,
          effectIndex: resolved.index,
          emitterIndex: runtime.emitterIndex,
          slab: runtime.unit ? runtime.unit.slab : null,
          count,
          position: runtime.local ? ORIGIN : position,
          direction: step.direction ?? undefined,
          sizeScale: step.sizeScale,
          // Staggered back over the frame, so a stream has no clumps.
          spreadMs: windowMs,
        });
      }
    }
  }

  if (step.durationMs > 0 && runtime.elapsedMs >= step.durationMs) {
    runtime.phase = 'draining';
    runtime.drainMs = runtime.lingerMs;
    runtime.rate.carry = 0;
  }
  return false;
}

/** Starts the emitter's run over from the beginning. */
export function restartEmitter(runtime: EmitterRuntime): void {
  runtime.phase = 'emitting';
  runtime.elapsedMs = 0;
  runtime.drainMs = 0;
  runtime.rate.carry = 0;
}

/**
 * Spawns `count` particles at once from the emitter, on its clock and in its
 * layer. Returns how many were spawned.
 */
export function burstFromEmitter(
  set: ParticleSet,
  runtime: EmitterRuntime,
  count: number,
  position: Vec3,
  direction: Vec3 | null,
  sizeScale: number,
): number {
  const resolved = resolveRuntimeEffect(set, runtime, position);
  if (!resolved) return 0;
  setEmitterPosition(set, runtime.emitterIndex, position, runtime.local);
  return spawnParticles(set, {
    effect: resolved.effect,
    effectIndex: resolved.index,
    emitterIndex: runtime.emitterIndex,
    slab: runtime.unit ? runtime.unit.slab : null,
    count,
    position: runtime.local ? ORIGIN : position,
    direction: direction ?? undefined,
    sizeScale,
  });
}

/**
 * Lets go of an emitter. Particles it already spawned finish their lives:
 * the set keeps its clock running until the last one has died, then takes
 * back its row and its slab.
 */
export function releaseEmitterRuntime(
  set: ParticleSet,
  runtime: EmitterRuntime,
): void {
  retireEmitter(set, runtime.emitterIndex, runtime.lingerMs, runtime.unit);
  runtime.unit = null;
  runtime.phase = 'finished';
}

/** `direction` as a unit vector, or null when absent or zero-length. */
export function unitDirection(direction: Vec3 | null | undefined): Vec3 | null {
  if (!direction) return null;
  const length = Math.hypot(direction.x, direction.y, direction.z);
  if (!(length > 1e-9)) return null;
  return {
    x: direction.x / length,
    y: direction.y / length,
    z: direction.z / length,
  };
}

// ---------------------------------------------------------------------------
// Static emitters
// ---------------------------------------------------------------------------

/** A static emitter, as saved. Plain and JSON-safe. */
export interface StaticEmitterRecord {
  id: string;
  /** Effect key. */
  effect: string;
  /** World position. */
  position: Vec3;
  /** Whether it is spawning. Default true. */
  enabled: boolean;
  /** Particles per second; null uses the effect's own rate. */
  rate: number | null;
  /**
   * Milliseconds of emitting after which it stops for good and, once its
   * last particle has died, is removed. 0 (default) = until removed.
   */
  duration: number;
  /** Centre of the emission cone; null uses the effect's own. */
  direction: Vec3 | null;
  /** Multiplies every particle's size. Default 1. */
  sizeScale: number;
}

/** What `addEmitter` takes: `effect` and `position`, plus any other field. */
export type StaticEmitterInit = Pick<
  StaticEmitterRecord,
  'effect' | 'position'
> &
  Partial<Omit<StaticEmitterRecord, 'effect' | 'position'>>;

/** What `setEmitter` takes: any field but the id. */
export type StaticEmitterPatch = Partial<Omit<StaticEmitterRecord, 'id'>>;

interface StaticEmitter {
  record: StaticEmitterRecord;
  runtime: EmitterRuntime;
  /** `record.direction` normalized, or null. */
  direction: Vec3 | null;
}

interface StaticEmitterStore {
  emitters: Map<string, StaticEmitter>;
  nextId: number;
}

const stores = new WeakMap<ParticleSet, StaticEmitterStore>();

function storeOf(set: ParticleSet): StaticEmitterStore {
  let store = stores.get(set);
  if (!store) {
    store = { emitters: new Map(), nextId: 1 };
    stores.set(set, store);
  }
  return store;
}

function copyVec(v: Vec3): Vec3 {
  return { x: v.x, y: v.y, z: v.z };
}

function copyRecord(record: StaticEmitterRecord): StaticEmitterRecord {
  return {
    ...record,
    position: copyVec(record.position),
    direction: record.direction ? copyVec(record.direction) : null,
  };
}

function isVec(v: unknown): v is Vec3 {
  if (!v || typeof v !== 'object') return false;
  const c = v as Record<string, unknown>;
  return (
    Number.isFinite(c.x as number) &&
    Number.isFinite(c.y as number) &&
    Number.isFinite(c.z as number)
  );
}

/**
 * Adds a static emitter and returns its id, or null (with a warning) when
 * `init` has no effect key or no position. An `id` that is already taken is
 * replaced by a fresh one.
 */
export function addStaticEmitter(
  set: ParticleSet,
  init: StaticEmitterInit,
): string | null {
  if (!init || typeof init.effect !== 'string' || !isVec(init.position)) {
    console.warn(
      '[particles] addEmitter needs an effect key and a position: ' +
        "{ effect: 'key', position: { x, y, z } }",
    );
    return null;
  }
  const store = storeOf(set);
  let id = typeof init.id === 'string' && init.id ? init.id : '';
  while (!id || store.emitters.has(id)) id = `emitter-${store.nextId++}`;

  const record: StaticEmitterRecord = {
    id,
    effect: init.effect,
    position: copyVec(init.position),
    enabled: init.enabled !== false,
    rate:
      typeof init.rate === 'number' && Number.isFinite(init.rate)
        ? Math.max(0, init.rate)
        : null,
    duration:
      typeof init.duration === 'number' && init.duration > 0
        ? init.duration
        : 0,
    direction: isVec(init.direction) ? copyVec(init.direction) : null,
    sizeScale:
      typeof init.sizeScale === 'number' && Number.isFinite(init.sizeScale)
        ? init.sizeScale
        : 1,
  };
  store.emitters.set(id, {
    record,
    runtime: createEmitterRuntime(set, record.effect, false),
    direction: unitDirection(record.direction),
  });
  return id;
}

/**
 * Changes a static emitter. Returns false when there is no such emitter.
 * Changing `effect` starts a new stream; particles of the old effect finish
 * their lives.
 */
export function setStaticEmitter(
  set: ParticleSet,
  id: string,
  patch: StaticEmitterPatch,
): boolean {
  const entry = storeOf(set).emitters.get(id);
  if (!entry || !patch) return false;
  const record = entry.record;
  if (typeof patch.effect === 'string' && patch.effect !== record.effect) {
    record.effect = patch.effect;
    releaseEmitterRuntime(set, entry.runtime);
    entry.runtime = createEmitterRuntime(set, record.effect, false);
  }
  if (isVec(patch.position)) record.position = copyVec(patch.position);
  if (typeof patch.enabled === 'boolean') record.enabled = patch.enabled;
  if (patch.rate === null) record.rate = null;
  else if (typeof patch.rate === 'number' && Number.isFinite(patch.rate)) {
    record.rate = Math.max(0, patch.rate);
  }
  if (typeof patch.duration === 'number') {
    record.duration = patch.duration > 0 ? patch.duration : 0;
  }
  if (patch.direction === null) record.direction = null;
  else if (isVec(patch.direction)) record.direction = copyVec(patch.direction);
  entry.direction = unitDirection(record.direction);
  if (typeof patch.sizeScale === 'number' && Number.isFinite(patch.sizeScale)) {
    record.sizeScale = patch.sizeScale;
  }
  return true;
}

/**
 * Removes a static emitter. Its live particles finish their lives. Returns
 * false when there is no such emitter.
 */
export function removeStaticEmitter(set: ParticleSet, id: string): boolean {
  const store = storeOf(set);
  const entry = store.emitters.get(id);
  if (!entry) return false;
  releaseEmitterRuntime(set, entry.runtime);
  store.emitters.delete(id);
  return true;
}

/** A copy of a static emitter's record, or null. */
export function getStaticEmitter(
  set: ParticleSet,
  id: string,
): StaticEmitterRecord | null {
  const entry = storeOf(set).emitters.get(id);
  return entry ? copyRecord(entry.record) : null;
}

/** Copies of every static emitter's record, in the order they were added. */
export function listStaticEmitters(set: ParticleSet): StaticEmitterRecord[] {
  const out: StaticEmitterRecord[] = [];
  for (const entry of storeOf(set).emitters.values()) {
    out.push(copyRecord(entry.record));
  }
  return out;
}

export function staticEmitterCount(set: ParticleSet): number {
  return stores.get(set)?.emitters.size ?? 0;
}

/**
 * Tells whether an emitter at a world position, whose particles reach
 * `reach` world units from it, is out of every camera's view.
 */
export type EmitterCullTest = (position: Vec3, reach: number) => boolean;

const stepScratch: EmitterStep = {
  position: ORIGIN,
  emitting: true,
  culled: false,
  rate: null,
  durationMs: 0,
  direction: null,
  sizeScale: 1,
};

/**
 * Advances every static emitter by `dtMs`. One that finishes its `duration`
 * is removed once its last particle has died.
 */
export function stepStaticEmitters(
  set: ParticleSet,
  dtMs: number,
  isCulled: EmitterCullTest | null,
): void {
  const store = stores.get(set);
  if (!store || store.emitters.size === 0) return;
  const step = stepScratch;
  for (const [id, entry] of store.emitters) {
    const record = entry.record;
    const runtime = entry.runtime;
    step.position = record.position;
    step.emitting = record.enabled;
    step.culled =
      record.enabled && isCulled !== null
        ? isCulled(record.position, runtime.reach)
        : false;
    step.rate = record.rate;
    step.durationMs = record.duration;
    step.direction = entry.direction;
    step.sizeScale = record.sizeScale;
    if (stepEmitter(set, runtime, dtMs, step)) {
      // Deleting the current entry during iteration is safe for a Map.
      releaseEmitterRuntime(set, runtime);
      store.emitters.delete(id);
    }
  }
}
