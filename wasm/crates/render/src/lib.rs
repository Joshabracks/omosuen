//! Omosuen render-domain WASM compute.
//!
//! Hand-rolled `extern "C"` ABI — no wasm-bindgen. JS drives the boundary
//! through pointers into this module's linear memory. Buffers are persistent and
//! grow-only, so steady-state calls allocate nothing on the JS heap.
//!
//! The cell data is held canonically here as an RLE-compressed store (CellStore),
//! mutated via store_get/store_set and bulk-loaded via store_load. Visibility and
//! meshing read the store's internally-expanded buffer — so the decompression
//! that used to happen in JS (Array3Dc.expand()) now happens in linear memory and
//! is cached until the store changes.
//!
//! Cell packing (mirrors `src/component/cell-map/types.ts`):
//!   bits  0..12  materialIndex
//!   bits 12..24  shapeIndex
//!   bits 24..29  emissionIntensity
//!   bit  29      visible
//!   bit  30      cullsNeighborFaces
//!   bit  31      ignoreFog

use std::collections::BTreeMap;

/// Chunk size in cells, per axis. Runtime-configurable (not a compile-time
/// constant) so a game can tune it without rebuilding this crate — see
/// `mesh_set_chunk_size`. Not safe to change once chunks have been built from
/// the current store; JS is responsible for only calling the setter once,
/// during store setup, before any `mesh_build_chunk*` call.
static mut CHUNK_SIZE: [usize; 3] = [16, 16, 16];
/// Whether a face-culling neighbor lookup that falls *entirely outside the
/// resident store* (not "generated but air" -- genuinely unloaded) should be
/// treated as occluding (1, cull the face) or empty (0, render it -- the
/// default, matching this crate's original behavior). Off by default so a
/// caller that never calls `mesh_set_edge_occludes` -- e.g. a complete,
/// bounded, never-shifting store, or this crate's own test suite -- sees the
/// true edge of its data rendered exactly as before. `CellWindow`-backed
/// callers (a shiftable window into effectively unbounded procedural terrain)
/// turn this on: for them, "outside the resident window" means "not loaded
/// yet," not "nothing there," so exposing it as an interior cross-section is
/// wrong -- see `mesh-builder.ts`.
static mut EDGE_OCCLUDES: u32 = 0;
const FLUSH_THRESHOLD: f64 = 0.05;

#[inline]
fn unpack_visible_solid(packed: u32) -> bool {
    let shape = (packed >> 12) & 0xfff;
    let visible = (packed >> 29) & 0x1;
    visible == 1 && shape != 0
}

/// Whether this cell culls its neighbours' faces even though it is not solid
/// (bit 30, `CellData.cullsNeighborFaces`).
///
/// Deliberately separate from `unpack_visible_solid`: a marked cell stays AIR
/// everywhere else -- `solid_byte` is unchanged, so line of sight, the fog
/// raycasts and pathing all still see through it. Only face culling treats it
/// as occluding.
///
/// That separation is what makes it usable at a world boundary. Culling the
/// boundary face does not hide what is behind it -- there is simply nothing
/// drawn there, and the ray continues to whatever does emit a face. What hides
/// it is fog, and fog only works because the rock is still opaque to the
/// raycasts. Make this feed solidity and both halves break at once.
#[inline]
fn unpack_cull_neighbors(packed: u32) -> bool {
    (packed >> 30) & 0x1 == 1
}

#[inline]
fn unpack_material(packed: u32) -> i32 {
    (packed & 0xfff) as i32
}

#[inline]
fn unpack_shape(packed: u32) -> u32 {
    (packed >> 12) & 0xfff
}

#[inline]
fn unpack_emission_intensity(packed: u32) -> u32 {
    (packed >> 24) & 0x1f
}

/// Per-cell emission as a normalized 0..1 glow factor (5-bit intensity / 31).
#[inline]
fn unpack_emission(packed: u32) -> f32 {
    (unpack_emission_intensity(packed) as f32) / 31.0
}

/// Whether this cell draws regardless of fog-of-war (bit 31,
/// `CellData.ignoreFog`). Rendering only: `solid_byte` and face culling never
/// read it.
#[inline]
fn unpack_ignore_fog(packed: u32) -> bool {
    (packed >> 31) & 0x1 == 1
}

/// Added to a vertex's emission float to carry `ignoreFog` to the shader.
/// Emission proper is 0..1, so anything at or above 1.5 is a flagged cell and
/// unified.vert subtracts this back off. Riding the existing float keeps the
/// vertex stride (and every unflagged mesh, byte for byte) unchanged.
const IGNORE_FOG_EMISSION_OFFSET: f32 = 2.0;

/// The emission float as it is WRITTEN to a vertex: the 0..1 glow factor, plus
/// `IGNORE_FOG_EMISSION_OFFSET` when the cell ignores fog.
#[inline]
fn unpack_vertex_emission(packed: u32) -> f32 {
    let e = unpack_emission(packed);
    if unpack_ignore_fog(packed) {
        e + IGNORE_FOG_EMISSION_OFFSET
    } else {
        e
    }
}

/// Whether the cell `packed` fully covers its face `face_i` (a FACE_DIRS index).
/// Cubes cover all faces; air covers none; custom shapes use their cover mask.
#[inline]
fn cell_covers(packed: u32, face_i: usize, custom_shapes: &[CustomShape]) -> bool {
    match unpack_shape(packed) {
        0 => false,
        1 => true,
        s => custom_shapes
            .get(s as usize)
            .map(|cs| (cs.cover_mask >> face_i) & 1 == 1)
            .unwrap_or(true),
    }
}

/// Whether `packed` occludes a neighbor across the shared face: it must be solid
/// AND cover its own `face_i` (the face pointing back at the neighbor). Used so a
/// custom cell that does not cover a side lets the neighbor render its face there.
#[inline]
fn neighbor_blocks(packed: u32, face_i: usize, custom_shapes: &[CustomShape]) -> bool {
    // Unconditional, not per-face: a cull-neighbours cell occludes on all six
    // sides. Every culling site in this crate funnels through here, so the four
    // of them (greedy, custom-shape triangles, and both non-greedy cube paths)
    // inherit it rather than each growing its own copy.
    unpack_cull_neighbors(packed)
        || (unpack_visible_solid(packed) && cell_covers(packed, face_i, custom_shapes))
}

/// If all three local corners (range -0.5..0.5) lie on one ±0.5 cell-face plane,
/// return that face's FACE_DIRS index; else None (a slanted/interior triangle, which
/// is never culled). Lets a custom cube's per-face triangles be culled against solid
/// neighbors exactly like the default cube's faces.
#[inline]
fn tri_cell_face(a: &[f32], b: &[f32], c: &[f32]) -> Option<usize> {
    const E: f32 = 1e-4;
    // (axis, plane value, FACE_DIRS index) — FACE_DIRS order is [+Z,-Z,+Y,-Y,+X,-X].
    const PLANES: [(usize, f32, usize); 6] = [
        (2, 0.5, 0),
        (2, -0.5, 1),
        (1, 0.5, 2),
        (1, -0.5, 3),
        (0, 0.5, 4),
        (0, -0.5, 5),
    ];
    for (ax, val, face) in PLANES {
        if (a[ax] - val).abs() < E && (b[ax] - val).abs() < E && (c[ax] - val).abs() < E {
            return Some(face);
        }
    }
    None
}

// ── Canonical RLE cell store ───────────────────────────────────────────────
//
// Single store (module-level), matching the engine's single-cell-map storage
// model (cell-map uses module-level singletons too). RLE pairs (values/counts) +
// cumulative counts for O(log n) get; a lazy dirty map for set, flushed to RLE at
// FLUSH_THRESHOLD; an internally-cached expanded buffer for the read-heavy
// visibility/meshing passes.

struct CellStore {
    dims: [usize; 3],
    total: usize,
    values: Vec<u32>,
    counts: Vec<u32>,
    cumulative: Vec<u32>,
    dirty: BTreeMap<usize, u32>,
    expanded: Vec<u32>,
    expanded_valid: bool,
    /// Cached 0/255-per-cell solidity map (see `solidity_run`). Lives on the
    /// store rather than in a separate static so it shares `expanded`'s
    /// invalidation points exactly -- both are per-cell derived views of the
    /// same data, so anything that invalidates one invalidates the other.
    solidity: Vec<u8>,
    solidity_valid: bool,
    /// Whether `values`/`counts`/`cumulative` currently describe the store's
    /// contents.
    ///
    /// The RLE is no longer rebuilt on every bulk load: `store_load` is handed
    /// an already-expanded buffer, and reads are served from `expanded`, so
    /// compressing on the spot walked every cell to build runs nobody was going
    /// to look at. It is now produced on demand by `ensure_rle`.
    ///
    /// INVARIANT: `expanded_valid || rle_valid` is always true. One of the two
    /// must be able to answer a read. Every site that clears one is responsible
    /// for establishing the other first.
    rle_valid: bool,
    /// Per-axis wrap offset for toroidal (clipmap) window addressing:
    /// `((originCells % dims) + dims) % dims`, supplied by JS.
    ///
    /// The window is a ring buffer per axis, so a cell's slot depends only on
    /// its world position, never on where the window currently sits. Shifting
    /// the window then rewrites only the newly-exposed slab instead of
    /// re-addressing every resident cell.
    ///
    /// All zeros means "no wrapping", in which case every index below is
    /// identical to the plain window-local one.
    wrap: [usize; 3],
    /// Monotonic counter bumped on every change to cell CONTENTS -- single-cell
    /// writes (`set`) and bulk loads (`store_load`). Deliberately NOT bumped by
    /// `flush`/`compress_from`, which re-encode the same contents into different
    /// RLE runs; a consumer keyed on this must not be forced to re-read for a
    /// pure encoding change. Lets JS skip re-uploading the whole-window solidity
    /// texture on frames where terrain didn't change, which is nearly all of
    /// them (see `uploadVisibilityTexture` in render-cell-maps.ts).
    generation: u32,
    /// Fog-of-war deferred presentation: slot index -> the packed cell the
    /// player LAST SAW there, for cells edited while unobserved.
    ///
    /// The store itself stays authoritative -- `get`/`solidity`/line-of-sight
    /// and everything gameplay reads see current truth. This map is consulted
    /// by the MESHER only, so the geometry that reaches the GPU still shows
    /// the remembered terrain until the cell is observed again and JS clears
    /// the entry (see `mesh_apply_remembered` and `store_remember_set`).
    ///
    /// Keyed by SLOT index (post-toroidal-wrap), the same space the mesher
    /// reads `expanded` in, so no translation is needed at build time.
    /// Sparse: only cells that actually diverged.
    remembered: BTreeMap<usize, u32>,
}

impl CellStore {
    const fn new() -> Self {
        CellStore {
            dims: [0, 0, 0],
            total: 0,
            values: Vec::new(),
            counts: Vec::new(),
            cumulative: Vec::new(),
            dirty: BTreeMap::new(),
            expanded: Vec::new(),
            expanded_valid: false,
            solidity: Vec::new(),
            solidity_valid: false,
            // An empty store has an empty (and therefore trivially accurate)
            // RLE, which satisfies the invariant before anything is loaded.
            rle_valid: true,
            wrap: [0, 0, 0],
            generation: 0,
            remembered: BTreeMap::new(),
        }
    }

