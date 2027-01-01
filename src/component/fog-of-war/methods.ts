import {
  ComponentData,
  ComponentMethods,
  castTo,
  newComponent,
  rawOf,
} from '../types';
import { FogOfWarT, FogOfWarStyle } from './data';
import { Vector2D, Vector3D, Vector4D } from '../../math';
import { getActiveScene } from '../../scene';
import {
  releaseSceneIndex,
  retainSceneIndex,
  sceneIndex,
} from '../scene-index';
import type { NexusT } from '../nexus/data';
import type { CellMapT } from '../cell-map/data';
import { CellMap } from '../cell-map/methods';
import type { ExploredState } from '../cell-map/explored-state';
import type {
  PhantomImportOptions,
  PhantomOwnerRef,
  PhantomSnapshot,
  PhantomState,
} from './phantom-state';
import type { DecalMemoryState } from './decal-memory-state';
import { decalSetOf } from '../decal-manager/records';
import {
  captureDecalMemory,
  clearDecalMemory as clearDecalPresentationMemory,
  isDecalLook,
  restoreDecalMemory,
  setDecalObservationPredicate,
} from '../decal-manager/presentation';
import type { DecalLook } from '../decal-manager/presentation';
import type { SpriteT, SpriteOptions } from '../sprite/data';
import { clonePaletteRemap } from '../sprite/palette';
import type { TransformT, TransformOptions } from '../transform/data';
import { noteTransformChanged } from '../transform/mobility';
import type { VisionSourceT } from '../vision-source/data';
import type { VisibilityVolumeT } from '../visibility-volume/data';
import { computeSolidityMap } from '../camera/render/visibility-mask';
import {
  buildShapeGrid,
  createShapeGrid,
} from '../camera/render/visibility-shapes';
import { getVisibilityStats } from '../camera/render/visibility-uniforms';
import type { VisibilityStats } from '../camera/render/visibility-uniforms';
import type { ShapeGrid } from '../camera/render/visibility-shapes';
import {
  advanceFade,
  fogFadeStep,
  isVisibleFrom,
  nearShapes,
  isSamePhantomPlace,
  phantomAlpha,
  phantomIsSpent,
  phantomSupersededBySprite,
  sweepFogOfWar,
} from './sweep';
import type {
  FogSweepIndex,
  ObscuredTransition,
  ResolvedSource,
} from './sweep';
import {
  clearDeferredCells,
  revealObservedCells,
  setCellObservationPredicate,
} from '../cell-map/deferred-presentation';
import { markForDisposal } from '../../loop/dispose';

/**
 * Resolves each source's CURRENT world position from its sibling transform --
 * called fresh every frame regardless of whether `sources` itself came from
 * the scene index, since a source's position (unlike the component list)
 * moves every frame even when nothing was added/removed.
 *
 * `count` is the index's valid-entry count; `sources` is grown to a high-water
 * mark and entries past `count` are stale (see scene-index.ts).
 *
 * Also resolves every enabled visibility-volume into a BOX shape, so volumes
 * join the sprite sweep, phantoms and the observation predicate -- the single
 * definition of "seen" -- rather than being a shader-only overlay.
 *
 * Deliberately UNCAPPED, unlike the render path: a consumer's
 * `maxVisibilityShapes` budget limits only what the shader receives.
 * Exploration has no such limit and must not acquire one -- capping here would
 * stop off-screen actors banking explored terrain, trading a cosmetic problem
 * for a correctness one.
 */
function resolveActiveVisionSources(
  sources: VisionSourceT[],
  count: number,
  volumes: VisibilityVolumeT[],
  volumeCount: number,
  windowOriginLocalCell: { x: number; y: number; z: number },
  cellSize: { x: number; y: number; z: number },
): ResolvedSource[] {
  const resolved: ResolvedSource[] = [];
  for (let i = 0; i < volumeCount; i++) {
    const volume = volumes[i];
    if (volume._disposed === true || !volume.enabled) continue;
    if (!volume.parent || volume.parent.type !== 'nexus') continue;
    const transform = castTo<NexusT>(volume.parent).getComponentByType(
      'transform',
      false,
    ) as TransformT | null;
    if (!transform) continue;
    const pos = transform.worldPosition;
    resolved.push({
      pos: { x: pos.x, y: pos.y, z: pos.z },
      localCell: { x: 0, y: 0, z: 0 },
      outerSq: 0,
      radius: 0,
      fadeWidth: Math.max(0, volume.fadeWidth),
      half: {
        x: Math.max(0, volume.size.x) / 2,
        y: Math.max(0, volume.size.y) / 2,
        z: Math.max(0, volume.size.z) / 2,
      },
    });
  }
  for (let i = 0; i < count; i++) {
    const source = sources[i];
    // The index is a frame old, so an entry can name something disposed since.
    if (source._disposed === true) continue;
    if (!source.enabled) continue;
    if (!source.parent || source.parent.type !== 'nexus') continue;
    const transform = castTo<NexusT>(source.parent).getComponentByType(
      'transform',
      false,
    ) as TransformT | null;
    if (!transform) continue;
    const pos = transform.worldPosition;
    const outer = source.radius + source.fadeWidth;
    resolved.push({
      pos: { x: pos.x, y: pos.y, z: pos.z },
      localCell: {
        x: pos.x / cellSize.x - windowOriginLocalCell.x,
        y: pos.y / cellSize.y - windowOriginLocalCell.y,
        z: pos.z / cellSize.z - windowOriginLocalCell.z,
      },
      outerSq: outer * outer,
      radius: source.radius,
      fadeWidth: source.fadeWidth,
    });
  }
  return resolved;
}

/**
 * One live phantom: a frozen stand-in left where a sprite was last seen.
 *
 * A sprite may own SEVERAL of these at once, and that is load-bearing. A memory
 * stands until vision actually reaches ITS OWN spot -- seeing the unit
 * somewhere else does not retire it -- so a unit that goes dark at A, is seen
 * again at B and goes dark there leaves memories at both. Keying this map by
 * sprite id (one memory per sprite) is what made the second one
 * unrepresentable, and `spawnPhantom` answered that by silently refusing to
 * spawn -- leaving the sprite stuck in `'obscuring'`, which renders as an
 * opaque memory-look sprite at its LIVE position: a ghost that walks. Keyed by
 * phantom nexus id instead, that case is simply a second entry.
 */
interface LivePhantom {
  /** The phantom's own nexus, and the two components hanging off it. */
  nexus: NexusT;
  phantomTransform: TransformT | null;
  phantomSprite: SpriteT | null;
  /**
   * The sprite this stands in for, and its transform. The OWNER's, not the
   * phantom's -- `phantomSupersededBySprite` asks where the real sprite is now.
   */
  // Both null for a phantom restored by `importPhantoms` whose sprite could not
  // be found again: it stands until vision reaches it, then dissolves, and is
  // never "covered".
  ownerSprite: SpriteT | null;
  ownerTransform: TransformT | null;
  /** Base name the phantom's components were created from. */
  label: string;
  /** Where the phantom was frozen -- `phantomSupersededBySprite`'s reference. */
  spawnPos: { x: number; y: number; z: number };
  /** Monotonic spawn order, so the oldest memory can be found (see the cap). */
  seq: number;
  /**
   * Dissolve progress, 0..1, for a phantom with NO sprite standing over it --
   * the spot has been abandoned and the memory is being confirmed empty.
   * Latches once vision reaches it and then runs to completion on a timer,
   * because a distance-driven dissolve stalls or reverses whenever the source
   * stops closing. A covered phantom ignores this and derives its opacity from
   * its owner's presence instead (see `phantomAlpha`).
   */
  dissolve: number;
}

/** Every live phantom, keyed by its OWN nexus id. */
const livePhantoms = new Map<number, LivePhantom>();

/** Phantom nexus id -> the sprite id it stands in for. */
const phantomOwner = new Map<number, number>();

/**
 * Sprite ids with a `spawnPhantom` currently in flight.
 *
 * `spawnPhantom` awaits three `newComponent` calls, so "this sprite is already
 * being handled" needs its own marker -- it used to be encoded as a `null`
 * nexus in `livePhantoms`, which conflated "in flight" with "has a memory" and
 * is what forced the one-memory-per-sprite keying above. Claimed before the
 * first await and released in a `finally`.
 */
const pendingPhantoms = new Set<number>();

/**
 * Upper bound on live memories per sprite; beyond it the OLDEST starts
 * dissolving.
 *
 * A deliberate deviation from "a memory stands until you look at it": a unit
 * patrolling the vision boundary crosses it over and over, and without a cap
 * would accumulate memories without bound. `Infinity` restores strict
 * honest-memory. Note `isSamePhantomPlace` already collapses repeat crossings
 * in ONE spot into a single refreshed memory, so reaching this cap means the
 * sprite really was lost in four distinct places.
 */
