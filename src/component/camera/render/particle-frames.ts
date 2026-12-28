/**
 * Atlas frames for textured particle effects (`look.texture`).
 *
 * An effect names a texture map and frame indices; where the atlas has put
 * those frames is known only here. Once per camera per frame this module
 * writes each textured effect's frame rects, and how many there are, into
 * its set's effect table -- only when they differ from what is there, so a
 * settled atlas costs a compare and no upload. A repacked atlas is picked up
 * on the next frame for the same reason.
 *
 * ONE ATLAS PAGE per camera per frame: the particle program has a single
 * atlas sampler and draws a whole set in one call. The page of the first
 * textured effect found wins; an effect on another page is drawn as its
 * plain shape, with one warning.
 */
import type { TextureMapT } from '../../texture-map';
import {
  EFFECT_OFFSET_FRAME,
  EFFECT_OFFSET_FRAME_RECTS,
  PARTICLE_EFFECT_FLOATS,
  PARTICLE_MAX_FRAMES,
} from '../../particle-manager/effect';
import type { ParticleSet } from '../../particle-manager/records';
import { rawOf } from '../../types';

/** Clear of every other unit this program or the unified one uses. */
export const UNIT_PARTICLE_ATLAS = 20;

const rects = new Float32Array(PARTICLE_MAX_FRAMES * 4);
const warned = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

/**
 * Resolves every textured effect in use by `sets`. Returns the atlas page
 * they are drawn from, or -1 when no textured effect is drawable.
 */
export function prepareParticleFrames(
  sets: ParticleSet[],
  textureMaps: Map<string, TextureMapT>,
  atlasTextures: (WebGLTexture | null)[],
  atlasSize: number,
): number {
  let page = -1;
  for (let si = 0; si < sets.length; si++) {
    const set = sets[si];
    for (const [key, slot] of set.effectSlots) {
      const effect = slot.effect;
      if (effect.texture === null) continue;

      let count = 0;
      const found = textureMaps.get(effect.texture);
      const map = found ? rawOf(found) : null;
      if (!map) {
        warnOnce(
          `map:${effect.texture}`,
          `[particles] effect '${key}' names texture map '${effect.texture}', ` +
            'which was not found; drawing its plain shape',
        );
      } else if (map.packedFrames.length > 0) {
        // (An unpacked map is still loading: a plain shape until it is.)
        for (let i = 0; i < effect.frames.length; i++) {
          const frame = map.frameIndexMap.get(effect.frames[i]);
          if (!frame) {
            warnOnce(
              `frame:${key}:${effect.frames[i]}`,
              `[particles] effect '${key}': frame ${effect.frames[i]} is not ` +
                `in texture map '${effect.texture}'; drawing its plain shape`,
            );
            count = 0;
            break;
          }
          if (!atlasTextures[frame.atlasIndex]) {
            count = 0;
            break;
          }
          if (page === -1) page = frame.atlasIndex;
          if (frame.atlasIndex !== page) {
            warnOnce(
              `page:${key}`,
              `[particles] effect '${key}' is on a different atlas page from ` +
                'the other textured particle effects; drawing its plain ' +
                'shape. Keep particle textures on one page.',
            );
            count = 0;
            break;
          }
          const o = count * 4;
          rects[o] = frame.atlasPosition.x / atlasSize;
          rects[o + 1] = frame.atlasPosition.y / atlasSize;
          rects[o + 2] = (frame.atlasPosition.x + frame.size.x) / atlasSize;
          rects[o + 3] = (frame.atlasPosition.y + frame.size.y) / atlasSize;
          count++;
        }
      }

      // Write only what changed.
      const base = slot.index * PARTICLE_EFFECT_FLOATS;
      const data = set.effectData;
      let changed =
        data[base + EFFECT_OFFSET_FRAME] !== count ||
        data[base + EFFECT_OFFSET_FRAME + 1] !== Math.fround(effect.frameRate);
      const rectBase = base + EFFECT_OFFSET_FRAME_RECTS;
      for (let i = 0; !changed && i < count * 4; i++) {
        if (data[rectBase + i] !== rects[i]) changed = true;
      }
      if (!changed) continue;
      data[base + EFFECT_OFFSET_FRAME] = count;
      data[base + EFFECT_OFFSET_FRAME + 1] = effect.frameRate;
      for (let i = 0; i < count * 4; i++) data[rectBase + i] = rects[i];
      set.effectVersion++;
    }
  }
  return page;
}
