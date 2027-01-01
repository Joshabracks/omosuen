/**
 * Whether a texture map has partly transparent texels.
 *
 * The sprite pass draws a sprite with the depth buffer doing the ordering only
 * when every fragment it can produce is either fully opaque or discarded; a
 * partly transparent one must be blended in depth order instead. Whether a
 * sprite's image allows that is a property of its pixels, found here once per
 * texture map when the atlas manager first sees its source image.
 *
 * A leaf module: it touches the DOM canvas only, so the pixel test itself
 * (`framesHavePartialAlpha`) runs under bare `tsx`.
 */

/** A frame rectangle in source-image pixels. */
export interface AlphaScanRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Alpha at or below this is discarded by the sprite shader (`albedo.a < 0.01`,
 * i.e. 0, 1 and 2 of 255), so it never reaches the blend.
 */
const DISCARD_MAX_ALPHA = 2;

/**
 * True when any texel inside `rects` has an alpha that is neither discarded
 * nor fully opaque. `data` is RGBA8, `width` texels per row. A rectangle is
 * clipped to the image.
 */
export function framesHavePartialAlpha(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  rects: AlphaScanRect[],
): boolean {
  for (let r = 0; r < rects.length; r++) {
    const rect = rects[r];
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(width, Math.ceil(rect.x + rect.width));
    const y1 = Math.min(height, Math.ceil(rect.y + rect.height));
    for (let y = y0; y < y1; y++) {
      let i = (y * width + x0) * 4 + 3;
      for (let x = x0; x < x1; x++, i += 4) {
        const a = data[i];
        if (a > DISCARD_MAX_ALPHA && a < 255) return true;
      }
    }
  }
  return false;
}

// The last image read back. Texture maps that share one source image (several
// maps over one sheet) are compiled back to back, so one entry saves the
// repeated readback without holding more than one image's pixels.
let lastImage: CanvasImageSource | null = null;
let lastPixels: Uint8ClampedArray | null = null;
let lastWidth = 0;
let lastHeight = 0;

/**
 * Scans `rects` of `image`. Returns true when it has partly transparent
 * texels AND when the answer cannot be found (no canvas, a tainted image, a
 * zero-sized source): treating an image as translucent is always correct, only
 * slower.
 */
export function imageHasPartialAlpha(
  image: CanvasImageSource,
  width: number,
  height: number,
  rects: AlphaScanRect[],
): boolean {
  if (width <= 0 || height <= 0) return true;
  if (typeof document === 'undefined') return true;
  try {
    if (lastImage !== image || !lastPixels) {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return true;
      ctx.drawImage(image, 0, 0);
      lastPixels = ctx.getImageData(0, 0, width, height).data;
      lastImage = image;
      lastWidth = width;
      lastHeight = height;
    }
    return framesHavePartialAlpha(lastPixels, lastWidth, lastHeight, rects);
  } catch {
    return true;
  }
}

/** Drops the cached readback (call when a compile finishes). */
export function releaseAlphaScan(): void {
  lastImage = null;
  lastPixels = null;
}
