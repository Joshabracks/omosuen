#version 300 es
precision highp float;
precision highp int;

// ---------------------------------------------------------------------------
// Particles: one camera-facing quad per particle record, drawn instanced.
//
// A particle is STATELESS. Its record was written once, at spawn; everything
// here is derived from its age on its emitter's clock. Three RGBA32F data
// textures, each laid out by the module named beside it -- the layouts are
// hard-coded below and MUST be changed together with those modules:
//
//   u_particleRecords   particle-manager/pool.ts      3 texels per particle
//   u_particleEmitters  particle-manager/records.ts   4 texels per emitter
//   u_particleEffects   particle-manager/effect.ts   48 texels per effect
//
// The motion expressions are mirrored on the CPU in particle-manager/motion.ts
// (which `test:particle-motion` checks against numerical integration).
// ---------------------------------------------------------------------------

in vec2 a_position;   // quad corner, -0.5..0.5

    // Shared projection uniforms (u_viewportSize, u_cameraPosition, u_zoom,
    // u_axonometricAngle, u_orbitYaw, u_cellSize, u_windowSize, u_worldOffset)
    // and the projection + depth functions -- see chunks/projection.glsl.
    // This pass sets them exactly as the sprite pass does.
#include "projection"

uniform highp sampler2D u_particleRecords;
uniform highp sampler2D u_particleEmitters;
uniform highp sampler2D u_particleEffects;
    // gl_InstanceID restarts at 0 for every draw; this is the draw's first record.
uniform int u_instanceBase;
// xyz = the world position of the draw unit being drawn, w = 1 when set.
// A world-layer unit is ordered against sprites as ONE item, so every
// particle in it writes the unit's depth to gl_Position.z and is tested
// against the sprite depth buffer with it. w = 0 (the overlay layer, drawn
// with the depth test off) keeps each particle's own depth.
uniform highp vec4 u_unitDepth;

    // The bridge from a full-resolution screen position to the base-resolution
    // cell framebuffer (render/framebuffers.ts computeFboUvBridge), which is
    // what defines terrain's pixel grid on screen.
uniform highp vec2 u_screenSize;
uniform highp vec2 u_fboUvScale;
uniform highp vec2 u_fboUvOffset;
uniform highp vec2 u_fboSize;

const int RECORD_TEXELS = 3;
const int RECORD_WIDTH_SHIFT = 10;      // record texture is 1024 texels wide
const int RECORD_WIDTH_MASK = 1023;
const int EMITTER_TEXELS = 4;
const int EMITTERS_PER_ROW_SHIFT = 6;   // emitter texture holds 64 emitters per row
const int EMITTERS_PER_ROW_MASK = 63;
const int LUT_SAMPLES = 16;
const int EFFECT_TEXEL_COLOR_LUT = 8;
const int EFFECT_TEXEL_SIZE_LUT = 24;
const int EFFECT_TEXEL_FRAME_RECTS = 32; // 16 atlas rects, written by the renderer

    // Cell solidity, for `killOnSolid` effects: the cell pass's own texture,
    // on its own unit (render-cell-maps.ts). u_solidSize.x == 0 = none.
uniform highp usampler2DArray u_cellSolidity;
uniform ivec3 u_solidSize;     // texture size, in cells
uniform ivec3 u_solidOrigin;   // world cell of the window's origin
uniform ivec3 u_solidWrap;     // toroidal offset of that origin in the texture

    // Fog-of-war shapes, for `fog: 'particle'` effects: the same two data
    // textures, on the same units, that unified.frag reads (layout in
    // camera/render/visibility-shapes.ts). u_visNumShapes 0 = no fog.
uniform int u_visNumShapes;
uniform highp sampler2D u_visShapes;
uniform highp usampler2D u_visBins;
uniform highp vec2 u_visGridOrigin;   // world X/Z of bin (0,0)
uniform highp float u_visBinSize;     // world units
uniform ivec2 u_visBinDims;           // bins along X, Z (0 = empty)
const int VIS_TEX_WIDTH = 1024;       // must match visibility-shapes.ts

    // Scene lights, for `lit` effects (layout in particle-manager/lights.ts):
    // one light per texture row, (x, y, z, radius) then (r, g, b, hardness).
    // u_baseLight is ambient plus directional light on level ground.
