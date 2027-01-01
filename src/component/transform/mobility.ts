/**
 * Transform mobility: which parts of the tree the world-transform pass may
 * skip.
 *
 * Every transform declares a `mobility`:
 *
 * - `'dynamic'`: recomputed every frame, so a direct vector write
 *   (`t.position.x = …`) is picked up.
 * - `'static'`: changes ONLY through the transform's own methods
 *   (`setPosition`, `translate`, `setRotation`, `rotate`, `setScale`,
 *   `scaleBy`, `setMobility`) or a whole-vector assignment through the
 *   component (`t.position = v`). Each of those asks for one recompute. A
 *   direct write to a vector's fields is not seen.
 *
 * The pass (`world.ts`) needs two things from here, both kept on the RAW
 * nexus object like the structure record (`nexus/structure.ts`) -- neither
 * field is in the nexus allowlist, so never read them through a Proxy:
 *
 * - `_transformWork`: this nexus's first transform is dynamic, or some nexus
 *   below it has one. Bubbled upward the way `_hasUpdateWork` is, so the pass
 *   descends only where something is recomputed every frame.
 * - a queue of nexuses whose subtree needs ONE recompute: a static transform
 *   was moved through a method, or a subtree was attached, moved or lost its
 *   transform, so what it inherits changed.
 *
 * Only a nexus's FIRST transform takes part, as everywhere else in the engine.
 */

import type { ComponentData } from '../types';
import { rawOf } from '../types';
import type { NexusT } from '../nexus/data';
import { structureOf } from '../nexus/structure';

export type TransformMobility = 'static' | 'dynamic';

type RawNexus = NexusT & {
  _transformWork?: boolean;
  _transformQueued?: boolean;
};

const queue: RawNexus[] = [];

function asRawNexus(component: ComponentData | null): RawNexus | null {
  if (!component || component.type !== 'nexus') return null;
  return rawOf(component) as unknown as RawNexus;
}

/** Whether the pass must descend into `raw` every frame. `raw` is RAW. */
export function hasTransformWork(raw: NexusT): boolean {
  return (raw as RawNexus)._transformWork === true;
}

/**
 * Asks for one recompute of a nexus's whole subtree on the next
 * world-transform pass. Takes the nexus in either form; anything else is
 * ignored. Cheap to repeat: a nexus is queued once until the pass takes it.
 */
export function queueTransformRecompute(nexus: ComponentData | null): void {
  const raw = asRawNexus(nexus);
  if (raw === null || raw._transformQueued === true) return;
  raw._transformQueued = true;
  queue.push(raw);
}

/**
 * Hands the queued nexuses (raw) to `each` and empties the queue. Anything
 * queued while this runs is kept for the next pass.
 */
export function drainTransformQueue(each: (raw: NexusT) => void): void {
  const count = queue.length;
  if (count === 0) return;
  for (let i = 0; i < count; i++) {
    const raw = queue[i];
    raw._transformQueued = false;
    if (raw._disposed !== true) each(raw);
  }
  // Not `splice`, which returns a new array of what it removed: with moving
  // static transforms this runs every frame.
  const left = queue.length - count;
  for (let i = 0; i < left; i++) queue[i] = queue[count + i];
  queue.length = left;
}

/**
 * Call after a transform's local values were changed by something the pass
 * cannot see for itself. A dynamic transform needs nothing (it is recomputed
 * every frame anyway); a static one gets its one recompute.
 */
export function noteTransformChanged(transform: ComponentData): void {
  const t = rawOf(transform) as ComponentData & {
    mobility?: TransformMobility;
  };
  if (t.mobility === 'static') queueTransformRecompute(t.parent);
}

function computeTransformWork(raw: RawNexus): boolean {
  const structure = structureOf(raw);
  if (structure.transform !== null && structure.transform.mobility !== 'static')
    return true;
  const children = structure.nexuses;
  for (let i = 0; i < children.length; i++) {
    if ((children[i] as RawNexus)._transformWork === true) return true;
  }
  return false;
}

/** Marks `nexus` and its ancestors as having per-frame transform work. */
function bubbleTransformWorkTrue(nexus: ComponentData | null): void {
  let current = asRawNexus(nexus);
  while (current !== null && current._transformWork !== true) {
    current._transformWork = true;
    current = asRawNexus(current.parent);
  }
}

/**
 * Recomputes `nexus`'s flag and walks up while it keeps changing. For when
 * work may have been REMOVED (or a mobility changed either way).
 */
export function recomputeTransformWork(nexus: ComponentData | null): void {
  let current = asRawNexus(nexus);
  while (current !== null) {
    const next = computeTransformWork(current);
    if ((current._transformWork === true) === next) break;
    current._transformWork = next;
    current = asRawNexus(current.parent);
  }
}

/**
 * `component` was just added to `parent` (already in its `components`).
 * Keeps the flags right and queues the recompute its new place calls for.
 */
export function noteTransformAttached(
  parent: NexusT,
  component: ComponentData,
): void {
  if (component.type === 'nexus') {
    if (hasTransformWork(rawOf(component) as unknown as NexusT)) {
      bubbleTransformWorkTrue(parent);
    }
    // Whatever it inherits is new, and a static subtree has never been
    // computed in this place.
    queueTransformRecompute(component);
    return;
  }
  if (component.type !== 'transform') return;
  const rawParent = rawOf(parent);
  // Only the first transform of a nexus counts.
  if (structureOf(rawParent).transform !== rawOf(component)) return;
  if (
    (rawOf(component) as ComponentData & { mobility?: TransformMobility })
      .mobility !== 'static'
  ) {
    bubbleTransformWorkTrue(parent);
  }
  queueTransformRecompute(parent);
}

/**
 * `component` was just removed from `parent` (no longer in its `components`),
 * by a move or a disposal.
 */
export function noteTransformDetached(
  parent: ComponentData | null,
  component: ComponentData,
): void {
  if (component.type === 'nexus') {
    if (hasTransformWork(rawOf(component) as unknown as NexusT)) {
      recomputeTransformWork(parent);
    }
    return;
  }
  if (component.type !== 'transform') return;
  // The nexus may have a different first transform now, or none: what its
  // subtree inherits changed either way.
  recomputeTransformWork(parent);
  queueTransformRecompute(parent);
}

/** A transform's `mobility` was just changed. */
export function noteMobilityChanged(transform: ComponentData): void {
  const parent = rawOf(transform).parent;
  recomputeTransformWork(parent);
  queueTransformRecompute(parent);
}
