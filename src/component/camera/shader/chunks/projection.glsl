// ---------------------------------------------------------------------------
// Shared axonometric projection + depth.
//
// Included by every vertex shader that places world-space geometry in the
// camera's frame (unified.vert, particle.vert). The depth these functions
// produce is what the cell pass writes to the depth buffer and what every
// later pass compares against, so there must be exactly one statement of it:
// a second copy that drifts shows up as geometry wrongly hidden by (or drawn
// through) terrain.
//
// The uniforms are declared here so an including shader cannot declare one
// with a different precision.
// ---------------------------------------------------------------------------

uniform vec2 u_viewportSize;
uniform vec2 u_cameraPosition;
uniform float u_zoom;
uniform mediump float u_axonometricAngle;
uniform mediump float u_orbitYaw;
uniform vec3 u_cellSize;
    // Size of the currently-resident cell-map window, and the window's
    // world-space origin offset (window origin * chunkSize * cellSize).
    // Used by the depth normalization below for EVERY pass: cells set these
    // from the cell-map's actual window each frame (render-cell-maps.ts);
    // the sprite pass sets u_windowSize from the scene's max map bounds
    // (falling back to a default when there are no cell-maps) and
    // u_worldOffset from the first cell-map's window (render-sprites.ts).
    // Leaving either unset zero-initializes it, which sends maxRawDepth to 0
    // and every vertex's clip-space depth to +/-Infinity -- silently clipping
    // all geometry in that pass.
uniform vec3 u_windowSize;
uniform vec3 u_worldOffset;

const float ISO_H = 0.8660254; // cos(30deg) — constant horizontal spread

// Everything about the projection that is constant across a draw.
struct AxoFrame {
    float sinA;
    float heightScale;   // cos(a)/cos(30deg)
    float cosYaw;
    float sinYaw;
    float rotCenterX;    // window centre, rotated by yaw
    float rotCenterZ;
    float depthBias;
    float maxRawDepth;
};

AxoFrame axoFrame() {
    AxoFrame f;
    float clampedAngle = clamp(u_axonometricAngle, 0.0, 90.0);
    f.sinA = sin(radians(clampedAngle));
    f.heightScale = cos(radians(clampedAngle)) * 1.1547005; // cos(a)/cos(30deg)
    f.cosYaw = cos(radians(u_orbitYaw));
    f.sinYaw = sin(radians(u_orbitYaw));

    // Depth-buffer normalization must stay valid for ANY yaw, and for any
    // window world-position (not just an origin-anchored map). Two distinct
    // quantities, kept separate on purpose:
    //  - windowHalfX/Z: the window's HALF-EXTENT (a magnitude, no offset) --
    //    bounds how far (rx-rotCenterX)/(rz-rotCenterZ) can range, which
    //    depends only on window SIZE, not where it sits in the world.
    //  - windowCenterX/Z: the window's ABSOLUTE world-space center
    //    (u_worldOffset + half-extent) -- what rx/rz (already absolute,
    //    post-u_worldOffset) need to be re-centered against so they land
    //    back in a small bounded range before the yaw-safety argument below
    //    applies. Conflating these two (reusing the half-extent as if it
    //    were the absolute center) only happened to work historically
    //    because the map's origin was always (0,0,0).
    //
    // Once re-centered, rx/rz can go negative under rotation (e.g. yaw=90:
    // rz = -x), which without centering would push rawDepth below 0 — past
    // the far clip plane, silently culling a wedge of the window. Centering
    // on the window's own center and biasing by 2x the (yaw-invariant)
    // half-diagonal keeps rawDepth provably within [0, maxRawDepth] for any
    // yaw AND any window position; at offset=0, yaw=0 this is bit-for-bit
    // the original formula, so today's occlusion ordering is unchanged.
    float windowHalfX = u_windowSize.x * u_cellSize.x * 0.5;
    float windowHalfZ = u_windowSize.z * u_cellSize.z * 0.5;
    float windowCenterX = u_worldOffset.x + windowHalfX;
    float windowCenterZ = u_worldOffset.z + windowHalfZ;
    f.rotCenterX = windowCenterX * f.cosYaw + windowCenterZ * f.sinYaw;
    f.rotCenterZ = -windowCenterX * f.sinYaw + windowCenterZ * f.cosYaw;
    float halfDiag = length(vec2(windowHalfX, windowHalfZ));
    f.depthBias = 2.0 * halfDiag;
    f.maxRawDepth = 4.0 * halfDiag + f.heightScale * u_windowSize.y * u_cellSize.y;
    return f;
}

// World X/Z rotated around +Y by orbit yaw (yaw 0 = identity): (rx, rz).
vec2 axoRotate(AxoFrame f, vec3 worldPos) {
    return vec2(
        worldPos.x * f.cosYaw + worldPos.z * f.sinYaw,
        -worldPos.x * f.sinYaw + worldPos.z * f.cosYaw);
}

// Axonometric projection of a yaw-rotated point at world height `y`, in the
// same 2D space as u_cameraPosition.
vec2 axoProject(AxoFrame f, vec2 r, float y) {
    vec2 isoX = r.x * vec2(ISO_H, f.sinA);
    vec2 isoY = y * vec2(0.0, -f.heightScale);
    vec2 isoZ = r.y * vec2(-ISO_H, f.sinA);
    return isoX + isoY + isoZ;
}

// Clip-space depth: the projection onto the axonometric view direction,
// centered and biased to stay within [0, maxRawDepth] for any yaw (see
// axoFrame). Higher raw depth = closer to the camera = lower depth value.
// `yTerm` is the height contribution (heightScale * worldY for a real point);
// `bias` nudges the result toward the camera in raw-depth units.
float axoClipDepth(AxoFrame f, vec2 r, float yTerm, float bias) {
    float rawDepth = (r.x - f.rotCenterX) + yTerm + (r.y - f.rotCenterZ) + f.depthBias + bias;
    return 1.0 - rawDepth / f.maxRawDepth;
}
