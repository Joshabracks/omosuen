# Omosuen

An axonometric game engine with an orbiting orthographic camera. *Etymology: **Omos**
(Greek: shoulder/axis) + **Suen** (Mesopotamian moon deity / measurement).*

Omosuen is a TypeScript engine that ships as a single self-contained UMD bundle. It
renders with WebGL2, runs hot paths (voxel meshing, visibility, audio time-stretch) in
**WASM compiled from Rust**, and is built around a data-oriented component tree.

## Highlights

- **Zero runtime dependencies.** Algorithms are hand-rolled/ported in-house; only build
  tooling (webpack, ts-loader, wasm toolchain) is external.
- **WASM-accelerated.** The render crate (cell store, greedy/smoothed meshing, solidity)
  and the audio crate (WSOLA pitch/tempo) are compiled to WASM and base64-embedded into the
  bundle at build time.
- **`file://` drop-in.** No external `.wasm` files, no `fetch`, no COOP/COEP — the UMD
  bundle runs straight off the filesystem.
- **Component + Nexus architecture.** Components are plain data; behavior is dispatched
  through a Proxy from a central method registry (data-oriented, not class instances).
- **Extensible.** Register methods, UI bindings, and whole new component types at runtime —
  including external **plugin components** (see [Official plugins](#official-plugins)).
- **Customizable voxel cells.** Per-side textures, per-cell-type smoothing, and custom per-cell
  meshes — with optional UVs and per-face coverage — all meshed (and smoothed) in WASM.

## Install

```bash
# npm / bundler — install a tagged engine release straight from GitHub
npm i github:joshabracks/omosuen#v0.24.0
```

```ts
// then import it in a bundler project — types + the wasm-embedded UMD runtime
import Omosuen, { start } from 'omosuen';
```

```html
<!-- or drop the UMD bundle in a page; defines the global `Omosuen` -->
<script src="omosuen.js"></script>
```

The production bundle (`omosuen.min.js`) is attached as an asset to each `v*` GitHub
Release. The same bundle (plus type declarations) ships inside the installable tag,
so `<script>` / `file://` users keep using the global `window.Omosuen` while bundler
users `import` it. Tags `v0.7.0`+ are npm-importable; older tags shipped source only.

## Quick start

Omosuen apps follow one shape: **initialize → register scene(s) → switch to a scene →
start the loop.** A "scene" is a module that exports `createScene()` returning a root
`nexus` with its components attached.

```html
<!-- index.html -->
<script src="omosuen.js"></script>
<script type="module" src="game.js"></script>
```

```js
// game.js
const Omosuen = window.Omosuen;

async function main() {
  await Omosuen.init();                                   // async — await before switchScene
  Omosuen.registerSceneModule('main', '/scenes/main.js'); // path served to the browser
  await Omosuen.switchScene('main');
  Omosuen.start(60);                                      // run the loop at 60 FPS
}

window.addEventListener('load', () => main());
```

```js
// scenes/main.js — registered UI + the scene factory
const Omosuen = window.Omosuen;

// HTML for a ui-overlay, referenced by key.
Omosuen.registerHtmlConstructor('mainUI', () => `
  <div style="position:absolute;inset:0;display:grid;place-items:center;color:#fff">
    <button id="hello">Say hello</button>
  </div>
`);

// Event handler for a binding, referenced by key.
Omosuen.registerBinding('sayHello', () => console.log('Hello from Omosuen!'));

export async function createScene() {
  const scene = await Omosuen.newComponent('nexus', { name: 'Main' });

  const ui = await Omosuen.newComponent('ui-overlay', {
    name: 'Main UI',
    htmlConstructorKey: 'mainUI',
    bindings: [{ selector: '#hello', onActions: ['click'], methodKey: 'sayHello' }],
  });
  scene.addComponent(ui);

  return scene;
}
```

Serve the directory over HTTP (ES-module scripts don't load from `file://`) — e.g.
`npx serve .` — and open the page. For a WebGL render scene, add a `viewport` and a
`camera`; see [test/scenes/](test/scenes/) for complete examples.

## Core concepts

**Nexus / component tree.** A `nexus` is a container node. Every component has a `parent`
and components are queried off a nexus: `getComponentByType`, `getComponentsByType`,
`getComponentByName`, `getComponentById`, and `addComponent`. Scenes are just a root nexus.

**Components are data + dispatched methods.** `newComponent(type, options, parent?)` returns
a Proxy-wrapped data object. Calling `component.someMethod(...)` dispatches to a central
registry; reading a data field is allowed only if it's in that component type's
property allowlist. On a nexus, shorthand resolves children: `nexus.sprites` (all sprites),
`nexus.camera` (first camera), `nexus.<name>` (by name).

**Uniqueness.** `ComponentUnique` controls how many instances may exist: `FALSE` (many),
`LOCAL` (one per parent nexus), `GLOBAL` (one per scene), `NAME` (one per type+name).

**The loop.** `Omosuen.start(fps)` runs init → update → render → messaging each frame across
the active scene. `stop()`, `pause()`, `resume()`, and timing getters (`getFPS()`,
`getFrameTime()`) are available.

**Rendering.** A `viewport` owns a WebGL2 canvas; a `camera` renders the scene into it
(axonometric, with zoom and pixelation). Sprites draw from atlas-packed `texture-map`s;
`cell-map` is a WASM-backed voxel grid.

**Fog of war.** One or more `vision-source` components (attached to any entity — typically
a player or party member) reveal terrain and sprites via real per-pixel line-of-sight, with
a soft radial + occlusion edge (no voxelized hard cuts). A scene-wide `fog-of-war` component
configures how previously-seen-but-not-currently-visible terrain and sprites render:
desaturated/tinted "memory" by default, fully hidden if never seen. Terrain memory is
itself two-tier — fine per-cell detail near a vision source, a coarser per-chunk color
farther away — and survives save/load. Sprites are tracked by default (`sprite.trackedByFog`):
`fog-of-war` itself drives the tracking every frame, and once a tracked sprite leaves every
vision source's sight it spawns a separate "phantom" sprite — a frozen last-seen stand-in,
memory-styled like terrain — in its place; the real sprite's own entity is never touched, so
its update/gameplay logic (patrols, AI, timers) keeps running normally while off-screen, and
the phantom disposes itself the instant vision returns to its position.

## Component catalog

Create any of these with `Omosuen.newComponent('<type>', options)`. Quick index:

| Type | Purpose |
| --- | --- |
| `nexus` | Scene container / component-tree node |
| `transform` | Position / rotation / scale (hierarchical) |
| `sprite` | Multi-channel billboard (albedo / normal / material / emission) |
| `camera` | Axonometric renderer (zoom, pixelation, orbit yaw) |
| `viewport` | WebGL2 canvas + context |
| `cell-map` | Windowed/streaming voxel grid (WASM-backed, RLE-compressed) (one per engine instance) |
| `light` | Ambient / point / spot / directional light |
| `vision-source` | Fog-of-war reveal source (soft radial + line-of-sight) |
| `fog-of-war` | Fog-of-war memory/never-viewed styling + per-frame sprite-tracking driver (one per scene) |
| `collider` | Box / sphere collision shape + queries |
| `event-collider` | Trigger volume with enter / exit / while callbacks |
| `animation-controller` | Sprite frame animation playback |
| `timer` | Countdown / repeating timer with callbacks |
| `input-controller` | Keyboard / mouse / pointer / touch / gamepad → actions |
| `texture-map` | Multi-frame texture definition (framemap or grid) |
| `atlas-manager` | Packs texture-maps into GPU atlases (one per scene) |
| `particle-manager` | Owns every particle in the scene: bursts, static emitters, effects (one per scene) |
| `particle-emitter` | A continuous particle stream that follows an entity |
| `audio-track` | Audio file reference |
| `audio-effect` | Pitch / speed / reverb / EQ / pan / spatial settings (data) |
| `audio-player` | Web Audio playback manager (one per scene) |
| `data-layer` | Typed key/value store for game state |
| `flag-manager` | Boolean flags for quests/progression (one per scene) |
| `messenger` | Inter-component messaging hub |
| `ui-overlay` | DOM overlay (HTML constructor + event bindings) |

**Common options.** Every component accepts `name: string` (required) plus the optional
advanced fields `overrideKey`, `updateOverride`, `initOverride` (swap in registered override
methods for show/hide/update/init). Options below are *in addition* to these. Defaults shown
are what the builder applies when the field is omitted. Full method sets live in each
`src/component/<type>/methods.ts`.

### Structure & state

**`nexus`** — Container/grouping node and scene root; holds child components, supports a
`paused` state. No options beyond the common ones.

**`transform`** — 3D position, rotation (Euler, radians), and scale; composes hierarchically.
- `position?: Vector3D` (default `(0,0,0)`)
- `rotation?: Vector3D` (default `(0,0,0)`)
- `scale?: Vector3D` (default `(1,1,1)`)

**`data-layer`** — Typed key/value store; enforces a consistent type per key (string, number,
boolean, Vector2D/3D/4D). No options beyond the common ones (starts empty).

**`flag-manager`** — Set of boolean string flags for quest/progression state. *Unique: one per
scene.* No options beyond the common ones (starts empty).

**`messenger`** — Message hub for inter-component communication (pattern-routed).
- `listeners?: ListenerConfig[]` (default `[]`) — each `{ pattern: string | RegExp | ALL_MESSAGES | ANY_MESSAGES, callbackKey: string }`; `callbackKey` resolves a function registered via `registerMethod('message-listener', key, fn)`.

### Spatial & physics

**`collider`** — Box (AABB/OBB) or sphere collision shape with queries.
- `shape?: 'box' | 'sphere'` (default `'box'`)
- `size?: Vector3D` (default `(0.5,0.5,0.5)`) — box half-extents
- `radius?: number` (default `0.5`) — sphere radius
- `offset?: Vector3D` (default `(0,0,0)`) — local offset from the transform

**`event-collider`** — Trigger volume that fires enter/exit/while callbacks when tracked
colliders overlap it. Same geometry options as `collider`:
- `shape?: 'box' | 'sphere'` (default `'box'`), `size?: Vector3D` (default `(0.5,0.5,0.5)`), `radius?: number` (default `0.5`), `offset?: Vector3D` (default `(0,0,0)`)

### Rendering

**`viewport`** — WebGL2 canvas + rendering context (the render surface).
- `width?: number` (default `800`), `height?: number` (default `600`)
- `offsetX?: number` (default `0`), `offsetY?: number` (default `0`) — placement on screen
- `backgroundColor?: Vector4D` (default `(0,0,0,1)`)

**`camera`** — Axonometric renderer into a viewport; pixel-perfect zoom and orbit yaw.
*Unique: one per parent nexus.*
- `viewportRef: string` (**required**) — name of the viewport to render into
- `zoom?: number` (default `1.0`), `pixelScale?: number` (default `2.0`)
- `axonometricAngle?: number` (default `30`) — pitch, degrees
- `orbitYaw?: number` (default `0`) — degrees, rotates world X/Z around +Y before the
  orthographic projection; `0` matches the original fixed-azimuth view. Set via
  `setOrbitYaw(degrees)` or `orbitBy(deltaDegrees)`. Still no perspective/FOV or free
  6DOF — the projection stays orthographic-axonometric, only the azimuth moves.
- `postEffects?: PostEffectOptions[]` (default: none) — an ordered post-process chain applied
  to the finished frame. See **Post-process effects** below. Nothing is allocated when no
  chain is configured.
- The camera's offscreen framebuffer (used for pixel-perfect zoom) is only recomputed on
  `setZoom`/`setPixelScale`, not automatically when the viewport resizes. Call
  `resize()` after resizing the viewport (e.g. from a `window.resize` listener) to
  re-sync it — otherwise the rendered image stretches/squashes to the new canvas size.

**Post-process effects.** `camera.postEffects` is an ordered array of fragment shaders run over
the composited frame (terrain + sprites) before it reaches the screen. Each stage reads the
previous stage's colour plus a set of per-texel mask channels, and writes one colour.

```js
camera.setPostEffects([
  { name: 'tint', fragment: mySource, uniforms: { strength: 0.5 } },
]);
camera.setPostEffectUniform('tint', 'strength', 0.8); // next frame, no recompile
camera.setPostEffectEnabled('tint', false);           // skip this stage
camera.setPostEffects(null);                          // drop the chain, free its targets
```

Each `PostEffectOptions` is `{ name, fragment? | fragmentKey?, enabled?, uniforms? }`. Supply
**either** `fragment` (raw GLSL) **or** `fragmentKey` (a key registered via
`registerMethod('post-effect', key, source)`). Only keyed stages survive save/load — the same
tradeoff `cell-map`'s `generateCell` documents — and `serialize()` warns about any raw-source
stage it has to drop. A stage that fails to compile is skipped with a console error; it never
black-screens the frame.

Stages are GLSL ES 3.00 (`#version 300 es` is prepended if you omit it) and receive:

| Uniform | Type | Meaning |
| --- | --- | --- |
| `u_color` | `sampler2D` | previous stage's output; the composited frame at stage 0 |
| `u_ids` | `highp usampler2D` | `.r` = cell material index, `.g` = sprite `shaderId`, `.b` = cell region index (see below), `.a` = reserved |
| `u_aux` | `sampler2D` | `.r` = sprite coverage 0–1, `.g` = fog-of-war visibility 0–1, `.b` = sprite material mask (the `material` texture's B channel — see below) |
| `u_depth` | `sampler2D` | linear depth, at **base** resolution — sample via the bridge below |
| `u_depthUvScale` / `u_depthUvOffset` | `vec2` | maps a full-res UV into `u_depth` |
| `u_resolution` / `u_texelSize` | `vec2` | full-res size, and `1.0 / size` |
| `u_time` / `u_frame` / `u_stageIndex` | `float` / `int` / `int` | seconds, frame counter, position in the chain |
| `u_orbitYaw` / `u_axonometricAngle` / `u_zoom` / `u_pixelScale` | `float` | camera state |
| `u_cameraWorldPos` / `u_cellSize` | `vec3` | for world-space reconstruction |
| `v_uv` | `in vec2` | fullscreen quad UV |
| `fragColor` | `out vec4` | the stage's output |

Uniform names starting with `u_` are reserved; your own uniforms must use any other prefix.
Camera state is provided so a screen-space effect can stay locked to the world as the camera
orbits — much harder to retrofit than to use.

Three things that are easy to get wrong:

- **Ids are 16-bit, so compare them as `highp` integers.** `mediump int` only reaches ±32767 and
  `mediump float` is exact only to 2048; round-tripping an id through a `mediump float` corrupts
  it silently. Declare `precision highp int;`.
- **`cell_index` is the literal material index**, so material 0 is real and reads as 0 just like
  empty space. To ask *"is there terrain here?"* use depth: `u_depth >= 1.0` means nothing was
  drawn. Likewise, sprite id **0 means "no sprite"** — a per-id rule like `id % 2u == 0u` matches
  every terrain texel unless you guard it with `id > 0u`.
- **`sprite_index` and sprite coverage answer different questions and can disagree.** Ids live on
  an integer attachment and do not blend, so a sprite fragment stamps its id whatever its alpha;
  coverage blends, so a nearly-transparent fragment contributes ~0 coverage while still owning
  the id. Key off the id for *which* sprite, off coverage for *how much of it is visible* —
  using coverage as a mix factor is also what makes soft sprite edges fade rather than clip.

A copyable starting point that references every input and is a provable no-op ships at
[`src/component/camera/shader/post-effect-template.frag`](src/component/camera/shader/post-effect-template.frag).
Worked examples, plus a 22-assertion conformance suite, live in
[`test/scenes/post-process-test.js`](test/scenes/post-process-test.js) (Post-Process Chain Test
in the browser harness).

Memory: a configured chain allocates two full-resolution colour targets plus the mask
attachments. Nothing is allocated while `postEffects` is unset.

**`sprite`** — Multi-channel billboard; per-channel frame selection, tint, opacity, optional
silhouette, material-driven specular and emission. *Unique: one per parent nexus.*
- `textureMapKeys?: { albedo?, normal?, material?, emission?: string }` (default all empty) — which texture-maps feed each channel. `material` is `R=metallic, G=roughness`, driving a cheap Blinn-Phong specular highlight (metallic gates it — non-metal sprites are unaffected). Build one with `packMaterial` rather than merging channels by hand — see **Channel packing** below.
- `frame?: { albedo?, normal?, material?, emission?: number }` (default all `0`) — frame index per channel
- `anchor?: Vector2D` (default `(0,0)`)
- `tint?: Vector4D` (default `(1,1,1,1)`), `opacity?: number` (default `1.0`)
- `showSilhouette?: boolean` (default `false`), `silhouetteColor?: Vector4D` (default `(0.2,0.4,0.8,0.5)`)
- `occludesSilhouettes?: boolean` (default `false`) — a `showSilhouette` sprite hidden behind this
  sprite shows its silhouette on it, as it does on terrain. Unmarked sprites cover other sprites as
  before. `setOccludesSilhouettes(bool)` changes it at runtime.
- `shaderId?: number` (default `0`) — an identifier this sprite stamps into the camera's per-texel id mask, so a post-process effect can tell which sprite painted a pixel. Purely a tag the renderer never interprets: use it for a material index, an entity class, a stripe state, or any per-sprite key. `0` means "no sprite here", so start real ids at 1. Stored in a 16-bit channel — values at or above 65536 truncate, and the renderer warns once when it sees one. Only meaningful alongside `camera.postEffects`; see **Post-process effects** under `camera`.
- `emissionIntensity?: number` (default `0`, clamped 0–1) — scales the emission texture (or albedo as a fallback when no emission texture is assigned) into a self-illuminating glow. Set via `setEmissionIntensity(intensity)`.
- `emissionColor?: Vector3D` (default `(0,0,0)`, no-op) — flat additive RGB highlight, added independent of `emissionIntensity`. Set via `setEmissionColor(r,g,b)`, read via `getEmissionColor()`.
- `trackedByFog?: boolean` (default `true`) — fog-of-war tracking gate. When true,
  `fog-of-war`'s own per-frame update drives this sprite: once it leaves every vision
  source's live sight, a separate "phantom" sprite spawns as a frozen last-seen stand-in
  (styled like `fog-of-war`'s `memoryStyle`), while this sprite itself keeps running its own
  update/gameplay logic completely unaffected, off-screen or not — fog-of-war never pauses or
  otherwise touches the real entity. The phantom disposes itself once vision returns to its
  position. Set `false` to opt a sprite out entirely (hidden outright outside live vision, no
  memory tier) — there's rarely a reason to, since UI sprites don't go through this render path
  at all. Set via `setTrackedByFog(tracked)`.
- `ignoreFog?: boolean` (default `false`) — draw this sprite fully live regardless of
  fog-of-war. Rendering only: it is not a vision source and reveals nothing around it. Fog never
  hides it, restyles it or leaves a phantom for it. Unlike `trackedByFog: false`, which only
  opts out of the hide/remember lifecycle, this leaves the sprite untouched by fog altogether.
  Setting it disposes any phantom the sprite had already left; clearing it while the sprite is
  out of sight leaves a memory where it stood. Set via `setIgnoreFog(ignore)`.
- `_fowStatus: 'unseen' | 'visible' | 'obscured' | 'phantom'` — read-only, engine-managed by
  `fog-of-war`'s update (never set directly). `'unseen'` (the default) means never yet confirmed
  live-visible — renders normally, same as `'visible'`, until actually seen at least once;
  fog-of-war never spawns a phantom for an `'unseen'` sprite, only for one genuinely going out of
  sight after being seen. `'obscured'` means this sprite's own draw call is skipped this frame
  because its phantom is standing in for it; `'phantom'` means this sprite *is* one of those
  stand-ins.

**`cell-map`** — Windowed/streaming voxel grid (material/shape/emission/visibility per cell);
WASM-backed RLE store with greedy/smoothed meshing. *Unique: one per engine instance* — its state
lives in module-level storage (the underlying WASM cell store is itself a process-wide singleton),
so constructing a second live `cell-map` while one exists throws (`builder()`) or returns a
`LIVE_INSTANCE_EXISTS` error (`deserialize()`) instead of silently corrupting the first. Dispose
the existing instance before constructing another.

Two construction paths, chosen by which options are supplied: **hand-authored** (`mapSize` +
`materialMap`, the pre-windowing shape below) or **generative** (`generateCell`/`generateChunk`,
`mapSize`/`materialMap` omitted — or neither, for a purely empty map authored via `setCellData`
after construction). Either way, the engine only ever keeps a **resident window** of chunks
loaded in WASM; everything outside it lives compressed in cold storage and is pulled back in when
the window shifts there again. A hand-authored map with no explicit `windowRadius` gets one
auto-sized to keep the whole authored map resident (today's pre-windowing behavior, unchanged);
supplying `windowRadius` opts even a hand-authored map into windowed streaming.

- `materials: Material[]` (**required**) — each `Material` bundles `{ albedoTextureKey, normalTextureKey, emissionTextureKey, materialTextureKey: string }` and a frame index per channel `{ albedoFrame, normalFrame, emissionFrame, materialFrame?: number (default 0) }`
  - `sides?: { up?, southEast?, southWest?: { albedoFrame?, normalFrame?, emissionFrame?: number } }` — per-visible-side texture override (`up` = +Y, `southEast` = +X, `southWest` = +Z — the three faces the camera shows at `orbitYaw = 0`). Omitted sides/channels fall back to the base frame, so a material with no `sides` renders unchanged. Per-side frames must be frames of the **same** texture-map as the base (single atlas page); albedo, normal and emission. These names assume `orbitYaw` near `0`/`90`/`180`/`270`; at other yaws the camera sees faces these overrides don't cover, so authors relying on `sides` should snap orbit to those angles (a yaw-aware per-side remap is a possible follow-up, not implemented here).
  - `smoothness?: number` (0–15) — per-cell-type smoothing weight that overrides `smoothingWeights` for cells of this material; omit to use the map/per-cell weight.
- `cellSize: Vector3D` (**required**)
- `mapSize?: Vector3D`, `materialMap?: Array3D<number>` — together, the hand-authored path (both or neither; **required** for that path, omit both for the generative path)
- `chunkSize?: Vector3D` (default `{32,32,20}`) — cells per streaming chunk per axis; pick once at construction/deserialize time, not safe to change on an existing map
- `windowRadius?: {x,y,z}` (default: auto-computed to cover the whole authored map on the hand-authored path; `{1,1,1}` — a 3×3×3-chunk window — on the generative path) — padding radius in chunks around the focus point
- `generateCell?: ((worldX, worldY, worldZ) => CellData | undefined) | string` — generates one cell at a world coordinate; returning `undefined` falls back to air. Always used for single-cell point queries. Must be a pure function of its coordinates for a given world/seed — the whole windowing/eviction/caching system relies on that determinism. A `string` instead of a function is a key registered via `registerMethod('cell-map-generator', key, fn)`; a registry-keyed generator survives save/load (`serialize()` emits the key), a raw function does not (that generator simply doesn't come back on reload — a documented, explainable limitation, not a crash).
- `generateChunk?: ((cx, cy, cz) => CellData[]) | string` — bulk per-chunk variant (a `chunkSize.x*y*z`-length array), preferred over looping `generateCell` when both are supplied; never used for point queries. Same live-function-or-registry-key shape as `generateCell`, resolved independently.
- `shapeMap?: Array3D<number>` (default all `1`) — per-cell shape index: `0` = air, `1` = default cube, `2+` = a custom mesh from `meshes`
- `meshes?: Mesh[]` — custom cell shapes (indices `0` air / `1` cube are auto-filled — pass `null`/omit to keep the defaults). Each `Mesh`:
  - `vertices: Float32Array` — local `-0.5..0.5`, scaled to fill the cell footprint; `indices: Uint16Array` — CCW-wound triangles
  - `uvs?: Float32Array` — one uv per vertex enables **UV texturing** (sampled from the material's base albedo/normal frame); empty/omitted falls back to **triplanar** (the cube default)
  - `faceCover?: { posX?, negX?, posY?, negY?, posZ?, negZ?: boolean }` (each default `true`) — set a side `false` when the mesh doesn't fill that cell face, so the neighbor still renders its adjacent face instead of being culled
  - Custom shapes are meshed in WASM alongside cubes (greedy **and** smoothed), so they dedup/smooth seamlessly with neighbors and round-trip through serialization
- `emissionMap?: Array3D<number>` (default `0`), `visibilityMap?: Array3D<boolean>` (default `true`)
- `smoothing?: number` (default `0`) — surface-net smoothing iterations; `smoothingWeights?: number | Array3D<number>` (default `8`, range 0–15) base per-cell weight (a per-cell `Array3D` on the generative path is validated against the initial window's size, not a whole-map `mapSize`); `normalSmoothing?: number` (default `0`). At a vertex shared by cells of differing weight the lowest (hardest) weight wins, so softer cells snap to harder neighbors' square corners (no seams). A material's `smoothness` overrides these per cell-type.
- `revealExempt?: boolean` (default `false`) — opt this cell-map out of fog-of-war entirely (always renders fully live, regardless of any `vision-source`)
- `autoFocusFromCamera?: boolean` (default `true` for the generative path / any map with an explicit `windowRadius`, `false` otherwise) — the render loop drives the window's focus from the camera position every frame. Set `false` for explicit control via `setFocus(cellMap, worldX, worldY, worldZ)`.
- `autoResizeFromZoom?: boolean` (default: mirrors `autoFocusFromCamera`) — the render loop grows/shrinks the window's radius with camera zoom, capped by `maxTerrainLoadDimensions`. Set `false` for explicit control via `setWindowRadius(cellMap, radius)`.
- `maxTerrainLoadDimensions?: {x,y,z}` (default `{512,512,512}`, world units) — safety cap on how far auto-resize (or a direct `setWindowRadius` call) may ever grow the window, since a resize's assemble step can call `generateCell` for every newly-exposed chunk synchronously in one frame.
- `renderDistance?: {x,y,z}` (default `{1,1,1}`, chunks) — half-extents of the render loop's axis-aligned draw/cull volume, independent of viewport/zoom/orbit. `frustumPadding?: {x,y,z}` (default `{0,0,0}`, world units) — diagnostic-only additive padding on top of that. **The default is not raised for a fully-resident map** — see below.

**Fully resident (non-streaming) maps.** A hand-authored map (`mapSize` + `materialMap`) with no
explicit `windowRadius` keeps the *whole* authored map resident: the window auto-sizes to cover it,
`autoFocusFromCamera`/`autoResizeFromZoom` default to `false`, and nothing streams or evicts. This
is the default — there is no option to turn on. Suitable whenever the world is hand-authored and of
known size, and it makes `mapSize` mean the whole map again (so the windowed caveats below don't
apply).

One thing you **must** set yourself: `renderDistance` still defaults to `{1,1,1}`, a 3×3×3-chunk
draw volume centered on the camera, so a fully-resident map is still culled at draw time. Residency
and draw culling are independent knobs and the auto-sizing only touches the first. Set
`renderDistance` to at least the map's half-extent in chunks (`ceil(mapSize.axis / chunkSize.axis / 2)`)
to draw all of it, and treat it as the memory/fill ceiling — everything inside it is submitted every
frame.

**Behavior changes from the pre-windowing `cell-map`, relevant if you're upgrading:** `mapSize`
now means the **current resident window's size**, not the whole authored/generated map — read
`getBounds(cellMap)` for the window's world-space extent instead if you need absolute placement.
`raycastCellMap`/`sampleSurfaceHeight`'s default `maxDistance` scales off the window's size for the
same reason; pass it explicitly for a world taller than one window. `getCellData`'s previous
out-of-bounds throw is gone — every coordinate now resolves to something (resident window, cold
storage, generator, or empty) instead of throwing, so code that relied on that throw for bounds
validation needs its own check now.

An edit outside the resident window (`setCellData` et al.) is fully supported — it's routed
through cold storage rather than the live WASM store, and comes back exactly as written the next
time the window shifts there, **including through save/load** (`coldStorageEntries` in the
serialized scene). A `generateCell`/`generateChunk` **registered via a `'cell-map-generator'`
key** also survives save/load; a raw function passed directly does not.

`regionIndexMap` is a third channel of the same kind: `setRegionIndex(coords, 0-255)` /
`getRegionIndex(coords)` tag a cell with a region a post effect can recolour (read as `u_ids.b` —
see **Post-process effects**), with identical windowing, off-window and save/load behaviour to the
emission colour below. An untouched map serializes exactly as before the channel existed.

`emissionColorMap`/`smoothingWeights` get the same windowed treatment: `setEmissionColor`/
`getEmissionColor` take a **world** cell coordinate (matching `setCellData`) and fully support an
off-window highlight — it persists through a shift, a resize, and save/load, the same as primary
cell data. `smoothingWeights` correctly follows the window through a shift/resize instead of going
stale or being reset; the common case (a uniform number, the only option on the generative path)
has no per-cell mutation API and never needs re-uploading to the GPU on an ordinary shift.

**Refreshing generated content.** `generateCell`/`generateChunk` are treated as pure, time-invariant
functions of world coordinates — once a chunk is visited (resident or evicted-and-unedited), its
answer is cached forever, even if whatever state the generator closes over later changes (e.g. a
new region becomes generatable in a world that grows over a session). Call
`refreshChunks(cellMap, min, max)` — or `refreshChunks(cellMap, null)` for the whole resident
window — to force affected chunks to re-derive from the generator. Resident chunks with a live
edit are left untouched (edits are tracked per-chunk, not per-cell, so there's no way to know which
specific cells inside one are real edits vs. generator-original) and reported back via
`skippedEditedChunks` so callers can detect it. Synchronous, not budgeted — call it when new
content becomes generatable, not every frame; a refresh over many resident chunks can cost real
time (one generator call plus one WASM write per cell, per chunk).

**Bulk cell writes.** `setCells(cellMap, entries, opts?)` applies a batch of already-known
`{x,y,z,data}` cell values a few at a time across frames (budgeted via `opts.budgetMs`, default
4ms) instead of a tight loop of `setCellData` calls stalling a single frame, batching dirty-marking
once per touched chunk rather than once per cell. Returns a Promise that resolves once that call's
entries are applied (rejects if the component is disposed mid-batch); overlapping `setCells` calls
queue and resolve independently, in order.

**`light`** — Ambient / point / spot / directional light.
- `lightType: 'ambient' | 'point' | 'spot' | 'directional'` (**required**)
- `color?: Vector3D` (default `(1,1,1)`), `brightness?: number` (default `1`)
- `radius?: number` (default `100`), `hardness?: number` (default `0`)
- `direction?: Vector3D` (default `(0,-1,0)`) — for spot/directional

**`vision-source`** — Fog-of-war reveal source: real per-pixel line-of-sight raycasting with
a soft radial + occlusion edge (not a coarse voxel grid). Attach to any entity — a player, a
party member, a scouted watchtower. Multiple simultaneous sources union together. Position is
read from a sibling `transform`, same as point/spot lights. *Unique: many per parent nexus.*
A sprite sharing a nexus with a `vision-source` (e.g. the player) always sees itself — `fog-of-war`
never transitions it to `'obscured'`/`'phantom'` regardless of `trackedByFog`.
- `radius?: number` (default `256.0`) — world units, live vision range
- `fadeWidth?: number` (default `32.0`) — world units, soft-edge width beyond `radius`
- `enabled?: boolean` (default `true`)

**`fog-of-war`** — Scene-wide fog-of-war styling config. *Unique: one per scene.* With no
`fog-of-war` component present, the documented defaults below still apply (it's optional —
add one only to customize the styling).
- `memoryStyle?: { saturation?, opacity?, tint?: Vector3D }` (default `{ saturation: 0, opacity: 1, tint: (1,1,1) }`) — terrain/sprites seen before but not currently visible. Default: fully opaque, desaturated, untinted.
- `neverViewedStyle?: { saturation?, opacity?, tint?: Vector3D }` (default `{ saturation: 0, opacity: 0, tint: (0,0,0) }`) — never seen. Default: fully hidden.
- `lightInfluence?: number` (default `0`) — how much nearby lights extend live vision beyond geometry/line-of-sight alone; additive only (can only extend, never shrink, vision), so `0` is a true no-op.
- `nearBufferCells?: number` (default `0`) — terrain memory renders at two levels of detail: fine per-cell color near a vision source, a coarser per-chunk color farther away. This adds extra cells, beyond the usual one chunk-width, that still count as "near" (fine detail).

Terrain memory persists through save/load (part of the owning `cell-map`'s serialized data,
alongside primary cell data). Sprites get memory styling by default via `sprite.trackedByFog`
(see the `sprite` entry above) — each frame, `fog-of-war` itself resolves every active vision
source and every tracked sprite's visibility, and drives the obscured/phantom transitions; there
is no separate per-vision-source or per-sprite update loop to configure. A sprite opted out
(`trackedByFog: false`) is simply hidden outright outside live vision — matching "memory shows
what the terrain looked like, not current entity state." Sprite memory (the phantom stand-ins)
is session-only and does **not** persist through save/load, unlike terrain memory.

**Drawing through fog.** Two flags make one thing draw live regardless of fog and change nothing
else: `CellData.ignoreFog` for a cell (set with `setCellData`, `setCells` or
`cellMap.setIgnoreFog(coords, ignore)`) and `sprite.ignoreFog` for a sprite. Neither is an
observation — nothing is marked explored, the ground and sprites around the flagged thing stay
fogged, and solidity, line of sight and pathing are unaffected. A cell write that sets the flag,
or that overwrites a flagged cell, is always shown immediately rather than held back until
somebody sees the cell, so a preview stamped into unseen terrain appears at once and disappears
at once when erased. One edge to know: stamping a flagged cell over a cell whose real change is
still hidden reveals that one cell's change. The cell flag uses the last free bit of the packed
cell word, and it survives save/load with the rest of the cell data.

**`texture-map`** — Maps a source image into frame definitions for atlas packing.
- `textureMapKey: string` (**required**), `filePath: string` (**required**)
- `imageType?: Vector4D[] | GridConfig` (default: whole image as one frame) — a frame-rect list `[x,y,w,h]`, or a grid `{ cellSize: Vector2D, gridSize: Vector2D, cellCount?: number }`
- `atlasManager?` — if provided, auto-registers with that atlas-manager
- `recomputeFrames(tm, imageSize?)` — recomputes `originalFrames` from the texture-map's
  *current* `imageType`. Nothing does this automatically after construction, so call it after
  changing `imageType` post-construction (e.g. switching from whole-image to a grid/framemap
  layout). Clears stale `packedFrames`; follow with `atlasManager.compiled = false` +
  `processTextureMaps()` to re-pack. `imageSize` is only needed for the whole-image fallback
  (`imageType === undefined`) — grid/framemap configs don't need it.

**Channel packing.** A sprite's `material` texture packs several single-channel maps into the RGB
of one image. Authoring those as separate grayscale files and merging them in external software is
a step the engine can do for you:

```js
const canvas = await Omosuen.packMaterial({
  metallic: 0,                 // a plain number is a constant — no file needed
  roughness: './hero-rough.png',
  mask: { source: './hero-regions.png', quantize: 4 },
});

await Omosuen.newComponent('texture-map', {
  textureMapKey: 'hero-material',
  filePath: 'packed://hero/material',   // synthetic — used only as the atlas dedup key
  sourceImage: canvas,
}, scene);
```

`packMaterial` maps `metallic → R`, `roughness → G`, `mask → B`, and returns a **canvas** that
drops straight into `sourceImage` — no PNG encode/decode round-trip and no object URL to revoke.
`packChannels` is the general form, keyed on `{ r, g, b, a }` with no opinion about meaning.

Each channel accepts a URL, `Blob`/`File`, `ImageData`, a canvas/`ImageBitmap`, or a **number**
(a constant 0–1). Per-channel options: `from` (which channel of the source to read, default `r`,
or `'luminance'`), `default` (used where the source is absent or transparent), and `quantize`
(snap to N evenly-spaced levels).

Four things worth knowing:

- **The defaults match the shader: metallic 0, roughness 1 (fully rough).** An unauthored
  roughness channel packed as `0` is a *mirror finish*, not matte. `packMaterial` gets this right;
  hand-merged textures frequently do not.
- **An all-constant pack has no size to infer.** `packMaterial({ metallic: 1, roughness: 0.35 })`
  is a perfectly good "all metal, semi-gloss" material, but nothing in it says how big the image
  should be — pass an explicit `size`. (The `image-loader` plugin fills this in from the albedo,
  since a material has to register with its albedo pixel-for-pixel anyway.)
- **Sources must agree on size**, or the call throws and names every source with its dimensions —
  a material map that does not register with its albedo pixel-for-pixel is misaligned in a way
  that survives review. Override with an explicit `size`, or `fit: 'scale' | 'top-left'`.
- **Output alpha is forced opaque.** The renderer ignores a material texture's alpha, and a
  non-opaque one would have its RGB mangled by the atlas blit's premultiplication.
- **For a region mask, prefer a `Blob` source and set `quantize`.** Only the Blob path can disable
  colour-space conversion on decode; a value that drifts a few LSBs across a band boundary
  silently reassigns a region.
- **`quantize` must match how many levels the file actually uses.** It snaps to N evenly-spaced
  values across 0–255, so quantising to fewer levels than the art contains merges regions into
  each other — or into "no region" — with no warning anywhere. Author greys on the grid `quantize`
  will produce: `2` → 0, 255; `3` → 0, 128, 255; `4` → 0, 85, 170, 255.

**The mask reaches post-processing.** A sprite's material `B` channel is written to `u_aux.b`
(`unified.frag`), so a post effect can recolour regions *within* one sprite without that sprite
needing a shader of its own:

```glsl
// Recover the region index the artist painted.
float steps = maskBands - 1.0;
float band  = floor(texture(u_aux, v_uv).b * steps + 0.5);
if (band < 0.5) { fragColor = texture(u_color, v_uv); return; }  // band 0 = no region
```

**Cells have the same idea, in a better channel.** Terrain regions reach a post effect as
`u_ids.b`, from either of two sources:

- **Per-texel** — a cell `Material`'s `materialTextureKey` texture packs `R = metallic,
  G = roughness, B = region`, exactly like a sprite's. Build it with the same `packMaterial`. The
  region can vary *within* one cell face, so a single 16×16 file can paint three different regions
  across every tile.
- **Per-cell** — `cellMap.setRegionIndex(coords, 0-255)` sets a flat index for a whole cell,
  settable at runtime like `setEmissionColor` (no remesh; off-window writes persist through cold
  storage and save/load). This is the fallback for materials with no texture.

Per-texel wins where a material texture exists; they share one channel because they answer the same
question. Reading it:

```glsl
uint region = texture(u_ids, v_uv).b;
if (region == 0u) { fragColor = texture(u_color, v_uv); return; }   // 0 = no region
// A quantised mask arrives as its authored byte: for `maskLevels: 4` that is
// 0 / 85 / 170 / 255, so divide by 255/(N-1) to get a small band index.
```

**`u_ids.b` is exact; `u_aux.b` blends.** The id attachment is an integer target and integer targets
never blend in ES 3.0, so a cell's region reads back precisely as written even under a partially
transparent sprite — compare it with `==`. The sprite mask lives in a float attachment that does
blend, so its values fray at antialiased edges and must be thresholded. That asymmetry is why the
two live where they do, and it means a sprite over terrain carries **both** masks at once: its own
in `u_aux.b`, the ground's in `u_ids.b`.

Two traps specific to the per-texel path, both silent:

- **A region index must not be interpolated.** Cell albedo is sampled with a bilinear blend across
  three triplanar planes to stop it shimmering; doing that to an index turns a quantised
  `0/85/170/255` mask into all 256 values. The engine therefore point-samples the B channel from the
  dominant plane only. If you write your own sampling, do the same.
- **`quantize` must match the levels the art uses** — see the channel-packing note above.

For "recolour every cell of material 3" you need none of this: `u_ids.r` already carries the
material index on every cell texel.

Band 0 means "no region", which is what every unmasked sprite and every cell writes — so a stage
like this is a no-op on the rest of the scene by construction. Two caveats: the aux attachment is
a float buffer and **blends**, so a sprite's antialiased outer edge carries values between bands
(round to the nearest band rather than testing equality); and the silhouette pass writes mask 0
deliberately, since an obscured sprite has no visible surface to recolour.

`test/scenes/channel-pack-test.js` exercises this end to end — a greyscale file beside the albedo,
through `packMaterial`, the atlas, the shader, and out to a post stage that recolours each region.

`packFrameStrip(frames)` is the spatial counterpart: it lays separate per-frame images out as one
strip and returns `{ canvas, frames }` for `sourceImage` + `imageType`. If a spritesheet already
exists as one image, `GridConfig` slices it with no compositing and is the cheaper path. When both
are needed, **lay out frames first and channel-pack second** — one interleave over the finished
strip instead of one per frame.

**`atlas-manager`** — Packs texture-maps into GPU atlases (incremental upload in retain mode).
*Unique: one per scene.*
- `config?: { atlasSize?: 1024 | 2048 | 4096 | 8192 (default 4096); maxAtlases?: number 1–16 (default 16); padding?: number 0–4 (default 1); retainAtlas?: boolean (default false) }`
- `rekeyTextureMap(am, textureMap, oldKey)` — re-registers a texture-map after its
  `textureMapKey` changed post-registration. `addTextureMap` alone only registers under
  whatever key is current *at call time*; changing the key afterward and not calling
  `rekeyTextureMap` leaves the old key's bookkeeping dangling and camera texture-map caches
  stale. Follow with a recompile (`am.compiled = false; await am.processTextureMaps();`) —
  camera caches self-heal automatically at the tail of that recompile.

**`particle-manager`** — Owns every particle in the scene. *Unique: one per scene.*
- `maxParticles?: number` (default `65536`) — total particle records; fixed at creation
- `worldShare?: number` (default `0.5`) — fraction of the pool reserved for `layer: 'world'` effects
- `seed?: number` — seed for spawn randomness
- `effects?: Record<string, ParticleEffect>` — this manager's own effects (saved with it)
- `emitters?: StaticEmitterInit[]` — static emitters to start with (saved with it)

**Particles.** A particle is not a component. It is one record, written when it spawns and
never touched again: the vertex shader works out where it is, how big and what colour from its
age. A frame in which nothing spawns uploads nothing, whatever the particle count, and nothing
on the CPU ever loops over particles. The price is that a particle cannot react to anything
after it spawns — no bouncing, no trails, no steering.

What a particle looks like and how it moves is an **effect**: plain JSON-safe data under a key.
Durations are **milliseconds**; rates, speeds and forces are per **second**; angles are
**degrees**; sizes and distances are world units.

```js
Omosuen.registerParticleEffect('hit-sparks', {
  look: { shape: 'square' },            // 'square' | 'disc' | 'soft-disc' (default)
  blend: 'additive',                    // or 'alpha' (default)
  lifetime: [350, 800],                 // ms; a number, or [min, max] per particle
  velocity: { direction: [0, 1, 0], spread: 65, speed: [60, 150] },
  forces: { gravity: [0, -320, 0], drag: 0.6 },
  size: [[0, 3], [1, 1]],               // a number, or a curve over the particle's life
  color: [[0, '#ffffff'], [0.3, '#ffd24a'], [1, '#ff5a1e']],
  opacity: [[0, 1], [0.8, 1], [1, 0]],
});

const particles = await Omosuen.newComponent('particle-manager', { name: 'Particles' }, scene);

// One-shot: fire and forget. Nothing to keep, nothing to clean up.
particles.burst('hit-sparks', { position: { x, y, z }, count: 24 });

// A fixed stream with no entity behind it (a torch on a wall). Saved with the manager.
const id = particles.addEmitter({ effect: 'torch', position: { x, y, z } });
particles.setEmitter(id, { enabled: false });
particles.removeEmitter(id);
```

Effect fields, all optional:

| Field | Meaning |
| --- | --- |
| `look` | `shape`, or `texture` (a `textureMapKey`) with `frames` (an index, or up to 16 as a flipbook) and `fps` (`0` = play once over the particle's life) |
| `blend` | `'alpha'` (default) or `'additive'` |
| `layer` | `'overlay'` (default): drawn over every sprite. `'world'`: sorted among sprites, one depth key per emitter or burst |
| `lifetime`, `rate`, `maxParticles` | ms; particles per second from a continuous emitter; cap per emitter |
| `spawn` | `shape`: `point`, `sphere`, `disc` (`radius`), `box` (`size`), `line` (`to`), or `camera-volume` (`size`) |
| `velocity` | `direction`, `spread` (cone half-angle), `speed`, `radial` (away from the centre) |
| `forces` | `gravity`, `wind` + `drag`, `turbulence` + `turbulenceFrequency` |
| `size`, `sizeVariation`, `color`, `opacity`, `rotation`, `spin` | constants, ranges, or curves over life |
| `colorSteps` | quantise the colour gradient to N flat bands |
| `pixelSnap` | `'full'` (default): drawn in whole terrain pixels. `'position'`: position and size snap. `'none'`: crisp like a sprite |
| `fog` | `'emitter'` (default): hidden with its emitter's place. `'particle'`: each particle tested by distance, no line of sight. `'ignore'` |
| `lit` | shaded by scene lights (ambient, directional, and the four point/spot lights nearest its emitter). Default `false`: self-lit |
| `softness` | fade out within this many world units of the terrain behind |
| `killOnSolid` | hidden while inside a solid cell |

`Omosuen.particlePresets` has `fire`, `smoke`, `sparks`, `dust`, `rain` and `snow` as starting
points — spread one into your own definition:
`registerParticleEffect('campfire', { ...Omosuen.particlePresets.fire, rate: 60 })`. `rain` and
`snow` use `spawn.shape: 'camera-volume'`, a box that follows the camera on X and Z at the
emitter's own height, so one emitter covers the view wherever it goes.

Manager methods: `burst(key, { position, count?, direction?, sizeScale? })`,
`setEffect(key, definition | null)`, `hasEffect(key)`, `effectKeys()`, `addEmitter(init)`,
`setEmitter(id, patch)`, `removeEmitter(id)`, `getEmitter(id)`, `emitterIds()`. A manager's own
effects take precedence over `registerParticleEffect` and are saved with it; registered effects
must be registered again before a saved scene that uses them loads. Live particles are never
saved.

Limits worth knowing: particles are never remembered by fog-of-war; world-layer particles sort
as a group, not one by one; all textured effects drawn together must share one atlas page;
particles write colour only, so post-effect masks do not see them.

**`particle-emitter`** — A continuous particle stream that follows an entity. Sits in a nexus
beside a `transform`, like a light. Needs a `particle-manager` in the scene.
- `effect: string` (**required**) — effect key
- `emitting?: boolean` (default `true`) — also `start()` / `stop()`; stopping lets live particles finish
- `space?: 'world' | 'local'` (default `'world'`) — `'world'` leaves particles where they spawned
  (smoke behind a moving torch); `'local'` carries them with the emitter (an aura)
- `rate?: number` — particles per second; overrides the effect's
- `duration?: number` (default `0` = until stopped) — ms of emitting, after which the run ends
- `direction?: {x, y, z}`, `sizeScale?: number` — per-emitter overrides
- `autoDispose?: 'none' | 'emitter' | 'nexus'` (default `'none'`) — what to dispose when a run
  with a `duration` has finished and its last particle has died. `'nexus'` suits a one-shot
  effect entity
- `cullOffscreen?: boolean` (default `true`) — skip spawning while nothing it emits could be seen
- `burst(count)` — a one-off group at the emitter's position
- When a run finishes the emitter broadcasts `Omosuen.PARTICLE_FINISHED_MESSAGE` with body
  `{ emitter, effect }` through the nearest messenger.
- An emitter runs on its own nexus's time: pause the nexus and its particles freeze; put it
  under a `speed-dial` and they slow with everything else there.

### Animation, timing & input

**`animation-controller`** — Sprite frame-animation playback. *Unique: one per parent nexus.*
- `animations?: Animation[]` (default `[]`) — each `{ name, frames, frameRate? (default 12), loop? (default true), onComplete?, cues? }`
- `channels?: ChannelType[]` (default `['albedo']`) — sprite channels to drive
- `speed?: number` (default `1.0`)

*Frame cues.* An animation may carry `cues: [{ at, name }]`, where `at` is a position in
`frames` (indexed like `frameDurations`). When the controller **enters** that position it
broadcasts an `Omosuen.ANIMATION_CUE_MESSAGE` (`'animation:cue'`) with the body
`{ cue, at, animation, controller }`. Use it for anything timed to a frame, such as a footstep
or a strike sound:

```js
Omosuen.registerMethod('message-listener', 'onCue', (env) => {
  const { cue, animation, controller } = env.body;
  if (controller._disposed) return;
  // play a sound, spawn an effect, ...
});
const bus = await Omosuen.newComponent('messenger', {
  name: 'Bus',
  listeners: [{ pattern: Omosuen.ANIMATION_CUE_MESSAGE, callbackKey: 'onCue' }],
});
scene.addComponent(bus);   // one at the scene root serves every controller
```

- The controller sends through a messenger in its own nexus, or else the nearest ancestor
  nexus's. With none, cues are dropped and one warning is logged.
- A cue is sent for every position entered: each frame an update crosses (several, in order,
  when one update crosses more than one), each loop wrap back to position 0, and position 0
  when `play()` starts the animation. Nothing is sent while paused or stopped.
- Cues are sent whether or not the sprite is on screen; the listener decides what to skip.
- The listener runs at the end of the frame the cue was raised in, after rendering.
- `controller.setCues(name, cues)` replaces one animation's cues. For animations shared
  through an `animation-map`, call `animationMap.setCues(name, cues)` instead: it updates every
  controller on that map, whereas the controller method first detaches it from the map.

**`timer`** — Accumulates time and fires events on completion; optional repeat / auto-dispose.
- `duration: number` (**required**) — ms
- `time?: number` (default `0`), `speed?: number` (default `1`)
- `repeat?: number | boolean` (default `false`) — `false` once, `true` forever, number = count
- `destroy?: boolean` (default `false`) — dispose after finishing
- `events?: string[]` (default `[]`) — registered method keys invoked on completion

**`input-controller`** — Keyboard/mouse/pointer/touch/gamepad → action bindings.
- `bindings?: ActionBinding[]` (default `[]`)
- `preventDefault?: boolean` (default `true`)
- `target?: EventTarget` (default `window`)

### Audio

**`audio-track`** — Reference to an audio file (loaded/played by the audio-player). *Unique:
one per name.*
- `filePath: string` (**required**)

**`audio-effect`** — Pure data: effect settings applied when a track is played.
- `pitchShift?: number` (default `0`, semitones), `speedShift?: number` (default `1.0`)
- `volume?: number` (default `1.0`), `pan?: number` (default `0`, −1…1)
- `reverb?: number` (default `0`, 0…1), `mix?: number[]` (default `[]`, multi-band EQ, each −1…1)
- `spatial?: boolean` (default `false`) + `spatialX/Y/Z?: number` (default `0`) — HRTF 3D position
- `transitionBuffer?: number` (default `150`) — ms pre-buffer for seamless effect transitions
- `bus?: string` (default `'main'`) — the audio-player bus the sound plays on

**`audio-player`** — Web Audio manager: decodes buffers, plays tracks with effects. *Unique:
one per scene.*
- `masterVolume?: number` (default `1.0`), `muted?: boolean` (default `false`)
- `buses?: { name, volume?, muted? }[]` (default `[]`) — named buses, saved with the scene

#### Buses, live inputs and inserts

Every sound plays on a **bus**: a named group with its own level. `main` always exists; declare
others in the `buses` option or with `addBus`. A sound picks its bus through its audio-effect's
`bus` field. A name with no bus behind it falls back to `main` with one warning.

```
voice:   source → EQ → volume → pan / spatial ──────→ bus
                                    └→ reverb send ──→ bus (wet)
bus:     input → [insert] → bus volume → master volume → [master insert] → speakers
```

```js
const player = await Omosuen.newComponent('audio-player', {
  name: 'Audio', buses: [{ name: 'music', volume: 0.8 }, { name: 'sfx' }],
});
player.setBusVolume('music', 0.5);   // also muteBus / unmuteBus / addBus / removeBus
```

Bus volume and mute apply to a bus's sounds **and** their reverb. `removeBus` moves the bus's
playing sounds to `main`.

A **live input** plays any Web Audio source through the engine's per-sound chain — the same EQ,
volume, pan or spatial position, reverb send and bus a track gets. `openInput` returns an
`InputController`: connect to its `node`, and use the same live setters a `TrackController` has
(`volume`, `pan`, `mix`, `spatial`, `setSpatialPosition`, `reverb`, `bus`).

```js
const ctx = player.getAudioContext();
const input = player.openInput({ bus: 'music', effect: { reverb: 0.3 } });
const osc = ctx.createOscillator();
osc.connect(input.node);
osc.start();
input.setSpatialPosition(2, 0, -1);
input.close();          // removes the engine's chain; `osc` is yours to stop
```

A live input has no pitch, speed, pause or seek — those belong to whatever makes the sound.
`getBusInput(name)` returns a bus's raw input node for audio that should skip the per-sound
chain.

An **insert** puts your own effect nodes inside a bus, or after the master volume with the
reserved name `'master'`. Pass the node the signal enters and the node it leaves (one node can
be both). The switch is click-free.

```js
const delay = ctx.createDelay();     // … wire up your effect …
player.setInsert('sfx', delay);      // setInsert(name, entry, exit?)
player.clearInsert('sfx');
```

Things to know:
- Nodes must be made on the player's own context (`getAudioContext()`); anything else is refused.
- An insert processes a bus's direct sound only, not its reverb (the reverb is shared).
- Buses are saved with the scene. Live inputs and inserts hold your nodes, so they are not:
  rebuild them after a scene loads. A disposed player closes its context and they stop with it.
- The engine connects and disconnects your nodes but never stops or frees them.
- Spatial (HRTF) sound is the expensive part. Use one spatial input per sound-making thing, not
  one per note.

**Using an audio library.** Any library built on Web Audio works through these two features
with no plugin, as long as it can run on an existing `AudioContext`. Point it at
`player.getAudioContext()` before creating any of its nodes, then connect its output to a live
input's `node`. For a library effect as an insert, create two plain gain nodes on the context,
connect the library's effect between them with the library's own connect call, and pass the two
gain nodes to `setInsert`. If the library schedules sounds slightly ahead of time for tight
musical timing (a "look-ahead"), set that to zero for sounds triggered by game events, or they
will play noticeably late.

### UI

**`ui-overlay`** — DOM overlay layer: builds HTML from a registered constructor and wires DOM
event bindings.
- `htmlConstructorKey?: string` — key of an `registerHtmlConstructor(key, fn)` constructor
- `bindings?: UIBinding[]` (default `[]`) — each `{ selector: string, onActions: UIAction[], methodKey: string }` (`methodKey` resolves a `registerBinding(key, fn)` handler)
- `cssOverrides?: Record<string, string>` (default `{}`) — inline styles on the container
- `previousOverlayId?: number` — overlay to restore via the `back()` method

For reactive, data-bound overlays, see the [`state-overlay`](#official-plugins) plugin.

## Messaging

Components talk via a `messenger`. Register a listener callback by key, then attach it to a
pattern; senders queue messages that are delivered each frame.

```js
Omosuen.registerMethod('message-listener', 'onHit', (envelope) => {
  console.log(envelope.message, envelope.body, 'from', envelope.sender.name);
});

const messenger = await Omosuen.newComponent('messenger', {
  name: 'Bus',
  listeners: [{ pattern: 'hit', callbackKey: 'onHit' }],
});
scene.addComponent(messenger);

messenger.send('hit', null, { damage: 10 });   // null receiver = broadcast
```

`Omosuen.ALL_MESSAGES` / `Omosuen.ANY_MESSAGES` are wildcard patterns. The envelope is
`{ message, sender, receiver, messenger, body }`.

## Math

`Omosuen` exports `Vector2D`, `Vector3D`, `Vector4D` (with `.r/.g/.b/.a` color aliases on
V3/V4 and `add`/`subtract`/`multiply`/`divide`/`normalize`), the dense/compressed/bit-packed
grid types `Array2D`, `Array3D`, `Array3Dc`, `Array3Di`, `Array3Dic`, and `lerp(a, b, t)`.

## Extending the engine

Register behavior at runtime:

- `registerMethod(type, key, fn)` — add/override a method for a component type.
- `registerBinding(key, fn)` / `registerHtmlConstructor(key, fn)` — UI event handlers and
  `ui-overlay` HTML.
- `registerPluginComponent(def)` — register a **whole new component type** from outside the
  core (`def: { type, builder, methods, propertyAllowlist?, serializer? }`).

Plugin components can also be loaded declaratively via the `plugins` init option — either a
`ComponentTypeDefinition` (bundler/TS) or a path to a self-registering JS file:

```js
await Omosuen.init({ plugins: [stateOverlayDefinition] });
// or, no bundler:
await Omosuen.init({ plugins: ['./state-overlay.plugin.js'] });
```

Plugin/UI registrations must happen **before** the scene that uses them is loaded.

## Official plugins

- **[omosuen-state-overlay](plugins/state-overlay/README.md)** — reactive DOM overlays
  powered by [State Street](https://github.com/Joshabracks/State-Street), driven by the
  Omosuen loop (no second `requestAnimationFrame`).

  ```bash
  npm i github:joshabracks/omosuen#state-overlay0.0.6
  ```

- **[omosuen-image-loader](plugins/image-loader/README.md)** — ingests
  [Aseprite](https://www.aseprite.org/) (`.aseprite`/`.ase`) files into layered,
  animated entities with shared atlases and animation maps, *or* plain images
  declared per sprite texture channel — including a `material` assembled from
  `{ metallic, roughness, mask }` without merging channels by hand.

  Renamed from `omosuen-aseprite-loader`; the component type is now
  `'image-loader'`. Existing `aseprite-loader` releases stay installable.

  ```bash
  npm i github:joshabracks/omosuen#image-loader1.0.0
  ```

- **[omosuen-browser-local-storage](plugins/browser-local-storage/README.md)** —
  persists game state to browser storage (localStorage, sessionStorage, IndexedDB,
  cookies) with optional data-layer mirroring and nexus snapshots.

  ```bash
  npm i github:joshabracks/omosuen#browser-local-storage0.1.0
  ```

- **[omosuen-perf-monitor](plugins/perf-monitor/README.md)** — on-screen frame
  profiler HUD (FPS, phase timing, per-component-type cost) with a hotkey toggle and a
  JSON snapshot export for bug reports.

  ```bash
  npm i github:joshabracks/omosuen#perf-monitor0.1.0
  ```

  Each plugin is its own package (`omosuen-<name>`) released as a git tag
  `<plugin><version>`; the standalone browser bundle is attached to the Release as a
  downloadable asset.

## Build & scripts

```bash
npm run build       # dev + prod bundles
npm run build:dev   # development bundle → test/dev/omosuen.js
npm run build:prod  # minified bundle    → omosuen.min.js
npm run lint        # eslint . --ext .ts
```

Building compiles the Rust crates in [wasm/](wasm/) to WASM and base64-embeds them into the
bundle (see [build-tools/wasm.mjs](build-tools/wasm.mjs)); a `wasm32-unknown-unknown` Rust
target is required. WASM parity is pinned by golden-snapshot suites
(`npm run test:wasm`, `test:wasm-mesh`, `test:wasm-audio`). `npm run test:audio-graph` pins the
audio routing (voice chain, buses, inserts).

## License

ISC.
