/**
 * The GPU side of a particle set: three RGBA32F data textures per set, per GL
 * context (not per camera -- every camera on a context reads the same ones).
 *
 *  - records  (unit 16): the pool, 1024 texels wide. Only the rows written
 *    since this context's last upload are sent, so a frame in which nothing
 *    spawned uploads no record at all, whatever the particle count.
 *  - emitters (unit 17): 64 emitters per row. Holds the clocks and each
 *    emitter's fog visibility for the camera drawing, so the rows in use are
 *    sent once per frame per camera -- a few hundred floats.
 *  - effects  (unit 18): one effect per row. Sent when an effect is (re)packed.
 *
 * Units 16-18 are clear of everything the unified program binds (0-15), so the
 * particle pass never disturbs another pass's bindings. WebGL2 guarantees at
 * least 32 combined texture units.
 *
 * The layouts are owned by particle-manager/pool.ts, records.ts and effect.ts
 * and hard-coded again in particle.vert.
 */
import { PARTICLE_EFFECT_TEXELS } from '../../particle-manager/effect';
import { PARTICLE_TEX_WIDTH, dirtyRowRange } from '../../particle-manager/pool';
import {
  PARTICLE_EMITTERS_PER_ROW,
  PARTICLE_EMITTER_TEXELS,
} from '../../particle-manager/records';
import type { ParticleSet } from '../../particle-manager/records';

export const UNIT_PARTICLE_RECORDS = 16;
export const UNIT_PARTICLE_EMITTERS = 17;
export const UNIT_PARTICLE_EFFECTS = 18;

const RECORD_FLOATS_PER_ROW = PARTICLE_TEX_WIDTH * 4;
const EMITTER_TEX_WIDTH = PARTICLE_EMITTERS_PER_ROW * PARTICLE_EMITTER_TEXELS;
const EMITTER_FLOATS_PER_ROW = EMITTER_TEX_WIDTH * 4;
const EFFECT_FLOATS_PER_ROW = PARTICLE_EFFECT_TEXELS * 4;

interface ParticleSetGL {
  recordTex: WebGLTexture | null;
  /** Pool version this context's record texture matches. */
  recordVersion: number;
  emitterTex: WebGLTexture | null;
  emitterRows: number;
  /** Frame, and camera, the emitter table was last sent for. */
  emitterFrame: number;
  emitterCamera: number;
  effectTex: WebGLTexture | null;
  effectRows: number;
  effectVersion: number;
  /** Frame this set was last drawn on, for the sweep. */
  lastFrame: number;
}

const contexts = new WeakMap<
  WebGL2RenderingContext,
  Map<ParticleSet, ParticleSetGL>
>();

let recordUploads = 0;

/**
 * Counters for checking the particle system's cost from a game or a test.
 * `recordUploads` is how many times particle records have been sent to the
 * GPU since the page loaded: it should stand still while nothing spawns.
 */
export function particleDebugStats(): { recordUploads: number } {
  return { recordUploads };
}

function makeDataTexture(
  gl: WebGL2RenderingContext,
  unit: number,
): WebGLTexture | null {
  const tex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  // Float32 textures are not filterable; NEAREST also keeps them
  // texture-complete. Every read is a texelFetch anyway.
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

function createSetGL(
  gl: WebGL2RenderingContext,
  set: ParticleSet,
): ParticleSetGL {
  const pool = set.pool;
  const recordTex = makeDataTexture(gl, UNIT_PARTICLE_RECORDS);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA32F,
    PARTICLE_TEX_WIDTH,
    pool.rows,
    0,
    gl.RGBA,
    gl.FLOAT,
    pool.data,
  );
  recordUploads++;
  return {
    recordTex,
    recordVersion: pool.version,
    emitterTex: makeDataTexture(gl, UNIT_PARTICLE_EMITTERS),
    emitterRows: 0,
    emitterFrame: -1,
    emitterCamera: -1,
    effectTex: makeDataTexture(gl, UNIT_PARTICLE_EFFECTS),
    effectRows: 0,
    // Never matches a real version, so the first bind uploads the table.
    effectVersion: -1,
    lastFrame: -1,
  };
}

/**
 * Brings this context's copy of `set` up to date and leaves its three
 * textures bound on their units. `frame` is the loop's frame counter and
 * `cameraId` the camera drawing: the emitter table is sent once per frame PER
 * CAMERA, because it carries that camera's fog visibility for each emitter
 * (see particle-fog.ts).
 */
