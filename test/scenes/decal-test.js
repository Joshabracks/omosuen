/**
 * Decal Test Scene
 *
 * A decal is a single image projected onto cell-map terrain by the cell
 * fragment shader. This scene checks the two things a headless test cannot:
 * that the projection actually reaches the screen, and that fog-of-war holds a
 * decal change back until the player sees the place it happened.
 *
 * ── How the assertions see ──────────────────────────────────────────────────
 *
 * Everything is a whole-frame pixel comparison with the scout (the scene's one
 * vision source) standing at a fixed spot. The scout only ever stands at A or
 * B, which are far enough apart that neither sees the other, and a reference
 * frame is captured at each before any decal exists. "Nothing changed on
 * screen" is then `diff === 0` against the right reference and "something
 * did" is a few dozen pixels or more -- no world-to-screen projection needed,
 * so the assertions cannot drift from the camera maths they would otherwise
 * have to copy.
 *
 * The fog cases all run on REMEMBERED ground (seen once, not in view now).
 * Never-seen ground is not drawn at all, so a decal there proves nothing.
 */

const Omosuen = window.Omosuen;

// ── Fixture constants ────────────────────────────────────────────────────────

const CELL = 32;
const MAP_W = 20;
const MAP_H = 4;
const MAP_D = 12;

const VIEW_W = 800;
const VIEW_H = 520;

const GROUND_FRAME = 21 * 25 + 9; // a solid grass tile from 16x16_tiles.png
const GROUND_TOP = CELL; // world Y of the ground's top face

// The wall: one cell thick, two tall, standing on the ground near A.
const WALL_X = 2;
const WALL_Z0 = 4;
const WALL_Z1 = 8;

// Scout stations. 320 apart with a 96 radius: disjoint by a wide margin.
const VISION_RADIUS = 96;
const A = { x: 5.5 * CELL, y: GROUND_TOP + 16, z: 6 * CELL };
const B = { x: 15.5 * CELL, y: GROUND_TOP + 16, z: 6 * CELL };

const PERF_COUNT = 5000;

// ── Assertion harness ────────────────────────────────────────────────────────

const results = [];

function record(label, pass, detail) {
    results.push({ n: results.length + 1, label, pass, detail: detail ?? '' });
    renderResults(true);
}

function renderResults(running) {
    const el = document.getElementById('dc-results');
    if (!el) return;
    const passed = results.filter((r) => r.pass).length;
    const rows = results
        .map((r) => {
            const color = r.pass ? '#5f5' : '#f66';
            const mark = r.pass ? 'PASS' : 'FAIL';
            return `<div style="color:${color};margin-bottom:2px;">
                ${String(r.n).padStart(2, ' ')}. ${mark} — ${r.label}
                ${r.detail ? `<br><span style="color:#999;padding-left:22px;">${r.detail}</span>` : ''}
            </div>`;
        })
        .join('');
    const all = passed === results.length;
    el.innerHTML = `<div style="color:${all ? '#5f5' : '#f66'};margin-bottom:6px;">
        ${passed} / ${results.length} passing${running ? ' (running…)' : ''}</div>${rows}`;
    el.dataset.done = running ? '0' : '1';
}

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
async function settle(frames = 6) {
    for (let i = 0; i < frames; i++) await nextFrame();
}

function sceneParts() {
    const scene = Omosuen.getActiveScene();
    const camera = scene.getComponentByType('camera', true);
    const vp = scene.getComponentByTypeAndName('viewport', camera.viewportRef, true);
    const fow = scene.getComponentByType('fog-of-war', true);
    const scoutNexus = scene.getComponentByTypeAndName('nexus', 'Scout', true);
    const scoutT = scoutNexus.getComponentByType('transform', true);
    const decals = scene.getComponentByType('decal-manager', true);
    return { scene, camera, gl: vp.gl, fow, scoutT, decals };
}

/** The composited frame, before any post effect. */
function capture(gl, camera) {
    const g = camera.glResources;
    const w = g.fullResolution.width;
    const h = g.fullResolution.height;
    const buf = new Uint8Array(w * h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, g.framebufferB);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return buf;
}

/** How many pixels differ visibly between two captures. */
function diff(a, b) {
    let n = 0;
    for (let i = 0; i < a.length; i += 4) {
        const d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) +
                  Math.abs(a[i + 2] - b[i + 2]);
        if (d > 6) n++;
    }
    return n;
}