    fn rebuild_cumulative(&mut self) {
        self.cumulative.clear();
        self.cumulative.push(0);
        let mut acc: u32 = 0;
        for &c in &self.counts {
            acc += c;
            self.cumulative.push(acc);
        }
    }

    /// RLE-compresses a flat packed array into the store and clears dirty state.
    fn compress_from(&mut self, flat: &[u32]) {
        self.values.clear();
        self.counts.clear();
        if !flat.is_empty() {
            let mut current = flat[0];
            let mut count: u32 = 1;
            for i in 1..flat.len() {
                if flat[i] != current {
                    self.values.push(current);
                    self.counts.push(count);
                    count = 1;
                    current = flat[i];
                } else {
                    count += 1;
                }
            }
            self.values.push(current);
            self.counts.push(count);
        }
        self.rebuild_cumulative();
        self.dirty.clear();
        self.expanded_valid = false;
        self.solidity_valid = false;
        self.rle_valid = true;
    }

    /// Rebuilds the RLE from `expanded` if it has gone stale, preserving the
    /// other derived views' validity across `compress_from`'s blanket
    /// invalidation (same trick `flush` uses).
    ///
    /// Clearing `dirty` is correct here for the same reason it is in `flush`:
    /// `expanded` already has every dirty write applied (`ensure_expanded`
    /// folds them in, and `set` patches it directly), so the freshly built runs
    /// encode them too.
    fn ensure_rle(&mut self) {
        if self.rle_valid {
            return;
        }
        self.ensure_expanded();
        let expanded_was_valid = self.expanded_valid;
        let solidity_was_valid = self.solidity_valid;
        let flat = core::mem::take(&mut self.expanded);
        self.compress_from(&flat);
        self.expanded = flat;
        self.expanded_valid = expanded_was_valid;
        self.solidity_valid = solidity_was_valid;
    }

    /// Raw window-local linear index. Used for RANGE CHECKING and as the key
    /// for out-of-range `dirty` entries -- deliberately NOT wrapped, so an
    /// out-of-range coordinate still produces an index past `total` that `set`
    /// can detect. Not a buffer offset; see `slot_index`.
    fn coord_index(&self, x: usize, y: usize, z: usize) -> usize {
        z * self.dims[1] * self.dims[0] + y * self.dims[0] + x
    }

    /// Buffer offset for a window-local coordinate, wrapped per axis (see
    /// `wrap`). This is the only place cell addressing wraps; callers must have
    /// established that the coordinate is in range first, since wrapping an
    /// out-of-range coordinate would silently alias a valid cell.
    fn slot_index(&self, x: usize, y: usize, z: usize) -> usize {
        slot_index_of(x, y, z, self.dims, self.wrap)
    }

    fn get_index(&self, idx: usize) -> u32 {
        // `expanded` is checked FIRST, before `dirty`, because it is
        // authoritative whenever valid: `set` patches it on every in-range
        // write, so it already contains everything `dirty` holds. Checking it
        // first also skips a BTreeMap probe on the hot read path.
        //
        // This ordering is what lets `store_write_box` clear `dirty` outright
        // rather than removing the overwritten slots one by one -- see there.
        if self.expanded_valid {
            if idx < self.expanded.len() {
                return self.expanded[idx];
            }
            // Out of range: only `dirty` can hold such an entry, and an
            // out-of-range write invalidates `expanded`, so reaching here means
            // there is nothing to find. 0 matches what the search below returns
            // when no run covers the index.
            return self.dirty.get(&idx).copied().unwrap_or(0);
        }
        if let Some(&v) = self.dirty.get(&idx) {
            return v;
        }
        // Only reachable when `expanded` has been dropped, which the invariant
        // guarantees leaves a valid RLE behind.
        let target = idx as u32;
        let mut left: i64 = 0;
        let mut right: i64 = self.values.len() as i64 - 1;
        while left <= right {
            let mid = ((left + right) / 2) as usize;
            let start = self.cumulative[mid];
            let end = self.cumulative[mid + 1];
            if target >= start && target < end {
                return self.values[mid];
            } else if target < start {
                right = mid as i64 - 1;
            } else {
                left = mid as i64 + 1;
            }
        }
        0
    }

    fn set(&mut self, idx: usize, packed: u32) {
        self.generation = self.generation.wrapping_add(1);
        // `expanded` and `solidity` are per-cell derived views, so a single-cell
        // write can be applied to them directly. Dropping them instead would
        // make one edited cell cost a full mapX*mapY*mapZ rebuild on the next
        // read -- 7M cells for a typical windowed map.
        if idx < self.total {
            self.dirty.insert(idx, packed);
            if self.expanded_valid {
                self.expanded[idx] = packed;
            }
            if self.solidity_valid {
                self.solidity[idx] = solid_byte(packed);
            }
        } else {
            // Out-of-range index: can't patch the derived views, so drop them.
            // The RLE has to be rebuilt FIRST -- since `store_load` now leaves
            // it stale, dropping `expanded` without it would leave no valid
            // source for any later read, breaking the invariant. `ensure_rle`
            // clears `dirty`, so the write is recorded after it rather than
            // before, keeping the pre-existing behaviour that an out-of-range
            // write still lands in `dirty`.
            self.ensure_rle();
            self.expanded_valid = false;
            self.solidity_valid = false;
            self.dirty.insert(idx, packed);
        }
        if self.total > 0
            && (self.dirty.len() as f64) / (self.total as f64) >= FLUSH_THRESHOLD
        {
            self.flush();
        }
    }

    fn flush(&mut self) {
        if self.dirty.is_empty() {
            return;
        }
        self.ensure_expanded();
        // Recompress from the (valid) expanded buffer. Recompression changes
        // only the RLE encoding, never the cell contents, so `solidity` stays
        // current across it -- carry the flag over compress_from's blanket
        // invalidation rather than paying a needless full rebuild.
        let solidity_was_valid = self.solidity_valid;
        let flat = core::mem::take(&mut self.expanded);
        self.compress_from(&flat);
        self.expanded = flat;
        self.expanded_valid = true;
        self.solidity_valid = solidity_was_valid;
    }

    fn ensure_expanded(&mut self) {
        if self.expanded_valid {
            return;
        }
        // The RLE is the only other source, so the invariant must hold here.
        debug_assert!(
            self.rle_valid,
            "ensure_expanded with neither expanded nor RLE valid",
        );
        self.expanded.clear();
        self.expanded.resize(self.total, 0);
        let mut idx = 0usize;
        for p in 0..self.values.len() {
            let v = self.values[p];
            let c = self.counts[p];
            for _ in 0..c {
                self.expanded[idx] = v;
                idx += 1;
            }
        }
        for (&i, &val) in &self.dirty {
            // `set` deliberately keeps out-of-range writes in `dirty` so
            // `get_index` can still return them, but they have no slot in the
            // expanded buffer -- indexing blindly here panics (an `unreachable`
            // trap in wasm, surfacing as an opaque RuntimeError at whatever
            // JS call happened to trigger the rebuild).
            if i < self.expanded.len() {
                self.expanded[i] = val;
            }
        }
        self.expanded_valid = true;
    }

    /// Ensures the cached solidity map is current. Cheap (a flag read) on any
    /// call where no cell has changed since the last one -- which is the common
    /// case, since the map is read at least once per frame by the render pass
    /// and again by fog-of-war, but written only when terrain actually changes.
    fn ensure_solidity(&mut self) {
        if self.solidity_valid {
            return;
        }
        self.ensure_expanded();
        if self.solidity.len() < self.total {
            self.solidity.resize(self.total, 0);
        }
        for i in 0..self.total {
            self.solidity[i] = solid_byte(self.expanded[i]);
        }
        self.solidity_valid = true;
    }
}

/// Wrapped buffer offset for a window-local cell coordinate — the one place
/// toroidal addressing is applied. Free function rather than a `CellStore`
/// method because the mesher works from borrowed slices rather than `&self`.
///
/// The caller is responsible for bounds-checking `x/y/z` against `dims` FIRST.
/// Bounds checks must stay in window-local space: a coordinate at `dims[0]` is
/// genuinely outside the resident window (`EDGE_OCCLUDES` territory), and
/// wrapping it here would make the window's opposite edge masquerade as an
/// adjacent neighbour.
#[inline]
fn slot_index_of(
    x: usize,
    y: usize,
    z: usize,
    dims: [usize; 3],
    wrap: [usize; 3],
) -> usize {
    let sx = (x + wrap[0]) % dims[0];
    let sy = (y + wrap[1]) % dims[1];
    let sz = (z + wrap[2]) % dims[2];
    sz * dims[1] * dims[0] + sy * dims[0] + sx
}

/// The solidity byte of a cell: 0 for air, 255 for a cell that fills its
/// whole cube, and 1..=254 for a custom shape that fills only part of it --
/// the id of its occupancy mask (`mesh_custom_commit`'s `occupancy`, assigned
/// by JS, which also owns the table the ids index).
///
/// Every consumer that asks "is this cell solid" (line of sight, fog, AO,
/// pathing mirrors) tests for NON-ZERO, never for 255, so a partial cell is
/// as solid as a cube to all of them. Only the cast
/// shadow ray reads the id, to test the shape's real extent instead of its
/// cube. A shape that is not registered yet reads as a full cube; registering
/// it drops the cached map (see `invalidate_solidity`).
#[inline]
fn solid_byte(packed: u32) -> u8 {
    if !unpack_visible_solid(packed) {
        return 0;
    }
    let shape = unpack_shape(packed) as usize;
    if shape < 2 {
        return 255;
    }
    let shapes = unsafe { &*core::ptr::addr_of!(CUSTOM_SHAPES) };
    match shapes.get(shape) {
        Some(cs) => cs.occupancy,
        _ => 255,
    }
}

/// Drops the cached solidity map and bumps the store generation, so the next
/// read rebuilds it and JS re-uploads it. For a change to what `solid_byte`
/// returns for cells that did not themselves change: a custom shape being
/// registered, re-registered or cleared.
fn invalidate_solidity() {
    unsafe {
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        store.solidity_valid = false;
        store.generation = store.generation.wrapping_add(1);
    }
}

static mut STORE: CellStore = CellStore::new();
static mut STORE_INPUT: Vec<u32> = Vec::new();
/// Scratch for `store_dump_unwrapped`. Separate from `STORE_INPUT` so a dump
/// can never clobber a bulk load's staging buffer.
static mut STORE_UNWRAP: Vec<u32> = Vec::new();
static mut CELL_SIZE: [f64; 3] = [0.0, 0.0, 0.0];

/// Reserves the bulk-load input buffer (`count` u32s) and returns its pointer.
/// JS writes the flat packed map here, then calls `store_load`.
#[no_mangle]
pub extern "C" fn store_reserve(count: usize) -> *mut u32 {
    unsafe {
        let m = &mut *core::ptr::addr_of_mut!(STORE_INPUT);
        if m.len() < count {
            m.resize(count, 0);
        }
        m.as_mut_ptr()
    }
}

