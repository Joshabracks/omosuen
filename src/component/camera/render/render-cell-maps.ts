import { AtlasManagerT } from '../../atlas-manager';
import { CellMapT, CellMap, rebuildDirtyChunks } from '../../cell-map';
import { LightT } from '../../light';
import { VisionSourceT } from '../../vision-source';
import { VisibilityVolumeT } from '../../visibility-volume';
import { FogOfWarT } from '../../fog-of-war';
import { NexusT } from '../../nexus';
import { TextureMapT } from '../../texture-map';
import { TransformT } from '../../transform';
import { rawOf } from '../../types';
import { CameraT } from '../data';
import {
  setAngleUniform,
  setOrbitYawUniform,
  setLightUniforms,
} from './light-uniforms';
import {
  bindVisibilityUniforms,
  getVisibilityFrame,
} from './visibility-uniforms';
import { sweepExploredCells } from './explored-sweep';
import { bindDecalUniforms } from './decal-uniforms';
import { fogUsesExploredHistory, setFogUniforms } from './fog-uniforms';
import { computeSolidityMap } from './visibility-mask';
import {
  OCCUPANCY_TABLE_SIZE,
  shapeOccupancyTable,
  shapeOccupancyVersion,
} from '../../cell-map/shape-occupancy';
import { cellStoreGeneration } from './wasm';
import {
  isProfilingEnabled,
  recordComponentUpdate,
} from '../../../loop/profile';
import { getFrameCount } from '../../../loop/manager';

/** A resolved atlas frame: normalized UV bounds, pixel size, and atlas page. */
interface ResolvedFrame {
  bounds: [number, number, number, number];
  size: [number, number];
  atlasIndex: number;
}

/** A `ResolvedFrame` and the inputs it was worked out from. */
interface CachedFrame extends ResolvedFrame {
  x: number;
  y: number;
  w: number;
  h: number;
  atlasSize: number;
}

/**
 * One resolved frame per packed frame, refilled in place when the frame's
 * place in the atlas changes. The draw loop resolves up to sixteen of these
 * per material range per chunk per frame, so building a new object and two
 * arrays each time was megabytes of garbage a second. A result is read within
 * the same draw and never kept.
 */
const resolvedFrames = new WeakMap<object, CachedFrame>();

/** The chunk bounds tested against the render volume; reused per chunk. */
const chunkMinScratch = { x: 0, y: 0, z: 0 };
const chunkMaxScratch = { x: 0, y: 0, z: 0 };

/**
 * Uploads a frame's atlas bounds / pixel size. Written out by index: spreading
 * the array into the call builds an argument list per call where the draw
 * loop is not optimized, and it is called a dozen times per material range.
 */
function setFrameBounds(
  gl: WebGL2RenderingContext,
  location: WebGLUniformLocation | null,
  frame: ResolvedFrame,
): void {
  const b = frame.bounds;
  gl.uniform4f(location, b[0], b[1], b[2], b[3]);
}

function setFrameSize(
  gl: WebGL2RenderingContext,
  location: WebGLUniformLocation | null,
  frame: ResolvedFrame,
): void {
  gl.uniform2f(location, frame.size[0], frame.size[1]);
}

/** The raw texture map registered under `key` (a Proxy read allocates). */
function rawTextureMap(
  cache: Map<string, TextureMapT>,
  key: string | undefined,
): TextureMapT | undefined {
  if (!key) return undefined;
  const found = cache.get(key);
  return found ? rawOf(found) : undefined;
}

/** Warn-once guard for per-side frames that resolve to a different atlas page. */
let warnedCrossAtlasFrame = false;

/** cos(30deg) — constant horizontal spread of the axonometric projection (see unified.vert). */
const ISO_H = 0.8660254;

/**
 * Snaps camera position to FBO pixel boundaries so the pixel grid
 * is locked to world space instead of screen space during panning.
 */
export function snapCameraPosition(
  camX: number,
  camY: number,
  pixelScale: number,
  zoom: number,
): { x: number; y: number; remainderX: number; remainderY: number } {
  if (pixelScale <= 1)
    return { x: camX, y: camY, remainderX: 0, remainderY: 0 };
  const snapSize = pixelScale / zoom;
  const snappedX = Math.floor(camX / snapSize) * snapSize;
  const snappedY = Math.floor(camY / snapSize) * snapSize;
  return {
    x: snappedX,
    y: snappedY,
    remainderX: camX - snappedX,
    remainderY: camY - snappedY,
  };
}

type Vec3 = { x: number; y: number; z: number };

/** Axis-aligned min/max box in world space. */
interface WorldAABB {
  min: Vec3;
  max: Vec3;
}

/** World chunk-coordinate range that could intersect the volume, calculated directly from its AABB -- not scanned from what's resident. */
function chunkCandidateRange(
  aabb: WorldAABB,
  chunkSize: Vec3,
  cellSize: Vec3,
): {
  minCx: number;
  maxCx: number;
  minCy: number;
  maxCy: number;
  minCz: number;
  maxCz: number;
} {
  return {
    minCx: Math.floor(aabb.min.x / (chunkSize.x * cellSize.x)),
    maxCx: Math.floor(aabb.max.x / (chunkSize.x * cellSize.x)),
    minCy: Math.floor(aabb.min.y / (chunkSize.y * cellSize.y)),
    maxCy: Math.floor(aabb.max.y / (chunkSize.y * cellSize.y)),
    minCz: Math.floor(aabb.min.z / (chunkSize.z * cellSize.z)),
    maxCz: Math.floor(aabb.max.z / (chunkSize.z * cellSize.z)),
  };
}

/**
 * True if a chunk's world-space box (`min`/`max`) has no overlap with the
 * render volume -- a trivial separating-axis reject on each of the three
 * world axes (the volume is a plain axis-aligned box, so this replaces what
 * used to be a full oriented-frustum plane test).
 */
function aabbOutsideVolume(min: Vec3, max: Vec3, volume: WorldAABB): boolean {
  return (
    max.x < volume.min.x ||
    min.x > volume.max.x ||
    max.y < volume.min.y ||
    min.y > volume.max.y ||
    max.z < volume.min.z ||
    min.z > volume.max.z
  );
}

/**
 * Residency (window sizing) target, in chunks -- necessarily axis-aligned
 * (CellWindow's grid has no rotation concept), which now matches the render
 * volume's own shape exactly: the volume is already a world-space box
 * centered on the camera, so each axis's chunk radius is just that axis's
 * half-extent converted from world units to chunks.
 */
function worldHalfExtentToChunkRadius(
  halfExtent: Vec3,
  chunkSize: Vec3,
  cellSize: Vec3,
): Vec3 {
  return {
    x: Math.max(1, Math.ceil(halfExtent.x / (chunkSize.x * cellSize.x))),
    y: Math.max(1, Math.ceil(halfExtent.y / (chunkSize.y * cellSize.y))),
    z: Math.max(1, Math.ceil(halfExtent.z / (chunkSize.z * cellSize.z))),
  };
}

let cachedMaxTextureSize: number | null = null;

/** `gl.MAX_TEXTURE_SIZE` never changes for a given context -- query once, cache it. */
function getMaxTextureSize(gl: WebGL2RenderingContext): number {
  if (cachedMaxTextureSize === null) {
    cachedMaxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
  }
  return cachedMaxTextureSize;
}

let cachedMaxArrayTextureLayers: number | null = null;

/** `gl.MAX_ARRAY_TEXTURE_LAYERS` never changes for a given context -- query once, cache it. */
function getMaxArrayTextureLayers(gl: WebGL2RenderingContext): number {
  if (cachedMaxArrayTextureLayers === null) {
    cachedMaxArrayTextureLayers = gl.getParameter(
      gl.MAX_ARRAY_TEXTURE_LAYERS,
    ) as number;
  }
  return cachedMaxArrayTextureLayers;
}

/** Warn-once guard for `clampRadiusToTextureLimit` actually binding. */
let warnedTextureClamp = false;

/**
 * `uploadSolidity`/`uploadCellEmissionColorTexture` (below) pack the
 * window's 3D data into a `TEXTURE_2D_ARRAY` (width=windowSize.x,
 * height=windowSize.y, depth/layers=windowSize.z) -- each axis has its own
 * independent GPU limit (X/Y against `gl.MAX_TEXTURE_SIZE`, Z against
 * `gl.MAX_ARRAY_TEXTURE_LAYERS`), unlike the old 2D-packed layout where Y and
 * Z shared one multiplicative budget. A failed `texImage3D` call leaves the
 * OLD, smaller texture content in place while the shader samples it against
 * the NEW, larger window uniforms -- corrupting reveal/occlusion rendering
 * across most of the map. Must be clamped before a resize is ever applied,
 * not just before upload.
 */
function clampRadiusToTextureLimit(
  radius: { x: number; y: number; z: number },
  chunkSize: { x: number; y: number; z: number },
  maxTextureSize: number,
  maxArrayLayers: number,
): { x: number; y: number; z: number } {
  let rx = radius.x;
  let ry = radius.y;
  let rz = radius.z;
  while ((2 * rx + 1) * chunkSize.x > maxTextureSize && rx > 0) rx--;
  while ((2 * ry + 1) * chunkSize.y > maxTextureSize && ry > 0) ry--;
  while ((2 * rz + 1) * chunkSize.z > maxArrayLayers && rz > 0) rz--;
  return { x: rx, y: ry, z: rz };
}

/**
 * Settle-debounce state for `autoResizeFromZoom`, keyed per cell-map. A
 * `WeakMap` so it never leaks if a cell-map is disposed.
 */
const pendingResize = new WeakMap<
  CellMapT,
  { radius: { x: number; y: number; z: number }; stableFrames: number }
>();
/** ~160ms at 60fps. See the "accepted tradeoff" note where this is used. */
const RESIZE_SETTLE_FRAMES = 10;

/**
 * Extra chunk-radius requested on X/Z (not Y) beyond what the render volume
 * itself needs, so a ring of terrain just outside the visible cull volume is
 * already generated (meshed + GPU-uploaded) before the camera reaches it.
 * The cull test (`aabbOutsideVolume`) is unchanged, so this buffer ring is
 * resident but not drawn until the camera actually reaches it.
 */
const CHUNK_GENERATION_BUFFER = 1;

/**
 * Frame on which each cell-map's window last committed a shift, so the
 * fog-of-war sweep can be held off that frame (see its skip below). Keyed per
 * cell-map and stamped with the frame counter rather than tracked as a local,
 * because `renderCellMaps` runs once per CAMERA: only the first camera's
 * `advanceWindowGeneration` call observes the commit, so a local flag would
 * let a second camera run the sweep on the commit frame anyway. A `WeakMap`
 * so it never leaks if a cell-map is disposed.
 */
const lastCommitFrame = new WeakMap<CellMapT, number>();

/**
 * `computeVisibleWindowRadius`'s target is continuous (zoom/tilt/yaw all feed
 * it) and can cross several integer chunk-radius boundaries in a single zoom
 * gesture, since zoom decays smoothly frame-to-frame rather than jumping.
 * Applying every intermediate value would fire a full, expensive resize
 * (WASM store dump/reload + full remesh) per boundary crossed. Instead, only
 * report "apply this" once `target` has been identical for
 * `RESIZE_SETTLE_FRAMES` consecutive frames, coalescing an entire gesture
 * into at most one real resize, right after motion settles. Tradeoff: the
 * window can lag the true needed size by up to ~160ms during fast zooming,
 * meaning the edge could be transiently visible for a moment — standard,
 * expected pop-in for a windowed/streamed world, traded deliberately against
 * resizing on every single frame of a zoom animation.
 */