/**
 * How far `mid` sits between `from` and `to`, over the pixels where those two
 * clearly differ: 0 = identical to `from`, 1 = identical to `to`. The
 * least-squares fraction, so one number summarises the whole footprint.
 * `n` is the footprint's size in pixels; `outside` counts footprint pixels
 * where `mid` is not between the two ends at all.
 */
function blendFraction(from, to, mid) {
    let num = 0;
    let den = 0;
    let n = 0;
    let outside = 0;
    for (let i = 0; i < from.length; i += 4) {
        const span = Math.abs(to[i] - from[i]) + Math.abs(to[i + 1] - from[i + 1]) +
                     Math.abs(to[i + 2] - from[i + 2]);
        if (span < 40) continue;
        n++;
        for (let c = 0; c < 3; c++) {
            const d = to[i + c] - from[i + c];
            num += (mid[i + c] - from[i + c]) * d;
            den += d * d;
            const lo = Math.min(from[i + c], to[i + c]) - 4;
            const hi = Math.max(from[i + c], to[i + c]) + 4;
            if (mid[i + c] < lo || mid[i + c] > hi) { outside++; break; }
        }
    }
    return { n, t: den > 0 ? num / den : NaN, outside };
}

/** Adds a door-image decal through the manager; returns its id. */
function addDecal(decals, id, position, options) {
    return decals.addDecal({
        id,
        position: { x: position.x, y: position.y, z: position.z },
        textureMapKey: 'door',
        frame: 0,
        ...options,
    });
}

