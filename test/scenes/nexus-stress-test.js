/**
 * Nexus Stress Test Scene
 *
 * A scene with a very large number of entity nexuses, for measuring what the
 * per-frame tree walks cost (loop phases `init`, `update`, `dispose`,
 * `transforms`, `onscreen`, `render`). Each entity is one nexus holding a
 * transform and one or more sprites, the engine's usual shape for a game
 * object. Entities are spread on a grid far larger than the view, so almost
 * all of them are off-screen and the draw cost stays small next to the walks.
 *
 * Configure with URL query parameters (or `window.nexusStressConfig`, which
 * wins), then open the scene from the main menu:
 *
 *   n        entity count                                  (default 20000)
 *   sprites  sprites per entity                            (default 1)
 *   group    entities per group nexus                      (default 100)
 *   moving   fraction of entities moved every frame        (default 0)
 *   work     fraction of entities carrying a `timer`, a
 *            component with an `update()`                  (default 0)
 *   spawn    entities created AND disposed per frame       (default 0)
 *   spacing  world units between entities. The default keeps
 *            almost all of them off screen; about 10 puts
 *            thousands on screen, to measure drawing          (default 48)
 *   static   1 = every entity that is not moved gets a
 *            `mobility: 'static'` transform                (default 0)
 *   check    1 = leave the engine's static-transform
 *            development check on. It visits every static
 *            transform every frame, so timings with it on
 *            are not what a production build does          (default 0)
 *
 * e.g. http://localhost:3000/?n=50000&sprites=4&moving=0.1&spawn=20
 *
 * Read the result from the sidebar, or call
 * `await window.nexusStress.measure(120)` for the median phase timings (ms)
 * over that many frames.
 */

const Omosuen = window.Omosuen;

const PHASES = ['init', 'update', 'dispose', 'transforms', 'onscreen', 'render', 'messages'];
const SPACING = 48;

function readConfig() {
    const q = new URLSearchParams(window.location.search);
    const num = (key, fallback) => {
        const raw = q.get(key);
        const value = raw === null ? NaN : Number(raw);
        return Number.isFinite(value) ? value : fallback;
    };
    return {
        n: num('n', 20000),
        sprites: num('sprites', 1),
        group: num('group', 100),
        moving: num('moving', 0),
        work: num('work', 0),
        spawn: num('spawn', 0),
        static: num('static', 0),
        spacing: num('spacing', SPACING),
        check: num('check', 0),
        ...(window.nexusStressConfig || {}),
    };
}

/** Live state of the running scene; replaced by each createScene(). */
let state = null;

