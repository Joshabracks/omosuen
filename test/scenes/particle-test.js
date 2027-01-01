/**
 * Particle Test Scene
 *
 * Bursts of overlay-layer particles over a small cell-map. What to look for:
 *
 *  - Sparks, smoke and dust appear at the three marked spots and move.
 *  - The spot BEHIND the wall is hidden by it: particles rise into view over
 *    the top of the wall and are cut off cleanly below it.
 *  - Sparks and dust are drawn in terrain-sized pixels and stay locked to the
 *    terrain's pixel grid while the camera pans; smoke (pixelSnap 'none') is
 *    smooth.
 *  - "Record uploads" stops counting while nothing is spawning: particles
 *    already in the air cost no CPU work and no upload.
 *  - Emitters: a torch on the wall (a static emitter, no component), a mover
 *    leaving a world-space trail inside a local-space aura that follows it,
 *    and two fountains. Slowing or pausing the right fountain slows or
 *    freezes ITS particles in the air and leaves the left one alone.
 *  - World layer: the pillar sprite at the front covers the red stream
 *    behind it and is covered by the blue stream in front of it.
 *  - Fog-of-war (button): with a scout at the fountains, only they and the
 *    near part of the white line (fog: 'particle') show; the magenta stream
 *    (fog: 'ignore') shows in the dark; everything else is hidden, with
 *    nothing left behind. Moving the scout swaps what is seen.
 *  - A one-shot emitter runs for 400 ms, then disposes its nexus and counts
 *    as finished.
 */

const Omosuen = window.Omosuen;

const CELL = 32;
const MAP_W = 16;
const MAP_H = 5;
const MAP_D = 12;
const VIEW_W = 800;
const VIEW_H = 520;
const GROUND_FRAME = 21 * 25 + 9;
const GROUND_TOP = CELL;

// A wall three cells tall across part of the map.
const WALL_X = 7;
const WALL_Z0 = 3;
const WALL_Z1 = 8;

// Burst spots: in the open, behind the wall (lower X is further from the
// camera at yaw 0), and in front of it.
const SPOT_OPEN = { x: 12.5 * CELL, y: GROUND_TOP, z: 2.5 * CELL };
const SPOT_BEHIND = { x: 5.5 * CELL, y: GROUND_TOP, z: 5.5 * CELL };
const SPOT_FRONT = { x: 9.5 * CELL, y: GROUND_TOP, z: 5.5 * CELL };

// ── Effects ──────────────────────────────────────────────────────────────────
// Durations in milliseconds; speeds and rates per second.

Omosuen.registerParticleEffect('pt-sparks', {
    look: { shape: 'square' },
    blend: 'additive',
    lifetime: [500, 1100],
    velocity: { direction: [0, 1, 0], spread: 35, speed: [90, 190] },
    forces: { gravity: [0, -260, 0] },
    size: [[0, 9], [1, 4]],
    color: [[0, '#fff6c0'], [0.4, '#ffb030'], [1, '#c02000']],
    opacity: [[0, 1], [0.8, 1], [1, 0]],
    colorSteps: 4,
});

Omosuen.registerParticleEffect('pt-smoke', {
    look: { shape: 'soft-disc' },
    lifetime: [1400, 2400],
    spawn: { shape: 'disc', radius: 6 },
    velocity: { direction: [0, 1, 0], spread: 20, speed: [25, 45] },
    forces: { wind: [14, 0, 0], drag: 1.2, turbulence: 6, turbulenceFrequency: 0.6 },
    size: [[0, 10], [1, 36]],
    sizeVariation: [0.8, 1.3],
    color: [[0, '#d8d8d8'], [1, '#707070']],
    opacity: [[0, 0], [0.15, 0.7], [1, 0]],
    pixelSnap: 'none',
});