function shouldApplyResize(
  cellMap: CellMapT,
  target: { x: number; y: number; z: number },
): boolean {
  const pending = pendingResize.get(cellMap);
  const same =
    pending &&
    pending.radius.x === target.x &&
    pending.radius.y === target.y &&
    pending.radius.z === target.z;
  if (same) {
    pending.stableFrames++;
  } else {
    pendingResize.set(cellMap, { radius: { ...target }, stableFrames: 1 });
  }
  return (
    (pendingResize.get(cellMap)?.stableFrames ?? 0) >= RESIZE_SETTLE_FRAMES
  );
}

/**
 * Makes sure the camera's per-cell GRID texture exists at this window size,
 * with a region half if one is needed. Returns whether it was (re)allocated.
 *
 * The grid is ONE R8UI `TEXTURE_2D_ARRAY` (unit 3, `u_cellGrid`) holding two
 * per-cell bytes that used to be two textures on two samplers:
 *
 *   rows [0, Y)    solidity, straight from the WASM buffer
 *   rows [Y, 2Y)   region index, straight from the region channel
 *
 * width = windowX, layers = windowZ, and layer z, texel (x, y) is cell
 * (x, y, z) in both halves -- exactly each source buffer's own layout
 * (z-outermost, then y, then x), which is why the halves are stacked along Y
 * rather than interleaved: each one still uploads with no JS-side repacking
 * and on its own schedule. Y is stacked rather than the layer count because
 * a window is far shorter than it is wide, and array layers are the tighter
 * GL limit.
 *
 * The region half is allocated only once some cell carries a region, and is
 * then kept (a scene without regions pays nothing for it). A fresh allocation
 * is all zeros -- air, no region -- and resets both halves' tracked versions,
 * so whichever half is not being uploaded right now is re-sent by its own
 * block.
 */
function ensureCellGrid(
  gl: WebGL2RenderingContext,
  camera: CameraT,
  size: { x: number; y: number; z: number },
  needRegion: boolean,
): boolean {
  const res = camera.glResources;
  const dims = res.cellGridDims;
  const sameDims =
    !!dims && dims.x === size.x && dims.y === size.y && dims.z === size.z;
  if (
    res.visibilityTexture &&
    sameDims &&
    (res.cellGridHasRegion || !needRegion)
  ) {
    return false;
  }
  const withRegion = needRegion || res.cellGridHasRegion;
  if (!res.visibilityTexture) res.visibilityTexture = gl.createTexture();
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, res.visibilityTexture);
  gl.texImage3D(
    gl.TEXTURE_2D_ARRAY,
    0,
    gl.R8UI,
    size.x,
    size.y * (withRegion ? 2 : 1),
    size.z,
    0,
    gl.RED_INTEGER,
    gl.UNSIGNED_BYTE,
    null,
  );
  // Integer textures cannot be linearly filtered at all -- a LINEAR filter
  // makes them INCOMPLETE and they sample as zero, silently. NEAREST is both
  // required and exactly what these values want.
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
  res.cellGridDims = { x: size.x, y: size.y, z: size.z };
  res.cellGridHasRegion = withRegion;
  res.solidityGeneration = -1;
  res.solidityDims = null;
  res.cellRegionIndexVersion = -1;
  return true;
}

/**
 * Writes the solidity half of the grid (see `ensureCellGrid`) from the WASM
 * solidity buffer, whose layout is the texture's own.
 */
function uploadSolidity(
  gl: WebGL2RenderingContext,
  camera: CameraT,
  mask: Uint8Array,
  windowSize: { x: number; y: number; z: number },
): void {
  ensureCellGrid(gl, camera, windowSize, false);
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, camera.glResources.visibilityTexture);
  // The mask is tightly packed; default UNPACK_ALIGNMENT (4) would expect each
  // row padded to a multiple of 4 bytes and reject maps whose width isn't a multiple
  // of 4 ("ArrayBufferView not big enough"). Force tight row packing.
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texSubImage3D(
    gl.TEXTURE_2D_ARRAY,
    0,
    0,
    0,
    0,
    windowSize.x,
    windowSize.y,
    windowSize.z,
    gl.RED_INTEGER,
    gl.UNSIGNED_BYTE,
    mask,
  );
}

/**
 * Brings the solidity half up to the store's current generation, if it is
 * behind. Also run after the region block, which can reallocate the grid.
 */
function syncSolidity(
  gl: WebGL2RenderingContext,
  camera: CameraT,
  solidityMap: Uint8Array,
  windowSize: { x: number; y: number; z: number },
): boolean {
  const res = camera.glResources;
  const generation = cellStoreGeneration();
  const dims = res.solidityDims;
  if (
    res.solidityGeneration === generation &&
    dims &&
    dims.x === windowSize.x &&
    dims.y === windowSize.y &&
    dims.z === windowSize.z
  ) {
    return false;
  }
  uploadSolidity(gl, camera, solidityMap, windowSize);
  res.solidityGeneration = generation;
  res.solidityDims = { x: windowSize.x, y: windowSize.y, z: windowSize.z };
  return true;
}

/**
 * Uploads the shape occupancy table (`cell-map/shape-occupancy.ts`) when it
 * has changed, and binds it on unit 9 -- the unit the region sampler held
 * before it moved into the grid. RG32UI, 256 x 1: texel = solidity byte.
 */
function syncShapeOccupancy(gl: WebGL2RenderingContext, camera: CameraT): void {
  const res = camera.glResources;
  gl.activeTexture(gl.TEXTURE9);
  if (!res.shapeOccupancyTexture) {
    res.shapeOccupancyTexture = gl.createTexture();
    res.shapeOccupancyVersion = -1;
  }
  gl.bindTexture(gl.TEXTURE_2D, res.shapeOccupancyTexture);
  const version = shapeOccupancyVersion();
  if (res.shapeOccupancyVersion === version) return;
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RG32UI,
    OCCUPANCY_TABLE_SIZE,
    1,
    0,
    gl.RG_INTEGER,
    gl.UNSIGNED_INT,
    shapeOccupancyTable(),
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  res.shapeOccupancyVersion = version;
}

/**
 * Builds the RGBA8 per-cell emission-color texture data from a cell-map's
 * `emissionColorMap` (packed (r<<16)|(g<<8)|b), flattened `x` + `y·mapX` +
 * `z·mapX·mapY` — the same order the fragment shader unflattens in
 * `cellEmissionColorAt`. Returns the byte buffer and whether any cell is non-black
 * (so an all-black map skips upload + shader term entirely).
 */
/**
 * Scratch buffer for the whole-window emission rebuild, reused across calls.
 * A window-sized RGBA8 buffer is multiple megabytes, and a full rebuild fires
 * on every window-shift commit -- the frame least able to absorb an allocation
 * of that size plus the collection that eventually follows it.
 */
let emissionBytesScratch: Uint8Array | null = null;

function buildCellEmissionColorBytes(cellMap: CellMapT): {
  bytes: Uint8Array;
  hasAny: boolean;
} {
  const packed = cellMap.emissionColorMap.value;
  const needed = packed.length * 4;
  if (emissionBytesScratch === null || emissionBytesScratch.length !== needed) {
    emissionBytesScratch = new Uint8Array(needed);
  }
  const bytes = emissionBytesScratch;
  let hasAny = false;
  for (let i = 0; i < packed.length; i++) {
    const p = packed[i] | 0;
    if (p !== 0) hasAny = true;
    bytes[i * 4] = (p >> 16) & 0xff;
    bytes[i * 4 + 1] = (p >> 8) & 0xff;
    bytes[i * 4 + 2] = p & 0xff;
    bytes[i * 4 + 3] = 255;
  }
  return { bytes, hasAny };
}

function uploadCellEmissionColorTexture(
  gl: WebGL2RenderingContext,
  camera: CameraT,
  bytes: Uint8Array,
  windowSize: { x: number; y: number; z: number },
): void {
  if (!camera.glResources.cellEmissionColorTexture) {
    camera.glResources.cellEmissionColorTexture = gl.createTexture();
  }
  // Unit 6 -- deliberately not 4, which the sprite draw path (render-sprites.ts)
  // uses for its own u_emissionTexture (sampler2D). Uniform values persist across
  // draw calls, so sharing a unit with a differently-typed sampler elsewhere in this
  // program throws GL_INVALID_OPERATION ("two textures of different types use the
  // same sampler location") the moment both uniforms have been set at least once.
  gl.activeTexture(gl.TEXTURE6);
  gl.bindTexture(
    gl.TEXTURE_2D_ARRAY,
    camera.glResources.cellEmissionColorTexture,
  );
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage3D(
    gl.TEXTURE_2D_ARRAY,
    0,
    gl.RGBA8,
    windowSize.x,
    windowSize.y,
    windowSize.z,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    bytes,
  );
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
}

/**
 * Patches only the individual cells changed since `fromVersion` into the
 * camera's existing per-cell emission-color texture via texSubImage3D — the
 * delta counterpart to buildCellEmissionColorBytes/uploadCellEmissionColorTexture,
 * mirroring uploadAtlasDelta's structure (atlas-textures.ts). Reads each
 * cell's CURRENT value from cellMap.emissionColorMap at upload time (not a
 * value cached in the dirty-region entry), so multiple writes to the same
 * cell between two camera uploads correctly collapse to the latest color --
 * same reasoning as uploadAtlasDelta re-reading pixels from the retained
 * canvas instead of trusting a stale cached copy. Caller guarantees a
 * texture already exists and this camera is at/after
 * cellMap.emissionColorFullVersion; otherwise uploadCellEmissionColorTexture
 * (full) must be used instead.
 *
 * Deliberately NOT batching/merging adjacent dirty cells into larger
 * sub-boxes: the target usage (a hover highlight, a handful of selection
 * cells, at most a couple hundred for a zone-glow batch) makes N small
 * texSubImage3D calls in one frame cheap relative to one full-window
 * texImage3D rebuild -- coalescing would add real complexity to solve a
 * problem this cap size doesn't actually have.
 */
function uploadCellEmissionColorDelta(
  gl: WebGL2RenderingContext,
  camera: CameraT,
  cellMap: CellMapT,
  fromVersion: number,
): void {
  gl.activeTexture(gl.TEXTURE6);
  gl.bindTexture(
    gl.TEXTURE_2D_ARRAY,
    camera.glResources.cellEmissionColorTexture,
  );
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const { x: mx, y: my } = cellMap.mapSize;
  const packedValues = cellMap.emissionColorMap.value;
  const texel = new Uint8Array(4);
  texel[3] = 255;
  for (const region of cellMap.emissionColorDirtyRegions) {
    if (region.version <= fromVersion) continue;
    const packed =
      packedValues[region.z * my * mx + region.y * mx + region.x] | 0;
    texel[0] = (packed >> 16) & 0xff;
    texel[1] = (packed >> 8) & 0xff;
    texel[2] = packed & 0xff;
    // hasAny only ever flips false→true here, never back to false -- a
    // delta write is never allowed to *decrease* what a full rebuild
    // already established. If every colored cell later reverts to black,
    // hasAny stays (harmlessly) true until the next full rebuild (a window
    // shift or a cap overflow) recomputes it exactly. This is the one
    // deliberate divergence from the old per-write-exact-recompute
    // behavior -- never wrong (never hides real color), at worst briefly
    // conservative.
    if (packed !== 0) camera.glResources.cellEmissionColorHasAny = true;
    // No painted-chunk bookkeeping any more: it existed so a window shift
    // could clear the texels it had painted, and a shift no longer disturbs
    // them. `region` is already a slot coordinate (see `setEmissionColor`), so
    // the buffer read above and this texel write address the same cell.
    gl.texSubImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      region.x,
      region.y,
      region.z,
      1,
      1,
      1,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      texel,
    );
  }
}

