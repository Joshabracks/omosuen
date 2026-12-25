/**
 * The decal store (camera/render/decal-store.ts): packing, binning and the
 * CPU mirror of the shader's projection.
 *
 * The load-bearing property is the same one visibility-shapes pins for fog: a
 * BINNED lookup must return exactly what a linear scan over every decal would.
 * The shader only ever walks one bin, so a decal missing from a bin its box
 * reaches is a decal with a hole in it.
 *
 * No WebGL, no scene, no registry.
 *
 * Run: npx tsx test/decal-store.test.ts
 */

import {
  DECAL_RECORD_TEXELS,
  DECAL_TEX_WIDTH,
  buildDecalStore,
  createDecalStore,
  decalSamplesAt,
} from '../src/component/camera/render/decal-store';
import type {
  DecalFrame,
  DecalStore,
} from '../src/component/camera/render/decal-store';
import { decalBasis } from '../src/component/decal-manager/presentation';
import type { DecalLook } from '../src/component/decal-manager/presentation';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed++;
    console.log(`  PASS  ${label}`);
  } else {
    failed++;
    console.error(`  FAIL  ${label}${detail ? ` -- ${detail}` : ''}`);
  }
}

// ── Fixtures ───────────────────────────────────────────────────────────────

function look(overrides: Partial<DecalLook> = {}): DecalLook {
  return {
    x: 0,
    y: 0,
    z: 0,
    nx: 0,
    ny: 1,
    nz: 0,
    rotation: 0,
    width: 16,
    height: 16,
    depth: 8,
    textureMapKey: 'marks',
    frame: 0,
    tintR: 1,
    tintG: 1,
    tintB: 1,
    tintA: 1,
    opacity: 1,
    emissionIntensity: 0,
    faceCutoff: 0.3,
    renderOrder: 0,
    ...overrides,
  };
}

/** Frame `f` of 'marks' is a 16x16 tile at x = 16 * f on page 0; 'other' is on page 1. */
function resolve(key: string, frame: number): DecalFrame | null {
  if (key === 'marks') {
    return { x: frame * 16, y: 32, width: 16, height: 16, atlasIndex: 0 };
  }
  if (key === 'other') {
    return { x: 0, y: 0, width: 8, height: 8, atlasIndex: 1 };
  }
  return null;
}

function build(looks: DecalLook[], minBin = 8): DecalStore {
  const store = createDecalStore();
  buildDecalStore(store, looks, resolve, minBin, null);
  return store;
}

/** Tiny deterministic PRNG so the fuzz below is repeatable. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/**
 * What a linear scan says covers a point: the store's own looks in record
 * order, tested with independent arithmetic (straight from the look, not from
 * the packed record).
 */
function linearCover(
  ordered: DecalLook[],
  px: number,
  py: number,
  pz: number,
  sx: number,
  sy: number,
  sz: number,
): number[] {
  const out: number[] = [];
  const b = new Float64Array(6);
  for (let i = 0; i < ordered.length; i++) {
    const l = ordered[i];
    const dx = px - l.x;
    const dy = py - l.y;
    const dz = pz - l.z;
    if (Math.abs(dx * l.nx + dy * l.ny + dz * l.nz) > l.depth) continue;
    decalBasis(l.nx, l.ny, l.nz, l.rotation, b);
    const u = (dx * b[0] + dy * b[1] + dz * b[2]) / l.width + 0.5;
    const v = (dx * b[3] + dy * b[4] + dz * b[5]) / l.height + 0.5;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
    if (sx * l.nx + sy * l.ny + sz * l.nz - l.faceCutoff <= 0) continue;
    out.push(i);
  }
  return out;
}