async function runAssertions() {
    results.length = 0;
    renderResults(true);
    const { camera, gl, fow, scoutT, decals } = sceneParts();
    const shot = async (frames = 8) => {
        await settle(frames);
        return capture(gl, camera);
    };
    const stand = async (at) => {
        scoutT.setPosition(at.x, at.y, at.z);
        return shot(24);
    };

    decals.clearDecals();
    fow.clearDecalMemory();
    while (gl.getError() !== gl.NO_ERROR) { /* drain anything left by an earlier scene */ }

    // ── References: explore B, come back to A ───────────────────────────────
    const refB = await stand(B);
    const refA = await stand(A);
    const refA2 = await shot(8);
    record('a decal-free scene renders, and a still frame is stable',
        diff(refA, refA2) === 0 && refA.some((v, i) => i % 4 !== 3 && v > 40),
        `${diff(refA, refA2)} px differ between two still frames`);
    record('A and B cannot see each other', diff(refA, refB) > 500,
        `${diff(refA, refB)} px differ between the two stations`);

    // ── The manager itself ──────────────────────────────────────────────────
    // Decals are records in the manager, not components: no nexus, no
    // transform, nothing added to the scene tree.
    const treeBefore = sceneParts().scene.components.length;
    const probe = addDecal(decals, 'probe', B, { visible: false, opacity: 7 });
    const got = decals.getDecal(probe);
    got.position.x = -999; // a copy: must not write through
    record('a decal is a record in the manager, not a component',
        probe === 'probe' && decals.hasDecal('probe') && decals.decalCount() === 1 &&
        got.opacity === 1 && decals.getDecal(probe).position.x === B.x &&
        sceneParts().scene.components.length === treeBefore,
        `id "${probe}", ${decals.decalCount()} decal, scene tree ${treeBefore} -> ${sceneParts().scene.components.length} components`);
    record('a hidden decal draws nothing', diff(refA, await shot()) === 0);
    decals.removeDecal(probe);

    // Saved with the manager, ids and all. (This is called with the Proxy, the
    // way a game would -- the set is keyed by the raw object underneath.)
    addDecal(decals, 'saved', B, { visible: false, rotation: 1.5, size: { x: 5, y: 6 } });
    const json = JSON.parse(JSON.stringify(Omosuen.DecalManagerSerializer.serialize(decals)));
    const back = Omosuen.DecalManagerSerializer.deserialize(json);
    const again = back.component
        ? Omosuen.DecalManagerSerializer.serialize(back.component) : { decals: [] };
    record('decals are saved and loaded with their manager',
        json.decals.length === 1 && json.decals[0].id === 'saved' &&
        JSON.stringify(json.decals) === JSON.stringify(again.decals),
        `${json.decals.length} saved, ${again.decals.length} loaded back`);
    decals.removeDecal('saved');

    // ── Fog: add out of sight ───────────────────────────────────────────────
    const atB = { x: B.x, y: GROUND_TOP, z: B.z + 40 };
    const d2 = addDecal(decals, 'remembered', atB, {});
    let now = await shot();
    record('a decal added on remembered ground does not appear',
        diff(refA, now) === 0, `${diff(refA, now)} px changed`);

    const seenB = await stand(B);
    record('…until the scout sees the spot', diff(refB, seenB) > 50,
        `${diff(refB, seenB)} px changed at B`);

    const memA = await stand(A);
    record('it stays in memory after the scout leaves', diff(refA, memA) > 20,
        `${diff(refA, memA)} px differ from the decal-free memory`);

    // ── Fog: change out of sight ────────────────────────────────────────────
    decals.setDecal(d2, { tint: { x: 1, y: 0.1, z: 0.1, w: 1 } });
    now = await shot();
    record('a recolour out of sight leaves the remembered look alone',
        diff(memA, now) === 0, `${diff(memA, now)} px changed`);
    const seenB2 = await stand(B);
    record('…and shows once seen', diff(seenB, seenB2) > 20,
        `${diff(seenB, seenB2)} px changed at B`);
    const memA2 = await stand(A);

    // ── Fog: remove out of sight, and the save/load of that memory ──────────
    decals.removeDecal(d2);
    now = await shot();
    record('a decal removed out of sight is still remembered (a ghost)',
        diff(memA2, now) === 0, `${diff(memA2, now)} px changed`);

    const saved = JSON.parse(JSON.stringify(fow.exportDecalMemory()));
    record('exportDecalMemory carries the ghost, as plain JSON',
        saved.version === 1 && saved.ghosts.length === 1,
        `version ${saved.version}, ${saved.ghosts.length} ghost(s), ${saved.held.length} held`);

    fow.clearDecalMemory();
    now = await shot();
    record('clearDecalMemory forgets it', diff(refA, now) === 0,
        `${diff(refA, now)} px differ from the decal-free memory`);

    fow.importDecalMemory(saved);
    now = await shot();
    record('importDecalMemory brings the remembered decal back, pixel for pixel',
        diff(memA2, now) === 0, `${diff(memA2, now)} px differ from before the clear`);

    now = await stand(B);
    record('the ghost clears when the scout looks at where it was',
        diff(refB, now) === 0, `${diff(refB, now)} px differ from decal-free B`);
    now = await stand(A);
    record('…and stays cleared', diff(refA, now) === 0, `${diff(refA, now)} px`);

    // ── Fog: opting out ─────────────────────────────────────────────────────
    // ── Fog memory across a rebuild: decals come back under the same ids ────
    const d4 = addDecal(decals, 'rebuilt', atB, {});
    await stand(B);
    const memA3 = await stand(A);
    decals.setDecal(d4, { tint: { x: 0.1, y: 0.1, z: 1, w: 1 } });
    await shot();
    const saved2 = JSON.parse(JSON.stringify(fow.exportDecalMemory()));
    const rebuiltFrom = decals.getDecal(d4);
    decals.clearDecals();
    fow.clearDecalMemory();
    await shot();
    decals.addDecal(rebuiltFrom);
    const reconnected = fow.importDecalMemory(saved2);
    now = await shot();
    record('a held look finds its decal again by id after a rebuild',
        saved2.held.length === 1 && saved2.held[0].id === 'rebuilt' &&
        reconnected === 1 && diff(memA3, now) === 0,
        `${saved2.held.length} held ("${saved2.held[0] && saved2.held[0].id}"), ${reconnected} reconnected, ${diff(memA3, now)} px differ from before`);
    decals.clearDecals();
    fow.clearDecalMemory();
    await shot();

    const d3 = addDecal(decals, 'untracked', atB, { trackedByFog: false });
    now = await shot();
    record('trackedByFog:false appears at once, even out of sight',
        diff(refA, now) > 20, `${diff(refA, now)} px changed`);
    decals.removeDecal(d3);
    now = await shot();
    record('…and disappears at once', diff(refA, now) === 0, `${diff(refA, now)} px`);

    // ── Projection: ground, then the wall beside it ─────────────────────────
    addDecal(decals, 'ground', { x: A.x + 16, y: GROUND_TOP, z: A.z + 40 }, {
        rotation: Math.PI / 2,
    });
    const withGround = await shot();
    record('a decal in plain sight is drawn the frame it is added',
        diff(refA, withGround) > 200, `${diff(refA, withGround)} px changed`);

    addDecal(decals, 'wall', {
        x: (WALL_X + 1) * CELL, y: GROUND_TOP + CELL, z: 6 * CELL,
    }, {
        normal: { x: 1, y: 0, z: 0 },
        size: { x: 48, y: 56 },
        depth: 8,
    });
    const withWall = await shot();
    record('a decal with a sideways normal lands on the wall',
        diff(withGround, withWall) > 200, `${diff(withGround, withWall)} px changed`);

    // Same image, half as opaque, over the ground decal.
    const over = addDecal(decals, 'overlay', { x: A.x + 16, y: GROUND_TOP, z: A.z + 40 }, {
        tint: { x: 0.2, y: 0.4, z: 1, w: 1 },
        size: { x: 32, y: 32 },
        renderOrder: 5,
    });
    const withOver = await shot();
    decals.setDecal(over, { renderOrder: -5 });
    const under = await shot();
    record('renderOrder decides which of two overlapping decals is on top',
        diff(withWall, withOver) > 50 && diff(withOver, under) > 50,
        `on top: ${diff(withWall, withOver)} px changed; moved underneath: ${diff(withOver, under)} px changed back`);

    // ── Partial opacity ─────────────────────────────────────────────────────
    // A solid tile (the ground's own frame, tinted) so the image's alpha is 1
    // everywhere and `opacity` is the only thing letting anything through.
    // Each case is measured against the same decal at opacity 0 and 1: the
    // half-opaque frame must sit about halfway between them on every pixel
    // of the footprint. Both decals are left on screen to look at.
    const beforeOpacity = await shot();
    const glassAt = { x: A.x - 25, y: GROUND_TOP, z: A.z - 45 };
    const glassLook = {
        textureMapKey: 'tiles',
        frame: GROUND_FRAME,
        size: { x: 36, y: 36 },
        tint: { x: 1, y: 0.15, z: 1, w: 1 },
    };
    const glass = addDecal(decals, 'glass', glassAt, { ...glassLook, opacity: 1 });
    const glassSolid = await shot();
    decals.setDecal(glass, { opacity: 0.5 });
    const glassHalf = await shot();
    let f = blendFraction(beforeOpacity, glassSolid, glassHalf);
    record('a half-opaque decal lets half of the ground show through',
        f.n > 150 && f.t > 0.4 && f.t < 0.6 && f.outside === 0,
        `blend ${f.t.toFixed(3)} over ${f.n} px (0 = bare ground, 1 = opaque decal), ` +
        `${f.outside} px outside that range`);

    decals.setDecal(glass, { opacity: 0.25 });
    const glassQuarter = await shot();
    const q = blendFraction(beforeOpacity, glassSolid, glassQuarter);
    record('opacity is proportional: a quarter shows a quarter',
        q.t > 0.17 && q.t < 0.33 && q.outside === 0, `blend ${q.t.toFixed(3)} over ${q.n} px`);
    decals.setDecal(glass, { opacity: 0.5 });

    // Over another decal: what shows through is the decal beneath, not ground.
    const baseAt = { x: A.x + 30, y: GROUND_TOP, z: A.z - 45 };
    addDecal(decals, 'glass-base', baseAt, {
        ...glassLook, tint: { x: 0.25, y: 0.25, z: 1, w: 1 }, renderOrder: 1,
    });
    const baseOnly = await shot();
    const film = addDecal(decals, 'glass-film', { x: baseAt.x + 12, y: baseAt.y, z: baseAt.z }, {
        ...glassLook, tint: { x: 1, y: 1, z: 0.1, w: 1 }, renderOrder: 2, opacity: 1,
    });
    const filmSolid = await shot();
    decals.setDecal(film, { opacity: 0.5 });
    const filmHalf = await shot();
    f = blendFraction(baseOnly, filmSolid, filmHalf);
    record('a half-opaque decal over another decal blends with the one beneath',
        f.n > 150 && f.t > 0.4 && f.t < 0.6 && f.outside === 0,
        `blend ${f.t.toFixed(3)} over ${f.n} px (0 = what was under it, 1 = opaque), ` +
        `${f.outside} px outside that range`);

    // The tint's alpha is a second opacity: 0.5 x 0.5 shows a quarter.
    decals.setDecal(film, { tint: { x: 1, y: 1, z: 0.1, w: 0.5 } });
    const filmQuarter = await shot();
    f = blendFraction(baseOnly, filmSolid, filmQuarter);
    record('tint alpha multiplies with opacity',
        f.t > 0.17 && f.t < 0.33 && f.outside === 0, `blend ${f.t.toFixed(3)} over ${f.n} px`);
    decals.setDecal(film, { tint: { x: 1, y: 1, z: 0.1, w: 1 } });
    await shot();

    const err = gl.getError();
    record('no GL errors', err === gl.NO_ERROR, `gl.getError() = ${err}`);
    renderResults(false);
}

