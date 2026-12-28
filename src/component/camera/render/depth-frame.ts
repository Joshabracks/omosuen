/**
 * The window bounds every pass AFTER the cell pass feeds to the shared depth
 * normalization (chunks/projection.glsl: u_cellSize, u_windowSize,
 * u_worldOffset).
 *
 * The sprite pass and the particle passes must hand the shader the same
 * three vectors: a particle's depth is compared against depth the cell pass
 * wrote, and it is ordered among sprites by the same number. This is the one
 * statement of them. A leaf module.
 */

/** The parts of a cell-map this needs (structural, so tests can fake one). */
export interface DepthFrameCellMap {
  mapSize: { x: number; y: number; z: number };
  cellSize: { x: number; y: number; z: number };
  chunkSize: { x: number; y: number; z: number };
  window: { origin: { cx: number; cy: number; cz: number } | null };
}

export interface DepthFrame {
  cellSizeX: number;
  cellSizeY: number;
  cellSizeZ: number;
  /** Largest window, in cells, across every cell-map. */
  windowX: number;
  windowY: number;
  windowZ: number;
  /** World-space origin of the first cell-map's resident window. */
  offsetX: number;
  offsetY: number;
  offsetZ: number;
}

/** Cell dimensions when the scene has no cell-map. */
const DEFAULT_CELL_SIZE_X = 32;
const DEFAULT_CELL_SIZE_Y = 16;
const DEFAULT_CELL_SIZE_Z = 32;
/** Window dimension, in cells, when no cell-map provides one. */
const DEFAULT_MAP_DIMENSION = 20;

export function createDepthFrame(): DepthFrame {
  return {
    cellSizeX: DEFAULT_CELL_SIZE_X,
    cellSizeY: DEFAULT_CELL_SIZE_Y,
    cellSizeZ: DEFAULT_CELL_SIZE_Z,
    windowX: DEFAULT_MAP_DIMENSION,
    windowY: DEFAULT_MAP_DIMENSION,
    windowZ: DEFAULT_MAP_DIMENSION,
    offsetX: 0,
    offsetY: 0,
    offsetZ: 0,
  };
}

/**
 * Fills `out` from the scene's cell-maps: the maximum window dimensions
 * across all of them (so everything depth-sorts consistently against every
 * map), and the cell size and window origin of the FIRST (all maps are
 * assumed to share them, as everywhere else in the renderer).
 */
export function resolveDepthFrame(
  cellMaps: readonly DepthFrameCellMap[],
  out: DepthFrame,
): DepthFrame {
  let maxX = 0;
  let maxY = 0;
  let maxZ = 0;
  for (let i = 0; i < cellMaps.length; i++) {
    const size = cellMaps[i].mapSize;
    if (size.x > maxX) maxX = size.x;
    if (size.y > maxY) maxY = size.y;
    if (size.z > maxZ) maxZ = size.z;
  }
  out.windowX = maxX === 0 ? DEFAULT_MAP_DIMENSION : maxX;
  out.windowY = maxY === 0 ? DEFAULT_MAP_DIMENSION : maxY;
  out.windowZ = maxZ === 0 ? DEFAULT_MAP_DIMENSION : maxZ;

  const first = cellMaps.length > 0 ? cellMaps[0] : null;
  out.cellSizeX = first ? first.cellSize.x : DEFAULT_CELL_SIZE_X;
  out.cellSizeY = first ? first.cellSize.y : DEFAULT_CELL_SIZE_Y;
  out.cellSizeZ = first ? first.cellSize.z : DEFAULT_CELL_SIZE_Z;

  const origin = first ? first.window.origin : null;
  out.offsetX =
    first && origin ? origin.cx * first.chunkSize.x * first.cellSize.x : 0;
  out.offsetY =
    first && origin ? origin.cy * first.chunkSize.y * first.cellSize.y : 0;
  out.offsetZ =
    first && origin ? origin.cz * first.chunkSize.z * first.cellSize.z : 0;
  return out;
}
