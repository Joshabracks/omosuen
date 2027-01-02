#version 300 es
precision mediump float;
    // Ids are 16-bit. mediump int only reaches +-32767 and mediump float is
    // exact only to 2048, so anything touching an id must be highp.
precision highp int;

    // Locations are explicit because this program writes to framebuffers with
    // different attachment sets: the cell FBO has COLOR0/COLOR1 only, so
    // DRAW_BUFFER2 is NONE there and fragAux is discarded (legal, and why no
    // separate shader variant is needed).
layout(location = 0) out vec4 fragColor;
    // R = cell material index. G = sprite id in the composite; in the cell FBO
    // it instead carries fogVisibility quantised to 16 bits, which the upscale
    // unpacks into the composite's aux channel. B = the cell's region index,
    // an author-assigned value a post effect recolours (see cellRegionAt).
    // A = reserved.
    //
    // Integer attachments do NOT blend, so every channel here is exact -- the
    // region index reads back precisely as written even under a partially
    // transparent sprite, unlike the sprite mask in fragAux.b which blends.
    // Every component must be written: an unwritten component of an RGBA
    // attachment is undefined, not zero.
layout(location = 1) out uvec4 fragIds;
    // R = sprite coverage, G = fogVisibility, B = sprite material mask
    // (the material texture's own B channel -- a per-region index a post
    // effect can recolour), A = the same alpha written to fragColor. That
    // alpha is load-bearing: MRT blending uses each draw buffer's OWN output
    // alpha, so a zero here would make the blend dst = src*0 + dst*1 and
    // freeze this attachment at its cleared value.
    //
    // The mask BLENDS, exactly as coverage does -- this is a float attachment,
    // not the integer id one. An opaque fragment therefore carries its mask
    // through untouched, while a partially transparent edge fades toward what
    // is behind it. Quantise on the way in (packMaterial's `quantize`) and
    // threshold on the way out; do not expect exact band values at sprite
    // edges.
layout(location = 2) out vec4 fragAux;

    // Render mode selector
uniform lowp int u_renderMode;  // 0 = cells, 1 = sprites
    // Per-draw id written into fragIds.r (cells). The sprite id written into
    // fragIds.g is per INSTANCE and arrives in v_spriteData.y.
uniform highp uint u_cellIndex;
    // Cell FBO's id attachment, sampled by the sprite pass through the same UV
    // bridge it uses for depth, so a sprite fragment can carry the cell id
    // underneath it forward instead of clobbering it (integer attachments do
    // not blend, and the composite cannot be read while it is the render
    // target).
uniform highp usampler2D u_cellIdTexture;

    // Shared uniforms
uniform sampler2D u_albedoTexture;
uniform sampler2D u_normalTexture;
    // Cell mode only. A sprite's own flag is per instance (SPRITE_FLAG_NORMAL).
uniform bool u_hasNormal;

    // Cell-specific uniforms (Mode 0)
uniform highp vec3 u_cellSize;
    // Size of the currently-resident cell grid (today: the whole map; once the
    // engine's shiftable hot window lands, the window's size). u_windowOrigin
    // is the world-cell-space corner that grid starts at (today always
    // (0,0,0)).
uniform highp vec3 u_windowSize;
uniform highp vec3 u_windowOrigin;
// Toroidal wrap offset in CELLS: the window origin modulo the window size,
// computed with integer math on the CPU. See `windowSlot`.
uniform highp ivec3 u_windowWrapOffset;

    // Per-side (per-triplanar-plane) frames for cells (Mode 0).
    // Plane <-> visible side:  YZ = +X (south-east),  XZ = +Y (up),  XY = +Z (south-west)
uniform vec4 u_albedoBoundsYZ;
uniform vec4 u_albedoBoundsXZ;
uniform vec4 u_albedoBoundsXY;
uniform vec2 u_albedoSizeYZ;
uniform vec2 u_albedoSizeXZ;
uniform vec2 u_albedoSizeXY;
uniform vec4 u_normalBoundsYZ;
uniform vec4 u_normalBoundsXZ;
uniform vec4 u_normalBoundsXY;
uniform vec2 u_normalSizeYZ;
uniform vec2 u_normalSizeXZ;
uniform vec2 u_normalSizeXY;
    // Per-side emissive-texture frames for cells (Mode 0). Sampled like albedo and
    // scaled by per-cell v_emission; falls back to albedo when u_hasEmissionTexture
    // is false (reuses the u_emissionTexture sampler declared below).
uniform bool u_hasEmissionTexture;
uniform vec4 u_emissionBoundsYZ;
uniform vec4 u_emissionBoundsXZ;
uniform vec4 u_emissionBoundsXY;
uniform vec2 u_emissionSizeYZ;
uniform vec2 u_emissionSizeXZ;
uniform vec2 u_emissionSizeXY;
    // Per-side material (PBR) frames for cells (Mode 0). R = metallic,
    // G = roughness -- the same packing the sprite channel uses, and built by the
    // same packMaterial() helper. The sampler itself is u_materialTexture,
    // declared with the sprite uniforms below and rebound per pass, exactly as
    // u_emissionTexture is.
    //
    // When u_hasCellMaterial is false the defaults (metallic 0, roughness 1)
    // make computeSpecular a no-op, so terrain with no material texture renders
    // bit-identically to before this channel existed.
uniform bool u_hasCellMaterial;
uniform vec4 u_materialBoundsYZ;
uniform vec4 u_materialBoundsXZ;
uniform vec4 u_materialBoundsXY;
uniform vec2 u_materialSizeYZ;
uniform vec2 u_materialSizeXZ;
uniform vec2 u_materialSizeXY;

    // Per-cell emission (highlight) color: RGB texture keyed by cell coordinate
    // (Mode 0). Added flat, independent of v_emission. Default black = no-op.
uniform bool u_hasCellEmissionColor;
uniform highp sampler2DArray u_cellEmissionColor;  // layer=z

    // Per-cell REGION INDEX (Mode 0): a small integer an author assigns per
    // cell so a post effect can recolour that region, read back as u_ids.b.
    // Lives in the upper half of u_cellGrid (below), an INTEGER texture, so
    // the value round-trips exactly with no float step and NEAREST is enforced
    // by the format rather than by convention -- which matters because a
    // region index is precisely the kind of value bilinear filtering turns
    // into a different region (see AGENTS.md on not putting non-interpolatable
    // values in filtered textures). Only read while this is true: the texture
    // has no upper half until some cell carries a region.
uniform bool u_hasCellRegionIndex;

    // Optional per-vertex UV mode (custom shapes): sample the base frame by v_uv
    // instead of triplanar. u_useMeshUV is set per draw range.
uniform bool u_useMeshUV;
uniform vec4 u_albedoBoundsBase;
uniform vec4 u_normalBoundsBase;

    // Sprite-specific uniforms (Mode 1)
uniform sampler2D u_materialTexture;
uniform sampler2D u_emissionTexture;
uniform highp vec3 u_cameraWorldPos;

    // Per-sprite state (Mode 1). Sprites are drawn instanced, so nothing about
    // one sprite is a uniform any more: it is a record in u_spriteInstances
    // (layout owned by render/sprite-instances.ts; unified.vert reads the same
    // records). What every fragment needs arrives as the flat varyings below;
    // the rest is fetched from the record on the branches that use it.
    //
    //   v_spriteFog.x  opacity
    //   v_spriteFog.y  fog-of-war visibility for THIS sprite, 0..1, computed
    //                  once on the CPU (render-sprites.ts, via fog-of-war/
    //                  sweep.ts's computeFogVisibility) rather than per
    //                  fragment. Pure geometry; 1.0 with no vision sources.
    //   v_spriteFog.z  fog-of-war OPACITY, 0..1. Timed, not distance-driven: a
    //                  live sprite fades in over a fixed duration and a phantom
    //                  fades out over one. Distance drives COLOUR only (.y).
    //                  See fog-of-war/methods.ts for why.
    //   SPRITE_FLAG_FOG_MEMORY  this instance is drawn as a memory: a
    //                  "phantom" sprite -- a separate, ordinary sprite entity
    //                  fog-of-war/methods.ts's update() spawned as a frozen
    //                  last-seen stand-in for an obscured tracked sprite -- or
    //                  a sprite mid-handover to one. See SpriteT._fowStatus.
uniform highp sampler2D u_spriteInstances;
    // Sprite palette remaps (render-sprites.ts, sprite/palette.ts): one slot
    // per distinct remap, up to 48 exact-RGB entries each, every entry packed
    // into one uint (colour in the low 24 bits, flags/alpha above -- see
    // applyPaletteRemap), four per texel. A slot is 24 texels: 12 `from` then
    // 12 `to`. The instance carries its slot and entry count; a count of 0
    // skips the remap.
uniform highp usampler2D u_spritePalettes;

const uint SPRITE_FLAG_FOG_MEMORY = 1u;
const uint SPRITE_FLAG_NORMAL = 2u;
const uint SPRITE_FLAG_EMISSION = 4u;
const uint SPRITE_FLAG_MATERIAL = 8u;
const uint SPRITE_FLAG_SILHOUETTE = 16u;
const uint SPRITE_FLAG_IGNORE_FOG = 32u;
const uint SPRITE_FLAG_OCCLUDER = 64u;

    // The silhouette buffer (sprite mode; render/silhouette-buffer.ts): the
    // scene's showSilhouette sprites drawn flat into a colour + depth pair, so
    // that a sprite flagged SPRITE_FLAG_OCCLUDER can show the silhouette of a
    // sprite BEHIND it, as terrain does.
    //   u_silhouettePass    1 while this draw is FILLING the buffer: the
    //                       fragment writes its silhouette colour and stops.
    //   u_silhouetteBuffer  the buffer is bound and current this pass.
    // It has no samplers of its own -- this program has none to spare. The
    // decal samplers are idle in sprite mode, so the sprite pass binds the
    // buffer's colour on u_decalAtlas and its depth on u_decalData.
uniform lowp int u_silhouettePass;
uniform bool u_silhouetteBuffer;
    // Depth a silhouette sprite must be behind an occluder by. A few steps of
    // the 24-bit buffer, so an occluder at its own depth shows nothing.
const highp float SILHOUETTE_DEPTH_EPS = 4e-7;
    // Record texels the fragment shader fetches for itself.
const int SPRITE_TEXEL_UV_NORMAL = 7;
const int SPRITE_TEXEL_UV_EMISSION = 8;
const int SPRITE_TEXEL_UV_MATERIAL = 9;
const int SPRITE_TEXEL_SILHOUETTE = 10;
const int SPRITE_INSTANCE_WIDTH_SHIFT = 10; // texture is 1024 texels wide
const int SPRITE_INSTANCE_WIDTH_MASK = 1023;
    // Palette table: 64 slots per row, 24 texels per slot.
const uint SPRITE_PALETTE_SLOTS_PER_ROW = 64u;
const int SPRITE_PALETTE_SLOT_TEXELS = 24;

    // Occlusion mask uniforms (sprite mode — samples cell FBO depth texture)
uniform sampler2D u_depthTexture;
uniform vec2 u_fboUvScale;
uniform vec2 u_fboUvOffset;
uniform vec2 u_screenSize;

    // The per-cell grid (both modes): ONE R8UI array texture holding two
    // per-cell bytes, stacked along Y so each half uploads straight from its
    // own source buffer. Layer = z in both halves.
    //   rows [0, windowY)          solidity: 0 = air, 255 = a full cube,
    //                              1..254 = a custom shape that fills part
    //                              of its cell (the id of its occupancy mask)
    //   rows [windowY, 2*windowY)  region index (see u_hasCellRegionIndex)
    // Every "is this cell solid" test is `!= 0`, so a partial cell blocks
    // line of sight, fog and AO exactly as a cube does. Only the cast-shadow
    // ray looks the id up. Solidity and region were two samplers once; they
    // share one so the program (at the 16-sampler limit) has a unit for
    // u_shapeOccupancy.
uniform highp usampler2DArray u_cellGrid;

    // Occupancy masks for partial cells (cell mode, cast shadows): RG32UI,
    // 256 x 1, texel = solidity byte. The 64 bits (r = low word) are the cell
    // cut 4 x 4 x 4, bit `sx + 4*sz + 16*sy` set where the shape is solid.
    // Built by cell-map/shape-occupancy.ts -- keep the bit order in step.
