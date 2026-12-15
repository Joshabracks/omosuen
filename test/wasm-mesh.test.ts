/**
 * Golden-snapshot regression test for the render WASM chunk mesher (greedy +
 * smoothed). Run: npm run test:wasm-mesh
 *
 * Parity vs the JS reference was proven during the port (step 2a/2b); the JS
 * mesher has since been deleted (single source of truth). This test pins the
 * WASM output for fixed seeds/configs via a content hash so future regressions
 * are caught. To re-baseline after an intentional mesh change, set GOLDENS = {}
 * and re-run — the test prints the captured hashes — then paste them back.
 */
import { Vector3D, Array3D } from '../src/math';
import { packCell } from '../src/component/cell-map/types';

// This test drives the WASM mesher directly (bypassing cell-map's per-instance
// `chunkSize`, which is now runtime-configurable), so it pins its own chunk
// size matching CHUNK_SIZE's Rust-side default ([16,16,16], unset unless
// mesh_set_chunk_size is called), keeping these golden hashes stable.
const CHUNK_SIZE = 16;

/**
 * Local copy of generateDefaultCubeMesh (a 24-vertex cube with per-face 0..1 UVs,
 * local -0.5..0.5). Inlined to avoid importing the cell-map barrel, which pulls in
 * .vert/.frag shader modules that tsx can't load.
 */
function uvCubeMesh(): {
  vertices: Float32Array;
  uvs: Float32Array;
  indices: Uint16Array;
} {
  const vertices = new Float32Array([
    -0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0.5, 0.5, 0.5, -0.5, 0.5, 0.5, // Front (+Z)
    0.5, -0.5, -0.5, -0.5, -0.5, -0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, // Back (-Z)
    -0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, -0.5, -0.5, 0.5, -0.5, // Top (+Y)
    -0.5, -0.5, -0.5, 0.5, -0.5, -0.5, 0.5, -0.5, 0.5, -0.5, -0.5, 0.5, // Bottom (-Y)
    0.5, -0.5, 0.5, 0.5, -0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0.5, 0.5, // Right (+X)
    -0.5, -0.5, -0.5, -0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5, -0.5, // Left (-X)
  ]);
  const faceUv = [0, 1, 1, 1, 1, 0, 0, 0]; // V flipped to atlas convention (v=0 at top)
  const uvs = new Float32Array([...faceUv, ...faceUv, ...faceUv, ...faceUv, ...faceUv, ...faceUv]);
  const indices = new Uint16Array(
    [0, 4, 8, 12, 16, 20].flatMap((b) => [b, b + 1, b + 2, b, b + 2, b + 3]),
  );
  return { vertices, uvs, indices };
}
import {
  initRenderWasm,
  loadCellStore,
  setMeshCellSize,
  setMeshEdgeOccludes,
  setMeshSmoothing,
  setMeshMaterialWeights,
  setCustomShape,
  clearCustomShapes,
  buildChunkMeshWasm,
  buildChunkMeshSmoothedWasm,
  type ChunkMeshResult,
} from '../src/component/camera/render/wasm';
import { buildRenderWasm } from '../build-tools/wasm.mjs';

