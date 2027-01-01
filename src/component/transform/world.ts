/**
 * World-transform propagation.
 *
 * Refreshes transforms' cached world TRS (`worldPosition` / `worldRotation`
 * / `worldScale`) in a top-down pass over the nexus tree, folding each
 * parent's world transform into its descendants. Run once per frame before render
 * (see loop/manager). This replaces per-consumer ancestry walks (which were
 * O(N²) + GC via `getComponentByType`) with one pass that allocates nothing
 * (scalar recursion args, in-place vector writes). Each nexus's transform and
 * child nexuses come from its cached structure record (`nexus/structure.ts`)
 * as raw objects, so it neither scans `components` nor reads anything
 * through a Proxy.
 *
 * Compose rule (matches Transform.composeWorld / colliders):
 *   worldPos   = parentWorldPos + localPos * parentWorldScale
 *   worldScale = parentWorldScale * localScale
 *   worldRot   = parentWorldRot + localRot
 * A nexus with no transform passes the parent's world TRS through unchanged, so a
 * descendant inherits the nearest ancestor transform.
 *
 * ## What is skipped
 *
 * A transform is recomputed when it is `dynamic`, or when anything above it
 * was recomputed this frame. Otherwise it is static and nothing it inherits
 * changed, so its stored world values still hold and are passed down as they
 * are. The walk therefore only descends into a nexus that holds a dynamic
 * transform somewhere below (`hasTransformWork`, see `mobility.ts`) or sits
 * under something recomputed: a static subtree under static ancestors costs
 * one flag read at its root.
 *
 * A static transform under a dynamic ancestor is recomputed every frame --
 * the pass cannot know whether that ancestor moved.
 *
 * One-off changes (a static transform moved through a method, a subtree
 * attached or moved) are queued in `mobility.ts` and recomputed after the
 * main walk, from their nearest ancestor transform's world values, which are
 * current by then.
 */

import type { NexusT } from '../nexus/data';
import { structureOf } from '../nexus/structure';
import { rawOf } from '../types';
import { shouldCheckStaticTransforms } from '../../config';
import type { TransformT } from './data';
import { drainTransformQueue, hasTransformWork } from './mobility';

/** The scene root the pass last ran on: a new one is recomputed whole. */
let lastRoot: NexusT | null = null;

/** Whether this pass records what it computed from, for the static check. */
let recordSeen = false;

type CheckedTransform = TransformT & {
  /** Local TRS the world values were last computed from (check only). */
  _mobilitySeen?: Float64Array;
  /** The static check already reported this transform. */
  _mobilityReported?: boolean;
};

export function updateWorldTransforms(root: NexusT): void {
  const raw = rawOf(root);
  recordSeen = shouldCheckStaticTransforms();

  // A scene seen for the first time has never been computed at all.
  const whole = raw !== lastRoot;
  lastRoot = raw;
  if (whole || hasTransformWork(raw)) {
    propagate(raw, 0, 0, 0, 1, 1, 1, 0, 0, 0, whole);
  }

  drainTransformQueue(recomputeSubtree);

  if (recordSeen) checkStatic(raw);
}

/**
 * Recomputes a queued nexus's subtree from the world values of the nearest
 * transform above it (identity when there is none).
 */
function recomputeSubtree(nexus: NexusT): void {
  let px = 0,
    py = 0,
    pz = 0;
  let sx = 1,
    sy = 1,
    sz = 1;
  let rx = 0,
    ry = 0,
    rz = 0;
  let ancestor = nexus.parent;
  while (ancestor && ancestor.type === 'nexus') {
    const t = structureOf(rawOf(ancestor) as unknown as NexusT).transform;
    if (t !== null) {
      const wp = t.worldPosition;
      const ws = t.worldScale;
      const wr = t.worldRotation;
      px = wp.x;
      py = wp.y;
      pz = wp.z;
      sx = ws.x;
      sy = ws.y;
      sz = ws.z;
      rx = wr.x;
      ry = wr.y;
      rz = wr.z;
      break;
    }
    ancestor = ancestor.parent;
  }
  propagate(nexus, px, py, pz, sx, sy, sz, rx, ry, rz, true);
}

