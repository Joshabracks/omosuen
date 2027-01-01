/**
 * Per-frame flat scene index.
 *
 * One scene-wide walk (`transform/on-screen.ts`, loop phase 3.6) visits every
 * nexus and answers "which sprites exist, and what transform / vision-source
 * sits alongside each one". This module lets that one walk publish its
 * findings as flat parallel arrays so consumers don't each repeat the
 * traversal. The walk runs only while the index has a reader.
 *
 * Fog-of-war was the motivating consumer: it used to run three separate
 * recursive `getComponentsByType` walks plus two `getComponentByType` lookups
 * per sprite per frame, all duplicating a traversal that had already happened
 * earlier in the same frame.
 *
 * ## Contract
 *
 * - Entries hold the same PROXY references the scene tree holds, not raw
 *   targets: they are handed to component methods and engine APIs, which
 *   expect what `newComponent` returned. `rawSprites` / `rawTransforms` are
 *   the same sprites and transforms as raw objects, for a consumer's own
 *   per-sprite loop: a read through a Proxy allocates, and a loop over every
 *   sprite in the scene every frame turns that into steady garbage.
 * - A sprite entry exists only if its parent nexus also has a transform --
 *   there is nothing useful a positional consumer can do without one.
 * - Nothing is filtered by `_disposed`, matching `getComponentsByType`'s
 *   semantics. Consumers reading the index on a LATER frame than it was built
 *   must guard on `_disposed` themselves.
 * - Arrays are grown to a high-water mark and never shrunk, so a warmed index
 *   allocates nothing per frame. **Read `count` / `visionSourceCount` /
 *   `cellMapCount`, never `.length`** -- entries past the count are stale
 *   references from a previous, larger frame.
 * - The index is filled only while it has a consumer (`retainSceneIndex`).
 *   Without one every count reads 0.
 */

import type { NexusT } from './nexus/data';
import type { NexusStructure } from './nexus/structure';
import type { TransformT } from './transform/data';
import type { SpriteT } from './sprite/data';
import type { VisionSourceT } from './vision-source/data';
import type { VisibilityVolumeT } from './visibility-volume/data';
import type { CellMapT } from './cell-map/data';

/**
 * The published index. A single mutable object rather than accessor functions
 * so a hot consumer loop reads plain fields off one shape.
 */
export const sceneIndex = {
  /** Number of valid sprite entries. Entries past this are stale. */
  count: 0,
  /** Parent nexus of `sprites[i]`. */
  nexuses: [] as NexusT[],
  /** The nexus's first transform. Never null within `count`. */
  transforms: [] as TransformT[],
  sprites: [] as SpriteT[],
  /** `sprites[i]` as a raw object. Read fields from this one in a loop. */
  rawSprites: [] as SpriteT[],
  /** `transforms[i]` as a raw object. */
  rawTransforms: [] as TransformT[],
  /**
   * Whether `nexuses[i]` also carries a vision-source. Fog-of-war needs this
   * per sprite and it is free to collect during the same component scan.
   */
  selfLit: [] as boolean[],

  /** Number of valid entries in `visionSources`. */
  visionSourceCount: 0,
  visionSources: [] as VisionSourceT[],

  /** Number of valid entries in `visibilityVolumes`. */
  visibilityVolumeCount: 0,
  visibilityVolumes: [] as VisibilityVolumeT[],

  /** Number of valid entries in `cellMaps`. */
  cellMapCount: 0,
  cellMaps: [] as CellMapT[],

  /**
   * Incremented each time the index is rebuilt. Lets a consumer notice it is
   * reading an index built on an earlier frame.
   */
  generation: 0,
};

/**
 * Who reads the index, by component id. The walk that fills it visits every
 * sprite in the scene every frame, so it is only worth running while someone
 * is going to read the result: with no consumer the index is left empty.
 */
const consumers = new Set<number>();

/**
 * Declares a reader of the index. Idempotent, so a consumer may call it every
 * frame from its `update`. The index is filled from the next on-screen pass
 * on, which is the same one-frame lag a consumer's `update` always had.
 */
export function retainSceneIndex(consumerId: number): void {
  consumers.add(consumerId);
}