// Captured from the parity-proven WASM output. Keyed by case name.
const GOLDENS: Record<string, number> = {
  // Re-baselined for the new trueFaceDir3 vertex field (stride 10/12 -> 13/15,
  // see .omosuen_requests/009-cell-highlight-cost.md's follow-up fix for
  // setEmissionColor's per-face highlight bug) -- content-only shift, no
  // change to position/topology, hashes just move with the added floats.
  'g1-greedy': 1672683969,
  'g2-greedy-1mat': 3713878264,
  'g3-greedy-allsolid': 1173199007,
  'g4-greedy-allair': 520366341,
  's1-smooth-flat': 2594956124,
  // s2/s3 re-baselined when the smoothed mesher's read margin grew by one cell
  // for smooth normals (normalSmoothing > 0), so adjacent chunks light their
  // shared border identically -- see borderAgreementCheck. Normals only;
  // s1/s4 (normalSmoothing 0) did not move.
  's2-smooth-fullnorm': 3668899050,
  // Updated for the min-weight seam rule: shared vertices take the lowest
  // (hardest) contributing cell weight instead of the average, so random-weight
  // cases shift. Uniform-weight cases (s1/s2) are unaffected.
  's3-smooth-lerp-randw': 1821516871,
  's4-smooth-multichunk': 2964681758,
};

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fnv1a(h: number, bytes: Uint8Array): number {
  let hash = h;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function asBytes(
  view: Float32Array | Uint32Array,
): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function hashChunk(h: number, r: ChunkMeshResult): number {
  let hash = h;
  // Distinguish null vs empty and capture shape.
  const meta = new Uint32Array([
    r.vertices ? r.vertices.length : 0xffffffff,
    r.indices ? r.indices.length : 0xffffffff,
    r.ranges.length,
  ]);
  hash = fnv1a(hash, asBytes(meta));
  if (r.vertices) hash = fnv1a(hash, asBytes(r.vertices));
  if (r.indices) hash = fnv1a(hash, asBytes(r.indices));
  if (r.ranges.length > 0) {
    const rb = new Uint32Array(r.ranges.length * 3);
    for (let i = 0; i < r.ranges.length; i++) {
      rb[i * 3] = r.ranges[i].materialIndex;
      rb[i * 3 + 1] = r.ranges[i].indexOffset;
      rb[i * 3 + 2] = r.ranges[i].indexCount;
    }
    hash = fnv1a(hash, asBytes(rb));
  }
  return hash;
}

interface Case {
  name: string;
  size: Vector3D;
  cellSize: Vector3D;
  mats: number;
  solid: number;
  smoothing: number; // 0 = greedy
  normalSmoothing: number;
  randomWeights: boolean;
  seed: number;
}

function buildPacked(c: Case): Array3D<number> {
  const rng = makeRng(c.seed);
  const packed = new Array3D<number>(c.size);
  packed.forEach((_v, _x, _y, _z, i) => {
    const shapeIndex = rng() < c.solid ? 1 : 0;
    const materialIndex = Math.floor(rng() * c.mats);
    packed.indexSet(
      i,
      packCell({ materialIndex, shapeIndex, emissionIntensity: 0, visible: true }),
    );
  });
  return packed;
}

function buildWeights(c: Case): Array3D<number> {
  const rng = makeRng(c.seed ^ 0x9e3779b9);
  const weights = new Array3D<number>(c.size);
  weights.forEach((_v, _x, _y, _z, i) => {
    weights.indexSet(i, c.randomWeights ? Math.floor(rng() * 16) : 8);
  });
  return weights;
}

function chunkCoords(size: Vector3D): { cx: number; cy: number; cz: number }[] {
  const gx = Math.ceil(size.x / CHUNK_SIZE);
  const gy = Math.ceil(size.y / CHUNK_SIZE);
  const gz = Math.ceil(size.z / CHUNK_SIZE);
  const out: { cx: number; cy: number; cz: number }[] = [];
  for (let cz = 0; cz < gz; cz++) {
    for (let cy = 0; cy < gy; cy++) {
      for (let cx = 0; cx < gx; cx++) out.push({ cx, cy, cz });
    }
  }
  return out;
}

function caseHash(c: Case): number {
  const packed = buildPacked(c);
  const total = c.size.x * c.size.y * c.size.z;
  loadCellStore(packed.value, total, c.size.x, c.size.y, c.size.z);
  setMeshCellSize(c.cellSize.x, c.cellSize.y, c.cellSize.z);
  const smoothed = c.smoothing > 0;
  if (smoothed) {
    const weights = buildWeights(c);
    setMeshSmoothing(weights.value, total, c.smoothing, c.normalSmoothing);
  }

  let h = 0x811c9dc5;
  for (const { cx, cy, cz } of chunkCoords(c.size)) {
    const r = smoothed
      ? buildChunkMeshSmoothedWasm(cx, cy, cz)
      : buildChunkMeshWasm(cx, cy, cz);
    h = hashChunk(h, r);
  }
  return h;
}

/**
 * Explicit (non-golden) check of the min-weight seam rule and the per-material
 * smoothing override. Two solid cells sit side by side along X with different
 * materials: cell 0 (material 0) is made HARD via a material override (weight 0)
 * while cell 1 (material 1) falls back to the soft map weight (15).
 *
 * The min rule means a vertex shared by a hard and a soft cell takes the hard
 * (0) weight, so the seam stays pinned to the grid while the soft cell's
 * far corners are free to move. Asserts:
 *   - every vertex on the x=1 seam plane stays exactly at its original position
 *   - at least one soft far-corner vertex (orig x=2) moves inward (x < 2)
 * Returns the number of failed assertions.
 */
function seamRuleCheck(): number {
  const size = new Vector3D(2, 1, 1);
  const total = size.x * size.y * size.z;
  const packed = new Array3D<number>(size);
  // cell 0 → material 0 (hard), cell 1 → material 1 (soft); both solid + visible
  packed.indexSet(
    0,
    packCell({ materialIndex: 0, shapeIndex: 1, emissionIntensity: 0, visible: true }),
  );
  packed.indexSet(
    1,
    packCell({ materialIndex: 1, shapeIndex: 1, emissionIntensity: 0, visible: true }),
  );
  loadCellStore(packed.value, total, size.x, size.y, size.z);
  setMeshCellSize(1, 1, 1);

  // Soft everywhere via the map weight; material 0 overrides to hard (0).
  const mapWeights = new Array3D<number>(size);
  mapWeights.forEach((_v, _x, _y, _z, i) => mapWeights.indexSet(i, 15));
  setMeshSmoothing(mapWeights.value, total, 8, 0);
  setMeshMaterialWeights(new Int32Array([0, -1])); // mat 0 → 0, mat 1 → use map (15)

  const r = buildChunkMeshSmoothedWasm(0, 0, 0);
  let fails = 0;
  if (!r.vertices) {
    console.error('  ✗ seam-rule: no vertices produced');
    return 1;
  }

  const eps = 1e-4;
  const v = r.vertices;
  const stride = r.stride;
  let seamCount = 0;
  let movedFarCorner = false;
  for (let i = 0; i < v.length; i += stride) {
    const px = v[i],
      py = v[i + 1],
      pz = v[i + 2];
    const ox = v[i + 6],
      oy = v[i + 7],
      oz = v[i + 8];
    if (Math.abs(ox - 1) < eps) {
      // Seam vertex (shared with the hard cell) must stay pinned to original.
      seamCount++;
      if (
        Math.abs(px - ox) > eps ||
        Math.abs(py - oy) > eps ||
        Math.abs(pz - oz) > eps
      ) {
        console.error(
          `  ✗ seam-rule: seam vertex moved (${px},${py},${pz}) from (${ox},${oy},${oz})`,
        );
        fails++;
      }
    }
    if (Math.abs(ox - 2) < eps && px < 2 - eps) movedFarCorner = true;
  }
  if (seamCount === 0) {
    console.error('  ✗ seam-rule: no seam-plane vertices found');
    fails++;
  }
  if (!movedFarCorner) {
    console.error('  ✗ seam-rule: soft far corner did not move (override/smoothing inactive)');
    fails++;
  }
  if (fails === 0) {
    console.log(`  ✓ seam-rule (min weight + material override): ${seamCount} seam verts pinned`);
  }
  return fails;
}

/**
 * Custom shapes (shapeIndex >= 2) must emit NO cube faces from the WASM mesher
 * while still occluding neighbors. Three cells in a row (cube, X, cube): when the
 * middle is a custom shape the two end cubes lose their inner faces (10 faces);
 * when the middle is air those inner faces are exposed (12 faces). Returns fails.
 */
function shapeGatingCheck(): number {
  clearCustomShapes();
  setMeshCellSize(1, 1, 1);
  const build = (middleShape: number): number => {
    const packed = new Array3D<number>(new Vector3D(3, 1, 1));
    const cube = packCell({ materialIndex: 0, shapeIndex: 1, emissionIntensity: 0, visible: true });
    packed.indexSet(0, cube);
    packed.indexSet(1, packCell({ materialIndex: 0, shapeIndex: middleShape, emissionIntensity: 0, visible: true }));
    packed.indexSet(2, cube);
    loadCellStore(packed.value, 3, 3, 1, 1);
    const r = buildChunkMeshWasm(0, 0, 0);
    return r.indices ? r.indices.length / 6 : 0;
  };
  let fails = 0;
  const facesCustom = build(2);
  const facesAir = build(0);
  if (facesCustom !== 10) {
    console.error(`  ✗ shape-gating: custom middle should yield 10 faces (no cube, neighbors culled), got ${facesCustom}`);
    fails++;
  }
  if (facesAir !== 12) {
    console.error(`  ✗ shape-gating: air middle should yield 12 faces (inner faces exposed), got ${facesAir}`);
    fails++;
  }
  if (fails === 0) {
    console.log('  ✓ shape-gating: custom shape emits no cube but still occludes (10 vs air 12)');
  }
  return fails;
}

/**
 * Custom shapes (shapeIndex >= 2) must be emitted by the SMOOTHED mesher and
 * share vertices with neighboring cubes (deduped into the smoothing pool → no
 * seam). A row of cubes (material 0) with a wedge cell (shape 2, material 1)
 * between them: registering the wedge adds geometry, and at least one wedge
 * vertex coincides exactly with a cube vertex (same smoothed position). Returns fails.
 */
function customSmoothingCheck(): number {
  // One triangle on shared cell corners (local -0.5..0.5).
  const wedgeVerts = new Float32Array([
    -0.5, -0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, -0.5,
  ]);
  const wedgeIdx = new Uint16Array([0, 1, 2]);
  const size = new Vector3D(3, 1, 1);
  const total = 3;

  const build = (): ChunkMeshResult => {
    const packed = new Array3D<number>(size);
    packed.indexSet(0, packCell({ materialIndex: 0, shapeIndex: 1, emissionIntensity: 0, visible: true }));
    packed.indexSet(1, packCell({ materialIndex: 1, shapeIndex: 2, emissionIntensity: 0, visible: true }));
    packed.indexSet(2, packCell({ materialIndex: 0, shapeIndex: 1, emissionIntensity: 0, visible: true }));
    loadCellStore(packed.value, total, 3, 1, 1);
    setMeshCellSize(1, 1, 1);
    const weights = new Array3D<number>(size, 8);
    setMeshSmoothing(weights.value, total, 4, 0);
    setMeshMaterialWeights(new Int32Array([-1, -1]));
    return buildChunkMeshSmoothedWasm(0, 0, 0);
  };

  let fails = 0;

  clearCustomShapes();
  const i0 = build().indices?.length ?? 0;

  clearCustomShapes();
  setCustomShape(2, wedgeVerts, wedgeIdx);
  const withShape = build();
  const i1 = withShape.indices?.length ?? 0;

  if (i1 <= i0) {
    console.error(`  ✗ custom-smoothing: smoothed mesher emitted no wedge geometry (i0=${i0}, i1=${i1})`);
    fails++;
  }

  // Coupling: a wedge (material 1) vertex must exactly equal a cube (material 0)
  // vertex — proving they deduped into a single smoothed vertex (no seam).
  const v = withShape.vertices;
  const idx = withShape.indices;
  if (v && idx) {
    const matPositions = (mat: number): Set<string> => {
      const s = new Set<string>();
      for (const r of withShape.ranges) {
        if (r.materialIndex !== mat) continue;
        for (let k = 0; k < r.indexCount; k++) {
          const vi = idx[r.indexOffset + k] * 9;
          s.add(`${v[vi]},${v[vi + 1]},${v[vi + 2]}`);
        }
      }
      return s;
    };
    const cubePos = matPositions(0);
    let shared = 0;
    for (const p of matPositions(1)) if (cubePos.has(p)) shared++;
    if (shared === 0) {
      console.error('  ✗ custom-smoothing: no wedge vertex coincides with a cube vertex (not coupled)');
      fails++;
    } else if (fails === 0) {
      console.log(`  ✓ custom-smoothing: wedge smoothed with cubes, ${shared} shared vertices (seamless)`);
    }
  }

  clearCustomShapes();
  return fails;
}

/**
 * A custom shape with per-vertex UVs widens the emitted vertex to 11 floats and
 * flags its draw range for UV sampling; without UVs it stays 9 floats / triplanar.
 */
function customUvCheck(): number {
  const verts = new Float32Array([-0.5, -0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, -0.5]);
  const idx = new Uint16Array([0, 1, 2]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1]);
  const size = new Vector3D(1, 1, 1);

  const buildWith = (withUv: boolean): ChunkMeshResult => {
    const packed = new Array3D<number>(size);
    packed.indexSet(0, packCell({ materialIndex: 0, shapeIndex: 2, emissionIntensity: 0, visible: true }));
    loadCellStore(packed.value, 1, 1, 1, 1);
    setMeshCellSize(1, 1, 1);
    clearCustomShapes();
    setCustomShape(2, verts, idx, withUv ? uvs : undefined);
    return buildChunkMeshWasm(0, 0, 0);
  };

  let fails = 0;
  const withUv = buildWith(true);
  if (withUv.stride !== 15) {
    console.error(`  ✗ custom-uv: expected stride 15 with UVs, got ${withUv.stride}`);
    fails++;
  }
  if (!withUv.ranges.some((r) => r.useMeshUV)) {
    console.error('  ✗ custom-uv: no UV-mode range was flagged');
    fails++;
  }
  const noUv = buildWith(false);
  if (noUv.stride !== 13) {
    console.error(`  ✗ custom-uv: expected stride 13 without UVs, got ${noUv.stride}`);
    fails++;
  }
  if (noUv.ranges.some((r) => r.useMeshUV)) {
    console.error('  ✗ custom-uv: UV bit set without UVs');
    fails++;
  }
  clearCustomShapes();
  if (fails === 0) {
    console.log('  ✓ custom-uv: UVs widen stride to 15 + flag the range; none → stride 13');
  }
  return fails;
}