const MAX_PHANTOMS_PER_SPRITE = 4;

/** Spawn counter backing `LivePhantom.seq`. */
let phantomSeq = 0;

/**
 * Scratch: sprite ids the sweep just moved into `'obscuring'` this frame.
 *
 * Unlike `newlyObscured` (deliberately a fresh array per frame, since the spawn
 * loop awaits and a shared buffer could be cleared out from under it) this one
 * is safe to reuse -- it is filled and read entirely within the synchronous
 * stretch of `update`, before the first await.
 */
const justObscured = new Set<number>();

/**
 * Phantom nexus ids whose own sprite is currently drawing on top of them, and
 * which must therefore render at CONSTANT memory opacity rather than fading.
 *
 * A phantom is the opaque backdrop its sprite fades back in over; fading both
 * of them leaks the background through the middle of the transition. Reaches
 * the renderer through `phantomFogAlpha`, which folds it into the one opacity
 * number that draw call needs. Refreshed once per sweep rather than recomputed
 * per draw call.
 */
const coveredPhantoms = new Set<number>();

/**
 * Fade-in progress per sprite id, 0..1.
 *
 * ABSENT MEANS 1, not 0. The sweep only walks sprites in the scene index that
 * are tracked and not self-lit; everything else -- untracked sprites, self-lit
 * ones, anything the index has not caught up with -- must render normally. A
 * missing entry defaulting to 0 would hide arbitrary sprites outright, so this
 * fails visible on purpose.
 */
const spritePresence = new Map<number, number>();

/** Fade-in progress for a sprite, 1 when untracked. See `spritePresence`. */
export function spriteFogPresence(spriteId: number | undefined): number {
  if (spriteId === undefined) return 1;
  return spritePresence.get(spriteId) ?? 1;
}

/**
 * Opacity multiplier for a phantom draw, 0..1.
 *
 * A phantom with its own sprite drawing over it holds SOLID at 1 -- it is the
 * backdrop that sprite fades in over, and fading both leaks the background
 * through the middle. See `phantomAlpha`. With no sprite over it, it runs its
 * own dissolve.
 */
export function phantomFogAlpha(phantomNexusId: number): number {
  const entry = livePhantoms.get(phantomNexusId);
  if (!entry) return 1;
  return phantomAlpha(coveredPhantoms.has(phantomNexusId), entry.dissolve);
}

/**
 * Whether this phantom has its own sprite drawing over it this frame -- see
 * `coveredPhantoms`. False for anything fog-of-war isn't tracking, so an
 * unknown phantom simply fades as normal.
 *
 * Read by render-sprites.ts, which feeds a covered phantom a sprite visibility
 * of 0 so the shader's `spriteFogMemory && fogVis >= 1.0` discard cannot fire
 * on it. A covered phantom must stay drawn until its sprite has fully faded in;
 * without this it is discarded outright the moment its spot reaches full
 * vision, which on a fast approach is well before the sprite is opaque.
 */
export function isPhantomCoveredBySprite(phantomNexusId: number): boolean {
  return coveredPhantoms.has(phantomNexusId);
}

/**
 * Advances the fade timers. Run after the sweep, so it reads the `_fowStatus`
 * and `coveredPhantoms` state this frame just produced.
 *
 * `deltaTime` is milliseconds (the loop's own unit). A paused fog-of-war nexus
 * is skipped by the update traversal entirely, so timers freeze with the rest
 * of the simulation rather than running on underneath it.
 */
function advanceFogTimers(index: FogSweepIndex, deltaTimeMs: number): void {
  const step = fogFadeStep(deltaTimeMs);

  const rawSprites = index.rawSprites;
  for (let i = 0; i < index.count; i++) {
    // Raw: a Proxy read allocates (see `FogSweepIndex.rawSprites`).
    const sprite = rawSprites[i];
    const spriteId = sprite.id;
    if (spriteId === undefined || sprite._disposed === true) continue;
    const status = sprite._fowStatus;
    if (status === 'phantom') continue;

    if (status === 'obscured' || status === 'unseen') {
      // Not drawn at all (both are `fogDrawKind` skips), so its next arrival
      // should fade in from nothing. Without `'unseen'` here a never-seen
      // sprite's presence ramps to 1 while it is hidden, and it pops in at full
      // opacity the instant vision first reaches it instead of fading.
      spritePresence.delete(spriteId);
      continue;
    }
    if (sprite.trackedByFog !== true) continue;
    const current = spritePresence.get(spriteId) ?? 0;
    spritePresence.set(spriteId, advanceFade(current, step));
  }

  // A phantom nobody is standing over dissolves on its own clock, but only
  // once vision has actually reached the spot -- and never runs backwards
  // afterwards, which is the reversal this replaced.
  // The per-phantom loops here iterate `values()` and read the phantom's raw
  // nexus: destructuring `[id, entry]` allocates a pair per phantom, and a
  // Proxy read allocates too. Both run every frame.
  for (const entry of livePhantoms.values()) {
    const nexus = rawOf(entry.nexus);
    const phantomId = nexus.id;
    if (nexus._disposed === true || phantomId === undefined) continue;
    if (coveredPhantoms.has(phantomId)) continue;
    if (entry.dissolve <= 0 && !dissolvingPhantoms.has(phantomId)) continue;
    entry.dissolve = advanceFade(entry.dissolve, step);
  }
}

/** Phantom nexus ids whose dissolve has been triggered by vision reaching them. */
const dissolvingPhantoms = new Set<number>();

/**
 * Disposes every phantom whose fade has reached zero -- either its own
 * dissolve completed, or the sprite standing over it finished fading in and
 * has fully replaced it. Both are guaranteed to arrive, which is the point of
 * putting them on a clock.
 */
function disposeFadedPhantoms(): void {
  if (livePhantoms.size === 0) return;
  let faded: number[] | null = null;
  for (const entry of livePhantoms.values()) {
    // Raw reads, and `values()` rather than `[id, entry]` pairs: see
    // `advanceFogTimers`. A phantom's key is its nexus id.
    const nexus = rawOf(entry.nexus);
    const phantomId = nexus.id;
    if (phantomId === undefined) continue;
    // Torn down by something other than us (scene teardown, an external
    // markForDisposal). Reap the bookkeeping here rather than leaving the entry
    // to sit in the map forever -- it is no longer `spawnPhantom`'s job to
    // notice, now that a live phantom never blocks a spawn.
    if (nexus._disposed === true) {
      (faded ??= []).push(phantomId);
      continue;
    }
    // Its sprite now ignores fog (`SpriteT.ignoreFog`) and draws live wherever
    // it is, so a "last seen here" stand-in for it is simply wrong. Dropped at
    // once rather than dissolved: there is nothing to cross-fade with, and
    // waiting for vision to reach the spot could leave it standing forever.
    if (
      entry.ownerSprite !== null &&
      rawOf(entry.ownerSprite).ignoreFog === true
    ) {
      (faded ??= []).push(phantomId);
      continue;
    }
    // Not "alpha reached zero" -- a COVERED phantom now holds solid at 1 and
    // would never qualify. It is spent when the sprite over it is fully opaque.
    const ownerId = phantomOwner.get(phantomId);
    if (
      phantomIsSpent(
        coveredPhantoms.has(phantomId),
        ownerId === undefined ? 1 : spriteFogPresence(ownerId),
        entry.dissolve,
      )
    ) {
      (faded ??= []).push(phantomId);
    }
  }
  if (!faded) return;
  for (const phantomId of faded) {
    const entry = livePhantoms.get(phantomId);
    dissolvingPhantoms.delete(phantomId);
    forgetPhantom(phantomId);
    if (entry && entry.nexus._disposed !== true) markForDisposal(entry.nexus);
  }
}

/**
 * Recomputes `coveredPhantoms`. Run after the sweep, so it sees the
 * `_fowStatus` the sweep just wrote.
 */
function refreshCoveredPhantoms(): void {
  coveredPhantoms.clear();
  if (livePhantoms.size === 0) return;
  for (const entry of livePhantoms.values()) {
    const nexus = rawOf(entry.nexus);
    const phantomId = nexus.id;
    if (nexus._disposed === true || phantomId === undefined) continue;
    if (
      phantomSupersededBySprite(
        entry.ownerSprite ? rawOf(entry.ownerSprite) : null,
        entry.ownerTransform ? rawOf(entry.ownerTransform) : null,
        entry.spawnPos,
      )
    ) {
      coveredPhantoms.add(phantomId);
    }
  }
}

/** Drops one phantom's registry entries. */
function forgetPhantom(phantomId: number): void {
  phantomOwner.delete(phantomId);
  livePhantoms.delete(phantomId);
}

