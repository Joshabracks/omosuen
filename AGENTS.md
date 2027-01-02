# AGENTS.md — Omosuen

Guidance for coding assistants working in this repo. Read this before writing engine code;
Omosuen's component model is data-oriented and Proxy-dispatched, so habits from
class/inheritance-based engines will produce broken code if applied blindly.

## Mental model — what Omosuen is (and isn't)

- It's an **axonometric WebGL2 game engine** shipped as a self-contained UMD global
  (`Omosuen`) plus an npm/ESM package. Built from TypeScript; hot paths run in **Rust→WASM**.
- Game visuals render through `viewport` + `camera` (WebGL2). On-screen DOM UI is either the
  `ui-overlay` component (plain `innerHTML` + event bindings) or the **State Street plugin**
  (`state-overlay`) for data-bound UI.
- Components are **plain data objects**, not class instances. Behavior lives in a central
  registry and is dispatched through a Proxy. Don't reach for classes/inheritance.
- The engine is **dependency-free by design.** Do not add runtime/algorithm npm or Cargo
  deps; port needed algorithms in-house. Build tooling (webpack, ts-loader, wasm-bindgen) is
  fine. See [.claude/best-practices/wasm-in-omosuen.md](.claude/best-practices/wasm-in-omosuen.md).

## The component pattern (read this first)

Each component type lives in `src/component/<type>/` as:
- `data.ts` — the `<Type>T` data interface, a `builder(options)` that returns a **plain data
  object**, a `PROPERTY_ALLOWLIST`, and a serializer.
- `methods.ts` — a `<Type>Methods` object of functions whose **first parameter is the
  component** (e.g. `setFrame(sprite, index)`).
- `index.ts` — re-exports.

At runtime `newComponent()` wraps the data object in a Proxy
([src/component/types.ts](src/component/types.ts) `wrapInProxy`). The Proxy:
- exposes a **method** when the name is in the type's `MethodRegistry` entry, dispatching
  `MethodRegistry[type][name](component, ...args)` — so callers write `component.method(args)`
  (the component arg is bound for them);
- exposes a **data property** only if it's in the base set or that type's
  `PROPERTY_ALLOWLIST`.

### ⚠️ The #1 gotcha: PROPERTY_ALLOWLIST

When you add a data field to a component's `<Type>T` interface, you **must** also add the
field name to that component's `PROPERTY_ALLOWLIST` in the same `data.ts`. Otherwise the
Proxy intercepts reads of that field as a method lookup and you get runtime errors like
`"<type> has no method named X"` / `"X is not a function"`. This applies to **every**
`src/component/*/data.ts`.

## Creating and using components

```js
const scene = await Omosuen.newComponent('nexus', { name: 'Scene' });
const sprite = await Omosuen.newComponent('sprite', { name: 'Hero', /* options */ });
scene.addComponent(sprite);

sprite.setFrame(0);                       // method call → dispatched via the Proxy
const cam = scene.getComponentByType('camera');   // explicit query
const allSprites = scene.sprites;                 // nexus shorthand (plural type)
```

- `newComponent(type, options, parent?)` is **async** and returns the wrapped component (or
  `null`). Add it to a nexus with `scene.addComponent(...)`.
- Nexus shorthand on a nexus proxy: `nexus.<pluralType>` → all of that type, `nexus.<type>` →
  first of that type, `nexus.<name>` → by name.
- `ComponentUnique` (FALSE / LOCAL / GLOBAL / NAME) governs how many instances may coexist; set
  it in the builder, not at call sites.

## Scene module pattern

A scene module exports `createScene()` returning a root nexus with components attached. Any
`registerHtmlConstructor` / `registerBinding` / `registerMethod` the scene needs go at module
top level (they run on import, before `createScene`).

```js
const Omosuen = window.Omosuen;
Omosuen.registerHtmlConstructor('hud', () => `<div id="hud">…</div>`);
Omosuen.registerBinding('onClick', (e) => { /* ... */ });

export async function createScene() {
  const scene = await Omosuen.newComponent('nexus', { name: 'Level 1' });
  const ui = await Omosuen.newComponent('ui-overlay', {
    name: 'HUD', htmlConstructorKey: 'hud',
    bindings: [{ selector: '#hud', onActions: ['click'], methodKey: 'onClick' }],
  });
  scene.addComponent(ui);
  return scene;
}
```

Register and activate it from your entry: `registerSceneModule(name, path)` then
`await switchScene(name)`. Boot order is always `await init()` → register → `switchScene` →
`start(fps)`.

## Messaging pattern

```js
Omosuen.registerMethod('message-listener', 'onText', (env) => { /* env.body, env.sender */ });
const bus = await Omosuen.newComponent('messenger', {
  name: 'Bus', listeners: [{ pattern: 'text', callbackKey: 'onText' }],
});
scene.addComponent(bus);
bus.send('text', null, { value: 'hi' });   // null receiver = broadcast
```

Listener callbacks are looked up from `MethodRegistry['message-listener']` by key — register
the function before the listener fires. Wildcards: `Omosuen.ALL_MESSAGES`, `Omosuen.ANY_MESSAGES`.

## Writing a plugin component

A plugin registers a brand-new component type from outside the core via a
`ComponentTypeDefinition`:

```ts
const def = {
  type: 'my-thing',
  builder: (options) => ({ /* plain data */ }),   // returns ComponentData
  methods: { type: 'my-thing', init, update, dispose },
  propertyAllowlist: ['foo', 'bar'],
  serializer: { serialize, deserialize },
};
```

Register it via the `plugins` init option (a `ComponentTypeDefinition`, or a filepath string
to a self-registering JS file that calls `Omosuen.registerPluginComponent(def)`), or call
`registerPluginComponent(def)` directly — **before** loading a scene that uses it.