// ── Projection ─────────────────────────────────────────────────────────────
console.log('\nprojection');
{
  const store = build([look({ x: 100, y: 10, z: 50, frame: 2 })]);
  check('one decal packed', store.count === 1 && store.atlasIndex === 0);

  let s = decalSamplesAt(store, 100, 10, 50, 0, 1, 0);
  check(
    'centre of a ground decal maps to the middle of the image',
    s.length === 1 && s[0].u === 0.5 && s[0].v === 0.5,
  );
  check(
    '...and fetches the middle pixel of its frame',
    s[0].texelX === 2 * 16 + 8 && s[0].texelY === 32 + 8,
  );

  s = decalSamplesAt(store, 92, 10, 42, 0, 1, 0);
  check(
    'the -X,-Z corner is the image top-left pixel',
    s.length === 1 && s[0].texelX === 32 && s[0].texelY === 32,
  );
  s = decalSamplesAt(store, 107.99, 10, 57.99, 0, 1, 0);
  check(
    'the +X,+Z corner is the image bottom-right pixel',
    s.length === 1 && s[0].texelX === 32 + 15 && s[0].texelY === 32 + 15,
  );

  check('just outside the rectangle: nothing', decalSamplesAt(store, 108.01, 10, 50, 0, 1, 0).length === 0);
  check('within depth below the plane: drawn', decalSamplesAt(store, 100, 3, 50, 0, 1, 0).length === 1);
  check('beyond depth: nothing', decalSamplesAt(store, 100, 19, 50, 0, 1, 0).length === 0);
}
{
  const store = build([look({ x: 100, y: 10, z: 50 })]);
  check('a wall face inside the box takes no ground decal', decalSamplesAt(store, 100, 10, 50, 1, 0, 0).length === 0);
  check('a downward face takes no ground decal', decalSamplesAt(store, 100, 10, 50, 0, -1, 0).length === 0);
  const slope = decalSamplesAt(store, 100, 10, 50, 0, 0.38, Math.sqrt(1 - 0.38 * 0.38));
  check(
    'a steep slope just above the cutoff fades in partially',
    slope.length === 1 && slope[0].weight > 0 && slope[0].weight < 1,
    `${slope[0]?.weight}`,
  );
  const flat = decalSamplesAt(store, 100, 10, 50, 0, 1, 0);
  check('a face square to the decal gets full weight', flat[0].weight === 1);
}
{
  // A wall decal facing +X: image U runs along -Z, V runs down.
  const store = build([look({ x: 64, y: 40, z: 100, nx: 1, ny: 0, nz: 0 })]);
  const top = decalSamplesAt(store, 64, 47.9, 100, 1, 0, 0);
  const bottom = decalSamplesAt(store, 64, 32.1, 100, 1, 0, 0);
  check(
    'on a wall, higher on the wall is higher in the image',
    top.length === 1 && bottom.length === 1 && top[0].v < bottom[0].v,
  );
  check('a ground face takes no wall decal', decalSamplesAt(store, 64, 40, 100, 0, 1, 0).length === 0);
}
{
  // Quarter turn: image U now runs along world +Z.
  const store = build([look({ rotation: Math.PI / 2, width: 32, height: 8 })]);
  check(
    'rotation turns the footprint with the image',
    decalSamplesAt(store, 0, 0, 14, 0, 1, 0).length === 1 &&
      decalSamplesAt(store, 14, 0, 0, 0, 1, 0).length === 0,
  );
}
{
  const store = build([look({ opacity: 0.25 })]);
  check('opacity scales the weight', decalSamplesAt(store, 0, 0, 0, 0, 1, 0)[0].weight === 0.25);
}

// ── Draw order ─────────────────────────────────────────────────────────────
console.log('\ndraw order');
{
  // Given out of order; frame number marks which is which.
  const store = build([
    look({ renderOrder: 5, frame: 5 }),
    look({ renderOrder: -1, frame: 1 }),
    look({ renderOrder: 2, frame: 2 }),
    look({ renderOrder: 2, frame: 3 }),
  ]);
  const frames = decalSamplesAt(store, 0, 0, 0, 0, 1, 0).map(
    (s) => (s.texelX - 8) / 16,
  );
  check(
    'overlapping decals blend in ascending renderOrder, ties in given order',
    frames.join(',') === '1,2,3,5',
    frames.join(','),
  );
}
{
  const looks: DecalLook[] = [];
  for (let i = 0; i < 12; i++) looks.push(look({ renderOrder: i }));
  const store = build(looks);
  const s = decalSamplesAt(store, 0, 0, 0, 0, 1, 0);
  check('a fragment blends at most the per-fragment limit', s.length === 8);
  check('...and it is the bottom ones that are dropped', s[0].index === 4 && s[7].index === 11);
}

// ── Atlas pages and unresolved frames ──────────────────────────────────────
console.log('\natlas pages');
{
  const store = build([
    look({ textureMapKey: 'other' }),
    look({ x: 40 }),
    look({ x: 80 }),
    look({ textureMapKey: 'missing' }),
  ]);
  check('the page with the most decals is used', store.atlasIndex === 0);
  check('decals on another page are counted, not drawn', store.count === 2 && store.skippedOtherPage === 1);
  check('unresolved frames are counted separately', store.skippedUnresolved === 1);
  check('a skipped decal covers nothing', decalSamplesAt(store, 0, 0, 0, 0, 1, 0).length === 0);
}
{
  const store = build([]);
  check('an empty store is valid and covers nothing', store.count === 0 && store.atlasIndex === -1);
  check('...sampling it is safe', decalSamplesAt(store, 0, 0, 0, 0, 1, 0).length === 0);
}

