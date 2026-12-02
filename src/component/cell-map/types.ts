import { Vector3D } from '../../math';

/**
 * Per-side frame overrides keyed to the three visible faces of a cell.
 * Any omitted side/channel falls back to the Material's base `*Frame`.
 *
 * Albedo, normal, and emission are sampled per-side by cell mode; the material
 * (PBR) channel is deferred until cell shading samples it.
 */
export interface MaterialSideFrames {
  /** Frame index into the albedo TextureMap for this side. */
  albedoFrame?: number;
  /** Frame index into the normal TextureMap for this side. */
  normalFrame?: number;
  /** Frame index into the emission TextureMap for this side. */
  emissionFrame?: number;
  /** Frame index into the material (PBR) TextureMap for this side. */
  materialFrame?: number;
}

/**
 * Material definition: References to 4 TextureMap components
 * Each material bundles albedo, normal, emission, and material (PBR) textures
 */
export interface Material {
  /**
   * TextureMap key for albedo (diffuse color) texture
   * References TextureMap.textureMapKey field
   */
  albedoTextureKey: string;

  /**
   * TextureMap key for normal map texture
   * References TextureMap.textureMapKey field
   */
  normalTextureKey: string;

  /**
   * TextureMap key for emission (emissive) texture
   * References TextureMap.textureMapKey field
   */
  emissionTextureKey: string;

  /**
   * TextureMap key for material (PBR properties) texture
   * References TextureMap.textureMapKey field
   */
  materialTextureKey: string;

  /**
   * Frame index into albedo TextureMap (default 0)
   */
  albedoFrame: number;

  /**
   * Frame index into normal TextureMap (default 0)
   */
  normalFrame: number;

  /**
   * Frame index into emission TextureMap (default 0)
   */
  emissionFrame: number;

  /**
   * Frame index into material TextureMap (default 0)
   */
  materialFrame: number;

  /**
   * Optional per-visible-side frame overrides. The three visible faces are:
   * - `up`        → +Y top face        (triplanar XZ plane)
   * - `southEast` → +X camera-right    (triplanar YZ plane)
   * - `southWest` → +Z camera-left     (triplanar XY plane)
   * When omitted, every side uses the Material's base `*Frame` (unchanged
   * rendering). Per-side frames of a channel are assumed to live in the same
   * atlas page as the base frame.
   */
  sides?: {
    up?: MaterialSideFrames;
    southEast?: MaterialSideFrames;
    southWest?: MaterialSideFrames;
  };

  /**
   * Optional cell-type smoothing weight (0-15, same scale as the cell-map's
   * `smoothingWeights`). When defined, cells of this material use this weight
   * instead of the map/per-cell weight. When undefined, the per-cell/map weight
   * applies. Shared vertices between cells of differing weights take the lowest
   * (hardest) weight, so softer cells snap to harder cells' square corners.
   */
  smoothness?: number;
}

/**
 * Mesh definition: Vertex data for custom cell shapes
 * Index 0 reserved for air (no mesh)
 * Index 1 is the default cube mesh
 */
export interface Mesh {
  /**
   * Vertex positions as flat array: [x,y,z, x,y,z, ...]
   * Unit coordinates (0.5 to -0.5), scaled by cellSize at render time
   */
  vertices: Float32Array;

  /**
   * Texture coordinates as flat array: [u,v, u,v, ...].
   * For custom cell shapes (shapeIndex >= 2): if non-empty with one uv per vertex
   * (length === vertices.length / 3 * 2), the shape is textured by these UVs
   * (mapped into the material's base albedo/normal atlas frame). Empty = the cell
   * falls back to triplanar world-space texturing (the default for cubes).
   */
  uvs: Float32Array;

  /**
   * Triangle indices referencing vertices array
   */
  indices: Uint16Array;

  /**
   * Optional per-face coverage flags for custom shapes. Each defaults to `true`
   * (the face is fully covered, so neighbors cull against it — current behavior).
   * Set a side to `false` when the mesh does not fill that cell face, so the
   * neighboring cell renders its adjacent face into the gap instead of culling.
   */
  faceCover?: {
    posX?: boolean;
    negX?: boolean;
    posY?: boolean;
    negY?: boolean;
    posZ?: boolean;
    negZ?: boolean;
  };
}

/**
 * Unpacked cell data structure
 * Represents all properties of a single cell in the map
 */
export interface CellData {
  /**
   * Index into materials array (0-4095)
   */
  materialIndex: number;

  /**
   * Index into meshes array (0-4095)
   * 0 = air/empty, 1 = default cube
   */
  shapeIndex: number;

  /**
   * Emission intensity multiplier (0-31)
   * Applied to emission texture in shader
   */
  emissionIntensity: number;

  /**
   * Visibility flag for culling optimization
   * false = skip rendering this cell
   */
  visible: boolean;

