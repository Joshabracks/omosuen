#version 300 es
precision highp float;
precision highp int;

// Particle fragment stage. See particle.vert for the data layout.
//
// Writes COLOUR ONLY. The composite target's id and aux attachments feed the
// post-effect masks; the pass limits its draw buffers to attachment 0 so a
// particle never stamps over a sprite or terrain id.

uniform highp sampler2D u_depthTexture;    // the cell framebuffer's depth
uniform sampler2D u_particleAtlas;         // the atlas page textured effects are on
uniform highp vec2 u_screenSize;
uniform highp vec2 u_fboUvScale;
uniform highp vec2 u_fboUvOffset;
uniform highp vec2 u_fboSize;

flat in vec4 v_color;       // rgb, a = opacity (not premultiplied)
flat in vec4 v_quad;        // xy = centre in screen pixels, zw = size in pixels
flat in vec2 v_rotation;    // cos, sin
flat in vec4 v_look;        // shape, additive, pixel snap, softness (window depth)
flat in highp float v_depth; // this particle's own window depth
flat in vec4 v_frame;       // atlas rect (minU, minV, maxU, maxV); zero = a plain shape

layout(location = 0) out vec4 fragColor;

const float SHAPE_DISC = 1.0;
const float SHAPE_SOFT_DISC = 2.0;

void main() {
    // Occlusion FIRST, before any other work: a fragment behind terrain costs
    // one texture read. Same test, same bridge, as the sprite pass.
    vec2 fboUV = gl_FragCoord.xy / u_screenSize * u_fboUvScale + u_fboUvOffset;
    float terrainDepth = texture(u_depthTexture, fboUV).r;
    if (terrainDepth < v_depth) discard;

    // Where the shape is evaluated. In full pixel snap that is the centre of
    // the terrain pixel this fragment falls in, so the particle is drawn in
    // whole terrain pixels: every fragment of a block gives the same answer.
    vec2 samplePx = gl_FragCoord.xy;
    if (v_look.z > 1.5) {
        vec2 texel = (floor(fboUV * u_fboSize) + 0.5) / u_fboSize;
        samplePx = (texel - u_fboUvOffset) / u_fboUvScale * u_screenSize;
    }

    // Into the quad's own space, -0.5..0.5, undoing its rotation.
    vec2 d = samplePx - v_quad.xy;
    vec2 local = vec2(d.x * v_rotation.x + d.y * v_rotation.y,
                      -d.x * v_rotation.y + d.y * v_rotation.x) / v_quad.zw;

    float alpha = v_color.a;
    vec3 rgb = v_color.rgb;
    if (v_frame.z > v_frame.x) {
        // A frame of a texture map, tinted. Image rows run downward.
        if (max(abs(local.x), abs(local.y)) > 0.5) discard;
        vec4 texel = texture(u_particleAtlas,
            mix(v_frame.xy, v_frame.zw, vec2(local.x + 0.5, 0.5 - local.y)));
        rgb *= texel.rgb;
        alpha *= texel.a;
    } else if (v_look.x < SHAPE_DISC - 0.5) {
        // Square
        if (max(abs(local.x), abs(local.y)) > 0.5) discard;
    } else {
        float r = length(local) * 2.0;   // 0 at the centre, 1 at the rim
        if (r > 1.0) discard;
        if (v_look.x > SHAPE_SOFT_DISC - 0.5) alpha *= 1.0 - r * r;
    }
    // Soft particles: fade out over the last stretch before the terrain
    // behind, so a puff sinks into a wall instead of being cut by it.
    if (v_look.w > 0.0) alpha *= clamp((terrainDepth - v_depth) / v_look.w, 0.0, 1.0);
    if (alpha <= 0.0) discard;

    // Premultiplied, so one blend function (ONE, ONE_MINUS_SRC_ALPHA) serves
    // both modes: an additive particle adds its colour and covers nothing.
    fragColor = vec4(rgb * alpha, alpha * (1.0 - v_look.y));
}
