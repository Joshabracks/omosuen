/**
 * Which chunks an edited cell dirties (src/component/cell-map/dirty-reach.ts).
 *
 * The rule has to match what each mesher reads. Greedy meshing reads across a
 * chunk face only, so the long-standing rule -- own chunk, plus a face
 * neighbour when the cell sits on that face -- must be unchanged. Smoothed
 * meshing reads a margin of cells on every axis, diagonals included, so an
 * edit near a border (not just on it) must reach the bordering and diagonal
 * chunks; missing one leaves a seam (test:wasm-mesh's border-agreement check
 * pins the mesher half of this).
 *
 * Run: npx tsx test/dirty-reach.test.ts
 */

import {
  forEachChunkReadingCell,
  forEachChunkReadingChunk,
  meshReadReach,
} from '../src/component/cell-map/dirty-reach';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.error(`  ✗ ${label}${detail ? ` -- ${detail}` : ''}`);
  }
}

const CHUNK = { x: 16, y: 16, z: 16 };

function chunksFor(
  x: number,
  y: number,
  z: number,
  smoothing: number,
  chunkSize = CHUNK,
): string[] {
  const out: string[] = [];
  forEachChunkReadingCell(x, y, z, chunkSize, smoothing, (cx, cy, cz) => {
    out.push(`${cx},${cy},${cz}`);
  });
  return out;
}

function sameSet(actual: string[], expected: string[]): boolean {
  return (
    new Set(actual).size === actual.length &&
    actual.length === expected.length &&
    expected.every((e) => actual.includes(e))
  );
}

/** Reference: every chunk whose bounds, grown by `reach`, contain the cell. */
function bruteForce(
  x: number,
  y: number,
  z: number,
  reach: { x: number; y: number; z: number },
  chunkSize: { x: number; y: number; z: number },
): string[] {
  const out: string[] = [];
  for (let cz = -12; cz <= 12; cz++) {
    for (let cy = -12; cy <= 12; cy++) {
      for (let cx = -12; cx <= 12; cx++) {
        const inside =
          x >= cx * chunkSize.x - reach.x &&
          x < (cx + 1) * chunkSize.x + reach.x &&
          y >= cy * chunkSize.y - reach.y &&
          y < (cy + 1) * chunkSize.y + reach.y &&
          z >= cz * chunkSize.z - reach.z &&
          z < (cz + 1) * chunkSize.z + reach.z;
        if (inside) out.push(`${cx},${cy},${cz}`);
      }
    }
  }
  return out;
}

console.log('greedy (smoothing 0): face neighbours only');
check('interior cell dirties its own chunk only', sameSet(chunksFor(5, 5, 5, 0), ['0,0,0']));
check(
  'cell on the -X face adds the -X neighbour',
  sameSet(chunksFor(16, 5, 5, 0), ['1,0,0', '0,0,0']),
);
check(
  'cell on the +X face adds the +X neighbour',
  sameSet(chunksFor(15, 5, 5, 0), ['0,0,0', '1,0,0']),
);
check(
  'corner cell adds three face neighbours and no diagonal',
  sameSet(chunksFor(0, 0, 0, 0), ['0,0,0', '-1,0,0', '0,-1,0', '0,0,-1']),
);
check(
  'cell one inside a border dirties no neighbour',
  sameSet(chunksFor(14, 5, 5, 0), ['0,0,0']),
);
check(
  'negative coordinates floor to the right chunk',
  sameSet(chunksFor(-1, 5, 5, 0), ['-1,0,0', '0,0,0']),
);

console.log('smoothed: the mesher margin, diagonals included');
check(
  'reach is the margin plus one, capped per axis by chunk size',
  JSON.stringify(meshReadReach(5, { x: 16, y: 4, z: 16 })) ===
    JSON.stringify({ x: 6, y: 5, z: 6 }),
  JSON.stringify(meshReadReach(5, { x: 16, y: 4, z: 16 })),
);
check(
  'corner cell dirties all 8 chunks around the corner',
  chunksFor(0, 0, 0, 1).length === 8 && chunksFor(0, 0, 0, 1).includes('-1,-1,-1'),
);
check(
  'XZ corner of a column dirties the diagonal chunk',
  chunksFor(16, 8, 16, 5).includes('0,0,0') && chunksFor(16, 8, 16, 5).includes('0,0,1'),
);
check(
  'cell one inside a border dirties the neighbour (smoothing 1)',
  sameSet(chunksFor(14, 8, 8, 1), ['0,0,0', '1,0,0']),
);
check(
  'cell `smoothing` cells inside a border dirties the neighbour',
  chunksFor(10, 8, 8, 5).includes('1,0,0'),
);
check(
  'cell beyond the reach does not',
  sameSet(chunksFor(9, 8, 8, 5), ['0,0,0']),
);
check('deep interior cell dirties its own chunk only', sameSet(chunksFor(8, 8, 8, 1), ['0,0,0']));

let mismatches = 0;
const sizes = [CHUNK, { x: 8, y: 32, z: 4 }];
for (const chunkSize of sizes) {
  for (const smoothing of [1, 2, 5, 9]) {
    const reach = meshReadReach(smoothing, chunkSize);
    for (let x = -20; x <= 20; x += 1) {
      for (let y = -9; y <= 9; y += 3) {
        for (let z = -20; z <= 20; z += 5) {
          const got = chunksFor(x, y, z, smoothing, chunkSize);
          if (!sameSet(got, bruteForce(x, y, z, reach, chunkSize))) mismatches++;
        }
      }
    }
  }
}
check('matches a brute-force box test, negative coordinates included', mismatches === 0, `${mismatches} mismatches`);

console.log('whole-chunk writes');
const around = (smoothing: number): string[] => {
  const out: string[] = [];
  forEachChunkReadingChunk(2, 0, -1, smoothing, (cx, cy, cz) => out.push(`${cx},${cy},${cz}`));
  return out;
};
check('greedy: the chunk and its 6 face neighbours', sameSet(around(0), ['2,0,-1', '1,0,-1', '3,0,-1', '2,-1,-1', '2,1,-1', '2,0,-2', '2,0,0']));
check('smoothed: the full 3x3x3 neighbourhood', new Set(around(3)).size === 27 && around(3).includes('1,-1,-2'));

console.log(`\ndirty-reach: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