uniform highp usampler2D u_shapeOccupancy;

    // Fog-of-war visibility shapes (both modes): vision-source SPHERES and
    // visibility-volume BOXES, in runtime-sized data textures -- no count is
    // compiled in. See camera/render/visibility-uniforms.ts / visibility-shapes.ts.
    //
    // u_visShapes (RGBA32F, VIS_TEX_WIDTH wide), two texels per shape:
    //   texel 0: (pos.xyz, radius)            -- radius 0 for a box
    //   texel 1: (fadeWidth, half.xyz)        -- half.x < 0 marks a sphere
    // u_visBins (R32UI, VIS_TEX_WIDTH wide): an XZ grid of shape lists. Words
    // [0 .. bins] are prefix offsets (bin b owns entries offsets[b]..[b+1]),
    // followed by the shape indices themselves. Boxes precede spheres in each
    // bin, so the early-out in computeVisibility usually stops before any
    // sphere's raycasts.
    //
    // u_fogExempt opts a single cell-map draw call out entirely
    // (cellMap.revealExempt) -- not meaningful for sprites, which have no
    // per-cell-map context, so the sprite path never reads it.
uniform int u_visNumShapes;
uniform highp sampler2D u_visShapes;
uniform highp usampler2D u_visBins;
uniform highp vec2 u_visGridOrigin;   // world X/Z of bin (0,0)
uniform highp float u_visBinSize;     // world units
uniform ivec2 u_visBinDims;           // bins along X, Z (0 = empty)
const int VIS_TEX_WIDTH = 1024;       // must match visibility-shapes.ts
// FogOfWarT.visionMode: true = 'line-of-sight' (raycasts), false = 'distance'
// (range alone). Uploaded per draw alongside the shape data.
uniform bool u_fogUseLineOfSight;
uniform bool u_fogExempt;

    // Decals (cell mode): single images projected onto terrain and blended into
    // its albedo before lighting -- see applyDecals. There is no decal
    // geometry; this is the whole renderer for them.
    //
    // u_decalData (RGBA32F, DECAL_TEX_WIDTH wide) holds BOTH the bin table and
    // the decal records, because this program has no sampler to spare: with
    // these two it declares 16, exactly WebGL2's guaranteed minimum. Layout is
    // owned by camera/render/decal-store.ts -- keep the two in step:
    //   bin words, four to a texel (word i = component i&3 of texel i>>2):
    //     [0 .. bins] prefix offsets, then the decal indices. An XZ grid, the
    //     same scheme as u_visBins.
    //   records from texel u_decalRecordBase, DECAL_RECORD_TEXELS each:
    //     0: centre.xyz, opacity          3: normal.xyz, depth
    //     1: U axis / width, emission     4: frame x, y, width, height (px)
    //     2: V axis / height, face cutoff 5: tint rgba
    // u_decalAtlas is the one atlas page every decal in the store samples.
    //
    // What is in the store is already fog-of-war's PRESENTED set
    // (decal/presentation.ts): the shader knows nothing about decal memory.
uniform highp sampler2D u_decalData;
uniform sampler2D u_decalAtlas;
uniform int u_decalCount;
uniform highp vec2 u_decalGridOrigin;  // world X/Z of bin (0,0)
uniform highp float u_decalBinSize;    // world units
uniform ivec2 u_decalBinDims;          // bins along X, Z (0 = empty)
uniform int u_decalRecordBase;
const int DECAL_TEX_WIDTH = 1024;      // must match decal-store.ts
const int DECAL_RECORD_TEXELS = 6;     // must match decal-store.ts
const float DECAL_FACE_FADE = 0.15;    // must match decal-store.ts
    // A fragment blends at most this many decals; the rest of its bin is
    // skipped. Overlap deeper than this is not a look anyone wants.
const int MAX_DECALS_PER_FRAGMENT = 8;

    // Fog-of-war persistent "explored" state -- one texel per CELL, the same
    // resolution and toroidal slot addressing as u_cellGrid, and sized by
    // the same u_windowSize. A true 3D texture, not a 2D array: on an array
    // only s and t are filtered and the layer axis is nearest, which put a hard
    // quantized line across world Z while world X blended smoothly. Sampled
    // NEAREST and blended by hand in exploredAt -- see there.
uniform highp sampler3D u_exploredTexture; // R8: 0=unexplored, 255=explored

    // Fog-of-war style config (fog-of-war component). lightInfluence 0 (the
    // default) means local lighting never affects vision.
uniform float u_fogFadedSaturation;
uniform float u_fogFadedOpacity;
uniform vec3 u_fogFadedTint;
uniform float u_fogHiddenSaturation;
uniform float u_fogHiddenOpacity;
uniform vec3 u_fogHiddenTint;
uniform float u_fogLightInfluence;
// FogOfWarT.memory: true only for 'full'. Picks what selects between the two
// style tiers -- the persistent explored texture, or the current radial zone.
// See computeRadialZone.
uniform bool u_fogUseExplored;
// FogOfWarT.dropHidden. Discards terrain nothing reaches, before any texture or
// lighting work. False still discards a fragment that would paint nothing at
// all, which is a pure no-op optimisation rather than a policy.
uniform bool u_fogDropHidden;

    // Depth cues (cell mode; each weight 0 = off, early-out → free)
uniform float u_aoWeight;
uniform float u_aoRadius;
uniform float u_aoScatter;
uniform float u_shadowWeight;
uniform float u_shadowDistance;
uniform float u_shadowScatter;
    // Edge-softening style shared by AO + shadow scatter.
    // 0 = dither (white noise), 1 = soft-grain (value noise), 2 = smooth-fade (blur),
    // 3 = retro-dither (ordered Bayer).
uniform int u_scatterType;
uniform float u_heightRampWeight;
uniform float u_heightRampMinY;
uniform float u_heightRampMaxY;
uniform vec3 u_heightRampLow;
uniform vec3 u_heightRampHigh;

    // Dynamic lighting uniforms
uniform vec3 u_ambientColor;
uniform float u_ambientBrightness;

const int MAX_DIR_LIGHTS = 4;
uniform int u_numDirLights;
uniform vec3 u_dirLightDir[MAX_DIR_LIGHTS];
uniform vec3 u_dirLightColor[MAX_DIR_LIGHTS];
uniform float u_dirLightBrightness[MAX_DIR_LIGHTS];

const int MAX_POINT_LIGHTS = 64;
uniform int u_numPointLights;
uniform vec3 u_pointLightPos[MAX_POINT_LIGHTS];
uniform vec3 u_pointLightColor[MAX_POINT_LIGHTS];
uniform float u_pointLightBrightness[MAX_POINT_LIGHTS];
uniform float u_pointLightRadius[MAX_POINT_LIGHTS];
uniform float u_pointLightHardness[MAX_POINT_LIGHTS];

const int MAX_SPOT_LIGHTS = 8;
uniform int u_numSpotLights;
uniform vec3 u_spotLightPos[MAX_SPOT_LIGHTS];
uniform vec3 u_spotLightColor[MAX_SPOT_LIGHTS];
uniform float u_spotLightBrightness[MAX_SPOT_LIGHTS];
uniform float u_spotLightRadius[MAX_SPOT_LIGHTS];
uniform float u_spotLightHardness[MAX_SPOT_LIGHTS];

    // Varying inputs (shared)
in vec2 v_uv;
in vec3 v_worldPos;
in vec2 v_screenPos;
in vec3 v_worldNormal;
in vec3 v_origWorldPos;
in vec3 v_spriteGroundPos;
in highp float v_spriteDepth;
in float v_emission;
flat in vec3 v_trueFaceDir;
flat in float v_cellIgnoreFog;
    // Per-sprite, from the instance record (see unified.vert). Zero in cell mode.
flat in highp vec4 v_spriteUvBounds;
flat in highp vec4 v_spriteTint;
flat in highp vec4 v_spriteEmission;
flat in highp vec4 v_spriteFog;
flat in highp uvec4 v_spriteData;

// One texel of this fragment's sprite record.
highp vec4 spriteRecord(int offset) {
    int index = int(v_spriteData.w) + offset;
    return texelFetch(u_spriteInstances,
        ivec2(index & SPRITE_INSTANCE_WIDTH_MASK, index >> SPRITE_INSTANCE_WIDTH_SHIFT), 0);
}

// Distance attenuation with hardness control
float attenuate(float dist, float radius, float hardness) {
    float inner = radius * hardness;
    return 1.0 - smoothstep(inner, radius, dist);
}

// Compute lighting from all dynamic light sources. `normal` must be a true
// world-space unit normal — the dot products below are genuine 3D Lambertian
// terms, so lighting is independent of camera orientation (orbit yaw/tilt)
// by construction, unlike the old iso-projected-space dot product this replaced.
vec3 computeLighting(vec3 normal, vec3 worldPos) {
    // Ambient
    vec3 lighting = u_ambientColor * u_ambientBrightness;

    // Directional lights (normal-dependent diffuse)
    for (int i = 0; i < MAX_DIR_LIGHTS; i++) {
        if (i >= u_numDirLights) break;
        float diff = max(dot(normal, normalize(-u_dirLightDir[i])), 0.0);
        lighting += u_dirLightColor[i] * u_dirLightBrightness[i] * diff;
    }

    // Point lights (normal-dependent diffuse + distance attenuation)
    for (int i = 0; i < MAX_POINT_LIGHTS; i++) {
        if (i >= u_numPointLights) break;
        vec3 toLight = u_pointLightPos[i] - worldPos;
        float dist = length(toLight);
        if (dist >= u_pointLightRadius[i]) continue;
        float atten = attenuate(dist, u_pointLightRadius[i], u_pointLightHardness[i]);
        float diff = max(dot(normal, normalize(toLight)), 0.0);
        lighting += u_pointLightColor[i] * u_pointLightBrightness[i] * diff * atten;
    }

    // Spot lights (ambient within sphere — no normal dependency, just distance)
    for (int i = 0; i < MAX_SPOT_LIGHTS; i++) {
        if (i >= u_numSpotLights) break;
        float dist = length(u_spotLightPos[i] - worldPos);
        if (dist >= u_spotLightRadius[i]) continue;
        float atten = attenuate(dist, u_spotLightRadius[i], u_spotLightHardness[i]);
        lighting += u_spotLightColor[i] * u_spotLightBrightness[i] * atten;
    }

    return lighting;
}

// Normal-independent local light level at a world position -- ambient +
// point/spot distance falloff only (no directional dot-normal diffuse term,
// since this is evaluated at fog-of-war sample points with no real surface
// normal). Feeds u_fogLightInfluence: how much local lighting can extend
// vision beyond what pure geometry (LOS + radius) already grants.
float computeLightLevel(vec3 worldPos) {
    float level = (u_ambientColor.r + u_ambientColor.g + u_ambientColor.b) / 3.0 * u_ambientBrightness;
    for(int i = 0; i < MAX_POINT_LIGHTS; i++) {
        if(i >= u_numPointLights) break;
        float dist = length(u_pointLightPos[i] - worldPos);
        if(dist >= u_pointLightRadius[i]) continue;
        float atten = attenuate(dist, u_pointLightRadius[i], u_pointLightHardness[i]);
        level += u_pointLightBrightness[i] * atten;
    }
    for(int i = 0; i < MAX_SPOT_LIGHTS; i++) {
        if(i >= u_numSpotLights) break;
        float dist = length(u_spotLightPos[i] - worldPos);
        if(dist >= u_spotLightRadius[i]) continue;
        float atten = attenuate(dist, u_spotLightRadius[i], u_spotLightHardness[i]);
        level += u_spotLightBrightness[i] * atten;
    }
    return clamp(level, 0.0, 1.0);
}

// Minimal Blinn-Phong specular for sprite material (metallic/roughness). Deliberately
// cheap — no Fresnel/GGX/energy normalization, just enough view-dependent glint to sell
// "metal vs cloth" at 2.5D scale. metallic gates presence (non-metal sprites are bit-for-
// bit unchanged from today); roughness only shapes highlight width.
vec3 computeSpecular(vec3 normal, vec3 worldPos, vec3 viewDir, float metallic, float roughness) {
    if(metallic <= 0.0) return vec3(0.0);
    float shininess = mix(4.0, 64.0, 1.0 - clamp(roughness, 0.0, 1.0));
    vec3 spec = vec3(0.0);

    for(int i = 0; i < MAX_DIR_LIGHTS; i++) {
        if(i >= u_numDirLights) break;
        vec3 lightDir = normalize(-u_dirLightDir[i]);
        vec3 halfDir = normalize(lightDir + viewDir);
        float specTerm = pow(max(dot(normal, halfDir), 0.0), shininess);
        spec += u_dirLightColor[i] * u_dirLightBrightness[i] * specTerm;
    }

    for(int i = 0; i < MAX_POINT_LIGHTS; i++) {
        if(i >= u_numPointLights) break;
        vec3 toLight = u_pointLightPos[i] - worldPos;
        float dist = length(toLight);
        if(dist >= u_pointLightRadius[i]) continue;
        float atten = attenuate(dist, u_pointLightRadius[i], u_pointLightHardness[i]);
        vec3 halfDir = normalize(normalize(toLight) + viewDir);
        float specTerm = pow(max(dot(normal, halfDir), 0.0), shininess);
        spec += u_pointLightColor[i] * u_pointLightBrightness[i] * specTerm * atten;
    }

    // Spot lights intentionally excluded — computeLighting treats them as pure ambient-
    // within-sphere (no normal dependency / no light direction), so there's no vector to
    // build a half-angle from.
    return spec * metallic;
}