  /**
   * Cull the faces of neighbouring cells that point at this one, even though
   * this cell is not solid. Default false.
   *
   * Meshing ONLY. A marked cell stays air everywhere else: solidity, line of
   * sight, the fog raycasts and pathing all still pass straight through it.
   *
   * The use is sealing a world boundary. Terrain at the edge of a generated
   * map has genuinely exposed side faces, and those faces render as a
   * cross-section of the strata -- which gives away what is buried in them.
   * Marking the shell of air just outside the map removes those faces.
   *
   * That does NOT by itself hide what is behind them: with no face drawn, the
   * view continues to whatever does emit one. What hides it is fog, and fog
   * only works here because this flag leaves solidity alone -- the rock is
   * still opaque to the raycasts, so everything behind reads as unseen. The
   * two halves are load-bearing together; neither is sufficient.
   *
   * Sharp tool: set mid-map it will happily remove faces and leave a hole.
   */
  cullsNeighborFaces?: boolean;

  /**
   * Draw this cell live regardless of fog-of-war. Default false.
   *
   * RENDERING ONLY, and only this cell's own faces. It is not an observation:
   * the cell is not marked explored, nothing around it is revealed, sprites
   * standing in it are unaffected, and solidity, line of sight and pathing
   * read it exactly as before. Clearing the flag returns the cell to ordinary
   * fog.
   *
   * A write that sets the flag, or that overwrites a flagged cell, is always
   * presented immediately -- fog's deferred presentation never holds it back.
   * So a preview stamped into unseen terrain appears at once and disappears at
   * once when erased.
   */
  ignoreFog?: boolean;
}

/**
 * Helper function to create a default CellData
 */
export function createDefaultCellData(): CellData {
  return {
    materialIndex: 0,
    shapeIndex: 1, // Default to cube
    emissionIntensity: 0,
    visible: true,
    cullsNeighborFaces: false,
    ignoreFog: false,
  };
}

/** Bit 31 of the packed word: `CellData.ignoreFog`. */
export const CELL_IGNORE_FOG_BIT = 0x80000000;

/** Whether a packed cell word carries `ignoreFog`, without unpacking it. */
export function packedCellIgnoresFog(packed: number): boolean {
  return packed >>> 31 === 1;
}

/**
 * Packs CellData into a single 32-bit integer
 * Bit layout:
 * [material(12) | shape(12) | emission(5) | visible(1) | cullsNeighborFaces(1) | ignoreFog(1)]
 *
 * The word is FULL: there is no reserved bit left.
 *
 * This is the single boundary between CellData and the packed word the WASM
 * store holds, so anything added here rides the store, cold storage, window
 * shifts and saves without further work.
 *
 * Always returned UNSIGNED (`>>> 0`). Bit 31 makes the bitwise result a
 * negative int32, which would not compare equal to the same word read back
 * from a Uint32Array or from `cellStoreGet`.
 */
export function packCell(data: CellData): number {
  return (
    ((data.materialIndex & 0xfff) |
      ((data.shapeIndex & 0xfff) << 12) |
      ((data.emissionIntensity & 0x1f) << 24) |
      ((data.visible ? 1 : 0) << 29) |
      ((data.cullsNeighborFaces ? 1 : 0) << 30) |
      ((data.ignoreFog ? 1 : 0) << 31)) >>>
    0
  );
}

/**
 * Unpacks a 32-bit integer into CellData
 */
export function unpackCell(packed: number): CellData {
  return {
    materialIndex: packed & 0xfff,
    shapeIndex: (packed >> 12) & 0xfff,
    emissionIntensity: (packed >> 24) & 0x1f,
    visible: ((packed >> 29) & 0x1) === 1,
    cullsNeighborFaces: ((packed >> 30) & 0x1) === 1,
    ignoreFog: packed >>> 31 === 1,
  };
}

// ============================================================
// Chunk types for batched rendering
// ============================================================

/**
 * Default chunk size in cells per axis, used when a cell-map doesn't specify
 * its own `chunkSize`. Sized to roughly match a "full zoomed-out" camera view
 * (X/Z wide, Y shallow) rather than a cube. Runtime-configurable per cell-map
 * (see `CellMapOptions.chunkSize`) — this is only the fallback.
 */
export const DEFAULT_CHUNK_SIZE = new Vector3D(32, 32, 20);

/**
 * A draw range within a chunk's index buffer for a specific material.
 * All faces in this range share the same material/texture.
 */
export interface DrawRange {
  /** Index into the cell map's materials array */
  materialIndex: number;
  /** True when this range samples by mesh UV instead of triplanar. */
  useMeshUV: boolean;
  /** Byte offset into the chunk's index buffer (in index count, not bytes) */
  indexOffset: number;
  /** Number of indices to draw */
  indexCount: number;
}

