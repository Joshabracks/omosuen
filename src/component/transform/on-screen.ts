/**
 * On-screen signal.
 *
 * Answers "is this world position visible to AT LEAST ONE camera" (an OR
 * across cameras), not "is this visible to a specific camera". It is asked,
 * not maintained: `transform.isOnScreen()` (`isTransformOnScreen` here) tests
 * one transform when called and remembers the answer until the cameras are
 * next resolved, so the cost follows the number of callers, not the number
 * of nexuses in the scene.
 *
 * `updateOnScreenFlags` runs once per frame right after
 * `updateWorldTransforms` (see loop/manager), so every `worldPosition` --
 * including every camera's own -- is already fresh. It resolves the cameras
 * the tests are made against, and walks the tree only to fill the shared
 * scene index, and only while that has a reader. This is deliberately not
 * reused by the render path, which needs exact per-camera precision instead.
 *
 * Reuses the axonometric projection math already built for click/hover
 * picking (camera/screen-pick) rather than inventing new geometry.
 */

import type { NexusT } from '../nexus/data';
import { Nexus } from '../nexus/methods';
import type { TransformT } from './data';
import type { CameraT } from '../camera/data';
import { resolveProjection, worldToScreen } from '../camera/screen-pick/ray';
import type { ProjectionParams } from '../camera/screen-pick/ray';
import {
  beginSceneIndex,
  endSceneIndex,
  indexNexusComponents,
  isSceneIndexWanted,
} from '../scene-index';
import { structureOf } from '../nexus/structure';
import { rawOf } from '../types';

/**
 * Screen-pixel padding applied to each viewport edge before testing. A world
 * position (a sprite's anchor point, not its bounds) can sit just outside the
 * viewport while the sprite itself still has visible pixels on-screen. A
 * tunable starting default, not derived from real asset-size data — mirrors
 * render-cell-maps.ts's `frustumPadding` precedent.
 */
const EDGE_PAD_PX = 128;

// Reused per-camera projection-params scratch, mirroring render-sprites.ts's
// parallel-scratch-array idiom: filled by index, grown only to the
// high-water camera count, no per-frame allocation once warmed.
const camParams: ProjectionParams[] = [];
let activeCameraCount = 0;

// Reused single scratch point for worldToScreen's output, avoiding one
// allocation per transform per camera.
const screenPoint = { x: 0, y: 0 };

function newProjectionParamsSlot(): ProjectionParams {
  return {
    viewportWidth: 0,
    viewportHeight: 0,
    zoom: 1,
    projScale: 1,
    sinA: 0.5,
    heightScale: 1,
    cosYaw: 1,
    sinYaw: 0,
    camIsoX: 0,
    camIsoY: 0,
    degenerate: false,
  };
}

/**
 * Resolves every camera in the scene into `camParams`/`activeCameraCount`.
 * A camera is skipped for this frame (not an error) if `resolveProjection`
 * can't resolve it yet -- e.g. not wired into a viewport, or its sibling
 * transform/parent nexus isn't set up. `resolveProjection` already checks
 * everything relevant to whether its projection is usable this frame; there
 * is no separate `_initialized` gate needed on top of it.
 */
function resolveActiveCameras(root: NexusT): void {
  const cameras = Nexus.getComponentsByType(root, 'camera', true) as CameraT[];
  activeCameraCount = 0;
  for (let i = 0; i < cameras.length; i++) {
    if (camParams.length <= activeCameraCount) {
      camParams.push(newProjectionParamsSlot());
    }
    if (resolveProjection(cameras[i], camParams[activeCameraCount])) {
      if (activeCameraCount === 0) {
        // resolveProjection succeeded, so the camera has a parent nexus with
        // a transform beside it.
        const transform = Nexus.getComponentByType(
          cameras[i].parent as unknown as NexusT,
          'transform',
          false,
        ) as TransformT | null;
        if (transform) {
          const p = transform.worldPosition;
          firstCameraPosition.x = p.x;
          firstCameraPosition.y = p.y;
          firstCameraPosition.z = p.z;
        }
      }
      activeCameraCount++;
    }
  }
}