// Window-local cell coordinate -> texel slot in a window-sized array texture.
//
// The resident window is addressed toroidally: a cell's slot derives from its
// WORLD position (`u_windowWrapOffset` is the window origin modulo the window
// size), so panning leaves every retained cell in place and only the
// newly-exposed slab is rewritten. Callers must bounds-check `local` FIRST —
// this wraps unconditionally, and a coordinate outside the window would fold
// onto the opposite edge.
//
// Deliberately NOT `mod(worldCell, u_windowSize)`: world cell coordinates get
// large and highp float mod loses exactness. `local` is small and exact, and
// the offset arrives as an integer computed on the CPU.
ivec3 windowSlot(vec3 local) {
    return (ivec3(local) + u_windowWrapOffset) % ivec3(u_windowSize);
}

// A cell's solidity byte (see u_cellGrid): 0 air, 255 full cube, 1..254 a
// partial cell's occupancy id. Out-of-bounds cells are empty — without this,
// CLAMP_TO_EDGE would fold the lookup back onto a real edge cell and report
// false occlusion (e.g. AO at the map border).
uint cellSolidity(vec3 cell) {
    // `cell` is a world-cell coordinate; translate into the resident grid's
    // own local space before bounds-checking/sampling.
    vec3 local = cell - u_windowOrigin;
    if(local.x < 0.0 || local.x >= u_windowSize.x ||
       local.y < 0.0 || local.y >= u_windowSize.y ||
       local.z < 0.0 || local.z >= u_windowSize.z) {
        return 0u;
    }
    return texelFetch(u_cellGrid, windowSlot(local), 0).r;
}

const uint SOLID_MIN = 1u;     // smallest solid byte
const uint SOLID_FULL = 255u;  // a cell that fills its cube

// Check if a cell at integer coordinates is solid. A partial cell counts.
bool isCellSolid(vec3 cell) {
    return cellSolidity(cell) >= SOLID_MIN;
}

// Per-cell emission (highlight) color, sampled by integer cell coordinate using the
// same array-layer lookup as isCellSolid. Out-of-bounds cells contribute nothing.
/**
 * This cell's region index, or 0 ("no region") outside the resident window.
 * Structurally identical to cellEmissionColorAt below -- same toroidal
 * windowSlot addressing, same texelFetch (which ignores filtering entirely).
 */
uint cellRegionAt(vec3 cell) {
    vec3 local = cell - u_windowOrigin;
    if(local.x < 0.0 || local.x >= u_windowSize.x ||
       local.y < 0.0 || local.y >= u_windowSize.y ||
       local.z < 0.0 || local.z >= u_windowSize.z) {
        return 0u;
    }
    // The region half sits one window-height up the same texture.
    return texelFetch(u_cellGrid, windowSlot(local) + ivec3(0, int(u_windowSize.y), 0), 0).r;
}

vec3 cellEmissionColorAt(vec3 cell) {
    vec3 local = cell - u_windowOrigin;
    if(local.x < 0.0 || local.x >= u_windowSize.x ||
       local.y < 0.0 || local.y >= u_windowSize.y ||
       local.z < 0.0 || local.z >= u_windowSize.z) {
        return vec3(0.0);
    }
    return texelFetch(u_cellEmissionColor, windowSlot(local), 0).rgb;
}

// Map a face fragment to the solid cell that owns it: step a short way
// AGAINST the face direction (into the solid the face bounds), then floor.
//
// A cube face lies exactly on a cell boundary, where a bare floor(orig) is
// ambiguous -- it lands in the neighbor on +X/+Y/+Z faces. Stepping inward
// resolves that, and unlike "floor, then subtract 1 on positive faces" it
// makes no assumption that the face IS on a boundary: a custom shape's inset
// wall or sloped face sits inside its cell, where floor() is already right
// and a blind -1 would pick the neighbor (painting one cell's emission color
// on the faces of the cells beside and above it).
//
// `faceDir` is v_trueFaceDir, never the lighting normal: flat per face, unit
// length, baked at mesh-build time -- the exact axis for a cube face or an
// axis-aligned custom triangle (independent of smoothing), the triangle's
// geometric normal otherwise. `orig` is the pre-smoothing position, so the
// point being floored sits on the authored cell grid. Stepping along the whole direction (not just its dominant
// axis) also settles a slope's edge where it meets a cell corner.
//
// Known limit: a face within OWNER_CELL_EPS of its cell's NEAR boundary that
// faces into the cell (a thin two-sided panel flush with the cell edge) still
// resolves to the neighbor. Fixing that needs the owner cell baked per vertex.
const float OWNER_CELL_EPS = 0.01;  // in cells
vec3 emissionCellFromFace(vec3 orig, vec3 faceDir) {
    return floor(orig / u_cellSize - faceDir * OWNER_CELL_EPS);
}

// Whether the ray `origin + dir * t` meets a solid sub-cell of the partial
// cell `cell` (occupancy id `id`) from `tEnter` on. A second, small DDA over
// the cell's 4 x 4 x 4 occupancy bits; it ends when the ray leaves the cell,
// ten steps at most.
const float OCC_RES = 4.0;
bool occupancyHit(uint id, vec3 cell, vec3 origin, vec3 dir, float tEnter) {
    uvec2 bits = texelFetch(u_shapeOccupancy, ivec2(int(id), 0), 0).rg;
    if(bits == uvec2(0u)) return false;

    // Sub-cell space: the cell spans [0, 4) on each axis.
    vec3 o = (origin - cell) * OCC_RES;
    vec3 d = dir * OCC_RES;
    vec3 sub = clamp(floor(o + d * tEnter), 0.0, OCC_RES - 1.0);
    vec3 s = sign(d);
    vec3 tDelta = vec3(
        d.x != 0.0 ? abs(1.0 / d.x) : 1e10,
        d.y != 0.0 ? abs(1.0 / d.y) : 1e10,
        d.z != 0.0 ? abs(1.0 / d.z) : 1e10);
    // t at which the ray crosses the next sub-cell boundary on each axis.
    vec3 tMax = vec3(
        d.x > 0.0 ? (sub.x + 1.0 - o.x) / d.x : d.x < 0.0 ? (sub.x - o.x) / d.x : 1e10,
        d.y > 0.0 ? (sub.y + 1.0 - o.y) / d.y : d.y < 0.0 ? (sub.y - o.y) / d.y : 1e10,
        d.z > 0.0 ? (sub.z + 1.0 - o.z) / d.z : d.z < 0.0 ? (sub.z - o.z) / d.z : 1e10);

    for(int i = 0; i < 12; i++) {
        int bit = int(sub.x) + 4 * int(sub.z) + 16 * int(sub.y);
        uint word = bit < 32 ? bits.x : bits.y;
        if(((word >> uint(bit & 31)) & 1u) == 1u) return true;

        if(tMax.x <= tMax.y && tMax.x <= tMax.z) {
            sub.x += s.x; tMax.x += tDelta.x;
        } else if(tMax.y <= tMax.z) {
            sub.y += s.y; tMax.y += tDelta.y;
        } else {
            sub.z += s.z; tMax.z += tDelta.z;
        }
        if(any(lessThan(sub, vec3(0.0))) || any(greaterThanEqual(sub, vec3(OCC_RES)))) {
            return false;
        }
    }
    return false;
}

// 3D DDA ray march using continuous cell-space positions (Amanatides & Woo).
// Each fragment traces its own ray from origin to dest, producing per-pixel
// clipping boundaries instead of snapping to cell edges.
//
// `refine` chooses what a PARTIAL cell (a custom shape that does not fill its
// cube) means to the ray:
//   false  it blocks like a cube. Line of sight uses this, and must: the CPU
//          mirrors (ray-blocked.ts, the fog sweep) know only whole cells, and
//          the two have to agree ray for ray.
//   true   only its solid sub-cells block, and the START cell is tested too
//          when it is partial (the ray usually starts on that shape's own
//          surface, and may be heading back into it). Cast shadows use this.
const int MAX_RAY_STEPS = 96;
bool rayBlocked(vec3 origin, vec3 dest, bool refine) {
    vec3 startCell = floor(origin);
    vec3 endCell = floor(dest);

    // Same cell — trivially not blocked
    if(startCell == endCell) return false;

    vec3 dir = dest - origin;

    if(refine) {
        uint startSolid = cellSolidity(startCell);
        if(startSolid >= SOLID_MIN && startSolid < SOLID_FULL &&
           occupancyHit(startSolid, startCell, origin, dir, 0.0)) return true;
    }
    vec3 s = sign(dir);

    // t increment per full cell crossing
    float tDeltaX = dir.x != 0.0 ? abs(1.0 / dir.x) : 1e10;
    float tDeltaY = dir.y != 0.0 ? abs(1.0 / dir.y) : 1e10;
    float tDeltaZ = dir.z != 0.0 ? abs(1.0 / dir.z) : 1e10;

    // t to reach the first cell boundary from the continuous origin
    float tMaxX = dir.x > 0.0 ? (startCell.x + 1.0 - origin.x) * tDeltaX
                 : dir.x < 0.0 ? (origin.x - startCell.x) * tDeltaX
                 : 1e10;
    float tMaxY = dir.y > 0.0 ? (startCell.y + 1.0 - origin.y) * tDeltaY
                 : dir.y < 0.0 ? (origin.y - startCell.y) * tDeltaY
                 : 1e10;
    float tMaxZ = dir.z > 0.0 ? (startCell.z + 1.0 - origin.z) * tDeltaZ
                 : dir.z < 0.0 ? (origin.z - startCell.z) * tDeltaZ
                 : 1e10;

    vec3 pos = startCell;

    for(int i = 0; i < MAX_RAY_STEPS; i++) {
        // Advance along axis with smallest tMax. `tEnter` is where the ray
        // crosses into the cell it is about to step to.
        float tEnter;
        if(tMaxX <= tMaxY && tMaxX <= tMaxZ) {
            tEnter = tMaxX; pos.x += s.x; tMaxX += tDeltaX;
        } else if(tMaxY <= tMaxZ) {
            tEnter = tMaxY; pos.y += s.y; tMaxY += tDeltaY;
        } else {
            tEnter = tMaxZ; pos.z += s.z; tMaxZ += tDeltaZ;
        }

        // Reached destination cell — not blocked
        if(pos == endCell) return false;

        // Out of bounds — not blocked (same world->local translation as isCellSolid,
        // kept consistent so this early-exit and isCellSolid's own check agree).
        vec3 localPos = pos - u_windowOrigin;
        if(localPos.x < 0.0 || localPos.x >= u_windowSize.x ||
           localPos.y < 0.0 || localPos.y >= u_windowSize.y ||
           localPos.z < 0.0 || localPos.z >= u_windowSize.z) return false;

        // Intermediate solid cell — blocked, unless it is a partial cell the
        // ray passes through the empty part of.
        uint solid = texelFetch(u_cellGrid, windowSlot(localPos), 0).r;
        if(solid >= SOLID_MIN) {
            if(!refine || solid == SOLID_FULL) return true;
            if(occupancyHit(solid, pos, origin, dir, tEnter)) return true;
        }
    }
    return false;
}

bool isRayBlocked(vec3 origin, vec3 dest) {
    return rayBlocked(origin, dest, false);
}