/**
 * Per-side coverage: a cube next to a custom cell culls the shared face only when
 * the custom shape covers its facing side. Uncovering it (negX bit clear) makes
 * the cube emit that face — +6 indices vs the covered (default) case.
 */
function coverageCheck(): number {
  const verts = new Float32Array([-0.5, -0.5, -0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5]);
  const idx = new Uint16Array([0, 1, 2]);
  const size = new Vector3D(2, 1, 1);

  const build = (coverMask: number): number => {
    const packed = new Array3D<number>(size);
    packed.indexSet(0, packCell({ materialIndex: 0, shapeIndex: 1, emissionIntensity: 0, visible: true }));
    packed.indexSet(1, packCell({ materialIndex: 0, shapeIndex: 2, emissionIntensity: 0, visible: true }));
    loadCellStore(packed.value, 2, 2, 1, 1);
    setMeshCellSize(1, 1, 1);
    clearCustomShapes();
    setCustomShape(2, verts, idx, undefined, coverMask);
    const r = buildChunkMeshWasm(0, 0, 0);
    return r.indices ? r.indices.length : 0;
  };

  let fails = 0;
  const covered = build(0x3f); // negX (bit 5) covered → cube +X face culled
  const uncovered = build(0x3f & ~(1 << 5)); // negX uncovered → cube +X face emitted
  if (uncovered !== covered + 6) {
    console.error(`  ✗ coverage: uncovering the custom side should add the neighbor face (${covered} vs ${uncovered})`);
    fails++;
  }
  clearCustomShapes();
  if (fails === 0) {
    console.log('  ✓ coverage: uncovering a custom side lets the neighbor render its face (+6 indices)');
  }
  return fails;
}

