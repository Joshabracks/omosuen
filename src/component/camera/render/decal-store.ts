/**
 * The decal store: every decal look to draw, packed into ONE RGBA32F data
 * texture and binned on a uniform XZ grid, so a terrain fragment only visits
 * the decals whose projection box can reach it.
 *
 * Decals have no geometry. unified.frag's `applyDecals` looks up the bin under
 * a terrain fragment, and for each decal listed there projects the fragment
 * into the decal's box and blends the image into the terrain's albedo. This
 * module builds what that walk reads, and `decalSampleAt` mirrors the walk's
 * arithmetic on the CPU so it can be tested without a GPU.
 *
 * ## Texture layout (DECAL_TEX_WIDTH texels wide)
 *
 * The bin table and the records share one texture, because the unified
 * program has no sampler to spare: with this texture and the decal atlas it
 * declares 16, exactly WebGL2's guaranteed minimum.
 *
 *   - BIN WORDS first, four to a texel (word `i` is component `i & 3` of texel
 *     `i >> 2`). Words `[0 .. bins]` are prefix offsets -- bin `b` owns entries
 *     `offsets[b] .. offsets[b + 1]` -- followed by the decal indices. Stored
 *     as floats; every value is far below 2^24, so they are exact.
 *   - RECORDS from texel `recordBase`, DECAL_RECORD_TEXELS each:
 *       0: centre.xyz, opacity
 *       1: U axis / width, emission intensity
 *       2: V axis / height, face cutoff
 *       3: normal.xyz, depth (half-reach along the normal)
 *       4: frame x, y (atlas pixels), frame width, height (pixels)
 *       5: tint rgba
 *
 * Within a bin, decals are listed in ascending `renderOrder` (ties in the
 * order they were given), and the shader blends them in that order -- so bin
 * order IS draw order.
 *
 * Leaf module: no GL, no component imports, nothing from the registry.
 */

import {
  buildShapeGrid,
  binCount,
  binWordCount,
  createShapeGrid,
} from './visibility-shapes';
import type { GridClamp, GridShape, ShapeGrid } from './visibility-shapes';
import { sortDrawOrder } from './sprite-instances';
import { decalBasis } from '../../decal-manager/presentation';
import type { DecalLook } from '../../decal-manager/presentation';

/** Texel width of the decal data texture. Hard-coded again in unified.frag. */
export const DECAL_TEX_WIDTH = 1024;
/** Texels (RGBA32F) per decal record. Hard-coded again in unified.frag. */
export const DECAL_RECORD_TEXELS = 6;
const RECORD_FLOATS = DECAL_RECORD_TEXELS * 4;
const FLOATS_PER_ROW = DECAL_TEX_WIDTH * 4;

/**
 * Width of the band above `faceCutoff` over which a decal fades in, as a dot
 * product. Hard-coded again in unified.frag (`DECAL_FACE_FADE`).
 */
export const DECAL_FACE_FADE = 0.15;

/** Where a decal's image lives in the atlas, in pixels. */
export interface DecalFrame {
  x: number;
  y: number;
  width: number;
  height: number;
  atlasIndex: number;
}

export type DecalFrameResolver = (
  textureMapKey: string,
  frame: number,
) => DecalFrame | null | undefined;

export interface DecalStore {
  /** Decals packed (and drawable). */
  count: number;
  /** Texel index of the first record. */
  recordBase: number;
  /** Texture rows in use. */
  rows: number;
  /** Texel data; at least `rows * DECAL_TEX_WIDTH * 4` floats. */
  data: Float32Array;
  grid: ShapeGrid;
  /** The one atlas page every packed decal samples, or -1 with none. */
  atlasIndex: number;
  /** Looks left out because their frame is on a different atlas page. */
  skippedOtherPage: number;
  /** Looks left out because their frame could not be resolved. */
  skippedUnresolved: number;
}

export function createDecalStore(): DecalStore {
  return {
    count: 0,
    recordBase: 0,
    rows: 1,
    data: new Float32Array(FLOATS_PER_ROW),
    grid: createShapeGrid(),
    atlasIndex: -1,
    skippedOtherPage: 0,
    skippedUnresolved: 0,
  };
}

// Scratch, grown to the high-water decal count.
let frameScratch: (DecalFrame | null)[] = [];
let keptLooks: DecalLook[] = [];
let keptFrames: DecalFrame[] = [];
let orderKeys = new Float64Array(64);
const shapePool: (GridShape & {
  half: { x: number; y: number; z: number };
})[] = [];
const basis = new Float64Array(6);
const pageCounts = new Map<number, number>();