// ── Fog-of-war ───────────────────────────────────────────────────────────────────────
// One explored sample at an integer world-cell coordinate, translated through
// the same toroidal windowSlot mapping every other cell-resolution texture
// uses. Out-of-window reads as unexplored rather than folding onto an edge
// texel (CLAMP_TO_EDGE would smear the window border inward), matching
// isCellSolid's out-of-bounds handling.
float exploredSample(vec3 cell) {
    vec3 local = cell - u_windowOrigin;
    if(local.x < 0.0 || local.x >= u_windowSize.x ||
       local.y < 0.0 || local.y >= u_windowSize.y ||
       local.z < 0.0 || local.z >= u_windowSize.z) {
        return 0.0;
    }
    ivec3 slot = windowSlot(local);
    return texelFetch(u_exploredTexture, slot, 0).r;
}

// Samples the cell-resolution "explored" texture at a world-CELL-space
// position, returning a smooth 0..1 value. `fragCellPos` is un-windowed
// (world) cell coordinates, same convention as isCellSolid's `cell` param.
//
// The trilinear blend is done here rather than by the sampler. The texture is
// toroidally addressed, so hardware filtering would blend the two opposite
// edges of the buffer together wherever the wrap seam falls -- and the seam
// sits at an arbitrary point INSIDE the visible window, so that would draw a
// hard line straight across the fog. Fetching the eight neighbours
// individually lets each one wrap on its own, so no seam can form, while the
// weights come from the fractional world position and stay continuous across
// it. Eight point fetches is minor next to the eight jittered DDA raycasts
// this shader already runs per fragment.
float exploredAt(vec3 fragCellPos) {
    // Offset by half a cell so the interpolation nodes sit at cell CENTRES:
    // without this the blend is shifted half a cell against the terrain and
    // the boundary reads as misaligned with the tiles it came from.
    vec3 p = fragCellPos - 0.5;
    vec3 base = floor(p);
    vec3 f = p - base;

    float c000 = exploredSample(base + vec3(0.0, 0.0, 0.0));
    float c100 = exploredSample(base + vec3(1.0, 0.0, 0.0));
    float c010 = exploredSample(base + vec3(0.0, 1.0, 0.0));
    float c110 = exploredSample(base + vec3(1.0, 1.0, 0.0));
    float c001 = exploredSample(base + vec3(0.0, 0.0, 1.0));
    float c101 = exploredSample(base + vec3(1.0, 0.0, 1.0));
    float c011 = exploredSample(base + vec3(0.0, 1.0, 1.0));
    float c111 = exploredSample(base + vec3(1.0, 1.0, 1.0));

    return mix(
        mix(mix(c000, c100, f.x), mix(c010, c110, f.x), f.y),
        mix(mix(c001, c101, f.x), mix(c011, c111, f.x), f.y),
        f.z);
}

// One jittered vision ray, reusing isRayBlocked. `off` is a cell-space
// horizontal jitter applied to the SOURCE (not the fragment) -- scattering
// the ray origin, same idea as computeCastShadow's shadowSample.
float visionRaySample(vec3 sourceCellPos, vec3 fragCellPos, vec2 off) {
    vec3 jitteredSource = sourceCellPos + vec3(off.x, 0.0, off.y);
    if(floor(jitteredSource) == floor(fragCellPos)) return 1.0;
    return isRayBlocked(jitteredSource, fragCellPos) ? 0.0 : 1.0;
}

// One vision source's contribution at a fragment: a radial smoothstep
// falloff (radius → radius+fadeWidth) times a soft LOS term -- several
// golden-angle-jittered rays averaged together (same disk-sampling technique
// as computeCastShadow's smooth-fade mode), so both the outer edge and the
// wall-occlusion edge are smooth instead of voxel-hard.
const int VISION_SCATTER_SAMPLES = 8;
float visionSourceVisibility(
    vec3 sourcePos,
    float radius,
    float fadeWidth,
    vec3 fragWorldPos,
    vec3 fragCellPos,
    float best
) {
    float dist = distance(fragWorldPos, sourcePos);
    float outer = radius + fadeWidth;
    if(dist >= outer) return 0.0;
    // GLSL leaves smoothstep undefined when edge0 == edge1; a zero fadeWidth
    // is a hard-edged source, fully visible right up to `outer`. Guarded to
    // match computeFogVisibility's identical guard on the CPU.
    float radial = outer > radius ? 1.0 - smoothstep(radius, outer, dist) : 1.0;
    // Can't beat the running max even with every ray through, so skip the
    // raycasts. The union is a max, so this changes no result -- it only stops
    // a fragment inside many overlapping radii paying eight DDA rays for each.
    // Mirrors computeFogVisibility's `radial <= best` skip on the CPU.
    if(radial <= best) return 0.0;

    // 'distance' mode (FogOfWarT.visionMode): range alone decides, walls
    // included. Mirrored by computeFogVisibility/isVisibleFrom on the CPU off
    // the same setting, so the two stay term for term in either mode. This is
    // also where the mode pays for itself -- eight DDA raycasts per fragment,
    // skipped.
    if(!u_fogUseLineOfSight) return radial;

    vec3 sourceCellPos = sourcePos / u_cellSize;
    float sum = 0.0;
    for(int i = 0; i < VISION_SCATTER_SAMPLES; i++) {
        float fi = float(i) + 0.5;
        float a = fi * 2.39996323; // golden angle
        vec2 off = vec2(cos(a), sin(a)) * sqrt(fi / float(VISION_SCATTER_SAMPLES)) * 0.75;
        sum += visionRaySample(sourceCellPos, fragCellPos, off);
    }
    float los = sum / float(VISION_SCATTER_SAMPLES);
    return radial * los;
}

// A visibility-volume's contribution: 1 if `cellCentre` (world units) lies in
// the box, ramping to 0 across `fade` outside it (0 = hard edge). Tested at a
// CELL CENTRE, never the raw fragment, so the edge lands on the cell grid
// instead of cutting faces in half. No line of sight -- a volume is a
// declaration, not an observer. Mirrored by visibility-shapes.ts's
// `boxVisibility` on the CPU, term for term.
float boxVisibility(vec3 center, vec3 halfExt, float fade, vec3 cellCentre) {
    vec3 d = max(abs(cellCentre - center) - halfExt, 0.0);
    float dist = length(d);
    if(dist <= 0.0) return 1.0;
    if(fade <= 0.0 || dist >= fade) return 0.0;
    return 1.0 - smoothstep(0.0, fade, dist);
}

ivec2 visTexel(int i) {
    return ivec2(i % VIS_TEX_WIDTH, i / VIS_TEX_WIDTH);
}

int visBinWord(int i) {
    return int(texelFetch(u_visBins, visTexel(i), 0).r);
}

// The bin under a world point: its entry range [start, end) and the word
// offset of the index list. False outside the grid, which covers every
// shape's reach -- so "outside" correctly means "no shape can reach here".
bool visBinRange(vec3 worldPos, out int start, out int end, out int base) {
    start = 0;
    end = 0;
    base = 0;
    if(u_visNumShapes <= 0 || u_visBinDims.x <= 0) return false;
    vec2 g = floor((worldPos.xz - u_visGridOrigin) / u_visBinSize);
    if(g.x < 0.0 || g.y < 0.0 ||
       g.x >= float(u_visBinDims.x) || g.y >= float(u_visBinDims.y)) return false;
    int bin = int(g.y) * u_visBinDims.x + int(g.x);
    start = visBinWord(bin);
    end = visBinWord(bin + 1);
    base = u_visBinDims.x * u_visBinDims.y + 1;
    return true;
}

// How far INTO vision range a point is, ignoring line of sight entirely: 1
// anywhere inside a source's radius (or a volume), ramping to 0 across the
// fade band.
//
// This is the style selector under memory 'partial'/'none' (u_fogUseExplored
// false), and it is what makes those modes need no history: 1 is the faded
// zone -- in range, whether or not it can actually be seen -- and 0 is the
// hidden zone. Because radial is already flat at 1 inside the radius, the
// source's fade band IS the hidden-to-faded transition, so there is no hard
// step to alias along.
float computeRadialZone(vec3 worldPos, vec3 ownerCell) {
    float zone = 0.0;
    int start;
    int end;
    int base;
    if(!visBinRange(worldPos, start, end, base)) return 0.0;
    vec3 cellCentre = (ownerCell + 0.5) * u_cellSize;
    for(int k = start; k < end; k++) {
        int si = visBinWord(base + k);
        vec4 a = texelFetch(u_visShapes, visTexel(si * 2), 0);
        vec4 b = texelFetch(u_visShapes, visTexel(si * 2 + 1), 0);
        float v;
        if(b.y >= 0.0) {
            v = boxVisibility(a.xyz, b.yzw, b.x, cellCentre);
        } else {
            float radius = a.w;
            float outer = radius + b.x;
            float dist = distance(worldPos, a.xyz);
            if(dist >= outer) continue;
            v = outer > radius ? 1.0 - smoothstep(radius, outer, dist) : 1.0;
        }
        zone = max(zone, v);
        if(zone >= 1.0) break;
    }
    return zone;
}

// Combined per-fragment live visibility: union (max) over every shape binned
// under this fragment -- vision-source spheres and visibility-volume boxes
// alike -- then optionally boosted by local light level via
// u_fogLightInfluence -- additive only, so light can extend vision but never
// reduce it below the pure-geometry result (default lightInfluence=0 is a
// no-op here).
//
// `ownerCell` is the integer world cell this fragment belongs to, for the box
// test: the solid cell owning a terrain face, or the cell under a sprite's
// ground point.
//
// Stops as soon as visibility saturates at 1. Before binning existed every
// fragment walked every source; now it walks only its bin, and usually stops
// at the first box or the first fully-visible sphere.
float computeVisibility(vec3 fragWorldPos, vec3 fragCellPos, vec3 ownerCell) {
    float visibility = 0.0;
    int start;
    int end;
    int base;
    if(visBinRange(fragWorldPos, start, end, base)) {
        vec3 cellCentre = (ownerCell + 0.5) * u_cellSize;
        for(int k = start; k < end; k++) {
            int si = visBinWord(base + k);
            vec4 a = texelFetch(u_visShapes, visTexel(si * 2), 0);
            vec4 b = texelFetch(u_visShapes, visTexel(si * 2 + 1), 0);
            float v;
            if(b.y >= 0.0) {
                v = boxVisibility(a.xyz, b.yzw, b.x, cellCentre);
            } else {
                v = visionSourceVisibility(a.xyz, a.w, b.x, fragWorldPos, fragCellPos, visibility);
            }
            visibility = max(visibility, v);
            if(visibility >= 1.0) break;
        }
    }
    if(u_fogLightInfluence > 0.0) {
        float lightLevel = computeLightLevel(fragWorldPos);
        visibility = clamp(visibility + lightLevel * u_fogLightInfluence * (1.0 - visibility), 0.0, 1.0);
    }
    return visibility;
}

// Manual bilinear interpolation for atlas-safe texel blending.
// Prevents shimmer by smoothly transitioning between neighboring texels
// instead of hard floor() snapping.
vec4 sampleBilinear(sampler2D tex, vec2 worldCoord, vec2 texSize, vec4 bounds) {
    vec2 f = fract(worldCoord);
    vec2 base = floor(worldCoord);

    // 4 neighboring texel centers
    vec2 uv00 = (mod(base,                  texSize) + 0.5) / texSize;
    vec2 uv10 = (mod(base + vec2(1.0, 0.0), texSize) + 0.5) / texSize;
    vec2 uv01 = (mod(base + vec2(0.0, 1.0), texSize) + 0.5) / texSize;
    vec2 uv11 = (mod(base + vec2(1.0, 1.0), texSize) + 0.5) / texSize;

    // Map to atlas bounds
    vec4 s00 = texture(tex, mix(bounds.xy, bounds.zw, uv00));
    vec4 s10 = texture(tex, mix(bounds.xy, bounds.zw, uv10));
    vec4 s01 = texture(tex, mix(bounds.xy, bounds.zw, uv01));
    vec4 s11 = texture(tex, mix(bounds.xy, bounds.zw, uv11));

    // Bilinear blend
    return mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
}

// ── Scatter helpers (shared by AO + cast shadow so they match) ──────────────────────
// Cheap mediump-friendly per-fragment hash in [0,1) (no sin / large constants).
float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 345.45));
    p += dot(p, p + 34.345);
    return fract(p.x * p.y);
}

// 2D value noise in [0,1): smoothstep-interpolated hash on the integer grid → smooth,
// low-frequency grain (vs the high-frequency white noise of hash21).
float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

// Ordered 4x4 Bayer threshold in [0,1) (recursive 2x2 build; no arrays/bitops).
float bayer2(vec2 c) { return 2.0 * c.x + 3.0 * c.y - 4.0 * c.x * c.y; } // c in {0,1}^2 → 0..3
float bayer4(vec2 frag) {
    vec2 p = floor(frag);
    vec2 hi = mod(floor(p * 0.5), 2.0);
    vec2 lo = mod(p, 2.0);
    return (4.0 * bayer2(hi) + bayer2(lo) + 0.5) / 16.0;
}