Omosuen.registerParticleEffect('pt-dust', {
    look: { shape: 'disc' },
    lifetime: [600, 1000],
    velocity: { direction: [0, 1, 0], spread: 85, speed: [30, 70] },
    forces: { gravity: [0, -60, 0], drag: 2.5 },
    size: [[0, 8], [1, 14]],
    color: '#c8b088',
    opacity: [[0, 0.9], [1, 0]],
    spin: [-180, 180],
    pixelSnap: 'position',
});

// Continuous effects, for emitters.
Omosuen.registerParticleEffect('pt-torch', {
    look: { shape: 'soft-disc' },
    blend: 'additive',
    rate: 45,
    lifetime: [350, 700],
    spawn: { shape: 'disc', radius: 3 },
    velocity: { direction: [0, 1, 0], spread: 12, speed: [30, 55] },
    size: [[0, 12], [1, 3]],
    color: [[0, '#ffe080'], [0.5, '#ff7020'], [1, '#601000']],
    opacity: [[0, 0.9], [1, 0]],
    pixelSnap: 'none',
});

Omosuen.registerParticleEffect('pt-trail', {
    look: { shape: 'disc' },
    rate: 40,
    lifetime: [700, 1100],
    velocity: { direction: [0, 1, 0], spread: 60, speed: [4, 12] },
    size: [[0, 9], [1, 3]],
    color: [[0, '#80d0ff'], [1, '#2040a0']],
    opacity: [[0, 0.9], [1, 0]],
});

Omosuen.registerParticleEffect('pt-aura', {
    look: { shape: 'square' },
    blend: 'additive',
    rate: 30,
    lifetime: [500, 800],
    spawn: { shape: 'sphere', radius: 14 },
    velocity: { direction: [0, 1, 0], spread: 20, speed: [10, 25] },
    size: 4,
    color: '#ffff60',
    opacity: [[0, 1], [1, 0]],
});

Omosuen.registerParticleEffect('pt-fountain', {
    look: { shape: 'square' },
    rate: 70,
    lifetime: [900, 1100],
    velocity: { direction: [0, 1, 0], spread: 14, speed: [110, 130] },
    forces: { gravity: [0, -240, 0] },
    size: 5,
    color: [[0, '#c0f0ff'], [1, '#4080ff']],
});

// World-layer effects: sorted among sprites instead of drawn over them all.
Omosuen.registerParticleEffect('pt-world-red', {
    look: { shape: 'disc' },
    layer: 'world',
    rate: 50,
    lifetime: [800, 1000],
    spawn: { shape: 'disc', radius: 10 },
    velocity: { direction: [0, 1, 0], spread: 10, speed: [28, 36] },
    size: 9,
    color: '#ff4040',
});
Omosuen.registerParticleEffect('pt-world-blue', {
    look: { shape: 'disc' },
    layer: 'world',
    rate: 50,
    lifetime: [800, 1000],
    spawn: { shape: 'disc', radius: 10 },
    velocity: { direction: [0, 1, 0], spread: 10, speed: [28, 36] },
    size: 9,
    color: '#40a0ff',
});

// Fog modes. Everything above uses the default, 'emitter': hidden or shown
// with the place the emitter sits. These two are the others.
Omosuen.registerParticleEffect('pt-fog-ignore', {
    look: { shape: 'square' },
    blend: 'additive',
    rate: 30,
    lifetime: [500, 800],
    velocity: { direction: [0, 1, 0], spread: 30, speed: [30, 60] },
    size: 5,
    color: '#ff60ff',
    fog: 'ignore',
});
Omosuen.registerParticleEffect('pt-fog-particle', {
    look: { shape: 'square' },
    rate: 160,
    lifetime: [900, 1200],
    spawn: { shape: 'line', to: [11 * CELL, 0, 0] },
    velocity: { direction: [0, 1, 0], spread: 5, speed: [14, 20] },
    size: 4,
    color: '#ffffff',
    fog: 'particle',
});