/**
 * A per-vertex-UV custom CUBE is SMOOTHED under smoothing > 0 (geometry rounds) while
 * keeping per-face UVs intact and the UV-mode range flagged. (We deliberately smooth UV
 * cubes so they blend with surrounding terrain; the per-face UVs must survive the
 * position-dedup smoothing — the original bug collapsed them into a gradient.)
 */
function customUvSmoothedCheck(): number {
  const cube = uvCubeMesh();
  const size = new Vector3D(1, 1, 1);
  const packed = new Array3D<number>(size);
  packed.indexSet(0, packCell({ materialIndex: 0, shapeIndex: 2, emissionIntensity: 0, visible: true }));
  loadCellStore(packed.value, 1, 1, 1, 1);
  setMeshCellSize(1, 1, 1);
  const weights = new Array3D<number>(size, 8);
  setMeshSmoothing(weights.value, 1, 4, 0.75);
  setMeshMaterialWeights(new Int32Array([-1]));
  clearCustomShapes();
  setCustomShape(2, cube.vertices, cube.indices, cube.uvs);
  const r = buildChunkMeshSmoothedWasm(0, 0, 0);

  let fails = 0;
  if (r.stride !== 15) {
    console.error(`  ✗ custom-uv-smoothed: expected stride 15, got ${r.stride}`);
    fails++;
  }
  const uvRanges = r.ranges.filter((rr) => rr.useMeshUV);
  if (uvRanges.length === 0) {
    console.error('  ✗ custom-uv-smoothed: no UV-mode range under smoothing');
    fails++;
  }
  const v = r.vertices;
  const idx = r.indices;
  let tris = 0;
  const uvSet = new Set<string>();
  if (v && idx) {
    for (const rr of uvRanges) {
      tris += rr.indexCount / 3;
      for (let k = 0; k < rr.indexCount; k++) {
        const vi = idx[rr.indexOffset + k] * 11;
        // Per-face UVs must survive the smoothing pass (4 distinct corner UVs), even
        // though the geometry positions are now intentionally rounded.
        uvSet.add(`${v[vi + 9].toFixed(3)},${v[vi + 10].toFixed(3)}`);
      }
    }
  }
  if (uvSet.size < 4) {
    console.error(`  ✗ custom-uv-smoothed: per-face UVs collapsed (distinct UVs ${uvSet.size} < 4)`);
    fails++;
  }
  if (tris !== 12) {
    console.error(`  ✗ custom-uv-smoothed: lone uvCube should emit 12 tris (6 faces), got ${tris}`);
    fails++;
  }
  clearCustomShapes();
  if (fails === 0) {
    console.log('  ✓ custom-uv-smoothed: uvCube smooths while keeping per-face UVs under smoothing:4');
  }
  return fails;
}

/**
 * A per-vertex-UV custom cube must cull the faces hidden by solid neighbors. A lone
 * uvCube emits all 6 faces (12 tris); one wedged between two solid cubes loses its
 * ±X faces (8 tris). Counts only UV-mode (useMeshUV) triangles, in the greedy path.
 */