// Per-fragment sample offset in [-0.5,0.5]^2 for the noisy scatter modes (NOT
// smooth-fade, which blurs a fixed kernel instead). 1 = soft-grain (smooth, world-
// stable), 3 = retro-dither (ordered, screen-space), else 0 = dither (white noise).
vec2 scatterOffset(vec2 worldSeed) {
    if(u_scatterType == 1) {
        vec2 s = worldSeed * 0.6;
        return vec2(vnoise(s), vnoise(s + 19.7)) - 0.5;
    } else if(u_scatterType == 3) {
        return vec2(bayer4(gl_FragCoord.xy), bayer4(gl_FragCoord.xy + vec2(2.0, 1.0))) - 0.5;
    }
    return vec2(hash21(worldSeed), hash21(worldSeed + 7.31)) - 0.5;
}

// ── Ambient occlusion ───────────────────────────────────────────────────────────────
// Darken a fragment only by neighbors that rise ABOVE its surface (cliff bases / inner
// corners). Same-level neighbors are the coplanar surface itself, so flat open tops
// stay unoccluded. `off` jitters which cell is sampled (cell-space, horizontal).
// worldPos is pre-smoothing (v_origWorldPos) so floor() lands in the right cell.
float aoSample(vec3 worldPos, vec2 off) {
    vec3 cell = floor(worldPos / u_cellSize + vec3(off.x, 0.0, off.y));
    int rings = u_aoRadius >= 1.5 ? 2 : 1;
    float occ = 0.0;
    float total = 0.0;
    for(int ring = 1; ring <= 2; ring++) {
        if(ring > rings) break;
        float rw = 1.0 / float(ring); // nearer rings weigh more
        for(int dx = -1; dx <= 1; dx++) {
            for(int dz = -1; dz <= 1; dz++) {
                if(dx == 0 && dz == 0) continue;
                vec3 o = vec3(float(dx * ring), 0.0, float(dz * ring));
                total += rw * 1.5;
                if(isCellSolid(cell + o + vec3(0.0, 1.0, 0.0))) occ += rw * 1.0;
                if(isCellSolid(cell + o + vec3(0.0, 2.0, 0.0))) occ += rw * 0.5;
            }
        }
    }
    return total > 0.0 ? occ / total : 0.0;
}

// smooth-fade AO: a genuine continuous gradient (not per-cell). Occlusion fades with
// the fragment's real horizontal DISTANCE to each taller neighbor, so the halo is a
// smooth radial falloff with no cell blockiness and no grain. `scatter` widens the
// falloff radius (broader, softer halo).
float aoSmooth(vec3 worldPos) {
    vec3 cp = worldPos / u_cellSize;
    vec3 base = floor(cp);
    vec2 fragXZ = cp.xz;
    float radius = 1.4 + u_aoScatter * 2.0; // cells
    float occ = 0.0;
    for(int dx = -3; dx <= 3; dx++) {
        for(int dz = -3; dz <= 3; dz++) {
            if(dx == 0 && dz == 0) continue;
            float dist = distance(fragXZ, vec2(base.x + float(dx) + 0.5, base.z + float(dz) + 0.5));
            if(dist >= radius) continue;
            // Taller neighbor one (strong) or two (soft) cells above this fragment.
            float solid = 0.0;
            if(isCellSolid(base + vec3(float(dx), 1.0, float(dz)))) solid = 1.0;
            else if(isCellSolid(base + vec3(float(dx), 2.0, float(dz)))) solid = 0.5;
            if(solid <= 0.0) continue;
            float w = 1.0 - dist / radius;
            occ += solid * w * w; // quadratic distance falloff
        }
    }
    return clamp(occ * 0.7, 0.0, 1.0);
}

float computeAO(vec3 worldPos) {
    if(u_aoScatter <= 0.0) return aoSample(worldPos, vec2(0.0));
    if(u_scatterType == 2) return aoSmooth(worldPos); // continuous distance gradient
    vec2 seed = worldPos.xz / u_cellSize.xz;
    return aoSample(worldPos, scatterOffset(seed) * u_aoScatter);
}

// ── Directional cast shadow ─────────────────────────────────────────────────────────
// March the solidity grid from the fragment toward the first directional light (reuses
// the DDA, refined: a partial cell blocks only where its shape is). `off` jitters the
// ray origin (cell-space). 1 = blocked, 0 = lit.
//
// `lift` is the start bias along the normal, and `slide` the surface the
// jitter moves along, both set by computeCastShadow for the kind of face:
//
//   cube face (or smoothed terrain, whose worldPos is still the cube face)
//     A hair off the face puts the origin in the empty cell beside it, and
//     the jitter is horizontal, as it always was.
//
//   a partial cell's own face
//     The face is INSIDE its cell, next to occupancy bits that are a 4-step
//     approximation of it: a set sub-cell reaches up to ~0.2 of a cell past
//     the true surface. Starting closer than that lets the shape shadow
//     itself in sub-cell steps, so the origin is lifted clear. And a
//     horizontal jitter on a slope moves the origin into the roof (or off
//     it), so the jitter slides along the face's own plane instead.
float shadowSample(vec3 worldPos, vec3 worldNormal, vec2 off, float lift, vec3 slide) {
    vec3 jitter = vec3(off.x, 0.0, off.y);
    if(slide.y > 0.3) {
        // Stay on the plane through the fragment: dot(jitter, slide) == 0.
        jitter.y = clamp(-(slide.x * off.x + slide.z * off.y) / slide.y, -2.0, 2.0);
    }
    vec3 origin = worldPos / u_cellSize + worldNormal * lift + jitter;
    vec3 toLight = normalize((-u_dirLightDir[0]) / u_cellSize);
    vec3 dest = origin + toLight * u_shadowDistance;
    return rayBlocked(origin, dest, true) ? 1.0 : 0.0;
}

const float SHADOW_LIFT = 0.05;          // cells, off a cube face
const float SHADOW_LIFT_PARTIAL = 0.2;   // cells, off a partial cell's face

float computeCastShadow(vec3 worldPos, vec3 worldNormal, vec3 faceDir) {
    if(u_numDirLights == 0) return 0.0;
    // Is this fragment on a partial cell's own face? Its owner cell says.
    uint owner = cellSolidity(emissionCellFromFace(worldPos, faceDir));
    bool partialFace = owner >= SOLID_MIN && owner < SOLID_FULL;
    float lift = partialFace ? SHADOW_LIFT_PARTIAL : SHADOW_LIFT;
    vec3 slide = partialFace ? faceDir : vec3(0.0);
    // The lighting normal can be smoothed or normal-mapped; the lift has to
    // follow the real face.
    vec3 liftDir = partialFace ? faceDir : worldNormal;
    if(u_shadowScatter <= 0.0) return shadowSample(worldPos, liftDir, vec2(0.0), lift, slide);
    if(u_scatterType == 2) {
        // smooth-fade: average a FILLED disk of rays (golden-angle sunflower). Filling
        // the disk (not just its rim) makes coverage change gradually across the
        // penumbra → a smooth, continuous soft edge (matching the AO gradient) instead
        // of banding. Heavier (N marches) — this is the quality mode.
        float s = u_shadowScatter * 1.5; // penumbra half-width in cells
        float sum = 0.0;
        for(int i = 0; i < 16; i++) {
            float fi = float(i) + 0.5;
            float a = fi * 2.39996323;                 // golden angle
            vec2 off = vec2(cos(a), sin(a)) * sqrt(fi / 16.0) * s;
            sum += shadowSample(worldPos, liftDir, off, lift, slide);
        }
        return sum / 16.0;
    }
    vec2 seed = worldPos.xz / u_cellSize.xz;
    return shadowSample(worldPos, liftDir, scatterOffset(seed) * u_shadowScatter, lift, slide);
}

// ── Decals ───────────────────────────────────────────────────────────────────────────
highp vec4 decalTexel(int i) {
    return texelFetch(u_decalData, ivec2(i % DECAL_TEX_WIDTH, i / DECAL_TEX_WIDTH), 0);
}

int decalWord(int i) {
    return int(decalTexel(i >> 2)[i & 3] + 0.5);
}

// Blends every decal covering this terrain fragment into its albedo, in bin
// order (ascending renderOrder), and accumulates their glow.
//
// Runs BEFORE lighting, on albedo, which is what makes a decal part of the
// surface rather than something laid over it: it is lit, shadowed, AO'd,
// height-ramped and fog-styled by exactly the code that handles the terrain
// underneath, with nothing decal-specific in any of it.
//
// `worldPos` is the RENDERED position (post-smoothing), so a decal follows
// smoothed terrain and custom shapes as drawn. `surfaceNormal` is the unit
// surface normal: a decal is a planar projection, and on a face steep to its
// axis the image would smear into streaks, so it fades out below the
// decal's face cutoff instead.
//
// Each decal is a box: within `depth` of its plane and inside the image
// rectangle on it. The atlas read is a texelFetch on the exact frame pixel --
// no filtering, no bleed from neighbouring frames, no atlas size needed.
//
// Mirrored term for term by decal-store.ts's decalSamplesAt, which is what
// test/decal-store.test.ts exercises.
void applyDecals(inout vec3 albedoRgb, inout vec3 emissionAdd, highp vec3 worldPos, vec3 surfaceNormal) {
    if(u_decalCount <= 0 || u_decalBinDims.x <= 0) return;
    highp vec2 g = floor((worldPos.xz - u_decalGridOrigin) / u_decalBinSize);
    if(g.x < 0.0 || g.y < 0.0 ||
       g.x >= float(u_decalBinDims.x) || g.y >= float(u_decalBinDims.y)) return;
    int bin = int(g.y) * u_decalBinDims.x + int(g.x);
    int start = decalWord(bin);
    int end = decalWord(bin + 1);
    int base = u_decalBinDims.x * u_decalBinDims.y + 1;
    // Bin order is draw order, so walking it BACKWARDS meets the topmost decal
    // first. Compositing top-down gives the same result as blending bottom-up,
    // but lets the walk stop once the stack is opaque, and means a pile deeper
    // than MAX_DECALS_PER_FRAGMENT loses its bottom layers, not its top ones.
    int applied = 0;
    float remaining = 1.0;
    vec3 accRgb = vec3(0.0);
    vec3 accEmission = vec3(0.0);
    for(int k = end - 1; k >= start; k--) {
        int rec = u_decalRecordBase + decalWord(base + k) * DECAL_RECORD_TEXELS;
        highp vec4 centre = decalTexel(rec);
        highp vec4 axisN = decalTexel(rec + 3);
        highp vec3 d = worldPos - centre.xyz;
        if(abs(dot(d, axisN.xyz)) > axisN.w) continue;
        highp vec4 axisU = decalTexel(rec + 1);
        highp float u = dot(d, axisU.xyz) + 0.5;
        if(u < 0.0 || u >= 1.0) continue;
        highp vec4 axisV = decalTexel(rec + 2);
        highp float v = dot(d, axisV.xyz) + 0.5;
        if(v < 0.0 || v >= 1.0) continue;
        float fade = clamp((dot(surfaceNormal, axisN.xyz) - axisV.w) / DECAL_FACE_FADE, 0.0, 1.0);
        if(fade <= 0.0) continue;

        highp vec4 frame = decalTexel(rec + 4);
        highp vec2 px = min(floor(vec2(u, v) * frame.zw), frame.zw - 1.0);
        vec4 texel = texelFetch(u_decalAtlas, ivec2(frame.xy + px), 0);
        vec4 tint = decalTexel(rec + 5);
        float a = texel.a * tint.a * centre.w * fade;
        // A transparent texel is not a layer: it must not use up the budget.
        if(a <= 0.0) continue;
        vec3 rgb = texel.rgb * tint.rgb * (remaining * a);
        accRgb += rgb;
        // A decal on top covers the glow of the ones under it, as it covers
        // their colour.
        accEmission += rgb * axisU.w;
        remaining *= 1.0 - a;
        applied++;
        if(applied >= MAX_DECALS_PER_FRAGMENT || remaining < 0.004) break;
    }
    albedoRgb = albedoRgb * remaining + accRgb;
    emissionAdd = emissionAdd * remaining + accEmission;
}