// The same grey smoke twice: one shaded by scene lights, one self-lit.
const LIT_SMOKE = {
    look: { shape: 'soft-disc' },
    rate: 14,
    lifetime: [1400, 2000],
    spawn: { shape: 'disc', radius: 5 },
    velocity: { direction: [0, 1, 0], spread: 15, speed: [18, 30] },
    forces: { drag: 1.0 },
    size: [[0, 10], [1, 26]],
    color: '#8c8c8c',
    opacity: [[0, 0], [0.15, 0.85], [1, 0]],
    pixelSnap: 'none',
};
Omosuen.registerParticleEffect('pt-smoke-lit', { ...LIT_SMOKE, lit: true });
Omosuen.registerParticleEffect('pt-smoke-unlit', LIT_SMOKE);

// Frames of the tile sheet as particles: a two-frame flipbook, tinted by `color`.
Omosuen.registerParticleEffect('pt-textured', {
    look: { texture: 'tiles', frames: [21 * 25 + 9, 21 * 25 + 10], fps: 3 },
    rate: 5,
    lifetime: [1600, 2000],
    spawn: { shape: 'disc', radius: 10 },
    velocity: { direction: [0, 1, 0], spread: 25, speed: [20, 34] },
    size: 14,
    spin: [-90, 90],
    opacity: [[0, 1], [0.8, 1], [1, 0]],
    pixelSnap: 'none',
});

// One big disc resting on the ground, cut by it: hard, and with `softness`.
const GROUND_DISC = {
    look: { shape: 'disc' },
    rate: 2,
    lifetime: 2000,
    size: 44,
    color: '#ff8a1e',
    opacity: 0.9,
    pixelSnap: 'none',
};
Omosuen.registerParticleEffect('pt-ground-hard', GROUND_DISC);
Omosuen.registerParticleEffect('pt-ground-soft', { ...GROUND_DISC, softness: 14 });

// Weather, straight from the presets.
Omosuen.registerParticleEffect('pt-rain', Omosuen.particlePresets.rain);
Omosuen.registerParticleEffect('pt-snow', Omosuen.particlePresets.snow);

Omosuen.registerMethod('message-listener', 'ptFinished', () => { finishedCount++; });

// ── Scene state ──────────────────────────────────────────────────────────────

let manager = null;
let cameraTransform = null;
let timers = [];
let panning = false;
let panStart = 0;
let autoBursts = true;
let sceneRoot = null;
let moverTransform = null;
let moverTrail = null;
let slowNexus = null;
let slowDial = null;
let finishedCount = 0;
let oneShots = 0;
let scoutTransform = null;
let scoutSpot = 0;

// Where the two fountains stand (normal, and the one that can be slowed or
// paused), and the centre of the mover's circle.
const FOUNTAIN_A = { x: 2.5 * CELL, y: GROUND_TOP, z: 10.5 * CELL };
const FOUNTAIN_B = { x: 4.5 * CELL, y: GROUND_TOP, z: 10.5 * CELL };
const MOVER_CENTRE = { x: 11.5 * CELL, y: GROUND_TOP + 12, z: 8.5 * CELL };
const PILLAR = { x: 10.5 * CELL, y: GROUND_TOP, z: 10.5 * CELL };
const TORCH = { x: (WALL_X + 0.5) * CELL, y: 4 * CELL + 2, z: 5.5 * CELL };