function customUvCullingCheck(): number {
  const cube = uvCubeMesh();
  const uvTris = (r: ChunkMeshResult): number => {
    let n = 0;
    for (const rr of r.ranges) if (rr.useMeshUV) n += rr.indexCount / 3;
    return n;
  };

  const lonePacked = new Array3D<number>(new Vector3D(1, 1, 1));
  lonePacked.indexSet(0, packCell({ materialIndex: 0, shapeIndex: 2, emissionIntensity: 0, visible: true }));
  loadCellStore(lonePacked.value, 1, 1, 1, 1);
  setMeshCellSize(1, 1, 1);
  clearCustomShapes();
  setCustomShape(2, cube.vertices, cube.indices, cube.uvs);
  const lone = uvTris(buildChunkMeshWasm(0, 0, 0));

  const rowPacked = new Array3D<number>(new Vector3D(3, 1, 1));
  rowPacked.indexSet(0, packCell({ materialIndex: 0, shapeIndex: 1, emissionIntensity: 0, visible: true }));
  rowPacked.indexSet(1, packCell({ materialIndex: 0, shapeIndex: 2, emissionIntensity: 0, visible: true }));
  rowPacked.indexSet(2, packCell({ materialIndex: 0, shapeIndex: 1, emissionIntensity: 0, visible: true }));
  loadCellStore(rowPacked.value, 3, 3, 1, 1);
  setMeshCellSize(1, 1, 1);
  clearCustomShapes();
  setCustomShape(2, cube.vertices, cube.indices, cube.uvs);
  const wedged = uvTris(buildChunkMeshWasm(0, 0, 0));

  let fails = 0;
  if (lone !== 12) {
    console.error(`  ✗ custom-uv-culling: lone uvCube should be 12 tris, got ${lone}`);
    fails++;
  }
  if (wedged !== 8) {
    console.error(`  ✗ custom-uv-culling: uvCube between two cubes should cull ±X → 8 tris, got ${wedged}`);
    fails++;
  }
  clearCustomShapes();
  if (fails === 0) {
    console.log('  ✓ custom-uv-culling: uvCube culls faces hidden by solid neighbors (12 → 8 tris)');
  }
  return fails;
}

/**
 * `setMeshEdgeOccludes` gates whether a face-culling neighbor lookup that
 * falls entirely outside the resident store defaults to occluding (true) or
 * empty (false, the WASM default). A single solid cell alone in a 1x1x1
 * store has every neighbor out-of-bounds by construction: with the flag off
 * (default, matches every other case in this file) all 6 faces render, same
 * as always; with it on, all 6 are culled (a `CellWindow`-backed caller's
 * real scenario — an edge chunk whose true neighbor just hasn't loaded yet
 * shouldn't expose an interior cross-section). Checks both the default-cube
 * path (`buildChunkMeshWasm`) and the custom-shape UV-cube path (reusing
 * `customUvCullingCheck`'s "lone" setup). Always resets the flag to false
 * before returning, since every other check in this file assumes it's off.
 */
function edgeOccludesCheck(): number {
  let fails = 0;

  clearCustomShapes();
  setMeshCellSize(1, 1, 1);
  const lonePacked = new Array3D<number>(new Vector3D(1, 1, 1));
  lonePacked.indexSet(0, packCell({ materialIndex: 0, shapeIndex: 1, emissionIntensity: 0, visible: true }));
  loadCellStore(lonePacked.value, 1, 1, 1, 1);

  setMeshEdgeOccludes(false);
  const facesOff = buildChunkMeshWasm(0, 0, 0).indices?.length ?? 0;
  if (facesOff / 6 !== 6) {
    console.error(`  ✗ edge-occludes: lone cube with flag off should render all 6 faces, got ${facesOff / 6}`);
    fails++;
  }

  setMeshEdgeOccludes(true);
  const facesOn = buildChunkMeshWasm(0, 0, 0).indices?.length ?? 0;
  if (facesOn !== 0) {
    console.error(`  ✗ edge-occludes: lone cube with flag on should render 0 faces (unknown neighbor occludes), got ${facesOn / 6}`);
    fails++;
  }

  const cube = uvCubeMesh();
  const uvTris = (r: ChunkMeshResult): number => {
    let n = 0;
    for (const rr of r.ranges) if (rr.useMeshUV) n += rr.indexCount / 3;
    return n;
  };
  const loneShapePacked = new Array3D<number>(new Vector3D(1, 1, 1));
  loneShapePacked.indexSet(0, packCell({ materialIndex: 0, shapeIndex: 2, emissionIntensity: 0, visible: true }));
  loadCellStore(loneShapePacked.value, 1, 1, 1, 1);
  clearCustomShapes();
  setCustomShape(2, cube.vertices, cube.indices, cube.uvs);
  const trisOn = uvTris(buildChunkMeshWasm(0, 0, 0));
  if (trisOn !== 0) {
    console.error(`  ✗ edge-occludes: lone UV-cube with flag on should cull all 12 tris, got ${trisOn}`);
    fails++;
  }

  clearCustomShapes();
  setMeshEdgeOccludes(false);
  if (fails === 0) {
    console.log('  ✓ edge-occludes: out-of-store neighbor renders when off, occludes when on (default-cube + UV-cube)');
  }
  return fails;
}

/**
 * `CellData.cullsNeighborFaces`: an EMPTY cell that occludes its neighbours'
 * faces anyway, for sealing a world boundary without adding matter.
 *
 * The pair of assertions is the whole feature -- the same geometry with the
 * flag off must render the face and with it on must not. If they ever agree,
 * the bit is not being read.
 */