// Sprite palette remap: matches the texel's exact 8-bit RGB and replaces its
// colour and/or scales its alpha. Runs on the raw sampled albedo, before
// lighting, fog styling and tint, so everything downstream sees the result;
// the caller discards the texel if the alpha drops out. The atlas is
// NEAREST-sampled with no mipmaps, so the sampled value is the authored byte
// exactly. This is the single per-sprite colour stage: anything that
// recolours albedo per sprite belongs here.
//
// Packed layout (sprite/palette.ts):
//   from: bits 0-23 match colour, bit 24 apply alpha, bit 25 keep the RGB
//   to:   bits 0-23 output colour, bits 24-31 alpha (0-255, multiplies)
const uint REMAP_FLAG_ALPHA = 1u << 24;
const uint REMAP_FLAG_KEEP_RGB = 1u << 25;
//
// `slot` is the remap's slot in u_spritePalettes and `count` its entry count.
// Entries are tested in order and the first match wins.
vec4 applyPaletteRemap(vec4 albedo, uint slot, int count) {
    if(count <= 0)
        return albedo;
    uvec3 c = uvec3(albedo.rgb * 255.0 + 0.5);
    uint key = (c.r << 16) | (c.g << 8) | c.b;
    ivec2 base = ivec2(
        int(slot % SPRITE_PALETTE_SLOTS_PER_ROW) * SPRITE_PALETTE_SLOT_TEXELS,
        int(slot / SPRITE_PALETTE_SLOTS_PER_ROW));
    for(int j = 0; j < 12; j++) {
        if(j * 4 >= count)
            break;
        uvec4 from4 = texelFetch(u_spritePalettes, base + ivec2(j, 0), 0);
        for(int k = 0; k < 4; k++) {
            if(j * 4 + k >= count)
                break;
            uint from = from4[k];
            if((from & 0xffffffu) == key) {
                uint to = texelFetch(u_spritePalettes, base + ivec2(12 + j, 0), 0)[k];
                vec3 rgb = (from & REMAP_FLAG_KEEP_RGB) != 0u
                    ? albedo.rgb
                    : vec3(float((to >> 16) & 0xffu), float((to >> 8) & 0xffu), float(to & 0xffu)) / 255.0;
                float a = (from & REMAP_FLAG_ALPHA) != 0u
                    ? albedo.a * (float(to >> 24) / 255.0)
                    : albedo.a;
                return vec4(rgb, a);
            }
        }
    }
    return albedo;
}

