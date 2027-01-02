/**
 * Shape occupancy: how much of its cell a custom shape fills, at a resolution
 * the cast-shadow ray can test.
 *
 * The solidity grid knows one thing per cell: solid or not. That is exact for
 * a cube and wrong for a roof slope or an inset wall, which the grid still
 * treats as a whole cube -- so a shadow ray leaving a slope was blocked by the
 * empty air above the neighbouring slope cell. An occupancy MASK is the
 * missing detail: the cell cut into 4 x 4 x 4 sub-cells, one bit each, set
 * where the shape is solid.
 *
 * Masks are shared. Every custom shape is reduced to its mask when it is
 * registered, equal masks get one id, and the id is what travels: the WASM
 * store writes it as the cell's solidity byte (1..254; 255 stays "a full
 * cube", 0 stays air) and the shader looks the bits up in a 256-entry table
 * (`u_shapeOccupancy`) by that id. So the per-cell cost is nothing -- the byte
 * was already there -- and the table is two words per distinct mask.
 *
 * Only the cast-shadow ray reads the bits. Line of sight, fog, AO and every
 * CPU mirror still ask "is the byte non-zero", so a partial cell is exactly as
 * solid as a cube to them.
 *
 * A leaf module: no imports, so its rules run under bare `tsx`
 * (`test:shape-occupancy`).
 */

/** Sub-cells per axis. Hard-coded again in `unified.frag`'s occupancy march. */
export const OCCUPANCY_RES = 4;

/** Smallest solidity byte that names a mask. Below it is air (0). */
export const OCCUPANCY_FIRST_ID = 1;

/** The solidity byte of a cell that fills its whole cube. Not a table entry. */
export const OCCUPANCY_FULL = 255;

/** Entries in the table the shader reads, one per possible solidity byte. */
export const OCCUPANCY_TABLE_SIZE = 256;

/** A mask: bit `sx + 4*sz + 16*sy` of the 64, low word first. */
export interface OccupancyMask {
  lo: number;
  hi: number;
}

/**
 * Sample points sit at sub-cell centres, nudged by these fractions of a cell.
 * Without the nudge a centre can lie exactly on a mesh edge (a fan's diagonal
 * spoke runs through `x == z`), where a crossing is counted twice or not at
 * all and the parity flips.
 */
const NUDGE_X = 0.0113;
const NUDGE_Y = 0.0071;
const NUDGE_Z = 0.0157;

/** Index of the sub-cell bit, matching the shader. */
export function occupancyBitIndex(sx: number, sy: number, sz: number): number {
  return sx + OCCUPANCY_RES * sz + OCCUPANCY_RES * OCCUPANCY_RES * sy;
}

/** Whether a mask has sub-cell (sx, sy, sz) set. */
export function occupancyBit(
  mask: OccupancyMask,
  sx: number,
  sy: number,
  sz: number,
): boolean {
  const bit = occupancyBitIndex(sx, sy, sz);
  return bit < 32
    ? ((mask.lo >>> bit) & 1) === 1
    : ((mask.hi >>> (bit - 32)) & 1) === 1;
}

// Scratch for the crossing counts of one sample point: [+axis, -axis] x 3.
const crossings = new Int32Array(6);

/**
 * Counts, for the point (px, py, pz), how many triangles an axis-aligned line
 * through it crosses on each side, for all three axes.
 */