/**
 * Scratch buffer for the whole-window region-index rebuild. One byte per cell
 * rather than four -- the channel is a single R8UI value -- but the same reuse
 * reasoning as `emissionBytesScratch`: a full rebuild fires on window-shift
 * commits, the frame least able to absorb a multi-megabyte allocation.
 */
let regionBytesScratch: Uint8Array | null = null;

/**
 * Packs `regionIndexMap` into R8UI bytes, and reports whether any cell carries
 * a non-zero index (an all-zero map skips the upload and the shader term).
 */
function buildCellRegionIndexBytes(cellMap: CellMapT): {
  bytes: Uint8Array;
  hasAny: boolean;
} {
  const packed = cellMap.regionIndexMap.value;
  if (
    regionBytesScratch === null ||
    regionBytesScratch.length !== packed.length
  ) {
    regionBytesScratch = new Uint8Array(packed.length);
  }
  const bytes = regionBytesScratch;
  let hasAny = false;
  for (let i = 0; i < packed.length; i++) {
    const v = packed[i] & 0xff;
    if (v !== 0) hasAny = true;
    bytes[i] = v;
  }
  return { bytes, hasAny };
}

/**
 * Writes the region half of the grid (see `ensureCellGrid`), allocating that
 * half if this is the first region the camera has seen. Returns whether the
 * grid was reallocated, in which case the solidity half is blank again.
 */
function uploadCellRegionIndexTexture(
  gl: WebGL2RenderingContext,
  camera: CameraT,
  bytes: Uint8Array,
  windowSize: { x: number; y: number; z: number },
): boolean {
  const reallocated = ensureCellGrid(gl, camera, windowSize, true);
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, camera.glResources.visibilityTexture);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texSubImage3D(
    gl.TEXTURE_2D_ARRAY,
    0,
    0,
    windowSize.y,
    0,
    windowSize.x,
    windowSize.y,
    windowSize.z,
    gl.RED_INTEGER,
    gl.UNSIGNED_BYTE,
    bytes,
  );
  return reallocated;
}

/**
 * Delta counterpart to the two above -- patches only the cells changed since
 * `fromVersion`. Re-reads each cell's CURRENT value at upload time rather than
 * trusting a value cached in the dirty entry, so repeated writes to one cell
 * between uploads collapse to the latest. Mirrors
 * `uploadCellEmissionColorDelta`, including its `hasAny` monotonic-true rule.
 */
function uploadCellRegionIndexDelta(
  gl: WebGL2RenderingContext,
  camera: CameraT,
  cellMap: CellMapT,
  fromVersion: number,
): void {
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, camera.glResources.visibilityTexture);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const { x: mx, y: my } = cellMap.mapSize;
  const values = cellMap.regionIndexMap.value;
  const texel = new Uint8Array(1);
  for (const region of cellMap.regionIndexDirtyRegions) {
    if (region.version <= fromVersion) continue;
    const v = values[region.z * my * mx + region.y * mx + region.x] & 0xff;
    texel[0] = v;
    if (v !== 0) camera.glResources.cellRegionIndexHasAny = true;
    // `region` is already a slot coordinate (see `setRegionIndex`), so the
    // buffer read above and this texel write address the same cell. The
    // region half starts one window-height up the grid.
    gl.texSubImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      region.x,
      region.y + my,
      region.z,
      1,
      1,
      1,
      gl.RED_INTEGER,
      gl.UNSIGNED_BYTE,
      texel,
    );
  }
}

/**
 * Builds the R8 fog-of-war "explored" texture data from a cell-map's
 * `exploredMap` -- one byte per CELL, same resolution and flattening order
 * (x + y·mapX + z·mapX·mapY) as the solidity and emission-color textures, and
 * like them toroidally addressed, so a texel's coordinate is a SLOT.
 */
function buildExploredBytes(cellMap: CellMapT): Uint8Array {
  const values = cellMap.exploredMap.value;
  const bytes = new Uint8Array(values.length);
  for (let i = 0; i < values.length; i++) {
    bytes[i] = values[i] ? 255 : 0;
  }
  return bytes;
}

function uploadExploredTexture(
  gl: WebGL2RenderingContext,
  camera: CameraT,
  bytes: Uint8Array,
  mapSize: { x: number; y: number; z: number },
): void {
  if (!camera.glResources.exploredTexture) {
    camera.glResources.exploredTexture = gl.createTexture();
  }
  // Unit 7 -- distinct from every other sampler already bound in this
  // program (0: albedo, 3: solidity, 6: emission color; the sprite draw
  // path separately claims unit 4 for u_emissionTexture).
  gl.activeTexture(gl.TEXTURE7);
  gl.bindTexture(gl.TEXTURE_3D, camera.glResources.exploredTexture);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage3D(
    gl.TEXTURE_3D,
    0,
    gl.R8,
    mapSize.x,
    mapSize.y,
    mapSize.z,
    0,
    gl.RED,
    gl.UNSIGNED_BYTE,
    bytes,
  );
  // TEXTURE_3D, not TEXTURE_2D_ARRAY. On a 2D ARRAY, LINEAR interpolates only
  // s and t -- layer selection is always nearest and TEXTURE_WRAP_R is inert.
  // With the layer axis carrying world Z, that gave a smooth gradient across
  // one horizontal axis and a hard quantized line across the other, which is
  // exactly the artifact this fixes. Only a true 3D texture filters all three.
  //
  // Sampled with NEAREST all the same: the buffer is toroidal, so hardware
  // filtering would blend the two opposite edges together across the wrap seam
  // into a hard line INSIDE the visible window. `exploredAt` does the
  // trilinear blend itself, wrapping each of its eight samples independently.
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
}

/**
 * Scratch for one chunk's worth of explored bytes, grown to the high-water
 * chunk volume so a delta upload allocates nothing per frame.
 */
let exploredChunkScratch = new Uint8Array(0);

/**
 * Patches the chunks changed since `fromVersion` into the camera's existing
 * explored texture, one `texSubImage3D` per chunk covering that chunk's whole
 * CELL subvolume.
 *
 * Unlike `uploadCellEmissionColorDelta`, which writes a single texel per
 * logged region, this uploads a whole chunk per region: the data is per cell
 * but the dirty log is per chunk, because one vision sweep dirties on the
 * order of a thousand cells at once (see `cmExploredDirtyRegions`). A vision
 * sphere spans only a handful of chunks, so this is a few small uploads.
 *
 * Both the source buffer and the destination texels are toroidally addressed,
 * and window dimensions are a whole number of chunks, so a chunk occupies a
 * contiguous chunk-aligned box in slot space and never straddles the wrap.
 */
function uploadExploredDelta(
  gl: WebGL2RenderingContext,
  camera: CameraT,
  cellMap: CellMapT,
  fromVersion: number,
): void {
  gl.activeTexture(gl.TEXTURE7);
  gl.bindTexture(gl.TEXTURE_3D, camera.glResources.exploredTexture);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

  const { x: mx, y: my, z: mz } = cellMap.mapSize;
  const cs = cellMap.chunkSize;
  const values = cellMap.exploredMap.value;
  const volume = cs.x * cs.y * cs.z;
  if (exploredChunkScratch.length < volume) {
    exploredChunkScratch = new Uint8Array(volume);
  }
  const scratch = exploredChunkScratch;

  for (const region of cellMap.exploredDirtyRegions) {
    if (region.version <= fromVersion) continue;
    const ox = region.x * cs.x;
    const oy = region.y * cs.y;
    const oz = region.z * cs.z;
    // A window resize can shrink the grid under a stale entry; skip rather
    // than upload out of bounds. The matching full-version bump makes these
    // safe to drop instead of having to invalidate them.
    if (ox + cs.x > mx || oy + cs.y > my || oz + cs.z > mz) continue;

    let w = 0;
    for (let z = 0; z < cs.z; z++) {
      const zBase = (oz + z) * my * mx;
      for (let y = 0; y < cs.y; y++) {
        let src = zBase + (oy + y) * mx + ox;
        for (let x = 0; x < cs.x; x++) {
          scratch[w++] = values[src++] ? 255 : 0;
        }
      }
    }
    gl.texSubImage3D(
      gl.TEXTURE_3D,
      0,
      ox,
      oy,
      oz,
      cs.x,
      cs.y,
      cs.z,
      gl.RED,
      gl.UNSIGNED_BYTE,
      scratch,
      0,
    );
  }
}

/**
 * Renders all cell-maps using chunk-based batched rendering.
 * Each chunk has a pre-built mesh with hidden face culling and greedy meshing applied.
 * Indices are grouped by material for efficient multi-material draw calls.
 */
/**
 * Ids live in a 16-bit channel of the camera's id attachment, so anything at or
 * above 65536 silently truncates. Warned once rather than per draw call —
 * per-frame logging would bury the message it is trying to deliver.
 */
let oversizedIdWarned = false;
export function warnOversizedId(id: number): number {
  if (id > 0xffff && !oversizedIdWarned) {
    oversizedIdWarned = true;
    console.warn(
      `[camera] id ${id} exceeds the 16-bit per-texel id mask and will wrap; ` +
        'keep material indices and sprite shaderIds below 65536.',
    );
  }
  return id;
}