// Adds fog-of-war with one scout, then (on later calls) walks the scout
// between the fountains on the left and the open ground on the right.
const LIT_SPOT = { x: 14.5 * CELL, y: GROUND_TOP, z: 6.5 * CELL };
const UNLIT_SPOT = { x: 14.5 * CELL, y: GROUND_TOP, z: 9.5 * CELL };
const SCOUT_SPOTS = [
    { x: 3.5 * CELL, y: GROUND_TOP + 16, z: 10.5 * CELL },
    { x: 12.5 * CELL, y: GROUND_TOP + 16, z: 4.5 * CELL },
];
async function stepFog() {
    if (!sceneRoot || !manager) return;
    if (!scoutTransform) {
        await Omosuen.newComponent('fog-of-war', {
            name: 'Fog Of War', memory: 'full', visionMode: 'distance',
        }, sceneRoot);
        const scout = await Omosuen.newComponent('nexus', { name: 'Scout' }, sceneRoot);
        scoutTransform = await Omosuen.newComponent('transform', {
            mobility: 'dynamic',
            name: 'Scout Transform',
            position: new Omosuen.Vector3D(SCOUT_SPOTS[0].x, SCOUT_SPOTS[0].y, SCOUT_SPOTS[0].z),
        }, scout);
        await Omosuen.newComponent('vision-source', {
            name: 'Scout Vision', radius: 100, fadeWidth: 24,
        }, scout);
        // Drawn regardless of fog, far from the scout's first spot.
        manager.addEmitter({ id: 'fog-ignore', effect: 'pt-fog-ignore', position: SPOT_OPEN });
        // A line of particles across the map: only the part within range shows.
        manager.addEmitter({
            id: 'fog-particle', effect: 'pt-fog-particle',
            position: { x: 1.5 * CELL, y: GROUND_TOP, z: 8.5 * CELL },
        });
        scoutSpot = 0;
        return;
    }
    scoutSpot = (scoutSpot + 1) % SCOUT_SPOTS.length;
    const at = SCOUT_SPOTS[scoutSpot];
    scoutTransform.setPosition(at.x, at.y, at.z);
}

// Adds (or removes) a green point light beside the lit smoke.
let lampNexus = null;
async function toggleLamp() {
    if (!sceneRoot) return;
    if (lampNexus) {
        lampNexus.markForDisposal();
        lampNexus = null;
        return;
    }
    lampNexus = await Omosuen.newComponent('nexus', { name: 'Lamp' }, sceneRoot);
    await Omosuen.newComponent('transform', {
        mobility: 'dynamic',
        name: 'Lamp Transform',
        position: new Omosuen.Vector3D(LIT_SPOT.x, LIT_SPOT.y + 24, LIT_SPOT.z),
    }, lampNexus);
    await Omosuen.newComponent('light', {
        name: 'Lamp Light',
        lightType: 'point',
        color: new Omosuen.Vector3D(0.1, 1, 0.1),
        brightness: 1.6,
        radius: 60,
        hardness: 0.4,
    }, lampNexus);
}

// Cycles the weather: none -> rain -> snow -> none. The emitter's position
// only supplies the height; a camera volume follows the view on X and Z.
const WEATHER = [null, 'pt-rain', 'pt-snow'];
let weather = 0;
function stepWeather() {
    if (!manager) return null;
    manager.removeEmitter('weather');
    weather = (weather + 1) % WEATHER.length;
    if (WEATHER[weather]) {
        manager.addEmitter({
            id: 'weather', effect: WEATHER[weather],
            position: { x: 0, y: GROUND_TOP + 9 * CELL, z: 0 },
        });
    }
    return WEATHER[weather];
}

async function spawnOneShot() {
    if (!sceneRoot) return;
    const n = ++oneShots;
    const nexus = await Omosuen.newComponent('nexus', { name: `OneShot${n}` }, sceneRoot);
    await Omosuen.newComponent('transform', {
        mobility: 'dynamic',
        name: `OneShot${n} Transform`,
        position: new Omosuen.Vector3D(13.5 * CELL, GROUND_TOP + 4, 5.5 * CELL),
    }, nexus);
    // Emits for 400 ms, then disposes its whole nexus once the last particle
    // has died, and says so through the scene's messenger.
    await Omosuen.newComponent('particle-emitter', {
        name: `OneShot${n} Emitter`,
        effect: 'pt-fountain',
        duration: 400,
        autoDispose: 'nexus',
    }, nexus);
}

const CAMERA_HOME = { x: (MAP_W * CELL) / 2, y: CELL * 3.5, z: (MAP_D * CELL) / 2 };