const firstCameraPosition = { x: 0, y: 0, z: 0 };

/**
 * World position of the scene's first usable camera as of the last
 * `updateOnScreenFlags`, or null while no camera has resolved. Read-only:
 * the object is reused.
 */
export function primaryCameraPosition(): {
  x: number;
  y: number;
  z: number;
} | null {
  return activeCameraCount > 0 ? firstCameraPosition : null;
}

/**
 * Counts camera resolutions (one per frame). An answer remembered on a
 * transform is good for the resolution it was computed against.
 */
let cameraGeneration = 1;

type StampedTransform = TransformT & {
  /** `cameraGeneration` the remembered answer belongs to. */
  _onScreenAt?: number;
  _onScreenValue?: boolean;
};

/**
 * Whether a transform's world position is visible to at least one camera.
 * Takes the transform in either form (raw or Proxy).
 *
 * Judged against the cameras as resolved by the last `updateOnScreenFlags`
 * and the transform's `worldPosition` as last computed -- so from a
 * component's `update` both are the previous frame's, which the edge padding
 * more than covers. Computed on the first call and remembered until the
 * cameras are next resolved. Fails open (true) while no camera has resolved.
 */
export function isTransformOnScreen(transform: TransformT): boolean {
  const t = rawOf(transform) as StampedTransform;
  if (t._onScreenAt === cameraGeneration) return t._onScreenValue === true;
  const p = t.worldPosition;
  const value = isWorldPointOnScreen(p.x, p.y, p.z);
  t._onScreenAt = cameraGeneration;
  t._onScreenValue = value;
  return value;
}

/**
 * Whether a world position is visible to at least one camera, judged against
 * the cameras as they were resolved by the last `updateOnScreenFlags` -- so
 * from a component's `update` this is the previous frame's view, which the
 * edge padding more than covers. `reach` (world units) widens the test for
 * something that extends that far from the point, such as a particle
 * emitter's stream. Fails open (true) while no camera has resolved.
 */
export function isWorldPointOnScreen(
  x: number,
  y: number,
  z: number,
  reach = 0,
): boolean {
  if (activeCameraCount === 0) return true;
  for (let i = 0; i < activeCameraCount; i++) {
    const params = camParams[i];
    worldToScreen(params, x, y, z, screenPoint);
    const pad = EDGE_PAD_PX + reach * params.projScale;
    if (
      screenPoint.x >= -pad &&
      screenPoint.x <= params.viewportWidth + pad &&
      screenPoint.y >= -pad &&
      screenPoint.y <= params.viewportHeight + pad
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Publishes every nexus's sprites/vision-sources/cell-maps into the shared
 * scene index (see scene-index.ts): consumers that would otherwise each run
 * their own recursive `getComponentsByType` get the result of this one walk
 * instead. `raw` is the raw nexus; what it holds comes from its cached
 * structure record (`nexus/structure.ts`), so nothing here scans
 * `components` or reads through a Proxy.
 */
function walkSceneIndex(raw: NexusT): void {
  const structure = structureOf(raw);

  if (
    structure.sprites !== null ||
    structure.visionSources !== null ||
    structure.visibilityVolumes !== null ||
    structure.cellMaps !== null
  ) {
    indexNexusComponents(structure);
  }

  const children = structure.nexuses;
  for (let i = 0; i < children.length; i++) {
    walkSceneIndex(children[i]);
  }
}

export function updateOnScreenFlags(root: NexusT): void {
  resolveActiveCameras(root);
  // Every remembered `isTransformOnScreen` answer is now out of date.
  cameraGeneration++;

  // The scene index is filled only while something reads it (fog-of-war);
  // otherwise its counts are left at zero and the tree is not walked at all.
  beginSceneIndex();
  if (isSceneIndexWanted()) {
    walkSceneIndex(rawOf(root));
    endSceneIndex();
  }
}