function cullNeighborsCheck(): number {
  let fails = 0;

  clearCustomShapes();
  setMeshCellSize(1, 1, 1);
  setMeshEdgeOccludes(true); // seal the store edge, so only the flag varies

  const solid = {
    materialIndex: 0,
    shapeIndex: 1,
    emissionIntensity: 0,
    visible: true,
  };
  const air = (cull: boolean) => ({
    materialIndex: 0,
    shapeIndex: 0,
    emissionIntensity: 0,
    visible: false,
    cullsNeighborFaces: cull,
  });

  // A 2x1x1 store: one solid cube with one air cell beside it. With the store
  // edge sealed, the ONLY face that can render is the one facing that air.
  const build = (cull: boolean): number => {
    const packed = new Array3D<number>(new Vector3D(2, 1, 1));
    packed.indexSet(0, packCell(solid));
    packed.indexSet(1, packCell(air(cull)));
    // (flat, total, mapX, mapY, mapZ) -- 2 cells, laid out 2x1x1.
    loadCellStore(packed.value, 2, 2, 1, 1);
    return (buildChunkMeshWasm(0, 0, 0).indices?.length ?? 0) / 6;
  };

  const plainAir = build(false);
  if (plainAir !== 1) {
    console.error(
      `  ✗ cull-neighbors: plain air neighbour should leave 1 face, got ${plainAir}`,
    );
    fails++;
  }
  const cullingAir = build(true);
  if (cullingAir !== 0) {
    console.error(
      `  ✗ cull-neighbors: marked air neighbour should cull that face, got ${cullingAir}`,
    );
    fails++;
  }

  // Custom-shape path: a different culling site in the crate sharing the same
  // predicate. A regression in only one site would otherwise be silent.
  const cube = uvCubeMesh();
  const uvTris = (r: ChunkMeshResult): number => {
    let n = 0;
    for (const rr of r.ranges) if (rr.useMeshUV) n += rr.indexCount / 3;
    return n;
  };
  const buildShape = (cull: boolean): number => {
    const packed = new Array3D<number>(new Vector3D(2, 1, 1));
    packed.indexSet(0, packCell({ ...solid, shapeIndex: 2 }));
    packed.indexSet(1, packCell(air(cull)));
    // (flat, total, mapX, mapY, mapZ) -- 2 cells, laid out 2x1x1.
    loadCellStore(packed.value, 2, 2, 1, 1);
    clearCustomShapes();
    setCustomShape(2, cube.vertices, cube.indices, cube.uvs);
    return uvTris(buildChunkMeshWasm(0, 0, 0));
  };
  const shapePlain = buildShape(false);
  const shapeCulled = buildShape(true);
  if (shapePlain <= shapeCulled) {
    console.error(
      `  ✗ cull-neighbors: custom-shape path ignores the flag (${shapePlain} tris vs ${shapeCulled})`,
    );
    fails++;
  }

  clearCustomShapes();
  setMeshEdgeOccludes(false);
  if (fails === 0) {
    console.log(
      '  ✓ cull-neighbors: marked air culls neighbour faces (default-cube + UV-cube)',
    );
  }
  return fails;
}

/**
 * `CellData.ignoreFog` reaches the GPU on the vertex emission float: a flagged
 * cell's vertices carry `emission + 2`, which unified.vert decodes. Emission
 * proper is 0..1, so the two ranges cannot collide.
 *
 * Three things are pinned, on every mesher path that emits vertices:
 *   - a flagged cell's vertices are all at or above 2, an unflagged one's all
 *     at or below 1 (the bit is read, and only where it is set);
 *   - the glow underneath survives the encoding;
 *   - the greedy mesher does not merge a flagged face with an unflagged one of
 *     the same material, which would spread the flag across the merged quad.
 */
function ignoreFogCheck(): number {
  let fails = 0;
  const EMISSION_OFFSET = 9; // pos3 + normal3 + origPos3, then emission
  const fail = (msg: string): void => {
    console.error(`  ✗ ignore-fog: ${msg}`);
    fails++;
  };

  clearCustomShapes();
  setMeshCellSize(1, 1, 1);
  setMeshEdgeOccludes(false);

  const cell = (ignoreFog: boolean, emissionIntensity = 0, shapeIndex = 1) =>
    packCell({
      materialIndex: 0,
      shapeIndex,
      emissionIntensity,
      visible: true,
      ignoreFog,
    });
  const emissions = (r: ChunkMeshResult): number[] => {
    const out: number[] = [];
    if (!r.vertices) return out;
    for (let i = EMISSION_OFFSET; i < r.vertices.length; i += r.stride) {
      out.push(r.vertices[i]);
    }
    return out;
  };
  const load = (cells: number[]): void => {
    const packed = new Array3D<number>(new Vector3D(cells.length, 1, 1));
    cells.forEach((c, i) => packed.indexSet(i, c));
    loadCellStore(packed.value, cells.length, cells.length, 1, 1);
  };
  const smoothed = (cells: number[]): ChunkMeshResult => {
    load(cells);
    const weights = new Array3D<number>(new Vector3D(cells.length, 1, 1));
    setMeshSmoothing(weights.value, cells.length, 4, 0);
    return buildChunkMeshSmoothedWasm(0, 0, 0);
  };

  // Greedy cubes.
  load([cell(false)]);
  const plain = emissions(buildChunkMeshWasm(0, 0, 0));
  load([cell(true)]);
  const flagged = emissions(buildChunkMeshWasm(0, 0, 0));
  if (plain.length === 0 || !plain.every((e) => e === 0)) {
    fail(`an unflagged cube should emit emission 0, got ${plain.slice(0, 4)}`);
  }
  if (flagged.length !== plain.length || !flagged.every((e) => e === 2)) {
    fail(`a flagged cube should emit emission 2, got ${flagged.slice(0, 4)}`);
  }

  // The glow rides underneath: 31/31 = 1, so a flagged full-glow cube is 3.
  load([cell(true, 31)]);
  const glowing = emissions(buildChunkMeshWasm(0, 0, 0));
  if (!glowing.every((e) => e === 3)) {
    fail(`flagged + full emission should emit 3, got ${glowing.slice(0, 4)}`);
  }

  // No merge across the flag: two same-material cubes side by side are one
  // quad per long face when they match, and must stay separate when they don't.
  load([cell(false), cell(false)]);
  const mergedQuads = (buildChunkMeshWasm(0, 0, 0).indices?.length ?? 0) / 6;
  load([cell(false), cell(true)]);
  const mixed = buildChunkMeshWasm(0, 0, 0);
  const mixedQuads = (mixed.indices?.length ?? 0) / 6;
  if (mixedQuads <= mergedQuads) {
    fail(
      `a flagged and an unflagged cube merged (${mixedQuads} quads vs ${mergedQuads} for a matching pair)`,
    );
  }
  const mixedEmissions = emissions(mixed);
  if (!mixedEmissions.includes(0) || !mixedEmissions.includes(2)) {
    fail('a mixed pair should emit both flagged and unflagged vertices');
  }
  if (mixedEmissions.some((e) => e !== 0 && e !== 2)) {
    fail('a mixed pair emitted a blended emission value');
  }

  // Smoothed cubes: a different emit site sharing the same encoding.
  const smoothPlain = emissions(smoothed([cell(false)]));
  const smoothFlagged = emissions(smoothed([cell(true)]));
  if (smoothPlain.length === 0 || !smoothPlain.every((e) => e === 0)) {
    fail('smoothed path: an unflagged cube should emit emission 0');
  }
  if (!smoothFlagged.every((e) => e === 2)) {
    fail('smoothed path: a flagged cube should emit emission 2');
  }

  // Custom shapes, greedy and smoothed: two more emit sites.
  const cube = uvCubeMesh();
  setCustomShape(2, cube.vertices, cube.indices, cube.uvs);
  load([cell(true, 0, 2)]);
  const shapeFlagged = emissions(buildChunkMeshWasm(0, 0, 0));
  load([cell(false, 0, 2)]);
  const shapePlain = emissions(buildChunkMeshWasm(0, 0, 0));
  if (shapeFlagged.length === 0 || !shapeFlagged.every((e) => e === 2)) {
    fail('custom-shape path: a flagged shape should emit emission 2');
  }
  if (!shapePlain.every((e) => e === 0)) {
    fail('custom-shape path: an unflagged shape should emit emission 0');
  }
  const shapeSmoothFlagged = emissions(smoothed([cell(true, 0, 2)]));
  if (
    shapeSmoothFlagged.length === 0 ||
    !shapeSmoothFlagged.every((e) => e === 2)
  ) {
    fail('smoothed custom-shape path: a flagged shape should emit emission 2');
  }

  clearCustomShapes();
  if (fails === 0) {
    console.log(
      '  ✓ ignore-fog: flag rides the vertex emission float on all four emit paths, no merge across it',
    );
  }
  return fails;
}