function burstAll() {
    if (!manager) return;
    manager.burst('pt-sparks', { position: SPOT_OPEN, count: 40 });
    manager.burst('pt-smoke', { position: SPOT_OPEN, count: 14 });
    manager.burst('pt-sparks', { position: SPOT_BEHIND, count: 40 });
    manager.burst('pt-smoke', { position: SPOT_BEHIND, count: 14 });
    manager.burst('pt-dust', { position: SPOT_FRONT, count: 24 });
}

function tick() {
    if (panning && cameraTransform) {
        const t = (performance.now() - panStart) / 1000;
        cameraTransform.setPosition(
            CAMERA_HOME.x + Math.sin(t * 0.7) * 60,
            CAMERA_HOME.y,
            CAMERA_HOME.z + Math.cos(t * 0.5) * 30,
        );
    }
    if (moverTransform) {
        const t = performance.now() / 1000;
        moverTransform.setPosition(
            MOVER_CENTRE.x + Math.cos(t * 1.6) * 56,
            MOVER_CENTRE.y,
            MOVER_CENTRE.z + Math.sin(t * 1.6) * 56,
        );
    }
    const el = document.getElementById('pt-stats');
    if (el && Omosuen.particleDebugStats) {
        const s = Omosuen.particleDebugStats();
        el.textContent = `Record uploads: ${s.recordUploads} · one-shots finished: ${finishedCount} / ${oneShots}`;
    }
}

function clearTimers() {
    for (const id of timers) clearInterval(id);
    timers = [];
}

// ── UI ───────────────────────────────────────────────────────────────────────

Omosuen.registerHtmlConstructor('particleTest', () => `
    <div class="sidebar" style="width:300px;">
        <button id="btn-back" class="sidebar-back-button">← Back</button>
        <h1 class="sidebar-title">Particles</h1>
        <div class="sidebar-section">
            <div class="sidebar-status" style="font-size:12px;line-height:1.5;">
                Stateless overlay particles. Bursts fire every 1.2 s at three
                spots: open ground, behind the wall, in front of it.
            </div>
        </div>
        <div class="sidebar-section">
            <button id="pt-burst" class="menu-button">Burst now</button>
            <button id="pt-auto" class="menu-button">Toggle auto bursts</button>
            <button id="pt-pan" class="menu-button">Toggle camera pan</button>
            <button id="pt-many" class="menu-button">Burst 20,000</button>
            <button id="pt-slow" class="menu-button">Right fountain: slow / normal</button>
            <button id="pt-pause" class="menu-button">Right fountain: pause / resume</button>
            <button id="pt-trail" class="menu-button">Mover trail: stop / start</button>
            <button id="pt-oneshot" class="menu-button">One-shot emitter</button>
            <button id="pt-fog" class="menu-button">Fog-of-war: add / move scout</button>
            <button id="pt-lamp" class="menu-button">Lit smoke: toggle lamp</button>
            <button id="pt-weather" class="menu-button">Weather: none / rain / snow</button>
            <div id="pt-stats" class="sidebar-status" style="font-size:11px;"></div>
        </div>
    </div>
`);

Omosuen.registerBinding('ptBack', async () => {
    clearTimers();
    manager = null;
    cameraTransform = null;
    sceneRoot = null;
    moverTransform = null;
    moverTrail = null;
    slowNexus = null;
    slowDial = null;
    scoutTransform = null;
    await Omosuen.switchScene('main-menu');
});
Omosuen.registerBinding('ptBurst', () => burstAll());
Omosuen.registerBinding('ptAuto', () => { autoBursts = !autoBursts; });
Omosuen.registerBinding('ptPan', () => {
    panning = !panning;
    panStart = performance.now();
});
Omosuen.registerBinding('ptSlow', () => {
    if (slowDial) slowDial.speed = slowDial.speed === 1 ? 0.25 : 1;
});
Omosuen.registerBinding('ptPause', () => {
    if (slowNexus) slowNexus.paused = !slowNexus.paused;
});
Omosuen.registerBinding('ptTrail', () => {
    if (!moverTrail) return;
    if (moverTrail.emitting) moverTrail.stop();
    else moverTrail.start();
});
Omosuen.registerBinding('ptFog', () => { void stepFog(); });
Omosuen.registerBinding('ptWeather', () => { stepWeather(); });
Omosuen.registerBinding('ptLamp', () => { void toggleLamp(); });
Omosuen.registerBinding('ptOneShot', () => { void spawnOneShot(); });
Omosuen.registerBinding('ptMany', () => {
    if (!manager) return;
    manager.burst('pt-sparks', { position: SPOT_OPEN, count: 20000, sizeScale: 0.6 });
});