/// Bulk-loads the store from the input buffer (RLE-compresses it) and sets dims.
#[no_mangle]
pub extern "C" fn store_load(mx: usize, my: usize, mz: usize) {
    unsafe {
        let total = mx * my * mz;
        let input = &*core::ptr::addr_of!(STORE_INPUT);
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        store.dims = [mx, my, mz];
        store.total = total;
        // `input` already IS the expanded form, so seed the cache from it and
        // DEFER the RLE. Compressing here walked every cell building runs that
        // reads never consult -- `get_index` answers from `expanded`, and the
        // only consumer of the compact form is `ensure_rle`'s rare fallback. On
        // a window-shift commit this was a whole-window pass on the frame least
        // able to afford one.
        //
        // The stale runs are dropped rather than left lying around: nothing may
        // read them while `rle_valid` is false, and freeing them keeps the
        // store from holding both representations at full size.
        store.expanded.clear();
        store.expanded.extend_from_slice(&input[..total]);
        store.expanded_valid = true;
        store.values.clear();
        store.counts.clear();
        store.cumulative.clear();
        store.rle_valid = false;
        // Everything compress_from used to reset on our behalf. `dirty` in
        // particular MUST be cleared -- entries from the previous contents
        // would otherwise shadow the newly loaded cells in `get_index`.
        store.dirty.clear();
        // Lazy, as before: a frame that never asks for solidity shouldn't pay.
        store.solidity_valid = false;
        // A bulk load supplies plain window-local order, so any previous
        // toroidal offset no longer describes this buffer.
        store.wrap = [0, 0, 0];
        // Same reasoning for the deferred-presentation overlay: its keys are
        // slot indices into the buffer that just got replaced wholesale, so
        // they no longer name the cells they were recorded for. Keeping them
        // would paint remembered terrain onto unrelated cells.
        store.remembered.clear();
        store.generation = store.generation.wrapping_add(1);
    }
}

#[no_mangle]
pub extern "C" fn store_get(x: usize, y: usize, z: usize) -> u32 {
    unsafe {
        let store = &*core::ptr::addr_of!(STORE);
        // Range-check in window-local space, then address the buffer through
        // the wrapped slot. An out-of-range coordinate keeps its raw index so
        // any `dirty` entry recorded for it is still found.
        if x < store.dims[0] && y < store.dims[1] && z < store.dims[2] {
            store.get_index(store.slot_index(x, y, z))
        } else {
            store.get_index(store.coord_index(x, y, z))
        }
    }
}

#[no_mangle]
pub extern "C" fn store_set(x: usize, y: usize, z: usize, packed: u32) {
    unsafe {
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        // See `store_get`: in-range writes address the wrapped slot; an
        // out-of-range one keeps its raw index so `set` still recognises it as
        // out of range and takes the derived-view invalidation path.
        let idx = if x < store.dims[0] && y < store.dims[1] && z < store.dims[2] {
            store.slot_index(x, y, z)
        } else {
            store.coord_index(x, y, z)
        };
        store.set(idx, packed);
    }
}

#[no_mangle]
pub extern "C" fn store_flush() {
    unsafe {
        (*core::ptr::addr_of_mut!(STORE)).flush();
    }
}

/// Ensures the expanded buffer is current and returns its pointer (flat packed
/// cells). Used by the serializer (dump) and is also what the read passes use.
#[no_mangle]
pub extern "C" fn store_expanded_ptr() -> *const u32 {
    unsafe {
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        store.ensure_expanded();
        store.expanded.as_ptr()
    }
}

#[no_mangle]
pub extern "C" fn store_expanded_len() -> usize {
    unsafe { (*core::ptr::addr_of!(STORE)).total }
}

/// Writes a box of window-local cells from `STORE_INPUT` into their wrapped
/// slots, updating solidity for exactly those cells.
///
/// This is the toroidal replacement for `store_load` on a window SHIFT. Under
/// toroidal addressing a shift leaves every retained cell already sitting in
/// the slot its world position implies, so only the newly-exposed slab needs
/// writing -- turning an O(window) rebuild into O(slab).
///
/// Input is `dx*dy*dz` cells in x-fastest / z-slowest order, matching the
/// order JS packs chunks in elsewhere. `x0/y0/z0` are WINDOW-LOCAL and the box
/// must lie inside the window; wrapping is applied per axis when addressing the
/// destination, so a row can straddle the X seam and is written as two runs.
#[no_mangle]
pub extern "C" fn store_write_box(
    x0: usize,
    y0: usize,
    z0: usize,
    dx: usize,
    dy: usize,
    dz: usize,
) {
    unsafe {
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        if dx == 0 || dy == 0 || dz == 0 {
            return;
        }
        let dims = store.dims;
        if x0 + dx > dims[0] || y0 + dy > dims[1] || z0 + dz > dims[2] {
            return; // caller error; writing would alias unrelated cells
        }

        // `expanded` must be the source of truth before we write into it.
        store.ensure_expanded();
        // Safe to drop wholesale rather than removing just the overwritten
        // slots: `set` mirrors every in-range write into `expanded`, so with
        // `expanded` valid there is nothing in `dirty` that isn't already
        // there. Keeping stale entries WOULD be a bug -- a pending write is
        // keyed by slot, and a slot this box overwrites now holds a different
        // world cell entirely.
        store.dirty.clear();

        let track_solidity = store.solidity_valid;
        if track_solidity && store.solidity.len() < store.total {
            store.solidity.resize(store.total, 0);
        }

        let input = &*core::ptr::addr_of!(STORE_INPUT);
        let wrap = store.wrap;
        let row_span = dims[0];
        let mut src = 0usize;
        for z in z0..z0 + dz {
            let sz = (z + wrap[2]) % dims[2];
            for y in y0..y0 + dy {
                let sy = (y + wrap[1]) % dims[1];
                let row_base = sz * dims[1] * row_span + sy * row_span;
                let sx0 = (x0 + wrap[0]) % row_span;
                // A destination row wraps at most once, so at most two runs.
                let head = (row_span - sx0).min(dx);
                for i in 0..head {
                    let v = input[src + i];
                    store.expanded[row_base + sx0 + i] = v;
                    if track_solidity {
                        store.solidity[row_base + sx0 + i] = solid_byte(v);
                    }
                }
                for i in head..dx {
                    let v = input[src + i];
                    store.expanded[row_base + (i - head)] = v;
                    if track_solidity {
                        store.solidity[row_base + (i - head)] = solid_byte(v);
                    }
                }
                src += dx;
            }
        }

        // Contents changed, so the compact form no longer describes them. The
        // expanded cache stays valid -- we just wrote it -- which preserves the
        // `expanded_valid || rle_valid` invariant.
        store.rle_valid = false;
        store.generation = store.generation.wrapping_add(1);
    }
}

/// Fills `STORE_UNWRAP` with the store's cells in plain window-local raster
/// order and returns a pointer to it. Length is `store_expanded_len()`.
///
/// Toroidal storage is an internal representation; every external consumer
/// (`packedData`, serialization) expects window-local order. Doing the unwrap
/// here keeps wrapped indices from leaking into save files and debug output,
/// and costs a whole-window pass only on paths that are already rare.
#[no_mangle]
pub extern "C" fn store_dump_unwrapped() -> *const u32 {
    unsafe {
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        store.ensure_expanded();
        let dims = store.dims;
        let wrap = store.wrap;
        let total = store.total;
        let out = &mut *core::ptr::addr_of_mut!(STORE_UNWRAP);
        if out.len() < total {
            out.resize(total, 0);
        }
        let row_span = dims[0];
        for z in 0..dims[2] {
            let sz = (z + wrap[2]) % dims[2];
            for y in 0..dims[1] {
                let sy = (y + wrap[1]) % dims[1];
                let src_base = sz * dims[1] * row_span + sy * row_span;
                let dst_base = z * dims[1] * row_span + y * row_span;
                let sx0 = wrap[0] % row_span.max(1);
                let head = row_span - sx0;
                for i in 0..head {
                    out[dst_base + i] = store.expanded[src_base + sx0 + i];
                }
                for i in head..row_span {
                    out[dst_base + i] = store.expanded[src_base + (i - head)];
                }
            }
        }
        out.as_ptr()
    }
}

/// Sets the per-axis toroidal wrap offset -- see `CellStore::wrap`.
///
/// Moves NO data: it changes how window-local coordinates map to buffer slots.
/// That is the point of the scheme on a window shift, where every retained cell
/// is already sitting in the slot its world position implies, so only the
/// newly-exposed slab needs writing afterwards.
///
/// `store_load` resets this to zero, since a bulk load supplies a buffer in
/// plain window-local order by definition. Callers that want a wrapped layout
/// must set it after loading.
#[no_mangle]
pub extern "C" fn store_set_wrap(wx: usize, wy: usize, wz: usize) {
    unsafe {
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        let dims = store.dims;
        store.wrap = [
            if dims[0] > 0 { wx % dims[0] } else { 0 },
            if dims[1] > 0 { wy % dims[1] } else { 0 },
            if dims[2] > 0 { wz % dims[2] } else { 0 },
        ];
    }
}

/// Monotonic counter over changes to cell CONTENTS -- see `CellStore::generation`.
/// A caller that cached anything derived from the store (JS caches the uploaded
/// solidity texture) can compare this against the value it last saw to decide
/// whether the derived copy is still current. Wraps on overflow, which is
/// harmless: consumers only ever test for inequality.
#[no_mangle]
pub extern "C" fn store_generation() -> u32 {
    unsafe { (*core::ptr::addr_of!(STORE)).generation }
}

// ── Visibility (solidity) ──────────────────────────────────────────────────

/// Returns the solidity map (0/255 per cell) for the resident store as a pointer
/// to an internally cached buffer. Length is `store_expanded_len()`.
///
/// The result is cached and only recomputed when a cell actually changes (see
/// `CellStore::ensure_solidity`), so the repeat calls within a single frame --
/// the render pass's `u_cellSolidity` upload and fog-of-war's sprite visibility
/// test -- cost a flag read rather than a full mapX*mapY*mapZ pass each.
#[no_mangle]
pub extern "C" fn solidity_run() -> *const u8 {
    unsafe {
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        store.ensure_solidity();
        store.solidity.as_ptr()
    }
}

// ── Fog-of-war deferred presentation ───────────────────────────────────────
//
// See `CellStore::remembered`. JS records the pre-change value here when it
// edits a cell the player cannot currently see, and clears it once the cell is
// observed again. Only the mesher consults it, so authoritative reads --
// `get`, `solidity`, and therefore line-of-sight -- are completely unaffected.

/// Records the cell the player last saw at a WINDOW-LOCAL coordinate (wrapped
/// to its slot exactly like `store_set`). Idempotent by
/// design: a second write to an already-remembered cell is IGNORED, so the
/// value kept is the one from the last time the cell was actually observed,
/// not the state it passed through on the way to its current value.
#[no_mangle]
pub extern "C" fn store_remember_set(x: usize, y: usize, z: usize, packed: u32) {
    unsafe {
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        if x < store.dims[0] && y < store.dims[1] && z < store.dims[2] {
            let idx = store.slot_index(x, y, z);
            store.remembered.entry(idx).or_insert(packed);
        }
    }
}