/**
 * A single dirty cell in `emissionColorMap`, tagged with the
 * `emissionColorVersion` that produced it. Stored in window-LOCAL
 * coordinates -- valid only as long as no window shift has happened since it
 * was logged (a shift bumps `emissionColorFullVersion` past every pre-shift
 * entry, which is what makes stale local coords safe to ignore rather than
 * something that has to be actively invalidated). Mirrors `AtlasDirtyRegion`
 * (atlas-manager/types.ts), one cell instead of one rect.
 */
export interface CellEmissionColorDirtyRegion {
  version: number;
  x: number;
  y: number;
  z: number;
}

/**
 * A single dirty cell in `regionIndexMap` (per-cell region index for post-effect
 * recolouring), tagged with the `regionIndexVersion` that produced it.
 *
 * Structurally identical to `CellEmissionColorDirtyRegion` and kept separate on
 * purpose: one log per channel is the house style here, and the two are versioned
 * independently. Coordinates are SLOTS (toroidally addressed), not window-local —
 * see `setRegionIndex` in methods.ts.
 */
export interface CellRegionIndexDirtyRegion {
  version: number;
  x: number;
  y: number;
  z: number;
}

/**
 * A single dirty chunk in `exploredMap` (cell-level fog-of-war "has any
 * vision source ever come within range of this cell" state), tagged with the
 * `exploredVersion` that produced it.
 *
 * The DATA is per cell; this log is per chunk because a single vision sweep
 * dirties on the order of a thousand cells at once -- see
 * `cmExploredDirtyRegions`. Each entry names a chunk whose cell subvolume is
 * re-uploaded whole.
 *
 * Stored in SLOT-space chunk coordinates (the toroidal slot of any cell in the
 * chunk, floor-divided by `chunkSize`), because the buffer the uploader reads
 * and the texel it writes are both toroidally addressed -- same convention as
 * `CellEmissionColorDirtyRegion`. Window dimensions are always a whole number
 * of chunks, so a chunk's cells stay contiguous and chunk-aligned under the
 * wrap and never straddle the seam.
 */
export interface ChunkExploredDirtyRegion {
  version: number;
  x: number;
  y: number;
  z: number;
}

/**
 * Built mesh data for a single chunk, ready for GPU upload.
 * Contains all visible faces after hidden face culling and greedy meshing.
 */
export interface ChunkMesh {
  /** Chunk grid position (in chunk coordinates, not cell coordinates) */
  cx: number;
  cy: number;
  cz: number;

  /** Whether this chunk needs its mesh rebuilt */
  dirty: boolean;
  /** Whether this chunk's mesh has changed since its last GPU buffer upload */
  gpuDirty: boolean;
  /**
   * Whether this chunk sat at the resident window's own edge (any axis) the
   * last time its mesh was built -- meaning some of its faces may have been
   * culled by `EDGE_OCCLUDES` against an unknown (not-yet-loaded) neighbor,
   * rather than real data. A chunk restored from the mesh cache with this set
   * needs a remesh before being trusted, since it may now have a real
   * neighbor on that side. See `reassembleChunks` in `data.ts` and
   * `rebuildDirtyChunks` in `mesh-builder.ts` (which sets this after every
   * mesh build).
   */
  meshedAtEdge: boolean;

  /** Interleaved vertex data: pos3+normal3+origPos3+emission1+trueFaceDir3 (stride 13), or +uv2 (stride 15) */
  vertices: Float32Array | null;
  /** Floats per vertex in `vertices`: 13, or 15 when UV custom shapes are present */
  stride: number;
  /** Index data */
  indices: Uint32Array | null;
  /** Material-grouped draw ranges within the index buffer */
  drawRanges: DrawRange[];

  /** Total visible face count (for stats) */
  faceCount: number;

  /** GPU buffer references (null until uploaded) */
  glVertexBuffer: WebGLBuffer | null;
  glIndexBuffer: WebGLBuffer | null;
}

// ============================================================
// Surface / collision query result types (see cell-map/raycast.ts)
// ============================================================

/** A ray hit against the cell-map's actual (smoothed/custom) mesh surface. */
export interface RaycastHit {
  /** World-space intersection point. */
  point: Vector3D;
  /** Unit surface normal, oriented to oppose the ray direction. */
  normal: Vector3D;
  /** Integer cell coordinate of the solid cell owning the hit surface. */
  cell: Vector3D;
  /** World-space distance from the ray origin to `point`. */
  distance: number;
}

/** A vertical surface sample: the topmost mesh point at a world (x,z). */
export interface SurfaceHit {
  /** World-space surface point. */
  point: Vector3D;
  /** Unit surface normal (points generally upward). */
  normal: Vector3D;
}

/** Options for cell-map ray/surface queries. */
export interface RaycastOptions {
  /** Max world distance to travel before giving up (default: full map extent). */
  maxDistance?: number;
  /**
   * When true, barycentric-interpolate the per-vertex normals for a smooth normal
   * (slope-aligned orientation). Default false = flat geometric triangle normal.
   */
  smoothNormal?: boolean;
}