function median(values) {
    if (values.length === 0) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

function summarize(frames) {
    // `workMean` next to the median: churn costs arrive on some frames only.
    const out = {
        frames: frames.length,
        work: median(frames.map((f) => f.workTime)),
        workMean: frames.reduce((sum, f) => sum + f.workTime, 0) / Math.max(1, frames.length),
    };
    for (const phase of PHASES) {
        out[phase] = median(frames.map((f) => f.phases[phase]));
    }
    for (const key of Object.keys(out)) {
        if (key !== 'frames') out[key] = Math.round(out[key] * 1000) / 1000;
    }
    return out;
}

function nextFrames(count) {
    return new Promise((resolve) => {
        let seen = 0;
        const step = () => (++seen >= count ? resolve() : requestAnimationFrame(step));
        requestAnimationFrame(step);
    });
}

window.nexusStress = {
    /** Resolves once every queued component has initialized. */
    async ready() {
        // `initDone` is set by the driver's first update, and the engine only
        // updates non-loader components once the init queue has drained.
        while (!state || !state.built || !state.initDone) {
            await nextFrames(5);
        }
    },
    /** Median phase timings (ms) over the next `frames` frames. */
    async measure(frames = 120) {
        await window.nexusStress.ready();
        await nextFrames(frames + 5);
        return { config: state.config, ...summarize(Omosuen.getFrameHistory(frames)) };
    },
};

Omosuen.registerHtmlConstructor('nexusStressTest', () => `
    <div class="sidebar">
        <button id="btn-back" class="sidebar-back-button">← Back</button>
        <h1 class="sidebar-title">Nexus Stress Test</h1>
        <div class="sidebar-section">
            <div id="stress-config" class="sidebar-status"></div>
        </div>
        <div class="sidebar-section">
            <div id="stress-timings" class="sidebar-status" style="font-family: monospace; white-space: pre;"></div>
        </div>
    </div>
`);

Omosuen.registerBinding('backToMenuFromNexusStress', async () => {
    if (state) state.stopped = true;
    Omosuen.setProfilingEnabled(false);
    // Back to the bundle's default for the other scenes.
    Omosuen.setConfig({ checkStaticTransforms: undefined });
    await Omosuen.switchScene('main-menu');
});

async function createEntity(parent, index, config, moves = false) {
    const cols = Math.ceil(Math.sqrt(config.n));
    const nexus = await Omosuen.newComponent('nexus', { name: `E${index}` }, parent);
    const transform = await Omosuen.newComponent('transform', {
        mobility: config.static && !moves ? 'static' : 'dynamic',
        name: `E${index} T`,
        position: new Omosuen.Vector3D(
            (index % cols) * config.spacing,
            0,
            Math.floor(index / cols) * config.spacing,
        ),
    }, nexus);
    for (let s = 0; s < config.sprites; s++) {
        await Omosuen.newComponent('sprite', {
            name: `E${index} S${s}`,
            textureMapKeys: { albedo: 'objects', normal: '', material: '', emission: '' },
            frame: { albedo: 0, normal: 0, material: 0, emission: 0 },
            anchor: new Omosuen.Vector2D(8, 32),
            tint: new Omosuen.Vector4D(1, 1, 1, 1),
            opacity: 1.0,
            renderOrder: s,
        }, nexus);
    }
    return { nexus, transform };
}

// Per-frame driver, run by the engine's own update pass: moves the moving
// entities and keeps the spawn/dispose churn going.
function drive(_nexus, dt) {
    const s = state;
    if (!s || !s.built || s.stopped) return;

    s.initDone = true;
    s.clock += dt;
    const wobble = Math.sin(s.clock / 500) * 4;
    for (let i = 0; i < s.movers.length; i++) {
        s.movers[i].position.y = wobble;
    }

    if (s.config.spawn > 0 && !s.spawning) {
        s.spawning = true;
        (async () => {
            for (let i = 0; i < s.config.spawn && !s.stopped; i++) {
                s.churn.push(await createEntity(s.churnGroup, s.nextIndex++ % s.config.n, s.config));
            }
            while (s.churn.length > s.config.spawn * 4) {
                Omosuen.markForDisposal(s.churn.shift().nexus);
            }
            s.spawning = false;
        })();
    }
}

function startReadout(s) {
    const configEl = document.getElementById('stress-config');
    if (configEl) {
        const c = s.config;
        configEl.innerHTML =
            `Entities: ${c.n} (${c.sprites} sprite${c.sprites === 1 ? '' : 's'} each, ${c.group} per group)<br>` +
            `Moving: ${Math.round(c.moving * c.n)} &nbsp; With update work: ${Math.round(c.work * c.n)}<br>` +
            `Spawn + dispose per frame: ${c.spawn}`;
    }
    const tick = () => {
        if (s.stopped || state !== s) return;
        const el = document.getElementById('stress-timings');
        if (el) {
            if (!s.built) {
                el.textContent = `building… ${s.created} / ${s.config.n}`;
            } else {
                const r = summarize(Omosuen.getFrameHistory(120));
                el.textContent =
                    `median ms over ${r.frames} frames\n` +
                    `work        ${r.work.toFixed(2)}\n` +
                    PHASES.map((p) => `${p.padEnd(11)} ${r[p].toFixed(2)}`).join('\n');
            }
        }
        setTimeout(tick, 500);
    };
    setTimeout(tick, 500);
}

export async function createScene() {
    const config = readConfig();
    if (state) state.stopped = true;
    const s = {
        config,
        built: false,
        initDone: false,
        stopped: false,
        created: 0,
        clock: 0,
        movers: [],
        churn: [],
        churnGroup: null,
        nextIndex: 0,
        spawning: false,
    };
    state = s;

    const scene = await Omosuen.newComponent('nexus', { name: 'Nexus Stress Test Scene' });

    const atlasManager = await Omosuen.newComponent('atlas-manager', {
        name: 'AtlasManager',
        config: { atlasSize: 2048, maxAtlases: 4, padding: 1 },
    }, scene);

    await Omosuen.newComponent('texture-map', {
        textureMapKey: 'objects',
        name: 'Objects Tileset (Tree only)',
        filePath: './assets/objects.png',
        imageType: [new Omosuen.Vector4D(0, 0, 16, 32)],
        atlasManager,
    }, scene);

    const viewport = await Omosuen.newComponent('viewport', {
        name: 'Stress Viewport',
        width: window.innerWidth,
        height: window.innerHeight,
        offsetX: 0,
        offsetY: 0,
        backgroundColor: new Omosuen.Vector4D(0.05, 0.05, 0.1, 1.0),
    }, scene);
    viewport.container.style.left = '0';
    viewport.container.style.top = '0';
    viewport.container.style.width = '100%';
    viewport.container.style.height = '100%';
    viewport.canvas.style.width = '100%';
    viewport.canvas.style.height = '100%';

    const cols = Math.ceil(Math.sqrt(config.n));
    const centre = (cols * config.spacing) / 2;
    const cameraNexus = await Omosuen.newComponent('nexus', { name: 'Stress Camera Nexus' }, scene);
    await Omosuen.newComponent('transform', {
        mobility: 'dynamic',
        name: 'Camera Transform',
        position: new Omosuen.Vector3D(centre, 80, centre),
    }, cameraNexus);
    await Omosuen.newComponent('camera', {
        name: 'Main Camera',
        viewportRef: 'Stress Viewport',
        zoom: 1,
        axonometricAngle: 30,
        pixelScale: 2,
    }, cameraNexus);

    const lightNexus = await Omosuen.newComponent('nexus', { name: 'Ambient Light Nexus' }, scene);
    await Omosuen.newComponent('light', {
        name: 'Ambient Light',
        lightType: 'ambient',
        color: new Omosuen.Vector3D(1, 1, 1),
        brightness: 1,
    }, lightNexus);

    await Omosuen.newComponent('ui-overlay', {
        name: 'Nexus Stress UI',
        htmlConstructorKey: 'nexusStressTest',
        bindings: [
            { selector: '#btn-back', onActions: ['click'], methodKey: 'backToMenuFromNexusStress' },
        ],
    }, scene);

    // Registered per scene build, not at module top level: disposing a
    // component unregisters its `updateOverride` method, so the previous
    // run's teardown removed it.
    Omosuen.registerMethod('nexus', 'nexusStressDrive', drive);
    await Omosuen.newComponent('nexus', {
        name: 'Stress Driver',
        updateOverride: 'nexusStressDrive',
    }, scene);

    // Off unless asked for: the check walks every static transform each frame,
    // which is the very cost this scene measures the absence of.
    Omosuen.setConfig({ checkStaticTransforms: config.check > 0 });

    const entities = await Omosuen.newComponent('nexus', { name: 'Entities' }, scene);
    s.churnGroup = await Omosuen.newComponent('nexus', { name: 'Churn' }, entities);

    const movingCount = Math.round(config.moving * config.n);
    const workEvery = config.work > 0 ? Math.max(1, Math.round(1 / config.work)) : 0;
    let group = null;
    for (let i = 0; i < config.n; i++) {
        if (i % config.group === 0) {
            group = await Omosuen.newComponent('nexus', { name: `Group ${i / config.group}` }, entities);
        }
        const entity = await createEntity(group, i, config, i < movingCount);
        if (i < movingCount) s.movers.push(entity.transform);
        if (workEvery > 0 && i % workEvery === 0) {
            await Omosuen.newComponent('timer', { name: `E${i} Timer` }, entity.nexus);
        }
        s.created = i + 1;
    }
    s.built = true;

    Omosuen.setProfilingEnabled(true);
    startReadout(s);
    return scene;
}