/// Drops the remembered value at a window-local coordinate -- the cell has been
/// observed again, so
/// the mesher should show its authoritative contents from here on.
#[no_mangle]
pub extern "C" fn store_remember_clear(x: usize, y: usize, z: usize) {
    unsafe {
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        if x < store.dims[0] && y < store.dims[1] && z < store.dims[2] {
            let idx = store.slot_index(x, y, z);
            store.remembered.remove(&idx);
        }
    }
}

/// Drops every remembered value. Used when the overlay hits its cap and on a
/// bulk reload, where the old slots no longer describe the same cells.
#[no_mangle]
pub extern "C" fn store_remember_clear_all() {
    unsafe {
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        store.remembered.clear();
    }
}

/// Number of cells currently diverging from what the player last saw.
#[no_mangle]
pub extern "C" fn store_remember_len() -> usize {
    unsafe { (*core::ptr::addr_of!(STORE)).remembered.len() }
}

/// Whether a cell currently carries a remembered value. Lets JS decide whether
/// a write is the FIRST divergence at this cell without duplicating the map.
#[no_mangle]
pub extern "C" fn store_remember_has(x: usize, y: usize, z: usize) -> u32 {
    unsafe {
        let store = &*core::ptr::addr_of!(STORE);
        if x >= store.dims[0] || y >= store.dims[1] || z >= store.dims[2] {
            return 0;
        }
        let idx = slot_index_of(x, y, z, store.dims, store.wrap);
        if store.remembered.contains_key(&idx) {
            1
        } else {
            0
        }
    }
}

/// Swaps every remembered value into `expanded`, returning the authoritative
/// values it displaced so `mesh_restore_remembered` can put them back.
///
/// Writes `expanded` DIRECTLY rather than going through `CellStore::set`, which
/// would bump `generation` and invalidate the solidity cache -- solidity must
/// keep deriving from authoritative data (line-of-sight computed against
/// remembered terrain would let a wall mined out of sight permanently block
/// vision through the opening that now exists, with nothing able to reveal it).
///
/// Patching in place rather than meshing from a copy is what makes the smoothed
/// mesher's read margin work: it reads up to `smoothing + 1` cells beyond
/// the chunk bounds, and an in-place patch keeps the whole buffer consistent
/// without having to reason about how far outside the chunk it will reach.
fn mesh_apply_remembered(store: &mut CellStore) -> Vec<(usize, u32)> {
    let mut saved = Vec::with_capacity(store.remembered.len());
    for (&idx, &remembered) in store.remembered.iter() {
        if idx < store.expanded.len() {
            saved.push((idx, store.expanded[idx]));
            store.expanded[idx] = remembered;
        }
    }
    saved
}

/// Undoes `mesh_apply_remembered`. MUST run before returning to JS -- leaving
/// the patch in place would make every later authoritative read (and the next
/// solidity rebuild) see remembered terrain.
fn mesh_restore_remembered(store: &mut CellStore, saved: &[(usize, u32)]) {
    for &(idx, authoritative) in saved {
        store.expanded[idx] = authoritative;
    }
}

// ── Greedy / smoothed chunk meshing ────────────────────────────────────────

#[derive(Clone, Copy)]
struct FaceDir {
    nx: i32,
    ny: i32,
    nz: i32,
    dx: i32,
    dy: i32,
    dz: i32,
}

#[derive(Clone, Copy)]
struct FaceConfig {
    u_axis: usize,
    v_axis: usize,
    n_axis: usize,
    quad: [[i32; 3]; 4],
}

const FACE_DIRS: [FaceDir; 6] = [
    FaceDir { nx: 0, ny: 0, nz: 1, dx: 0, dy: 0, dz: 1 },
    FaceDir { nx: 0, ny: 0, nz: -1, dx: 0, dy: 0, dz: -1 },
    FaceDir { nx: 0, ny: 1, nz: 0, dx: 0, dy: 1, dz: 0 },
    FaceDir { nx: 0, ny: -1, nz: 0, dx: 0, dy: -1, dz: 0 },
    FaceDir { nx: 1, ny: 0, nz: 0, dx: 1, dy: 0, dz: 0 },
    FaceDir { nx: -1, ny: 0, nz: 0, dx: -1, dy: 0, dz: 0 },
];

const FACE_CONFIGS: [FaceConfig; 6] = [
    FaceConfig { u_axis: 0, v_axis: 1, n_axis: 2, quad: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]] },
    FaceConfig { u_axis: 0, v_axis: 1, n_axis: 2, quad: [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]] },
    FaceConfig { u_axis: 0, v_axis: 2, n_axis: 1, quad: [[0, 0, 1], [0, 1, 1], [1, 1, 1], [1, 0, 1]] },
    FaceConfig { u_axis: 0, v_axis: 2, n_axis: 1, quad: [[1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 0]] },
    FaceConfig { u_axis: 2, v_axis: 1, n_axis: 0, quad: [[0, 1, 1], [1, 1, 1], [1, 0, 1], [0, 0, 1]] },
    FaceConfig { u_axis: 2, v_axis: 1, n_axis: 0, quad: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]] },
];

static mut MESH_VERTS: Vec<f32> = Vec::new();
static mut MESH_INDICES: Vec<u32> = Vec::new();
static mut MESH_RANGES: Vec<u32> = Vec::new(); // flat triples [materialIndex, indexOffset, indexCount]
static mut MAP_WEIGHTS: Vec<u32> = Vec::new();
/// Per-material smoothing override (0–15), sentinel -1 = no override (use map weight).
static mut MATERIAL_WEIGHTS: Vec<i32> = Vec::new();
static mut SMOOTHING: usize = 0;
static mut NORMAL_SMOOTHING: f64 = 0.0;

/// Custom per-shape meshes (indexed by shapeIndex >= 2), uploaded from JS. Cells
/// with shapeIndex >= 2 emit these triangles into the same vertex pool as cubes,
/// so they dedup/smooth together and meet the cubes seamlessly. Verts are local
/// (-0.5..0.5); the mesher shifts them by +0.5 to fill the cell footprint.
struct CustomShape {
    verts: Vec<f32>,   // flat [x, y, z] per vertex, local -0.5..0.5
    indices: Vec<u32>, // triangle indices
    uvs: Vec<f32>,     // flat [u, v] per vertex; empty = triplanar (no UV mode)
    cover_mask: u32,   // 6 bits in FACE_DIRS order; set bit = covers that face
    occupancy: u8,     // solidity byte for cells of this shape (see `solid_byte`)
}
static mut CUSTOM_SHAPES: Vec<CustomShape> = Vec::new();
static mut CUSTOM_STAGE_VERTS: Vec<f32> = Vec::new();
static mut CUSTOM_STAGE_INDICES: Vec<u32> = Vec::new();
static mut CUSTOM_STAGE_UVS: Vec<f32> = Vec::new();
/// True when any committed custom shape carries per-vertex UVs, which widens the
/// emitted vertex from 9 to 11 floats (adds uv2) so UV-mode shapes can be sampled.
static mut CUSTOM_UV_ENABLED: bool = false;

struct Quad {
    material: i32,
    verts: [[f64; 3]; 4],
    normal: [f32; 3],
    emission: f32,
}

/// A custom-shape triangle emitted directly (unsmoothed) by the greedy mesher.
struct CGreedyTri {
    material: i32,
    v: [[f64; 3]; 3],
    n: [f32; 3],
    uv: [[f32; 2]; 3],
    has_uv: bool,
    emission: f32,
}

/// Sets the cell size (world units per cell) used for vertex positions.
#[no_mangle]
pub extern "C" fn mesh_set_cell_size(cx: f64, cy: f64, cz: f64) {
    unsafe {
        *core::ptr::addr_of_mut!(CELL_SIZE) = [cx, cy, cz];
    }
}

/// Sets the chunk size (cells per axis) used by `mesh_build_chunk` /
/// `mesh_build_chunk_smoothed`. Intended to be called once, during store
/// setup, before any chunk is built from the current store — see the
/// `CHUNK_SIZE` doc comment.
#[no_mangle]
pub extern "C" fn mesh_set_chunk_size(x: usize, y: usize, z: usize) {
    unsafe {
        *core::ptr::addr_of_mut!(CHUNK_SIZE) = [x, y, z];
    }
}

/// Sets `EDGE_OCCLUDES` -- see its doc comment. Cheap; safe to call before
/// every `mesh_build_chunk*` call.
#[no_mangle]
pub extern "C" fn mesh_set_edge_occludes(v: u32) {
    unsafe {
        *core::ptr::addr_of_mut!(EDGE_OCCLUDES) = v;
    }
}

/// Reserves the smoothing-weights buffer (0–15 per cell) and returns its pointer.
#[no_mangle]
pub extern "C" fn mesh_reserve_weights(count: usize) -> *mut u32 {
    unsafe {
        let m = &mut *core::ptr::addr_of_mut!(MAP_WEIGHTS);
        if m.len() < count {
            m.resize(count, 0);
        }
        m.as_mut_ptr()
    }
}

/// Reserves the per-material smoothing-override buffer (i32, sentinel -1 =
/// "no override → use map weight") and returns its pointer.
#[no_mangle]
pub extern "C" fn mesh_reserve_material_weights(count: usize) -> *mut i32 {
    unsafe {
        let m = &mut *core::ptr::addr_of_mut!(MATERIAL_WEIGHTS);
        m.clear();
        m.resize(count, -1);
        m.as_mut_ptr()
    }
}

/// Clears the custom-shape registry. Call before re-uploading shapes.
#[no_mangle]
pub extern "C" fn mesh_custom_clear() {
    unsafe {
        (*core::ptr::addr_of_mut!(CUSTOM_SHAPES)).clear();
        *core::ptr::addr_of_mut!(CUSTOM_UV_ENABLED) = false;
    }
    invalidate_solidity();
}

/// Reserves the custom-shape vertex staging buffer (flat f32 x,y,z) and returns
/// its pointer for JS to fill before `mesh_custom_commit`.
#[no_mangle]
pub extern "C" fn mesh_custom_stage_verts(count: usize) -> *mut f32 {
    unsafe {
        let v = &mut *core::ptr::addr_of_mut!(CUSTOM_STAGE_VERTS);
        v.clear();
        v.resize(count, 0.0);
        v.as_mut_ptr()
    }
}

/// Reserves the custom-shape index staging buffer (u32) and returns its pointer.
#[no_mangle]
pub extern "C" fn mesh_custom_stage_indices(count: usize) -> *mut u32 {
    unsafe {
        let v = &mut *core::ptr::addr_of_mut!(CUSTOM_STAGE_INDICES);
        v.clear();
        v.resize(count, 0);
        v.as_mut_ptr()
    }
}

/// Reserves the custom-shape UV staging buffer (flat f32 u,v). Pass count 0 for a
/// triplanar (non-UV) shape.
#[no_mangle]
pub extern "C" fn mesh_custom_stage_uvs(count: usize) -> *mut f32 {
    unsafe {
        let v = &mut *core::ptr::addr_of_mut!(CUSTOM_STAGE_UVS);
        v.clear();
        v.resize(count, 0.0);
        v.as_mut_ptr()
    }
}

