import type { TextureMapT } from '../../texture-map';
import type { CameraT } from '../data';
import {
  decalPresentationVersion,
  presentedDecalLooks,
  syncDecalPresentation,
} from '../../decal-manager/presentation';
import type { DecalSet } from '../../decal-manager/records';
import {
  DECAL_TEX_WIDTH,
  buildDecalStore,
  createDecalStore,
} from './decal-store';
import type { DecalFrame } from './decal-store';
import type { GridClamp } from './visibility-shapes';
import type { VisibilityCellInfo } from './visibility-uniforms';

/**
 * The GL half of decals: one data texture per camera holding the decal store
 * (see ./decal-store.ts), plus the uniforms unified.frag's `applyDecals` reads.
 *
 * `prepareDecalFrame` runs once per camera per frame from render/index.ts. It
 * first brings fog-of-war's presented decal looks up to date
 * (decal/presentation.ts), then rebuilds the store ONLY if what is drawn
 * actually changed -- the presented set, the atlas layout, or the window the
 * bins are clipped to. A scene with thousands of settled decals therefore
 * costs one comparison pass per frame and no upload.
 *
 * `bindDecalUniforms` is called by both unified passes. Only the cell pass
 * samples decals, but the sprite pass draws with the same program and WebGL
 * validates every active sampler at every draw, so the units must hold
 * matching textures there too -- and the post chain unbinds exactly these two
 * units at the end of every frame.
 */

/** The last two units the unified program had free. */
const UNIT_DECAL_DATA = 10;
const UNIT_DECAL_ATLAS = 11;

/** Bins are never narrower than this many cells. */
const MIN_BIN_CELLS = 2;
/** Bin size and depth fallbacks for a scene with no committed cell-map. */
const FALLBACK_CELL = 32;

interface CameraDecalGL {
  tex: WebGLTexture | null;
  rows: number;
  /** `storeStamp` this camera's texture holds. */
  stamp: number;
  dataLoc: WebGLUniformLocation | null;
  atlasLoc: WebGLUniformLocation | null;
  countLoc: WebGLUniformLocation | null;
  gridOriginLoc: WebGLUniformLocation | null;
  binSizeLoc: WebGLUniformLocation | null;
  binDimsLoc: WebGLUniformLocation | null;
  recordBaseLoc: WebGLUniformLocation | null;
}

const cameraGL = new Map<number, CameraDecalGL>();

// One store for every camera: what is drawn does not depend on the camera.
const store = createDecalStore();
/** Bumped on every rebuild; a camera uploads when its own stamp is behind. */
let storeStamp = 0;

let builtVersion = -1;
let builtAtlasVersion = -1;
let builtMinBin = -1;
let builtHasClamp = false;
const builtClamp: GridClamp = { minX: 0, minZ: 0, maxX: 0, maxZ: 0 };

let warnedOtherPage = false;

export interface DecalFrameOptions {
  /** Identity of the scene root (raw object). */
  scene: object;
  /** Loop frame counter. */
  frame: number;
  /** The decal set of every decal-manager in the scene. */
  sets: readonly DecalSet[];
  /** Whether fog-of-war is keeping history this frame. */
  tracking: boolean;
  textureMaps: ReadonlyMap<string, TextureMapT>;
  atlasVersion: number;
  /** The first cell-map's window, or null with no committed cell-map. */
  cell: VisibilityCellInfo | null;
}

/** Render-side decal accounting for the most recent rebuild. */
export interface DecalStats {
  /** Decals in the data texture. */
  drawn: number;
  /** Left out: their frame lives on another atlas page than the one in use. */
  skippedOtherPage: number;
  /** Left out: no such texture map or frame (yet). */
  skippedUnresolved: number;
}

/**
 * Looks up the decal uniforms and creates this camera's data texture (one
 * zeroed row -- a valid empty store). Called from camera/init with the unified
 * program in use; pins both samplers to their units for the program's lifetime.
 */
