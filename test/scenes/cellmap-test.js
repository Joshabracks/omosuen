/**
 * Cell-Map Rendering Test Scene — Silhouette Demo
 * Tests 3D isometric cell-map rendering featuring:
 * - 20x20 flat grass terrain with a hollow 10x10 dirt structure (10 cells tall, roofed)
 * - Doorway opening on the +X face
 * - Animated water moat ringing the structure, with a land bridge at the doorway
 * - 1 indoor sprite (always occluded by roof, silhouette always visible)
 * - 2 outdoor sprites patrolling around the structure (silhouette when behind walls)
 * - Grass + dirt textures with albedo + normal maps
 * - Isometric camera with pan and zoom controls
 */

const Omosuen = window.Omosuen;

/**
 * Register HTML constructor for cell-map test UI
 */
Omosuen.registerHtmlConstructor('cellmapTest', (overlay) => {
    const frustumRows = FRUSTUM_SLIDERS.map((s) => `
        <div class="slider-row">
            <span class="slider-row-label">${s.label}</span>
            <input type="range" id="${s.id}" class="slider-horizontal"
                min="${s.min}" max="${s.max}" step="${s.step}" value="${s.value}">
            <span id="${s.id}-value" class="slider-row-value">${s.fmt(s.value)}</span>
        </div>
    `).join('');

    return `
        <div class="sidebar">
            <button id="btn-back" class="sidebar-back-button">← Back</button>

            <h1 class="sidebar-title">Cell-Map Test</h1>

            <div class="sidebar-section">
                <div id="init-status" class="sidebar-status"></div>
            </div>

            <div id="atlas-display" class="sidebar-section" style="display: none;">
                <h3 style="color: #ff6600; margin: 10px 0;">Compiled Atlas</h3>
                <div id="atlas-image-container"></div>
            </div>

            <div id="map-info" class="sidebar-section" style="display: none;">
                <h3 style="color: #ff6600; margin: 10px 0;">Map Info</h3>
                <div id="map-stats" class="sidebar-status"></div>
            </div>

            <div id="controls" class="sidebar-section" style="display: none;">
                <div style="text-align: center; color: #ff6600; font-size: 14px; margin-bottom: 10px; text-transform: uppercase;">
                    Camera Controls
                </div>

                <div class="sidebar-status" style="font-size: 12px; line-height: 1.6;">
                    <strong>Move:</strong> WASD keys<br>
                    <strong>Pan:</strong> Middle-click + drag<br>
                    <strong>Zoom:</strong> Mouse wheel<br>
                    <strong>Orbit:</strong> ←/→ arrows<br>
                    <strong>Tilt:</strong> ↑/↓ arrows
                </div>

                <div id="camera-status" class="sidebar-status" style="margin-top: 10px;"></div>
            </div>

            <div class="sidebar-section">
                <div style="text-align: center; color: #ff6600; font-size: 14px; margin-bottom: 10px; text-transform: uppercase;">
                    Frustum Tuning (Debug)
                </div>
                <div class="sidebar-status" style="font-size: 11px; line-height: 1.4; margin-bottom: 8px;">
                    Live knobs for the render-distance/view-frustum cull. Render
                    Distance is in chunks. Max Terrain Load Dimensions and Frustum
                    Padding are both raw world units (max residency radius, and
                    padding added directly to the volume, respectively).
                </div>
                ${frustumRows}
            </div>

            <div class="sidebar-section">
                <div style="text-align: center; color: #ff6600; font-size: 14px; margin-bottom: 10px; text-transform: uppercase;">
                    Bulk Write Test
                </div>
                <div class="sidebar-status" style="font-size: 11px; line-height: 1.4; margin-bottom: 8px;">
                    Replaces a block of cells just west of the structure with
                    solid dirt via CellMap.setCells (frame-budgeted bulk write).
                </div>
                <button id="btn-set-cells-bulk" class="sidebar-button">Set Cells Bulk</button>
            </div>

            <div id="render-stats" class="sidebar-section" style="display: none;">
                <h3 style="color: #ff6600; margin: 10px 0;">Render Stats</h3>
                <div id="stats-display" class="sidebar-status"></div>
            </div>
        </div>
    `;
});

/**
 * Register UI binding for back button
 */
Omosuen.registerBinding('backToMenuFromCellmap', async (event) => {
    console.log('[CellMap Test] Returning to main menu...');
    await Omosuen.switchScene('main-menu');
});

/**
 * Camera control constants
 */
const PAN_SENSITIVITY = 1.0;   // Pixels of camera movement per pixel of mouse movement
const ZOOM_ACCELERATION = 0.003; // How much each scroll tick adds to zoom velocity
const ZOOM_ENTROPY = 10.75;       // Rate at which zoom velocity decays toward zero per frame
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 3.0;

// ── Frustum debug controls ──────────────────────────────────────────────────
// Live-tunable knobs for diagnosing the render-distance/view-frustum cull
// (see render-cell-maps.ts). Each slider mutates the cell-map's own public
// properties directly -- no polling needed, the render loop reads them fresh
// every frame.
function getCellMap() {
    const scene = Omosuen.getActiveScene();
    if (!scene) return null;
    return scene.getComponentByType('cell-map', true);
}
function setFrustumDebug(fn) {
    const cellMap = getCellMap();
    if (cellMap) fn(cellMap);
}

const FRUSTUM_SLIDERS = [
    { id: 'render-distance-x', label: 'Render Distance X', min: 0, max: 10, step: 1, value: 1,
      apply: (v) => setFrustumDebug((cm) => { cm.renderDistance = { ...cm.renderDistance, x: v }; }), fmt: (v) => v.toFixed(0) },
    { id: 'render-distance-y', label: 'Render Distance Y', min: 0, max: 10, step: 1, value: 1,
      apply: (v) => setFrustumDebug((cm) => { cm.renderDistance = { ...cm.renderDistance, y: v }; }), fmt: (v) => v.toFixed(0) },
    { id: 'render-distance-z', label: 'Render Distance Z', min: 0, max: 10, step: 1, value: 1,
      apply: (v) => setFrustumDebug((cm) => { cm.renderDistance = { ...cm.renderDistance, z: v }; }), fmt: (v) => v.toFixed(0) },
    { id: 'max-terrain-load-dimensions-x', label: 'Max Terrain Load Dimensions X', min: 0, max: 8000, step: 100, value: 512,
      apply: (v) => setFrustumDebug((cm) => { cm.maxTerrainLoadDimensions = { ...cm.maxTerrainLoadDimensions, x: v }; }), fmt: (v) => v.toFixed(0) },
    { id: 'max-terrain-load-dimensions-y', label: 'Max Terrain Load Dimensions Y', min: 0, max: 8000, step: 100, value: 512,
      apply: (v) => setFrustumDebug((cm) => { cm.maxTerrainLoadDimensions = { ...cm.maxTerrainLoadDimensions, y: v }; }), fmt: (v) => v.toFixed(0) },
    { id: 'max-terrain-load-dimensions-z', label: 'Max Terrain Load Dimensions Z', min: 0, max: 8000, step: 100, value: 512,
      apply: (v) => setFrustumDebug((cm) => { cm.maxTerrainLoadDimensions = { ...cm.maxTerrainLoadDimensions, z: v }; }), fmt: (v) => v.toFixed(0) },
    { id: 'frustum-padding-x', label: 'Frustum Padding X', min: 0, max: 3000, step: 50, value: 0,
      apply: (v) => setFrustumDebug((cm) => { cm.frustumPadding = { ...cm.frustumPadding, x: v }; }), fmt: (v) => v.toFixed(0) },
    { id: 'frustum-padding-y', label: 'Frustum Padding Y', min: 0, max: 3000, step: 50, value: 0,
      apply: (v) => setFrustumDebug((cm) => { cm.frustumPadding = { ...cm.frustumPadding, y: v }; }), fmt: (v) => v.toFixed(0) },
    { id: 'frustum-padding-z', label: 'Frustum Padding Z', min: 0, max: 3000, step: 50, value: 0,
      apply: (v) => setFrustumDebug((cm) => { cm.frustumPadding = { ...cm.frustumPadding, z: v }; }), fmt: (v) => v.toFixed(0) },
];

// One 'input' handler per slider (reads value → writes the cell-map property).
FRUSTUM_SLIDERS.forEach((s) => {
    Omosuen.registerBinding(`set_${s.id}`, (event) => {
        const v = parseFloat(event.currentTarget.value);
        s.apply(v);
        const label = document.getElementById(`${s.id}-value`);
        if (label) label.textContent = s.fmt(v);
    });
});

// ── Bulk-write test (CellMap.setCells) ──────────────────────────────────────
// A block of solid dirt just west of the hand-authored structure (x=0..4,
// z=5..14 matches the structure's own z-span, y=2..9 matches its wall
// height) -- flat, untouched ground before this runs. Exercises the
// frame-budgeted setCells path (see
// .omosuen_requests/007-generative-cell-map-chunk-refresh.md) with a batch
// large enough (400 cells) to visibly stream in over a few frames rather
// than resolve in one, same as a real bulk-terraform tool would.
const DIRT_CELL = {
    materialIndex: 1, // dirtMaterial -- see the `materials` array below
    shapeIndex: 1,    // default cube
    emissionIntensity: 0,
    visible: true,
};
const BULK_WRITE_BOUNDS = { x0: 0, x1: 4, y0: 2, y1: 9, z0: 5, z1: 14 };