export function bindParticleSet(
  gl: WebGL2RenderingContext,
  set: ParticleSet,
  frame: number,
  cameraId: number,
): void {
  let sets = contexts.get(gl);
  if (!sets) {
    sets = new Map();
    contexts.set(gl, sets);
  }
  let state = sets.get(set);
  if (!state) {
    state = createSetGL(gl, set);
    sets.set(set, state);
  }
  state.lastFrame = frame;

  // Records: only the rows written since the last upload.
  const pool = set.pool;
  gl.activeTexture(gl.TEXTURE0 + UNIT_PARTICLE_RECORDS);
  gl.bindTexture(gl.TEXTURE_2D, state.recordTex);
  if (state.recordVersion !== pool.version) {
    const dirty = dirtyRowRange(pool, state.recordVersion);
    if (dirty) {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        dirty.first,
        PARTICLE_TEX_WIDTH,
        dirty.last - dirty.first + 1,
        gl.RGBA,
        gl.FLOAT,
        pool.data,
        dirty.first * RECORD_FLOATS_PER_ROW,
      );
      recordUploads++;
    }
    state.recordVersion = pool.version;
  }

  // Emitters: the rows in use, once per frame (the clocks move every frame).
  gl.activeTexture(gl.TEXTURE0 + UNIT_PARTICLE_EMITTERS);
  gl.bindTexture(gl.TEXTURE_2D, state.emitterTex);
  const emitterAllocRows = set.emitterData.length / EMITTER_FLOATS_PER_ROW;
  if (emitterAllocRows !== state.emitterRows) {
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA32F,
      EMITTER_TEX_WIDTH,
      emitterAllocRows,
      0,
      gl.RGBA,
      gl.FLOAT,
      set.emitterData,
    );
    state.emitterRows = emitterAllocRows;
    state.emitterFrame = frame;
    state.emitterCamera = cameraId;
  } else if (state.emitterFrame !== frame || state.emitterCamera !== cameraId) {
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      EMITTER_TEX_WIDTH,
      Math.max(1, Math.ceil(set.emitterCount / PARTICLE_EMITTERS_PER_ROW)),
      gl.RGBA,
      gl.FLOAT,
      set.emitterData,
    );
    state.emitterFrame = frame;
    state.emitterCamera = cameraId;
  }

  // Effects: the whole (small) table whenever a row was packed.
  gl.activeTexture(gl.TEXTURE0 + UNIT_PARTICLE_EFFECTS);
  gl.bindTexture(gl.TEXTURE_2D, state.effectTex);
  if (state.effectVersion !== set.effectVersion) {
    const effectAllocRows = set.effectData.length / EFFECT_FLOATS_PER_ROW;
    if (effectAllocRows !== state.effectRows) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA32F,
        PARTICLE_EFFECT_TEXELS,
        effectAllocRows,
        0,
        gl.RGBA,
        gl.FLOAT,
        set.effectData,
      );
      state.effectRows = effectAllocRows;
    } else {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        PARTICLE_EFFECT_TEXELS,
        Math.max(1, set.effectCount),
        gl.RGBA,
        gl.FLOAT,
        set.effectData,
      );
    }
    state.effectVersion = set.effectVersion;
  }
}

function deleteSetGL(gl: WebGL2RenderingContext, state: ParticleSetGL): void {
  if (state.recordTex) gl.deleteTexture(state.recordTex);
  if (state.emitterTex) gl.deleteTexture(state.emitterTex);
  if (state.effectTex) gl.deleteTexture(state.effectTex);
}

/**
 * Frees the textures of every set this context has not drawn for a frame --
 * a disposed manager's, or one in a scene that is no longer showing.
 */
export function sweepParticleStore(
  gl: WebGL2RenderingContext,
  frame: number,
): void {
  const sets = contexts.get(gl);
  if (!sets || sets.size === 0) return;
  for (const [set, state] of sets) {
    if (state.lastFrame < frame - 1) {
      deleteSetGL(gl, state);
      sets.delete(set);
    }
  }
}

/**
 * Frees every particle texture on a context (camera dispose). Another camera
 * still drawing on it simply re-creates what it needs on its next frame.
 */
export function clearParticleStore(gl: WebGL2RenderingContext | null): void {
  if (!gl) return;
  const sets = contexts.get(gl);
  if (!sets) return;
  for (const state of sets.values()) deleteSetGL(gl, state);
  sets.clear();
}