/**
 * Every live phantom currently standing in for `spriteId`, oldest first.
 *
 * Walks `livePhantoms` rather than keeping a third index: a sprite holds at
 * most `MAX_PHANTOMS_PER_SPRITE` memories and this runs only on the
 * `visible -> obscured` edge, not per frame.
 */
function phantomsForSprite(spriteId: number): readonly LivePhantom[] {
  // Most sprites lost from view have no memory standing yet, so nothing is
  // allocated until one is found.
  let found: LivePhantom[] | null = null;
  for (const entry of livePhantoms.values()) {
    const nexus = rawOf(entry.nexus);
    if (nexus._disposed === true || nexus.id === undefined) continue;
    if (phantomOwner.get(nexus.id) === spriteId) (found ??= []).push(entry);
  }
  if (found === null) return noPhantoms;
  if (found.length > 1) found.sort(bySpawnOrder);
  return found;
}

const noPhantoms: readonly LivePhantom[] = [];

function bySpawnOrder(a: LivePhantom, b: LivePhantom): number {
  return a.seq - b.seq;
}

/**
 * Re-freezes a phantom onto its sprite's state RIGHT NOW, and restarts its
 * memory clock.
 *
 * Shared by the tail of a fresh spawn (where everything above it was async, so
 * the sprite has kept moving and animating since the freeze point was taken)
 * and by the same-place refresh (where an existing memory is being reused for a
 * new crossing instead of stacking a second one on top of it).
 */
function freezePhantomTo(
  entry: LivePhantom,
  sprite: SpriteT,
  transform: TransformT,
): void {
  const now = transform.worldPosition;
  const nowScale = transform.worldScale;
  if (entry.phantomTransform) {
    entry.phantomTransform.position = new Vector3D(now.x, now.y, now.z);
    entry.phantomTransform.rotation = new Vector3D(
      0,
      transform.worldRotation.y,
      0,
    );
    entry.phantomTransform.scale = new Vector3D(
      nowScale.x,
      nowScale.y,
      nowScale.z,
    );
    // The phantom's transform is static (it is a frozen stand-in).
    noteTransformChanged(entry.phantomTransform);
  }
  // Animation only ever writes `frame` (see animation-controller), so this is
  // all that can have gone stale visually.
  if (entry.phantomSprite) entry.phantomSprite.frame = { ...sprite.frame };
  entry.spawnPos = { x: now.x, y: now.y, z: now.z };
  entry.dissolve = 0;
  if (entry.nexus.id !== undefined) dissolvingPhantoms.delete(entry.nexus.id);
}

/**
 * Spawns a "phantom" nexus at the scene root: a plain clone of `sprite`'s
 * current visual state plus a transform frozen at its current world
 * position/scale/yaw, marked `_fowStatus = 'phantom'`. This is the ONLY
 * thing that stands in for `sprite` while it's obscured -- `sprite` itself
 * (its nexus, its own update/gameplay logic) is never touched. `_generated`
 * excludes the phantom nexus from scene serialization (see
 * `serializeComponentRecursive`, src/scene/loader.ts).
 *
 * A sprite may hold SEVERAL phantoms at once -- one per place it was last seen
 * before being lost -- since a memory stands until vision reaches its own spot.
 * Two guards keep that from running away: a spawn already in flight for this
 * sprite is a no-op (`pendingPhantoms`), and a freeze point landing on top of an
 * existing memory refreshes that one instead of stacking a second
 * (`isSamePhantomPlace`).
 */
async function spawnPhantom(
  scene: NexusT,
  sprite: SpriteT,
  transform: TransformT,
): Promise<void> {
  const spriteId = sprite.id;
  if (spriteId === undefined) return;
  // The same obscure edge being processed twice -- the in-flight spawn will
  // flip this sprite to 'obscured' when it lands.
  if (pendingPhantoms.has(spriteId)) return;

  const frozenPos = {
    x: transform.worldPosition.x,
    y: transform.worldPosition.y,
    z: transform.worldPosition.z,
  };

  // Lost in a place we already remember losing it: reuse that memory rather
  // than piling a second one on the same spot. Synchronous, so the sprite is
  // handed over on this frame with no `'obscuring'` interval at all.
  const existing = phantomsForSprite(spriteId);
  for (const entry of existing) {
    if (!isSamePhantomPlace(entry.spawnPos, frozenPos)) continue;
    freezePhantomTo(entry, sprite, transform);
    if (sprite._fowStatus === 'obscuring') sprite._fowStatus = 'obscured';
    return;
  }
  // Cap reached: the oldest memory starts dissolving to make room. See
  // MAX_PHANTOMS_PER_SPRITE for why this bound exists at all.
  for (let i = 0; i <= existing.length - MAX_PHANTOMS_PER_SPRITE; i++) {
    const id = existing[i].nexus.id;
    if (id !== undefined) dissolvingPhantoms.add(id);
  }

  // Claim the sprite BEFORE the first await: two obscure edges on consecutive
  // frames would otherwise both get this far while the first spawn is still
  // resolving.
  pendingPhantoms.add(spriteId);
  try {
    await spawnPhantomNexus(scene, sprite, transform, spriteId, frozenPos);
  } finally {
    pendingPhantoms.delete(spriteId);
  }
}

/**
 * The allocating half of `spawnPhantom`, split out so the `pendingPhantoms`
 * claim above can be released in a `finally` no matter how this exits.
 */
async function spawnPhantomNexus(
  scene: NexusT,
  sprite: SpriteT,
  transform: TransformT,
  spriteId: number,
  frozenPos: { x: number; y: number; z: number },
): Promise<void> {
  const phantomNexus = (await newComponent(
    'nexus',
    { name: `${sprite.name}-fow-phantom` },
    scene,
  )) as NexusT | null;
  // Nothing to flip the sprite out of `'obscuring'` with -- the repair pass in
  // `update` will re-report it next frame rather than leaving it drawing the
  // memory look at its live position forever.
  if (!phantomNexus || phantomNexus.id === undefined) return;
  phantomNexus._generated = true;

  const p = transform.worldPosition;
  const s = transform.worldScale;
  const transformOptions: TransformOptions = {
    name: `${sprite.name}-fow-phantom-transform`,
    // A frozen stand-in: it moves only when refrozen (`freezePhantomTo`).
    mobility: 'static',
    position: new Vector3D(p.x, p.y, p.z),
    rotation: new Vector3D(0, transform.worldRotation.y, 0),
    scale: new Vector3D(s.x, s.y, s.z),
  };
  const phantomTransform = (await newComponent(
    'transform',
    transformOptions,
    phantomNexus,
  )) as TransformT | null;

  const spriteOptions: SpriteOptions = {
    name: `${sprite.name}-fow-phantom-sprite`,
    textureMapKeys: { ...sprite.textureMapKeys },
    frame: { ...sprite.frame },
    anchor: new Vector2D(sprite.anchor.x, sprite.anchor.y),
    tint: new Vector4D(
      sprite.tint.x,
      sprite.tint.y,
      sprite.tint.z,
      sprite.tint.w,
    ),
    // Without this an out-of-sight unit's stand-in reverts to the shared
    // sheet's base colours.
    paletteRemap: clonePaletteRemap(sprite.paletteRemap),
    opacity: sprite.opacity,
    showSilhouette: sprite.showSilhouette,
    silhouetteColor: new Vector4D(
      sprite.silhouetteColor.x,
      sprite.silhouetteColor.y,
      sprite.silhouetteColor.z,
      sprite.silhouetteColor.w,
    ),
    renderOrder: sprite.renderOrder,
    emissionIntensity: sprite.emissionIntensity,
    emissionColor: new Vector3D(
      sprite.emissionColor.x,
      sprite.emissionColor.y,
      sprite.emissionColor.z,
    ),
    trackedByFog: false,
    _fowStatus: 'phantom',
  };
  const phantomSprite = (await newComponent(
    'sprite',
    spriteOptions,
    phantomNexus,
  )) as SpriteT | null;

  // THE HANDOVER. Everything above is async, so the source sprite has kept
  // running for a frame or more since it went out of sight -- it may have
  // moved, and it may have animated. Re-sync from its state RIGHT NOW, then
  // hand over, both before returning to the caller.
  //
  // The source sprite has been holding its own memory look this whole time
  // ('obscuring', see SpriteT._fowStatus), so it is still drawing and the two
  // are momentarily identical. Flipping it to 'obscured' here means the
  // phantom appears and the sprite stops on the SAME frame. Setting
  // 'obscured' back in the sweep instead is what left a gap: the sprite
  // vanished immediately and the phantom arrived a frame or more later.
  const entry: LivePhantom = {
    nexus: phantomNexus,
    phantomTransform,
    phantomSprite,
    ownerSprite: sprite,
    ownerTransform: transform,
    label: sprite.name,
    spawnPos: frozenPos,
    seq: phantomSeq++,
    dissolve: 0,
  };
  livePhantoms.set(phantomNexus.id, entry);
  phantomOwner.set(phantomNexus.id, spriteId);

  if (sprite._disposed !== true) freezePhantomTo(entry, sprite, transform);
  // Only ever flip a sprite that is still waiting on this spawn -- if vision
  // returned mid-spawn the sweep will have put it back to 'visible', and
  // hiding it here would blink out a unit the player can see.
  if (sprite._fowStatus === 'obscuring') sprite._fowStatus = 'obscured';
}

