/**
 * Per-nexus structure cache.
 *
 * Every per-frame tree walk (update dispatch, world-transform propagation, the
 * on-screen pass and its scene index) needs the same few facts about a nexus:
 * which child is its first transform, which children are nexuses, which can
 * have update work, which are speed-dials, which are sprites. Each walk used
 * to find them by scanning `components` -- and `components` holds Proxies, so
 * every `child.type` read in those scans was a `get` trap. For an entity with
 * a hundred sprite layers that is hundreds of trap reads per frame to learn
 * what was already known the frame before.
 *
 * This module answers those questions from a record built by ONE scan and
 * reused until the nexus changes.
 *
 * ## When a record is rebuilt
 *
 * - `components` was replaced or changed length (checked on every read, so a
 *   push, a removal or a wholesale replacement needs no call here);
 * - `invalidateNexusStructure` was called -- needed when a child's
 *   `_hasUpdateWork` flips, which changes `updaters` without touching the
 *   array (see `bubbleUpdateWorkTrue` / `recomputeAndBubbleUpdateWork`).
 *
 * A same-length in-place swap of `components` entries by outside code is the
 * one change neither catches. Nothing in the engine does that.
 *
 * ## Raw and Proxy
 *
 * The record lives on the RAW nexus object, so always reach it through
 * `rawOf(nexus)`: the field is deliberately not in the nexus allowlist, and a
 * read through the Proxy would be taken for a child-by-name lookup. `transform`,
 * `nexuses` and `speedDials` are raw objects (the walks only read and write
 * plain fields on them). `self`, `transformRef`, `updaters` and the
 * scene-index lists are the same Proxy references the tree holds, because
 * they are handed to component methods and published to other systems.
 */

import type { ComponentData } from '../types';
import { castTo, rawOf } from '../types';
import type { NexusT } from './data';
import type { TransformT } from '../transform/data';
import type { SpriteT } from '../sprite/data';
import type { VisionSourceT } from '../vision-source/data';
import type { VisibilityVolumeT } from '../visibility-volume/data';
import type { CellMapT } from '../cell-map/data';

export interface NexusStructure {
  /** The `components` array this was built from, and its length then. */
  source: ComponentData[];
  length: number;
  /** The nexus itself as the tree holds it: its Proxy. */
  self: NexusT;
  /** The nexus's first transform (raw), or null. */
  transform: TransformT | null;
  /** That same transform as the tree holds it (its Proxy), or null. */
  transformRef: TransformT | null;
  /** Child nexuses (raw), in `components` order. */
  nexuses: NexusT[];
  /**
   * Children that can have update work (`_hasUpdateWork !== false`), nexuses
   * included, as the tree's own Proxy references, in `components` order.
   */
  updaters: ComponentData[];
  /** Speed-dial children (raw). */
  speedDials: ComponentData[];
  /** Sprite children (Proxies), or null when there are none. */
  sprites: SpriteT[] | null;
  /** The same sprites, raw and parallel to `sprites`; null with it. */
  rawSprites: SpriteT[] | null;
  /** Vision-source children (Proxies), or null when there are none. */
  visionSources: VisionSourceT[] | null;
  /** Visibility-volume children (Proxies), or null when there are none. */
  visibilityVolumes: VisibilityVolumeT[] | null;
  /** Cell-map children (Proxies), or null when there are none. */
  cellMaps: CellMapT[] | null;
}

type RawNexus = NexusT & { _structure?: NexusStructure };

// Shared by every record with nothing to list: most nexuses are leaf entities
// with no child nexus, no update work and no speed-dial.
const noNexuses: NexusT[] = [];
const noComponents: ComponentData[] = [];

function build(raw: RawNexus): NexusStructure {
  const comps = raw.components;
  let transform: TransformT | null = null;
  let transformRef: TransformT | null = null;
  let nexuses: NexusT[] | null = null;
  let updaters: ComponentData[] | null = null;
  let speedDials: ComponentData[] | null = null;
  let sprites: SpriteT[] | null = null;
  let rawSprites: SpriteT[] | null = null;
  let visionSources: VisionSourceT[] | null = null;
  let visibilityVolumes: VisibilityVolumeT[] | null = null;
  let cellMaps: CellMapT[] | null = null;

  for (let i = 0; i < comps.length; i++) {
    const child = comps[i];
    const c = rawOf(child);
    if (c._hasUpdateWork !== false) (updaters ??= []).push(child);
    switch (c.type) {
      case 'nexus':
        (nexuses ??= []).push(c as unknown as NexusT);
        break;
      case 'transform':
        if (transform === null) {
          transform = c as unknown as TransformT;
          transformRef = child as unknown as TransformT;
        }
        break;
      case 'speed-dial':
        (speedDials ??= []).push(c);
        break;
      case 'sprite':
        (sprites ??= []).push(child as unknown as SpriteT);
        (rawSprites ??= []).push(c as unknown as SpriteT);
        break;
      case 'vision-source':
        (visionSources ??= []).push(child as unknown as VisionSourceT);
        break;
      case 'visibility-volume':
        (visibilityVolumes ??= []).push(child as unknown as VisibilityVolumeT);
        break;
      case 'cell-map':
        (cellMaps ??= []).push(child as unknown as CellMapT);
        break;
    }
  }

  const structure: NexusStructure = {
    source: comps,
    length: comps.length,
    self: castTo<NexusT>(raw),
    transform,
    transformRef,
    nexuses: nexuses ?? noNexuses,
    updaters: updaters ?? noComponents,
    speedDials: speedDials ?? noComponents,
    sprites,
    rawSprites,
    visionSources,
    visibilityVolumes,
    cellMaps,
  };
  raw._structure = structure;
  return structure;
}

/**
 * The structure record of a nexus, rebuilt if the nexus has changed since it
 * was last built. `raw` MUST be the raw nexus object (`rawOf(nexus)`).
 *
 * The returned record and its arrays are shared and reused: read them, never
 * mutate them. A walk that is iterating one of the arrays when the nexus
 * changes keeps iterating the list as it was; the next read gets a new one.
 */
export function structureOf(raw: NexusT): NexusStructure {
  const s = (raw as RawNexus)._structure;
  const comps = raw.components;
  if (s !== undefined && s.source === comps && s.length === comps.length) {
    return s;
  }
  return build(raw as RawNexus);
}

/**
 * Drops a nexus's record so the next read rebuilds it. Takes the nexus in
 * either form. Only needed for a change `structureOf` cannot see for itself:
 * a child's `_hasUpdateWork` changing.
 */
export function invalidateNexusStructure(nexus: ComponentData | null): void {
  if (!nexus) return;
  (rawOf(nexus) as unknown as RawNexus)._structure = undefined;
}