Omosuen.registerBinding('setCellsBulk', async (event) => {
    const cellMap = getCellMap();
    if (!cellMap) return;

    const entries = [];
    for (let x = BULK_WRITE_BOUNDS.x0; x <= BULK_WRITE_BOUNDS.x1; x++) {
        for (let y = BULK_WRITE_BOUNDS.y0; y <= BULK_WRITE_BOUNDS.y1; y++) {
            for (let z = BULK_WRITE_BOUNDS.z0; z <= BULK_WRITE_BOUNDS.z1; z++) {
                entries.push({ x, y, z, data: DIRT_CELL });
            }
        }
    }

    const btn = event.currentTarget;
    const originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = `Writing ${entries.length} cells...`;
    console.log(`[CellMap Test] setCells: writing ${entries.length} dirt cells near the structure...`);

    await cellMap.setCells(entries);

    console.log('[CellMap Test] setCells complete.');
    btn.disabled = false;
    btn.textContent = originalLabel;
});

/**
 * Converts ImageData to a displayable Image element
 */
function imageDataToImage(imageData) {
    const canvas = document.createElement('canvas');
    canvas.width = imageData.width;
    canvas.height = imageData.height;

    const ctx = canvas.getContext('2d');
    ctx.putImageData(imageData, 0, 0);

    const img = document.createElement('img');
    img.src = canvas.toDataURL('image/png');
    img.style.border = '2px solid #ff6600';
    img.style.imageRendering = 'pixelated';
    img.style.maxWidth = '220px';
    img.style.height = 'auto';

    return img;
}

/**
 * Displays the compiled atlas images
 */
function displayCompiledAtlas() {
    console.log('[CellMap Test] Displaying compiled atlas...');

    const scene = Omosuen.getActiveScene();
    if (!scene) {
        console.warn('[CellMap Test] No active scene for atlas display');
        return;
    }

    const atlasManager = scene.getComponentByType('atlas-manager', true);
    if (!atlasManager) {
        console.warn('[CellMap Test] No atlas manager found');
        return;
    }

    const atlasCount = atlasManager.getAtlasCount();
    console.log(`[CellMap Test] Found ${atlasCount} compiled atlases`);

    const container = document.getElementById('atlas-image-container');
    if (!container) return;

    container.innerHTML = '';

    for (let i = 0; i < atlasCount; i++) {
        const atlas = atlasManager.getAtlas(i);
        if (atlas) {
            const wrapper = document.createElement('div');
            wrapper.style.marginBottom = '10px';

            const label = document.createElement('div');
            label.textContent = `Atlas ${i} (${atlas.width}x${atlas.height})`;
            label.style.color = '#ff6600';
            label.style.marginBottom = '5px';
            label.style.fontSize = '12px';

            const img = imageDataToImage(atlas);

            wrapper.appendChild(label);
            wrapper.appendChild(img);
            container.appendChild(wrapper);

            console.log(`[CellMap Test] Displayed atlas ${i}: ${atlas.width}x${atlas.height}`);
        }
    }

    // Show the atlas display section
    const atlasDisplay = document.getElementById('atlas-display');
    if (atlasDisplay) atlasDisplay.style.display = 'block';
}

/**
 * Updates camera status display
 */
function updateCameraStatus() {
    const scene = Omosuen.getActiveScene();
    if (!scene) return;

    const cameraNexus = scene.getComponentByName('Camera Nexus', true);
    if (!cameraNexus) return;

    const cameraTransform = cameraNexus.getComponentByType('transform', false);
    const camera = cameraNexus.getComponentByType('camera', false);

    if (cameraTransform && camera) {
        const statusEl = document.getElementById('camera-status');
        if (statusEl) {
            statusEl.innerHTML = `Position: (${Math.round(cameraTransform.position.x)}, ${Math.round(cameraTransform.position.z)})<br>Zoom: ${camera.zoom.toFixed(2)}x<br>Orbit: ${camera.orbitYaw.toFixed(0)}°, Tilt: ${camera.axonometricAngle.toFixed(0)}°`;
        }
    }
}

/**
 * Updates map statistics display
 */
function updateMapStats() {
    const scene = Omosuen.getActiveScene();
    if (!scene) return;

    const cellMap = scene.getComponentByType('cell-map', true);
    if (!cellMap) return;

    const statsEl = document.getElementById('map-stats');
    if (statsEl) {
        const mapSize = cellMap.mapSize;
        const cellSize = cellMap.cellSize;
        const totalCells = mapSize.x * mapSize.y * mapSize.z;

        // Count visible cells
        let visibleCells = 0;
        cellMap.packedData.forEach((packedValue) => {
            const cellData = Omosuen.unpackCell(packedValue);
            if (cellData.visible && cellData.shapeIndex !== 0) {
                visibleCells++;
            }
        });

        statsEl.innerHTML = `
            Map Size: ${mapSize.x}×${mapSize.z}×${mapSize.y}<br>
            Cell Size: ${cellSize.x}×${cellSize.z}×${cellSize.y}px<br>
            Total Cells: ${totalCells}<br>
            Visible Cells: ${visibleCells}<br>
            Materials: ${cellMap.materials.length}
        `;
    }
}

/**
 * Updates initialization status display
 */
function updateInitStatus(message) {
    const statusEl = document.getElementById('init-status');
    if (statusEl) {
        statusEl.textContent = message;
    }
}

/**
 * Polls initialization progress and updates UI
 */
let pollIntervalId = null;

function pollInitializationProgress() {
    const queueLength = Omosuen.getInitQueueLength();
    const queueSize = Omosuen.getInitQueueSize();

    // If queueLength is -1, initialization hasn't started or is complete
    if (queueLength === -1) {
        // Check if scene is active and initialization is done
        const scene = Omosuen.getActiveScene();
        if (scene) {
            // Initialization is complete
            updateInitStatus('✓ Initialization complete!');

            // Display compiled atlas for visual verification
            displayCompiledAtlas();

            updateMapStats();
            updateCameraStatus();

            // Show info panels
            const mapInfo = document.getElementById('map-info');
            const controls = document.getElementById('controls');
            const renderStats = document.getElementById('render-stats');
            if (mapInfo) mapInfo.style.display = 'block';
            if (controls) controls.style.display = 'block';
            if (renderStats) renderStats.style.display = 'block';

            console.log('[CellMap Test] Initialization complete');

            // Stop polling
            if (pollIntervalId) {
                clearInterval(pollIntervalId);
                pollIntervalId = null;
            }
            return;
        } else {
            updateInitStatus('Waiting for scene...');
        }
    } else {
        // Initialization in progress
        const completed = queueLength - queueSize;
        updateInitStatus(`Initializing ${completed} / ${queueLength} components...`);
    }
}

/**
 * Start polling automatically after scene loads
 */
setTimeout(() => {
    // Start polling if not already running
    if (!pollIntervalId) {
        pollIntervalId = setInterval(pollInitializationProgress, 100);
        // Call immediately to show initial status
        pollInitializationProgress();
    }
}, 500); // Wait 500ms for UI to be ready

const LAVA_MATERIAL_INDEX = 4;
const WATER_MATERIAL_INDEX = 5;
const WATER_SHAPE_INDEX = 6;
// water_surface.png: a 5x4 grid of 128x128 frames, built by
// assets/Caustic/make_water_sheet.py to loop at this rate.
const WATER_FRAME_COUNT = 20;
const WATER_FRAME_MS = 140;

/**
 * Generates a 2-cell-deep ground (pure dirt at y=0, grass-cap surface at y=1) with
 * a hollow dirt structure in the center sitting on the surface.
 * Ground: 2 cells deep (pure dirt material 1 at y=0, grass-cap material 0 at y=1).
 *   Split by x for an A/B of the same cap material: x < width/2 uses the UV cube
 *   (shape 5, crisp per-face) and x >= width/2 uses the default cube (shape 1,
 *   triplanar + smoothing, as Colony Forever does — the "smear" path). The map edge
 *   exposes the cap side faces (grass band on top, dirt below) over a pure-dirt
 *   bottom row, with a checkable dirt→dirt seam between the two layers.
 * Structure: 10x10 footprint (x=5..14, z=5..14), walls y=2..10, topped with a
 * stepped gable roof (ridge along X) built from custom ramp meshes. Everything is
 * raised one cell vs. the old 1-deep ground.
 * Doorway: 4-cell-wide, 4-cell-tall opening on the +X face (x=14, z=8..11, y=2..5).
 * Returns both materialMap and shapeMap. Shape indices: 0=air, 1=cube,
 *   2=rampSW, 3=rampNE, 4=halfCube (NE side non-covering), 5=UV cube,
 *   6=water slab (half height, covers no neighbor face). Material
 *   indices: 0=grass-cap (UV), 1=dirt, 2=grass-cap crisp cube (per-side demo),
 *   3=hard dirt (door frame), 4=lava (full 4-channel test, interior floor near
 *   the back wall), 5=water (animated moat). Materials 2, 3, 4, and 5 use a
 *   smoothness override of 0.
 * Moat: a 2-cell-wide ring of water at x/z = 1..2 and 17..18, replacing the
 *   y=1 surface cell, so it sits outside the walkers' patrol loop (x/z = 3, 16).
 *   A 2-cell-wide land bridge is left in front of the doorway.
 */
