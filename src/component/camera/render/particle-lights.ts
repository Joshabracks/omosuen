/**
 * Scene lights for `lit: true` particle effects: gathers the scene's lights
 * into a small data texture, and gives every lit emitter row the indices of
 * the positional lights nearest it (see particle-manager/lights.ts for the
 * shading model and the table layout).
 *
 * Costs nothing unless a lit emitter exists: with no row flagged
 * `EMITTER_FLAG_LIT` no light is gathered and no texture is created.
 */
import type { LightT } from '../../light';
import type { NexusT } from '../../nexus';
import type { TransformT } from '../../transform';
import {
  PARTICLE_LIGHT_FLOATS,
  PARTICLE_LIGHT_TEXELS,
  addBaseLight,
  addDirectionalLight,
  addPositionalLight,
  createParticleLightTable,
  pickParticleLights,
  resetParticleLightTable,
} from '../../particle-manager/lights';
import {
  EMITTER_FLAG_LIT,
  EMITTER_OFFSET_FLAGS,
  EMITTER_OFFSET_LIGHTS,
  EMITTER_OFFSET_POSITION,
  PARTICLE_EMITTER_FLOATS,
} from '../../particle-manager/records';
import type { ParticleSet } from '../../particle-manager/records';

/** Clear of the unified program's units (0-15) and the particle store's (16-18). */
export const UNIT_PARTICLE_LIGHTS = 19;

// What the terrain shader falls back to in a scene with no light at all
// (light-uniforms.ts): grey ambient and one default directional light.
const DEFAULT_AMBIENT = 0.4;
const DEFAULT_DIRECTION: [number, number, number] = [0.5, -0.7, 0.0];
const DEFAULT_DIRECTIONAL_BRIGHTNESS = 0.6;

const table = createParticleLightTable();
/** Bumped whenever `table` is rebuilt, so each context uploads it once. */
let tableVersion = 0;
/** Whether the last `prepareParticleLights` found a lit emitter. */
let active = false;

interface LightGL {
  texture: WebGLTexture | null;
  rows: number;
  version: number;
}
const contexts = new WeakMap<WebGL2RenderingContext, LightGL>();

function gatherLights(lights: LightT[]): void {
  resetParticleLightTable(table);
  if (lights.length === 0) {
    addBaseLight(table, DEFAULT_AMBIENT, DEFAULT_AMBIENT, DEFAULT_AMBIENT);
    addDirectionalLight(
      table,
      DEFAULT_DIRECTION[0],
      DEFAULT_DIRECTION[1],
      DEFAULT_DIRECTION[2],
      DEFAULT_DIRECTIONAL_BRIGHTNESS,
      DEFAULT_DIRECTIONAL_BRIGHTNESS,
      DEFAULT_DIRECTIONAL_BRIGHTNESS,
    );
    return;
  }
  for (let i = 0; i < lights.length; i++) {
    const light = lights[i];
    const b = light.brightness;
    const r = light.color.x * b;
    const g = light.color.y * b;
    const bl = light.color.z * b;
    if (light.lightType === 'ambient') {
      addBaseLight(table, r, g, bl);
    } else if (light.lightType === 'directional') {
      const d = light.direction;
      addDirectionalLight(table, d.x, d.y, d.z, r, g, bl);
    } else {
      if (b <= 0) continue;
      // Point or spot: placed by the transform beside it, as for terrain.
      const parent = light.parent as NexusT | null;
      if (!parent || parent.type !== 'nexus') continue;
      const transform = parent.getComponentByType(
        'transform',
        false,
      ) as TransformT | null;
      if (!transform) continue;
      const p = transform.worldPosition;
      addPositionalLight(
        table,
        p.x,
        p.y,
        p.z,
        light.radius,
        light.hardness,
        r,
        g,
        bl,
      );
    }
  }
}

/**
 * Gives every lit emitter row of `sets` its nearest lights. Call once per
 * camera per frame, before any particle draw. Returns whether anything is lit.
 */
export function prepareParticleLights(
  sets: ParticleSet[],
  lights: LightT[],
): boolean {
  let gathered = false;
  for (let si = 0; si < sets.length; si++) {
    const set = sets[si];
    const data = set.emitterData;
    // Row 0 is the manager's own and is never lit.
    for (let index = 1; index < set.emitterCount; index++) {
      const o = index * PARTICLE_EMITTER_FLOATS;
      if ((data[o + EMITTER_OFFSET_FLAGS] & EMITTER_FLAG_LIT) === 0) continue;
      if (!gathered) {
        gatherLights(lights);
        tableVersion++;
        gathered = true;
      }
      pickParticleLights(
        table,
        data[o + EMITTER_OFFSET_POSITION],
        data[o + EMITTER_OFFSET_POSITION + 1],
        data[o + EMITTER_OFFSET_POSITION + 2],
        data,
        o + EMITTER_OFFSET_LIGHTS,
      );
    }
  }
  active = gathered;
  return gathered;
}

/** Ambient plus level-ground directional light, as last gathered. */
export function particleBaseLight(): [number, number, number] {
  return table.base;
}

/**
 * Binds the light texture on its unit, sending the table if this context has
 * not seen the current one. Does nothing when no emitter is lit: the shader
 * never samples it then.
 */
export function bindParticleLights(gl: WebGL2RenderingContext): void {
  if (!active) return;
  let state = contexts.get(gl);
  if (!state) {
    state = { texture: gl.createTexture(), rows: 0, version: -1 };
    contexts.set(gl, state);
    gl.activeTexture(gl.TEXTURE0 + UNIT_PARTICLE_LIGHTS);
    gl.bindTexture(gl.TEXTURE_2D, state.texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }
  gl.activeTexture(gl.TEXTURE0 + UNIT_PARTICLE_LIGHTS);
  gl.bindTexture(gl.TEXTURE_2D, state.texture);
  if (state.version === tableVersion) return;
  state.version = tableVersion;
  // One light per texture row.
  const allocRows = table.data.length / PARTICLE_LIGHT_FLOATS;
  if (allocRows !== state.rows) {
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA32F,
      PARTICLE_LIGHT_TEXELS,
      allocRows,
      0,
      gl.RGBA,
      gl.FLOAT,
      table.data,
    );
    state.rows = allocRows;
  } else if (table.count > 0) {
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      PARTICLE_LIGHT_TEXELS,
      table.count,
      gl.RGBA,
      gl.FLOAT,
      table.data,
    );
  }
}

/** Frees a context's light texture (camera dispose). */
export function clearParticleLights(gl: WebGL2RenderingContext | null): void {
  if (!gl) return;
  const state = contexts.get(gl);
  if (!state) return;
  gl.deleteTexture(state.texture);
  contexts.delete(gl);
}
