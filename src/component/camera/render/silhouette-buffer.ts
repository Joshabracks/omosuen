/**
 * The silhouette buffer: what lets a SPRITE reveal the silhouette of a sprite
 * behind it, the way terrain always has.
 *
 * Behind terrain the shader can decide on the spot -- the cell pass's depth
 * is a texture it samples. Behind another sprite it cannot: sprites are
 * ordered against each other by a depth BUFFER, and by the time the nearer
 * one is drawn the one behind it is gone. So the order is turned round. The
 * scene's `showSilhouette` sprites are drawn first, flat, into this buffer:
 *
 *   colour  the sprite's `silhouetteColor`, alpha scaled by how present the
 *           sprite is (opacity, fog)
 *   depth   its one per-quad depth, nearest sprite winning
 *
 * and a sprite marked `occludesSilhouettes` reads the buffer at each of its
 * own fragments in the main pass: where the buffer's depth is BEHIND the
 * fragment, it blends the buffer's colour over itself. Everything else about
 * sprite ordering is untouched -- whatever is drawn in front of the occluder
 * afterwards covers the silhouette with it, and an occluder hidden by terrain
 * shows nothing, since its fragments are not drawn.
 *
 * The buffer costs the unified program no sampler: in sprite mode the two
 * decal samplers are idle, so the pass binds the buffer's colour where the
 * decal atlas goes (unit 11) and its depth where the decal data goes
 * (unit 10). It is built only on a frame that draws at least one occluder
 * and one silhouette sprite, and allocated on the first such frame.
 *
 * Known limit: one silhouette per pixel, the nearest. Where a silhouette
 * sprite that is itself an occluder stands in front of another, the one
 * behind is not shown through it.
 */
import type { CameraT } from '../data';

/** Units the sprite pass binds the buffer on: the decal samplers' own. */
export const UNIT_SILHOUETTE_DEPTH = 10;
export const UNIT_SILHOUETTE_COLOR = 11;

export interface SilhouetteTarget {
  framebuffer: WebGLFramebuffer;
  color: WebGLTexture;
  depth: WebGLTexture;
}

const target: SilhouetteTarget = {
  framebuffer: null as unknown as WebGLFramebuffer,
  color: null as unknown as WebGLTexture,
  depth: null as unknown as WebGLTexture,
};

/**
 * The camera's silhouette buffer at `width` x `height`, created or resized
 * as needed. Null if it cannot be built. Leaves the framebuffer binding and
 * the two silhouette units changed; the caller sets both afterwards anyway.
 * The returned object is shared scratch, valid until the next call.
 */
export function ensureSilhouetteTarget(
  gl: WebGL2RenderingContext,
  camera: CameraT,
  width: number,
  height: number,
): SilhouetteTarget | null {
  const res = camera.glResources;
  const size = res.silhouetteSize;
  if (
    !res.silhouetteFramebuffer ||
    !res.silhouetteColorTexture ||
    !res.silhouetteDepthTexture ||
    !size ||
    size.width !== width ||
    size.height !== height
  ) {
    const color = res.silhouetteColorTexture ?? gl.createTexture();
    const depth = res.silhouetteDepthTexture ?? gl.createTexture();
    const framebuffer = res.silhouetteFramebuffer ?? gl.createFramebuffer();
    if (!color || !depth || !framebuffer) return null;

    gl.activeTexture(gl.TEXTURE0 + UNIT_SILHOUETTE_COLOR);
    gl.bindTexture(gl.TEXTURE_2D, color);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      width,
      height,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null,
    );
    setNearestClamp(gl);

    // A depth TEXTURE, not a renderbuffer: the occluders sample it.
    gl.activeTexture(gl.TEXTURE0 + UNIT_SILHOUETTE_DEPTH);
    gl.bindTexture(gl.TEXTURE_2D, depth);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.DEPTH_COMPONENT24,
      width,
      height,
      0,
      gl.DEPTH_COMPONENT,
      gl.UNSIGNED_INT,
      null,
    );
    setNearestClamp(gl);

    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      color,
      0,
    );
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.DEPTH_ATTACHMENT,
      gl.TEXTURE_2D,
      depth,
      0,
    );
    // The unified program also writes the id and aux outputs; with no
    // attachment there they are simply dropped.
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    res.silhouetteColorTexture = color;
    res.silhouetteDepthTexture = depth;
    res.silhouetteFramebuffer = framebuffer;
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      console.error(
        `[camera] Camera '${camera.name}' silhouette buffer is not complete ` +
          `(status 0x${status.toString(16)})`,
      );
      res.silhouetteSize = null;
      return null;
    }
    res.silhouetteSize = { width, height };
  }
  target.framebuffer = res.silhouetteFramebuffer;
  target.color = res.silhouetteColorTexture;
  target.depth = res.silhouetteDepthTexture;
  return target;
}

function setNearestClamp(gl: WebGL2RenderingContext): void {
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}