/**
 * Window origin as of the last sweep, so a shift can be detected and the
 * deferred-presentation overlay dropped (see the check in `update`).
 */
let lastWindowOrigin: { cx: number; cy: number; cz: number } | null = null;

/**
 * The sweep's own shape bins, over every enabled source and volume (uncapped,
 * and NOT clipped to the window -- exploration and phantoms reach off-window).
 * Lets each sprite test only nearby shapes rather than the whole colony.
 */
const sweepGrid: ShapeGrid = createShapeGrid();

/** Bins are never narrower than this many cells. Matches the renderer's. */
const SWEEP_MIN_BIN_CELLS = 8;

/**
 * Everything the observation predicate needs, snapshotted at the end of each
 * fog update. Terrain writes happen at arbitrary points in the frame (gameplay
 * code, not the render pass), so the predicate cannot recompute vision sources
 * on demand -- it answers from the most recent sweep, which is at most one
 * frame stale. That matches the staleness `_fowStatus` already carries.
 *
 * The solidity mask is deliberately NOT cached here: it is a live view over
 * WASM linear memory that a growth can detach, so the predicate re-fetches it
 * (a cached flag read WASM-side on almost every call) at the moment of use.
 */
let observationContext: {
  sources: ResolvedSource[];
  /** `sources` binned (sweepGrid), rebuilt together with them each update. */
  grid: ShapeGrid;
  cellDims: { x: number; y: number; z: number };
  cellSize: { x: number; y: number; z: number };
  windowOriginLocalCell: { x: number; y: number; z: number };
  /** `FogOfWarT.visionMode`, snapshotted with the rest. */
  useLineOfSight: boolean;
  /** XZ rectangle each shape could reach, flat (see `decalVisionBounds`). */
  shapeBounds: number[];
} | null = null;

/**
 * Where a decal could possibly be observed from right now, for
 * decal-manager/presentation.ts's cheap reject: each shape's XZ reach, padded
 * by a cell because observation is decided per cell, at the cell's centre.
 */
function shapeBoundsOf(
  sources: readonly ResolvedSource[],
  cellSize: { x: number; z: number },
): number[] {
  const out: number[] = [];
  for (const s of sources) {
    const rx = (s.half ? s.half.x : s.radius) + s.fadeWidth + cellSize.x;
    const rz = (s.half ? s.half.z : s.radius) + s.fadeWidth + cellSize.z;
    out.push(s.pos.x - rx, s.pos.z - rz, s.pos.x + rx, s.pos.z + rz);
  }
  return out;
}

/** Null whenever `isWorldPointObservedForDecals` could say yes anywhere. */
function decalVisionBounds(): number[] | null {
  const ctx = observationContext;
  if (!ctx || ctx.sources.length === 0) return null;
  return ctx.shapeBounds;
}

/**
 * "Can the player see this world cell right now?" -- installed into cell-map's
 * deferred-presentation module so a terrain write can decide whether to show
 * itself. Uses `isVisibleFrom`, the same predicate behind the sprite sweep and
 * explored marking, so what counts as seen for terrain, for sprites and for the
 * shader all agree. It used to be a single un-jittered ray -- a genuinely
 * different test, since none of the eight scatter offsets is zero.
 *
 * Fails OPEN (returns true, meaning "visible, don't defer") whenever it cannot
 * answer: no sweep has run yet, or vision is momentarily off. Deferring on a
 * bad answer would hide terrain changes indefinitely; showing them is the safe
 * direction.
 */
function isWorldCellObserved(
  worldX: number,
  worldY: number,
  worldZ: number,
): boolean {
  const ctx = observationContext;
  if (!ctx || ctx.sources.length === 0) return true;

  const { cellSize } = ctx;
  const probe = {
    x: (worldX + 0.5) * cellSize.x,
    y: (worldY + 0.5) * cellSize.y,
    z: (worldZ + 0.5) * cellSize.z,
  };
  return isVisibleFrom(
    probe,
    // Only the shapes binned at this cell -- vision sources AND volumes.
    nearShapes(ctx.grid, ctx.sources, probe),
    computeSolidityMap(),
    ctx.cellDims,
    ctx.windowOriginLocalCell,
    cellSize,
    ctx.useLineOfSight,
  );
}

/**
 * "Can the player see this world point right now?" for decals -- installed
 * into decal-manager/presentation.ts. The same test as `isWorldCellObserved`, on the
 * cell containing the point, so a decal and the terrain it is painted on agree
 * about what counts as seen.
 *
 * It differs in ONE way, on purpose: with no sweep to answer from yet it says
 * "not seen" where the terrain predicate fails open. A terrain write that
 * cannot be answered has to be shown, or it would stay hidden for good. A
 * decal that cannot be answered just waits a frame -- and failing open here
 * would present every decal in a freshly loaded fog scene at once, memory or
 * not, before the first sweep had run. Vision genuinely switched off (a sweep
 * has run, and there are no shapes) still presents: nothing is fogged then.
 */
function isWorldPointObservedForDecals(
  x: number,
  y: number,
  z: number,
): boolean {
  const ctx = observationContext;
  if (!ctx) return false;
  if (ctx.sources.length === 0) return true;
  const { cellSize } = ctx;
  return isWorldCellObserved(
    Math.floor(x / cellSize.x),
    Math.floor(y / cellSize.y),
    Math.floor(z / cellSize.z),
  );
}

/**
 * The cell-map whose explored channel this fog-of-war reads and writes: the
 * first one under the fog component's own scene root (falling back to the
 * active scene), the same "first cell-map" simplification as the sweep.
 *
 * Looked up through the tree rather than `sceneIndex`, which is empty until a
 * frame has run -- and a save is restored right after the scene is built.
 */
function exploredCellMap(fow: FogOfWarT): CellMapT | null {
  const scene = sceneRootOf(fow);
  if (!scene) return null;
  return scene.getComponentByType('cell-map', true) as CellMapT | null;
}

/** The root nexus above the fog component, falling back to the active scene. */
function sceneRootOf(fow: FogOfWarT): NexusT | null {
  let root: ComponentData | null = fow.parent;
  while (root && root.parent) root = root.parent;
  return root && root.type === 'nexus'
    ? castTo<NexusT>(root)
    : getActiveScene();
}

/**
 * The nexus holding `component` and the id/name of it and each ancestor,
 * nearest first -- the part of an owner reference that does not depend on what
 * kind of component is being described.
 */
function ownerNexusPath(component: ComponentData): {
  holder: NexusT;
  nexusIds: number[];
  nexusNames: string[];
} | null {
  const holder = component.parent;
  if (!holder || holder.type !== 'nexus') return null;
  const nexusIds: number[] = [];
  const nexusNames: string[] = [];
  // Stops below the scene root: its id means nothing to a game's own records.
  for (let n: ComponentData | null = holder; n && n.parent; n = n.parent) {
    if (n.id === undefined) return null;
    nexusIds.push(n.id);
    nexusNames.push(n.name);
  }
  return { holder: castTo<NexusT>(holder), nexusIds, nexusNames };
}

/** `component`'s position among the components of its own type on `holder`. */
function indexAmongType(holder: NexusT, component: ComponentData): number {
  let index = 0;
  for (const c of holder.components) {
    if (c.type !== component.type) continue;
    if (c.id === component.id) break;
    index++;
  }
  return index;
}

/** Describes `sprite` so `resolvePhantomOwner` can find it again after a load. */
function phantomOwnerRef(sprite: SpriteT): PhantomOwnerRef | null {
  const path = ownerNexusPath(sprite);
  if (!path) return null;
  return {
    nexusIds: path.nexusIds,
    nexusNames: path.nexusNames,
    spriteName: sprite.name,
    spriteIndex: indexAmongType(path.holder, sprite),
  };
}

/** Every nexus under `scene`, by id. Built once per import. */
function indexNexusesById(scene: NexusT): Map<number, NexusT> {
  const byId = new Map<number, NexusT>();
  const stack: NexusT[] = [scene];
  while (stack.length > 0) {
    const nexus = stack.pop()!;
    if (nexus.id !== undefined) byId.set(nexus.id, nexus);
    for (const c of nexus.components) {
      if (c.type === 'nexus') stack.push(castTo<NexusT>(c));
    }
  }
  return byId;
}