/** Withdraws a reader. Call from the consumer's `dispose`. */
export function releaseSceneIndex(consumerId: number): void {
  consumers.delete(consumerId);
}

/** Whether anything reads the index this frame. */
export function isSceneIndexWanted(): boolean {
  return consumers.size > 0;
}

/** Resets the counts. Retains the backing arrays for reuse. */
export function beginSceneIndex(): void {
  sceneIndex.count = 0;
  sceneIndex.visionSourceCount = 0;
  sceneIndex.visibilityVolumeCount = 0;
  sceneIndex.cellMapCount = 0;
}

/**
 * Records one sprite and the transform/vision-source alongside it. Assigns by
 * index rather than pushing so a shrinking scene reuses slots instead of
 * repeatedly growing and truncating.
 */
export function addSpriteEntry(
  nexus: NexusT,
  transform: TransformT,
  sprite: SpriteT,
  selfLit: boolean,
  rawTransform: TransformT,
  rawSprite: SpriteT,
): void {
  const i = sceneIndex.count++;
  sceneIndex.nexuses[i] = nexus;
  sceneIndex.transforms[i] = transform;
  sceneIndex.sprites[i] = sprite;
  sceneIndex.rawTransforms[i] = rawTransform;
  sceneIndex.rawSprites[i] = rawSprite;
  sceneIndex.selfLit[i] = selfLit;
}

export function addVisionSourceEntry(source: VisionSourceT): void {
  sceneIndex.visionSources[sceneIndex.visionSourceCount++] = source;
}

export function addVisibilityVolumeEntry(volume: VisibilityVolumeT): void {
  sceneIndex.visibilityVolumes[sceneIndex.visibilityVolumeCount++] = volume;
}

export function addCellMapEntry(cellMap: CellMapT): void {
  sceneIndex.cellMaps[sceneIndex.cellMapCount++] = cellMap;
}

/** Publishes the finished index. Call once, after the walk completes. */
export function endSceneIndex(): void {
  sceneIndex.generation++;
}

/**
 * Publishes one nexus's sprites, vision-sources, visibility-volumes and
 * cell-maps into the index, from the nexus's cached structure record (see
 * `nexus/structure.ts`) -- so a nexus that holds none of them costs a few
 * field reads, and none of it scans `components`.
 *
 * A sprite is recorded only alongside the nexus's first transform.
 *
 * Imports the record's TYPE only, so this module stays free of the component
 * registry (the fog sweep's bare-`tsx` test imports it).
 *
 * @param structure - The nexus's record, `structureOf(rawOf(nexus))`
 */
export function indexNexusComponents(structure: NexusStructure): void {
  const visionSources = structure.visionSources;
  if (visionSources !== null) {
    // Every one of them, matching `getComponentsByType`.
    for (let i = 0; i < visionSources.length; i++) {
      addVisionSourceEntry(visionSources[i]);
    }
  }

  const volumes = structure.visibilityVolumes;
  if (volumes !== null) {
    for (let i = 0; i < volumes.length; i++) {
      addVisibilityVolumeEntry(volumes[i]);
    }
  }

  const cellMaps = structure.cellMaps;
  if (cellMaps !== null) {
    for (let i = 0; i < cellMaps.length; i++) addCellMapEntry(cellMaps[i]);
  }

  const sprites = structure.sprites;
  const rawSprites = structure.rawSprites;
  // The index publishes Proxy references (see the contract above).
  const transform = structure.transformRef;
  const rawTransform = structure.transform;
  if (
    sprites !== null &&
    rawSprites !== null &&
    transform !== null &&
    rawTransform !== null
  ) {
    // `selfLit` only needs to know whether there was at least one
    // vision-source. Deliberately NOT a visibility-volume: a volume declares
    // a region visible, it does not make its own nexus an observer. A sprite
    // sharing the nexus is live only while its ground point is actually
    // inside the box.
    const selfLit = visionSources !== null;
    const nexus = structure.self;
    for (let i = 0; i < sprites.length; i++) {
      addSpriteEntry(
        nexus,
        transform,
        sprites[i],
        selfLit,
        rawTransform,
        rawSprites[i],
      );
    }
  }
}