// ── Performance: thousands of decals ─────────────────────────────────────────

let perfIds = [];

async function runPerf() {
    const out = document.getElementById('dc-perf');
    const say = (t) => { if (out) out.textContent = t; };
    const { gl, decals } = sceneParts();

    const frameMs = async (frames) => {
        await settle(10);
        const t0 = performance.now();
        await settle(frames);
        return (performance.now() - t0) / frames;
    };
    // The engine's own work per frame, which a vsync-capped frame time hides.
    const workMs = async (frames) => {
        Omosuen.setProfilingEnabled(true);
        await settle(5);
        let sum = 0;
        for (let i = 0; i < frames; i++) {
            await nextFrame();
            sum += Omosuen.getLastFrameProfile().workTime;
        }
        Omosuen.setProfilingEnabled(false);
        return sum / frames;
    };

    if (perfIds.length > 0) {
        for (const id of perfIds) decals.removeDecal(id);
        perfIds = [];
        say('cleared');
        return;
    }

    const countUploads = async (frames) => {
        let uploads = 0;
        const origSub = gl.texSubImage2D;
        const origImg = gl.texImage2D;
        gl.texSubImage2D = function (...a) { uploads++; return origSub.apply(gl, a); };
        gl.texImage2D = function (...a) { uploads++; return origImg.apply(gl, a); };
        await settle(frames);
        gl.texSubImage2D = origSub;
        gl.texImage2D = origImg;
        return uploads;
    };

    const before = await frameMs(60);
    const workBefore = await workMs(60);
    const uploadsBefore = await countUploads(120);
    const marks = [3 * 25 + 2, 3 * 25 + 3, 21 * 25 + 10, 5 * 25 + 5];
    const batch = [];
    for (let i = 0; i < PERF_COUNT; i++) {
        batch.push({
            position: {
                x: Math.random() * MAP_W * CELL, y: GROUND_TOP, z: Math.random() * MAP_D * CELL,
            },
            textureMapKey: 'tiles',
            frame: marks[i % marks.length],
            size: { x: 12, y: 12 },
            rotation: Math.random() * 6.28,
            opacity: 0.8,
        });
    }
    const t0 = performance.now();
    perfIds = decals.addDecals(batch);
    const addMs = performance.now() - t0;

    // Texture uploads on frames where nothing changes. The fog shape store
    // uploads every frame with or without decals, hence the before/after:
    // decals must add nothing to it.
    await settle(30);
    const after = await frameMs(60);
    const workAfter = await workMs(60);
    const uploadsAfter = await countUploads(120);

    const text = `${PERF_COUNT} decals added in ${addMs.toFixed(1)} ms — ` +
        `frame ${before.toFixed(2)} → ${after.toFixed(2)} ms, ` +
        `engine work ${workBefore.toFixed(2)} → ${workAfter.toFixed(2)} ms; ` +
        `texture uploads over 120 still frames: ${uploadsBefore} before, ${uploadsAfter} with decals`;
    say(text);
    console.log(`[Decal Test] ${text}`);
}

