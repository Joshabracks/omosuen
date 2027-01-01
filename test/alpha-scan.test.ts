/**
 * Whether a texture map's frames have partly transparent texels
 * (src/component/texture-map/alpha-scan.ts), and whether a palette remap can
 * produce one (src/component/sprite/palette.ts).
 *
 * The sprite pass lets the depth buffer order a sprite only when every
 * fragment it can produce is fully opaque or discarded. A wrong "no partial
 * alpha" here is a sprite that writes depth through a see-through texel, so
 * the boundaries matter: alpha 0, 1 and 2 are discarded by the shader
 * (`albedo.a < 0.01`), 255 is opaque, everything between blends.
 *
 * Run: npx tsx test/alpha-scan.test.ts
 */

import {
  framesHavePartialAlpha,
  imageHasPartialAlpha,
} from '../src/component/texture-map/alpha-scan';
import { packPaletteRemap } from '../src/component/sprite/palette';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.error(`  ✗ ${label}${detail ? ` -- ${detail}` : ''}`);
  }
}

const W = 8;
const H = 4;

/** An image of opaque texels, with the listed [x, y, alpha] overrides. */
function image(overrides: [number, number, number][]): Uint8ClampedArray {
  const data = new Uint8ClampedArray(W * H * 4).fill(255);
  for (const [x, y, a] of overrides) data[(y * W + x) * 4 + 3] = a;
  return data;
}

const whole = [{ x: 0, y: 0, width: W, height: H }];

console.log('texel alpha');
check('all opaque: no partial alpha', !framesHavePartialAlpha(image([]), W, H, whole));
check('alpha 0 is a cut-out, not partial', !framesHavePartialAlpha(image([[1, 1, 0]]), W, H, whole));
check('alpha 1 and 2 are discarded by the shader', !framesHavePartialAlpha(image([[1, 1, 1], [2, 1, 2]]), W, H, whole));
check('alpha 3 blends', framesHavePartialAlpha(image([[1, 1, 3]]), W, H, whole));
check('alpha 128 blends', framesHavePartialAlpha(image([[7, 3, 128]]), W, H, whole));
check('alpha 254 blends', framesHavePartialAlpha(image([[0, 0, 254]]), W, H, whole));

console.log('frame rectangles');
const oneSoft = image([[6, 2, 100]]);
check('a soft texel outside every frame is ignored', !framesHavePartialAlpha(oneSoft, W, H, [{ x: 0, y: 0, width: 4, height: 4 }]));
check('a soft texel inside the second frame is found', framesHavePartialAlpha(oneSoft, W, H, [
  { x: 0, y: 0, width: 4, height: 4 },
  { x: 4, y: 0, width: 4, height: 4 },
]));
check('the last column and row of a frame are scanned', framesHavePartialAlpha(image([[3, 3, 100]]), W, H, [{ x: 0, y: 0, width: 4, height: 4 }]));
check('the texel just past a frame is not', !framesHavePartialAlpha(image([[4, 3, 100]]), W, H, [{ x: 0, y: 0, width: 4, height: 4 }]));
check('a frame larger than the image is clipped', framesHavePartialAlpha(oneSoft, W, H, [{ x: -5, y: -5, width: 100, height: 100 }]));
check('no frames: nothing to find', !framesHavePartialAlpha(oneSoft, W, H, []));

console.log('unknown answers count as translucent');
const nothing = {} as CanvasImageSource;
check('a zero-sized image', imageHasPartialAlpha(nothing, 0, 0, whole));
check('no DOM to read the image back with', imageHasPartialAlpha(nothing, W, H, whole));

console.log('palette remaps');
const from: [number, number, number] = [10, 20, 30];
const to: [number, number, number] = [1, 2, 3];
check('a colour-only remap stays opaque', !packPaletteRemap([{ from, to }]).translucent);
check('alpha 255 stays opaque', !packPaletteRemap([{ from, to, alpha: 255 }]).translucent);
check('alpha 0 is a cut-out, not partial', !packPaletteRemap([{ from, alpha: 0 }]).translucent);
check('alpha 128 is translucent', packPaletteRemap([{ from, to, alpha: 128 }]).translucent);
check('one translucent entry among opaque ones', packPaletteRemap([{ from, to }, { from: to, alpha: 40 }]).translucent);

console.log(`\nalpha-scan: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