uniform highp sampler2D u_particleLights;
uniform vec3 u_baseLight;
const float DRAG_EPSILON = 1e-4;        // must match motion.ts
const float TAU = 6.2831853;
// Raw-depth units (world units). Far above the 24-bit depth step, far below
// anything visible.
const float UNIT_DEPTH_NUDGE = 0.03;

// Per-particle values the fragment shader needs. All flat: every fragment of
// a particle shares them.
flat out vec4 v_color;        // rgb, a = opacity (not premultiplied)
flat out vec4 v_quad;         // xy = centre in screen pixels, zw = size in pixels
flat out vec2 v_rotation;     // cos, sin
flat out vec4 v_look;         // shape, additive, pixel snap, softness (window depth)
// This particle's own window-space depth, for the terrain test and soft
// fade. gl_FragCoord.z cannot be used for those: for a world-layer unit it is
// the UNIT's depth (see u_unitDepth).
flat out highp float v_depth;
flat out vec4 v_frame;        // atlas rect (minU, minV, maxU, maxV); zero = a plain shape

vec4 recordTexel(int index) {
    return texelFetch(u_particleRecords,
        ivec2(index & RECORD_WIDTH_MASK, index >> RECORD_WIDTH_SHIFT), 0);
}

vec4 emitterTexel(int emitter, int texel) {
    return texelFetch(u_particleEmitters,
        ivec2((emitter & EMITTERS_PER_ROW_MASK) * EMITTER_TEXELS + texel,
              emitter >> EMITTERS_PER_ROW_SHIFT), 0);
}

// One effect per texture row.
vec4 effectTexel(int effect, int texel) {
    return texelFetch(u_particleEffects, ivec2(texel, effect), 0);
}

float hash(float n) {
    return fract(sin(n * 12.9898) * 43758.5453);
}

// One component of the turbulence noise: two sines with seed-driven phases,
// always within +/-1.5. The wander is the difference between this at age t and
// at age 0, so a particle starts exactly on its path and never strays further
// than 3x the amplitude -- the bound motion.ts's turbulenceReach relies on.
float wanderNoise(float seed, float axis, float phase) {
    float p1 = hash(seed * 91.7 + axis * 7.13);
    float p2 = hash(seed * 47.3 + axis * 3.71);
    return sin(TAU * (phase + p1)) + 0.5 * sin(TAU * (phase * 2.3 + p2));
}

float sizeAt(int effect, float life) {
    float x = clamp(life, 0.0, 1.0) * float(LUT_SAMPLES - 1);
    int i = min(LUT_SAMPLES - 2, int(floor(x)));
    float f = x - float(i);
    float a = effectTexel(effect, EFFECT_TEXEL_SIZE_LUT + (i >> 2))[i & 3];
    int j = i + 1;
    float b = effectTexel(effect, EFFECT_TEXEL_SIZE_LUT + (j >> 2))[j & 3];
    return mix(a, b, f);
}

vec4 colorAt(int effect, float life, bool nearest) {
    float x = clamp(life, 0.0, 1.0) * float(LUT_SAMPLES - 1);
    if (nearest) {
        int n = min(LUT_SAMPLES - 1, int(floor(x + 0.5)));
        return effectTexel(effect, EFFECT_TEXEL_COLOR_LUT + n);
    }
    int i = min(LUT_SAMPLES - 2, int(floor(x)));
    return mix(
        effectTexel(effect, EFFECT_TEXEL_COLOR_LUT + i),
        effectTexel(effect, EFFECT_TEXEL_COLOR_LUT + i + 1),
        x - float(i));
}

ivec2 visTexel(int i) {
    return ivec2(i % VIS_TEX_WIDTH, i / VIS_TEX_WIDTH);
}

int visBinWord(int i) {
    return int(texelFetch(u_visBins, visTexel(i), 0).r);
}