function generateStructureMap(width, depth, maxHeight) {
    const materialMap = new Omosuen.Array3D(
        new Omosuen.Vector3D(width, maxHeight, depth),
        0 // Default to material 0 (grass-cap)
    );

    const shapeMap = new Omosuen.Array3D(
        new Omosuen.Vector3D(width, maxHeight, depth),
        0 // Default to 0 (air/empty)
    );

    // 2-deep ground: pure dirt at y=0, grass-cap surface at y=1. The ground is split
    // so the map edge compares the two texturing paths for the SAME cap material:
    //   x <  width/2 → UV cube (shape 5): crisp per-face frames (the fix).
    //   x >= width/2 → default cube (shape 1): triplanar + smoothing — exactly how
    //                  Colony Forever builds terrain, and where the cap "smears".
    const half = Math.floor(width / 2);
    for (let x = 0; x < width; x++) {
        const groundShape = x < half ? 5 : 1;
        for (let z = 0; z < depth; z++) {
            shapeMap.set(new Omosuen.Vector3D(x, 0, z), groundShape);
            materialMap.set(new Omosuen.Vector3D(x, 0, z), 1); // pure dirt (bottom row)
            shapeMap.set(new Omosuen.Vector3D(x, 1, z), groundShape);
            // materialMap defaults to 0 (grass-cap surface)
        }
    }

    // Structure bounds (raised 1 cell so it sits on the y=1 grass-cap surface)
    const SX0 = 5, SX1 = 14; // x range (inclusive)
    const SZ0 = 5, SZ1 = 14; // z range (inclusive)
    const WALL_TOP = 10;     // walls from y=2 to y=10
    const ROOF_Y = 11;       // roof at y=11

    // Doorway on +X face (x=14): z=8..11, y=2..5
    const DOOR_Z0 = 8, DOOR_Z1 = 11;
    const DOOR_Y_TOP = 5;

    // Build walls (perimeter cells from y=2 to WALL_TOP)
    for (let y = 2; y <= WALL_TOP; y++) {
        for (let x = SX0; x <= SX1; x++) {
            for (let z = SZ0; z <= SZ1; z++) {
                // Only perimeter cells are walls
                const isPerimeter = (x === SX0 || x === SX1 || z === SZ0 || z === SZ1);
                if (!isPerimeter) continue;

                // Check doorway opening: +X face, within doorway z-range and y-range
                if (x === SX1 && z >= DOOR_Z0 && z <= DOOR_Z1 && y <= DOOR_Y_TOP) {
                    continue; // Leave as air (doorway)
                }

                shapeMap.set(new Omosuen.Vector3D(x, y, z), 1);
                materialMap.set(new Omosuen.Vector3D(x, y, z), 1); // dirt
            }
        }
    }

    // Stepped gable roof: the ridge runs along X, centered between z=9 and z=10.
    // Each Z-row steps up one level toward the ridge and is capped by a custom
    // ramp cell (shapeIndex 2 = rampSW on the +Z/south-west half, 3 = rampNE on
    // the -Z/north-east half). Solid dirt cubes fill beneath each ramp so the
    // gable reads as a solid mass and the two slopes meet at the ridge.
    const RIDGE_Y = 15;
    for (let x = SX0; x <= SX1; x++) {
        for (let z = SZ0; z <= SZ1; z++) {
            const distFromRidge = z >= 10 ? z - 10 : 9 - z; // 0 at ridge, 4 at eaves
            const baseY = RIDGE_Y - distFromRidge;
            const rampShape = z >= 10 ? 2 : 3; // 2 = rampSW (+Z), 3 = rampNE (-Z)

            // Supporting cubes from the roof base up to just below the ramp.
            for (let y = ROOF_Y; y < baseY; y++) {
                shapeMap.set(new Omosuen.Vector3D(x, y, z), 1);
                materialMap.set(new Omosuen.Vector3D(x, y, z), 1); // dirt
            }
            // Ramp cell on top (custom shape, dirt material).
            shapeMap.set(new Omosuen.Vector3D(x, baseY, z), rampShape);
            materialMap.set(new Omosuen.Vector3D(x, baseY, z), 1); // dirt
        }
    }

    // Special demo cell: inside the building, one level above the ground surface,
    // just behind the doorway so it is visible through the opening. Material 2 =
    // grass-cap sides + grass top, with a smoothness override of 0 (renders as a
    // crisp cube even though the map smooths everything else).
    const special = new Omosuen.Vector3D(13, 2, 9);
    shapeMap.set(special, 1);
    materialMap.set(special, 2);

    // Door frame: the wall cells ringing the +X doorway opening get material 3
    // (hard dirt, smoothness override 0). The opening stays crisp and the smooth
    // walls around it snap to these harder cells' square corners (no seams).
    for (let y = 2; y <= DOOR_Y_TOP + 1; y++) {
        for (let z = DOOR_Z0 - 1; z <= DOOR_Z1 + 1; z++) {
            const isHole = z >= DOOR_Z0 && z <= DOOR_Z1 && y <= DOOR_Y_TOP;
            if (isHole) continue;
            const cell = new Omosuen.Vector3D(SX1, y, z);
            if (shapeMap.get(cell) === 1) {
                materialMap.set(cell, 3); // hard dirt around the opening
            }
        }
    }

    // A line of half-height grass cells (shapeIndex 4) on the ground directly to
    // the south-west (+Z) of the SW building wall (z = SZ1). Their north-east (-Z)
    // face is non-covering, so the wall directly behind them stays fully visible
    // (not culled by these half cells).
    const HALF_Z = SZ1 + 1; // z = 15, just outside the SW wall
    for (let x = SX0; x <= SX1; x++) {
        shapeMap.set(new Omosuen.Vector3D(x, 2, HALF_Z), 4); // half-height cube (on the surface)
        materialMap.set(new Omosuen.Vector3D(x, 2, HALF_Z), 0); // grass-cap
    }

    // Lava floor patch: interior floor cells (y=1, the same surface the building
    // sits on) along the back wall (-X face, opposite the +X doorway). A 2-cell-deep
    // band just inside x=SX0, spanning the full interior z range. Shape is left as
    // whatever the ground loop above already set (UV cube for x < half) — only the
    // material re-skins it to lava.
    const LAVA_X0 = SX0 + 1;
    const LAVA_X1 = SX0 + 2;
    const INTERIOR_Z0 = SZ0 + 1;
    const INTERIOR_Z1 = SZ1 - 1;
    for (let x = LAVA_X0; x <= LAVA_X1; x++) {
        for (let z = INTERIOR_Z0; z <= INTERIOR_Z1; z++) {
            materialMap.set(new Omosuen.Vector3D(x, 1, z), LAVA_MATERIAL_INDEX);
        }
    }

    // Moat: a 2-cell-wide ring of water around the structure, outside the
    // walkers' patrol loop. Each water cell replaces the y=1 surface cell with a
    // half-height slab, so the water sits below the banks. A land bridge is left
    // on the +X side, in line with the doorway.
    const MOAT_INNER = 1, MOAT_OUTER = 18, MOAT_WIDTH = 2;
    const BRIDGE_Z0 = 9, BRIDGE_Z1 = 10;
    for (let x = MOAT_INNER; x <= MOAT_OUTER; x++) {
        for (let z = MOAT_INNER; z <= MOAT_OUTER; z++) {
            const inRing =
                x < MOAT_INNER + MOAT_WIDTH || x > MOAT_OUTER - MOAT_WIDTH ||
                z < MOAT_INNER + MOAT_WIDTH || z > MOAT_OUTER - MOAT_WIDTH;
            if (!inRing) continue;
            const isBridge = x > MOAT_OUTER - MOAT_WIDTH && z >= BRIDGE_Z0 && z <= BRIDGE_Z1;
            if (isBridge) continue;
            const cell = new Omosuen.Vector3D(x, 1, z);
            shapeMap.set(cell, WATER_SHAPE_INDEX);
            materialMap.set(cell, WATER_MATERIAL_INDEX);
        }
    }

    return { materialMap, shapeMap };
}

/**
 * Simple deterministic terrain: rolling hills via sine of distance from the world
 * origin. Must stay a pure function of (x,z) -- see ChunkGenerator's purity
 * contract (a chunk has to regenerate identically after being evicted/reloaded).
 */
function terrainSurfaceY(x, z) {
    const dist = Math.sqrt(x * x + z * z);
    return Math.round(2 + 3 * Math.sin(dist / 6));
}

/**
 * Create and export the cell-map test scene
 */