function propagate(
  nexus: NexusT,
  px: number,
  py: number,
  pz: number,
  sx: number,
  sy: number,
  sz: number,
  rx: number,
  ry: number,
  rz: number,
  // Something above was recomputed this frame, so everything here must be.
  changed: boolean,
): void {
  // `nexus` is the raw object. Its own transform (first 'transform' child)
  // and its child nexuses, both raw, from the cached record.
  const structure = structureOf(nexus);
  const t = structure.transform;

  // World TRS to pass to children: this transform composed with the parent's, or
  // the parent's unchanged when this nexus has no transform.
  let wpx = px,
    wpy = py,
    wpz = pz;
  let wsx = sx,
    wsy = sy,
    wsz = sz;
  let wrx = rx,
    wry = ry,
    wrz = rz;

  if (t) {
    const wp = t.worldPosition;
    const ws = t.worldScale;
    const wr = t.worldRotation;
    if (changed || t.mobility !== 'static') {
      const lp = t.position;
      const ls = t.scale;
      const lr = t.rotation;
      wpx = px + lp.x * sx;
      wpy = py + lp.y * sy;
      wpz = pz + lp.z * sz;
      wsx = sx * ls.x;
      wsy = sy * ls.y;
      wsz = sz * ls.z;
      wrx = rx + lr.x;
      wry = ry + lr.y;
      wrz = rz + lr.z;

      wp.x = wpx;
      wp.y = wpy;
      wp.z = wpz;
      ws.x = wsx;
      ws.y = wsy;
      ws.z = wsz;
      wr.x = wrx;
      wr.y = wry;
      wr.z = wrz;
      changed = true;
      if (recordSeen && t.mobility === 'static') rememberSeen(t);
    } else {
      // Static, and nothing it inherits changed: its stored values hold.
      wpx = wp.x;
      wpy = wp.y;
      wpz = wp.z;
      wsx = ws.x;
      wsy = ws.y;
      wsz = ws.z;
      wrx = wr.x;
      wry = wr.y;
      wrz = wr.z;
    }
  }

  const children = structure.nexuses;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (changed || hasTransformWork(child)) {
      propagate(child, wpx, wpy, wpz, wsx, wsy, wsz, wrx, wry, wrz, changed);
    }
  }
}

function rememberSeen(t: CheckedTransform): void {
  const seen = (t._mobilitySeen ??= new Float64Array(9));
  seen[0] = t.position.x;
  seen[1] = t.position.y;
  seen[2] = t.position.z;
  seen[3] = t.rotation.x;
  seen[4] = t.rotation.y;
  seen[5] = t.rotation.z;
  seen[6] = t.scale.x;
  seen[7] = t.scale.y;
  seen[8] = t.scale.z;
}

/**
 * Development check (`checkStaticTransforms`): visits every nexus and reports,
 * once per transform, a static transform whose local values no longer match
 * what its world values were computed from -- that is, one changed by a
 * direct vector write, which a static transform does not pick up.
 */
function checkStatic(nexus: NexusT): void {
  const structure = structureOf(nexus);
  const t = structure.transform as CheckedTransform | null;
  if (t !== null && t.mobility === 'static' && t._mobilityReported !== true) {
    const seen = t._mobilitySeen;
    if (
      seen !== undefined &&
      (seen[0] !== t.position.x ||
        seen[1] !== t.position.y ||
        seen[2] !== t.position.z ||
        seen[3] !== t.rotation.x ||
        seen[4] !== t.rotation.y ||
        seen[5] !== t.rotation.z ||
        seen[6] !== t.scale.x ||
        seen[7] !== t.scale.y ||
        seen[8] !== t.scale.z)
    ) {
      t._mobilityReported = true;
      console.error(
        `[transform] '${t.name}' (in nexus '${nexus.name}') is mobility: ` +
          `'static' but its position, rotation or scale was written ` +
          `directly, so the change is not picked up. Move it with ` +
          `setPosition / translate / setRotation / rotate / setScale / ` +
          `scaleBy, or create it with mobility: 'dynamic'. (This check is ` +
          `the checkStaticTransforms option; it reports each transform once.)`,
      );
    }
  }
  const children = structure.nexuses;
  for (let i = 0; i < children.length; i++) checkStatic(children[i]);
}