function countCrossings(
  vertices: ArrayLike<number>,
  indices: ArrayLike<number>,
  px: number,
  py: number,
  pz: number,
): void {
  crossings.fill(0);
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const a = indices[t] * 3;
    const b = indices[t + 1] * 3;
    const c = indices[t + 2] * 3;
    for (let axis = 0; axis < 3; axis++) {
      // The other two axes span the plane the triangle is projected onto.
      const u = (axis + 1) % 3;
      const v = (axis + 2) % 3;
      const pu = u === 0 ? px : u === 1 ? py : pz;
      const pv = v === 0 ? px : v === 1 ? py : pz;
      const pa = axis === 0 ? px : axis === 1 ? py : pz;
      const au = vertices[a + u] - pu;
      const av = vertices[a + v] - pv;
      const bu = vertices[b + u] - pu;
      const bv = vertices[b + v] - pv;
      const cu = vertices[c + u] - pu;
      const cv = vertices[c + v] - pv;
      // Edge functions: the point is inside the projected triangle when all
      // three share a sign.
      const e0 = au * bv - av * bu;
      const e1 = bu * cv - bv * cu;
      const e2 = cu * av - cv * au;
      const area = e0 + e1 + e2;
      if (Math.abs(area) < 1e-9) continue; // edge-on to this axis
      if (
        !((e0 >= 0 && e1 >= 0 && e2 >= 0) || (e0 <= 0 && e1 <= 0 && e2 <= 0))
      ) {
        continue;
      }
      // Barycentric weights give where along the axis the line meets it.
      const hit =
        (e1 * vertices[a + axis] +
          e2 * vertices[b + axis] +
          e0 * vertices[c + axis]) /
        area;
      if (hit > pa) crossings[axis * 2]++;
      else crossings[axis * 2 + 1]++;
    }
  }
}

/**
 * Marks every sub-cell a triangle passes through. The fallback for a shape
 * with no inside at all (a flat panel, a fence), which would otherwise cast
 * no shadow.
 */
function surfaceMask(
  vertices: ArrayLike<number>,
  indices: ArrayLike<number>,
): OccupancyMask {
  let lo = 0;
  let hi = 0;
  const res = OCCUPANCY_RES;
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const a = indices[t] * 3;
    const b = indices[t + 1] * 3;
    const c = indices[t + 2] * 3;
    // Enough steps that neighbouring samples are under half a sub-cell apart.
    let longest = 0;
    for (let k = 0; k < 3; k++) {
      longest = Math.max(
        longest,
        Math.abs(vertices[b + k] - vertices[a + k]),
        Math.abs(vertices[c + k] - vertices[a + k]),
        Math.abs(vertices[c + k] - vertices[b + k]),
      );
    }
    const steps = Math.max(1, Math.ceil(longest * res * 2));
    for (let i = 0; i <= steps; i++) {
      for (let j = 0; i + j <= steps; j++) {
        const wb = i / steps;
        const wc = j / steps;
        const wa = 1 - wb - wc;
        const x = wa * vertices[a] + wb * vertices[b] + wc * vertices[c];
        const y =
          wa * vertices[a + 1] + wb * vertices[b + 1] + wc * vertices[c + 1];
        const z =
          wa * vertices[a + 2] + wb * vertices[b + 2] + wc * vertices[c + 2];
        const sx = Math.min(res - 1, Math.max(0, Math.floor((x + 0.5) * res)));
        const sy = Math.min(res - 1, Math.max(0, Math.floor((y + 0.5) * res)));
        const sz = Math.min(res - 1, Math.max(0, Math.floor((z + 0.5) * res)));
        const bit = occupancyBitIndex(sx, sy, sz);
        if (bit < 32) lo |= 1 << bit;
        else hi |= 1 << (bit - 32);
      }
    }
  }
  return { lo: lo >>> 0, hi: hi >>> 0 };
}

/**
 * Reduces a custom shape (vertices in cell-local -0.5..0.5) to its mask.
 *
 * A sub-cell is solid when its centre is inside the shape. "Inside" is
 * decided per axis: a line through the point along that axis crosses the
 * surface an odd number of times on BOTH sides. Any one axis agreeing is
 * enough, which is what lets a shape that is not watertight still have an
 * inside -- a roof cell in the middle of a roof has a top and an underside
 * and no side faces at all, and the vertical line still finds it.
 *
 * Centre sampling is deliberate: a set sub-cell then reaches at most about a
 * fifth of a cell beyond the true surface, which the shadow ray's start bias
 * covers. Marking every sub-cell the surface touches would reach a third of
 * a cell and the shape would shadow itself in steps.
 */