export async function createScene() {
    console.log('[CellMap Test] Creating scene...');

    // Create root nexus
    const scene = await Omosuen.newComponent('nexus', {
        name: 'CellMap Test Scene',
    });

    // Perf profiler HUD (backtick to toggle) — stress-test verification for the
    // perf-monitor plugin against this scene's many sprites/timers/lights.
    await Omosuen.newComponent('perf-monitor', { name: 'PerfMonitor' }, scene);

    // 1. Create AtlasManager (global singleton with built-in image loading)
    // atlasSize bumped to 4096: the lava material's 4 channel textures are each
    // a full 2048x2048 image, which (plus padding) can't fit in a 2048 atlas page.
    const atlasManager = await Omosuen.newComponent('atlas-manager', {
        name: 'AtlasManager',
        config: {
            atlasSize: 4096,
            maxAtlases: 4,
            padding: 1,
        },
    }, scene);
    console.log('[CellMap Test] AtlasManager created');
    // Sprite TextureMaps - same frame map as sprite-test.js
    const objectsFrameMap = [
        new Omosuen.Vector4D(0, 0, 16, 32),    // Frame 0: Tree (16x32)
        new Omosuen.Vector4D(16, 0, 16, 16),   // Frame 1
        new Omosuen.Vector4D(32, 0, 16, 16),   // Frame 2
        new Omosuen.Vector4D(48, 0, 16, 16),   // Frame 3
        new Omosuen.Vector4D(64, 0, 16, 16),   // Frame 4
        new Omosuen.Vector4D(80, 0, 16, 16),   // Frame 5
        new Omosuen.Vector4D(16, 16, 16, 16),  // Frame 6
        new Omosuen.Vector4D(32, 16, 16, 16),  // Frame 7
        new Omosuen.Vector4D(48, 16, 16, 16),  // Frame 8
        new Omosuen.Vector4D(64, 16, 16, 16),  // Frame 9
        new Omosuen.Vector4D(80, 16, 16, 16),  // Frame 10
        new Omosuen.Vector4D(0, 32, 16, 16),   // Frame 11: Walk Down 1
        new Omosuen.Vector4D(16, 32, 16, 16),  // Frame 12: Walk Down 2
        new Omosuen.Vector4D(32, 32, 16, 16),  // Frame 13: Walk Left 1
        new Omosuen.Vector4D(48, 32, 16, 16),  // Frame 14: Walk Left 2
        new Omosuen.Vector4D(64, 32, 16, 16),  // Frame 15: Walk Right 1
        new Omosuen.Vector4D(80, 32, 16, 16),  // Frame 16: Walk Right 2
        new Omosuen.Vector4D(0, 48, 16, 16),   // Frame 17: Walk Up 1
        new Omosuen.Vector4D(16, 48, 16, 16),  // Frame 18: Walk Up 2
        new Omosuen.Vector4D(32, 48, 16, 16),  // Frame 19
        new Omosuen.Vector4D(48, 48, 16, 16),  // Frame 20
        new Omosuen.Vector4D(64, 48, 16, 16),  // Frame 21
    ];
    // 2. Create TextureMaps for terrain tiles and sprite textures
    // Auto-registers with atlas manager and auto-loads images
    // 16x16 tile sheet (25x25 grid, 625 frames) — same file Colony Forever uses.
    // Terrain swatches (row 21, matching Colony Forever): DIRT=533, GRASS=534, CAP=535.
    await Promise.all([
        Omosuen.newComponent('texture-map', {
            textureMapKey: 'tiles',
            name: '16x16 Tiles',
            filePath: './assets/16x16_tiles.png',
            imageType: {
                cellSize: new Omosuen.Vector2D(16, 16),
                gridSize: new Omosuen.Vector2D(25, 25),
            },
            atlasManager, // Auto-registers with atlas manager
        }, scene),
        Omosuen.newComponent('texture-map', {
            textureMapKey: 'objects',
            name: 'Objects Tileset',
            filePath: './assets/objects.png',
            imageType: objectsFrameMap,
            atlasManager,
        }, scene),
        Omosuen.newComponent('texture-map', {
            textureMapKey: 'objects-normal',
            name: 'Objects Normal Map',
            filePath: './assets/objects_n.png',
            imageType: objectsFrameMap,
            atlasManager,
        }, scene),
        // Lava material — full 4-channel test (albedo/normal/emission/material),
        // each a single 2048x2048 image (no grid).
        Omosuen.newComponent('texture-map', {
            textureMapKey: 'lava-albedo',
            name: 'Lava Albedo',
            filePath: './assets/hr_mats/lava_albedo.png',
            imageType: {
                cellSize: new Omosuen.Vector2D(2048, 2048),
                gridSize: new Omosuen.Vector2D(1, 1),
                cellCount: 1,
            },
            atlasManager,
        }, scene),
        Omosuen.newComponent('texture-map', {
            textureMapKey: 'lava-normal',
            name: 'Lava Normal',
            filePath: './assets/hr_mats/lava_normal.png',
            imageType: {
                cellSize: new Omosuen.Vector2D(2048, 2048),
                gridSize: new Omosuen.Vector2D(1, 1),
                cellCount: 1,
            },
            atlasManager,
        }, scene),
        Omosuen.newComponent('texture-map', {
            textureMapKey: 'lava-emission',
            name: 'Lava Emission',
            filePath: './assets/hr_mats/lava_emission.png',
            imageType: {
                cellSize: new Omosuen.Vector2D(2048, 2048),
                gridSize: new Omosuen.Vector2D(1, 1),
                cellCount: 1,
            },
            atlasManager,
        }, scene),
        Omosuen.newComponent('texture-map', {
            textureMapKey: 'lava-material',
            name: 'Lava Material',
            filePath: './assets/hr_mats/lava_material.png',
            imageType: {
                cellSize: new Omosuen.Vector2D(2048, 2048),
                gridSize: new Omosuen.Vector2D(1, 1),
                cellCount: 1,
            },
            atlasManager,
        }, scene),
        // Fire sprite sheet — single row of 8 frames, 32x48 each. Same texture
        // key is used for both the albedo and emission channels (self-lit flame).
        Omosuen.newComponent('texture-map', {
            textureMapKey: 'fire',
            name: 'Fire Sprite Sheet',
            filePath: './assets/fire.png',
            imageType: {
                cellSize: new Omosuen.Vector2D(32, 48),
                gridSize: new Omosuen.Vector2D(8, 1),
                cellCount: 8,
            },
            atlasManager,
        }, scene),
        // Animated water surface — 5x4 grid of seamless 128x128 frames, stepped
        // through as the moat material's albedoFrame.
        Omosuen.newComponent('texture-map', {
            textureMapKey: 'water',
            name: 'Water Surface Sheet',
            filePath: './assets/water_surface.png',
            imageType: {
                cellSize: new Omosuen.Vector2D(128, 128),
                gridSize: new Omosuen.Vector2D(5, 4),
                cellCount: WATER_FRAME_COUNT,
            },
            atlasManager,
        }, scene),
    ])

    // 3. Create Viewport, filling its parent container (document.body) and
    // resizing as that container resizes. Initial width/height match the
    // window so there's no flash before the first autoResize pass; the CSS
    // percentages below are what actually keep it in sync afterward — the
    // viewport's own per-frame autoResize check (Viewport.update) detects
    // the resulting canvas.clientWidth/clientHeight change and calls resize().
    const viewport = await Omosuen.newComponent('viewport', {
        name: 'CellMap Viewport',
        width: window.innerWidth,
        height: window.innerHeight,
        offsetX: 0,
        offsetY: 0,
        backgroundColor: new Omosuen.Vector4D(0.05, 0.05, 0.1, 1.0), // Dark blue background
    }, scene);
    viewport.container.style.left = '0';
    viewport.container.style.top = '0';
    viewport.container.style.width = '100%';
    viewport.container.style.height = '100%';
    viewport.canvas.style.width = '100%';
    viewport.canvas.style.height = '100%';

    // 4. Create Camera Nexus with Transform and Camera
    const cameraNexus = await Omosuen.newComponent('nexus', {
        name: 'Camera Nexus',
    }, scene);

    // Camera transform (centered on the hand-authored structure)
    // Standard isometric projection (top-down, 30-degree angles)
    await Omosuen.newComponent('transform', {
        mobility: 'dynamic',
        name: 'Camera Transform',
        position: new Omosuen.Vector3D(320, 80, 320), // centered on the hand-authored structure
        rotation: new Omosuen.Vector3D(0, 0, 0),
        scale: new Omosuen.Vector3D(1, 1, 1),
    }, cameraNexus)
    // Camera component with zoom to fit plane in view
    const camera = await Omosuen.newComponent('camera', {
        name: 'Main Camera',
        viewportRef: 'CellMap Viewport',
        zoom: 0.5, // Zoom out to see full 20x20 plane
        axonometricAngle: 30, // 30-degree isometric projection
        pixelScale: 2,
    }, cameraNexus)

    console.log('[CellMap Test] Camera created');

    // Viewport fills the window and resizes with it (see viewport creation above).
    // Re-sync the camera's offscreen framebuffer to match on every window resize —
    // otherwise it stays pinned to the size it was last computed at and the image
    // stretches/squashes to fill the new canvas dimensions instead of staying pixel-perfect.
    // Viewport.width/height only update via the per-frame autoResize check in the
    // engine's render loop, which hasn't necessarily run yet by the time this event
    // fires — so resize the viewport explicitly first (from the canvas's already-
    // current CSS size) before camera.resize() reads it, rather than racing the frame.
    window.addEventListener('resize', () => {
        viewport.resize(viewport.canvas.clientWidth, viewport.canvas.clientHeight);
        camera.resize();
    });

    // Arrow keys = orbit yaw / tilt. WASD already drives the indoor player-character
    // (below), so camera orbit/tilt use a separate key group here rather than W/S.
    window.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowLeft') camera.orbitBy(-15);
        else if (e.key === 'ArrowRight') camera.orbitBy(15);
        else if (e.key === 'ArrowUp') camera.axonometricAngle = Math.min(90, camera.axonometricAngle + 5);
        else if (e.key === 'ArrowDown') camera.axonometricAngle = Math.max(0, camera.axonometricAngle - 5);
        else return;
        e.preventDefault(); // arrow keys default-scroll the page otherwise
        updateCameraStatus();
    });

    // 5. Create InputController for camera controls
    const inputController = await Omosuen.newComponent('input-controller', {
        name: 'Camera Input Controller',
        preventDefault: false, // Don't prevent default for scroll (page might need it)
    }, scene);

    // Track mouse state for middle-click panning
    let isPanning = false;
    let lastMouseX = 0;
    let lastMouseY = 0;

    // Zoom velocity state
    let zoomVelocity = 0;   // Current zoom velocity (decays to zero via entropy)
    let scrollActive = false; // True during frames where scroll events fired

    // Mouse pan: middle button + drag
    const onActions = [
        ['middleMouseDown', (event) => {
            isPanning = true;
            lastMouseX = event.clientX;
            lastMouseY = event.clientY;
        }],
        ['middleMouseUp', () => {
            isPanning = false;
        }],
        ['mouseMove', (event) => {
            if (!isPanning) return;

            // Calculate mouse delta
            const deltaX = event.clientX - lastMouseX;
            const deltaY = event.clientY - lastMouseY;

            // Update last position
            lastMouseX = event.clientX;
            lastMouseY = event.clientY;

            const zoom = Omosuen.getActiveScene().getComponentByType('camera', true).zoom

            // Pan camera (no inversion - camera moves opposite to create drag-to-pan effect)
            camera.pan(deltaX * -PAN_SENSITIVITY / zoom, deltaY * -PAN_SENSITIVITY / zoom);
            updateCameraStatus();
        }],
        // Mouse wheel: add to zoom velocity and set zoom target to cursor position
        ['mouseWheel', (event, deltaY) => {
            // deltaY > 0 = scroll down = zoom out (negative velocity)
            // deltaY < 0 = scroll up = zoom in (positive velocity)
            zoomVelocity += -deltaY * ZOOM_ACCELERATION;
            scrollActive = true;

            // Set zoom target to mouse position (viewport-local coordinates)
            const viewport = Omosuen.getActiveScene().getComponentByName('CellMap Viewport', true);
            if (viewport) {
                camera.setZoomTarget(
                    event.clientX - viewport.offsetX,
                    event.clientY - viewport.offsetY,
                );
            }
        }]
    ];
    onActions.forEach((a) => inputController.onAction(...a))

    // Bind input actions
    const bindActions = [
        {
            eventType: 'mousedown',
            button: 1, // Middle mouse button
            action: 'middleMouseDown',
        },

        {
            eventType: 'mouseup',
            button: 1, // Middle mouse button
            action: 'middleMouseUp',
        },

        {
            eventType: 'mousemove',
            action: 'mouseMove',
        },

        {
            eventType: 'wheel',
            action: 'mouseWheel',
        },

        // WASD movement bindings
        { eventType: 'keydown', key: 'w', action: 'moveUp' },
        { eventType: 'keydown', key: 'a', action: 'moveLeft' },
        { eventType: 'keydown', key: 's', action: 'moveDown' },
        { eventType: 'keydown', key: 'd', action: 'moveRight' },
    ];
    bindActions.forEach(inputController.bindAction);

    // Per-frame zoom velocity update loop
    // Applies zoom velocity each frame and decays it toward zero (entropy)
    let lastFrameTime = performance.now();

    function zoomUpdateLoop() {
        const now = performance.now();
        const dt = Math.min((now - lastFrameTime) / 1000, 0.1); // seconds, capped at 100ms
        lastFrameTime = now;

        if (zoomVelocity !== 0) {
            // Apply velocity to camera zoom
            const scene = Omosuen.getActiveScene();
            if (scene) {
                const cam = scene.getComponentByType('camera', true);
                if (cam) {
                    const newZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, cam.zoom + zoomVelocity * dt));
                    cam.setZoom(newZoom);
                    updateCameraStatus();
                }
            }

            // Entropy: decay velocity toward zero, but only when scroll is not active
            if (!scrollActive) {
                const decay = Math.sign(zoomVelocity) * ZOOM_ENTROPY * Math.abs(zoomVelocity) * dt;
                zoomVelocity -= decay;
                // Snap to zero to prevent infinite drift
                if (Math.abs(zoomVelocity) < 0.0001) {
                    zoomVelocity = 0;
                    camera.resetZoomTarget();
                }
            }
        }

        // Scroll flag is consumed each frame; wheel events set it again if still scrolling
        scrollActive = false;

        requestAnimationFrame(zoomUpdateLoop);
    }

    requestAnimationFrame(zoomUpdateLoop);

    console.log('[CellMap Test] InputController created with mouse pan and zoom');

    // ── Pan-stress test (dev-only benchmark, 'p' key) ───────────────────────────
    // Drives the camera at a sustained, fixed-high pan velocity for a fixed
    // duration, then auto-exports a perf snapshot -- a repeatable way to capture
    // cell-map's window-retarget/reassemble cost under sustained fast panning
    // without manually timing a drag-then-console-export by hand.
    const PAN_STRESS_SPEED = 2400;       // same units as camera.pan's args, per second
    const PAN_STRESS_DURATION_MS = 5000; // ~= profiler's 300-frame history at 60fps
    let panStressActive = false;

    function runPanStressTest() {
        if (panStressActive) return;
        panStressActive = true;
        console.log(`[CellMap Test] Pan stress test starting: ${PAN_STRESS_DURATION_MS}ms at ${PAN_STRESS_SPEED} units/sec...`);

        const startTime = performance.now();
        let lastTime = startTime;

        function step() {
            const now = performance.now();
            const dt = (now - lastTime) / 1000;
            lastTime = now;

            // Sustained diagonal pan -- crosses X and Z chunk boundaries repeatedly,
            // mirroring a fast drag-pan gesture (same offset convention as the
            // mouseMove handler above: screen-space-style, zoom-adjusted).
            camera.pan((-PAN_STRESS_SPEED * dt) / camera.zoom, (-PAN_STRESS_SPEED * dt) / camera.zoom);
            updateCameraStatus();

            if (now - startTime < PAN_STRESS_DURATION_MS) {
                requestAnimationFrame(step);
            } else {
                panStressActive = false;
                console.log('[CellMap Test] Pan stress test complete, exporting perf snapshot...');
                window.OmosuenPerfMonitor?.exportPerfSnapshot();
            }
        }
        requestAnimationFrame(step);
    }

    window.addEventListener('keydown', (e) => {
        if (e.key === 'p' || e.key === 'P') runPanStressTest();
    });

    // 6. Create Cell-Map with hollow structure
    const MAP_WIDTH = 20;   // 20 cells wide
    const MAP_DEPTH = 20;   // 20 cells deep
    const MAP_HEIGHT = 20;  // 20 layers tall
    const CELL_WIDTH = 32;  // Standard cell width
    const CELL_DEPTH = 32;  // Standard cell depth
    const CELL_HEIGHT = 16; // Standard cell height
    // Declared explicitly (matches the engine's own DEFAULT_CHUNK_SIZE, which
    // isn't part of the public API) so the generateChunk bulk generator below
    // can loop the same bounds the window actually requests per chunk.
    const CHUNK_WIDTH = 32;
    const CHUNK_HEIGHT = 32;
    const CHUNK_DEPTH = 20;

    // Generate flat ground with hollow dirt structure in center
    const { materialMap, shapeMap } = generateStructureMap(MAP_WIDTH, MAP_DEPTH, MAP_HEIGHT);
    console.log('[CellMap Test] Structure map generated: flat grass ground + 10x10 hollow dirt structure');

    // Tile frames into the 25x25 grid (frame = row*25 + col) — the SAME swatches
    // Colony Forever uses (src/sim/terrain/materials.ts), row 21: col 8 = dirt,
    // col 9 = grass, col 10 = grass-cap (dirt with a grass cap, for cliff sides).
    const DIRT_FRAME = 21 * 25 + 8;  // 533
    const GRASS_FRAME = 21 * 25 + 9; // 534
    const CAP_FRAME = 21 * 25 + 10;  // 535

    // Ground surface material (grass-cap): the asymmetric cap tile (grass on top,
    // dirt below) on the side faces, pure grass on the top face — exactly Colony
    // Forever's `grassTopDirt`: base = CAP on the sides, `sides.up` = GRASS on top.
    const groundTopMaterial = {
        albedoTextureKey: 'tiles',
        normalTextureKey: '',
        emissionTextureKey: '', // No emission
        materialTextureKey: '', // No material/PBR texture
        albedoFrame: CAP_FRAME,                       // grass-cap → side faces
        sides: { up: { albedoFrame: GRASS_FRAME } },  // pure grass → top face
    };

    // Pure dirt material (CF's DIRT). Used on the ground sub-layer and the building
    // walls; the dirt→dirt seam between the cap surface and this sub-layer is continuous.
    const dirtMaterial = {
        albedoTextureKey: 'tiles',
        normalTextureKey: '',
        emissionTextureKey: '',
        materialTextureKey: '',
        albedoFrame: DIRT_FRAME,
    }

    // Per-side demo material on a crisp default cube (smoothness 0): grass-cap sides,
    // grass top — the triplanar per-side path, alongside the UV-cube ground for
    // comparison. Same frames as groundTop, different shape/texturing path.
    const stoneGrassMaterial = {
        albedoTextureKey: 'tiles',
        normalTextureKey: '',
        emissionTextureKey: '',
        materialTextureKey: '',
        albedoFrame: CAP_FRAME,                       // grass-cap → south-east/south-west faces
        sides: { up: { albedoFrame: GRASS_FRAME } },  // grass → top face
        smoothness: 0,                                // crisp cube, ignores the map smoothing
    }

    // Dirt that does not smooth (smoothness override 0), used for the door frame.
    const dirtHardMaterial = {
        albedoTextureKey: 'tiles',
        normalTextureKey: '',
        emissionTextureKey: '',
        materialTextureKey: '',
        albedoFrame: DIRT_FRAME,
        smoothness: 0,
    }

    // Lava floor material — full 4-channel test (albedo/normal/emission/material).
    // Each texture is a single full-image frame (frame 0), so no per-side overrides
    // are needed. Smoothness 0 keeps the lava patch crisp against the surrounding
    // smoothed grass-cap floor (no blended/smeared seam).
    const lavaMaterial = {
        albedoTextureKey: 'lava-albedo',
        normalTextureKey: 'lava-normal',
        emissionTextureKey: 'lava-emission',
        materialTextureKey: 'lava-material',
        albedoFrame: 0,
        normalFrame: 0,
        emissionFrame: 0,
        materialFrame: 0,
        smoothness: 0,
    }

    // Moat water — albedo only. The frame is advanced by a timer further down;
    // the renderer reads it fresh every frame, so animating it needs no remesh.
    // Smoothness 0 keeps the surface flat and the banks square.
    const waterMaterial = {
        albedoTextureKey: 'water',
        normalTextureKey: '',
        emissionTextureKey: '',
        materialTextureKey: '',
        albedoFrame: 0,
        smoothness: 0,
    }

    // Custom roof meshes (triangular-prism wedges in -0.5..0.5 local space, scaled
    // by cellSize and offset to fill the cell footprint at render time). UVs are
    // unused (cells are triplanar-textured); winding is CCW so the outward face
    // normals survive back-face culling.
    //
    // rampSW: high ridge edge at z=-0.5, sloping down toward +Z (south-west).
    const rampSW = {
        vertices: new Float32Array([
            -0.5, -0.5, -0.5,  // 0 A bottom
             0.5, -0.5, -0.5,  // 1 B
             0.5, -0.5,  0.5,  // 2 C
            -0.5, -0.5,  0.5,  // 3 D
            -0.5,  0.5, -0.5,  // 4 E ridge edge (z=-0.5)
             0.5,  0.5, -0.5,  // 5 F
        ]),
        uvs: new Float32Array(0),
        indices: new Uint16Array([
            0, 1, 2, 0, 2, 3,   // bottom (-Y)
            0, 4, 5, 0, 5, 1,   // back (-Z, tall face)
            4, 3, 2, 4, 2, 5,   // slope (faces +Y/+Z)
            1, 5, 2,            // right (+X)
            0, 3, 4,            // left (-X)
        ]),
    };
    // rampNE: high ridge edge at z=+0.5, sloping down toward -Z (north-east).
    const rampNE = {
        vertices: new Float32Array([
            -0.5, -0.5, -0.5,  // 0 A bottom
             0.5, -0.5, -0.5,  // 1 B
             0.5, -0.5,  0.5,  // 2 C
            -0.5, -0.5,  0.5,  // 3 D
            -0.5,  0.5,  0.5,  // 4 G ridge edge (z=+0.5)
             0.5,  0.5,  0.5,  // 5 H
        ]),
        uvs: new Float32Array(0),
        indices: new Uint16Array([
            0, 1, 2, 0, 2, 3,   // bottom (-Y)
            3, 2, 5, 3, 5, 4,   // front (+Z, tall face)
            4, 5, 1, 4, 1, 0,   // slope (faces +Y/-Z)
            1, 5, 2,            // right (+X)
            0, 3, 4,            // left (-X)
        ]),
    };

    // halfCube: a box filling the lower half of the cell (y = -0.5 .. 0.0). Its
    // north-east (-Z) face is marked non-covering via faceCover.negZ = false, so a
    // wall cell directly to its NE still renders its full face (the half cell does
    // not occlude it). Triplanar-textured (grass), so no UVs.
    const halfCube = {
        vertices: new Float32Array([
            -0.5, -0.5, -0.5,  // 0 A bottom
             0.5, -0.5, -0.5,  // 1 B
             0.5, -0.5,  0.5,  // 2 C
            -0.5, -0.5,  0.5,  // 3 D
            -0.5,  0.0, -0.5,  // 4 E top (mid-height)
             0.5,  0.0, -0.5,  // 5 F
             0.5,  0.0,  0.5,  // 6 G
            -0.5,  0.0,  0.5,  // 7 H
        ]),
        uvs: new Float32Array(0),
        indices: new Uint16Array([
            4, 7, 6, 4, 6, 5,   // top (+Y)
            0, 1, 2, 0, 2, 3,   // bottom (-Y)
            3, 2, 6, 3, 6, 7,   // +Z (south-west)
            1, 0, 4, 1, 4, 5,   // -Z (north-east)
            1, 5, 6, 1, 6, 2,   // +X (south-east)
            0, 3, 7, 0, 7, 4,   // -X (north-west)
        ]),
        faceCover: { negZ: false }, // NE side does not occlude the neighbor wall
    };

    // waterSlab: the same lower-half box, but covering NO neighbor face. The
    // slab stops short of the cell top, so the banks beside it must keep their
    // side faces or the gap above the water would show through.
    const waterSlab = {
        ...halfCube,
        faceCover: { posX: false, negX: false, posY: false, posZ: false, negZ: false },
    };

    // Shared by generateCell (point queries) and generateChunk (bulk, below) so
    // the two can never drift apart. Returns undefined for air.
    const computeCellData = (x, y, z) => {
        if (x >= 0 && x < MAP_WIDTH && y >= 0 && y < MAP_HEIGHT && z >= 0 && z < MAP_DEPTH) {
            const coord = new Omosuen.Vector3D(x, y, z);
            const shapeIndex = shapeMap.get(coord); // 0=air, 1=cube, 2=rampSW, 3=rampNE, 4=halfCube, 5=UV cube
            if (shapeIndex === 0) return undefined; // air within the structure's own footprint
            return {
                materialIndex: materialMap.get(coord),
                shapeIndex,
                emissionIntensity: 0,
                visible: true,
            };
        }
        const surfaceY = terrainSurfaceY(x, z);
        if (y > surfaceY) return undefined; // air
        return {
            materialIndex: y === surfaceY ? 0 : 1, // grass-cap on top, dirt below
            shapeIndex: 1,
            emissionIntensity: 0,
            visible: true,
        };
    };
    const AIR_CELL = { materialIndex: 0, shapeIndex: 0, emissionIntensity: 0, visible: false };

    const cellMap = await Omosuen.newComponent('cell-map', {
        name: 'Terrain Structure',
        materials: [groundTopMaterial, dirtMaterial, stoneGrassMaterial, dirtHardMaterial, lavaMaterial, waterMaterial],
        // Index 0 (air) and 1 (default cube) are null so the builder auto-fills them.
        // Index 5 = uvCube(): a cube with per-face 0-1 UVs for crisp per-face frames.
        // Index 6 = waterSlab: the moat's half-height water surface.
        meshes: [null, null, rampSW, rampNE, halfCube, Omosuen.uvCube(), waterSlab],
        cellSize: new Omosuen.Vector3D(CELL_WIDTH, CELL_HEIGHT, CELL_DEPTH),
        chunkSize: new Omosuen.Vector3D(CHUNK_WIDTH, CHUNK_HEIGHT, CHUNK_DEPTH),
        // Generative path: the hand-authored structure below stays exactly where it was,
        // returned as fixed/predetermined data for coordinates inside its footprint;
        // everywhere else generates simple rolling terrain, unbounded in every direction.
        // windowRadius left at its default (3x3x3 chunks) so a modest camera pan is enough
        // to cross a chunk boundary and exercise the shift.
        generateCell: (x, y, z) => computeCellData(x, y, z),
        // Bulk variant -- preferred by CellWindow.baselineChunk() over looping
        // generateCell when both are supplied, avoiding per-cell JS call
        // overhead for every newly-exposed chunk (matters a lot once a chunk's
        // worth of cells, CHUNK_WIDTH*CHUNK_HEIGHT*CHUNK_DEPTH, gets generated
        // on every shift/resize). x-fastest/y/z-slowest order, matching
        // CellWindow's extractChunk/writeChunk.
        generateChunk: (cx, cy, cz) => {
            const cells = new Array(CHUNK_WIDTH * CHUNK_HEIGHT * CHUNK_DEPTH);
            let idx = 0;
            for (let lz = 0; lz < CHUNK_DEPTH; lz++) {
                const wz = cz * CHUNK_DEPTH + lz;
                for (let ly = 0; ly < CHUNK_HEIGHT; ly++) {
                    const wy = cy * CHUNK_HEIGHT + ly;
                    for (let lx = 0; lx < CHUNK_WIDTH; lx++) {
                        const wx = cx * CHUNK_WIDTH + lx;
                        cells[idx++] = computeCellData(wx, wy, wz) ?? AIR_CELL;
                    }
                }
            }
            return cells;
        },
        smoothing: 4,
        normalSmoothing: 0.75
        // emissionMap: default (no emission)
        // visibilityMap: default (all visible)
    }, scene);
    console.log('[CellMap Test] CellMap created with dimensions:', MAP_WIDTH, 'x', MAP_DEPTH, 'x', MAP_HEIGHT);

    // 6a. Animate the moat: step the water material's albedo frame on a timer.
    Omosuen.registerMethod('timer', 'advanceWaterFrame', () => {
        const water = cellMap.getMaterial(WATER_MATERIAL_INDEX);
        water.albedoFrame = (water.albedoFrame + 1) % WATER_FRAME_COUNT;
    });
    const waterTimer = await Omosuen.newComponent('timer', {
        name: 'Water Frame Timer',
        duration: WATER_FRAME_MS,
        repeat: true,
        events: ['advanceWaterFrame'],
    }, scene);
    waterTimer.start();

    // 6b. Create lighting components

    // Ambient light (soft yellow). Brightness is manually dialed via the number
    // keys (1-0) below rather than animated.
    const ambientNexus = await Omosuen.newComponent('nexus', {
        name: 'Ambient Light Nexus',
    }, scene);
    const ambientLight = await Omosuen.newComponent('light', {
        name: 'Ambient Light',
        lightType: 'ambient',
        color: new Omosuen.Vector3D(1.0, 0.95, 0.8),
        brightness: 0.3,
    }, ambientNexus);

    // Number-key ambient brightness control: 1 = 0.1 ... 9 = 0.9, 0 = 1.0
    // (evenly spaced in 0.1 increments across the full 1-0 row).
    const AMBIENT_BRIGHTNESS_BY_KEY = {
        '1': 0.1, '2': 0.2, '3': 0.3, '4': 0.4, '5': 0.5,
        '6': 0.6, '7': 0.7, '8': 0.8, '9': 0.9, '0': 1.0,
    };
    window.addEventListener('keydown', (e) => {
        const brightness = AMBIENT_BRIGHTNESS_BY_KEY[e.key];
        if (brightness === undefined) return;
        ambientLight.setBrightness(brightness);
        e.preventDefault();
    });

    // Point light (soft blue, center of map)
    const pointLightNexus = await Omosuen.newComponent('nexus', {
        name: 'Point Light Nexus',
    }, scene);
    await Omosuen.newComponent('transform', {
        mobility: 'dynamic',
        name: 'Point Light Transform',
        position: new Omosuen.Vector3D(320, 80, 320),
    }, pointLightNexus);
    await Omosuen.newComponent('light', {
        name: 'Point Light',
        lightType: 'point',
        color: new Omosuen.Vector3D(0.4, 0.6, 1.0),
        brightness: 0.8,
        radius: 300,
        hardness: 0.3,
    }, pointLightNexus);

    // Directional light (daylight blue, slow rotating via timer)
    const dirLightNexus = await Omosuen.newComponent('nexus', {
        name: 'Directional Light Nexus',
    }, scene);
    const dirLight = await Omosuen.newComponent('light', {
        name: 'Directional Light',
        lightType: 'directional',
        color: new Omosuen.Vector3D(0.7, 0.85, 1.0),
        brightness: 0.6,
        direction: new Omosuen.Vector3D(0.5, -0.7, 0.0),
    }, dirLightNexus);

    Omosuen.registerMethod('timer', 'rotateDirectionalLight', () => {
        const dir = dirLight.direction;
        const angle = 5 * Math.PI / 180;
        const cosA = Math.cos(angle);
        const sinA = Math.sin(angle);
        dirLight.setDirection(new Omosuen.Vector3D(
            dir.x * cosA - dir.z * sinA,
            dir.y,
            dir.x * sinA + dir.z * cosA,
        ));
    });

    const dirTimer = await Omosuen.newComponent('timer', {
        name: 'Direction Rotate Timer',
        duration: 1000,
        repeat: true,
        events: ['rotateDirectionalLight'],
    }, dirLightNexus);
    dirTimer.start();

    // Spot light (bright red, bottom-right corner)
    const spotLightNexus = await Omosuen.newComponent('nexus', {
        name: 'Spot Light Nexus',
    }, scene);
    await Omosuen.newComponent('transform', {
        mobility: 'dynamic',
        name: 'Spot Light Transform',
        position: new Omosuen.Vector3D(608, 60, 608),
    }, spotLightNexus);
    await Omosuen.newComponent('light', {
        name: 'Spot Light',
        lightType: 'spot',
        color: new Omosuen.Vector3D(1.0, 0.2, 0.1),
        brightness: 1.0,
        radius: 200,
        hardness: 0.5,
    }, spotLightNexus);

    console.log('[CellMap Test] Lighting components created');

    // 7. Create 3 character sprites for silhouette demo
    //    - 1 indoor (center of structure, always occluded by roof)
    //    - 2 outdoor walkers (patrol around the structure)

    const walkAnimations = [
        { name: 'walk-down', frames: [11, 12], frameTime: 200, loop: true },
        { name: 'walk-left', frames: [13, 14], frameTime: 200, loop: true },
        { name: 'walk-right', frames: [15, 16], frameTime: 200, loop: true },
        { name: 'walk-up', frames: [17, 18], frameTime: 200, loop: true },
    ];

    // Helper: create a sprite nexus with transform, sprite, and animation controller
    async function createCharacter(name, worldPos, showSilhouette, updateOverride) {
        const nexus = await Omosuen.newComponent('nexus', {
            name,
            updateOverride: updateOverride || undefined,
        }, scene);

        await Omosuen.newComponent('transform', {
            mobility: 'dynamic',
            name: `${name} Transform`,
            position: new Omosuen.Vector3D(worldPos.x, worldPos.y, worldPos.z),
        }, nexus);

        const sprite = await Omosuen.newComponent('sprite', {
            name: `${name} Sprite`,
            textureMapKeys: {
                albedo: 'objects',
                normal: 'objects-normal',
                material: '',
                emission: '',
            },
            frame: { albedo: 11, normal: 11, emission: 0, material: 0 },
            // Bottom-center anchor (16x16 frame): the feet land on the transform
            // position, so seating the transform on a cell's top face = standing on it.
            anchor: new Omosuen.Vector2D(8, 16),
            tint: new Omosuen.Vector4D(1, 1, 1, 1),
            opacity: 1.0,
            showSilhouette,
        }, nexus);

        const animator = await Omosuen.newComponent('animation-controller', {
            name: `${name} Animator`,
            spriteId: sprite.id,
            animations: walkAnimations,
        }, nexus);

        return { nexus, sprite, animator };
    }

    // Patrol path: rectangular loop around the structure (2 cells outside it, at
    // x=3,16 / z=3,16) on the grass-cap surface (cell y=1). cellToWorldCoordinates
    // returns each cell's top-face center; with the bottom-center anchor the walkers'
    // feet sit on the surface — no manual cellSize math.
    const SURFACE_Y = 1;
    const PATROL_WAYPOINTS = [
        cellMap.cellToWorldCoordinates(new Omosuen.Vector3D(3, SURFACE_Y, 3)),   // 0: north
        cellMap.cellToWorldCoordinates(new Omosuen.Vector3D(3, SURFACE_Y, 16)),  // 1: west
        cellMap.cellToWorldCoordinates(new Omosuen.Vector3D(16, SURFACE_Y, 16)), // 2: south
        cellMap.cellToWorldCoordinates(new Omosuen.Vector3D(16, SURFACE_Y, 3)),  // 3: east
    ];
    const PATROL_SPEED = 48; // units per second
    const ARRIVAL_THRESHOLD = 2; // snap to waypoint within this distance

    // Direction-to-animation mapping for isometric view:
    //   +X → walk-right, -X → walk-left, +Z → walk-down, -Z → walk-up
    function getWalkAnimName(dx, dz) {
        if (Math.abs(dx) > Math.abs(dz)) {
            return dx > 0 ? 'walk-right' : 'walk-left';
        }
        return dz > 0 ? 'walk-down' : 'walk-up';
    }

    // Register clockwise patrol around the structure
    function registerPatrol(methodName, startIndex) {
        let waypointIndex = startIndex;
        let currentAnim = '';

        Omosuen.registerMethod('nexus', methodName, (nexus, deltaTime) => {
            const transform = nexus.getComponentByType('transform', false);
            const animController = nexus.getComponentByType('animation-controller', false);
            if (!transform || !animController) return;

            const target = PATROL_WAYPOINTS[waypointIndex];
            const dx = target.x - transform.position.x;
            const dz = target.z - transform.position.z;
            const dist = Math.sqrt(dx * dx + dz * dz);

            // Switch animation based on movement direction
            const animName = getWalkAnimName(dx, dz);
            if (animName !== currentAnim) {
                animController.play(animName);
                currentAnim = animName;
            }

            const step = PATROL_SPEED * (deltaTime / 1000);
            if (dist > ARRIVAL_THRESHOLD) {
                transform.translate((dx / dist) * step, 0, (dz / dist) * step);
            } else {
                // Snap to waypoint and advance to next
                transform.setPosition(target.x, target.y, target.z);
                waypointIndex = (waypointIndex + 1) % PATROL_WAYPOINTS.length;
            }
        });
    }

    // Walker A starts north, patrols north → west → south → east
    registerPatrol('patrolA', 1);
    // Walker B starts south, patrols south → east → north → west
    registerPatrol('patrolB', 3);

    // WASD player control — moves character and updates reveal target each frame
    const PLAYER_SPEED = 64; // units per second
    let currentPlayerAnim = '';

    Omosuen.registerMethod('nexus', 'playerControl', (nexus, deltaTime) => {
        const transform = nexus.getComponentByType('transform', false);
        const animController = nexus.getComponentByType('animation-controller', false);
        if (!transform || !animController) return;

        let dx = 0, dz = 0;
        if (inputController.isActionPressed('moveUp'))    dz -= 1;
        if (inputController.isActionPressed('moveDown'))   dz += 1;
        if (inputController.isActionPressed('moveLeft'))   dx -= 1;
        if (inputController.isActionPressed('moveRight'))  dx += 1;

        if (dx === 0 && dz === 0) return;

        // Normalize diagonal movement
        const len = Math.sqrt(dx * dx + dz * dz);
        dx /= len;
        dz /= len;

        const step = PLAYER_SPEED * (deltaTime / 1000);
        transform.translate(dx * step, 0, dz * step);

        // Surface-follow: seat the (bottom-center-anchored) player on the REAL surface
        // — smoothing + custom/ramp meshes accounted for. Cast a short ray straight
        // DOWN from just above the player's current feet and snap to the hit.
        //   • Uses the player's exact (x,z) → smooth on slopes (not cell-quantized).
        //   • Starting just above the current feet keeps it correct indoors (the ray
        //     starts below the roof, so it finds the floor, not the roof above).
        //   • The hit comes from real geometry (not the follow-Y), and is always at or
        //     below the origin, so there's no feedback / launch. Keep Y on a miss.
        // (getSurfacePoint(cell) is the one-shot placement helper for a KNOWN cell;
        //  a self-referential follow loop must not derive its query cell from its own Y.)
        const cs = cellMap.cellSize;
        const origin = new Omosuen.Vector3D(
            transform.position.x,
            transform.position.y + cs.y,
            transform.position.z,
        );
        const hit = cellMap.raycast(origin, new Omosuen.Vector3D(0, -1, 0), {
            maxDistance: 3 * cs.y,
        });
        if (hit) {
            transform.setPosition(transform.position.x, hit.point.y, transform.position.z);
        }

        // Update walk animation based on direction
        const animName = getWalkAnimName(dx, dz);
        if (animName !== currentPlayerAnim) {
            animController.play(animName);
            currentPlayerAnim = animName;
        }
    });

    // Sprite A: indoor, center of structure (player-controlled), standing on the floor cell.
    const indoorChar = await createCharacter(
        'Indoor Character',
        cellMap.cellToWorldCoordinates(new Omosuen.Vector3D(10, SURFACE_Y, 10)),
        true,             // showSilhouette
        'playerControl',  // WASD movement
    );
    indoorChar.animator.play('walk-down');
    // Fog-of-war scene config: default memory/never-viewed styling, but a
    // couple extra cells of "near" buffer beyond the usual one chunk-width
    // so the fine per-cell terrain-memory tier has a little breathing room
    // in this small demo map.
    await Omosuen.newComponent('fog-of-war', {
        name: 'Fog Of War',
        nearBufferCells: 4,
    }, scene);
    console.log('[CellMap Test] fog-of-war component created (nearBufferCells: 4)');
    // Fog-of-war vision source: attached permanently to the player, so
    // line-of-sight visibility (walls/roof occluding what's behind them) is
    // handled by real per-fragment raycasting rather than an EventCollider
    // toggling a single reveal target on/off at the structure's threshold.
    // Kept deliberately smaller than the whole map (unlike an earlier build)
    // so a second vision source (Walker A, below) is visibly independent —
    // two separate bubbles that merge/separate as they approach/part.
    await Omosuen.newComponent('vision-source', {
        name: 'Player Vision',
        radius: 96,
        fadeWidth: 32,
    }, indoorChar.nexus);
    console.log('[CellMap Test] Created indoor sprite at structure center with silhouette always on');
    console.log('[CellMap Test] Attached fog-of-war vision-source to player (radius 96, fadeWidth 32)');

    // Sprite B: outdoor walker, starts at north corner
    const walkerA = await createCharacter(
        'Walker A',
        PATROL_WAYPOINTS[0],
        true,      // showSilhouette
        'patrolA',
    );
    console.log('[CellMap Test] Created Walker A at north (112, 32, 112)');
    // Second fog-of-war vision source: a moving NPC, to exercise the
    // multi-source union path (no compiled-in limit on simultaneous
    // sources) rather than just a single stationary/player-driven one.
    await Omosuen.newComponent('vision-source', {
        name: 'Walker A Vision',
        radius: 80,
        fadeWidth: 24,
    }, walkerA.nexus);
    console.log('[CellMap Test] Attached fog-of-war vision-source to Walker A (radius 80, fadeWidth 24)');

    // Sprite C: outdoor walker, starts at south corner (opposite side)
    const walkerB = await createCharacter(
        'Walker B',
        PATROL_WAYPOINTS[2],
        true,      // showSilhouette
        'patrolB',
    );
    console.log('[CellMap Test] Created Walker B at south (528, 32, 528)');
    // Fog-of-war contrast: Walker A carries its own vision-source (above),
    // so it's exempt from the obscure/phantom state machine entirely --
    // always drawn live, hidden only by the ordinary per-fragment
    // live-visibility discard when truly out of every source's sight (same
    // as before this feature existed). Walker B has no vision-source of its
    // own and IS tracked (trackedByFog defaults true) -- once seen, going
    // out of sight spawns a frozen "last seen here" phantom sprite in its
    // place (memory-styled, no further movement/animation) while Walker B's
    // own entity keeps patrolling off-screen uninterrupted, and the phantom
    // disposes the moment vision returns to its resting spot.
    console.log('[CellMap Test] Walker B tracked by fog-of-war (trackedByFog defaults true); Walker A exempt via its own vision-source');

    console.log('[CellMap Test] All character sprites created (1 indoor + 2 patrolling around structure)');

    // 7a. Fire sprite — center floor tile in the room. Albedo/emission only (no
    // normal/material); both channels are driven by the same 8-frame sheet, so
    // the flame self-illuminates using its own animated colors.
    const fireNexus = await Omosuen.newComponent('nexus', {
        name: 'Fire Nexus',
    }, scene);
    await Omosuen.newComponent('transform', {
        mobility: 'dynamic',
        name: 'Fire Transform',
        position: cellMap.cellToWorldCoordinates(new Omosuen.Vector3D(9, SURFACE_Y, 9)),
    }, fireNexus);
    const fireSprite = await Omosuen.newComponent('sprite', {
        name: 'Fire Sprite',
        textureMapKeys: { albedo: 'fire', normal: '', material: '', emission: 'fire' },
        frame: { albedo: 0, normal: 0, material: 0, emission: 0 },
        // Bottom-center anchor (32x48 frame): flame base sits on the floor.
        anchor: new Omosuen.Vector2D(16, 48),
    }, fireNexus);
    fireSprite.setEmissionIntensity(1.0);
    const fireAnimator = await Omosuen.newComponent('animation-controller', {
        name: 'Fire Animator',
        spriteId: fireSprite.id,
        channels: ['albedo', 'emission'],
        animations: [
            { name: 'burn', frames: [0, 1, 2, 3, 4, 5, 6, 7], frameTime: 80, loop: true },
        ],
    }, fireNexus);
    fireAnimator.play('burn');
    console.log('[CellMap Test] Fire sprite created at room center (9, 9)');

    // 8. Create UI overlay
    const ui = await Omosuen.newComponent('ui-overlay', {
        name: 'CellMap Test UI',
        htmlConstructorKey: 'cellmapTest',
        bindings: [
            {
                selector: '#btn-back',
                onActions: ['click'],
                methodKey: 'backToMenuFromCellmap',
            },
            {
                selector: '#btn-set-cells-bulk',
                onActions: ['click'],
                methodKey: 'setCellsBulk',
            },
            ...FRUSTUM_SLIDERS.map((s) => ({
                selector: `#${s.id}`,
                onActions: ['input'],
                methodKey: `set_${s.id}`,
            })),
        ],
    }, scene);
    console.log('[CellMap Test] UI overlay created');

    console.log('[CellMap Test] Scene created successfully');
    return scene;
}