/**
 * The nexus an owner reference points at: find the nearest recorded ancestor
 * that still exists (through `ids` when the scene was rebuilt), then walk back
 * down to the owner's own nexus by name.
 *
 * Names are checked at every step, so a recycled id pointing at some unrelated
 * nexus resolves to nothing rather than to the wrong component.
 */
function resolveOwnerNexus(
  nexusIds: readonly number[],
  nexusNames: readonly string[],
  byId: Map<number, NexusT>,
  ids: ReadonlyMap<number, number> | undefined,
): NexusT | null {
  for (let k = 0; k < nexusIds.length; k++) {
    const savedId = nexusIds[k];
    const liveId = ids ? ids.get(savedId) : savedId;
    if (liveId === undefined) continue;
    let nexus: NexusT | null = byId.get(liveId) ?? null;
    if (!nexus || nexus.name !== nexusNames[k]) continue;
    for (let j = k - 1; j >= 0 && nexus; j--) {
      let child: NexusT | null = null;
      for (const c of nexus.components) {
        if (c.type === 'nexus' && c.name === nexusNames[j]) {
          child = castTo<NexusT>(c);
          break;
        }
      }
      nexus = child;
    }
    if (nexus) return nexus;
  }
  return null;
}

/** The component of `type` on `nexus` at `index` if its name matches, else by name. */
function pickOwned(
  nexus: NexusT,
  type: string,
  index: number,
  name: string,
): ComponentData | null {
  const ofType: ComponentData[] = [];
  for (const c of nexus.components) {
    if (c.type === type) ofType.push(c);
  }
  const byIndex = ofType[index];
  if (byIndex && byIndex.name === name) return byIndex;
  return ofType.find((c) => c.name === name) ?? null;
}

/**
 * The built-in phantom owner lookup: the owner's nexus (see
 * `resolveOwnerNexus`), then the sprite on it by position and name.
 */
function resolvePhantomOwner(
  owner: PhantomOwnerRef,
  byId: Map<number, NexusT>,
  ids: ReadonlyMap<number, number> | undefined,
): SpriteT | null {
  const nexus = resolveOwnerNexus(owner.nexusIds, owner.nexusNames, byId, ids);
  if (!nexus) return null;
  return pickOwned(
    nexus,
    'sprite',
    owner.spriteIndex,
    owner.spriteName,
  ) as unknown as SpriteT | null;
}

/** A nexus's first transform -- the one the scene index pairs its sprites with. */
function firstTransformOf(nexus: NexusT): TransformT | null {
  for (const c of nexus.components) {
    if (c.type === 'transform') return c as unknown as TransformT;
  }
  return null;
}

/** Snapshot of a sprite's look and a world placement, as a phantom would show it. */
function snapshotPhantom(
  look: SpriteT,
  name: string,
  position: { x: number; y: number; z: number },
  rotationY: number,
  scale: { x: number; y: number; z: number },
  owner: PhantomOwnerRef | null,
  dissolve: number,
  dissolving: boolean,
): PhantomSnapshot {
  return {
    owner,
    name,
    position: [position.x, position.y, position.z],
    rotationY,
    scale: [scale.x, scale.y, scale.z],
    dissolve,
    dissolving,
    sprite: {
      textureMapKeys: { ...look.textureMapKeys },
      frame: { ...look.frame },
      anchor: [look.anchor.x, look.anchor.y],
      tint: [look.tint.x, look.tint.y, look.tint.z, look.tint.w],
      paletteRemap: clonePaletteRemap(look.paletteRemap),
      opacity: look.opacity,
      showSilhouette: look.showSilhouette,
      silhouetteColor: [
        look.silhouetteColor.x,
        look.silhouetteColor.y,
        look.silhouetteColor.z,
        look.silhouetteColor.w,
      ],
      renderOrder: look.renderOrder,
      emissionIntensity: look.emissionIntensity,
      emissionColor: [
        look.emissionColor.x,
        look.emissionColor.y,
        look.emissionColor.z,
      ],
    },
  };
}

function isFiniteTuple(value: unknown, length: number): value is number[] {
  return (
    Array.isArray(value) &&
    value.length === length &&
    value.every((v) => typeof v === 'number' && Number.isFinite(v))
  );
}

/** Whether `value` is complete enough to rebuild a phantom from. */
function isPhantomSnapshot(value: unknown): value is PhantomSnapshot {
  if (!value || typeof value !== 'object') return false;
  const snap = value as Partial<PhantomSnapshot>;
  const look = snap.sprite;
  return (
    isFiniteTuple(snap.position, 3) &&
    isFiniteTuple(snap.scale, 3) &&
    typeof snap.rotationY === 'number' &&
    !!look &&
    typeof look === 'object' &&
    !!look.textureMapKeys &&
    !!look.frame &&
    isFiniteTuple(look.anchor, 2) &&
    isFiniteTuple(look.tint, 4) &&
    isFiniteTuple(look.silhouetteColor, 4) &&
    isFiniteTuple(look.emissionColor, 3)
  );
}

function isPhantomOwnerRef(value: unknown): value is PhantomOwnerRef {
  if (!value || typeof value !== 'object') return false;
  const owner = value as Partial<PhantomOwnerRef>;
  return (
    Array.isArray(owner.nexusIds) &&
    Array.isArray(owner.nexusNames) &&
    owner.nexusIds.length === owner.nexusNames.length &&
    typeof owner.spriteName === 'string' &&
    typeof owner.spriteIndex === 'number'
  );
}

/** Rebuilds one phantom from a snapshot and registers it as live. */
async function restorePhantom(
  scene: NexusT,
  snap: PhantomSnapshot,
  ownerSprite: SpriteT | null,
): Promise<boolean> {
  const label = typeof snap.name === 'string' ? snap.name : 'restored';
  const phantomNexus = (await newComponent(
    'nexus',
    { name: `${label}-fow-phantom` },
    scene,
  )) as NexusT | null;
  if (!phantomNexus || phantomNexus.id === undefined) return false;
  phantomNexus._generated = true;

  const [px, py, pz] = snap.position;
  const transformOptions: TransformOptions = {
    name: `${label}-fow-phantom-transform`,
    mobility: 'static',
    position: new Vector3D(px, py, pz),
    rotation: new Vector3D(0, snap.rotationY, 0),
    scale: new Vector3D(snap.scale[0], snap.scale[1], snap.scale[2]),
  };
  const phantomTransform = (await newComponent(
    'transform',
    transformOptions,
    phantomNexus,
  )) as TransformT | null;

  const look = snap.sprite;
  const spriteOptions: SpriteOptions = {
    name: `${label}-fow-phantom-sprite`,
    textureMapKeys: { ...look.textureMapKeys },
    frame: { ...look.frame },
    anchor: new Vector2D(look.anchor[0], look.anchor[1]),
    tint: new Vector4D(look.tint[0], look.tint[1], look.tint[2], look.tint[3]),
    // Validated by the sprite builder, so a hand-edited save cannot smuggle a
    // malformed remap in.
    paletteRemap: look.paletteRemap ?? null,
    opacity: typeof look.opacity === 'number' ? look.opacity : 1,
    showSilhouette: look.showSilhouette === true,
    silhouetteColor: new Vector4D(
      look.silhouetteColor[0],
      look.silhouetteColor[1],
      look.silhouetteColor[2],
      look.silhouetteColor[3],
    ),
    renderOrder: typeof look.renderOrder === 'number' ? look.renderOrder : 0,
    emissionIntensity:
      typeof look.emissionIntensity === 'number' ? look.emissionIntensity : 0,
    emissionColor: new Vector3D(
      look.emissionColor[0],
      look.emissionColor[1],
      look.emissionColor[2],
    ),
    trackedByFog: false,
    _fowStatus: 'phantom',
  };
  const phantomSprite = (await newComponent(
    'sprite',
    spriteOptions,
    phantomNexus,
  )) as SpriteT | null;

  const ownerHolder = ownerSprite?.parent;
  const ownerTransform =
    ownerHolder && ownerHolder.type === 'nexus'
      ? firstTransformOf(castTo<NexusT>(ownerHolder))
      : null;
  // An owner with no transform could never be "standing over" anything, and
  // the sweep never indexes it -- treat it as gone.
  const owner = ownerTransform ? ownerSprite : null;

  const dissolve =
    typeof snap.dissolve === 'number'
      ? Math.max(0, Math.min(1, snap.dissolve))
      : 0;
  livePhantoms.set(phantomNexus.id, {
    nexus: phantomNexus,
    phantomTransform,
    phantomSprite,
    ownerSprite: owner,
    ownerTransform: owner ? ownerTransform : null,
    label,
    spawnPos: { x: px, y: py, z: pz },
    seq: phantomSeq++,
    dissolve,
  });
  if (owner && owner.id !== undefined) {
    phantomOwner.set(phantomNexus.id, owner.id);
  }
  if (snap.dissolving === true || dissolve > 0) {
    dissolvingPhantoms.add(phantomNexus.id);
  }
  return true;
}