export function voxelizeShapeOccupancy(
  vertices: ArrayLike<number>,
  indices: ArrayLike<number>,
): OccupancyMask {
  let lo = 0;
  let hi = 0;
  const res = OCCUPANCY_RES;
  for (let sy = 0; sy < res; sy++) {
    const py = -0.5 + (sy + 0.5) / res + NUDGE_Y;
    for (let sz = 0; sz < res; sz++) {
      const pz = -0.5 + (sz + 0.5) / res + NUDGE_Z;
      for (let sx = 0; sx < res; sx++) {
        const px = -0.5 + (sx + 0.5) / res + NUDGE_X;
        countCrossings(vertices, indices, px, py, pz);
        let inside = false;
        for (let axis = 0; axis < 3; axis++) {
          if (
            (crossings[axis * 2] & 1) === 1 &&
            (crossings[axis * 2 + 1] & 1) === 1
          ) {
            inside = true;
            break;
          }
        }
        if (!inside) continue;
        const bit = occupancyBitIndex(sx, sy, sz);
        if (bit < 32) lo |= 1 << bit;
        else hi |= 1 << (bit - 32);
      }
    }
  }
  if (lo === 0 && hi === 0) return surfaceMask(vertices, indices);
  return { lo: lo >>> 0, hi: hi >>> 0 };
}

// ── The shared table ────────────────────────────────────────────────────────
//
// One table for the process, like the WASM custom-shape registry it sits
// beside (the engine has one resident cell store).

const table = new Uint32Array(OCCUPANCY_TABLE_SIZE * 2);
table[OCCUPANCY_FULL * 2] = 0xffffffff;
table[OCCUPANCY_FULL * 2 + 1] = 0xffffffff;
const idByMask = new Map<string, number>();
let nextId = OCCUPANCY_FIRST_ID;
let tableVersion = 1;
let warnedFull = false;

/**
 * The solidity byte for a mask: 255 for a full cell, otherwise the id shared
 * by every shape with this mask. Past 254 distinct masks a shape falls back
 * to 255 (a full cube, which is how every custom shape used to be treated).
 */
export function occupancyIdForMask(mask: OccupancyMask): number {
  if (mask.lo === 0xffffffff && mask.hi === 0xffffffff) return OCCUPANCY_FULL;
  const key = `${mask.lo}:${mask.hi}`;
  const known = idByMask.get(key);
  if (known !== undefined) return known;
  if (nextId >= OCCUPANCY_FULL) {
    if (!warnedFull) {
      warnedFull = true;
      console.warn(
        `[cell-map] more than ${OCCUPANCY_FULL - OCCUPANCY_FIRST_ID} distinct custom-shape occupancy masks; the rest cast shadows as full cubes.`,
      );
    }
    return OCCUPANCY_FULL;
  }
  const id = nextId++;
  idByMask.set(key, id);
  table[id * 2] = mask.lo;
  table[id * 2 + 1] = mask.hi;
  tableVersion++;
  return id;
}

/** The solidity byte for a custom shape's mesh. */
export function occupancyIdForShape(
  vertices: ArrayLike<number>,
  indices: ArrayLike<number>,
): number {
  return occupancyIdForMask(voxelizeShapeOccupancy(vertices, indices));
}

/** Forgets every mask. Call with the WASM registry's own clear. */
export function resetShapeOccupancy(): void {
  for (let id = OCCUPANCY_FIRST_ID; id < OCCUPANCY_FULL; id++) {
    table[id * 2] = 0;
    table[id * 2 + 1] = 0;
  }
  idByMask.clear();
  nextId = OCCUPANCY_FIRST_ID;
  tableVersion++;
}

/** The table as uploaded: `[lo, hi]` per solidity byte. Never replaced. */
export function shapeOccupancyTable(): Uint32Array {
  return table;
}

/** Moves whenever the table's contents do. */
export function shapeOccupancyVersion(): number {
  return tableVersion;
}