export function cacheDecalUniformLocations(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
  cameraId: number,
): void {
  const tex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + UNIT_DECAL_DATA);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  // Float32 textures are not filterable; NEAREST also keeps this
  // texture-complete. Every read is a texelFetch anyway.
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA32F,
    DECAL_TEX_WIDTH,
    1,
    0,
    gl.RGBA,
    gl.FLOAT,
    new Float32Array(DECAL_TEX_WIDTH * 4),
  );

  const state: CameraDecalGL = {
    tex,
    rows: 1,
    // Never matches a real stamp, so the first frame uploads.
    stamp: -1,
    dataLoc: gl.getUniformLocation(program, 'u_decalData'),
    atlasLoc: gl.getUniformLocation(program, 'u_decalAtlas'),
    countLoc: gl.getUniformLocation(program, 'u_decalCount'),
    gridOriginLoc: gl.getUniformLocation(program, 'u_decalGridOrigin'),
    binSizeLoc: gl.getUniformLocation(program, 'u_decalBinSize'),
    binDimsLoc: gl.getUniformLocation(program, 'u_decalBinDims'),
    recordBaseLoc: gl.getUniformLocation(program, 'u_decalRecordBase'),
  };
  gl.uniform1i(state.dataLoc, UNIT_DECAL_DATA);
  gl.uniform1i(state.atlasLoc, UNIT_DECAL_ATLAS);
  gl.uniform1i(state.countLoc, 0);
  cameraGL.set(cameraId, state);
}

/** Drops a disposed camera's texture and cached locations. */
export function clearDecalUniformCache(
  gl: WebGL2RenderingContext | null,
  cameraId: number,
): void {
  const state = cameraGL.get(cameraId);
  if (state && gl && state.tex) gl.deleteTexture(state.tex);
  cameraGL.delete(cameraId);
}

/**
 * Syncs fog presentation, rebuilds the store if what is drawn changed, and
 * uploads it to this camera if its texture is behind.
 */
export function prepareDecalFrame(
  gl: WebGL2RenderingContext,
  cameraId: number,
  options: DecalFrameOptions,
): void {
  const { cell, textureMaps } = options;
  const cs = cell?.cellSize;

  syncDecalPresentation(options.sets, {
    scene: options.scene,
    frame: options.frame,
    tracking: options.tracking,
    defaultDepth: cs ? cs.y : FALLBACK_CELL,
    nudge: cs ? Math.min(cs.x, cs.y, cs.z) * 0.25 : 1,
    frameSize: (key, frame) =>
      textureMaps.get(key)?.frameIndexMap.get(frame)?.size,
    resolveVersion: options.atlasVersion,
  });

  // ── Rebuild, only when what is drawn changed ──────────────────────────────
  const version = decalPresentationVersion();
  const minBin = MIN_BIN_CELLS * (cs ? Math.max(cs.x, cs.z) : FALLBACK_CELL);
  let clamp: GridClamp | null = null;
  if (cell && cs) {
    clamp = {
      minX: cell.windowOriginLocalCell.x * cs.x,
      minZ: cell.windowOriginLocalCell.z * cs.z,
      maxX: (cell.windowOriginLocalCell.x + cell.windowSize.x) * cs.x,
      maxZ: (cell.windowOriginLocalCell.z + cell.windowSize.z) * cs.z,
    };
  }
  const clampChanged =
    builtHasClamp !== (clamp !== null) ||
    (clamp !== null &&
      (clamp.minX !== builtClamp.minX ||
        clamp.minZ !== builtClamp.minZ ||
        clamp.maxX !== builtClamp.maxX ||
        clamp.maxZ !== builtClamp.maxZ));

  if (
    version !== builtVersion ||
    options.atlasVersion !== builtAtlasVersion ||
    minBin !== builtMinBin ||
    clampChanged
  ) {
    const looks = presentedDecalLooks();
    // Nothing to draw before and nothing now: skip the rebuild and upload.
    if (looks.length > 0 || store.count > 0) {
      buildDecalStore(
        store,
        looks,
        (key, frame): DecalFrame | null => {
          const packed = textureMaps.get(key)?.frameIndexMap.get(frame);
          if (!packed) return null;
          return {
            x: packed.atlasPosition.x,
            y: packed.atlasPosition.y,
            width: packed.size.x,
            height: packed.size.y,
            atlasIndex: packed.atlasIndex,
          };
        },
        minBin,
        clamp,
      );
      storeStamp++;
      if (store.skippedOtherPage > 0 && !warnedOtherPage) {
        warnedOtherPage = true;
        console.warn(
          `[decal] ${store.skippedOtherPage} decal(s) not drawn: their frames ` +
            `are on a different atlas page than the one in use (page ` +
            `${store.atlasIndex}). All decals drawn together must share one ` +
            'atlas page.',
        );
      }
    }
    builtVersion = version;
    builtAtlasVersion = options.atlasVersion;
    builtMinBin = minBin;
    builtHasClamp = clamp !== null;
    if (clamp) {
      builtClamp.minX = clamp.minX;
      builtClamp.minZ = clamp.minZ;
      builtClamp.maxX = clamp.maxX;
      builtClamp.maxZ = clamp.maxZ;
    }
  }

  // ── Upload, only when this camera is behind ───────────────────────────────
  const state = cameraGL.get(cameraId);
  if (!state || state.stamp === storeStamp) return;

  gl.activeTexture(gl.TEXTURE0 + UNIT_DECAL_DATA);
  gl.bindTexture(gl.TEXTURE_2D, state.tex);
  const rows = store.rows;
  if (rows > state.rows) {
    // The store's buffer is already a whole number of rows with headroom
    // (it doubles), so allocate the texture to match it.
    const allocRows = store.data.length / (DECAL_TEX_WIDTH * 4);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA32F,
      DECAL_TEX_WIDTH,
      allocRows,
      0,
      gl.RGBA,
      gl.FLOAT,
      store.data,
    );
    state.rows = allocRows;
  } else {
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      DECAL_TEX_WIDTH,
      rows,
      gl.RGBA,
      gl.FLOAT,
      store.data,
    );
  }
  state.stamp = storeStamp;
}