// ── UI ───────────────────────────────────────────────────────────────────────

Omosuen.registerHtmlConstructor('decalTest', () => `
    <div class="sidebar" style="width:440px;">
        <button id="btn-back" class="sidebar-back-button">← Back</button>
        <h1 class="sidebar-title">Decals</h1>
        <div class="sidebar-section">
            <div class="sidebar-status" style="font-size:12px;line-height:1.5;">
                Images projected onto terrain by the cell shader, held back by
                fog-of-war until the place they changed is seen.
            </div>
        </div>
        <div class="sidebar-section">
            <button id="dc-run" class="menu-button">Re-run assertions</button>
            <button id="dc-a" class="menu-button">Scout → A</button>
            <button id="dc-b" class="menu-button">Scout → B</button>
            <button id="dc-perf-btn" class="menu-button">Spawn / clear ${PERF_COUNT} decals</button>
            <div id="dc-perf" class="sidebar-status" style="font-size:11px;"></div>
        </div>
        <div class="sidebar-section">
            <div id="dc-results" class="sidebar-status"
                 style="font-size:11px;line-height:1.4;">running…</div>
        </div>
    </div>
`);

Omosuen.registerBinding('dcBack', async () => {
    perfIds = [];
    await Omosuen.switchScene('main-menu');
});
Omosuen.registerBinding('dcRun', () => { void runAssertions(); });
Omosuen.registerBinding('dcPerf', () => { void runPerf(); });
Omosuen.registerBinding('dcToA', () => {
    sceneParts().scoutT.setPosition(A.x, A.y, A.z);
});
Omosuen.registerBinding('dcToB', () => {
    sceneParts().scoutT.setPosition(B.x, B.y, B.z);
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
        for (let y = 1; y <= 2; y++) {
            shapeMap.set(new Omosuen.Vector3D(WALL_X, y, z), 1);
            materialMap.set(new Omosuen.Vector3D(WALL_X, y, z), 2);
        }
    }
    return { materialMap, shapeMap };
}