/**
 * Methods interface for fog-of-war component.
 * Provides type-safe method signatures for the $ Proxy.
 */
export interface FogOfWarMethods extends ComponentMethods {
  type: 'fog-of-war';
  getMemoryStyle: (fow: FogOfWarT) => FogOfWarStyle;
  setMemoryStyle: (fow: FogOfWarT, style: FogOfWarStyle) => void;
  getNeverViewedStyle: (fow: FogOfWarT) => FogOfWarStyle;
  setNeverViewedStyle: (fow: FogOfWarT, style: FogOfWarStyle) => void;
  getLightInfluence: (fow: FogOfWarT) => number;
  setLightInfluence: (fow: FogOfWarT, lightInfluence: number) => void;
  getNearBufferCells: (fow: FogOfWarT) => number;
  setNearBufferCells: (fow: FogOfWarT, nearBufferCells: number) => void;
  /**
   * Render-side shape accounting for the last rendered frame: the effective
   * `capacity`, how many enabled shapes were `resolved`, how many were
   * `uploaded` to the shader, and how many were `dropped` by a consumer cap or
   * the device limit. `dropped` is always 0 with no cap set.
   */
  getVisionStats: (fow: FogOfWarT) => VisibilityStats;
  /**
   * A JSON-safe snapshot of all explored ground, for a game that saves its own
   * state instead of serializing the scene. `null` when the scene has no
   * cell-map. Terrain memory only: phantoms are not included and rebuild
   * themselves as vision returns.
   */
  exportExplored: (fow: FogOfWarT) => ExploredState | null;
  /**
   * Restores a snapshot from `exportExplored`, merging with anything already
   * explored (`clearExplored` first to replace). Callable as soon as the
   * scene's cell-map exists; ground outside the loaded window is restored as
   * the window reaches it.
   */
  importExplored: (fow: FogOfWarT, state: ExploredState) => void;
  /** Forgets all explored ground. */
  clearExplored: (fow: FogOfWarT) => void;
  /**
   * A JSON-safe snapshot of every phantom -- the frozen stand-ins left where
   * tracked sprites were last seen -- oldest first. Together with
   * `exportExplored` this is the whole of fog-of-war's persistent state. A
   * sprite caught mid-handover (out of sight, phantom not yet attached) is
   * included as the phantom it is about to become.
   */
  exportPhantoms: (fow: FogOfWarT) => PhantomState;
  /**
   * Rebuilds the phantoms in `state` and reconnects each to the sprite it
   * stands in for. Call it AFTER the scene's sprites exist; resolves to the
   * number restored.
   *
   * A rebuilt scene has new engine ids, so pass `{ ids }` (saved nexus id ->
   * current nexus id; any ancestor of the sprite will do) or `{ resolveOwner }`.
   * A phantom whose sprite cannot be found is still restored: it stands until
   * vision reaches it, then dissolves. Adds to any phantoms already present
   * (`clearPhantoms` first to replace).
   */
  importPhantoms: (
    fow: FogOfWarT,
    state: PhantomState,
    options?: PhantomImportOptions,
  ) => Promise<number>;
  /** Removes every phantom at once, without a dissolve. */
  clearPhantoms: (fow: FogOfWarT) => void;
  /**
   * A JSON-safe snapshot of decal memory: the decals the player still
   * remembers where they no longer are, and the decals currently drawn as
   * something other than their real state (changed, or added, out of sight).
   * With `exportExplored` and `exportPhantoms` this completes fog-of-war's
   * persistent state.
   */
  exportDecalMemory: (fow: FogOfWarT) => DecalMemoryState;
  /**
   * Restores a snapshot from `exportDecalMemory`, REPLACING current decal
   * memory. Call it AFTER the scene's decals exist. Every tracked decal the
   * snapshot does not name is taken as already seen and shows its current
   * state; returns how many held looks were reconnected to a decal.
   *
   * Held looks find their decal by its id in the decal-manager, so no id map
   * is needed -- only that a rebuilt scene gives its decals the ids they had.
   * A held look whose decal cannot be found is kept as a memory at that spot.
   *
   * Without this (or `clearDecalMemory`), a freshly built fog scene shows no
   * decal until the player first sees its spot.
   */
  importDecalMemory: (fow: FogOfWarT, state: DecalMemoryState) => number;
  /**
   * Forgets all decal memory: every decal shows its current state from the
   * next frame, seen or not. Also how a map that starts pre-explored makes
   * its decals known from the outset.
   */
  clearDecalMemory: (fow: FogOfWarT) => void;
  update: (component: ComponentData, deltaTime: number) => void;
  dispose: (component: ComponentData) => void;
}

/**
 * Static methods object for fog-of-war component.
 * Provides accessors for scene-wide fog-of-war styling.
 *
 * @example
 * ```typescript
 * const fogOfWar = await newComponent("fog-of-war", { name: "Fog Of War" });
 *
 * FogOfWar.setLightInfluence(fogOfWar, 0.5);
 * const influence = FogOfWar.getLightInfluence(fogOfWar);
 *
 * // Or use via $ Proxy
 * $.setLightInfluence(fogOfWar, 0.5);
 * ```
 */