/// Commits the staged verts + indices + uvs (and a 6-bit face-cover mask) as the
/// custom shape at `shape_index`.
#[no_mangle]
pub extern "C" fn mesh_custom_commit(shape_index: usize, cover_mask: u32, occupancy: u32) {
    unsafe {
        let shapes = &mut *core::ptr::addr_of_mut!(CUSTOM_SHAPES);
        if shapes.len() <= shape_index {
            shapes.resize_with(shape_index + 1, || CustomShape {
                verts: Vec::new(),
                indices: Vec::new(),
                uvs: Vec::new(),
                cover_mask: 0x3f,
                occupancy: 255,
            });
        }
        let sv = &*core::ptr::addr_of!(CUSTOM_STAGE_VERTS);
        let si = &*core::ptr::addr_of!(CUSTOM_STAGE_INDICES);
        let su = &*core::ptr::addr_of!(CUSTOM_STAGE_UVS);
        // UV mode requires one uv (2 floats) per vertex (3 floats).
        let has_uv = !su.is_empty() && su.len() / 2 == sv.len() / 3;
        if has_uv {
            *core::ptr::addr_of_mut!(CUSTOM_UV_ENABLED) = true;
        }
        shapes[shape_index] = CustomShape {
            verts: sv.clone(),
            indices: si.clone(),
            uvs: if has_uv { su.clone() } else { Vec::new() },
            cover_mask: cover_mask & 0x3f,
            // Anything outside the partial range means "treat as a full cube".
            occupancy: if (1..255).contains(&occupancy) { occupancy as u8 } else { 255 },
        };
    }
    invalidate_solidity();
}

/// Floats per emitted vertex: 13 (pos3+normal3+origPos3+emission1+trueFaceDir3),
/// or 15 (+uv2) when any committed custom shape carries UVs. JS reads this to
/// set up vertex attributes (emission is always present, at float 9;
/// trueFaceDir at floats 10..12; uv, when present, at 13..14).
#[no_mangle]
pub extern "C" fn mesh_vertex_stride() -> usize {
    unsafe {
        if *core::ptr::addr_of!(CUSTOM_UV_ENABLED) {
            15
        } else {
            13
        }
    }
}

/// Sets smoothing iteration count and normal-smoothing factor (0..1).
#[no_mangle]
pub extern "C" fn mesh_set_smoothing(smoothing: usize, normal_smoothing: f64) {
    unsafe {
        *core::ptr::addr_of_mut!(SMOOTHING) = smoothing;
        *core::ptr::addr_of_mut!(NORMAL_SMOOTHING) = normal_smoothing;
    }
}

/// Builds one chunk's greedy mesh from what the player should SEE -- the
/// resident store with any remembered (deferred-presentation) cells patched
/// over it. See `CellStore::remembered`.
///
/// The patch/restore lives out here rather than inside the builder because the
/// builder holds `&store.expanded` borrowed for its whole body; re-deriving the
/// static between the two phases is the same idiom the rest of this file uses.
#[no_mangle]
pub extern "C" fn mesh_build_chunk(cx: usize, cy: usize, cz: usize) {
    unsafe {
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        store.ensure_expanded();
        let saved = mesh_apply_remembered(store);
        mesh_build_chunk_impl(cx, cy, cz);
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        mesh_restore_remembered(store, &saved);
    }
}

/// Builds one chunk's greedy mesh from the resident store.
fn mesh_build_chunk_impl(cx: usize, cy: usize, cz: usize) {
    unsafe {
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        store.ensure_expanded();
        let packed = &store.expanded;
        let map_dim = store.dims;
        let store_wrap_snapshot = store.wrap;
        let cell_size = *core::ptr::addr_of!(CELL_SIZE);
        let custom_shapes = &*core::ptr::addr_of!(CUSTOM_SHAPES);
        let uv_enabled = *core::ptr::addr_of!(CUSTOM_UV_ENABLED);
        let fpv = if uv_enabled { 15 } else { 13 };
        let verts_out = &mut *core::ptr::addr_of_mut!(MESH_VERTS);
        let idx_out = &mut *core::ptr::addr_of_mut!(MESH_INDICES);
        let ranges_out = &mut *core::ptr::addr_of_mut!(MESH_RANGES);

        verts_out.clear();
        idx_out.clear();
        ranges_out.clear();

        let map_x = map_dim[0];
        let map_y = map_dim[1];
        let map_z = map_dim[2];
        let chunk_size = *core::ptr::addr_of!(CHUNK_SIZE);

        let start = [cx * chunk_size[0], cy * chunk_size[1], cz * chunk_size[2]];
        let end = [
            (start[0] + chunk_size[0]).min(map_x),
            (start[1] + chunk_size[1]).min(map_y),
            (start[2] + chunk_size[2]).min(map_z),
        ];
        let dims = [end[0] - start[0], end[1] - start[1], end[2] - start[2]];
        // Every cell read below goes through this rather than a raw stride, so
        // toroidal window addressing is applied in exactly one place. Bounds
        // checks stay in window-local space -- see `slot_index_of`.
        let store_wrap = store_wrap_snapshot;
        let cell_at = |x: usize, y: usize, z: usize| -> usize {
            slot_index_of(x, y, z, map_dim, store_wrap)
        };

        let mut quads: Vec<Quad> = Vec::new();

        for face_dir in 0..6usize {
            let dir = FACE_DIRS[face_dir];
            let cfg = FACE_CONFIGS[face_dir];
            let (u_axis, v_axis, n_axis) = (cfg.u_axis, cfg.v_axis, cfg.n_axis);

            let n_start = start[n_axis];
            let n_end = end[n_axis];
            let u_size = dims[u_axis];
            let v_size = dims[v_axis];
            let u_start = start[u_axis];
            let v_start = start[v_axis];

            for n in n_start..n_end {
                let mut mask = vec![-1i32; u_size * v_size];

                for v in 0..v_size {
                    for u in 0..u_size {
                        let mut coords = [0usize; 3];
                        coords[u_axis] = u_start + u;
                        coords[v_axis] = v_start + v;
                        coords[n_axis] = n;

                        let cell_index = cell_at(coords[0], coords[1], coords[2]);
                        let p = packed[cell_index];
                        if !unpack_visible_solid(p) {
                            continue;
                        }
                        // Custom shapes (>=2) are rendered from the JS mesh array;
                        // emit no cube faces here. They remain solid for neighbor
                        // occlusion (the neighbor check below reads the store).
                        if unpack_shape(p) != 1 {
                            continue;
                        }

                        let nbx = coords[0] as i64 + dir.dx as i64;
                        let nby = coords[1] as i64 + dir.dy as i64;
                        let nbz = coords[2] as i64 + dir.dz as i64;
                        // Out of the resident store entirely: occlude only if
                        // the caller opted in (EDGE_OCCLUDES) -- see its doc
                        // comment. Overwritten below whenever the neighbor
                        // genuinely is in-bounds, so this only affects the
                        // out-of-bounds case.
                        let mut neighbor_solid = *core::ptr::addr_of!(EDGE_OCCLUDES) != 0;
                        if nbx >= 0
                            && nbx < map_x as i64
                            && nby >= 0
                            && nby < map_y as i64
                            && nbz >= 0
                            && nbz < map_z as i64
                        {
                            // Bounds already confirmed in window-local space
                            // above; only the address wraps.
                            let nidx =
                                cell_at(nbx as usize, nby as usize, nbz as usize);
                            // Neighbor occludes only if it also covers its face
                            // pointing back at this cell (face_dir ^ 1).
                            neighbor_solid =
                                neighbor_blocks(packed[nidx], face_dir ^ 1, custom_shapes);
                        }

                        if !neighbor_solid {
                            // Combined key (material | emission<<12 | ignoreFog<<17)
                            // so greedy runs break on emission differences — a
                            // single glowing cell becomes its own quad instead of
                            // merging with neighbors — and on ignoreFog, which is
                            // per cell and must not spread across a merged quad.
                            mask[v * u_size + u] = unpack_material(p)
                                | ((unpack_emission_intensity(p) as i32) << 12)
                                | ((unpack_ignore_fog(p) as i32) << 17);
                        }
                    }
                }

                let mut visited = vec![0u8; u_size * v_size];
                for v in 0..v_size {
                    for u in 0..u_size {
                        let mask_idx = v * u_size + u;
                        if visited[mask_idx] != 0 || mask[mask_idx] == -1 {
                            continue;
                        }
                        // `mat` is the combined material|emission key (used for run
                        // matching); split into pure material + glow when emitting.
                        let mat = mask[mask_idx];

                        let mut width = 1usize;
                        while u + width < u_size
                            && visited[v * u_size + u + width] == 0
                            && mask[v * u_size + u + width] == mat
                        {
                            width += 1;
                        }

                        let mut height = 1usize;
                        let mut can_extend = true;
                        while can_extend && v + height < v_size {
                            let mut du = 0usize;
                            while du < width {
                                let check = (v + height) * u_size + u + du;
                                if visited[check] != 0 || mask[check] != mat {
                                    can_extend = false;
                                    break;
                                }
                                du += 1;
                            }
                            if can_extend {
                                height += 1;
                            }
                        }

                        for dv in 0..height {
                            for du in 0..width {
                                visited[(v + dv) * u_size + u + du] = 1;
                            }
                        }

                        let mut base_coords = [0usize; 3];
                        base_coords[u_axis] = u_start + u;
                        base_coords[v_axis] = v_start + v;
                        base_coords[n_axis] = n;

                        let mut verts = [[0.0f64; 3]; 4];
                        for (qi, qv) in cfg.quad.iter().enumerate() {
                            let mut pos = [0.0f64; 3];
                            pos[u_axis] = (base_coords[u_axis] as i64
                                + qv[0] as i64 * width as i64)
                                as f64
                                * cell_size[u_axis];
                            pos[v_axis] = (base_coords[v_axis] as i64
                                + qv[1] as i64 * height as i64)
                                as f64
                                * cell_size[v_axis];
                            pos[n_axis] = (base_coords[n_axis] as i64 + qv[2] as i64)
                                as f64
                                * cell_size[n_axis];
                            verts[qi] = pos;
                        }

                        quads.push(Quad {
                            material: mat & 0xfff,
                            verts,
                            normal: [dir.nx as f32, dir.ny as f32, dir.nz as f32],
                            emission: (((mat >> 12) & 0x1f) as f32) / 31.0
                                + if (mat >> 17) & 0x1 == 1 {
                                    IGNORE_FOG_EMISSION_OFFSET
                                } else {
                                    0.0
                                },
                        });
                    }
                }
            }
        }

        quads.sort_by(|a, b| a.material.cmp(&b.material));

        let mut current_material: i32 = -1;
        for q in &quads {
            if q.material != current_material {
                current_material = q.material;
                ranges_out.push(current_material as u32);
                ranges_out.push(idx_out.len() as u32);
                ranges_out.push(0);
            }
            let base = (verts_out.len() / fpv) as u32;
            let n = q.normal;
            for i in 0..4 {
                let p = q.verts[i];
                push_vertex(
                    verts_out,
                    uv_enabled,
                    [p[0] as f32, p[1] as f32, p[2] as f32],
                    n,
                    [p[0] as f32, p[1] as f32, p[2] as f32],
                    [0.0, 0.0],
                    q.emission,
                    n,
                );
            }
            idx_out.push(base);
            idx_out.push(base + 1);
            idx_out.push(base + 2);
            idx_out.push(base);
            idx_out.push(base + 2);
            idx_out.push(base + 3);
            let rl = ranges_out.len();
            ranges_out[rl - 1] += 6;
        }

        // Custom-shape cells (shapeIndex >= 2) emit their triangles flat (no
        // smoothing in the greedy path). They are excluded from the cube mask
        // above (no cube faces) but stay solid for neighbor occlusion. Triangles
        // are grouped into appended per-material ranges.
        let mut custom_tris: Vec<CGreedyTri> = Vec::new();
        for z in start[2]..end[2] {
            for y in start[1]..end[1] {
                for x in start[0]..end[0] {
                    let p = packed[cell_at(x, y, z)];
                    if !unpack_visible_solid(p) {
                        continue;
                    }
                    let shape = unpack_shape(p);
                    if shape < 2 {
                        continue;
                    }
                    let material = unpack_material(p);
                    let emission = unpack_vertex_emission(p);
                    if let Some(cs) = custom_shapes.get(shape as usize) {
                        let v = &cs.verts;
                        let ind = &cs.indices;
                        let has_uv = !cs.uvs.is_empty();
                        let mut t = 0usize;
                        while t + 2 < ind.len() {
                            let mut tv = [[0.0f64; 3]; 3];
                            let mut tuv = [[0.0f32; 2]; 3];
                            let mut local = [[0.0f32; 3]; 3];
                            for c in 0..3 {
                                let corner = ind[t + c] as usize;
                                let vi = corner * 3;
                                local[c] = [v[vi], v[vi + 1], v[vi + 2]];
                                tv[c] = [
                                    (x as f64 + v[vi] as f64 + 0.5) * cell_size[0],
                                    (y as f64 + v[vi + 1] as f64 + 0.5) * cell_size[1],
                                    (z as f64 + v[vi + 2] as f64 + 0.5) * cell_size[2],
                                ];
                                if has_uv {
                                    tuv[c] = [cs.uvs[corner * 2], cs.uvs[corner * 2 + 1]];
                                }
                            }
                            // Cull a per-face-UV cube triangle when its cell face is
                            // hidden by a solid neighbor (interior faces of a solid mass).
                            if has_uv {
                                if let Some(face) = tri_cell_face(&local[0], &local[1], &local[2]) {
                                    let d = FACE_DIRS[face];
                                    let nbx = x as i64 + d.dx as i64;
                                    let nby = y as i64 + d.dy as i64;
                                    let nbz = z as i64 + d.dz as i64;
                                    if nbx >= 0
                                        && nbx < map_x as i64
                                        && nby >= 0
                                        && nby < map_y as i64
                                        && nbz >= 0
                                        && nbz < map_z as i64
                                    {
                                        let nidx =
                                            cell_at(nbx as usize, nby as usize, nbz as usize);
                                        if neighbor_blocks(packed[nidx], face ^ 1, custom_shapes) {
                                            t += 3;
                                            continue;
                                        }
                                    } else if *core::ptr::addr_of!(EDGE_OCCLUDES) != 0 {
                                        // Out of the resident store entirely --
                                        // occlude only if the caller opted in,
                                        // same reasoning as the default-cube case.
                                        t += 3;
                                        continue;
                                    }
                                }
                            }
                            let e1 = [
                                tv[1][0] - tv[0][0],
                                tv[1][1] - tv[0][1],
                                tv[1][2] - tv[0][2],
                            ];
                            let e2 = [
                                tv[2][0] - tv[0][0],
                                tv[2][1] - tv[0][1],
                                tv[2][2] - tv[0][2],
                            ];
                            let mut fnx = e1[1] * e2[2] - e1[2] * e2[1];
                            let mut fny = e1[2] * e2[0] - e1[0] * e2[2];
                            let mut fnz = e1[0] * e2[1] - e1[1] * e2[0];
                            let flen = (fnx * fnx + fny * fny + fnz * fnz).sqrt();
                            if flen > 0.0 {
                                fnx /= flen;
                                fny /= flen;
                                fnz /= flen;
                            }
                            custom_tris.push(CGreedyTri {
                                material,
                                v: tv,
                                n: [fnx as f32, fny as f32, fnz as f32],
                                uv: tuv,
                                has_uv,
                                emission,
                            });
                            t += 3;
                        }
                    }
                }
            }
        }
        custom_tris.sort_by(|a, b| (a.material, a.has_uv).cmp(&(b.material, b.has_uv)));
        let mut ctri_key: (i32, bool) = (-1, false);
        for ct in &custom_tris {
            if (ct.material, ct.has_uv) != ctri_key {
                ctri_key = (ct.material, ct.has_uv);
                let mat = if ct.has_uv {
                    ct.material as u32 | 0x8000_0000
                } else {
                    ct.material as u32
                };
                ranges_out.push(mat);
                ranges_out.push(idx_out.len() as u32);
                ranges_out.push(0);
            }
            let base = (verts_out.len() / fpv) as u32;
            for k in 0..3 {
                let p = ct.v[k];
                push_vertex(
                    verts_out,
                    uv_enabled,
                    [p[0] as f32, p[1] as f32, p[2] as f32],
                    ct.n,
                    [p[0] as f32, p[1] as f32, p[2] as f32],
                    ct.uv[k],
                    ct.emission,
                    ct.n,
                );
            }
            idx_out.push(base);
            idx_out.push(base + 1);
            idx_out.push(base + 2);
            let rl = ranges_out.len();
            ranges_out[rl - 1] += 3;
        }
    }
}