void main() {
    // Initialise every output before branching. A write path that forgets one
    // then yields a deterministic zero instead of undefined attachment
    // contents -- by far the cheapest insurance in this file.
    fragColor = vec4(0.0);
    fragIds = uvec4(0u);
    fragAux = vec4(0.0);

    if(u_renderMode == 0) {
        // ============================================================
        // MODE 0: CELL RENDERING (Triplanar world-space texture mapping)
        // ============================================================

        // Fog-of-war: compute live visibility + explored state up front
        // (cheap — no texture reads yet) so a fully-hidden fragment discards
        // before paying for triplanar/lighting work below. Uses
        // pre-smoothing positions so floor() resolves consistently across
        // each face. fogActive is false (fog fully bypassed) when this
        // cell-map opts out (cellMap.revealExempt) or no visibility shape --
        // vision source OR visibility volume -- is active in the scene at all.
        // A volume alone activates fog, just as a source does.
        //
        // v_cellIgnoreFog is `CellData.ignoreFog`: that one cell's faces draw
        // live. Nothing else changes -- it is not an observation, so the
        // explored state, the cells around it and any sprite in it are fogged
        // exactly as before.
        bool fogActive = !u_fogExempt && u_visNumShapes > 0 && v_cellIgnoreFog < 0.5;
        vec3 fragCellPos = v_origWorldPos / u_cellSize;
        // The solid cell owning this face -- what a visibility volume tests, so
        // its edge falls on the cell grid (same face->cell mapping the
        // per-cell emission and region lookups use).
        vec3 fogOwnerCell = emissionCellFromFace(v_origWorldPos, v_trueFaceDir);
        float fogVisibility = fogActive ? computeVisibility(v_origWorldPos, fragCellPos, fogOwnerCell) : 1.0;
        // Which of the two style tiers this fragment sits in, 0 = hidden,
        // 1 = faded. Memory 'full' answers from history; the other modes answer
        // from the current radial zone and never touch the explored texture.
        float fogExplored = fogActive
            ? (u_fogUseExplored ? exploredAt(fragCellPos) : computeRadialZone(v_origWorldPos, fogOwnerCell))
            : 1.0;
        float fogStyleOpacity = fogActive ? mix(u_fogHiddenOpacity, u_fogFadedOpacity, fogExplored) : 1.0;
        // Two different discards. The second is free correctness -- a fragment
        // that would paint nothing. The first is dropHidden: terrain no source
        // reaches goes away even when hiddenStyle would have painted something,
        // which is the cheap-fog mode (pair it with a viewport background
        // matching hiddenStyle.tint and the boundary is seamless).
        if(fogActive && u_fogDropHidden && fogVisibility <= 0.0 && fogExplored <= 0.0) discard;
        if(fogVisibility <= 0.0 && fogStyleOpacity <= 0.0) discard;

        vec4 albedo;
        vec3 finalNormal;
        // True world-space base normal (flat-shaded per-face normal). Normal-map
        // perturbations below are converted into this same world space (rather than
        // the old iso-projected pseudo-space) so lighting stays camera-orientation-
        // independent — see computeLighting.
        vec3 baseNormal = normalize(v_worldNormal);
        // Emissive-texture color (Part B), sampled alongside albedo only when a
        // material provides an emission texture; otherwise falls back to albedo below.
        vec3 emissionTexColor = vec3(0.0);

        // Material (PBR) accumulators. These defaults are the sprite branch's
        // defaults verbatim, and they are load-bearing: metallic 0 makes
        // computeSpecular early-out, and roughness 1 is MATTE. Roughness 0 is a
        // mirror finish, which is also the value an unwritten channel gives you
        // for free -- see the header of test/scenes/channel-pack-test.js, which
        // documents that trap at length for sprites. Terrain inherits the same
        // convention rather than re-creating the bug.
        float cellMetallic = 0.0;
        float cellRoughness = 1.0;
        // The material texture's B channel: a PER-TEXEL region index, so a
        // region can vary within one cell face rather than colouring the whole
        // cell. That is the thing the per-cell channel cannot do -- and a solid
        // per-cell colour is already expressible with setEmissionColor.
        float cellRegionMask = 0.0;

        if(u_useMeshUV) {
            // Per-vertex UV mode (custom shapes): sample by the mesh's own UVs, but
            // pick the per-side frame by the dominant axis of the world normal so an
            // asymmetric tile (e.g. grass-cap: grass top / dirt sides) maps crisply
            // per face. Per-side bounds default to the base frame when a material has
            // no `sides`, so back-compat is preserved (all faces show the base frame).
            vec3 an = abs(v_worldNormal);
            vec4 ab, nb;
            int axis; // 0 = +X side (YZ plane), 1 = +Y up (XZ plane), 2 = +Z side (XY plane)
            if(an.x >= an.y && an.x >= an.z) { ab = u_albedoBoundsYZ; nb = u_normalBoundsYZ; axis = 0; }
            else if(an.y >= an.z)            { ab = u_albedoBoundsXZ; nb = u_normalBoundsXZ; axis = 1; }
            else                             { ab = u_albedoBoundsXY; nb = u_normalBoundsXY; axis = 2; }
            albedo = texture(u_albedoTexture, mix(ab.xy, ab.zw, v_uv));
            if(u_hasEmissionTexture) {
                vec4 eb = axis == 0 ? u_emissionBoundsYZ : axis == 1 ? u_emissionBoundsXZ : u_emissionBoundsXY;
                emissionTexColor = texture(u_emissionTexture, mix(eb.xy, eb.zw, v_uv)).rgb;
            }
            if(u_hasCellMaterial) {
                vec4 mb = axis == 0 ? u_materialBoundsYZ : axis == 1 ? u_materialBoundsXZ : u_materialBoundsXY;
                vec4 ms = texture(u_materialTexture, mix(mb.xy, mb.zw, v_uv));
                cellMetallic = ms.r;
                cellRoughness = ms.g;
                cellRegionMask = ms.b;
            }
            if(u_hasNormal) {
                vec2 nUV = mix(nb.xy, nb.zw, v_uv);
                vec3 nm = texture(u_normalTexture, nUV).rgb * 2.0 - 1.0;
                // Map the tangent-space sample (r,g,b) onto this plane's world axes —
                // matches the (u,v) = (z,-y) / (x,z) / (x,-y) sampling convention below.
                vec3 pert = axis == 0 ? vec3(sign(v_worldNormal.x) * nm.b, -nm.g, nm.r)
                          : axis == 1 ? vec3(nm.r, sign(v_worldNormal.y) * nm.b, nm.g)
                          :             vec3(nm.r, -nm.g, sign(v_worldNormal.z) * nm.b);
                finalNormal = normalize(baseNormal + pert * 0.5);
            } else {
                finalNormal = baseNormal;
            }
        } else {
            // Triplanar world-space mapping (default for cubes + non-UV shapes).
            vec3 blendWeights = abs(normalize(v_worldNormal));
            blendWeights = blendWeights / (blendWeights.x + blendWeights.y + blendWeights.z);

            // Triplanar albedo sampling with bilinear interpolation to prevent shimmer.
            // Each plane uses its own per-side frame (bounds + size).
            // The two vertical planes (YZ, XY) use world-Y as their V coordinate.
            // World-Y runs bottom->up but the atlas V runs top->down (frame top =
            // smaller texture-v), so V is negated here to align image-up with
            // world-up (negation is exactly periodic in texSize.y, so tiling stays
            // seamless). The XZ top plane has no vertical axis and is left as-is.
            vec4 albedoYZ = sampleBilinear(u_albedoTexture, vec2(v_worldPos.z, -v_worldPos.y), u_albedoSizeYZ, u_albedoBoundsYZ);
            vec4 albedoXZ = sampleBilinear(u_albedoTexture, vec2(v_worldPos.x, v_worldPos.z), u_albedoSizeXZ, u_albedoBoundsXZ);
            vec4 albedoXY = sampleBilinear(u_albedoTexture, vec2(v_worldPos.x, -v_worldPos.y), u_albedoSizeXY, u_albedoBoundsXY);

            // Floor-based UVs for normal maps (shimmer-insensitive, saves texture lookups).
            // Same world-Y V negation as the albedo planes, so normals stay aligned.
            vec2 normalizedUV_YZ = (mod(floor(vec2(v_worldPos.z, -v_worldPos.y)), u_normalSizeYZ) + 0.5) / u_normalSizeYZ;
            vec2 normalizedUV_XZ = (mod(floor(vec2(v_worldPos.x, v_worldPos.z)), u_normalSizeXZ) + 0.5) / u_normalSizeXZ;
            vec2 normalizedUV_XY = (mod(floor(vec2(v_worldPos.x, -v_worldPos.y)), u_normalSizeXY) + 0.5) / u_normalSizeXY;

            // Blend the three albedo samples using normal weights
            albedo = albedoYZ * blendWeights.x + albedoXZ * blendWeights.y + albedoXY * blendWeights.z;

            // Triplanar emissive-texture sampling (same planes/weights as albedo).
            if(u_hasEmissionTexture) {
                vec4 emYZ = sampleBilinear(u_emissionTexture, vec2(v_worldPos.z, -v_worldPos.y), u_emissionSizeYZ, u_emissionBoundsYZ);
                vec4 emXZ = sampleBilinear(u_emissionTexture, vec2(v_worldPos.x, v_worldPos.z), u_emissionSizeXZ, u_emissionBoundsXZ);
                vec4 emXY = sampleBilinear(u_emissionTexture, vec2(v_worldPos.x, -v_worldPos.y), u_emissionSizeXY, u_emissionBoundsXY);
                emissionTexColor = (emYZ * blendWeights.x + emXZ * blendWeights.y + emXY * blendWeights.z).rgb;
            }

            // Triplanar material sampling (same planes/weights as albedo).
            // Metallic and roughness are scalars, so blending the raw samples is
            // well-defined -- unlike normals below, which have to be converted to
            // world space before blending because each plane maps onto different
            // world axes. Guarded so terrain without a material texture never
            // samples unit 5, which in cell mode still holds whatever the sprite
            // pass bound there.
            if(u_hasCellMaterial) {
                vec4 mtYZ = sampleBilinear(u_materialTexture, vec2(v_worldPos.z, -v_worldPos.y), u_materialSizeYZ, u_materialBoundsYZ);
                vec4 mtXZ = sampleBilinear(u_materialTexture, vec2(v_worldPos.x, v_worldPos.z), u_materialSizeXZ, u_materialBoundsXZ);
                vec4 mtXY = sampleBilinear(u_materialTexture, vec2(v_worldPos.x, -v_worldPos.y), u_materialSizeXY, u_materialBoundsXY);
                vec4 mt = mtYZ * blendWeights.x + mtXZ * blendWeights.y + mtXY * blendWeights.z;
                cellMetallic = mt.r;
                cellRoughness = mt.g;

                // The region index needs a POINT sample, and picking the
                // dominant plane is only half of that.
                //
                // Metallic and roughness are scalars: blending them across the
                // three planes above is meaningful, and `sampleBilinear`'s
                // 4-tap blend within a plane is what keeps them from shimmering.
                // A region index survives neither. Blending region 1 and region
                // 3 across a corner yields 2 -- a real region the artist never
                // painted there -- and bilinear filtering inside one plane
                // smears the authored levels into a continuum. Measured: the
                // quantised 0/85/170/255 mask came back as all 256 values.
                //
                // So: dominant plane only, and a floor-based UV so the fetch
                // lands on exactly one texel. Same trick the normal-map path
                // uses for its own reasons, and the atlas is NEAREST-filtered,
                // so the value arrives exactly as authored.
                bool domX = blendWeights.x >= blendWeights.y && blendWeights.x >= blendWeights.z;
                bool domY = !domX && blendWeights.y >= blendWeights.z;
                vec2 maskWorldUV = domX ? vec2(v_worldPos.z, -v_worldPos.y)
                                 : domY ? vec2(v_worldPos.x, v_worldPos.z)
                                        : vec2(v_worldPos.x, -v_worldPos.y);
                vec2 maskSize = domX ? u_materialSizeYZ : domY ? u_materialSizeXZ : u_materialSizeXY;
                vec4 maskBounds = domX ? u_materialBoundsYZ : domY ? u_materialBoundsXZ : u_materialBoundsXY;
                vec2 maskUV = (mod(floor(maskWorldUV), maskSize) + 0.5) / maskSize;
                cellRegionMask = texture(u_materialTexture, mix(maskBounds.xy, maskBounds.zw, maskUV)).b;
            }

            // Triplanar normal mapping (if available). Each plane's tangent-space
            // sample is converted to a world-space perturbation BEFORE blending
            // (each plane maps its own (u,v,n) onto different world axes, so they
            // can't be blended as raw texture values the way albedo can).
            if(u_hasNormal) {
                vec2 normalAtlasUV_YZ = mix(u_normalBoundsYZ.xy, u_normalBoundsYZ.zw, normalizedUV_YZ);
                vec2 normalAtlasUV_XZ = mix(u_normalBoundsXZ.xy, u_normalBoundsXZ.zw, normalizedUV_XZ);
                vec2 normalAtlasUV_XY = mix(u_normalBoundsXY.xy, u_normalBoundsXY.zw, normalizedUV_XY);

                vec3 nmYZ = texture(u_normalTexture, normalAtlasUV_YZ).rgb * 2.0 - 1.0;
                vec3 nmXZ = texture(u_normalTexture, normalAtlasUV_XZ).rgb * 2.0 - 1.0;
                vec3 nmXY = texture(u_normalTexture, normalAtlasUV_XY).rgb * 2.0 - 1.0;

                // Same (u,v) = (z,-y) / (x,z) / (x,-y) axis mapping as the albedo/UV
                // sampling above, projected onto true world axes per plane.
                vec3 pertYZ = vec3(sign(v_worldNormal.x) * nmYZ.b, -nmYZ.g, nmYZ.r);
                vec3 pertXZ = vec3(nmXZ.r, sign(v_worldNormal.y) * nmXZ.b, nmXZ.g);
                vec3 pertXY = vec3(nmXY.r, -nmXY.g, sign(v_worldNormal.z) * nmXY.b);

                vec3 pert = pertYZ * blendWeights.x + pertXZ * blendWeights.y + pertXY * blendWeights.z;
                finalNormal = normalize(baseNormal + pert * 0.5);
            } else {
                finalNormal = baseNormal;
            }
        }

        // Decals: blended into albedo here, before any lighting, so everything
        // below treats them as part of the surface. See applyDecals.
        vec3 decalAlbedo = albedo.rgb;
        vec3 decalEmission = vec3(0.0);
        applyDecals(decalAlbedo, decalEmission, v_worldPos, baseNormal);
        albedo.rgb = decalAlbedo;

        // Dynamic lighting
        vec3 lighting = computeLighting(finalNormal, v_worldPos);

        // Depth cues (cell mode): AO + cast shadow darken lighting; the height ramp
        // tints albedo. Each is weight-gated, so disabled cues cost nothing.
        if(u_aoWeight > 0.0) {
            lighting *= 1.0 - u_aoWeight * computeAO(v_origWorldPos);
        }
        if(u_shadowWeight > 0.0) {
            lighting *= 1.0 - u_shadowWeight * computeCastShadow(v_origWorldPos, v_worldNormal, v_trueFaceDir);
        }
        if(u_heightRampWeight > 0.0) {
            float t = clamp((v_worldPos.y - u_heightRampMinY)
                / max(0.0001, u_heightRampMaxY - u_heightRampMinY), 0.0, 1.0);
            albedo.rgb *= mix(vec3(1.0), mix(u_heightRampLow, u_heightRampHigh, t), u_heightRampWeight);
        }

        // Self-illumination = two independent additive terms on top of lighting:
        //  • emissive texture (or albedo when a material has none) × per-cell v_emission
        //  • per-cell flat highlight color (independent of v_emission; 0 = off)
        // With no emission texture and no highlight this is exactly the legacy
        // `albedo.rgb*lighting + albedo.rgb*v_emission`.
        vec3 emissionSample = u_hasEmissionTexture ? emissionTexColor : albedo.rgb;
        vec3 highlight = u_hasCellEmissionColor
            ? cellEmissionColorAt(emissionCellFromFace(v_origWorldPos, v_trueFaceDir))
            : vec3(0.0);
        // Material-driven specular. Sits inside cellColor rather than after the
        // fog block so terrain specular is fog-styled along with everything else
        // -- otherwise a metallic surface glints through fog-of-war at full
        // brightness. The sprite branch folds its specular into litColor for the
        // same reason.
        //
        // Zero cost when unset: cellMetallic defaults to 0.0 and computeSpecular
        // returns vec3(0.0) on its first line, so every material without a
        // materialTextureKey is bit-identical to before this channel existed.
        vec3 cellViewDir = normalize(u_cameraWorldPos - v_worldPos);
        vec3 cellSpecular = computeSpecular(finalNormal, v_worldPos, cellViewDir, cellMetallic, cellRoughness);

        vec3 cellColor = albedo.rgb * lighting
                       + emissionSample * v_emission
                       + highlight
                       + decalEmission
                       + cellSpecular;

        // Fog-of-war tiered styling: blend from the never-viewed/memory style
        // (desaturation + tint + opacity-as-fade-to-black, no real alpha —
        // this pass draws fully opaque) toward the normal live-visible color
        // as fogVisibility rises. fogStyleOpacity==0 already discarded above
        // unless fogVisibility>0, so nonLiveColor only ever matters when it's
        // actually contributing.
        //
        // Both tiers style the SAME base color -- the fully-textured, lit
        // cellColor -- so `fadedStyle` and `hiddenStyle` are pure style
        // filters and configuring them identically produces identical output.
        //
        // Remembered terrain used to substitute a flat per-material average
        // color here, captured at observation time, which meant memory could
        // never carry texture detail no matter how it was styled. "What this
        // looked like last time" is now handled where it belongs -- by the
        // geometry itself, which simply isn't rebuilt while a cell is
        // unobserved (see cell-map/deferred-presentation.ts) -- so there is
        // nothing left to substitute.
        vec3 fogOutColor = cellColor;
        if(fogActive) {
            vec3 fadedBase = cellColor;
            float styleSaturation = mix(u_fogHiddenSaturation, u_fogFadedSaturation, fogExplored);
            vec3 styleTint = mix(u_fogHiddenTint, u_fogFadedTint, fogExplored);
            float luminance = dot(fadedBase, vec3(0.299, 0.587, 0.114));
            vec3 styledColor = mix(vec3(luminance), fadedBase, styleSaturation) * styleTint;
            vec3 nonLiveColor = mix(vec3(0.0), styledColor, fogStyleOpacity);
            fogOutColor = mix(nonLiveColor, cellColor, fogVisibility);
        }
        fragColor = vec4(fogOutColor, albedo.a);
        // G carries fogVisibility through the upscale: the cell FBO has no aux
        // attachment, so this is the only channel available to it.
        // Region index for this texel, from whichever source the material
        // actually declares. A material texture's B channel is per-TEXEL and
        // takes precedence, because it is strictly more expressive: it can vary
        // within one face, where the per-cell channel paints the whole cell one
        // value. The per-cell index is the fallback for materials with no
        // texture. Both answer the same question -- "which region is this
        // texel" -- so they share one channel rather than competing for two.
        uint cellRegion = u_hasCellMaterial
            ? uint(cellRegionMask * 255.0 + 0.5)
            : (u_hasCellRegionIndex
                ? cellRegionAt(emissionCellFromFace(v_origWorldPos, v_trueFaceDir))
                : 0u);
        fragIds = uvec4(
            u_cellIndex,
            uint(clamp(fogVisibility, 0.0, 1.0) * 65535.0 + 0.5),
            cellRegion,
            0u);

    } else {
        // ============================================================
        // MODE 1: SPRITE RENDERING (Atlas sampling with normal mapping and lighting)
        // ============================================================

        // This sprite's per-instance state (see the declarations above).
        uint spriteFlags = v_spriteData.x & 0xffu;
        int remapCount = int(v_spriteData.x >> 8u);
        uint spriteIndex = v_spriteData.y;
        bool spriteFogMemory = (spriteFlags & SPRITE_FLAG_FOG_MEMORY) != 0u;
        bool hasNormal = (spriteFlags & SPRITE_FLAG_NORMAL) != 0u;
        bool hasEmission = (spriteFlags & SPRITE_FLAG_EMISSION) != 0u;
        bool hasMaterial = (spriteFlags & SPRITE_FLAG_MATERIAL) != 0u;
        bool showSilhouette = (spriteFlags & SPRITE_FLAG_SILHOUETTE) != 0u;
        // `SpriteT.ignoreFog`: drawn fully live, so neither visibility walk
        // below runs for it.
        bool spriteIgnoreFog = (spriteFlags & SPRITE_FLAG_IGNORE_FOG) != 0u;
        bool occludesSilhouettes = (spriteFlags & SPRITE_FLAG_OCCLUDER) != 0u;
        float spriteOpacity = v_spriteFog.x;
        float spriteVisibility = v_spriteFog.y;
        float spriteFogAlpha = v_spriteFog.z;

        // Sample UV within atlas bounds
        vec2 atlasUV = mix(v_spriteUvBounds.xy, v_spriteUvBounds.zw, v_uv);

        // Albedo (always required)
        vec4 albedo = texture(u_albedoTexture, atlasUV);

        // Discard fully transparent pixels early
        if(albedo.a < 0.01)
            discard;

        // A remap can switch a texel off (alpha 0): discard it exactly like a
        // transparent texel, so it writes no colour AND no sprite id (the id
        // attachments are integer and don't blend, so an alpha-0 fragment
        // would still stamp the sprite into the post-effect id masks).
        if(remapCount > 0) {
            albedo = applyPaletteRemap(albedo, v_spriteData.z, remapCount);
            if(albedo.a < 0.01)
                discard;
        }

        // Fog-of-war visibility for this sprite, 0..1.
        //
        // Supplied by the CPU as spriteVisibility rather than computed here.
        // v_origWorldPos in sprite mode is the sprite's position (see unified.vert)
        // — constant across the whole quad — so calling computeVisibility per
        // fragment re-ran eight DDA raycasts per pixel to produce one number
        // per sprite. Worse, it was a SECOND opinion: fog-of-war's CPU sweep
        // decided _fowStatus and phantom disposal from its own single-ray
        // test, and where the two disagreed (a sight line threading a gap the
        // jittered rays clip) the phantom was disposed while the real sprite
        // was discarded, leaving a hole. One number now drives both.
        //
        // The light-influence boost stays here: it needs a light walk but no
        // raycasts, so it is cheap per fragment, and spriteVisibility is
        // deliberately the pure-geometry term for it to build on.
        float fogVis = 1.0;
        if(u_visNumShapes > 0 && !spriteIgnoreFog) {
            // EXACTLY what terrain computes, at this fragment's ground point:
            // radial falloff AND line of sight, per fragment, plus the same
            // light-influence boost (computeVisibility applies it itself, so it
            // is not repeated here). A sprite and the ground it covers now
            // resolve through one function, so they cannot disagree.
            //
            // Line of sight used to be sampled ONCE per sprite, at its anchor,
            // and multiplied in as u_spriteLos. That is all-or-nothing across a
            // whole sprite: an anchor with a clear sight line kept the sprite
            // fully lit while the terrain around it was correctly shadowed,
            // which read as line of sight not affecting sprites at all.
            //
            // The reason it was one sample was cost -- eight DDA raycasts per
            // fragment. Terrain has always paid that per fragment; sprites
            // cover far less of the frame, and 'distance' mode skips the rays
            // entirely. The OTHER original reason, that a per-fragment value
            // would be a second opinion against the CPU sweep, no longer
            // applies: this drives COLOUR only, and every lifetime decision
            // still goes through spriteVisibility below.
            // The box test uses the cell under the ground point, matching the
            // CPU's `cellCentreOf` on the same point.
            fogVis = computeVisibility(
                v_spriteGroundPos,
                v_spriteGroundPos / u_cellSize,
                floor(v_spriteGroundPos / u_cellSize));
            // Both sides are gated on this one number, so there is never a
            // frame with neither the sprite nor its phantom visible -- the bug
            // this replaced.
            //
            // A phantom discards only once vision fully covers its spot. A
            // LIVE sprite never discards: at zero visibility it renders its
            // memory look, identical to the phantom that replaces it.
            //
            // That asymmetry is load-bearing. fog-of-war's sweep runs a phase
            // before this one, off a scene index and world transforms from the
            // previous frame, so on the frame a sprite crosses zero the
            // renderer sees 0.000 while the sweep still has it 'visible'.
            // Discarding here made that one-frame disagreement a blank frame,
            // every single time a sprite left vision. Mirrored on the CPU in
            // fog-of-war/sweep.ts's `fogDiscards`, which is where it is tested.
            // Anchored on spriteVisibility, NOT the per-fragment value. This
            // is a lifetime decision -- it must agree with the CPU sweep, which
            // disposes the phantom off that same number. Taken per fragment it
            // would erase part of a phantom's quad and leave the rest.
            if(spriteFogMemory && spriteVisibility >= 1.0) discard;
        }

        // Occlusion test: discard sprite fragments behind cells (or show silhouette)
        vec2 screenUV = gl_FragCoord.xy / u_screenSize;
        vec2 fboUV = screenUV * u_fboUvScale + u_fboUvOffset;
        // Against this fragment's OWN depth (v_spriteDepth), not gl_FragCoord.z:
        // that one is the sprite's anchor depth, constant over the quad, and
        // exists to order sprites against each other (see unified.vert).
        highp float cellDepth = texture(u_depthTexture, fboUV).r;

        // Filling the silhouette buffer: this sprite's flat colour, at its
        // quad depth, whether or not terrain hides it -- an occluder standing
        // in front of that terrain still has to show it. Alpha carries how
        // present the sprite is, so one that fog hides leaves no silhouette
        // for an occluder to give away. Blending is off for this draw; the
        // occluder does the blend when it reads the buffer.
        if(u_silhouettePass == 1) {
            vec4 flat_ = spriteRecord(SPRITE_TEXEL_SILHOUETTE);
            fragColor = vec4(flat_.rgb, flat_.a * spriteOpacity * spriteFogAlpha * fogVis);
            fragIds = uvec4(0u);
            fragAux = vec4(0.0);
            return;
        }

        if(cellDepth < v_spriteDepth) {
            if(showSilhouette) {
                vec4 silhouetteColor = spriteRecord(SPRITE_TEXEL_SILHOUETTE);
                fragColor = silhouetteColor;
                // Returns before the shared tail below, so it has to write the
                // masks itself.
                uvec4 cellIds = texture(u_cellIdTexture, fboUV);
                // Carries the TERRAIN region under the sprite through, exactly
                // as .r carries the cell id. The sprite's own mask is a
                // different thing and lives in fragAux.b.
                fragIds = uvec4(cellIds.r, spriteIndex, cellIds.b, 0u);
                // Mask stays 0: this exit runs BEFORE the material is sampled,
                // and a silhouette is a flat stand-in for an obscured sprite --
                // there is no visible surface for a region effect to recolour.
                fragAux = vec4(1.0, fogVis, 0.0, silhouetteColor.a);
                return;
            }
            discard;
        }

        // Sprites are billboards with no real oriented surface — world-up is used
        // as a sensible, camera-orientation-independent base normal (a standee
        // catching overhead/directional light), matching the cell top-plane's
        // (u,v,n) = (x,z,y) convention for normal-map perturbation.
        vec3 finalNormal;
        vec3 baseNormal = vec3(0.0, 1.0, 0.0);
        if(hasNormal) {
          // Sample normal map from same UV coords as albedo
            vec4 normalUVBounds = spriteRecord(SPRITE_TEXEL_UV_NORMAL);
            vec2 normalAtlasUV = mix(normalUVBounds.xy, normalUVBounds.zw, v_uv);
            vec3 nm = texture(u_normalTexture, normalAtlasUV).rgb * 2.0 - 1.0;
            vec3 pert = vec3(nm.r, nm.b, nm.g);
            finalNormal = normalize(baseNormal + pert * 0.5);
        } else {
            finalNormal = baseNormal;
        }

        // Emission texture (or albedo fallback below), sampled from the same UV
        // rect convention as normal/albedo — a single atlas frame, no triplanar.
        vec3 emissionTexColor = vec3(0.0);
        if(hasEmission) {
            vec4 emissionUVBounds = spriteRecord(SPRITE_TEXEL_UV_EMISSION);
            vec2 emissionAtlasUV = mix(emissionUVBounds.xy, emissionUVBounds.zw, v_uv);
            emissionTexColor = texture(u_emissionTexture, emissionAtlasUV).rgb;
        }

        // Material texture: R = metallic, G = roughness, B = region mask.
        // Defaults (0 metallic, fully rough) make computeSpecular a no-op when
        // unset. The mask defaults to 0, which a post effect reads as "no
        // region here" -- so a sprite with no material is unaffected.
        float metallic = 0.0;
        float roughness = 1.0;
        float materialMask = 0.0;
        if(hasMaterial) {
            vec4 materialUVBounds = spriteRecord(SPRITE_TEXEL_UV_MATERIAL);
            vec2 materialAtlasUV = mix(materialUVBounds.xy, materialUVBounds.zw, v_uv);
            vec4 materialSample = texture(u_materialTexture, materialAtlasUV);
            metallic = materialSample.r;
            roughness = materialSample.g;
            materialMask = materialSample.b;
        }

        // Dynamic lighting
        vec3 lighting = computeLighting(finalNormal, v_worldPos);

        // Specular highlight (material-driven; zero cost when hasMaterial is false,
        // since metallic defaults to 0.0 and computeSpecular early-outs on it).
        vec3 viewDir = normalize(u_cameraWorldPos - v_worldPos);
        vec3 specular = computeSpecular(finalNormal, v_worldPos, viewDir, metallic, roughness);

        // Emission: texture-driven glow (or albedo fallback) scaled by intensity, plus
        // an independent flat additive highlight — mirrors cell mode's two-term emission.
        vec3 spriteEmission = (hasEmission ? emissionTexColor : albedo.rgb) * v_spriteEmission.a
                             + v_spriteEmission.rgb;

        // Tint scales lit albedo only — emission/specular stay additive and untinted,
        // matching cell mode's convention (glow/highlight terms aren't albedo-scaled).
        vec3 litColor = albedo.rgb * lighting * v_spriteTint.rgb + specular + spriteEmission;
        vec4 tinted = vec4(litColor, albedo.a * v_spriteTint.a);

        // Fog-of-war memory styling -- desaturate/tint like terrain memory,
        // using REAL alpha for opacity (sprites already blend, unlike cells,
        // so there's no need for the fade-to-black trick the cell path uses).
        vec3 liveRgb = tinted.rgb;
        float luminance = dot(liveRgb, vec3(0.299, 0.587, 0.114));
        // Both style tiers, selected exactly as terrain selects them, so a
        // sprite and the ground under it agree about which zone they are in.
        // Under memory 'none' this is the ONLY thing fog does to a sprite: it
        // is never skipped and never replaced by a phantom, just filtered --
        // faded while in range but unseen, fading to hiddenStyle's opacity (0
        // by default, so to transparency) as it leaves range altogether.
        float spriteZone = (u_fogUseExplored || spriteIgnoreFog) ? 1.0 : computeRadialZone(v_spriteGroundPos, floor(v_spriteGroundPos / u_cellSize));
        float styleSaturation = mix(u_fogHiddenSaturation, u_fogFadedSaturation, spriteZone);
        vec3 styleTint = mix(u_fogHiddenTint, u_fogFadedTint, spriteZone);
        float styleOpacity = mix(u_fogHiddenOpacity, u_fogFadedOpacity, spriteZone);
        vec3 fadedRgb = mix(vec3(luminance), liveRgb, styleSaturation) * styleTint;

        // Fog COLOUR is a pure function of distance, for every live sprite,
        // entering or leaving alike. At fogVis 0 a sprite is pixel-identical to
        // a phantom of the same frame; at 1 it is fully live. Nothing here
        // needs to know which direction it is travelling -- OPACITY carries
        // that, on a timer, in spriteFogAlpha.
        //
        // That is what removed the old fade-direction machinery. Telling the
        // two apart had required latching 'visible' at FULL visibility, and
        // since visibility is `radial * (hits/8)` with radial strictly below 1
        // anywhere in the fade band, a sprite that never reached the inner
        // radius could never latch -- so it faded in, faded out, and left no
        // memory behind.
        vec3 finalRgb;
        float fogAlpha;
        if(spriteFogMemory) {
            // A phantom is already the memory; only its opacity changes. The
            // CPU supplies that as `1 - presence` of the sprite standing over
            // it, or its own dissolve timer when the sprite has moved on -- so
            // a covered pair is complementary from ONE timer rather than two
            // that have to agree.
            finalRgb = fadedRgb;
            fogAlpha = styleOpacity * spriteFogAlpha;
        } else {
            // A live sprite: colour dissolves toward the memory look as it
            // leaves and back toward live as it returns, purely by distance.
            // At fogVis 0 this is pixel-identical to a phantom of the same
            // frame -- which is exactly what replaces it, so the handover
            // cannot be seen. Opacity is the timed fade-in.
            finalRgb = mix(fadedRgb, liveRgb, fogVis);
            fogAlpha = mix(styleOpacity, 1.0, fogVis) * spriteFogAlpha;
        }

        // An occluder shows the silhouette of the sprite behind it: where the
        // buffer holds a silhouette sprite FARTHER than this fragment (larger
        // depth), its colour goes over this sprite's own. gl_FragCoord.z is
        // this sprite's one quad depth, the same quantity the buffer stores.
        // Colour only -- the occluder's alpha is its own, so the silhouette
        // shows exactly where the occluder does.
        if(u_silhouetteBuffer && occludesSilhouettes) {
            ivec2 px = ivec2(gl_FragCoord.xy);
            vec4 behind = texelFetch(u_decalAtlas, px, 0);
            if(behind.a > 0.0 &&
               texelFetch(u_decalData, px, 0).r > gl_FragCoord.z + SILHOUETTE_DEPTH_EPS) {
                finalRgb = mix(finalRgb, behind.rgb, behind.a);
            }
        }

        // Apply opacity to final alpha channel
        float outAlpha = tinted.a * spriteOpacity * fogAlpha;
        fragColor = vec4(finalRgb, outAlpha);
        // Cell id is READ from the cell FBO rather than re-derived: integer
        // attachments do not blend, so this fragment owns the whole texel and
        // would otherwise erase what is behind it.
        uvec4 cellIds = texture(u_cellIdTexture, fboUV);
        fragIds = uvec4(cellIds.r, spriteIndex, cellIds.b, 0u);
        // .a must match fragColor's alpha -- see the fragAux declaration.
        fragAux = vec4(1.0, fogVis, materialMask, outAlpha);
    }
}