export const FogOfWar: FogOfWarMethods = {
  type: 'fog-of-war',

  /**
   * Gets the style applied to cells that have been seen before but are
   * not currently visible.
   */
  getMemoryStyle: (fow: FogOfWarT): FogOfWarStyle => {
    return fow.fadedStyle;
  },

  /**
   * Sets the style applied to cells that have been seen before but are
   * not currently visible.
   */
  setMemoryStyle: (fow: FogOfWarT, style: FogOfWarStyle): void => {
    fow.fadedStyle = style;
  },

  /**
   * Gets the style applied to cells that have never been visible.
   */
  getNeverViewedStyle: (fow: FogOfWarT): FogOfWarStyle => {
    return fow.hiddenStyle;
  },

  /**
   * Sets the style applied to cells that have never been visible.
   */
  setNeverViewedStyle: (fow: FogOfWarT, style: FogOfWarStyle): void => {
    fow.hiddenStyle = style;
  },

  /**
   * Gets how much active light sources influence memory/never-viewed cells.
   */
  getLightInfluence: (fow: FogOfWarT): number => {
    return fow.lightInfluence;
  },

  /**
   * Sets how much active light sources influence memory/never-viewed cells.
   */
  setLightInfluence: (fow: FogOfWarT, lightInfluence: number): void => {
    fow.lightInfluence = lightInfluence;
  },

  /**
   * Gets `nearBufferCells`.
   *
   * @deprecated No longer has any effect. It tuned the near/far terrain-memory
   * LOD, which tiered how much detail a flat per-material colour snapshot
   * carried. Remembered terrain is now the real geometry, deferred rather
   * than repainted (see cell-map/deferred-presentation.ts), so there are no
   * tiers left to tune. Retained so existing scenes and saves still load.
   */
  getNearBufferCells: (fow: FogOfWarT): number => {
    return fow.nearBufferCells;
  },

  /**
   * Sets `nearBufferCells`.
   *
   * @deprecated No longer has any effect. It tuned the near/far terrain-memory
   * LOD, which tiered how much detail a flat per-material colour snapshot
   * carried. Remembered terrain is now the real geometry, deferred rather
   * than repainted (see cell-map/deferred-presentation.ts), so there are no
   * tiers left to tune. Retained so existing scenes and saves still load.
   */
  setNearBufferCells: (fow: FogOfWarT, nearBufferCells: number): void => {
    fow.nearBufferCells = nearBufferCells;
  },

  getVisionStats: (_fow: FogOfWarT): VisibilityStats => {
    return getVisibilityStats();
  },

  exportExplored: (fow: FogOfWarT): ExploredState | null => {
    const cellMap = exploredCellMap(fow);
    return cellMap ? CellMap.exportExploredState(cellMap) : null;
  },

  importExplored: (fow: FogOfWarT, state: ExploredState): void => {
    const cellMap = exploredCellMap(fow);
    if (!cellMap) {
      console.warn(
        `[fog-of-war] importExplored: no cell-map in the scene; nothing restored`,
      );
      return;
    }
    CellMap.importExploredState(cellMap, state);
  },

  clearExplored: (fow: FogOfWarT): void => {
    const cellMap = exploredCellMap(fow);
    if (cellMap) CellMap.clearExploredState(cellMap);
  },

  exportPhantoms: (_fow: FogOfWarT): PhantomState => {
    const entries = [...livePhantoms.entries()]
      .filter(([, e]) => e.nexus._disposed !== true)
      .sort((a, b) => a[1].seq - b[1].seq);
    const phantoms: PhantomSnapshot[] = [];
    for (const [phantomId, entry] of entries) {
      const look = entry.phantomSprite;
      const at = entry.phantomTransform;
      if (!look || !at) continue;
      const owner = entry.ownerSprite;
      phantoms.push(
        snapshotPhantom(
          look,
          entry.label,
          at.position,
          at.rotation.y,
          at.scale,
          owner && owner._disposed !== true ? phantomOwnerRef(owner) : null,
          entry.dissolve,
          dissolvingPhantoms.has(phantomId),
        ),
      );
    }
    // Mid-handover: out of sight, still drawing its own memory look while the
    // phantom spawn lands. Saved now, that memory would otherwise be lost.
    const index = sceneIndex;
    for (let i = 0; i < index.count; i++) {
      const sprite = index.sprites[i];
      if (sprite._disposed === true || sprite._fowStatus !== 'obscuring') {
        continue;
      }
      const transform = index.transforms[i];
      phantoms.push(
        snapshotPhantom(
          sprite,
          sprite.name,
          transform.worldPosition,
          transform.worldRotation.y,
          transform.worldScale,
          phantomOwnerRef(sprite),
          0,
          false,
        ),
      );
    }
    return { version: 1, phantoms };
  },

  importPhantoms: async (
    fow: FogOfWarT,
    state: PhantomState,
    options?: PhantomImportOptions,
  ): Promise<number> => {
    const scene = sceneRootOf(fow);
    if (
      !scene ||
      !state ||
      state.version !== 1 ||
      !Array.isArray(state.phantoms)
    ) {
      console.warn(
        `[fog-of-war] importPhantoms: not a phantom-state snapshot; ignored`,
      );
      return 0;
    }
    const byId = options?.resolveOwner ? null : indexNexusesById(scene);
    let restored = 0;
    let malformed = 0;
    for (const snap of state.phantoms) {
      if (!isPhantomSnapshot(snap)) {
        malformed++;
        continue;
      }
      let owner: SpriteT | null = null;
      if (isPhantomOwnerRef(snap.owner)) {
        const found = byId
          ? resolvePhantomOwner(snap.owner, byId, options?.ids)
          : (options!.resolveOwner!(snap.owner) as ComponentData | null);
        if (found && found.type === 'sprite' && found._disposed !== true) {
          owner = found as unknown as SpriteT;
        }
      }
      if (await restorePhantom(scene, snap, owner)) restored++;
    }
    if (malformed > 0) {
      console.warn(
        `[fog-of-war] importPhantoms: ${malformed} malformed phantom${malformed === 1 ? '' : 's'} skipped`,
      );
    }
    return restored;
  },

  clearPhantoms: (_fow: FogOfWarT): void => {
    for (const entry of livePhantoms.values()) {
      if (entry.nexus._disposed !== true) markForDisposal(entry.nexus);
    }
    livePhantoms.clear();
    phantomOwner.clear();
    coveredPhantoms.clear();
    dissolvingPhantoms.clear();
  },

  exportDecalMemory: (_fow: FogOfWarT): DecalMemoryState => {
    const capture = captureDecalMemory();
    return { version: 1, ghosts: capture.ghosts, held: capture.held };
  },

  importDecalMemory: (fow: FogOfWarT, state: DecalMemoryState): number => {
    const scene = sceneRootOf(fow);
    if (
      !scene ||
      !state ||
      state.version !== 1 ||
      !Array.isArray(state.ghosts) ||
      !Array.isArray(state.held)
    ) {
      console.warn(
        `[fog-of-war] importDecalMemory: not a decal-memory snapshot; ignored`,
      );
      return 0;
    }
    const sets = scene
      .getComponentsByType('decal-manager', true)
      .filter((m: ComponentData) => m._disposed !== true)
      .map((m: ComponentData) => decalSetOf(rawOf(m)));
    const ghosts: DecalLook[] = state.ghosts.filter(isDecalLook);
    let malformed = state.ghosts.length - ghosts.length;
    const held = new Map<string, DecalLook | null>();
    for (const entry of state.held) {
      const look = entry ? entry.look : undefined;
      if (
        !entry ||
        typeof entry.id !== 'string' ||
        !(look === null || isDecalLook(look))
      ) {
        malformed++;
        continue;
      }
      held.set(entry.id, look);
    }
    if (malformed > 0) {
      console.warn(
        `[fog-of-war] importDecalMemory: ${malformed} malformed entr${malformed === 1 ? 'y' : 'ies'} skipped`,
      );
    }
    return restoreDecalMemory(rawOf(scene), sets, held, ghosts);
  },

  clearDecalMemory: (fow: FogOfWarT): void => {
    const scene = sceneRootOf(fow);
    if (scene) clearDecalPresentationMemory(rawOf(scene));
  },

  /**
   * The actual fog-of-war driver, once per frame: resolves every active
   * vision source, then walks every `trackedByFog` sprite in the scene and
   * transitions its `_fowStatus` between 'visible'/'obscured', spawning a
   * phantom stand-in on the visible->obscured edge and disposing a phantom
   * once vision returns to its own (frozen) position. See `SpriteT`'s
   * `_fowStatus`/`trackedByFog` doc comments and `spawnPhantom` above for
   * the full design -- notably, this never touches the real tracked
   * sprite's own nexus/pause state, only its `_fowStatus` field, so its
   * own update/gameplay logic is completely unaffected by fog-of-war.
   *
   * Async (fire-and-forget from `traverseAndUpdate`'s point of view, which
   * never awaits `update()`): `newComponent` is itself async, so a phantom
   * spawned this frame finishes attaching over the next microtask/frame,
   * not synchronously within this call -- an imperceptible one-frame delay,
   * consistent with this engine's existing frame-budgeted init elsewhere.
   */
  update: (component: ComponentData, deltaTime: number): void => {
    // One switch drives the sweep, the observation predicate and the shader
    // alike (see FogOfWarT.visionMode). Reading it per frame rather than
    // caching it keeps a mid-session change live.
    const fow = component as FogOfWarT;
    const useLineOfSight = fow.visionMode !== 'distance';

    // `memory: 'none'` keeps no history at all, so there is nothing here to
    // run: no sweep, no `_fowStatus` transitions, no phantoms. Fog still
    // FILTERS sprites -- that is entirely the shader's doing, off the same
    // vision-source uniforms -- it just does not remember them.
    //
    // Bailing BEFORE the predicate install matters: a deferred terrain write
    // would otherwise wait on an observation answer nothing in this mode is
    // maintaining. `render-sprites.ts`'s `spriteFogManagesSprites` mirrors this
    // exact condition, and the two must stay in step -- a renderer that skips
    // `'unseen'` sprites while nothing advances them off `'unseen'` is what
    // made every sprite in a vision-source-only scene disappear.
    if (fow.memory === 'none') {
      if (fow.id !== undefined) releaseSceneIndex(fow.id);
      setCellObservationPredicate(null);
      setDecalObservationPredicate(null);
      observationContext = null;
      return;
    }

    // The sweep below reads the shared scene index, which is filled only
    // while it has a reader. Idempotent; released in `dispose`.
    if (fow.id !== undefined) retainSceneIndex(fow.id);

    // Installed here rather than at module load so a scene with no
    // fog-of-war component never defers terrain writes. Idempotent, and
    // cleared in `dispose` below.
    setCellObservationPredicate(isWorldCellObserved);
    // Decals follow the same rule as terrain: a change out of sight waits for
    // the player to look (decal-manager/presentation.ts).
    setDecalObservationPredicate(
      isWorldPointObservedForDecals,
      decalVisionBounds,
    );

    void (async () => {
      const scene = getActiveScene();
      if (!scene) return;

      // Everything this sweep needs about "which components exist" comes from
      // the shared scene index, published by the on-screen pass's walk of the
      // tree (scene-index.ts). That walk runs at loop phase 3.6 and this runs
      // at phase 2, so the index in hand was built LAST frame -- the same
      // staleness `transform.worldPosition` already has here, since world
      // transforms are refreshed at phase 3.5. Entries are guarded on
      // `_disposed` where it matters rather than filtered up front.
      //
      // This replaced three recursive `getComponentsByType` walks plus two
      // `getComponentByType` lookups per sprite per frame, all of which
      // re-derived what that one walk had already established. The gather
      // cache they sat behind was also self-defeating: spawning or disposing
      // a phantom bumps the `sprite` renderable version, so every frame with
      // a visibility transition forced a full scene re-walk on the next one.
      const index = sceneIndex;

      // Same "assume the first cell-map" simplification already used by
      // render-cell-maps.ts/render-sprites.ts throughout the fog-of-war
      // feature -- a scene with multiple cell-maps tests sprite visibility
      // against only the first one's solidity/window data.
      const originCellMap = index.cellMapCount > 0 ? index.cellMaps[0] : null;
      const windowOrigin = originCellMap?.window.origin;
      if (!originCellMap || !windowOrigin) return;

      const cellDims = originCellMap.mapSize;
      const cellSize = originCellMap.cellSize;
      const windowOriginLocalCell = {
        x: windowOrigin.cx * originCellMap.chunkSize.x,
        y: windowOrigin.cy * originCellMap.chunkSize.y,
        z: windowOrigin.cz * originCellMap.chunkSize.z,
      };

      const sources = resolveActiveVisionSources(
        index.visionSources,
        index.visionSourceCount,
        index.visibilityVolumes,
        index.visibilityVolumeCount,
        windowOriginLocalCell,
        cellSize,
      );
      buildShapeGrid(
        sweepGrid,
        sources,
        sources.length,
        SWEEP_MIN_BIN_CELLS * Math.max(cellSize.x, cellSize.z),
        Math.max(cellSize.x, cellSize.z),
        null,
      );
      // No enabled shape -- vision source OR visibility volume -- means fog is
      // inactive for this frame. A volume alone keeps it active, matching the
      // renderer's `u_visNumShapes > 0` and render-sprites' gate.
      // render-cell-maps.ts gates its own solidity work on the same condition
      // (`fogActive`/`needSolidity`). Bail BEFORE computeSolidityMap() rather
      // than after, and leave every `_fowStatus` untouched: running the sweep
      // with zero sources would mark every visible sprite obscured at once and
      // spawn a phantom for each, which is not what "vision is momentarily
      // off" should mean.
      if (sources.length === 0) return;

      // A window shift leaves every retained cell in its toroidal slot but
      // evicts the rest, and an evicted cell's slot is later reused by a
      // different world cell -- a surviving overlay entry would then paint
      // remembered terrain onto that unrelated cell. Dropping the whole
      // overlay on a shift is the documented limitation: revisiting a
      // long-abandoned area shows its current state rather than your memory
      // of it.
      if (
        lastWindowOrigin === null ||
        lastWindowOrigin.cx !== windowOrigin.cx ||
        lastWindowOrigin.cy !== windowOrigin.cy ||
        lastWindowOrigin.cz !== windowOrigin.cz
      ) {
        lastWindowOrigin = {
          cx: windowOrigin.cx,
          cy: windowOrigin.cy,
          cz: windowOrigin.cz,
        };
        clearDeferredCells(originCellMap);
      }

      // Publish what the observation predicate answers from, before anything
      // can write terrain this frame.
      observationContext = {
        sources,
        grid: sweepGrid,
        cellDims,
        cellSize,
        windowOriginLocalCell,
        useLineOfSight,
        shapeBounds: shapeBoundsOf(sources, cellSize),
      };

      // Held only for the synchronous loop below -- see the phantom-spawn note
      // after it.
      const mask = computeSolidityMap();

      // `'visible' -> obscured` transitions found this pass. Collected rather
      // than acted on inline because spawning a phantom is async, and `mask` is
      // a view straight over WASM linear memory that the next solidity_run()
      // rewrites and a WASM memory growth can DETACH (see visibility-mask.ts:
      // "consume it before the next call"). Awaiting mid-loop would resume with
      // a possibly-detached view, where every `mask[i]` reads `undefined`,
      // `undefined > 127` is false, so every cell looks non-solid and every
      // remaining sprite reads as visible -- occlusion silently failing open.
      //
      // Deliberately a fresh array per frame, not a reused module-level one:
      // the spawn loop below awaits, so a shared buffer could be cleared by
      // the NEXT frame's sweep while this one is still draining it.
      const newlyObscured: ObscuredTransition[] = [];
      const revealedPhantoms: NexusT[] = [];

      sweepFogOfWar(
        index,
        sources,
        mask,
        cellDims,
        windowOriginLocalCell,
        cellSize,
        newlyObscured,
        revealedPhantoms,
        useLineOfSight,
        sweepGrid,
      );

      // REPAIR. An `'obscuring'` sprite is one waiting on a spawn to flip it to
      // `'obscured'`; with no spawn in flight, nothing ever will. Until this
      // pass existed that was terminal, and a terminal `'obscuring'` draws the
      // memory look at the sprite's LIVE position at full opacity -- a ghost
      // that walks around, indistinguishable from a correct memory except that
      // it moves. Re-report it so the spawn is simply retried next frame.
      //
      // The refusal that used to cause this is gone (a live phantom no longer
      // blocks a second one), so this is a net for the remaining ways a spawn
      // can be lost: `newComponent` returning null, an id-less sprite, a scene
      // swapped out mid-spawn.
      //
      // Sprites the sweep itself just moved into `'obscuring'` are already in
      // `newlyObscured` and must not be queued twice.
      justObscured.clear();
      for (let i = 0; i < newlyObscured.length; i++) {
        const id = newlyObscured[i].sprite.id;
        if (id !== undefined) justObscured.add(id);
      }
      for (let i = 0; i < index.count; i++) {
        // Raw for the reads (see `FogSweepIndex.rawSprites`); what is queued
        // for the spawn is the Proxy pair.
        const s = index.rawSprites[i];
        if (s._disposed === true || s._fowStatus !== 'obscuring') continue;
        const id = s.id;
        if (id === undefined) continue;
        if (pendingPhantoms.has(id) || justObscured.has(id)) continue;
        // Opted out of fog, or gained a vision-source, while it was waiting on
        // its spawn. The sweep guards on both before it ever obscures anything;
        // finishing the handover now would hide a sprite fog no longer governs
        // (untracked), or leave a phantom drawing alongside one that renders
        // live regardless of status (self-lit). Fail visible instead, the same
        // direction `spritePresence` and `isWorldCellObserved` fail.
        if (
          s.trackedByFog !== true ||
          s.ignoreFog === true ||
          index.selfLit[i]
        ) {
          s._fowStatus = 'visible';
          continue;
        }
        newlyObscured.push({
          sprite: index.sprites[i],
          transform: index.transforms[i],
        });
      }

      // Safe to act on while `mask` is still live: `markForDisposal` only sets
      // a flag and queues an id, it never awaits.
      // Vision has reached these phantoms. That STARTS their dissolve; it
      // does not end them. Disposal is by the fade reaching zero below, so a
      // phantom only half-seen still finishes disappearing instead of fading
      // back in when the source turns away.
      for (let i = 0; i < revealedPhantoms.length; i++) {
        const id = revealedPhantoms[i].id;
        if (id !== undefined) dissolvingPhantoms.add(id);
      }
      // Reads `_fowStatus` as the sweep just left it, so a sprite that started
      // fading back in this pass has its phantom pinned opaque for the draw
      // that follows -- which is what its fade-in is composited over.
      refreshCoveredPhantoms();
      advanceFogTimers(index, deltaTime);
      disposeFadedPhantoms();

      // Past this point `mask` is DEAD -- `revealObservedCells` writes to WASM
      // (clearing overlay entries), and a memory growth there can detach the
      // view. Nothing below may read it. Same discipline as the phantom spawns
      // further down, and the same silent fail-open if it is broken: a
      // detached view reads `undefined`, `undefined > 127` is false, so every
      // cell looks non-solid and everything reads as visible.
      //
      // Terrain hidden while unobserved that the player can now see: drop the
      // overlay entry and dirty the chunk so the normal remesh path catches up.
      revealObservedCells(originCellMap);

      // Past this point `mask` is dead -- nothing below may read it. Spawning
      // after the loop also keeps the whole sweep in one synchronous run
      // instead of suspending it once per transition.
      for (const { sprite, transform } of newlyObscured) {
        await spawnPhantom(scene, sprite, transform);
      }
    })();
  },

  /**
   * Disposes the fog-of-war component.
   * Marks the component as disposed.
   *
   * @param component - The component to dispose
   */
  dispose: (component: ComponentData): void => {
    const fow = component as FogOfWarT;
    fow._disposed = true;
    if (fow.id !== undefined) releaseSceneIndex(fow.id);
    // Stop deferring terrain writes, and reveal anything currently hidden --
    // with fog gone there is nothing to hide it from, and leaving the overlay
    // in place would freeze that terrain's appearance permanently.
    setCellObservationPredicate(null);
    clearDeferredCells();
    // Decal memory needs no explicit drop here: with the fog component gone
    // the renderer stops tracking, and the next sync presents every decal as
    // it is and discards the ghosts.
    setDecalObservationPredicate(null);
    observationContext = null;
    lastWindowOrigin = null;
    // Phantoms themselves are ordinary scene nexuses and are torn down with
    // the scene; only this bookkeeping is ours to clear. ALL of it -- these are
    // module-level maps that otherwise outlive the scene, and a stale
    // `spritePresence` entry in particular would hand a later sprite that
    // reuses the id a presence of 1 and skip its fade-in.
    livePhantoms.clear();
    phantomOwner.clear();
    pendingPhantoms.clear();
    coveredPhantoms.clear();
    dissolvingPhantoms.clear();
    spritePresence.clear();
    justObscured.clear();
  },
};