#[no_mangle]
pub extern "C" fn mesh_vertices_ptr() -> *const f32 {
    unsafe { (*core::ptr::addr_of!(MESH_VERTS)).as_ptr() }
}
#[no_mangle]
pub extern "C" fn mesh_vertices_len() -> usize {
    unsafe { (*core::ptr::addr_of!(MESH_VERTS)).len() }
}
#[no_mangle]
pub extern "C" fn mesh_indices_ptr() -> *const u32 {
    unsafe { (*core::ptr::addr_of!(MESH_INDICES)).as_ptr() }
}
#[no_mangle]
pub extern "C" fn mesh_indices_len() -> usize {
    unsafe { (*core::ptr::addr_of!(MESH_INDICES)).len() }
}
#[no_mangle]
pub extern "C" fn mesh_ranges_ptr() -> *const u32 {
    unsafe { (*core::ptr::addr_of!(MESH_RANGES)).as_ptr() }
}
#[no_mangle]
pub extern "C" fn mesh_ranges_len() -> usize {
    unsafe { (*core::ptr::addr_of!(MESH_RANGES)).len() }
}

#[inline]
fn pos_key(p: [f64; 3]) -> (u64, u64, u64) {
    #[inline]
    fn b(f: f64) -> u64 {
        (if f == 0.0 { 0.0 } else { f }).to_bits()
    }
    (b(p[0]), b(p[1]), b(p[2]))
}

struct SmoothFace {
    idx: [u32; 4],
    material: i32,
    interior: bool,
    emission: f32,
    /// Exact, always-axis-aligned direction of this cube face (FACE_DIRS
    /// value), independent of any position/normal smoothing -- see
    /// push_vertex's doc comment.
    face_dir: [f32; 3],
}

struct SmoothTri {
    idx: [u32; 3],
    material: i32,
    interior: bool,
    uv: [[f32; 2]; 3],
    has_uv: bool,
    emission: f32,
    /// Some(FACE_DIRS value) when this custom-shape triangle happens to be
    /// axis-aligned to a cube face (the common case); None for genuinely
    /// diagonal/interior triangles, which fall back to the computed flat
    /// geometric normal at emission time.
    face_dir: Option<[f32; 3]>,
}

/// Pushes one interleaved output vertex: pos3 + normal3 + origPos3 + emission1
/// + trueFaceDir3, plus uv2 when `uv_enabled` (stride 15 instead of 13).
/// Emission is always present (float 9) so default cubes can glow without any
/// custom-UV shapes. `true_face_dir` is the exact, always-axis-aligned
/// direction of the cube face this vertex belongs to (one of
/// (+/-1,0,0)/(0,+/-1,0)/(0,0,+/-1)) -- independent of `n` (which is the
/// lighting normal, smoothed/blended when the mesh has smoothing enabled).
/// Used by the fragment shader to reconstruct which cell a highlight-color
/// fragment belongs to without relying on the (unreliable under smoothing)
/// lighting normal -- see unified.frag's emissionCellFromFace.
#[inline]
fn push_vertex(
    verts_out: &mut Vec<f32>,
    uv_enabled: bool,
    p: [f32; 3],
    n: [f32; 3],
    o: [f32; 3],
    uv: [f32; 2],
    emission: f32,
    true_face_dir: [f32; 3],
) {
    verts_out.push(p[0]);
    verts_out.push(p[1]);
    verts_out.push(p[2]);
    verts_out.push(n[0]);
    verts_out.push(n[1]);
    verts_out.push(n[2]);
    verts_out.push(o[0]);
    verts_out.push(o[1]);
    verts_out.push(o[2]);
    verts_out.push(emission);
    verts_out.push(true_face_dir[0]);
    verts_out.push(true_face_dir[1]);
    verts_out.push(true_face_dir[2]);
    if uv_enabled {
        verts_out.push(uv[0]);
        verts_out.push(uv[1]);
    }
}

/// Insert-or-reuse a vertex by position in the smoothing pool, updating the
/// per-vertex minimum contributing weight. Shared by the cube and custom-shape
/// paths so coincident corners dedup into one vertex (and smooth together).
#[allow(clippy::too_many_arguments)]
fn intern_vertex(
    pos: [f64; 3],
    cell_weight: f64,
    key_to_index: &mut BTreeMap<(u64, u64, u64), u32>,
    positions: &mut Vec<[f64; 3]>,
    original: &mut Vec<[f64; 3]>,
    weight_min: &mut Vec<f64>,
    adjacency: &mut Vec<Vec<u32>>,
) -> u32 {
    let key = pos_key(pos);
    let idx = match key_to_index.get(&key) {
        Some(&i) => i,
        None => {
            let i = positions.len() as u32;
            key_to_index.insert(key, i);
            positions.push(pos);
            original.push(pos);
            weight_min.push(f64::INFINITY);
            adjacency.push(Vec::new());
            i
        }
    };
    let w = &mut weight_min[idx as usize];
    if cell_weight < *w {
        *w = cell_weight;
    }
    idx
}

/// Add an undirected edge between two vertices in the adjacency list (dedup).
#[inline]
fn add_edge(adjacency: &mut [Vec<u32>], a: u32, b: u32) {
    if !adjacency[a as usize].contains(&b) {
        adjacency[a as usize].push(b);
    }
    if !adjacency[b as usize].contains(&a) {
        adjacency[b as usize].push(a);
    }
}

