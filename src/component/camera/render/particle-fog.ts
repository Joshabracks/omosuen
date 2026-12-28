/**
 * Fog-of-war for `fog: 'emitter'` particles (the default): a whole emitter,
 * or a whole burst, is hidden or shown with the place it sits.
 *
 * Each such emitter has a row in its set's emitter table flagged
 * `EMITTER_FLAG_FOG`. Once per camera per frame this module tests that row's
 * position with `computeFogVisibility` -- the same function, against the same
 * shapes and bins, that decides a sprite's visibility -- and writes the
 * answer (0..1) into the row, where particle.vert multiplies it into every
 * particle of that emitter. So a stream fades at the edge of vision exactly
 * as a sprite standing there would.
 *
 * Nothing is remembered: a particle out of sight is simply not drawn, under
 * every `memory` mode.
 */
import type { CellMapT } from '../../cell-map';
import type { FogOfWarT } from '../../fog-of-war';
import { computeFogVisibility } from '../../fog-of-war/sweep';
import type { ResolvedSource } from '../../fog-of-war/sweep';
import {
  EMITTER_FLAG_FOG,
  EMITTER_OFFSET_FLAGS,
  EMITTER_OFFSET_FOG,
  EMITTER_OFFSET_POSITION,
  PARTICLE_EMITTER_FLOATS,
} from '../../particle-manager/records';
import type { ParticleSet } from '../../particle-manager/records';
import { computeSolidityMap } from './visibility-mask';
import { gatherShapesAt } from './visibility-shapes';
import { getVisibilityFrame } from './visibility-uniforms';

/** Per-point gather scratch; reused, never retained. */
const nearShapes: ResolvedSource[] = [];
const probe = { x: 0, y: 0, z: 0 };
const windowOriginScratch = { x: 0, y: 0, z: 0 };

/**
 * Writes this camera's fog visibility into every fog-tracked emitter row of
 * `sets`. Call after `prepareVisibilityFrame` and before any particle draw.
 *
 * With no fog to apply -- no enabled shape, or no committed cell-map window
 * to test against -- every row is fully visible, as every sprite is.
 */
export function prepareParticleFog(
  sets: ParticleSet[],
  cellMap: CellMapT | null,
  fogOfWar: FogOfWarT | null,
): void {
  if (sets.length === 0) return;
  const visFrame = getVisibilityFrame();
  const windowOrigin = cellMap ? cellMap.window.origin : null;
  const active = !!cellMap && !!windowOrigin && visFrame.count > 0;
  const useLineOfSight = fogOfWar?.visionMode !== 'distance';
  // Cached WASM-side; held only across this synchronous loop.
  const mask = active ? computeSolidityMap() : null;
  if (cellMap && windowOrigin) {
    windowOriginScratch.x = windowOrigin.cx * cellMap.chunkSize.x;
    windowOriginScratch.y = windowOrigin.cy * cellMap.chunkSize.y;
    windowOriginScratch.z = windowOrigin.cz * cellMap.chunkSize.z;
  }

  for (let si = 0; si < sets.length; si++) {
    const set = sets[si];
    const data = set.emitterData;
    // Row 0 is the manager's own and is never fog-tracked.
    for (let index = 1; index < set.emitterCount; index++) {
      const o = index * PARTICLE_EMITTER_FLOATS;
      if ((data[o + EMITTER_OFFSET_FLAGS] & EMITTER_FLAG_FOG) === 0) continue;
      let visibility = 1;
      if (mask && cellMap) {
        probe.x = data[o + EMITTER_OFFSET_POSITION];
        probe.y = data[o + EMITTER_OFFSET_POSITION + 1];
        probe.z = data[o + EMITTER_OFFSET_POSITION + 2];
        visibility = computeFogVisibility(
          probe,
          gatherShapesAt(
            visFrame.grid,
            visFrame.shapes,
            probe.x,
            probe.z,
            nearShapes,
          ),
          mask,
          cellMap.mapSize,
          windowOriginScratch,
          cellMap.cellSize,
          useLineOfSight,
        );
      }
      data[o + EMITTER_OFFSET_FOG] = visibility;
    }
  }
}