/**
 * Binds the decal textures and uniforms on the currently-bound unified
 * program. Both unified passes call it (see the header).
 */
export function bindDecalUniforms(
  gl: WebGL2RenderingContext,
  camera: CameraT,
): void {
  const state = cameraGL.get(camera.id!);
  if (!state) return;

  gl.activeTexture(gl.TEXTURE0 + UNIT_DECAL_DATA);
  gl.bindTexture(gl.TEXTURE_2D, state.tex);
  gl.uniform1i(state.dataLoc, UNIT_DECAL_DATA);

  // Never leave the atlas unit empty: an unbound unit behind an active
  // sampler is a per-draw warning. With no page to show, the data texture
  // itself stands in (same sampler type) and the count below is zero.
  const atlasTex =
    store.atlasIndex >= 0
      ? (camera.glResources.atlasTextures[store.atlasIndex] ?? null)
      : null;
  gl.activeTexture(gl.TEXTURE0 + UNIT_DECAL_ATLAS);
  gl.bindTexture(gl.TEXTURE_2D, atlasTex ?? state.tex);
  gl.uniform1i(state.atlasLoc, UNIT_DECAL_ATLAS);

  const grid = store.grid;
  const drawable = atlasTex !== null && state.stamp === storeStamp;
  gl.uniform1i(state.countLoc, drawable ? store.count : 0);
  gl.uniform2f(state.gridOriginLoc, grid.originX, grid.originZ);
  gl.uniform1f(state.binSizeLoc, grid.binSize);
  gl.uniform2i(state.binDimsLoc, grid.binsX, grid.binsZ);
  gl.uniform1i(state.recordBaseLoc, store.recordBase);
}

/** A copy of the most recent rebuild's accounting. */
export function getDecalStats(): DecalStats {
  return {
    drawn: store.count,
    skippedOtherPage: store.skippedOtherPage,
    skippedUnresolved: store.skippedUnresolved,
  };
}