fn smooth_vertices(
    positions: &mut [[f64; 3]],
    original: &[[f64; 3]],
    adjacency: &[Vec<u32>],
    weights: &[f64],
    iterations: usize,
    half: [f64; 3],
) {
    let lambda = 0.5;
    let mut new_pos: Vec<[f64; 3]> = positions.to_vec();
    for _ in 0..iterations {
        for i in 0..positions.len() {
            let w = weights[i];
            let neighbors = &adjacency[i];
            if w == 0.0 || neighbors.is_empty() {
                new_pos[i] = positions[i];
                continue;
            }
            let mut ax = 0.0;
            let mut ay = 0.0;
            let mut az = 0.0;
            for &ni in neighbors {
                let q = positions[ni as usize];
                ax += q[0];
                ay += q[1];
                az += q[2];
            }
            let count = neighbors.len() as f64;
            ax /= count;
            ay /= count;
            az /= count;
            let t = w * lambda;
            let mut nx = positions[i][0] + (ax - positions[i][0]) * t;
            let mut ny = positions[i][1] + (ay - positions[i][1]) * t;
            let mut nz = positions[i][2] + (az - positions[i][2]) * t;
            let o = original[i];
            nx = (o[0] - half[0]).max((o[0] + half[0]).min(nx));
            ny = (o[1] - half[1]).max((o[1] + half[1]).min(ny));
            nz = (o[2] - half[2]).max((o[2] + half[2]).min(nz));
            new_pos[i] = [nx, ny, nz];
        }
        positions.copy_from_slice(&new_pos);
    }
}

fn compute_smooth_normals(
    faces: &[SmoothFace],
    tris: &[SmoothTri],
    positions: &[[f64; 3]],
    vertex_count: usize,
) -> Vec<[f64; 3]> {
    let mut vn = vec![[0.0f64; 3]; vertex_count];
    for f in faces {
        let p0 = positions[f.idx[0] as usize];
        let p1 = positions[f.idx[1] as usize];
        let p2 = positions[f.idx[2] as usize];
        let e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
        let e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
        let fnx = e1[1] * e2[2] - e1[2] * e2[1];
        let fny = e1[2] * e2[0] - e1[0] * e2[2];
        let fnz = e1[0] * e2[1] - e1[1] * e2[0];
        for k in 0..4 {
            let idx = f.idx[k] as usize;
            vn[idx][0] += fnx;
            vn[idx][1] += fny;
            vn[idx][2] += fnz;
        }
    }
    // Per-vertex-UV custom triangles (e.g. UV cubes) also contribute, so their cells
    // get smooth normals even when there are no cube faces. Non-UV custom shapes
    // (ramps) keep flat normals and are excluded here.
    for t in tris {
        if !t.has_uv {
            continue;
        }
        let p0 = positions[t.idx[0] as usize];
        let p1 = positions[t.idx[1] as usize];
        let p2 = positions[t.idx[2] as usize];
        let e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
        let e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
        let fnx = e1[1] * e2[2] - e1[2] * e2[1];
        let fny = e1[2] * e2[0] - e1[0] * e2[2];
        let fnz = e1[0] * e2[1] - e1[1] * e2[0];
        for k in 0..3 {
            let idx = t.idx[k] as usize;
            vn[idx][0] += fnx;
            vn[idx][1] += fny;
            vn[idx][2] += fnz;
        }
    }
    for v in vn.iter_mut() {
        let len = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
        if len > 0.0 {
            v[0] /= len;
            v[1] /= len;
            v[2] /= len;
        }
    }
    vn
}

/// Smoothed counterpart of `mesh_build_chunk` -- same remembered-cell patch,
/// same reason it lives outside the builder. The in-place patch also covers
/// this path's read margin (up to `smoothing + 1` cells beyond the chunk
/// bounds) for free, since the whole buffer is consistent during the build.
#[no_mangle]
pub extern "C" fn mesh_build_chunk_smoothed(cx: usize, cy: usize, cz: usize) {
    unsafe {
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        store.ensure_expanded();
        let saved = mesh_apply_remembered(store);
        mesh_build_chunk_smoothed_impl(cx, cy, cz);
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        mesh_restore_remembered(store, &saved);
    }
}

