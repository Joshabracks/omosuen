/**
 * Shape occupancy: the 4x4x4 mask a custom shape is reduced to, and the
 * shared id table. Run: npm run test:shape-occupancy
 */
import {
  OCCUPANCY_FIRST_ID,
  OCCUPANCY_FULL,
  OCCUPANCY_RES,
  occupancyBit,
  occupancyIdForMask,
  occupancyIdForShape,
  resetShapeOccupancy,
  shapeOccupancyTable,
  shapeOccupancyVersion,
  voxelizeShapeOccupancy,
} from '../src/component/cell-map/shape-occupancy';

let passed = 0;
function check(cond: boolean, label: string): void {
  if (!cond) throw new Error(`FAILED: ${label}`);
  passed++;
}

interface Raw {
  v: number[];
  ix: number[];
}
function quad(raw: Raw, c: number[][]): void {
  const base = raw.v.length / 3;
  for (const p of c) raw.v.push(p[0], p[1], p[2]);
  raw.ix.push(base, base + 1, base + 2, base, base + 2, base + 3);
}
function box(
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
): Raw {
  const r: Raw = { v: [], ix: [] };
  quad(r, [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]]);
  quad(r, [[x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]]);
  quad(r, [[x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]]);
  quad(r, [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]]);
  quad(r, [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]]);
  quad(r, [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]]);
  return r;
}
function count(mask: { lo: number; hi: number }): number {
  let n = 0;
  for (let b = 0; b < 32; b++) n += ((mask.lo >>> b) & 1) + ((mask.hi >>> b) & 1);
  return n;
}
const centre = (s: number): number => -0.5 + (s + 0.5) / OCCUPANCY_RES;

// A full cube fills every sub-cell and is not a table entry.
{
  const c = box(-0.5, 0.5, -0.5, 0.5, -0.5, 0.5);
  const m = voxelizeShapeOccupancy(c.v, c.ix);
  check(m.lo === 0xffffffff && m.hi === 0xffffffff, 'cube is full');
  check(occupancyIdForMask(m) === OCCUPANCY_FULL, 'full mask is byte 255');
}

// A half-height slab: the bottom two layers only.
{
  const c = box(-0.5, 0.5, -0.5, 0, -0.5, 0.5);
  const m = voxelizeShapeOccupancy(c.v, c.ix);
  check(m.lo === 0xffffffff && m.hi === 0, 'slab fills the lower half');
}

// An inset wall: x from -0.36 to 0.36 keeps the middle two columns only.
{
  const c = box(-0.2, 0.2, -0.5, 0.5, -0.5, 0.5);
  const m = voxelizeShapeOccupancy(c.v, c.ix);
  let ok = true;
  for (let sy = 0; sy < 4; sy++)
    for (let sz = 0; sz < 4; sz++)
      for (let sx = 0; sx < 4; sx++)
        if (occupancyBit(m, sx, sy, sz) !== (sx === 1 || sx === 2)) ok = false;
  check(ok, 'inset wall keeps its middle columns');
}

// A roof slope with NO side faces (an interior roof cell): an underside and a
// top that rises along +x, authored as a fan round the centre like the real
// ones. Every sub-cell whose centre is under the slope is set, none above.
{
  const h = (x: number): number => -0.5 + (x + 0.5); // -0.5 at x=-0.5, +0.5 at x=0.5
  const r: Raw = { v: [], ix: [] };
  quad(r, [[-0.5, -0.5, -0.5], [0.5, -0.5, -0.5], [0.5, -0.5, 0.5], [-0.5, -0.5, 0.5]]);
  const c = r.v.length / 3;
  r.v.push(0, h(0), 0);
  const rim = [[-0.5, -0.5], [-0.5, 0], [-0.5, 0.5], [0, 0.5], [0.5, 0.5], [0.5, 0], [0.5, -0.5], [0, -0.5]];
  for (const [x, z] of rim) r.v.push(x, h(x), z);
  for (let i = 0; i < 8; i++) r.ix.push(c, c + 1 + i, c + 1 + ((i + 1) % 8));
  const m = voxelizeShapeOccupancy(r.v, r.ix);
  let ok = true;
  for (let sy = 0; sy < 4; sy++)
    for (let sz = 0; sz < 4; sz++)
      for (let sx = 0; sx < 4; sx++) {
        // Centres sit exactly on the slope where sx === sy; the nudge puts
        // them just under it (x nudge > y nudge).
        const under = centre(sy) <= h(centre(sx)) + 1e-3;
        if (occupancyBit(m, sx, sy, sz) !== under) ok = false;
      }
  check(ok, 'open-sided slope is solid under its surface');
  check(count(m) > 0 && count(m) < 64, 'slope is a partial cell');
}

// A shape with no inside at all still occupies the sub-cells it passes through.
{
  const r: Raw = { v: [], ix: [] };
  quad(r, [[-0.5, -0.5, 0.1], [0.5, -0.5, 0.1], [0.5, 0.5, 0.1], [-0.5, 0.5, 0.1]]);
  const m = voxelizeShapeOccupancy(r.v, r.ix);
  let ok = true;
  for (let sy = 0; sy < 4; sy++)
    for (let sz = 0; sz < 4; sz++)
      for (let sx = 0; sx < 4; sx++)
        if (occupancyBit(m, sx, sy, sz) !== (sz === 2)) ok = false;
  check(ok, 'flat panel falls back to the sub-cells it touches');
}

// Ids: equal masks share one, the table holds the bits, reset forgets them.
{
  resetShapeOccupancy();
  const v0 = shapeOccupancyVersion();
  const a = box(-0.5, 0.5, -0.5, 0, -0.5, 0.5);
  const b = box(-0.2, 0.2, -0.5, 0.5, -0.5, 0.5);
  const ia = occupancyIdForShape(a.v, a.ix);
  const ib = occupancyIdForShape(b.v, b.ix);
  check(ia === OCCUPANCY_FIRST_ID && ib === OCCUPANCY_FIRST_ID + 1, 'ids count up from the first');
  check(occupancyIdForShape(a.v, a.ix) === ia, 'an equal mask reuses its id');
  const t = shapeOccupancyTable();
  check(t[ia * 2] === 0xffffffff && t[ia * 2 + 1] === 0, 'table holds the mask');
  check(t[OCCUPANCY_FULL * 2] === 0xffffffff, 'entry 255 is full');
  check(shapeOccupancyVersion() > v0, 'version moves with the table');
  resetShapeOccupancy();
  check(t[ia * 2] === 0 && occupancyIdForShape(b.v, b.ix) === OCCUPANCY_FIRST_ID, 'reset starts over');
}

// Past 254 distinct masks a shape is a full cube again.
{
  resetShapeOccupancy();
  const warn = console.warn;
  let warned = 0;
  console.warn = (): void => {
    warned++;
  };
  let last = 0;
  for (let i = 1; i <= 260; i++) last = occupancyIdForMask({ lo: i, hi: 0 });
  console.warn = warn;
  check(last === OCCUPANCY_FULL, 'overflow falls back to 255');
  check(occupancyIdForMask({ lo: 254, hi: 0 }) === OCCUPANCY_FULL - 1, 'the 254th mask got the last id');
  check(warned === 1, 'overflow warns once');
  resetShapeOccupancy();
}

console.log(`shape occupancy: ${passed} checks PASSED`);