/**
 * Rebuilds `store` from `looks`.
 *
 * Every decal in one pass samples the same atlas page (one sampler): the page
 * holding the most decals wins and the rest are counted in `skippedOtherPage`.
 *
 * `minBinSize` is the smallest bin edge in world units; `clamp` is the
 * resident window, so a far-off decal cannot coarsen the bins over what is on
 * screen (terrain only exists inside the window, so nothing outside it can be
 * drawn on anyway).
 */
export function buildDecalStore(
  store: DecalStore,
  looks: readonly DecalLook[],
  resolveFrame: DecalFrameResolver,
  minBinSize: number,
  clamp: GridClamp | null,
): void {
  const total = looks.length;

  // 1. Resolve frames and pick the atlas page.
  frameScratch.length = total;
  pageCounts.clear();
  let unresolved = 0;
  for (let i = 0; i < total; i++) {
    const look = looks[i];
    const frame = resolveFrame(look.textureMapKey, look.frame) ?? null;
    const usable =
      frame !== null &&
      frame.width > 0 &&
      frame.height > 0 &&
      look.width > 0 &&
      look.height > 0 &&
      look.depth > 0;
    frameScratch[i] = usable ? frame : null;
    if (!usable) {
      unresolved++;
      continue;
    }
    pageCounts.set(
      frame.atlasIndex,
      (pageCounts.get(frame.atlasIndex) ?? 0) + 1,
    );
  }
  let page = -1;
  let pageBest = 0;
  for (const [index, n] of pageCounts) {
    // Lowest index wins a tie, so the choice does not flip between frames.
    if (n > pageBest || (n === pageBest && index < page)) {
      page = index;
      pageBest = n;
    }
  }

  // 2. Keep the looks on that page.
  keptLooks.length = 0;
  keptFrames.length = 0;
  for (let i = 0; i < total; i++) {
    const frame = frameScratch[i];
    if (!frame || frame.atlasIndex !== page) continue;
    keptLooks.push(looks[i]);
    keptFrames.push(frame);
  }
  const count = keptLooks.length;
  store.atlasIndex = count > 0 ? page : -1;
  store.skippedUnresolved = unresolved;
  store.skippedOtherPage = total - unresolved - count;

  // 3. Draw order: ascending renderOrder, stable.
  if (orderKeys.length < count) {
    orderKeys = new Float64Array(Math.max(count, orderKeys.length * 2));
  }
  for (let i = 0; i < count; i++) orderKeys[i] = keptLooks[i].renderOrder;
  const order = sortDrawOrder(orderKeys, count);

  // 4. One grid shape per decal: the XZ bounding box of its oriented
  //    projection box. Index `i` here is the record index.
  for (let i = 0; i < count; i++) {
    const look = keptLooks[order[i]];
    let shape = shapePool[i];
    if (shape === undefined) {
      shape = {
        pos: { x: 0, y: 0, z: 0 },
        radius: 0,
        fadeWidth: 0,
        half: { x: 0, y: 0, z: 0 },
      };
      shapePool[i] = shape;
    }
    decalBasis(look.nx, look.ny, look.nz, look.rotation, basis);
    const hw = look.width / 2;
    const hh = look.height / 2;
    shape.pos.x = look.x;
    shape.pos.y = look.y;
    shape.pos.z = look.z;
    shape.half.x =
      Math.abs(basis[0]) * hw +
      Math.abs(basis[3]) * hh +
      Math.abs(look.nx) * look.depth;
    shape.half.z =
      Math.abs(basis[2]) * hw +
      Math.abs(basis[5]) * hh +
      Math.abs(look.nz) * look.depth;
  }
  // boxPad 0: a decal is tested at the fragment itself, not at a cell centre.
  buildShapeGrid(store.grid, shapePool, count, minBinSize, 0, clamp);

  // 5. Pack: bin words, then records.
  const grid = store.grid;
  const words = binWordCount(grid);
  const recordBase = Math.ceil(words / 4);
  const texels = recordBase + count * DECAL_RECORD_TEXELS;
  const rows = Math.max(1, Math.ceil(texels / DECAL_TEX_WIDTH));
  if (store.data.length < rows * FLOATS_PER_ROW) {
    let allocRows = store.data.length / FLOATS_PER_ROW;
    while (allocRows < rows) allocRows *= 2;
    store.data = new Float32Array(allocRows * FLOATS_PER_ROW);
  }
  const data = store.data;
  const numBins = binCount(grid);
  for (let b = 0; b <= numBins; b++) data[b] = grid.offsets[b];
  for (let k = 0; k < grid.indexCount; k++) {
    data[numBins + 1 + k] = grid.indices[k];
  }

  for (let i = 0; i < count; i++) {
    const look = keptLooks[order[i]];
    const frame = keptFrames[order[i]];
    decalBasis(look.nx, look.ny, look.nz, look.rotation, basis);
    const o = recordBase * 4 + i * RECORD_FLOATS;
    data[o] = look.x;
    data[o + 1] = look.y;
    data[o + 2] = look.z;
    data[o + 3] = look.opacity;
    data[o + 4] = basis[0] / look.width;
    data[o + 5] = basis[1] / look.width;
    data[o + 6] = basis[2] / look.width;
    data[o + 7] = look.emissionIntensity;
    data[o + 8] = basis[3] / look.height;
    data[o + 9] = basis[4] / look.height;
    data[o + 10] = basis[5] / look.height;
    data[o + 11] = look.faceCutoff;
    data[o + 12] = look.nx;
    data[o + 13] = look.ny;
    data[o + 14] = look.nz;
    data[o + 15] = look.depth;
    data[o + 16] = frame.x;
    data[o + 17] = frame.y;
    data[o + 18] = frame.width;
    data[o + 19] = frame.height;
    data[o + 20] = look.tintR;
    data[o + 21] = look.tintG;
    data[o + 22] = look.tintB;
    data[o + 23] = look.tintA;
  }

  store.count = count;
  store.recordBase = recordBase;
  store.rows = rows;

  // Don't pin the last frame's looks alive past a shrink.
  if (frameScratch.length > total * 2 + 64) frameScratch = [];
  if (keptLooks.length === 0) {
    keptLooks = [];
    keptFrames = [];
  }
}