export function renderCellMaps(
  camera: CameraT,
  cellMaps: CellMapT[],
  cameraTransform: TransformT,
  sceneRoot: NexusT,
  gl: WebGL2RenderingContext,
  textureMapCache: Map<string, TextureMapT>,
  lights: LightT[],
  visionSources: VisionSourceT[],
  visibilityVolumes: VisibilityVolumeT[],
  sinA: number,
  heightScale: number,
  cosYaw: number,
  sinYaw: number,
  // Something outside this pass reads the solidity texture this frame (a
  // `killOnSolid` particle effect), so keep it current even when neither fog
  // nor a depth cue needs it.
  forceSolidity = false,
): void {
  const program = camera.glResources.unifiedProgram;
  if (!program) {
    console.warn('[camera] Unified shader program not initialized');
    return;
  }

  // Everything from here to the per-cell-map loop is this camera's one-time
  // setup: ~60 getUniformLocation calls, light and vision uniform uploads, the
  // material colour table, GL state. Timed as a whole so it stops hiding
  // inside the render phase -- uniform locations in particular are re-queried
  // every frame rather than cached, and that has never been measured.
  const prologueT0 = isProfilingEnabled() ? performance.now() : 0;

  // Enable depth testing for 3D rendering with depth writes enabled
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LESS);
  gl.depthMask(true);

  // Enable backface culling
  gl.enable(gl.CULL_FACE);
  gl.cullFace(gl.BACK);

  // Blending, stated rather than inherited. This pass used to set no blend
  // state at all, so what it got depended on who ran before it: the sprite pass
  // leaves BLEND enabled and never restores it, while the post-process pass
  // disables it. The result was that frame 1 drew cells unblended and every
  // frame after drew them blended -- a visible first-frame difference for any
  // material with a non-opaque albedo.
  //
  // Enabled (not disabled) deliberately: blended is what every frame after the
  // first has always produced, so this pins the behaviour everyone has actually
  // been seeing rather than changing it.
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  gl.useProgram(program);

  // Pin the integer id sampler to its own texture unit. This pass never samples
  // it, but leaving it at its default of 0 puts a usampler2D on the same unit as
  // u_albedoTexture (a float sampler2D) -- two sampler types on one unit is
  // invalid, and the result is that every cell draw call silently fails: no GL
  // error, no warning, just an empty framebuffer.
  //
  // It went unnoticed at first because a scene WITH sprites hides it: the sprite
  // pass sets this uniform to 8, and the value persists on the program, so only
  // frame 1 was affected. A scene with no sprites never sets it and renders
  // nothing at all.
  //
  // Bound to null deliberately -- the cell FBO's id attachment IS the render
  // target here, so binding the real texture would be the feedback loop that
  // PHASE 1 in render/index.ts exists to prevent.
  gl.activeTexture(gl.TEXTURE8);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.uniform1i(gl.getUniformLocation(program, 'u_cellIdTexture'), 8);

  // Set render mode to 0 (cells)
  if (camera.glResources.renderModeLocation) {
    gl.uniform1i(camera.glResources.renderModeLocation, 0);
  }

  // Get attribute locations
  const aPosition = gl.getAttribLocation(program, 'a_position');
  const aNormal = gl.getAttribLocation(program, 'a_normal');
  const aUv = gl.getAttribLocation(program, 'a_uv');
  const aOrigPosition = gl.getAttribLocation(program, 'a_origPosition');
  const aEmission = gl.getAttribLocation(program, 'a_emission');
  const aTrueFaceDir = gl.getAttribLocation(program, 'a_trueFaceDir');

  // Get uniform locations
  const uViewportSize = gl.getUniformLocation(program, 'u_viewportSize');
  const uCameraPosition = gl.getUniformLocation(program, 'u_cameraPosition');
  const uZoom = gl.getUniformLocation(program, 'u_zoom');
  // World-space camera position, for computeSpecular's view vector. Shared with
  // the sprite pass, which declares its own location for the same uniform.
  const uCameraWorldPos = gl.getUniformLocation(program, 'u_cameraWorldPos');
  const uCellSize = gl.getUniformLocation(program, 'u_cellSize');
  // Size/origin of the currently-resident cell-map window. Used by the
  // fragment shader's reveal/occlusion sampling (u_windowSize/u_windowOrigin,
  // in cell units) and by the vertex shader's position offset + depth-bias
  // recentering (u_windowSize/u_worldOffset, in world/continuous units).
  // u_windowSize (cell units) is shared between both stages; u_windowOrigin
  // (cell units) and u_worldOffset (world units, cellSize-scaled) are
  // deliberately separate uniforms with different units — do not conflate
  // them.
  const uWindowSize = gl.getUniformLocation(program, 'u_windowSize');
  const uWindowOrigin = gl.getUniformLocation(program, 'u_windowOrigin');
  const uWindowWrapOffset = gl.getUniformLocation(
    program,
    'u_windowWrapOffset',
  );
  const uWorldOffset = gl.getUniformLocation(program, 'u_worldOffset');
  const uAlbedoTexture = gl.getUniformLocation(program, 'u_albedoTexture');
  const uNormalTexture = gl.getUniformLocation(program, 'u_normalTexture');
  const uHasNormal = gl.getUniformLocation(program, 'u_hasNormal');

  // Per-side (per-triplanar-plane) frame uniforms.
  // Plane <-> visible side: YZ = +X (south-east), XZ = +Y (up), XY = +Z (south-west)
  const uAlbedoBoundsYZ = gl.getUniformLocation(program, 'u_albedoBoundsYZ');
  const uAlbedoBoundsXZ = gl.getUniformLocation(program, 'u_albedoBoundsXZ');
  const uAlbedoBoundsXY = gl.getUniformLocation(program, 'u_albedoBoundsXY');
  const uAlbedoSizeYZ = gl.getUniformLocation(program, 'u_albedoSizeYZ');
  const uAlbedoSizeXZ = gl.getUniformLocation(program, 'u_albedoSizeXZ');
  const uAlbedoSizeXY = gl.getUniformLocation(program, 'u_albedoSizeXY');
  const uNormalBoundsYZ = gl.getUniformLocation(program, 'u_normalBoundsYZ');
  const uNormalBoundsXZ = gl.getUniformLocation(program, 'u_normalBoundsXZ');
  const uNormalBoundsXY = gl.getUniformLocation(program, 'u_normalBoundsXY');
  const uNormalSizeYZ = gl.getUniformLocation(program, 'u_normalSizeYZ');
  const uNormalSizeXZ = gl.getUniformLocation(program, 'u_normalSizeXZ');
  const uNormalSizeXY = gl.getUniformLocation(program, 'u_normalSizeXY');

  // Per-material emissive texture (Part B) — same per-side layout as albedo/normal.
  const uEmissionTexture = gl.getUniformLocation(program, 'u_emissionTexture');
  const uHasEmissionTexture = gl.getUniformLocation(
    program,
    'u_hasEmissionTexture',
  );
  const uEmissionBoundsYZ = gl.getUniformLocation(
    program,
    'u_emissionBoundsYZ',
  );
  const uEmissionBoundsXZ = gl.getUniformLocation(
    program,
    'u_emissionBoundsXZ',
  );
  const uEmissionBoundsXY = gl.getUniformLocation(
    program,
    'u_emissionBoundsXY',
  );
  const uEmissionSizeYZ = gl.getUniformLocation(program, 'u_emissionSizeYZ');
  const uEmissionSizeXZ = gl.getUniformLocation(program, 'u_emissionSizeXZ');
  const uEmissionSizeXY = gl.getUniformLocation(program, 'u_emissionSizeXY');

  // Per-material PBR texture (metallic/roughness) — same per-side layout again.
  // Shares the u_materialTexture sampler with the sprite pass, bound to a
  // different unit per mode just as u_emissionTexture is.
  const uMaterialTexture = gl.getUniformLocation(program, 'u_materialTexture');
  const uHasCellMaterial = gl.getUniformLocation(program, 'u_hasCellMaterial');
  const uMaterialBoundsYZ = gl.getUniformLocation(
    program,
    'u_materialBoundsYZ',
  );
  const uMaterialBoundsXZ = gl.getUniformLocation(
    program,
    'u_materialBoundsXZ',
  );
  const uMaterialBoundsXY = gl.getUniformLocation(
    program,
    'u_materialBoundsXY',
  );
  const uMaterialSizeYZ = gl.getUniformLocation(program, 'u_materialSizeYZ');
  const uMaterialSizeXZ = gl.getUniformLocation(program, 'u_materialSizeXZ');
  const uMaterialSizeXY = gl.getUniformLocation(program, 'u_materialSizeXY');

  // Per-cell emission (highlight) color texture (Part A).
  const uHasCellEmissionColor = gl.getUniformLocation(
    program,
    'u_hasCellEmissionColor',
  );
  const uHasCellRegionIndex = gl.getUniformLocation(
    program,
    'u_hasCellRegionIndex',
  );
  const uCellEmissionColor = gl.getUniformLocation(
    program,
    'u_cellEmissionColor',
  );

  // UV-mode uniforms: when a draw range carries mesh UVs, sample the material's
  // base frame by v_uv instead of triplanar.
  const uUseMeshUV = gl.getUniformLocation(program, 'u_useMeshUV');
  const uCellIndex = gl.getUniformLocation(program, 'u_cellIndex');
  const uAlbedoBoundsBase = gl.getUniformLocation(
    program,
    'u_albedoBoundsBase',
  );
  const uNormalBoundsBase = gl.getUniformLocation(
    program,
    'u_normalBoundsBase',
  );

  // Per-fragment raycasting uniform locations (vision-source array uniforms
  // are cached/uploaded separately -- see visibility-uniforms.ts)
  const uCellGrid = gl.getUniformLocation(program, 'u_cellGrid');
  const uShapeOccupancy = gl.getUniformLocation(program, 'u_shapeOccupancy');
  // Per-cell-map fog-of-war opt-out -- see cellMap.revealExempt usage below.
  const uFogExempt = gl.getUniformLocation(program, 'u_fogExempt');
  const uExploredTexture = gl.getUniformLocation(program, 'u_exploredTexture');
  // Terrain-memory LOD: near tier (per-cell, window-cell resolution) and
  // far tier (per-chunk, chunk-grid resolution) captured material indices,
  // plus the small material-index -> flat-color lookup table both sample.

  // Depth-cue uniform locations (AO / cast shadow / height ramp; outline is post-process)
  const uAoWeight = gl.getUniformLocation(program, 'u_aoWeight');
  const uAoRadius = gl.getUniformLocation(program, 'u_aoRadius');
  const uAoScatter = gl.getUniformLocation(program, 'u_aoScatter');
  const uScatterType = gl.getUniformLocation(program, 'u_scatterType');
  const uShadowWeight = gl.getUniformLocation(program, 'u_shadowWeight');
  const uShadowDistance = gl.getUniformLocation(program, 'u_shadowDistance');
  const uShadowScatter = gl.getUniformLocation(program, 'u_shadowScatter');
  const uHeightRampWeight = gl.getUniformLocation(
    program,
    'u_heightRampWeight',
  );
  const uHeightRampMinY = gl.getUniformLocation(program, 'u_heightRampMinY');
  const uHeightRampMaxY = gl.getUniformLocation(program, 'u_heightRampMaxY');
  const uHeightRampLow = gl.getUniformLocation(program, 'u_heightRampLow');
  const uHeightRampHigh = gl.getUniformLocation(program, 'u_heightRampHigh');

  // Set constant uniforms
  const logicalWidth =
    camera.glResources.baseResolution.width * camera.pixelScale;
  const logicalHeight =
    camera.glResources.baseResolution.height * camera.pixelScale;
  gl.uniform2f(uViewportSize, logicalWidth, logicalHeight);

  // Project camera 3D WORLD position (cached, composed up the ancestry) to 2D
  // axonometric space — same projection the vertex shader applies to every vertex.
  const camPos = cameraTransform.worldPosition;
  const camRx = camPos.x * cosYaw + camPos.z * sinYaw;
  const camRz = -camPos.x * sinYaw + camPos.z * cosYaw;
  const camIsoX = camRx * ISO_H - camRz * ISO_H;
  const camIsoY = camRx * sinA - camPos.y * heightScale + camRz * sinA;

  const snapped = snapCameraPosition(
    camIsoX,
    camIsoY,
    camera.pixelScale,
    camera.zoom,
  );
  gl.uniform2f(uCameraPosition, snapped.x, snapped.y);
  gl.uniform1f(uZoom, camera.zoom);
  // computeSpecular builds its half-vector from this, and until cell shading
  // gained a material channel ONLY the sprite pass ever uploaded it
  // (render-sprites.ts). Left unset here, cell specular would read whatever the
  // previous pass left in the uniform — or (0,0,0) in a sprite-free scene — and
  // produce a plausible-looking highlight that is simply wrong. Same hazard
  // class as the u_cellIdTexture pin below.
  gl.uniform3f(uCameraWorldPos, camPos.x, camPos.y, camPos.z);

  // Set dynamic light uniforms
  setLightUniforms(gl, camera.id!, lights);

  // Fog-of-war visibility shapes. Built once this frame by
  // prepareVisibilityFrame (render/index.ts); this only binds them.
  // `visionMode` travels with them -- see bindVisibilityUniforms.
  const fogOfWar = sceneRoot.getComponentByType(
    'fog-of-war',
    true,
  ) as FogOfWarT | null;
  const fogUseLineOfSight = fogOfWar?.visionMode !== 'distance';

  bindVisibilityUniforms(gl, camera.id!, fogUseLineOfSight);

  // Decals: the store built this frame by prepareDecalFrame (render/index.ts).
  bindDecalUniforms(gl, camera);

  // Set fog-of-war style config (fog-of-war is a GLOBAL component -- at most
  // one per scene). No component in the scene = the shader's own defaults
  // apply only when fogActive is false anyway (u_visNumShapes gates
  // that), so falling back to the documented default style here just keeps
  // behavior identical to having a fog-of-war component with default values.
  // Styles, lightInfluence, memory mode and dropHidden -- shared with the
  // sprite pass so the two cannot disagree about them (see fog-uniforms.ts).
  setFogUniforms(gl, camera.id!, fogOfWar);
  const usesExploredHistory = fogUsesExploredHistory(fogOfWar);

  // Set axonometric angle + orbit yaw uniforms (GPU computes cos/sin)
  setAngleUniform(gl, camera.id!, camera.axonometricAngle);
  setOrbitYawUniform(gl, camera.id!, camera.orbitYaw);

  // Depth-cue uniforms (AO / cast shadow / height ramp). null = all weights 0 (off).
  const dc = camera.depthCues;
  // Scatter style shared by AO + shadow: dither=0, soft-grain=1, smooth-fade=2, retro-dither=3.
  const scatterTypeIndex = dc
    ? { dither: 0, 'soft-grain': 1, 'smooth-fade': 2, 'retro-dither': 3 }[
        dc.scatterType
      ]
    : 0;
  gl.uniform1i(uScatterType, scatterTypeIndex);
  gl.uniform1f(uAoWeight, dc ? dc.ao.weight : 0);
  gl.uniform1f(uAoRadius, dc ? dc.ao.radius : 1);
  gl.uniform1f(uAoScatter, dc ? dc.ao.scatter : 0);
  gl.uniform1f(uShadowWeight, dc ? dc.shadow.weight : 0);
  gl.uniform1f(uShadowDistance, dc ? dc.shadow.distance : 24);
  gl.uniform1f(uShadowScatter, dc ? dc.shadow.scatter : 0);
  gl.uniform1f(uHeightRampWeight, dc ? dc.heightRamp.weight : 0);
  gl.uniform1f(uHeightRampMinY, dc ? dc.heightRamp.minY : 0);
  gl.uniform1f(uHeightRampMaxY, dc ? dc.heightRamp.maxY : 1);
  if (dc) {
    gl.uniform3f(
      uHeightRampLow,
      dc.heightRamp.lowColor.x,
      dc.heightRamp.lowColor.y,
      dc.heightRamp.lowColor.z,
    );
    gl.uniform3f(
      uHeightRampHigh,
      dc.heightRamp.highColor.x,
      dc.heightRamp.highColor.y,
      dc.heightRamp.highColor.z,
    );
  } else {
    gl.uniform3f(uHeightRampLow, 1, 1, 1);
    gl.uniform3f(uHeightRampHigh, 1, 1, 1);
  }

  // Disable the UV attribute for chunk rendering (triplanar mapping doesn't use it)
  if (aUv >= 0) {
    gl.disableVertexAttribArray(aUv);
    gl.vertexAttrib2f(aUv, 0, 0);
  }

  // Get atlas manager for texture size
  const atlasManager = sceneRoot.getComponentByType(
    'atlas-manager',
    true,
  ) as AtlasManagerT | null;
  const atlasSize = atlasManager?.config.atlasSize ?? 1024;

  // Resolve a frame's atlas bounds + pixel size from a TextureMap.
  const frameBounds = (
    textureMap: TextureMapT | undefined,
    frameIndex: number,
  ): ResolvedFrame | null => {
    if (!textureMap) return null;
    const frame = textureMap.frameIndexMap.get(frameIndex);
    if (!frame) return null;
    const x = frame.atlasPosition.x;
    const y = frame.atlasPosition.y;
    const w = frame.size.x;
    const h = frame.size.y;
    let cached = resolvedFrames.get(frame);
    if (cached === undefined) {
      cached = {
        bounds: [0, 0, 0, 0],
        size: [0, 0],
        atlasIndex: -1,
        x: NaN,
        y: NaN,
        w: NaN,
        h: NaN,
        atlasSize: NaN,
      };
      resolvedFrames.set(frame, cached);
    }
    if (
      cached.x !== x ||
      cached.y !== y ||
      cached.w !== w ||
      cached.h !== h ||
      cached.atlasSize !== atlasSize
    ) {
      cached.x = x;
      cached.y = y;
      cached.w = w;
      cached.h = h;
      cached.atlasSize = atlasSize;
      cached.bounds[0] = x / atlasSize;
      cached.bounds[1] = y / atlasSize;
      cached.bounds[2] = (x + w) / atlasSize;
      cached.bounds[3] = (y + h) / atlasSize;
      cached.size[0] = w;
      cached.size[1] = h;
    }
    cached.atlasIndex = frame.atlasIndex;
    return cached;
  };

  // Resolve the frame for one triplanar plane: a side override when present,
  // otherwise the material's base frame. Side frames must live in the same atlas
  // page as the base (single texture bind); a cross-atlas frame falls back to base.
  const resolvePlane = (
    textureMap: TextureMapT,
    sideFrameIndex: number | undefined,
    base: ResolvedFrame,
  ): ResolvedFrame => {
    if (sideFrameIndex === undefined) return base;
    const fb = frameBounds(textureMap, sideFrameIndex);
    if (!fb) return base;
    if (fb.atlasIndex !== base.atlasIndex) {
      if (!warnedCrossAtlasFrame) {
        warnedCrossAtlasFrame = true;
        console.warn(
          '[camera] per-side frame is in a different atlas page than the base ' +
            'frame; falling back to the base frame for that side.',
        );
      }
      return base;
    }
    return fb;
  };

  const profiling = isProfilingEnabled();
  if (profiling) {
    recordComponentUpdate(
      camera.id ?? -1,
      camera.name,
      'camera:cellPrologue',
      performance.now() - prologueT0,
    );
  }

  // Render each cell-map
  for (const cellMap of cellMaps) {
    let gpuUploadMs = 0;
    let emissionColorGpuUploadMs = 0;
    let regionIndexGpuUploadMs = 0;
    let solidityGpuUploadMs = 0;
    let memoryTexUploadMs = 0;
    let bufferCleanupMs = 0;
    let drawLoopMs = 0;
    let solidityComputeMs = 0;
    // Build this frame's render/cull volume in world space: a plain
    // axis-aligned box centered on the camera, with independent half-extents
    // per world axis (halfIsoX/halfIsoY/halfIsoZ). This is deliberately NOT
    // oriented by the camera's view direction, tilt, or yaw -- the volume is
    // the same shape and size no matter how the camera is rotated. Most maps
    // want a fixed horizontal square footprint plus a vertical extent tuned
    // to the world's height, not a shape that changes as the camera orbits.
    // Each half-extent is driven the same way -- a chunk-derived base
    // (renderDistance) plus a raw world-unit additive pad (frustumPadding),
    // axis-for-axis (x->halfIsoX, y->halfIsoY, z->halfIsoZ). Deliberately NOT
    // derived from logicalWidth/logicalHeight/camera.zoom at all: this is an
    // intentional, developer-controlled render distance, not an attempt to
    // exactly match the viewport. This AABB is used both to size window
    // residency below, and to derive the direct chunk-coordinate candidate
    // range in the draw loop further down.
    const renderDistanceWorld = {
      x: cellMap.renderDistance.x * cellMap.chunkSize.x * cellMap.cellSize.x,
      y: cellMap.renderDistance.y * cellMap.chunkSize.y * cellMap.cellSize.y,
      z: cellMap.renderDistance.z * cellMap.chunkSize.z * cellMap.cellSize.z,
    };
    const halfIsoX = renderDistanceWorld.x + cellMap.frustumPadding.x;
    const halfIsoY = renderDistanceWorld.y + cellMap.frustumPadding.y;
    const halfIsoZ = renderDistanceWorld.z + cellMap.frustumPadding.z;
    const volumeAABB: WorldAABB = {
      min: {
        x: camPos.x - halfIsoX,
        y: camPos.y - halfIsoY,
        z: camPos.z - halfIsoZ,
      },
      max: {
        x: camPos.x + halfIsoX,
        y: camPos.y + halfIsoY,
        z: camPos.z + halfIsoZ,
      },
    };

    // Drive the window's radius from the render volume by default (runtime
    // window resizing) -- before focus/dirty-chunk rebuilding, since a
    // resize replaces the chunk array (reassembled -- only genuinely new
    // chunks are marked dirty, see CellMap.setWindowRadius). Clamped to
    // maxTerrainLoadDimensions inside CellMap.setWindowRadius itself.
    if (cellMap.autoResizeFromZoom) {
      const renderVolumeRadius = worldHalfExtentToChunkRadius(
        { x: halfIsoX, y: halfIsoY, z: halfIsoZ },
        cellMap.chunkSize,
        cellMap.cellSize,
      );
      // Request a chunk-generation buffer beyond the render volume on X/Z --
      // see CHUNK_GENERATION_BUFFER. Applied before the texture-size clamp,
      // which remains the final authority on what the GPU can actually hold.
      const rawTargetRadius = {
        x: renderVolumeRadius.x + CHUNK_GENERATION_BUFFER,
        y: renderVolumeRadius.y,
        z: renderVolumeRadius.z + CHUNK_GENERATION_BUFFER,
      };
      const maxTextureSize = getMaxTextureSize(gl);
      const maxArrayLayers = getMaxArrayTextureLayers(gl);
      const targetRadius = clampRadiusToTextureLimit(
        rawTargetRadius,
        cellMap.chunkSize,
        maxTextureSize,
        maxArrayLayers,
      );
      if (
        !warnedTextureClamp &&
        (targetRadius.x !== rawTargetRadius.x ||
          targetRadius.y !== rawTargetRadius.y ||
          targetRadius.z !== rawTargetRadius.z)
      ) {
        warnedTextureClamp = true;
        console.warn(
          "[camera] cell-map window radius clamped to stay within this GPU's " +
            `MAX_TEXTURE_SIZE (${maxTextureSize}, applied per-axis to X/Y) or ` +
            `MAX_ARRAY_TEXTURE_LAYERS (${maxArrayLayers}, applied to Z); ` +
            'consider a smaller chunkSize or accepting a smaller maxTerrainLoadDimensions.',
        );
      }
      if (shouldApplyResize(cellMap, targetRadius)) {
        CellMap.setWindowRadius(cellMap, targetRadius);
      }
    }

    // Drive the window's focus from the camera by default -- before
    // rebuilding dirty chunks, since a shift marks the newly-exposed slab
    // dirty.
    if (cellMap.autoFocusFromCamera) {
      CellMap.setFocus(cellMap, camPos.x, camPos.y, camPos.z);
    }

    // Drive forward any pending shift/resize's chunk-*data* generation
    // (see CellWindow.advance) -- a target with genuinely-new chunks doesn't
    // move the resident window until every one is generated, spread across
    // frames instead of paid synchronously inside a single shift. Called
    // unconditionally (not gated behind autoFocusFromCamera/
    // autoResizeFromZoom) so a pending target still gets driven forward for
    // manually-driven windows too, and before the buffer-cleanup drain below
    // since a commit here can also evict chunks.
    const frame = getFrameCount();
    if (CellMap.advanceWindowGeneration(cellMap)) {
      lastCommitFrame.set(cellMap, frame);
    }
    const windowJustCommitted = lastCommitFrame.get(cellMap) === frame;

    // Drive forward any in-flight CellMap.setCells batch, same reasoning as
    // advanceWindowGeneration above -- unconditional, and before the dirty-
    // chunk rebuild below so chunks it touches this frame get meshed this
    // frame too, not one frame later.
    CellMap.advanceSetCells(cellMap);

    // A resize or shift above may have evicted chunks from the window --
    // drain and actually delete their GPU buffers here, once per cell-map
    // per frame, regardless of which path produced them (this component has
    // no GL context of its own, see reassembleChunks in cell-map/data.ts).
    // Timed separately: a commit evicts a whole chunk slab at once, so this
    // can be hundreds of gl.deleteBuffer calls on exactly the frame that can
    // least afford them -- and it sat unattributed inside the render phase.
    const cleanupT0 = profiling ? performance.now() : 0;
    let deletedBuffers = 0;
    for (const chunk of CellMap.takePendingBufferCleanup(cellMap)) {
      if (chunk.glVertexBuffer) {
        gl.deleteBuffer(chunk.glVertexBuffer);
        deletedBuffers++;
      }
      if (chunk.glIndexBuffer) {
        gl.deleteBuffer(chunk.glIndexBuffer);
        deletedBuffers++;
      }
    }
    if (profiling && deletedBuffers > 0) {
      bufferCleanupMs += performance.now() - cleanupT0;
    }

    // Rebuild any dirty chunks -- but not on the frame a window shift just
    // committed. That frame already carries the whole unbudgeted commit cost
    // (store reassembly, the auxiliary channels, the terrain-memory texture
    // rebuild), and meshing would stack its own 4ms budget on top of work that
    // has already blown the frame. It is also the frame with the MOST dirty
    // chunks, so it is exactly where the budget runs to its limit.
    //
    // Deferring costs one frame of pop-in on newly-exposed terrain, which the
    // chunk-generation buffer ring already hides: those chunks are resident but
    // outside the cull volume, so they are usually not drawn yet anyway.
    if (!windowJustCommitted) {
      rebuildDirtyChunks(cellMap);
    }

    // Set per-cell-map uniforms
    gl.uniform3f(
      uCellSize,
      cellMap.cellSize.x,
      cellMap.cellSize.y,
      cellMap.cellSize.z,
    );
    gl.uniform3f(
      uWindowSize,
      cellMap.mapSize.x,
      cellMap.mapSize.y,
      cellMap.mapSize.z,
    );
    const windowOrigin = cellMap.window.origin;
    // Cell units (see the uWindowOrigin/uWorldOffset comment above) -- used
    // by the fragment shader's reveal/occlusion sampling.
    const originCellX = (windowOrigin?.cx ?? 0) * cellMap.chunkSize.x;
    const originCellY = (windowOrigin?.cy ?? 0) * cellMap.chunkSize.y;
    const originCellZ = (windowOrigin?.cz ?? 0) * cellMap.chunkSize.z;
    gl.uniform3f(uWindowOrigin, originCellX, originCellY, originCellZ);
    // Toroidal wrap offset, in integer math on the CPU -- the shader must not
    // compute it from world coordinates itself, which would lose exactness at
    // large positions. Origins go negative (the window is camera-centred), so
    // the double modulo is load-bearing. Must match `CellWindow.wrapFor`, which
    // is what the store is actually addressed by.
    const wrap = (v: number, d: number): number =>
      d > 0 ? ((v % d) + d) % d : 0;
    gl.uniform3i(
      uWindowWrapOffset,
      wrap(originCellX, cellMap.mapSize.x),
      wrap(originCellY, cellMap.mapSize.y),
      wrap(originCellZ, cellMap.mapSize.z),
    );
    // World/continuous units (cellSize-scaled) -- used by the vertex
    // shader's position offset + depth-bias recentering.
    gl.uniform3f(
      uWorldOffset,
      (windowOrigin?.cx ?? 0) * cellMap.chunkSize.x * cellMap.cellSize.x,
      (windowOrigin?.cy ?? 0) * cellMap.chunkSize.y * cellMap.cellSize.y,
      (windowOrigin?.cz ?? 0) * cellMap.chunkSize.z * cellMap.cellSize.z,
    );

    // Solidity texture (u_cellSolidity) is read by BOTH the vision-source
    // (fog-of-war) raycast and the AO/cast-shadow depth cues — so
    // upload/bind it whenever either needs it.
    // Any enabled visibility shape -- a vision source OR a visibility volume --
    // activates fog. A scene with volumes and no sources still fogs outside
    // them. Mirrors the shader's `u_visNumShapes > 0`.
    const hasVisionSources = getVisibilityFrame().count > 0;
    const fogActive = hasVisionSources && !cellMap.revealExempt;
    const cues = camera.depthCues;
    const needSolidity =
      forceSolidity ||
      hasVisionSources ||
      (!!cues && (cues.ao.weight > 0 || cues.shadow.weight > 0));

    // cellMap.mapSize reflects the window's configured target size, set
    // eagerly at construction/resize -- but a generative window with a large
    // initial radius doesn't commit its first chunk batch to the WASM store
    // synchronously (see CellMap.advanceWindowGeneration, staged across
    // frames). Until that first commit lands, computeSolidityMap() still
    // reads whatever the WASM store was last loaded with (a different size,
    // e.g. a previous scene's cell-map), and uploading against mapSize's
    // size throws "ArrayBufferView not big enough". `window.origin` is null
    // exactly until the first commit lands (set alongside it), so gate on
    // that instead of trying to upload early.
    const windowCommitted = cellMap.window.origin !== null;

    if (needSolidity && windowCommitted) {
      // Cached WASM-side and only recomputed when a cell actually changes, so
      // calling this every frame — and again from fog-of-war's update() — costs
      // a flag check on the frames where terrain is unchanged. (It used to be a
      // full mapX*mapY*mapZ pass per call: ~22ms each on a 224x140x224 window,
      // twice a frame.)
      // Timed separately from the upload below. This is cached WASM-side, so
      // it is a flag read on most frames -- but `commitCellStore` invalidates
      // that cache, so a window-shift commit pays a full mapX*mapY*mapZ pass
      // here, on the frame least able to afford it. It sat unattributed inside
      // the render phase, which is what left ~5.7ms of a commit frame
      // unexplained.
      const solidityComputeT0 = profiling ? performance.now() : 0;
      const solidityMap = computeSolidityMap();
      if (profiling) {
        solidityComputeMs += performance.now() - solidityComputeT0;
      }
      // Re-sent only when the store's contents (or the window size) changed;
      // it used to run unconditionally every frame. computeSolidityMap()
      // itself stays unconditional: it's a flag read when nothing changed, and
      // sweepExploredChunks below consumes the same buffer.
      const solidityT0 = profiling ? performance.now() : 0;
      if (syncSolidity(gl, camera, solidityMap, cellMap.mapSize) && profiling) {
        solidityGpuUploadMs += performance.now() - solidityT0;
      }
      // Fog-of-war "explored" persistence: throttled per-source (a no-op for
      // sources that haven't crossed into a new cell since last frame).
      //
      // Marks a cell explored when a source can actually SEE it, through the
      // same `isVisibleFrom` predicate the sprite sweep and deferred terrain
      // presentation use, and a ray-for-ray mirror of what the shader computes
      // per fragment -- so memory and the live view agree on what counts as
      // seen. Reuses this frame's solidity buffer, no extra WASM call.
      //
      // Deliberately skipped on a frame the window just committed. The sweep's
      // trigger (a vision source crossing into a new world cell) and the
      // commit's trigger (the camera crossing a chunk) often fire on the SAME
      // frame, since the camera follows the player -- so the sweep's first
      // pass through an area, which is the substantial one, would land squarely
      // on the frame that is already the most expensive. Deferring costs one
      // frame of fog latency (~16ms, imperceptible) and is self-healing: the
      // per-source throttle is only updated when the sweep actually runs, so
      // skipping here leaves the source still "moved" and it sweeps next frame.
      // Only `memory: 'full'` reads the explored texture, so the other modes
      // skip the sweep outright rather than maintaining state nothing samples.
      // That is a real saving, not just tidiness: this is a per-source
      // flood-fill with a raycast per newly-explored cell.
      if (usesExploredHistory && fogActive && !windowJustCommitted) {
        sweepExploredCells(
          cellMap,
          visionSources,
          visibilityVolumes,
          solidityMap,
          // `visionMode: 'distance'` overrides the explore setting rather than
          // sitting beside it: with no raycast anywhere else, marking explored
          // by sight would remember LESS than the player can plainly see.
          fogUseLineOfSight && fogOfWar?.exploreRequiresLineOfSight !== false,
        );
      }
    }
    // Always keep u_cellGrid pointed at unit 3, even on frames that don't
    // (re)upload it -- a sampler uniform that's never explicitly set defaults
    // to unit 0, which u_albedoTexture (sampler2D) also uses, and two samplers
    // of different types on one unit is a hard GL_INVALID_OPERATION ("two
    // textures of different types use the same sampler location") the moment
    // both uniforms have ever been set.
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, camera.glResources.visibilityTexture);
    gl.uniform1i(uCellGrid, 3);

    // Occupancy masks for partial cells, which the cast-shadow ray reads.
    syncShapeOccupancy(gl, camera);
    gl.uniform1i(uShapeOccupancy, 9);

    // Per-cell-map fog-of-war opt-out (cellMap.revealExempt) -- vision-source
    // uniforms themselves are scene-global (set once above, outside this
    // per-cell-map loop), so exemption is applied as a separate per-cell-map
    // gate the shader checks before running the vision-source loop at all.
    gl.uniform1i(uFogExempt, fogActive ? 0 : 1);

    // The fog-of-war "explored" texture's upload, reported as
    // 'cell-map:memoryTexUpload'. It was previously unattributed entirely,
    // which meant a window-shift commit -- the frame that forces a full
    // rebuild -- reported less cost than it actually incurred, with the
    // remainder hidden inside the opaque 'render' phase.
    //
    // This bucket used to cover two further textures, the per-cell and
    // per-chunk captured-material tiers behind the old flat-colour terrain
    // memory. Remembered terrain is now the real geometry, deferred rather
    // than repainted (see cell-map/deferred-presentation.ts), so both are
    // gone.
    const memoryTexT0 = profiling ? performance.now() : 0;

    // Fog-of-war "explored" texture -- same version + capped dirty-region
    // delta pattern as the emission-color texture below (a camera already
    // caught up to cellMap.exploredVersion does nothing; one behind but
    // at/after cellMap.exploredFullVersion patches only the chunks changed
    // since its own tracked version; anything else does a full rebuild).
    // Gated on fogActive + windowCommitted -- no point uploading when no
    // vision source is active or this cell-map opts out entirely.
    if (
      fogActive &&
      windowCommitted &&
      camera.glResources.exploredVersion !== cellMap.exploredVersion
    ) {
      if (
        camera.glResources.exploredTexture &&
        camera.glResources.exploredVersion >= cellMap.exploredFullVersion
      ) {
        uploadExploredDelta(
          gl,
          camera,
          cellMap,
          camera.glResources.exploredVersion,
        );
      } else {
        uploadExploredTexture(
          gl,
          camera,
          buildExploredBytes(cellMap),
          cellMap.mapSize,
        );
      }
      camera.glResources.exploredVersion = cellMap.exploredVersion;
    }
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_3D, camera.glResources.exploredTexture);
    gl.uniform1i(uExploredTexture, 7);

    if (profiling) memoryTexUploadMs += performance.now() - memoryTexT0;

    // Per-cell emission (highlight) color texture (Part A). Versioned delta
    // tracking (mirrors the atlas-manager's atlasVersion/fullVersion/
    // dirtyRegions -- see atlas-textures.ts's uploadAtlasDelta) replaces the
    // old single whole-map dirty flag: a camera already caught up to
    // cellMap.emissionColorVersion does nothing; one that's behind but
    // at/after cellMap.emissionColorFullVersion patches only the cells
    // changed since its own tracked version via texSubImage3D; any other
    // camera (first-ever upload, or behind a full invalidation -- a window
    // shift or dirty-log cap overflow, see CellMap.setEmissionColor) falls
    // back to a full rebuild + texImage3D reupload. Per-camera tracking also
    // fixes a latent bug the old single-flag design had: with N cameras
    // rendering the same cell-map in one frame, only the first camera to
    // observe emissionColorDirty actually got the upload (the flag was
    // already cleared by the time a second camera checked it) -- each
    // camera now tracks its own progress independently, so every camera
    // converges correctly regardless of render order.
    // Same windowCommitted gate as the solidity texture above -- a camera's
    // tracked version is deliberately left untouched until the window has
    // committed, so it naturally retries every frame once it has, rather
    // than being silently dropped.
    if (
      windowCommitted &&
      camera.glResources.cellEmissionColorVersion !==
        cellMap.emissionColorVersion
    ) {
      const emissionT0 = profiling ? performance.now() : 0;
      if (
        camera.glResources.cellEmissionColorTexture &&
        camera.glResources.cellEmissionColorVersion >=
          cellMap.emissionColorFullVersion
      ) {
        uploadCellEmissionColorDelta(
          gl,
          camera,
          cellMap,
          camera.glResources.cellEmissionColorVersion,
        );
      } else {
        // A straight rebuild from the channel's buffer. The sparse
        // clear-and-repaint path this replaced existed only because a window
        // shift invalidated the whole texture under window-local addressing --
        // toroidally, a shift leaves every retained texel correct, so the only
        // full rebuilds left are genuine ones (first upload, resize, dirty-log
        // overflow) where there is nothing to be sparse about.
        const { bytes, hasAny } = buildCellEmissionColorBytes(cellMap);
        camera.glResources.cellEmissionColorHasAny = hasAny;
        if (hasAny) {
          uploadCellEmissionColorTexture(gl, camera, bytes, cellMap.mapSize);
        }
      }
      camera.glResources.cellEmissionColorVersion =
        cellMap.emissionColorVersion;
      if (profiling) {
        emissionColorGpuUploadMs += performance.now() - emissionT0;
      }
    }
    // Same reasoning as u_cellSolidity above -- always pin the unit so this
    // sampler2DArray uniform never falls back to its default (0) and
    // collides with a sampler2D uniform also sitting on unit 0.
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(
      gl.TEXTURE_2D_ARRAY,
      camera.glResources.cellEmissionColorTexture,
    );
    gl.uniform1i(uCellEmissionColor, 6);
    if (
      camera.glResources.cellEmissionColorHasAny &&
      camera.glResources.cellEmissionColorTexture
    ) {
      gl.uniform1i(uHasCellEmissionColor, 1);
    } else {
      gl.uniform1i(uHasCellEmissionColor, 0);
    }

    // Region index: identical delta-vs-full decision and windowCommitted gate
    // as the emission-color block above.
    if (
      windowCommitted &&
      camera.glResources.cellRegionIndexVersion !== cellMap.regionIndexVersion
    ) {
      const regionT0 = profiling ? performance.now() : 0;
      if (
        camera.glResources.cellGridHasRegion &&
        camera.glResources.cellRegionIndexVersion >=
          cellMap.regionIndexFullVersion
      ) {
        uploadCellRegionIndexDelta(
          gl,
          camera,
          cellMap,
          camera.glResources.cellRegionIndexVersion,
        );
      } else {
        const { bytes, hasAny } = buildCellRegionIndexBytes(cellMap);
        camera.glResources.cellRegionIndexHasAny = hasAny;
        if (
          hasAny &&
          uploadCellRegionIndexTexture(gl, camera, bytes, cellMap.mapSize) &&
          needSolidity
        ) {
          // Growing the grid to hold regions blanked the solidity half this
          // frame's solidity block had already written.
          syncSolidity(gl, camera, computeSolidityMap(), cellMap.mapSize);
        }
      }
      camera.glResources.cellRegionIndexVersion = cellMap.regionIndexVersion;
      if (profiling) {
        regionIndexGpuUploadMs += performance.now() - regionT0;
      }
    }
    // The region index is read from the grid's upper half, which exists only
    // once a region has been uploaded.
    gl.uniform1i(
      uHasCellRegionIndex,
      camera.glResources.cellRegionIndexHasAny &&
        camera.glResources.cellGridHasRegion
        ? 1
        : 0,
    );

    // Caps fresh GPU uploads per frame -- reassembleChunks can mark hundreds
    // of REUSED (translated, not remeshed) chunks gpuDirty in a single call
    // (every persisting chunk moves local slot on a shift), independent of
    // and not covered by rebuildDirtyChunks' meshing budget. See the
    // gpuDirty check below for how a deferred chunk is handled.
    const GPU_UPLOAD_BUDGET_MS = 4;
    const uploadDeadline = performance.now() + GPU_UPLOAD_BUDGET_MS;
    let uploadedThisFrame = 0;

    // Render chunks: candidate world chunk-coordinates are calculated
    // directly from the render volume's AABB, not scanned from
    // cellMap.chunks -- each candidate's window-local index is computed and
    // used to look the chunk up directly, then refined against the volume's
    // exact bounds via a plain AABB-vs-AABB overlap test (the volume is
    // axis-aligned, so this is exact, not an approximation).
    const origin = cellMap.window.origin;
    const drawLoopT0 = profiling ? performance.now() : 0;
    if (origin) {
      const gridDims = cellMap.chunkGridSize;
      const candidateRange = chunkCandidateRange(
        volumeAABB,
        cellMap.chunkSize,
        cellMap.cellSize,
      );
      // Read once, not per chunk: `cellMap` and `camera` may be Proxies, and a
      // read through one allocates.
      const chunks = cellMap.chunks;
      const materials = cellMap.materials;
      const chunkWorldX = cellMap.chunkSize.x * cellMap.cellSize.x;
      const chunkWorldY = cellMap.chunkSize.y * cellMap.cellSize.y;
      const chunkWorldZ = cellMap.chunkSize.z * cellMap.cellSize.z;
      const atlasTextures = camera.glResources.atlasTextures;
      for (let cz = candidateRange.minCz; cz <= candidateRange.maxCz; cz++) {
        const localZ = cz - origin.cz;
        if (localZ < 0 || localZ >= gridDims.z) continue;
        for (let cy = candidateRange.minCy; cy <= candidateRange.maxCy; cy++) {
          const localY = cy - origin.cy;
          if (localY < 0 || localY >= gridDims.y) continue;
          for (
            let cx = candidateRange.minCx;
            cx <= candidateRange.maxCx;
            cx++
          ) {
            const localX = cx - origin.cx;
            if (localX < 0 || localX >= gridDims.x) continue;
            const flatIndex =
              localZ * gridDims.y * gridDims.x + localY * gridDims.x + localX;
            const chunk = chunks[flatIndex];
            if (
              !chunk ||
              chunk.faceCount === 0 ||
              !chunk.vertices ||
              !chunk.indices
            )
              continue;
            const chunkMin = chunkMinScratch;
            chunkMin.x = cx * chunkWorldX;
            chunkMin.y = cy * chunkWorldY;
            chunkMin.z = cz * chunkWorldZ;
            const chunkMax = chunkMaxScratch;
            chunkMax.x = chunkMin.x + chunkWorldX;
            chunkMax.y = chunkMin.y + chunkWorldY;
            chunkMax.z = chunkMin.z + chunkWorldZ;
            if (aabbOutsideVolume(chunkMin, chunkMax, volumeAABB)) continue;

            // Only a chunk that's NEVER been uploaded (no glVertexBuffer
            // yet) can be safely skipped this frame when the budget's
            // exhausted -- it wasn't visible before either way, so
            // deferring it just delays its first appearance, same as the
            // meshing budget's existing pop-in. A REUSED/translated chunk
            // already has a buffer and WAS visible last frame -- skipping
            // its draw here would make it flicker out and back in as it
            // waits for its upload turn, so it always uploads immediately
            // below regardless of budget.
            const isFirstUpload = !chunk.glVertexBuffer;
            if (
              chunk.gpuDirty &&
              isFirstUpload &&
              uploadedThisFrame > 0 &&
              performance.now() > uploadDeadline
            ) {
              continue;
            }

            // Upload GPU buffers only when the CPU-side mesh has actually
            // changed since the last upload -- gpuDirty is set whenever
            // rebuildDirtyChunks (re)meshes a chunk, and cleared right after
            // the upload below. The binds themselves stay unconditional:
            // vertexAttribPointer/drawElements further down read whatever's
            // currently bound, so they must be set every time this chunk is
            // drawn regardless of whether new data needs uploading.
            if (!chunk.glVertexBuffer) {
              chunk.glVertexBuffer = gl.createBuffer();
            }
            if (!chunk.glIndexBuffer) {
              chunk.glIndexBuffer = gl.createBuffer();
            }

            gl.bindBuffer(gl.ARRAY_BUFFER, chunk.glVertexBuffer);
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, chunk.glIndexBuffer);
            if (chunk.gpuDirty) {
              const uploadT0 = profiling ? performance.now() : 0;
              gl.bufferData(gl.ARRAY_BUFFER, chunk.vertices, gl.STATIC_DRAW);
              gl.bufferData(
                gl.ELEMENT_ARRAY_BUFFER,
                chunk.indices,
                gl.STATIC_DRAW,
              );
              chunk.gpuDirty = false;
              uploadedThisFrame++;
              if (profiling) gpuUploadMs += performance.now() - uploadT0;
            }

            // Interleaved layout: pos3+normal3+origPos3+emission1+trueFaceDir3
            // (stride 13), or +uv2 (stride 15 when the cell-map has UV custom
            // shapes). emission is always present at float 9 (byte 36);
            // trueFaceDir always follows at byte 40; uv, when present, follows
            // that at byte 52. Stride is per-chunk from WASM.
            const strideBytes = chunk.stride * 4;
            gl.enableVertexAttribArray(aPosition);
            gl.vertexAttribPointer(
              aPosition,
              3,
              gl.FLOAT,
              false,
              strideBytes,
              0,
            );

            if (aNormal >= 0) {
              gl.enableVertexAttribArray(aNormal);
              gl.vertexAttribPointer(
                aNormal,
                3,
                gl.FLOAT,
                false,
                strideBytes,
                12,
              );
            }

            if (aOrigPosition >= 0) {
              gl.enableVertexAttribArray(aOrigPosition);
              gl.vertexAttribPointer(
                aOrigPosition,
                3,
                gl.FLOAT,
                false,
                strideBytes,
                24,
              );
            }

            // Emission glow: always present at byte 36 (1 float).
            if (aEmission >= 0) {
              gl.enableVertexAttribArray(aEmission);
              gl.vertexAttribPointer(
                aEmission,
                1,
                gl.FLOAT,
                false,
                strideBytes,
                36,
              );
            }

            // True (always axis-aligned) face direction: always present at byte
            // 40, independent of smoothing -- used by the fragment shader to
            // reconstruct which cell a highlight-color fragment belongs to.
            if (aTrueFaceDir >= 0) {
              gl.enableVertexAttribArray(aTrueFaceDir);
              gl.vertexAttribPointer(
                aTrueFaceDir,
                3,
                gl.FLOAT,
                false,
                strideBytes,
                40,
              );
            }

            // UV channel: present only at stride 15 (after trueFaceDir). Else constant (0,0).
            if (aUv >= 0) {
              if (chunk.stride >= 15) {
                gl.enableVertexAttribArray(aUv);
                gl.vertexAttribPointer(
                  aUv,
                  2,
                  gl.FLOAT,
                  false,
                  strideBytes,
                  52,
                );
              } else {
                gl.disableVertexAttribArray(aUv);
                gl.vertexAttrib2f(aUv, 0, 0);
              }
            }

            // Draw each material range
            for (const range of chunk.drawRanges) {
              const material = materials[range.materialIndex];
              if (!material) continue;

              const sides = material.sides;

              // Get albedo texture (base frame anchors the atlas page + fallback)
              const albedoTextureMap = rawTextureMap(
                textureMapCache,
                material.albedoTextureKey,
              );
              if (
                !albedoTextureMap ||
                albedoTextureMap.packedFrames.length === 0
              )
                continue;

              const baseAlbedo = frameBounds(
                albedoTextureMap,
                material.albedoFrame ?? 0,
              );
              if (!baseAlbedo) continue;

              const atlasTexture = atlasTextures[baseAlbedo.atlasIndex];
              if (!atlasTexture) continue;

              // Bind albedo texture
              gl.activeTexture(gl.TEXTURE0);
              gl.bindTexture(gl.TEXTURE_2D, atlasTexture);
              gl.uniform1i(uAlbedoTexture, 0);

              // Per-plane albedo frames — XZ = up, YZ = south-east, XY = south-west
              const albedoUp = resolvePlane(
                albedoTextureMap,
                sides?.up?.albedoFrame,
                baseAlbedo,
              );
              const albedoSE = resolvePlane(
                albedoTextureMap,
                sides?.southEast?.albedoFrame,
                baseAlbedo,
              );
              const albedoSW = resolvePlane(
                albedoTextureMap,
                sides?.southWest?.albedoFrame,
                baseAlbedo,
              );
              setFrameBounds(gl, uAlbedoBoundsXZ, albedoUp);
              setFrameSize(gl, uAlbedoSizeXZ, albedoUp);
              setFrameBounds(gl, uAlbedoBoundsYZ, albedoSE);
              setFrameSize(gl, uAlbedoSizeYZ, albedoSE);
              setFrameBounds(gl, uAlbedoBoundsXY, albedoSW);
              setFrameSize(gl, uAlbedoSizeXY, albedoSW);

              // UV mode (custom shapes with mesh UVs): sample the base frame by v_uv.
              gl.uniform1i(uUseMeshUV, range.useMeshUV ? 1 : 0);
              // Per-texel id mask. Material is a draw-range property, not a
              // vertex attribute, so this needs nothing from the mesher.
              gl.uniform1ui(uCellIndex, warnOversizedId(range.materialIndex));
              setFrameBounds(gl, uAlbedoBoundsBase, baseAlbedo);

              // Bind normal texture if available
              const normalTextureMap = rawTextureMap(
                textureMapCache,
                material.normalTextureKey,
              );
              const baseNormal = normalTextureMap
                ? frameBounds(normalTextureMap, material.normalFrame ?? 0)
                : null;
              if (normalTextureMap && baseNormal) {
                const normalAtlasTexture = atlasTextures[baseNormal.atlasIndex];

                if (normalAtlasTexture) {
                  gl.activeTexture(gl.TEXTURE1);
                  gl.bindTexture(gl.TEXTURE_2D, normalAtlasTexture);
                  gl.uniform1i(uNormalTexture, 1);

                  const normalUp = resolvePlane(
                    normalTextureMap,
                    sides?.up?.normalFrame,
                    baseNormal,
                  );
                  const normalSE = resolvePlane(
                    normalTextureMap,
                    sides?.southEast?.normalFrame,
                    baseNormal,
                  );
                  const normalSW = resolvePlane(
                    normalTextureMap,
                    sides?.southWest?.normalFrame,
                    baseNormal,
                  );
                  setFrameBounds(gl, uNormalBoundsXZ, normalUp);
                  setFrameSize(gl, uNormalSizeXZ, normalUp);
                  setFrameBounds(gl, uNormalBoundsYZ, normalSE);
                  setFrameSize(gl, uNormalSizeYZ, normalSE);
                  setFrameBounds(gl, uNormalBoundsXY, normalSW);
                  setFrameSize(gl, uNormalSizeXY, normalSW);
                  setFrameBounds(gl, uNormalBoundsBase, baseNormal);
                  gl.uniform1i(uHasNormal, 1);
                } else {
                  gl.uniform1i(uHasNormal, 0);
                }
              } else {
                gl.uniform1i(uHasNormal, 0);
              }

              // Bind emissive texture if the material provides one (Part B). Same per-side
              // atlas layout as normal maps; the shader scales it by per-cell v_emission and
              // falls back to albedo when u_hasEmissionTexture is false.
              const emissionTextureMap = rawTextureMap(
                textureMapCache,
                material.emissionTextureKey,
              );
              const baseEmission = emissionTextureMap
                ? frameBounds(emissionTextureMap, material.emissionFrame ?? 0)
                : null;
              if (emissionTextureMap && baseEmission) {
                const emissionAtlasTexture =
                  atlasTextures[baseEmission.atlasIndex];

                if (emissionAtlasTexture) {
                  gl.activeTexture(gl.TEXTURE2);
                  gl.bindTexture(gl.TEXTURE_2D, emissionAtlasTexture);
                  gl.uniform1i(uEmissionTexture, 2);

                  const emissionUp = resolvePlane(
                    emissionTextureMap,
                    sides?.up?.emissionFrame,
                    baseEmission,
                  );
                  const emissionSE = resolvePlane(
                    emissionTextureMap,
                    sides?.southEast?.emissionFrame,
                    baseEmission,
                  );
                  const emissionSW = resolvePlane(
                    emissionTextureMap,
                    sides?.southWest?.emissionFrame,
                    baseEmission,
                  );
                  setFrameBounds(gl, uEmissionBoundsXZ, emissionUp);
                  setFrameSize(gl, uEmissionSizeXZ, emissionUp);
                  setFrameBounds(gl, uEmissionBoundsYZ, emissionSE);
                  setFrameSize(gl, uEmissionSizeYZ, emissionSE);
                  setFrameBounds(gl, uEmissionBoundsXY, emissionSW);
                  setFrameSize(gl, uEmissionSizeXY, emissionSW);
                  gl.uniform1i(uHasEmissionTexture, 1);
                } else {
                  gl.uniform1i(uHasEmissionTexture, 0);
                }
              } else {
                gl.uniform1i(uHasEmissionTexture, 0);
              }

              // Bind the material (PBR) texture if the material provides one.
              // R = metallic, G = roughness, matching the sprite channel and
              // packMaterial()'s output. Bound to unit 5 — the same unit the
              // sprite pass uses for u_materialTexture, since only one of the
              // two modes is ever drawing.
              //
              // Both `else` branches clear u_hasCellMaterial rather than leaving
              // it: uniforms persist across draw calls, so a material without a
              // texture in a mixed-material chunk would otherwise inherit the
              // previous draw range's flag and sample its atlas rect.
              const materialTextureMap = rawTextureMap(
                textureMapCache,
                material.materialTextureKey,
              );
              const baseMaterial = materialTextureMap
                ? frameBounds(materialTextureMap, material.materialFrame ?? 0)
                : null;
              if (materialTextureMap && baseMaterial) {
                const materialAtlasTexture =
                  atlasTextures[baseMaterial.atlasIndex];

                if (materialAtlasTexture) {
                  gl.activeTexture(gl.TEXTURE5);
                  gl.bindTexture(gl.TEXTURE_2D, materialAtlasTexture);
                  gl.uniform1i(uMaterialTexture, 5);

                  const materialUp = resolvePlane(
                    materialTextureMap,
                    sides?.up?.materialFrame,
                    baseMaterial,
                  );
                  const materialSE = resolvePlane(
                    materialTextureMap,
                    sides?.southEast?.materialFrame,
                    baseMaterial,
                  );
                  const materialSW = resolvePlane(
                    materialTextureMap,
                    sides?.southWest?.materialFrame,
                    baseMaterial,
                  );
                  setFrameBounds(gl, uMaterialBoundsXZ, materialUp);
                  setFrameSize(gl, uMaterialSizeXZ, materialUp);
                  setFrameBounds(gl, uMaterialBoundsYZ, materialSE);
                  setFrameSize(gl, uMaterialSizeYZ, materialSE);
                  setFrameBounds(gl, uMaterialBoundsXY, materialSW);
                  setFrameSize(gl, uMaterialSizeXY, materialSW);
                  gl.uniform1i(uHasCellMaterial, 1);
                } else {
                  gl.uniform1i(uHasCellMaterial, 0);
                }
              } else {
                gl.uniform1i(uHasCellMaterial, 0);
              }

              // Draw this material's faces
              gl.drawElements(
                gl.TRIANGLES,
                range.indexCount,
                gl.UNSIGNED_INT,
                range.indexOffset * 4, // byte offset (Uint32 = 4 bytes per index)
              );
            }
          }
        }
      }
    }
    if (profiling) drawLoopMs = performance.now() - drawLoopT0;

    if (profiling) {
      recordComponentUpdate(
        cellMap.id ?? -1,
        cellMap.name,
        'cell-map:gpuUpload',
        gpuUploadMs,
      );
      recordComponentUpdate(
        cellMap.id ?? -1,
        cellMap.name,
        'cell-map:emissionColorGpuUpload',
        emissionColorGpuUploadMs,
      );
      recordComponentUpdate(
        cellMap.id ?? -1,
        cellMap.name,
        'cell-map:regionIndexGpuUpload',
        regionIndexGpuUploadMs,
      );
      recordComponentUpdate(
        cellMap.id ?? -1,
        cellMap.name,
        'cell-map:solidityGpuUpload',
        solidityGpuUploadMs,
      );
      recordComponentUpdate(
        cellMap.id ?? -1,
        cellMap.name,
        'cell-map:memoryTexUpload',
        memoryTexUploadMs,
      );
      recordComponentUpdate(
        cellMap.id ?? -1,
        cellMap.name,
        'cell-map:bufferCleanup',
        bufferCleanupMs,
      );
      recordComponentUpdate(
        cellMap.id ?? -1,
        cellMap.name,
        'cell-map:drawLoop',
        drawLoopMs,
      );
      recordComponentUpdate(
        cellMap.id ?? -1,
        cellMap.name,
        'cell-map:solidityCompute',
        solidityComputeMs,
      );
    }
  }

  // Restore state for sprite rendering
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.CULL_FACE);
}