// ── Binned == linear ───────────────────────────────────────────────────────
console.log('\nbinned == linear');
{
  const rand = rng(12345);
  const looks: DecalLook[] = [];
  const axes: [number, number, number][] = [
    [0, 1, 0],
    [1, 0, 0],
    [0, 0, 1],
    [-1, 0, 0],
    [0.6, 0.8, 0],
  ];
  for (let i = 0; i < 400; i++) {
    const n = axes[Math.floor(rand() * axes.length)];
    looks.push(
      look({
        x: rand() * 600,
        y: rand() * 40,
        z: rand() * 600,
        nx: n[0],
        ny: n[1],
        nz: n[2],
        rotation: rand() * Math.PI * 2,
        width: 4 + rand() * 60,
        height: 4 + rand() * 60,
        depth: 2 + rand() * 20,
        renderOrder: Math.floor(rand() * 4),
        faceCutoff: 0.3,
      }),
    );
  }
  const store = build(looks, 16);

  // Record order, for the linear scan to compare against: stable by renderOrder.
  const ordered = looks
    .map((l, i) => ({ l, i }))
    .sort((a, b) => a.l.renderOrder - b.l.renderOrder || a.i - b.i)
    .map((e) => e.l);

  let mismatches = 0;
  let covered = 0;
  let firstDetail = '';
  for (let k = 0; k < 20000; k++) {
    const px = rand() * 640 - 20;
    const py = rand() * 60 - 10;
    const pz = rand() * 640 - 20;
    const n = axes[Math.floor(rand() * axes.length)];
    const binned = decalSamplesAt(store, px, py, pz, n[0], n[1], n[2], Infinity).map((s) => s.index);
    const linear = linearCover(ordered, px, py, pz, n[0], n[1], n[2]);
    if (linear.length > 0) covered++;
    if (binned.join(',') !== linear.join(',')) {
      mismatches++;
      if (!firstDetail) firstDetail = `at (${px},${py},${pz}) binned [${binned}] linear [${linear}]`;
    }
  }
  check(
    'binned lookup matches a linear scan at 20000 points',
    mismatches === 0,
    `${mismatches} mismatches; ${firstDetail}`,
  );
  check('...and the points actually exercise decals', covered > 2000, `${covered} covered`);
}
{
  // Clipped to a window: lookups inside the window must be unaffected.
  const rand = rng(999);
  const looks: DecalLook[] = [];
  for (let i = 0; i < 200; i++) {
    looks.push(look({ x: rand() * 2000 - 500, z: rand() * 2000 - 500, width: 30, height: 30 }));
  }
  const whole = build(looks, 16);
  const clipped = createDecalStore();
  buildDecalStore(clipped, looks, resolve, 16, { minX: 200, minZ: 200, maxX: 700, maxZ: 700 });
  let diff = 0;
  for (let k = 0; k < 5000; k++) {
    const px = 200 + rand() * 500;
    const pz = 200 + rand() * 500;
    const a = decalSamplesAt(whole, px, 0, pz, 0, 1, 0, Infinity).map((s) => s.index).join(',');
    const b = decalSamplesAt(clipped, px, 0, pz, 0, 1, 0, Infinity).map((s) => s.index).join(',');
    if (a !== b) diff++;
  }
  check('clipping the bins to the window changes nothing inside it', diff === 0, `${diff}`);
  check(
    'clipping keeps the bin grid no larger than the window needs',
    clipped.grid.binsX * clipped.grid.binSize <= 500 + clipped.grid.binSize,
  );
}

// ── Packing ────────────────────────────────────────────────────────────────
console.log('\npacking');
{
  const looks: DecalLook[] = [];
  for (let i = 0; i < 3000; i++) {
    looks.push(look({ x: (i % 60) * 20, z: Math.floor(i / 60) * 20 }));
  }
  const store = build(looks, 16);
  const texels = store.recordBase + store.count * DECAL_RECORD_TEXELS;
  check('3000 decals pack', store.count === 3000);
  check('rows cover every texel in use', store.rows * DECAL_TEX_WIDTH >= texels);
  check('the buffer holds whole rows', store.data.length % (DECAL_TEX_WIDTH * 4) === 0 && store.data.length >= store.rows * DECAL_TEX_WIDTH * 4);
  const words = store.grid.binsX * store.grid.binsZ + 1 + store.grid.indexCount;
  check('records start after the bin words', store.recordBase * 4 >= words);
  check(
    'every bin index names a real record',
    (() => {
      const base = store.grid.binsX * store.grid.binsZ + 1;
      for (let k = 0; k < store.grid.indexCount; k++) {
        const v = store.data[base + k];
        if (!(v >= 0 && v < store.count) || v !== Math.floor(v)) return false;
      }
      return true;
    })(),
  );

  // Rebuilding smaller into the same store must not leave stale decals behind.
  buildDecalStore(store, [look({ x: 5, z: 5 })], resolve, 16, null);
  check('a rebuild replaces the previous contents', store.count === 1 && decalSamplesAt(store, 400, 0, 400, 0, 1, 0).length === 0);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