/** One decal's contribution at a point, as the shader computes it. */
export interface DecalSample {
  /** Record index (draw order). */
  index: number;
  /** Position in the image, 0..1 from its top-left. */
  u: number;
  v: number;
  /** The atlas pixel the shader fetches. */
  texelX: number;
  texelY: number;
  /** Opacity x face fade -- everything but the texel's and tint's own alpha. */
  weight: number;
}

/**
 * The decals covering world point `(px, py, pz)` on a surface whose unit
 * normal is `(sx, sy, sz)`, bottom layer first -- a term-for-term mirror of
 * unified.frag's `applyDecals`, walking the same bin.
 *
 * `limit` mirrors the shader's `MAX_DECALS_PER_FRAGMENT`. Like the shader,
 * the walk runs from the top of the stack down, so when more than `limit`
 * decals cover a point it is the BOTTOM ones that are left out. (The shader
 * also skips fully transparent texels and stops once the stack is opaque;
 * neither can be known here without the image.)
 */
export function decalSamplesAt(
  store: DecalStore,
  px: number,
  py: number,
  pz: number,
  sx: number,
  sy: number,
  sz: number,
  limit = 8,
): DecalSample[] {
  const out: DecalSample[] = [];
  const grid = store.grid;
  if (store.count <= 0 || grid.binsX <= 0) return out;
  const gx = Math.floor((px - grid.originX) / grid.binSize);
  const gz = Math.floor((pz - grid.originZ) / grid.binSize);
  if (gx < 0 || gz < 0 || gx >= grid.binsX || gz >= grid.binsZ) return out;

  const data = store.data;
  const bin = gz * grid.binsX + gx;
  const start = data[bin];
  const end = data[bin + 1];
  const base = grid.binsX * grid.binsZ + 1;
  for (let k = end - 1; k >= start; k--) {
    const index = data[base + k];
    const o = (store.recordBase + index * DECAL_RECORD_TEXELS) * 4;
    const dx = px - data[o];
    const dy = py - data[o + 1];
    const dz = pz - data[o + 2];
    const along = dx * data[o + 12] + dy * data[o + 13] + dz * data[o + 14];
    if (Math.abs(along) > data[o + 15]) continue;
    const u = dx * data[o + 4] + dy * data[o + 5] + dz * data[o + 6] + 0.5;
    if (u < 0 || u >= 1) continue;
    const v = dx * data[o + 8] + dy * data[o + 9] + dz * data[o + 10] + 0.5;
    if (v < 0 || v >= 1) continue;
    const facing = sx * data[o + 12] + sy * data[o + 13] + sz * data[o + 14];
    const fade = Math.max(
      0,
      Math.min(1, (facing - data[o + 11]) / DECAL_FACE_FADE),
    );
    if (fade <= 0) continue;
    const fw = data[o + 18];
    const fh = data[o + 19];
    out.push({
      index,
      u,
      v,
      texelX: data[o + 16] + Math.min(Math.floor(u * fw), fw - 1),
      texelY: data[o + 17] + Math.min(Math.floor(v * fh), fh - 1),
      weight: data[o + 3] * fade,
    });
    if (out.length >= limit) break;
  }
  return out.reverse();
}