// Fog-of-war visibility of one particle, for `fog: 'particle'`: how far into
// any vision source's range (or visibility volume) it is, 0..1. RANGE ONLY --
// there is no line-of-sight test, so a particle behind a wall but within
// range still shows. Walks the same bin of the same shape store as terrain
// and sprites do.
float particleFog(vec3 p) {
    if (u_visNumShapes <= 0) return 1.0;
    if (u_visBinDims.x <= 0) return 0.0;
    vec2 g = floor((p.xz - u_visGridOrigin) / u_visBinSize);
    if (g.x < 0.0 || g.y < 0.0 ||
        g.x >= float(u_visBinDims.x) || g.y >= float(u_visBinDims.y)) return 0.0;
    int bin = int(g.y) * u_visBinDims.x + int(g.x);
    int start = visBinWord(bin);
    int end = visBinWord(bin + 1);
    int base = u_visBinDims.x * u_visBinDims.y + 1;
    float best = 0.0;
    for (int k = start; k < end; k++) {
        int si = visBinWord(base + k);
        vec4 a = texelFetch(u_visShapes, visTexel(si * 2), 0);      // pos, radius
        vec4 b = texelFetch(u_visShapes, visTexel(si * 2 + 1), 0);  // fade, half
        float v;
        if (b.y >= 0.0) {
            // A visibility volume: a box, with a fade band outside it.
            float d = length(max(abs(p - a.xyz) - b.yzw, 0.0));
            v = d <= 0.0 ? 1.0
              : (b.x <= 0.0 || d >= b.x) ? 0.0
              : 1.0 - smoothstep(0.0, b.x, d);
        } else {
            float dist = distance(p, a.xyz);
            float outer = a.w + b.x;
            v = dist >= outer ? 0.0
              : outer > a.w ? 1.0 - smoothstep(a.w, outer, dist)
              : 1.0;
        }
        best = max(best, v);
        if (best >= 1.0) break;
    }
    return best;
}

// What a lit particle at `p` receives: the base light plus the (up to four)
// positional lights chosen for its emitter, each by distance alone with the
// terrain shader's falloff. Mirrored by particleLightAt in lights.ts.
vec3 particleLight(vec3 p, vec4 lightIndices) {
    vec3 light = u_baseLight;
    for (int k = 0; k < 4; k++) {
        float index = lightIndices[k];
        if (index < 0.0) continue;
        int row = int(index + 0.5);
        vec4 a = texelFetch(u_particleLights, ivec2(0, row), 0);
        vec4 b = texelFetch(u_particleLights, ivec2(1, row), 0);
        float dist = distance(p, a.xyz);
        if (dist >= a.w) continue;
        // hardness 1 would make the two edges equal, which smoothstep leaves undefined.
        light += b.rgb * (1.0 - smoothstep(min(a.w * b.w, a.w - 1e-3), a.w, dist));
    }
    return light;
}

// Whether world point `p` is inside a solid cell of the resident window.
// Outside the window, or with no cell-map, nothing is solid.
bool insideSolid(vec3 p) {
    if (u_solidSize.x <= 0) return false;
    ivec3 local = ivec3(floor(p / u_cellSize)) - u_solidOrigin;
    if (any(lessThan(local, ivec3(0))) || any(greaterThanEqual(local, u_solidSize))) return false;
    return texelFetch(u_cellSolidity, (local + u_solidWrap) % u_solidSize, 0).r != 0u;
}

// Parks the vertex outside the clip volume: the particle draws nothing.
void cull() {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_color = vec4(0.0);
    v_quad = vec4(0.0);
    v_rotation = vec2(1.0, 0.0);
    v_look = vec4(0.0);
    v_frame = vec4(0.0);
}