If the plugin wraps a library with its own **perpetual polling** `requestAnimationFrame` loop
(one that ticks forever regardless of whether anything changed), **disable that loop and drive
it from the engine loop** in the component's `update(component, dt)` instead. This doesn't apply
to a library with genuinely on-demand/event-driven scheduling (e.g.
[plugins/state-overlay/](plugins/state-overlay/)'s State Street v3.0.0+, which schedules its own
render only in direct response to a state mutation and needs no per-frame driving at all —
`state-overlay`'s component type defines no `update()` method for exactly this reason). Official
plugins live in `plugins/<name>/`, are their own npm package `omosuen-<name>`, vendor their deps
under `vendor/`, and ship via the `plugin-release.yml` workflow (release = bump the plugin's
`package.json` version + merge).

## Constraints & gotchas

- **Dependency-free.** No runtime/algorithm libraries (npm or Cargo). In-house ports only.
- **`init` is async** — `await Omosuen.init(...)` before `switchScene`, especially when using
  the `plugins` option (it loads plugin files during init).
- **WASM init ordering.** The render WASM must be initialized before cell/mesh/solidity calls;
  `initRenderWasm()` is awaited in the cell-map builder/deserializer and camera init. There is
  **no JS fallback** — calls before init throw loudly (by design).
- **cell-map is windowed, not a whole-map buffer.** `CellWindow`/`ChunkColdStorage`
  (`src/component/cell-map/window.ts`/`cold-storage.ts`) keep only a resident window of chunks in
  the live WASM store; everything else lives compressed in cold storage. `cellMap.mapSize` means
  the **current window's size**, not the whole authored/generated map — don't assume it's a fixed,
  whole-map constant. `generateCell`/`generateChunk` must be a **pure function of their
  coordinates** for a given seed; the whole eviction/regeneration/cold-storage model relies on
  that determinism holding.
- **`registry.ts` pulls in the whole component graph, including camera's raw shader imports.**
  Any module that imports `MethodRegistry`/`registerMethod` from `component/registry.ts`
  transitively imports every component builder, including camera's `.vert`/`.frag` raw-string
  imports (webpack `raw-loader`-only). This means such a module can't be unit-tested via a bare
  `tsx test/*.test.ts` script the way WASM-only tests (`test:wasm*`) can — verify through the
  browser test harness instead (`npm run test`, or a throwaway `webpack --entry <file>` build run
  in a browser) if you need to exercise code that touches the registry.
- **`emissionColorMap`/`smoothingWeights` are windowed too**, via `AuxiliaryChannel`
  (`src/component/cell-map/auxiliary-channel.ts`) — a *synchronous* evict/assemble cycle hooked
  into `CellWindow`'s `onReassemble`, deliberately not integrated with `pendingShift`/`advance()`'s
  multi-frame staging, since neither channel has a procedural-generation cost. `setEmissionColor`/
  `getEmissionColor` take a world cell coordinate (not window-local) and fully support off-window
  writes.
- **Fog-of-war's persistent state reuses the exact same `AuxiliaryChannel` pattern**, one channel
  per tier: `cmExploredChannel`/`cmFarMaterialChannel` (chunk-granular, via the `chunkSize:{1,1,1}`
  trick — chunk-grid coordinates become the channel's own "cell" coordinates) and
  `cmMemoryMaterialChannel` (real chunk-granular, per-cell, like `emissionColorMap`). **Don't pack
  a material index (or any non-interpolatable value) into the same texture as a value that relies
  on GPU linear filtering** — `u_exploredTexture` is deliberately `LINEAR`-filtered so the
  never-viewed/memory boundary blends smoothly across chunk edges; bit-packing a material index
  into it would make bilinear sampling blend two different materials' index bits into garbage.
  This is why the far-tier material color lives in its own separate `cmFarMaterialChannel`
  (`NEAREST`-filtered) rather than sharing `cmExploredChannel`'s texture — a real mistake made and
  caught mid-implementation, not a hypothetical.
- **Explored ground has a portable form for games that save their own state.**
  `fogOfWar.exportExplored()` / `importExplored(state)` / `clearExplored()` (thin delegates to
  `CellMap.exportExploredState` etc.) round-trip the whole explored channel — resident window
  *and* cold storage — as an `ExploredState` (`src/component/cell-map/explored-state.ts`, a leaf
  module) keyed by **world chunk**, so it restores into a window that is somewhere else or has
  not committed yet (off-window chunks wait in the channel's cold storage). Import merges. The
  engine's own scene serializer is separate and still saves only the cold-storage half
  (`exploredStorageEntries`). `test:explored-state` pins the round trip. Sprite memory is the
  other half: `exportPhantoms()` / `importPhantoms(state, { ids | resolveOwner })` /
  `clearPhantoms()` (`fog-of-war/phantom-state.ts`). A phantom names its owner by the **nexus
  ids of the sprite's ancestors** plus names, because a rebuilt scene has new engine ids — the
  caller supplies the saved→current id map. `importPhantoms` is async and must run after the
  owning sprites exist; an owner that cannot be found still gets its phantom back, ownerless
  (`LivePhantom.ownerSprite` is nullable for exactly this). Deferred terrain presentation is in
  neither snapshot.
- **Fog-of-war visibility has no compiled-in shape count.** Vision-source spheres and
  `visibility-volume` boxes share one runtime-sized store: two data textures (`u_visShapes`
  RGBA32F, `u_visBins` R32UI, units 12/13) binned on an XZ grid
  (`src/component/camera/render/visibility-shapes.ts`, a leaf module). They are built once per
  camera per frame by `prepareVisibilityFrame` (`visibility-uniforms.ts`) and bound by both passes.
  Don't reintroduce uniform arrays or a `MAX_*` constant. The shader and every CPU predicate
  (`computeFogVisibility`/`isVisibleFrom` in `fog-of-war/sweep.ts`) must walk the **same bin**
  for a point (`gatherShapesAt`). That is what keeps sprite fog, terrain fog and explored marking
  in agreement, and `test:shapes` pins binned == linear. "Is fog active" means **any enabled
  shape**, vision source *or* volume, at every gate: shader `u_visNumShapes`, render-cell-maps,
  render-sprites, and fog-of-war's `update` bail. A consumer cap (`fogOfWar.maxVisibilityShapes`)
  limits rendering only, never exploration.
- **`ignoreFog` means "draw this regardless of fog", and nothing else.** `CellData.ignoreFog`
  and `SpriteT.ignoreFog` are rendering-only: neither is an observation, so nothing is marked
  explored, nothing nearby is revealed, and the visibility-shape store, the bins and the sweep
  predicates do not know they exist. Don't route either through `computeFogVisibility` /
  `isVisibleFrom`. The cell flag is bit 31 of the packed cell word, which is now **full** —
  a new per-cell boolean means shrinking a field or adding an `AuxiliaryChannel`. `packCell`
  returns the word through `>>> 0` because bit 31 makes the raw bitwise result negative; keep
  it unsigned. The mesher carries the flag to the shader on the existing per-vertex emission
  float (`emission + 2.0`, decoded in `unified.vert`), so the vertex stride is unchanged, and it
  is part of the greedy merge key so a flagged face never merges with an unflagged one. A cell
  write that sets the flag or overwrites a flagged cell bypasses deferred presentation
  (`deferCellWriteIfUnobserved` checks both the incoming and the stored word — checking only
  the new one would defer the erase and leave a preview stuck on screen). A flagged sprite is
  held at `_fowStatus: 'visible'` by the sweep so that clearing the flag out of sight leaves a
  memory; `test:fog` and `test:wasm-mesh` pin both halves.
- **Sprites are drawn instanced; nothing per-sprite is a uniform.** `renderSprites`
  (`src/component/camera/render/render-sprites.ts`) writes one fixed-size record per drawn sprite
  into an RGBA32F data texture and issues one `drawArraysInstanced` per *batch* (a run of
  consecutive sprites, in draw order, whose atlas pages can be bound together). The record layout
  lives in `render/sprite-instances.ts` and is hard-coded again in `unified.vert`/`unified.frag` —
  change all three together. A new per-sprite value goes in the record (and, if the fragment
  shader needs it on every fragment, a `flat` varying), **not** in a `gl.uniform*` call: a
  per-sprite uniform would force one draw call per sprite again. Palette remaps live in a second
  data texture (one slot per distinct packed remap) for the same reason. The draw loop reads
  **raw** component objects (`rawOf`, resolved in `collect-renderables`'s `spriteDraw`), which is
  read-only by contract — writes still go through the Proxy. `test:sprite-batch` pins the sort's
  stability and the palette-table addressing.
- **Sprites are ordered against each other by a depth buffer, and only the ones that can
  blend are sorted.** The composite target (`framebufferB`) has a full-resolution depth
  attachment that the sprite pass clears and is the only user of; terrain depth is never in
  it, so a sprite is still hidden by terrain in the fragment shader, against the cell FBO's
  depth texture. `unified.vert` writes ONE depth for a sprite's whole quad, its anchor's
  (`gl_Position.z`), and hands the per-vertex depth the terrain test needs to the fragment
  shader as `v_spriteDepth`; don't compare terrain against `gl_FragCoord.z` in sprite mode
  again. `renderSprites` classifies every candidate in its first loop: a sprite is **opaque**
  only if every fragment it can produce is fully opaque or discarded, which means each factor
  of the shader's output alpha is 1 (`opacity`, `tint.w`, the fog timer alpha), it is not a
  memory draw, fog cannot fade it (no fog shapes, `ignoreFog`, or both fog style opacities are
  1 -- fog alpha is per fragment, so with a see-through style no fog-affected sprite counts as
  opaque), its albedo map has `hasPartialAlpha === false`, its palette remap is not
  `translucent`, and its silhouette colour is opaque. Opaque sprites are drawn first, in list
  order, unsorted, with depth test `LEQUAL` and depth writes; everything else (plus every
  world-layer particle unit) is sorted back to front and drawn after, tested but not writing.
  A **new source of sprite alpha must be added to that classification**, or a sprite will
  write depth through a see-through pixel and punch a hole in what is behind it.
  `LEQUAL` is what makes draw order decide between equal depths, so layers of one entity
  still stack by `renderOrder`; an opaque sprite at exactly the depth of a sorted one joins
  the sorted group, which keeps mixed layers and a sprite standing on its phantom in list
  order. `TextureMapT.hasPartialAlpha` is set by the atlas manager from a pixel scan
  (`texture-map/alpha-scan.ts`, a leaf module; alpha 0-2 is discarded by the shader, 255 is
  opaque, anything between blends) when it first reads a map's source image; `undefined` or
  an unreadable image counts as translucent, which is always correct and only slower. A
  particle unit is depth-tested as ONE item: `particle.vert` writes the unit's depth
  (`u_unitDepth`, a hair nearer than a sprite at the same place) and carries each particle's
  own depth to the fragment shader as `v_depth` for the terrain test and soft fade. Known
  limits: the depth buffer is 24-bit, so two opaque sprites closer in depth than its step
  are ordered by draw order, not depth; one soft texel anywhere in a texture map's frames
  makes every sprite using that map sorted; and in a scene with default fog styles every
  fog-affected sprite is sorted, so fog scenes gain nothing. `test:alpha-scan` pins the scan
  and the palette flag.
- **A sprite's silhouette on another sprite comes from a silhouette buffer, not from sprite
  order.** `SpriteT.occludesSilhouettes` marks a sprite that `showSilhouette` sprites show
  through. When a frame has at least one of each, `renderSprites` first draws every silhouette
  sprite flat (colour only, nearest wins) into an off-screen colour + depth pair
  (`render/silhouette-buffer.ts`), then a marked sprite's fragment blends that colour in where
  the buffer's depth is behind it. A frame with no marked sprite, or no silhouette sprite,
  builds nothing. The unified program has no sampler to spare, so in sprite mode the buffer
  is read through the two **decal** samplers (`u_decalAtlas` unit 11, `u_decalData` unit 10),
  which only the cell pass uses; an atlas page is parked on both units while the buffer is
  being drawn into, because a texture that is both bound to an active sampler and attached to
  the draw framebuffer fails every draw. The occluder's own alpha is unchanged, so the
  opaque/sorted classification does not know the flag. Known limits: one silhouette per
  pixel (the nearest), so two hidden sprites overlapping behind one occluder show only the
  nearer; memory draws (phantoms) neither show nor occlude; particles do not occlude.
- **A pass that samples a framebuffer's attachments must unbind them when it is done.**
  `post-process.ts` once left the cell FBO's depth texture on unit 1, the unified program's
  normal-map unit, which the cell pass rebinds only for a material with a normal map. In a
  view with none, every terrain draw failed with a feedback-loop `GL_INVALID_OPERATION`.
  It showed only after a camera move, never in a static check, so check GL errors while the
  camera moves.
- **Decals are records in a manager, not components.** A `decal-manager` component
  (`src/component/decal-manager/`, GLOBAL-unique) owns every decal in the scene as a plain,
  JSON-safe `DecalRecord` carrying its own world `position`, addressed by a string id:
  `addDecal(init) → id` / `addDecals` / `setDecal(id, patch)` / `removeDecal(id)` /
  `getDecal(id)` (a copy). Don't make a decal a component again: a component per decal means a
  nexus and a transform per decal, and at 5,000 that scene-tree overhead measured several times
  the cost of drawing them. The records live at module level in `records.ts` (a leaf module), in
  a set keyed by the manager's **raw** object — always `decalSetOf(rawOf(manager))`, since a
  Proxy is a different key and silently yields an empty set (the serializer shipped that bug
  once). The manager has no data fields and an empty `PROPERTY_ALLOWLIST`; its decals are saved
  and loaded with it, ids included. **Never mutate a record in place**: the set's `version` and
  change log (`changed` / `removed` / `logOverflow`) are the only change signals, and nothing
  re-reads a set whose version has not moved.
- **A decal is drawn by the terrain shader, with no geometry.** The image is projected along
  `normal` onto whatever cell-map surface lies within `depth` of `position`. `unified.frag`'s
  `applyDecals` blends decals into terrain albedo **before lighting** in the cell pass (mode 0
  only), so they are lit, shadowed, fog-styled and pixelated with the ground and follow smoothed
  terrain and custom shapes with nothing to keep in sync with remeshing. The GPU store
  (`camera/render/decal-store.ts`, a leaf module) is ONE RGBA32F texture: XZ bin words first,
  then 6-texel records. The record layout is hard-coded again in `unified.frag` — change both
  together, and `decalSamplesAt` (the CPU mirror `test:decals` pins against a linear scan). It
  reuses `buildShapeGrid`; looks are sorted by `renderOrder` first so bin order is draw order.
  The shader walks a bin **backwards** and composites top-down, so past
  `MAX_DECALS_PER_FRAGMENT` (8) it is the bottom layers that drop. Limits, all deliberate:
  **the unified program now uses all 16 guaranteed samplers** (decals took units 10/11, which is
  why bins and records share a texture — a new sampler needs one freed first); all decals in a
  pass must be on **one atlas page** (the majority page wins, the rest are skipped with one
  warning); albedo only; the projection is planar, so a decal does not wrap a floor-to-wall
  corner; the steep-face cutoff (`faceCutoff`) tests the interpolated surface normal, not
  `v_trueFaceDir`, so it fades smoothly across smoothed terrain; and any change to what is
  *drawn* rebuilds and re-uploads the whole store (about 3.5 ms at 5,000 decals), so a decal
  animated every frame is paid for by the total count.
- **Decals are fog-tracked by a presentation layer, never by the shader.**
  `decal-manager/presentation.ts` (a leaf module) mirrors `cell-map/deferred-presentation.ts`:
  the record is always authoritative, and what is drawn is each decal's **presented look**,
  which catches up only when the decal's place is observed (centre or any corner). A decal added
  out of sight is not drawn, a changed one keeps its old look, a removed or moved one leaves a
  **ghost** at the old place until that place is seen. The shader only ever receives presented
  looks and knows nothing about memory. Looks store texture key + frame, never atlas UVs, so an
  atlas repack cannot corrupt them. Whether tracking is on comes from the **renderer** (a live
  fog-of-war component with `memory !== 'none'`), not from whether the predicate is installed,
  and the decal predicate fails **closed** before fog's first sweep — terrain's fails open, but
  a decal that flashes on screen at scene start is a leak. Cost follows change, not count: a
  frame with no set change re-reads nothing, a change re-reads only the logged records, and
  decals waiting to be seen are rejected against fog's per-shape XZ bounds
  (`DecalVisionBounds`) before the real test, which is budgeted per frame. Known limits: a decal
  presents whole (one corner seen reveals all of it), a reveal is a pop, and `memory: 'none'`
  keeps no decal memory. Games that save their own state use `fogOfWar.exportDecalMemory()` /
  `importDecalMemory(state)` / `clearDecalMemory()` (`fog-of-war/decal-memory-state.ts`); held
  looks are keyed by **decal id**, so a rebuilt scene only has to give its decals the ids they
  had (no id map, unlike phantoms). Import after the decals exist, and call `clearDecalMemory()`
  for an authored map that should start with its decals already known — without either, a fresh
  fog scene shows no decal until it is seen. `test:decal-presentation` pins the rules and the
  record store; the browser scene `test/scenes/decal-test.js` pins them on real pixels.
- **Particles are stateless records in a manager; nothing visits a particle on the CPU.** A
  `particle-manager` (`src/component/particle-manager/`, GLOBAL-unique) owns one pool. A record
  is written ONCE, at spawn (`pool.ts`: 3 RGBA32F texels — position + birth, velocity + lifetime,
  seed / effect row / emitter row / size); `particle.vert` derives everything else from
  `age = emitter clock − birth` with a closed-form motion (`motion.ts` is the CPU mirror
  `test:particle-motion` pins against numerical integration). So there is no per-particle update,
  no collision response, no trail, and a spawn is the only record upload — don't add per-frame
  particle state; a new behaviour must be a function of age, the record and the effect row. An
  **effect** is data (`effect.ts`: `registerParticleEffect` or the manager's own `effects`),
  normalized once and packed into a 48-texel row; an **emitter row** (`records.ts`, 4 texels)
  carries a clock, fog visibility, tint, flags, position and four light indices. Every emitter —
  component, static, or a burst that is fog-tracked or lit — has its own row and its **own
  clock**, which is what makes a paused nexus or a `speed-dial` freeze or slow its particles for
  free. **A reused row keeps its clock** (`initEmitterRow`): the last owner's records are dead
  only because their end time is behind it, and resetting it to zero replays every one of them —
  a bug that shipped mid-build and showed up as bursts reappearing in the fog. The three layouts
  are hard-coded again in `particle.vert`; change each with its module. Effect durations are
  milliseconds, rates and speeds per second, angles degrees. Like decals, state lives at module
  level keyed by the manager's **raw** object (`particleSetOf(rawOf(manager))`).
- **Particles have their own program and their own texture units.** The unified program has no
  sampler to spare, so `render-particles.ts` builds a second program (and its own VAO) per
  camera, sharing the projection and depth maths with `unified.vert` through
  `shader/chunks/projection.glsl` (`#include "projection"`, expanded by `compose-shader.ts`) —
  there must be exactly one statement of that depth, since a particle's is compared against what
  the cell pass wrote. `depth-frame.ts` is likewise the one statement of the window bounds both
  the sprite and particle passes feed it. Units: 16 records, 17 emitters, 18 effects, 19 lights,
  20 atlas page; it also reads depth on 2, solidity on 3 and the visibility shapes on 12/13 where
  the unified program keeps them. Output is **colour only** (`drawBuffers [0, NONE, NONE]`), so a
  particle never stamps the id/aux masks post effects read, and premultiplied, so one blend
  function serves alpha and additive in one draw. The pool has **two regions**: an overlay ring
  (drawn in one call after the sprites) and a slab-allocated world region, where each world-layer
  emitter or burst is a `ParticleDrawUnit` that `renderSprites` sorts among the sprites by ONE
  depth key and draws by switching program mid-pass (`enterParticlePass` /
  `leaveParticlePassForSprites`). Sorting is per unit, never per particle.
- **Everything the renderer decides for particles on the CPU is per emitter row, per camera, per
  frame** — which is why the emitter table is re-uploaded per camera. `particle-fog.ts` runs
  `computeFogVisibility` at each `EMITTER_FLAG_FOG` row (`fog: 'emitter'`, the default: hidden
  with its place, same predicate as a sprite, fails open with no committed window);
  `fog: 'particle'` is a radial test in the vertex shader with **no line of sight**; particles
  have no fog memory under any `memory` mode. `particle-lights.ts` gives each `EMITTER_FLAG_LIT`
  row its four nearest point/spot lights from a light data texture (`lights.ts`: directional
  light is folded into one base colour as it falls on level ground, since a billboard has no
  normal) and builds nothing when no row is lit. `particle-frames.ts` writes atlas rects for
  textured effects into the effect table — **one atlas page** per camera, an effect on another
  page falls back to its plain shape with one warning; flipbooks hold at most 16 frames.
  `killOnSolid` needs the solidity texture, which the cell pass otherwise keeps current only for
  fog and depth cues — `particlesNeedSolidity` forces it, and forgetting that makes the flag a
  silent no-op. Known limits: `softness` fades in terrain-pixel steps (depth is base-resolution);
  a `killOnSolid` particle that passes through a wall shows again beyond it; a `camera-volume`
  emitter follows the FIRST camera only; a lit particle far from its emitter can miss a light.
  `test:particle-effect` / `-records` / `-motion` / `-emitters` / `-lights` pin the leaf modules;
  the browser scene `test/scenes/particle-test.js` exercises the rest on real pixels.
- **Animation cues are messenger broadcasts, sent when a frame position is entered.**
  `Animation.cues` (`{ at, name }`, `at` = position in `frames`) go out as
  `ANIMATION_CUE_MESSAGE` with body `{ cue, at, animation, controller }`; there is no handler key
  on the animation or the controller. The frame-advance loop lives in
  `animation-controller/playback.ts` (a leaf module, so `test:animation-cues` runs it under bare
  `tsx`): `advanceFrames` reports every position entered, and `methods.ts` turns the cues on
  them into broadcasts through the nearest messenger up the tree (`resolveCueMessenger`; a miss
  is not cached, so a messenger added later is picked up). The loop polls messages after render,
  so a cue raised in `update` is delivered in the same frame. `normalizeAnimation` is the single
  statement of the per-animation defaults; a new `Animation` field goes there, and in
  `freezeAnimation` if it is an object. To cue a shared set use `animationMap.setCues`, which
  swaps in a new frozen animation; `controller.setCues` detaches the controller from the map.
- **Every sound plays on an audio bus, and the graph is built in two leaf modules.**
  `audio-player/voice-chain.ts` is the one statement of the per-voice chain (head → EQ → gain →
  stereo or HRTF panner → bus, plus a reverb send); `playInternal`, `playStretched` and
  `openInput` differ only in the head node they hand it. `audio-player/bus.ts` owns buses and
  insert stages: `bus.input → [insert] → bus.output → master gain`, with `bus.wet` carrying the
  bus's reverb sends to the one shared convolver and mirroring the bus level (so a muted bus has
  no reverb, but an insert processes the dry signal only). `master` is a reserved name for the
  final stage (`master gain → [insert] → master out → destination`), not a bus. Nothing may
  connect a voice straight to `_masterGain` any more — a voice's destination is always
  `resolveBus(...)` for `active.bus`, which is exactly what the old `TrackController.spatial`
  rewire got wrong. `buses` is saved data on the player; live inputs (`InputController`) and
  inserts hold **caller-owned native nodes**, are runtime-only, are never stopped or freed by
  the engine, and die with the player's `AudioContext` on dispose. `VoiceController` is the
  shared base of `TrackController` and `InputController`; a new per-voice live setting goes
  there and in `voice-chain.ts`, not in either subclass. Graph changes on live audio go through
  `fadeAround`, which applies a still-waiting change before scheduling the next (dropping it
  loses a rewire). Both leaf modules import nothing from the registry so `test:audio-graph` can
  run them under bare `tsx` against a fake context; the browser scene
  `test/scenes/audio-test.js` exercises the same paths on real audio. The engine stays
  library-agnostic: an outside audio library connects through a live input and an insert, never
  through an engine dependency.
- **Never pause a real entity's nexus to "freeze" it for rendering.** An earlier fog-of-war
  sprite-tracking build stopped a tracked sprite's stale ghost from drifting by setting
  `nexus.paused = true` on the tracked sprite's own nexus while it was out of sight — which
  doesn't just stop its rendering, it halts `traverseAndUpdate`'s (`src/loop/update.ts`) entire
  dispatch for that subtree, silently freezing any *other* gameplay logic (AI, timers, anything)
  attached to that same entity too. The fix: `fog-of-war`'s own `update()`
  (`src/component/fog-of-war/methods.ts`) drives `sprite._fowStatus` (`'visible' | 'obscured' |
  'phantom'`) every frame and, on the visible→obscured transition, spawns a completely separate
  "phantom" nexus (`newComponent('nexus'/'transform'/'sprite', ...)`, marked `_generated = true`
  so it's excluded from serialization) as a frozen last-seen stand-in — the real sprite's own
  nexus/pause state is never touched, so its own update logic keeps running normally while
  off-screen. The phantom disposes itself (`markForDisposal`) the instant vision returns to its
  own (frozen) position, independent of wherever the real entity has since moved. General lesson:
  rendering-driven state (visibility, styling) belongs on a field the render path reads
  (`_fowStatus`), never on a mechanism (`nexus.paused`) that also gates unrelated simulation.
- **A cell edit must dirty every chunk whose mesh reads that cell, and that depends on the
  mesher.** Greedy meshing reads only across a chunk face; the smoothed mesher
  (`mesh_build_chunk_smoothed_impl`) reads a margin of `smoothing` cells on every axis, diagonals
  included, plus one more when `normalSmoothing > 0` (border normals need the vertices one hop out
  to be final). `src/component/cell-map/dirty-reach.ts` (a leaf module) is the single statement of
  that rule; `markChunksDirty` / `markChunkAndNeighborsDirty` apply it to both the resident `dirty`
  flag and the mesh cache. If you change the mesher's `overlap`, change `meshReadReach` with it —
  a reach smaller than the margin rebuilds one side of a border and not the other, which shows as
  a seam that persists until something else rebuilds the neighbour. `test:dirty-reach` pins the
  rule and `test:wasm-mesh`'s border-agreement check pins that two adjacent chunks emit identical
  border positions and normals.
- **A custom shape's solidity byte is the id of its occupancy mask, and only the cast-shadow
  ray reads it.** The solidity byte is 0 for air, 255 for a cell that fills its cube, and
  1..254 for a custom shape that does not: the id of a 4 x 4 x 4 occupancy mask
  (`src/component/cell-map/shape-occupancy.ts`, a leaf module). Every "is this cell solid"
  test, in the shaders and in every CPU mirror (`ray-blocked.ts`, the fog sweep), is
  **non-zero**, never `== 255` and never `> 127` -- line of sight, fog and AO must keep
  treating a partial cell as a cube, because the CPU mirrors know only whole cells and have
  to agree with the shader ray for ray. `rayBlocked(origin, dest, refine)` in `unified.frag`
  is the one DDA; `refine` is true for cast shadows only, where a partial cell blocks only
  at its set sub-cells (`occupancyHit`) and the start cell is tested too. Without this a
  roof slope was shadowed by the empty part of the next roof cell, in a pattern that
  repeated per cell. A shape is reduced to its mask when it is registered
  (`rebuildDirtyChunks` passes the id to `mesh_custom_commit`); equal masks share an id and
  past 254 distinct masks a shape falls back to 255 with one warning. Registering or
  clearing a shape changes the byte of cells that did not change, so it drops the cached
  solidity map and bumps the store generation (`invalidate_solidity`). Masks are
  centre-sampled on purpose: a set sub-cell then reaches at most about 0.2 of a cell past
  the true surface, which `SHADOW_LIFT_PARTIAL` clears; marking every sub-cell the surface
  touches would make shapes shadow themselves in steps. The bit order
  (`sx + 4*sz + 16*sy`) is hard-coded in the module and in `occupancyHit` -- change both.
  Known limits: shadow detail on and from a custom shape is a quarter of a cell; contact
  shadows on a custom shape's own faces start 0.2 of a cell out; a shape with no inside
  (a flat panel) occupies every sub-cell it touches. `test:shape-occupancy` pins the masks
  and ids, `test:wasm` the byte.
- **Solidity and the region index share one texture, `u_cellGrid`.** An R8UI array on unit 3,
  stacked along Y: rows `[0, Y)` are solidity, rows `[Y, 2Y)` the region index, each uploaded
  straight from its own buffer on its own schedule (`ensureCellGrid` in
  `render-cell-maps.ts`). The region half is allocated only once some cell carries a region;
  growing or resizing the texture blanks both halves and resets both tracked versions. They
  were merged to free unit 9 for `u_shapeOccupancy`, so the unified program is still at all
  16 samplers. The particle program reads the same texture as an integer sampler.
- **The cell that owns a face fragment comes from stepping against `v_trueFaceDir`, not from
  assuming the face is on a cell boundary.** `emissionCellFromFace` (`unified.frag`) floors a
  point pushed `OWNER_CELL_EPS` cells into the solid. It feeds the per-cell emission colour, the
  fog owner cell and the region lookup. The older "floor, then subtract 1 on positive faces" was
  right for cubes only: a custom shape's inset wall or slope lies inside its cell, so the `-1`
  picked the neighbour. Known limit: a face flush with its cell's *near* boundary that faces into
  the cell still resolves to the neighbour; an exact answer needs the owner cell baked per vertex.
- **The per-frame tree walks read a per-nexus structure record, not `components`.**
  `src/component/nexus/structure.ts` builds, per nexus, its first transform, child nexuses,
  children with update work (`updaters`), speed-dials, and its sprites / vision-sources /
  visibility-volumes / cell-maps, in one scan, and keeps the record on the **raw** nexus object
  — always `structureOf(rawOf(nexus))`; the field is not in the nexus allowlist, so a read
  through the Proxy is taken for a child-by-name lookup. `traverseAndUpdate`, `propagate`,
  `walkOnScreen`, `indexNexusComponents` and the sprite collection in `collect-renderables` all
  go through it, which is what makes those walks O(nexuses) with no Proxy `get` traps instead
  of several trap reads per component per frame. A new per-frame question about a nexus's
  children belongs in the record, not in a new scan. The record is rebuilt when `components`
  is replaced or changes length (checked on every read) and when `invalidateNexusStructure` is
  called — which `bubbleUpdateWorkTrue` / `recomputeAndBubbleUpdateWork` do, because a child's
  `_hasUpdateWork` flipping changes `updaters` without touching the array. Anything else that
  writes `_hasUpdateWork` must invalidate the parent too. The update walk iterates `updaters`
  as read before the nexus's own update ran, so a child added mid-walk is first updated on the
  next frame. `scene-index.ts` imports the record's type only, so it stays free of the registry
  for the fog sweep's bare-`tsx` test. `test/scenes/nexus-stress-test.js` is the scene to
  measure these walks with.
- **Every transform declares a `mobility`, and there is no default.**
  `newComponent('transform', …)` without `mobility: 'static' | 'dynamic'` throws. `dynamic` is
  recomputed every frame, so a direct vector write (`t.position.x = …`) is picked up. `static`
  changes **only through the transform's own methods** (`setPosition`, `translate`,
  `setRotation`, `rotate`, `setScale`, `scaleBy`, `setMobility`) or a whole-vector assignment
  through the component (`t.position = v`), each of which queues one recompute; a direct write
  to a static transform's vector fields is not picked up. `updateWorldTransforms`
  (`transform/world.ts`) skips a subtree whose transforms are all static when nothing above it
  was recomputed that frame; a static transform under a dynamic ancestor is recomputed every
  frame. `transform/mobility.ts` holds the two things the pass needs, both on the **raw** nexus
  like the structure record: the bubbled `_transformWork` flag (a dynamic first transform here
  or below) and the queue of nexuses needing one recompute. `addComponent`, `detachFromParent`
  and `disposeComponent` keep them right through `noteTransformAttached` /
  `noteTransformDetached`. **Engine code that writes a transform's vectors directly must call
  `noteTransformChanged(transform)` afterwards** (camera pan and zoom, and fog-of-war's phantom
  refreeze, already do), or it silently does nothing on a static transform. A saved scene with
  no `mobility` loads as `dynamic`. The `checkStaticTransforms` config option (on by default in
  the dev bundle via the `__DEV_BUILD__` define, off in production) reports a direct write to a
  static transform once per transform; it visits every static transform every frame, so turn it
  off before measuring (`nexus-stress-test` does).
- **"Is this on screen" is asked, not maintained.** There is no `transform.onScreen` field.
  `transform.isOnScreen()` (`isTransformOnScreen` in `transform/on-screen.ts`, which takes a raw
  or Proxy transform and is what engine code calls) tests the transform's world position against
  every camera when called and remembers the answer until the cameras are next resolved, so the
  cost follows the callers (animation controllers), not the nexus count. From an `update` it
  reflects the previous frame's cameras and world position. `updateOnScreenFlags` now only
  resolves the cameras and, while the scene index has a reader, walks the tree to fill it; with
  no fog-of-war it does not walk the tree at all. Don't reintroduce a per-nexus flag.
- **The scene index is filled only while something reads it.** `scene-index.ts` keeps a set of
  consumer ids (`retainSceneIndex` / `releaseSceneIndex`); with none, the on-screen pass visits
  no sprite and every count reads 0. Fog-of-war retains from its `update` (past the
  `memory: 'none'` bail) and releases in `dispose`. A new reader of `sceneIndex` must retain
  it, or it will read an empty index in a scene without fog-of-war.
- **The scene's sprite list is kept up to date, not rebuilt.** `sprite-list.ts` holds, per true
  root nexus, a sequence of **groups**, one per nexus that has sprites, and the flat
  `sprites` / `rawSprites` / `transforms` / `selfLit` arrays `collectRenderables` hands the draw
  path. A change re-reads only the nexuses it touched; the old walk re-read every sprite in the
  scene on any sprite add, removal or `visible` toggle (about 90% of render time under steady
  spawning). Nothing is watched: the places that change what a nexus contributes call
  `noteSpriteNexusChanged` (its sprites, first transform or vision-sources; a sprite's `visible`
  or `renderOrder`), `noteSpriteSubtreeChanged` (a nexus attached or disposed) or
  `noteSpriteSubtreeDetached` (a nexus moved or removed). **A new way to change any of those
  must call one of them**, or the draw list goes stale with no error. The flat arrays are
  shared by every camera and are the **same four arrays for the life of the list, rewritten
  in place** when it changes (`list.version` is the change signal); replacing them on every
  change was megabytes of garbage a second in a game that spawns or toggles sprites steadily. Order rules the draw path depends on: a nexus's sprites are adjacent and in
  `renderOrder` (ties in `components` order); a group's place is **the order in which its
  nexus first got a sprite in the live tree** (tree order for a list built over an existing
  scene); a nexus that is detached and attached again, even within one frame, is a new
  arrival at the end; a group whose sprites are all hidden keeps its place. Between two
  entities at exactly equal depth, list order decides and nothing game-facing overrides it
  (`renderOrder` only orders the sprites of one nexus). A camera whose scene root is itself
  nested under another nexus still uses the old walk (`collectVisibleSprites`).
- **Per-frame engine code must not allocate, and a read through a component Proxy allocates.**
  Measured in a real game with V8's allocation sampler: a hot loop that reads fields off
  Proxy components (`sprite._fowStatus`, `cellMap.chunkSize`, `camera.glResources`) produces
  steady garbage from the `get` trap, tens of megabytes a second at a few thousand sprites.
  So a loop that runs per sprite, per chunk or per cell reads **raw** objects: resolve them
  once outside the loop (`rawOf`), or take them from a structure that already holds them
  (`structureOf(...).rawSprites` / `.transform`, `sceneIndex.rawSprites` / `.rawTransforms`,
  the sprite list's `rawSprites`). Hand a Proxy on only to code that calls methods or needs
  a write side effect. The other repeat offenders, all found the same way: an object or
  array literal as a return value on a per-cell path (`worldToLocal` takes an `out` scratch
  for this), `for (const [k, v] of map)`, `array.splice(0, n)` to empty a queue (it returns
  a new array), a `Set` or `Map` holding fractional numbers (each one is boxed), and spread
  arguments (`f(...arr)`) in a function too large to be optimized. Module-level scratch
  objects and typed arrays grown to a high-water mark are the house style. To check, attach
  the sampling heap profiler (CDP `HeapProfiler.startSampling` with
  `includeObjectsCollectedByMinorGC`) to a running game and read the top allocating
  functions; `performance.memory` growth per second is a quick before-and-after.
- **`nexus.removeComponent(component)` detaches without disposing.** The component (a nexus
  takes its subtree) keeps its state and stops taking part: no update, no world transform, no
  rendering, and tree queries no longer find it. `addComponent` puts it back anywhere. It is
  for pooling and parking; nothing is freed, so a parked component that is never re-added
  still needs `markForDisposal`. It goes through the same `detachFromParent` a move does, then
  bumps the renderable versions. The type registry is left alone (its queries are scoped by
  the `parent` chain); the name-registry entry is dropped, so pass `registerByName` again on
  re-add. A component removed while still in the init queue is dropped from it and not
  initialized on re-add.
- **`_hasUpdateWork` follows the method registry.** Registering or unregistering a component
  type's `update` after instances exist bumps `updateWorkEpoch` (`types.ts`); the next
  `updateScene` recomputes the scene's flags once and `addComponent` recomputes a subtree
  attached afterwards. `disposeComponent` recomputes the parent chain, removes the component
  from `components` **in place** (order kept — sprite layering reads it), and takes
  `parentTornDown` from `Nexus.dispose` so a teardown is not quadratic.
- **Init is queued by reference.** `newComponent` and the scene loader call
  `queueInitComponent(proxy)`; only the public `queueInit(id)` makes the scheduler index the
  scene. The queue is consumed with a head index, never `shift()`.
- **Naming conventions.** Module-level / reusable variables are `camelCase` (no underscore
  prefix). Functions `camelCase`, types `PascalCase` (enforced by eslint).
- **No `any`.** The engine eslint config errors on `@typescript-eslint/no-explicit-any` and
  requires explicit function return types.
- **No repo-wide release-process doc.** For wrapping up a multi-phase effort before a release,
  the established pattern is a numbered `NN-implementation-summary.md`-style doc — a plain-language
  summary of what shipped, what was verified, and what's still a known gap.

## Commands

```bash
npm run build:dev          # webpack dev bundle → test/dev/omosuen.js
npm run build              # dev + prod bundles
npm run lint               # eslint . --ext .ts  (must stay clean)
npm run test:wasm          # WASM solidity golden suite
npm run test:wasm-mesh     # WASM mesher golden suite
npm run test:wasm-audio    # WASM audio golden suite
npm run test:audio-graph   # voice chain, buses, inserts (fake Web Audio context)
npm run test:alpha-scan    # partial-alpha scan + palette translucency (sprite depth ordering)
npm run test:shape-occupancy  # custom-shape occupancy masks + ids (cast shadows)
npm run test:decals        # decal store: binning + projection mirror
npm run test:decal-presentation  # decal fog tracking rules
npm run test:animation-cues  # frame-advance loop + cue rules
npm run test:particle-effect    # effect normalizing, packing, presets
npm run test:particle-records   # pool, emitter rows, bursts, clock rebase
npm run test:particle-motion    # closed-form motion vs integration, reach
npm run test:particle-emitters  # continuous + static emitters, camera volume
npm run test:particle-lights    # lit effects: nearest-light pick + shading
```

Run the demo harness over HTTP (ES modules don't load from `file://`):
`npx serve test` then open `http://localhost:<port>/state-overlay-demo.html` (or another
page in [test/](test/)). The built engine bundle is loaded by the test HTML from `test/dev/`.