/// Builds one chunk's smoothed (Laplacian) mesh from the resident store and the
/// weights buffer. Requires mesh_reserve_weights + mesh_set_smoothing.
fn mesh_build_chunk_smoothed_impl(cx: usize, cy: usize, cz: usize) {
    unsafe {
        let store = &mut *core::ptr::addr_of_mut!(STORE);
        store.ensure_expanded();
        let packed = &store.expanded;
        let map_dim = store.dims;
        let store_wrap_snapshot = store.wrap;
        let cell_size = *core::ptr::addr_of!(CELL_SIZE);
        let weights_map = &*core::ptr::addr_of!(MAP_WEIGHTS);
        let material_weights = &*core::ptr::addr_of!(MATERIAL_WEIGHTS);
        let custom_shapes = &*core::ptr::addr_of!(CUSTOM_SHAPES);
        let uv_enabled = *core::ptr::addr_of!(CUSTOM_UV_ENABLED);
        let fpv = if uv_enabled { 15 } else { 13 };
        let smoothing = *core::ptr::addr_of!(SMOOTHING);
        let normal_smoothing = *core::ptr::addr_of!(NORMAL_SMOOTHING);
        let verts_out = &mut *core::ptr::addr_of_mut!(MESH_VERTS);
        let idx_out = &mut *core::ptr::addr_of_mut!(MESH_INDICES);
        let ranges_out = &mut *core::ptr::addr_of_mut!(MESH_RANGES);

        verts_out.clear();
        idx_out.clear();
        ranges_out.clear();

        let map_x = map_dim[0];
        let map_y = map_dim[1];
        let map_z = map_dim[2];
        let chunk_size = *core::ptr::addr_of!(CHUNK_SIZE);

        let chunk_start = [
            cx * chunk_size[0],
            cy * chunk_size[1],
            cz * chunk_size[2],
        ];
        let chunk_end = [
            (chunk_start[0] + chunk_size[0]).min(map_x),
            (chunk_start[1] + chunk_size[1]).min(map_y),
            (chunk_start[2] + chunk_size[2]).min(map_z),
        ];
        // Overlap margin is per-axis: each axis's smoothing-driven neighbor read
        // is bounded by that axis's own chunk size, not a shared scalar.
        //
        // `smoothing` cells is exactly enough for border vertex POSITIONS to
        // come out the same in both chunks sharing a border: a pass carries a
        // change one vertex further, and the outermost margin vertices (whose
        // neighbor lists are incomplete, since the cells past them are not
        // read) are `smoothing` hops away. Smooth NORMALS need one cell more:
        // a border vertex's normal is built from the final positions of the
        // vertices one hop out, which are only right if the margin extends a
        // further cell. Without it the two chunks light their shared border
        // differently -- a visible step at low smoothing counts.
        //
        // `meshReadReach` (cell-map/dirty-reach.ts) must cover this margin, or
        // an edit near a border rebuilds one side only.
        let margin = if normal_smoothing > 0.0 {
            smoothing + 1
        } else {
            smoothing
        };
        let overlap = [
            margin.min(chunk_size[0]),
            margin.min(chunk_size[1]),
            margin.min(chunk_size[2]),
        ];
        let o_start = [
            chunk_start[0].saturating_sub(overlap[0]),
            chunk_start[1].saturating_sub(overlap[1]),
            chunk_start[2].saturating_sub(overlap[2]),
        ];
        let o_end = [
            (chunk_end[0] + overlap[0]).min(map_x),
            (chunk_end[1] + overlap[1]).min(map_y),
            (chunk_end[2] + overlap[2]).min(map_z),
        ];
        // See the same closure in `mesh_build_chunk`. `weights_map` is indexed
        // with this too, so the smoothing weights JS uploads must be written in
        // wrapped order to stay cell-aligned with `packed`.
        let store_wrap = store_wrap_snapshot;
        let cell_at = |x: usize, y: usize, z: usize| -> usize {
            slot_index_of(x, y, z, map_dim, store_wrap)
        };

        let mut key_to_index: BTreeMap<(u64, u64, u64), u32> = BTreeMap::new();
        let mut positions: Vec<[f64; 3]> = Vec::new();
        let mut original: Vec<[f64; 3]> = Vec::new();
        // Per-vertex minimum of contributing cell weights. The hardest (lowest-
        // weight) cell touching a vertex pins it, so softer cells snap to harder
        // neighbors' square corners and no seam appears. INFINITY = untouched.
        let mut weight_min: Vec<f64> = Vec::new();
        let mut adjacency: Vec<Vec<u32>> = Vec::new();
        let mut faces: Vec<SmoothFace> = Vec::new();
        let mut tris: Vec<SmoothTri> = Vec::new();

        for z in o_start[2]..o_end[2] {
            for y in o_start[1]..o_end[1] {
                for x in o_start[0]..o_end[0] {
                    let cell_index = cell_at(x, y, z);
                    let p = packed[cell_index];
                    if !unpack_visible_solid(p) {
                        continue;
                    }
                    let shape = unpack_shape(p);
                    let material = unpack_material(p);
                    // Cell-type override wins over the map/per-cell weight when set.
                    let mat_override = material_weights
                        .get(material as usize)
                        .copied()
                        .unwrap_or(-1);
                    let cell_weight = if mat_override >= 0 {
                        mat_override as f64
                    } else {
                        weights_map[cell_index] as f64
                    };
                    let interior = x >= chunk_start[0]
                        && x < chunk_end[0]
                        && y >= chunk_start[1]
                        && y < chunk_end[1]
                        && z >= chunk_start[2]
                        && z < chunk_end[2];

                    if shape == 1 {
                        // Default cube: six greedy-culled faces.
                        for face_dir in 0..6usize {
                            let dir = FACE_DIRS[face_dir];
                            let cfg = FACE_CONFIGS[face_dir];
                            let (u_axis, v_axis, n_axis) =
                                (cfg.u_axis, cfg.v_axis, cfg.n_axis);

                            let nbx = x as i64 + dir.dx as i64;
                            let nby = y as i64 + dir.dy as i64;
                            let nbz = z as i64 + dir.dz as i64;
                            // Out of the resident store entirely -- see the
                            // greedy mesher's identical EDGE_OCCLUDES reasoning
                            // above.
                            let mut neighbor_solid =
                                *core::ptr::addr_of!(EDGE_OCCLUDES) != 0;
                            if nbx >= 0
                                && nbx < map_x as i64
                                && nby >= 0
                                && nby < map_y as i64
                                && nbz >= 0
                                && nbz < map_z as i64
                            {
                                // Bounds already confirmed in window-local space
                                // above; only the address wraps.
                                let nidx =
                                    cell_at(nbx as usize, nby as usize, nbz as usize);
                                // The neighbor occludes only if it also covers its
                                // face pointing back at this cell (face_dir ^ 1).
                                neighbor_solid = neighbor_blocks(
                                    packed[nidx],
                                    face_dir ^ 1,
                                    custom_shapes,
                                );
                            }
                            if neighbor_solid {
                                continue;
                            }

                            let base = [x, y, z];
                            let mut vidx = [0u32; 4];
                            for (qi, qv) in cfg.quad.iter().enumerate() {
                                let mut pos = [0.0f64; 3];
                                pos[u_axis] = (base[u_axis] as i64 + qv[0] as i64)
                                    as f64
                                    * cell_size[u_axis];
                                pos[v_axis] = (base[v_axis] as i64 + qv[1] as i64)
                                    as f64
                                    * cell_size[v_axis];
                                pos[n_axis] = (base[n_axis] as i64 + qv[2] as i64)
                                    as f64
                                    * cell_size[n_axis];
                                vidx[qi] = intern_vertex(
                                    pos,
                                    cell_weight,
                                    &mut key_to_index,
                                    &mut positions,
                                    &mut original,
                                    &mut weight_min,
                                    &mut adjacency,
                                );
                            }

                            for e in 0..4usize {
                                add_edge(&mut adjacency, vidx[e], vidx[(e + 1) % 4]);
                            }

                            faces.push(SmoothFace {
                                idx: vidx,
                                material,
                                interior,
                                emission: unpack_vertex_emission(p),
                                face_dir: [dir.nx as f32, dir.ny as f32, dir.nz as f32],
                            });
                        }
                    } else if let Some(cs) = custom_shapes.get(shape as usize) {
                        // Custom shape: intern its triangles into the smoothing pool so
                        // coincident corners dedup (a continuous surface that rounds) and
                        // smooth with the cubes. Per-face UVs ride on each SmoothTri and
                        // are re-emitted per corner, so they survive the smoothing pass.
                        // Local -0.5..0.5 verts shift by +0.5 to fill [i, i+1].
                        let v = &cs.verts;
                        let ind = &cs.indices;
                        let has_uv = !cs.uvs.is_empty();
                        let mut t = 0usize;
                        while t + 2 < ind.len() {
                            // Cull a per-face-UV cube triangle whose cell face is hidden by
                            // a solid neighbor (interior faces of a solid UV-cube mass).
                            if has_uv {
                                let lc = |c: usize| {
                                    let vi = ind[t + c] as usize * 3;
                                    [v[vi], v[vi + 1], v[vi + 2]]
                                };
                                if let Some(face) = tri_cell_face(&lc(0), &lc(1), &lc(2)) {
                                    let d = FACE_DIRS[face];
                                    let nbx = x as i64 + d.dx as i64;
                                    let nby = y as i64 + d.dy as i64;
                                    let nbz = z as i64 + d.dz as i64;
                                    if nbx >= 0
                                        && nbx < map_x as i64
                                        && nby >= 0
                                        && nby < map_y as i64
                                        && nbz >= 0
                                        && nbz < map_z as i64
                                    {
                                        let nidx =
                                            cell_at(nbx as usize, nby as usize, nbz as usize);
                                        if neighbor_blocks(packed[nidx], face ^ 1, custom_shapes) {
                                            t += 3;
                                            continue;
                                        }
                                    } else if *core::ptr::addr_of!(EDGE_OCCLUDES) != 0 {
                                        // Out of the resident store entirely --
                                        // occlude only if the caller opted in,
                                        // same reasoning as the default-cube case.
                                        t += 3;
                                        continue;
                                    }
                                }
                            }
                            // Exact face direction when this triangle happens to be
                            // axis-aligned to a cube face (common for simple slab/
                            // ramp shapes); None for genuinely diagonal/interior
                            // triangles, which fall back to the computed flat
                            // geometric normal at emission time below.
                            let tri_face_dir = {
                                let corner = |c: usize| {
                                    let vi = ind[t + c] as usize * 3;
                                    [v[vi], v[vi + 1], v[vi + 2]]
                                };
                                tri_cell_face(&corner(0), &corner(1), &corner(2)).map(|face| {
                                    let d = FACE_DIRS[face];
                                    [d.nx as f32, d.ny as f32, d.nz as f32]
                                })
                            };
                            let mut tvidx = [0u32; 3];
                            let mut tuv = [[0.0f32; 2]; 3];
                            for c in 0..3 {
                                let corner = ind[t + c] as usize;
                                let vi = corner * 3;
                                let pos = [
                                    (x as f64 + v[vi] as f64 + 0.5) * cell_size[0],
                                    (y as f64 + v[vi + 1] as f64 + 0.5) * cell_size[1],
                                    (z as f64 + v[vi + 2] as f64 + 0.5) * cell_size[2],
                                ];
                                if has_uv {
                                    tuv[c] = [cs.uvs[corner * 2], cs.uvs[corner * 2 + 1]];
                                }
                                tvidx[c] = intern_vertex(
                                    pos,
                                    cell_weight,
                                    &mut key_to_index,
                                    &mut positions,
                                    &mut original,
                                    &mut weight_min,
                                    &mut adjacency,
                                );
                            }
                            for e in 0..3usize {
                                add_edge(&mut adjacency, tvidx[e], tvidx[(e + 1) % 3]);
                            }
                            tris.push(SmoothTri {
                                idx: tvidx,
                                material,
                                interior,
                                uv: tuv,
                                has_uv,
                                emission: unpack_vertex_emission(p),
                                face_dir: tri_face_dir,
                            });
                            t += 3;
                        }
                    }
                }
            }
        }

        let n_verts = positions.len();
        let mut vertex_weights = vec![0.0f64; n_verts];
        for i in 0..n_verts {
            let w = weight_min[i];
            vertex_weights[i] = if w.is_finite() { w / 15.0 } else { 0.0 };
        }

        smooth_vertices(
            &mut positions,
            &original,
            &adjacency,
            &vertex_weights,
            smoothing,
            [cell_size[0] * 0.5, cell_size[1] * 0.5, cell_size[2] * 0.5],
        );

        let vertex_normals = if normal_smoothing > 0.0 {
            Some(compute_smooth_normals(&faces, &tris, &positions, n_verts))
        } else {
            None
        };

        let mut interior: Vec<&SmoothFace> =
            faces.iter().filter(|f| f.interior).collect();
        interior.sort_by(|a, b| a.material.cmp(&b.material));

        let mut current_material: i32 = -1;
        for f in interior {
            if f.material != current_material {
                current_material = f.material;
                ranges_out.push(current_material as u32);
                ranges_out.push(idx_out.len() as u32);
                ranges_out.push(0);
            }

            let p0 = positions[f.idx[0] as usize];
            let p1 = positions[f.idx[1] as usize];
            let p2 = positions[f.idx[2] as usize];
            let e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
            let e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
            let mut fnx = e1[1] * e2[2] - e1[2] * e2[1];
            let mut fny = e1[2] * e2[0] - e1[0] * e2[2];
            let mut fnz = e1[0] * e2[1] - e1[1] * e2[0];
            let flen = (fnx * fnx + fny * fny + fnz * fnz).sqrt();
            if flen > 0.0 {
                fnx /= flen;
                fny /= flen;
                fnz /= flen;
            }

            let base = (verts_out.len() / fpv) as u32;
            for k in 0..4 {
                let idx = f.idx[k] as usize;
                let p = positions[idx];
                let o = original[idx];
                let n: [f64; 3] = if vertex_normals.is_none() || normal_smoothing == 0.0
                {
                    [fnx, fny, fnz]
                } else if normal_smoothing == 1.0 {
                    vertex_normals.as_ref().unwrap()[idx]
                } else {
                    let sn = vertex_normals.as_ref().unwrap()[idx];
                    let t = normal_smoothing;
                    let mut nx = fnx + (sn[0] - fnx) * t;
                    let mut ny = fny + (sn[1] - fny) * t;
                    let mut nz = fnz + (sn[2] - fnz) * t;
                    let nl = (nx * nx + ny * ny + nz * nz).sqrt();
                    if nl > 0.0 {
                        nx /= nl;
                        ny /= nl;
                        nz /= nl;
                    }
                    [nx, ny, nz]
                };
                push_vertex(
                    verts_out,
                    uv_enabled,
                    [p[0] as f32, p[1] as f32, p[2] as f32],
                    [n[0] as f32, n[1] as f32, n[2] as f32],
                    [o[0] as f32, o[1] as f32, o[2] as f32],
                    [0.0, 0.0],
                    f.emission,
                    f.face_dir,
                );
            }
            idx_out.push(base);
            idx_out.push(base + 1);
            idx_out.push(base + 2);
            idx_out.push(base);
            idx_out.push(base + 2);
            idx_out.push(base + 3);
            let rl = ranges_out.len();
            ranges_out[rl - 1] += 6;
        }

        // Custom-shape triangles, appended as additional per-material ranges. Their
        // verts reference the same smoothed `positions`, so they meet the cubes
        // seamlessly. Non-UV shapes (ramps) use flat per-triangle normals; per-vertex-UV
        // shapes (UV cubes) use smooth per-vertex normals (blended by normal_smoothing,
        // like cube faces) and flag their range with the high bit for mesh-UV sampling.
        let mut interior_tris: Vec<&SmoothTri> =
            tris.iter().filter(|t| t.interior).collect();
        interior_tris.sort_by(|a, b| (a.material, a.has_uv).cmp(&(b.material, b.has_uv)));

        let mut tri_key: (i32, bool) = (-1, false);
        for t in interior_tris {
            if (t.material, t.has_uv) != tri_key {
                tri_key = (t.material, t.has_uv);
                let mat = if t.has_uv {
                    t.material as u32 | 0x8000_0000
                } else {
                    t.material as u32
                };
                ranges_out.push(mat);
                ranges_out.push(idx_out.len() as u32);
                ranges_out.push(0);
            }

            let p0 = positions[t.idx[0] as usize];
            let p1 = positions[t.idx[1] as usize];
            let p2 = positions[t.idx[2] as usize];
            let e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
            let e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
            let mut fnx = e1[1] * e2[2] - e1[2] * e2[1];
            let mut fny = e1[2] * e2[0] - e1[0] * e2[2];
            let mut fnz = e1[0] * e2[1] - e1[1] * e2[0];
            let flen = (fnx * fnx + fny * fny + fnz * fnz).sqrt();
            if flen > 0.0 {
                fnx /= flen;
                fny /= flen;
                fnz /= flen;
            }

            // UV shapes get smooth (blended) normals; non-UV shapes stay flat-shaded.
            // For the hard-normal fallback, force `smooth = false`.
            let smooth = t.has_uv && vertex_normals.is_some() && normal_smoothing > 0.0;

            let base = (verts_out.len() / fpv) as u32;
            for k in 0..3 {
                let idx = t.idx[k] as usize;
                let p = positions[idx];
                let o = original[idx];
                let n: [f64; 3] = if !smooth {
                    [fnx, fny, fnz]
                } else if normal_smoothing == 1.0 {
                    vertex_normals.as_ref().unwrap()[idx]
                } else {
                    let sn = vertex_normals.as_ref().unwrap()[idx];
                    let f = normal_smoothing;
                    let mut nx = fnx + (sn[0] - fnx) * f;
                    let mut ny = fny + (sn[1] - fny) * f;
                    let mut nz = fnz + (sn[2] - fnz) * f;
                    let nl = (nx * nx + ny * ny + nz * nz).sqrt();
                    if nl > 0.0 {
                        nx /= nl;
                        ny /= nl;
                        nz /= nl;
                    }
                    [nx, ny, nz]
                };
                push_vertex(
                    verts_out,
                    uv_enabled,
                    [p[0] as f32, p[1] as f32, p[2] as f32],
                    [n[0] as f32, n[1] as f32, n[2] as f32],
                    [o[0] as f32, o[1] as f32, o[2] as f32],
                    t.uv[k],
                    t.emission,
                    t.face_dir.unwrap_or([fnx as f32, fny as f32, fnz as f32]),
                );
            }
            idx_out.push(base);
            idx_out.push(base + 1);
            idx_out.push(base + 2);
            let rl = ranges_out.len();
            ranges_out[rl - 1] += 3;
        }
    }
}