void main() {
    int texelBase = (u_instanceBase + gl_InstanceID) * RECORD_TEXELS;
    vec4 spawn = recordTexel(texelBase);          // xyz = spawn position, w = birth (ms)
    vec4 launch = recordTexel(texelBase + 1);     // xyz = velocity (/s), w = lifetime (ms)
    float lifetime = launch.w;
    if (lifetime <= 0.0) { cull(); return; }      // a free slot

    vec4 ids = recordTexel(texelBase + 2);        // seed, effect, emitter, size multiplier
    float seed = ids.x;
    int effect = int(ids.y + 0.5);
    int emitter = int(ids.z + 0.5);

    vec4 emitterState = emitterTexel(emitter, 0); // clock (ms), fog, opacity, flags
    float age = emitterState.x - spawn.w;
    if (age < 0.0 || age >= lifetime) { cull(); return; }
    vec4 modes = effectTexel(effect, 6);          // pixel snap, fog, lit, kill on solid
    // Fog mode 0 ('emitter'): the whole emitter's visibility, worked out on
    // the CPU for this camera. Modes 1 and 2 are settled further down.
    float opacity = emitterState.z * (modes.y < 0.5 ? emitterState.y : 1.0);
    if (opacity <= 0.0) { cull(); return; }

    float life = age / lifetime;
    float t = age * 0.001;                         // seconds

    vec4 gravityDrag = effectTexel(effect, 0);    // gravity xyz, drag
    vec4 windTurbulence = effectTexel(effect, 1); // wind xyz, turbulence amplitude
    vec4 motion = effectTexel(effect, 2);         // turbulence freq, spin min, spin max, rotation min
    vec4 variation = effectTexel(effect, 3);      // rotation max, size var min, size var max, softness
    vec4 look = effectTexel(effect, 5);           // -, -, shape, additive
    vec4 flags = effectTexel(effect, 7);          // nearest colour lookup, -, -, -

    // --- Position: closed form, see motion.ts ------------------------------
    vec3 p0 = spawn.xyz;
    // Flag bit 1: a local-space emitter, whose particles follow it.
    if (mod(emitterState.w, 2.0) >= 1.0) p0 += emitterTexel(emitter, 1).xyz;
    vec3 v0 = launch.xyz;
    vec3 gravity = gravityDrag.xyz;
    float drag = gravityDrag.w;
    vec3 worldPos;
    if (drag < DRAG_EPSILON) {
        worldPos = p0 + v0 * t + gravity * (0.5 * t * t);
    } else {
        vec3 terminal = windTurbulence.xyz + gravity / drag;
        worldPos = p0 + terminal * t + (v0 - terminal) * ((1.0 - exp(-drag * t)) / drag);
    }
    float turbulence = windTurbulence.w;
    if (turbulence > 0.0) {
        float phase = motion.x * t;
        worldPos += turbulence * vec3(
            wanderNoise(seed, 1.0, phase) - wanderNoise(seed, 1.0, 0.0),
            wanderNoise(seed, 2.0, phase) - wanderNoise(seed, 2.0, 0.0),
            wanderNoise(seed, 3.0, phase) - wanderNoise(seed, 3.0, 0.0));
    }

    if (modes.w > 0.5 && insideSolid(worldPos)) { cull(); return; }

    // --- Look ---------------------------------------------------------------
    float worldSize = sizeAt(effect, life) * ids.w
        * mix(variation.y, variation.z, hash(seed * 13.1 + 0.37));
    if (worldSize <= 0.0) { cull(); return; }
    vec4 color = colorAt(effect, life, flags.x > 0.5);
    color *= emitterTexel(emitter, 2);            // emitter tint
    color.a *= opacity;
    // Fog mode 1 ('particle'): tested here, at the particle itself.
    if (modes.y > 0.5 && modes.y < 1.5) color.a *= particleFog(worldPos);
    if (color.a <= 0.0) { cull(); return; }
    if (modes.z > 0.5) color.rgb *= particleLight(worldPos, emitterTexel(emitter, 3));
    float rotation = mix(motion.w, variation.x, hash(seed * 29.3 + 0.11))
        + mix(motion.y, motion.z, hash(seed * 57.9 + 0.73)) * t;

    // --- Projection: identical to the sprite pass ---------------------------
    AxoFrame axo = axoFrame();
    vec2 rotated = axoRotate(axo, worldPos);
    vec2 iso = axoProject(axo, rotated, worldPos.y);
    // One view-space unit is this many screen pixels (u_viewportSize is the
    // screen size divided by zoom, as in the sprite pass).
    vec2 pixelsPerView = u_screenSize / u_viewportSize;
    vec2 viewPos = (iso - u_cameraPosition) * u_zoom;
    // Screen pixels, origin bottom-left like gl_FragCoord (view Y points down).
    vec2 centre = u_screenSize * 0.5 + viewPos * pixelsPerView * vec2(1.0, -1.0);
    vec2 sizePx = vec2(worldSize * u_zoom) * pixelsPerView;

    // --- Pixel snap: onto terrain's world-locked pixel grid ----------------
    // One terrain pixel covers `block` screen pixels, and the grid's position
    // on screen is whatever the upscale pass's UV bridge says it is this
    // frame. Size snaps to whole blocks; the centre snaps to a block centre
    // for an odd block count and to a block corner for an even one, so the
    // quad's edges land on block edges either way.
    float snap = modes.x;
    vec2 block = u_screenSize / (u_fboUvScale * u_fboSize);
    if (snap > 0.5) {
        vec2 blocks = max(vec2(1.0), floor(sizePx / block + 0.5));
        sizePx = blocks * block;
        vec2 grid = (centre / u_screenSize * u_fboUvScale + u_fboUvOffset) * u_fboSize;
        vec2 odd = mod(blocks, 2.0);
        grid = mix(floor(grid + 0.5), floor(grid) + 0.5, odd);
        centre = (grid / u_fboSize - u_fboUvOffset) / u_fboUvScale * u_screenSize;
    }

    float c = cos(rotation);
    float s = sin(rotation);
    // In full snap the fragment shader evaluates the shape at block centres,
    // so the quad is grown by a block each way to cover every block the
    // (possibly rotated) shape touches.
    vec2 drawSize = sizePx + (snap > 1.5 ? 2.0 * block : vec2(0.0));
    vec2 corner = a_position * drawSize;
    vec2 cornerPx = centre + vec2(corner.x * c - corner.y * s, corner.x * s + corner.y * c);

    // Depth: the particle's own, shared by the whole quad, nudged toward the
    // camera exactly as a sprite is so it draws over the surface it sits on.
    float clipDepth = axoClipDepth(axo, rotated, axo.heightScale * worldPos.y, 1.0);
    v_depth = clipDepth * 0.5 + 0.5;
    float orderDepth = clipDepth;
    if (u_unitDepth.w > 0.5) {
        // The unit's centre, with a bias a hair past a sprite's (1.0): a unit
        // at exactly a sprite's position must draw over it, and the two
        // programs cannot be relied on to round the same sum the same way.
        orderDepth = axoClipDepth(axo, axoRotate(axo, u_unitDepth.xyz),
            axo.heightScale * u_unitDepth.y, 1.0 + UNIT_DEPTH_NUDGE);
    }
    gl_Position = vec4(cornerPx / u_screenSize * 2.0 - 1.0, orderDepth, 1.0);

    v_color = color;
    v_quad = vec4(centre, sizePx);
    v_rotation = vec2(c, s);
    // Softness arrives in world units, which are raw-depth units; the
    // fragment shader compares window depths, which span 2 x maxRawDepth.
    v_look = vec4(look.z, look.w, snap, variation.w / (2.0 * axo.maxRawDepth));

    // Flipbook: which of the effect's frames this particle shows now.
    vec4 frameInfo = effectTexel(effect, 4);      // frame count, fps, -, -
    v_frame = vec4(0.0);
    if (frameInfo.x > 0.5) {
        float index = frameInfo.y > 0.0
            ? mod(floor(t * frameInfo.y), frameInfo.x)
            : min(frameInfo.x - 1.0, floor(life * frameInfo.x));
        v_frame = effectTexel(effect, EFFECT_TEXEL_FRAME_RECTS + int(index + 0.5));
    }
}