/**
 * Two adjacent chunks must agree on every vertex of their shared border, or a
 * seam shows there. Builds a smoothed two-chunk heightmap terrain and compares
 * the border vertices (matched by pre-smoothing position) of chunk 0 and chunk
 * 1: smoothed position, and the smooth vertex normal (normalSmoothing 1, so
 * the emitted normal is the pure per-vertex one).
 *
 * Then pins the rule `dirty-reach.ts` implements: a cell edited INSIDE chunk 0
 * (not on its border) changes chunk 1's border vertices too, so rebuilding
 * chunk 0 alone leaves the two disagreeing, and rebuilding both restores
 * agreement. Returns fails.
 */
function borderAgreementCheck(SMOOTHING: number): number {
  const size = new Vector3D(CHUNK_SIZE * 2, 12, CHUNK_SIZE);
  const total = size.x * size.y * size.z;
  const solid = packCell({ materialIndex: 0, shapeIndex: 1, emissionIntensity: 0, visible: true });
  const air = packCell({ materialIndex: 0, shapeIndex: 0, emissionIntensity: 0, visible: true });

  const rng = makeRng(77);
  const heights: number[] = [];
  for (let i = 0; i < size.x * size.z; i++) heights.push(3 + Math.floor(rng() * 5));
  const packed = new Array3D<number>(size);
  packed.forEach((_v, x, y, z, i) => {
    packed.indexSet(i, y < heights[z * size.x + x] ? solid : air);
  });
  const weights = new Array3D<number>(size);
  weights.forEach((_v, _x, _y, _z, i) => weights.indexSet(i, 15));

  clearCustomShapes();
  setMeshCellSize(1, 1, 1);
  setMeshEdgeOccludes(false);
  setMeshMaterialWeights(new Int32Array([-1]));

  const load = (): void => {
    loadCellStore(packed.value, total, size.x, size.y, size.z);
    setMeshSmoothing(weights.value, total, SMOOTHING, 1);
  };

  type Border = Map<string, number[]>;
  // Border vertices of one chunk: orig position -> [px,py,pz,nx,ny,nz].
  const border = (cx: number): Border => {
    const r = buildChunkMeshSmoothedWasm(cx, 0, 0);
    const out: Border = new Map();
    if (!r.vertices) return out;
    const v = r.vertices;
    for (let i = 0; i < v.length; i += r.stride) {
      if (v[i + 6] !== CHUNK_SIZE) continue;
      out.set(`${v[i + 6]},${v[i + 7]},${v[i + 8]}`, [
        v[i], v[i + 1], v[i + 2], v[i + 3], v[i + 4], v[i + 5],
      ]);
    }
    return out;
  };
  // Largest position / normal difference over the vertices both sides emit.
  const compare = (a: Border, b: Border): { shared: number; pos: number; nrm: number } => {
    let shared = 0;
    let pos = 0;
    let nrm = 0;
    for (const [key, va] of a) {
      const vb = b.get(key);
      if (!vb) continue;
      shared++;
      for (let k = 0; k < 3; k++) pos = Math.max(pos, Math.abs(va[k] - vb[k]));
      for (let k = 3; k < 6; k++) nrm = Math.max(nrm, Math.abs(va[k] - vb[k]));
    }
    return { shared, pos, nrm };
  };

  let fails = 0;
  const fail = (msg: string): void => {
    console.error(`  ✗ border-agreement (smoothing ${SMOOTHING}): ${msg}`);
    fails++;
  };
  const EPS = 1e-5;

  load();
  let left = border(0);
  let right = border(1);
  const base = compare(left, right);
  if (base.shared === 0) fail('no shared border vertices found');
  if (base.pos > EPS) fail(`untouched terrain: border positions differ by ${base.pos}`);
  if (base.nrm > EPS) fail(`untouched terrain: border normals differ by ${base.nrm}`);

  // Edit cells inside chunk 0, 1 and 4 cells in from the border cell (x=15).
  let staleSeen = false;
  for (const inset of [1, 4]) {
    const x = CHUNK_SIZE - 1 - inset;
    const z = 8;
    const top = heights[z * size.x + x];
    for (let y = top; y < top + 3; y++) packed.set(new Vector3D(x, y, z), solid);
    heights[z * size.x + x] = top + 3;
    load();
    left = border(0);
    const stale = compare(left, right);
    if (stale.pos > EPS || stale.nrm > EPS) staleSeen = true;
    right = border(1);
    const fresh = compare(left, right);
    if (fresh.pos > EPS) fail(`edit ${inset} in: border positions differ by ${fresh.pos} after rebuilding both`);
    if (fresh.nrm > EPS) fail(`edit ${inset} in: border normals differ by ${fresh.nrm} after rebuilding both`);
  }
  if (!staleSeen) {
    fail('an edit inside the chunk never changed the neighbor\'s border (reach test is vacuous)');
  }

  if (fails === 0) {
    console.log(
      `  ✓ border-agreement (smoothing ${SMOOTHING}): ${base.shared} border verts match across chunks; an inside edit needs both rebuilt`,
    );
  }
  return fails;
}

