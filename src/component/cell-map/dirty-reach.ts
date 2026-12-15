/**
 * Which chunk meshes read a given cell -- and so which chunks an edit to that
 * cell must dirty. A leaf module (no registry, no WASM) so the rule can be
 * unit-tested directly; `mesh-builder.ts` applies it.
 *
 * The answer depends on the mesher:
 *
 * - Greedy (`smoothing <= 0`): a chunk reads its own cells plus the single
 *   cell across each FACE, for neighbor occlusion. It never reads a diagonal
 *   neighbor. So an edit dirties its own chunk, and a face neighbor only when
 *   the cell sits exactly on that face.
 * - Smoothed (`smoothing > 0`): a chunk builds its vertex pool from its own
 *   cells plus a margin of `min(smoothing, chunkSize)` cells on every axis
 *   (diagonals included), and each margin cell reads one cell further for
 *   occlusion. Laplacian passes then carry a change across that whole margin
 *   to the chunk's border vertices. So an edit dirties every chunk whose
 *   bounds lie within that reach of the cell.
 *
 * Keep `meshReadReach` in step with the read margin in the WASM mesher
 * (`mesh_build_chunk_smoothed_impl`'s `overlap`). If the reach here is smaller
 * than what the mesher reads, an edit near a chunk border rebuilds one side
 * and not the other, and the two meshes stop meeting -- a seam that persists
 * until something else rebuilds the neighbor.
 */

export interface AxisTriple {
  x: number;
  y: number;
  z: number;
}

/**
 * How far beyond its own bounds a chunk's mesh reads, in cells per axis.
 * `0` on every axis means "greedy: face neighbors only" (handled separately
 * by `forEachChunkReadingCell`, since that rule excludes diagonals).
 */
export function meshReadReach(
  smoothing: number,
  chunkSize: AxisTriple,
): AxisTriple {
  if (!(smoothing > 0)) return { x: 0, y: 0, z: 0 };
  // The mesher's margin (`min(smoothing, chunkSize)`) plus the one-cell
  // occlusion read each margin cell makes.
  return {
    x: Math.min(smoothing, chunkSize.x) + 1,
    y: Math.min(smoothing, chunkSize.y) + 1,
    z: Math.min(smoothing, chunkSize.z) + 1,
  };
}

/**
 * Calls `visit` once with the WORLD chunk coordinate of every chunk whose
 * mesh reads world cell (x, y, z). The cell's own chunk is always visited.
 * Coordinates are world-space and may be negative; no window bounds are
 * applied here -- the caller decides what is resident.
 */
export function forEachChunkReadingCell(
  x: number,
  y: number,
  z: number,
  chunkSize: AxisTriple,
  smoothing: number,
  visit: (cx: number, cy: number, cz: number) => void,
): void {
  const cx = Math.floor(x / chunkSize.x);
  const cy = Math.floor(y / chunkSize.y);
  const cz = Math.floor(z / chunkSize.z);

  if (!(smoothing > 0)) {
    // Greedy: own chunk, plus a face neighbor per boundary the cell sits on.
    const localX = x - cx * chunkSize.x;
    const localY = y - cy * chunkSize.y;
    const localZ = z - cz * chunkSize.z;
    visit(cx, cy, cz);
    if (localX === 0) visit(cx - 1, cy, cz);
    if (localX === chunkSize.x - 1) visit(cx + 1, cy, cz);
    if (localY === 0) visit(cx, cy - 1, cz);
    if (localY === chunkSize.y - 1) visit(cx, cy + 1, cz);
    if (localZ === 0) visit(cx, cy, cz - 1);
    if (localZ === chunkSize.z - 1) visit(cx, cy, cz + 1);
    return;
  }

  // Smoothed: every chunk overlapping the box `cell +/- reach`.
  const reach = meshReadReach(smoothing, chunkSize);
  const minX = Math.floor((x - reach.x) / chunkSize.x);
  const maxX = Math.floor((x + reach.x) / chunkSize.x);
  const minY = Math.floor((y - reach.y) / chunkSize.y);
  const maxY = Math.floor((y + reach.y) / chunkSize.y);
  const minZ = Math.floor((z - reach.z) / chunkSize.z);
  const maxZ = Math.floor((z + reach.z) / chunkSize.z);
  for (let wz = minZ; wz <= maxZ; wz++) {
    for (let wy = minY; wy <= maxY; wy++) {
      for (let wx = minX; wx <= maxX; wx++) {
        visit(wx, wy, wz);
      }
    }
  }
}

/**
 * Calls `visit` with the WORLD chunk coordinate of every chunk whose mesh can
 * read ANY cell of chunk (cx, cy, cz) -- the whole-chunk counterpart of
 * `forEachChunkReadingCell`, for bulk writes and chunk refreshes. Greedy: the
 * chunk and its 6 face neighbors. Smoothed: the full 3x3x3 neighborhood (the
 * mesher's margin never exceeds one chunk, so one ring is enough).
 */
export function forEachChunkReadingChunk(
  cx: number,
  cy: number,
  cz: number,
  smoothing: number,
  visit: (cx: number, cy: number, cz: number) => void,
): void {
  if (!(smoothing > 0)) {
    visit(cx, cy, cz);
    visit(cx - 1, cy, cz);
    visit(cx + 1, cy, cz);
    visit(cx, cy - 1, cz);
    visit(cx, cy + 1, cz);
    visit(cx, cy, cz - 1);
    visit(cx, cy, cz + 1);
    return;
  }
  for (let dz = -1; dz <= 1; dz++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        visit(cx + dx, cy + dy, cz + dz);
      }
    }
  }
}