export async function createScene() {
    const scene = await Omosuen.newComponent('nexus', { name: 'Decal Test Scene' });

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
    await Omosuen.newComponent('texture-map', {
        textureMapKey: 'door',
        name: 'Door',
        filePath: './assets/door.png',
        atlasManager,
    }, scene);

    await Omosuen.newComponent('viewport', {
        name: 'Decal Viewport',
        width: VIEW_W,
        height: VIEW_H,
        offsetX: window.innerWidth / 2 - VIEW_W / 2 + 200,
        offsetY: window.innerHeight / 2 - VIEW_H / 2,
        backgroundColor: new Omosuen.Vector4D(0, 0, 0, 1),
        autoResize: false,
    }, scene);

    const cameraNexus = await Omosuen.newComponent('nexus', { name: 'Camera Nexus' }, scene);
    await Omosuen.newComponent('transform', {
        mobility: 'dynamic',
        name: 'Camera Transform',
        position: new Omosuen.Vector3D((MAP_W * CELL) / 2, CELL * 6, (MAP_D * CELL) / 2),
    }, cameraNexus);
    await Omosuen.newComponent('camera', {
        name: 'Main Camera',
        viewportRef: 'Decal Viewport',
        zoom: 0.8,
        pixelScale: 2,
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

    // Fog, and the one vision source the assertions walk between A and B.
    // 'distance' keeps a still frame exactly stable, which the pixel
    // comparisons rely on; decal tracking does not depend on the mode.
    await Omosuen.newComponent('fog-of-war', {
        name: 'Fog Of War',
        memory: 'full',
        visionMode: 'distance',
    }, scene);
    // Every decal in the scene lives in this one component.
    await Omosuen.newComponent('decal-manager', { name: 'Decals' }, scene);

    const scout = await Omosuen.newComponent('nexus', { name: 'Scout' }, scene);
    await Omosuen.newComponent('transform', {
        mobility: 'dynamic',
        name: 'Scout Transform',
        position: new Omosuen.Vector3D(A.x, A.y, A.z),
    }, scout);
    await Omosuen.newComponent('vision-source', {
        name: 'Scout Vision',
        radius: VISION_RADIUS,
        fadeWidth: 16,
    }, scout);

    const ui = await Omosuen.newComponent('ui-overlay', {
        name: 'Decal Test UI',
        htmlConstructorKey: 'decalTest',
        bindings: [
            { selector: '#btn-back', onActions: ['click'], methodKey: 'dcBack' },
            { selector: '#dc-run', onActions: ['click'], methodKey: 'dcRun' },
            { selector: '#dc-a', onActions: ['click'], methodKey: 'dcToA' },
            { selector: '#dc-b', onActions: ['click'], methodKey: 'dcToB' },
            { selector: '#dc-perf-btn', onActions: ['click'], methodKey: 'dcPerf' },
        ],
    }, scene);
    scene.addComponent(ui);

    setTimeout(() => { void runAssertions(); }, 1500);

    console.log('[Decal Test] Scene created');
    return scene;
}