async function main(): Promise<void> {
  await initRenderWasm(buildRenderWasm());

  const cases: Case[] = [
    { name: 'g1-greedy', size: new Vector3D(20, 18, 20), cellSize: new Vector3D(1, 0.5, 2), mats: 4, solid: 0.5, smoothing: 0, normalSmoothing: 0, randomWeights: false, seed: 1 },
    { name: 'g2-greedy-1mat', size: new Vector3D(16, 16, 16), cellSize: new Vector3D(1, 1, 1), mats: 1, solid: 0.5, smoothing: 0, normalSmoothing: 0, randomWeights: false, seed: 2 },
    { name: 'g3-greedy-allsolid', size: new Vector3D(18, 18, 18), cellSize: new Vector3D(1, 1, 1), mats: 3, solid: 1.0, smoothing: 0, normalSmoothing: 0, randomWeights: false, seed: 4 },
    { name: 'g4-greedy-allair', size: new Vector3D(18, 18, 18), cellSize: new Vector3D(1, 1, 1), mats: 3, solid: 0.0, smoothing: 0, normalSmoothing: 0, randomWeights: false, seed: 5 },
    { name: 's1-smooth-flat', size: new Vector3D(20, 18, 20), cellSize: new Vector3D(1, 0.5, 2), mats: 3, solid: 0.5, smoothing: 1, normalSmoothing: 0, randomWeights: false, seed: 1 },
    { name: 's2-smooth-fullnorm', size: new Vector3D(20, 18, 20), cellSize: new Vector3D(1, 1, 1), mats: 3, solid: 0.5, smoothing: 2, normalSmoothing: 1, randomWeights: false, seed: 2 },
    { name: 's3-smooth-lerp-randw', size: new Vector3D(24, 24, 8), cellSize: new Vector3D(1, 1, 1), mats: 4, solid: 0.6, smoothing: 4, normalSmoothing: 0.5, randomWeights: true, seed: 3 },
    { name: 's4-smooth-multichunk', size: new Vector3D(34, 10, 10), cellSize: new Vector3D(1, 1, 1), mats: 3, solid: 0.4, smoothing: 5, normalSmoothing: 0, randomWeights: true, seed: 6 },
  ];

  let failed = 0;
  let missing = 0;
  for (const c of cases) {
    const h = caseHash(c);
    const golden = GOLDENS[c.name];
    if (golden === undefined) {
      console.log(`  CAPTURE  '${c.name}': ${h},`);
      missing++;
    } else if (golden !== h) {
      console.error(`  ✗ ${c.name}: golden ${golden} !== ${h}`);
      failed++;
    } else {
      console.log(`  ✓ ${c.name} (${h})`);
    }
  }

  // Determinism: a second pass must produce identical hashes.
  for (const c of cases) {
    if (caseHash(c) !== caseHash(c)) {
      console.error(`  ✗ ${c.name}: non-deterministic output`);
      failed++;
    }
  }

  // Explicit seam-rule + material-override assertions (not golden-hashed).
  failed += seamRuleCheck();

  // Custom-shape rendering: WASM gating (cube suppressed, occlusion preserved),
  // smoothed-pipeline coupling, optional UVs, and per-side coverage.
  failed += shapeGatingCheck();
  failed += customSmoothingCheck();
  failed += customUvCheck();
  failed += customUvSmoothedCheck();
  failed += customUvCullingCheck();
  failed += coverageCheck();
  failed += edgeOccludesCheck();
  failed += cullNeighborsCheck();
  failed += ignoreFogCheck();
  failed += borderAgreementCheck(1);
  failed += borderAgreementCheck(5);

  if (missing > 0) {
    console.log(
      `\n${missing} golden(s) missing — paste the CAPTURE lines into GOLDENS and re-run.`,
    );
    process.exit(1);
  }
  if (failed > 0) {
    console.error(`\nWASM mesh golden: ${failed} FAILED ✗`);
    process.exit(1);
  }
  console.log(`\nWASM mesh golden: ${cases.length} cases PASSED ✓`);
}

main().catch((e) => {
  console.error('\nWASM mesh golden FAILED ✗');
  console.error(e);
  process.exit(1);
});