// ── Scene ────────────────────────────────────────────────────────────────────

function buildTerrain() {
    const size = new Omosuen.Vector3D(MAP_W, MAP_H, MAP_D);
    const materialMap = new Omosuen.Array3D(size, 0);
    const shapeMap = new Omosuen.Array3D(size, 0);
    for (let x = 0; x < MAP_W; x++) {
        for (let z = 0; z < MAP_D; z++) {
            shapeMap.set(new Omosuen.Vector3D(x, 0, z), 1);
            materialMap.set(new Omosuen.Vector3D(x, 0, z), 1);
        }
    }
    for (let z = WALL_Z0; z <= WALL_Z1; z++) {
        for (let y = 1; y <= 3; y++) {
            shapeMap.set(new Omosuen.Vector3D(WALL_X, y, z), 1);
            materialMap.set(new Omosuen.Vector3D(WALL_X, y, z), 2);
        }
    }
    return { materialMap, shapeMap };
}

export async function createScene() {
    const scene = await Omosuen.newComponent('nexus', { name: 'Particle Test Scene' });

    const atlasManager = await Omosuen.newComponent('atlas-manager', {
        name: 'AtlasManager',
        config: { atlasSize: 2048, maxAtlases: 4, padding: 1 },
    }, scene);
    await Omosuen.newComponent('texture-map', {
        textureMapKey: 'tiles',
        name: '16x16 Tiles',
        filePath: './assets/16x16_tiles.png',
        imageType: {
            cellSize: new Omosuen.Vector2D(16, 16),
            gridSize: new Omosuen.Vector2D(25, 25),
        },
        atlasManager,
    }, scene);

    await Omosuen.newComponent('viewport', {
        name: 'Particle Viewport',
        width: VIEW_W,
        height: VIEW_H,
        offsetX: window.innerWidth / 2 - VIEW_W / 2 + 150,
        offsetY: window.innerHeight / 2 - VIEW_H / 2,
        backgroundColor: new Omosuen.Vector4D(0.05, 0.06, 0.09, 1),
        autoResize: false,
    }, scene);

    const cameraNexus = await Omosuen.newComponent('nexus', { name: 'Camera Nexus' }, scene);
    cameraTransform = await Omosuen.newComponent('transform', {
        mobility: 'dynamic',
        name: 'Camera Transform',
        position: new Omosuen.Vector3D(CAMERA_HOME.x, CAMERA_HOME.y, CAMERA_HOME.z),
    }, cameraNexus);
    await Omosuen.newComponent('camera', {
        name: 'Main Camera',
        viewportRef: 'Particle Viewport',
        zoom: 1,
        pixelScale: 3,
        axonometricAngle: 30,
    }, cameraNexus);

    const { materialMap, shapeMap } = buildTerrain();
    await Omosuen.newComponent('cell-map', {
        name: 'Terrain',
        materials: [
            { name: 'unused', albedoTextureKey: 'tiles', albedoFrame: GROUND_FRAME },
            { name: 'ground', albedoTextureKey: 'tiles', albedoFrame: GROUND_FRAME },
            { name: 'wall', albedoTextureKey: 'tiles', albedoFrame: 21 * 25 + 10 },
        ],
        materialMap,
        shapeMap,
        cellSize: new Omosuen.Vector3D(CELL, CELL, CELL),
        mapSize: new Omosuen.Vector3D(MAP_W, MAP_H, MAP_D),
        renderDistance: { x: 4, y: 4, z: 4 },
        smoothing: 0,
    }, scene);

    const lights = await Omosuen.newComponent('nexus', { name: 'Lights' }, scene);
    await Omosuen.newComponent('light', {
        name: 'Ambient',
        lightType: 'ambient',
        color: new Omosuen.Vector3D(1, 1, 1),
        brightness: 0.45,
    }, lights);
    await Omosuen.newComponent('light', {
        name: 'Key',
        lightType: 'directional',
        direction: new Omosuen.Vector3D(-0.6, -0.7, -0.4),
        color: new Omosuen.Vector3D(1, 1, 1),
        brightness: 1.0,
    }, lights);

    // Every particle in the scene lives in this one component.
    manager = await Omosuen.newComponent('particle-manager', {
        name: 'Particles',
        maxParticles: 65536,
    }, scene);

    sceneRoot = scene;
    scoutTransform = null;
    finishedCount = 0;
    oneShots = 0;

    // One messenger at the root hears every emitter's "finished".
    await Omosuen.newComponent('messenger', {
        name: 'Bus',
        listeners: [{ pattern: Omosuen.PARTICLE_FINISHED_MESSAGE, callbackKey: 'ptFinished' }],
    }, scene);

    // A static emitter: no nexus, no transform, no component. A torch on the wall.
    manager.addEmitter({ id: 'torch', effect: 'pt-torch', position: TORCH });

    // A mover with two emitters: a world-space trail it leaves behind, and a
    // local-space aura that travels with it.
    const mover = await Omosuen.newComponent('nexus', { name: 'Mover' }, scene);
    moverTransform = await Omosuen.newComponent('transform', {
        mobility: 'dynamic',
        name: 'Mover Transform',
        position: new Omosuen.Vector3D(MOVER_CENTRE.x, MOVER_CENTRE.y, MOVER_CENTRE.z),
    }, mover);
    moverTrail = await Omosuen.newComponent('particle-emitter', {
        name: 'Mover Trail', effect: 'pt-trail',
    }, mover);
    await Omosuen.newComponent('particle-emitter', {
        name: 'Mover Aura', effect: 'pt-aura', space: 'local',
    }, mover);

    // Two identical fountains. The right one sits under a speed-dial and can
    // be paused: its particles slow, or hang in the air, and the left one's
    // do not.
    const fountainA = await Omosuen.newComponent('nexus', { name: 'Fountain A' }, scene);
    await Omosuen.newComponent('transform', {
        mobility: 'dynamic',
        name: 'Fountain A Transform',
        position: new Omosuen.Vector3D(FOUNTAIN_A.x, FOUNTAIN_A.y, FOUNTAIN_A.z),
    }, fountainA);
    await Omosuen.newComponent('particle-emitter', {
        name: 'Fountain A Emitter', effect: 'pt-fountain',
    }, fountainA);

    slowNexus = await Omosuen.newComponent('nexus', { name: 'Fountain B' }, scene);
    slowDial = await Omosuen.newComponent('speed-dial', { name: 'Fountain B Dial', speed: 1 }, slowNexus);
    await Omosuen.newComponent('transform', {
        mobility: 'dynamic',
        name: 'Fountain B Transform',
        position: new Omosuen.Vector3D(FOUNTAIN_B.x, FOUNTAIN_B.y, FOUNTAIN_B.z),
    }, slowNexus);
    await Omosuen.newComponent('particle-emitter', {
        name: 'Fountain B Emitter', effect: 'pt-fountain',
    }, slowNexus);

    // World layer: a pillar sprite with a red stream just behind it and a
    // blue one just in front. The pillar must cover the red and be covered by
    // the blue.
    const pillar = await Omosuen.newComponent('nexus', { name: 'Pillar' }, scene);
    await Omosuen.newComponent('transform', {
        mobility: 'dynamic',
        name: 'Pillar Transform',
        position: new Omosuen.Vector3D(PILLAR.x, PILLAR.y, PILLAR.z),
        scale: new Omosuen.Vector3D(3, 3, 1),
    }, pillar);
    await Omosuen.newComponent('sprite', {
        name: 'Pillar Sprite',
        textureMapKeys: { albedo: 'tiles', normal: '', material: '', emission: '' },
        frame: { albedo: 21 * 25 + 10, normal: 0, material: 0, emission: 0 },
        anchor: new Omosuen.Vector2D(8, 16),
        tint: new Omosuen.Vector4D(1, 1, 1, 1),
        opacity: 1.0,
    }, pillar);
    manager.addEmitter({
        id: 'behind-pillar', effect: 'pt-world-red',
        position: { x: PILLAR.x - 20, y: PILLAR.y, z: PILLAR.z - 20 },
    });
    manager.addEmitter({
        id: 'before-pillar', effect: 'pt-world-blue',
        position: { x: PILLAR.x + 20, y: PILLAR.y, z: PILLAR.z + 20 },
    });

    lampNexus = null;
    weather = 0;
    manager.addEmitter({
        id: 'textured', effect: 'pt-textured',
        position: { x: 14.5 * CELL, y: GROUND_TOP, z: 3.5 * CELL },
    });
    manager.addEmitter({
        id: 'ground-hard', effect: 'pt-ground-hard',
        position: { x: 2.5 * CELL, y: GROUND_TOP, z: 3.5 * CELL },
    });
    manager.addEmitter({
        id: 'ground-soft', effect: 'pt-ground-soft',
        position: { x: 2.5 * CELL, y: GROUND_TOP, z: 6.5 * CELL },
    });
    manager.addEmitter({ id: 'smoke-lit', effect: 'pt-smoke-lit', position: LIT_SPOT });
    manager.addEmitter({ id: 'smoke-unlit', effect: 'pt-smoke-unlit', position: UNLIT_SPOT });

    const ui = await Omosuen.newComponent('ui-overlay', {
        name: 'Particle Test UI',
        htmlConstructorKey: 'particleTest',
        bindings: [
            { selector: '#btn-back', onActions: ['click'], methodKey: 'ptBack' },
            { selector: '#pt-burst', onActions: ['click'], methodKey: 'ptBurst' },
            { selector: '#pt-auto', onActions: ['click'], methodKey: 'ptAuto' },
            { selector: '#pt-pan', onActions: ['click'], methodKey: 'ptPan' },
            { selector: '#pt-many', onActions: ['click'], methodKey: 'ptMany' },
            { selector: '#pt-slow', onActions: ['click'], methodKey: 'ptSlow' },
            { selector: '#pt-pause', onActions: ['click'], methodKey: 'ptPause' },
            { selector: '#pt-trail', onActions: ['click'], methodKey: 'ptTrail' },
            { selector: '#pt-oneshot', onActions: ['click'], methodKey: 'ptOneShot' },
            { selector: '#pt-fog', onActions: ['click'], methodKey: 'ptFog' },
            { selector: '#pt-lamp', onActions: ['click'], methodKey: 'ptLamp' },
            { selector: '#pt-weather', onActions: ['click'], methodKey: 'ptWeather' },
        ],
    }, scene);
    scene.addComponent(ui);

    // For driving the scene from a script or the console.
    window.particleTest = {
        manager,
        burstAll,
        setAuto: (on) => { autoBursts = on; },
        spawnOneShot,
        stepFog,
        toggleLamp,
        stepWeather,
        slowNexus,
        slowDial,
        moverTrail,
        scene,
        stats: () => ({ finishedCount, oneShots }),
    };

    clearTimers();
    autoBursts = true;
    panning = false;
    timers.push(setInterval(() => { if (autoBursts) burstAll(); }, 1200));
    timers.push(setInterval(tick, 50));
    // The first burst lands as soon as the scene is up.
    setTimeout(burstAll, 300);

    console.log('[Particle Test] Scene created');
    return scene;
}
