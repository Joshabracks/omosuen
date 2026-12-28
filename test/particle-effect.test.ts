/**
 * Particle effect definitions (src/component/particle-manager/effect.ts) and
 * the shader-chunk composer (src/component/camera/shader/compose-shader.ts).
 *
 * `normalizeEffect` is the single statement of an effect's defaults, and its
 * packed row is what particle.vert reads, so both are pinned here: the
 * defaults, the unit conversions (degrees to radians), the baked curves --
 * including `colorSteps`, which must come out as flat steps -- and the packed
 * layout, replayed at the offsets the shader uses.
 *
 * Run: npx tsx test/particle-effect.test.ts
 */

import {
  EFFECT_FOG_CODE,
  EFFECT_OFFSET_COLOR_LUT,
  EFFECT_OFFSET_FLAGS,
  EFFECT_OFFSET_FRAME,
  EFFECT_OFFSET_FRAME_RECTS,
  EFFECT_OFFSET_GRAVITY_DRAG,
  EFFECT_OFFSET_LOOK,
  EFFECT_OFFSET_MODES,
  EFFECT_OFFSET_SIZE_LUT,
  EFFECT_OFFSET_WIND_TURBULENCE,
  EFFECT_SHAPE_CODE,
  EFFECT_SNAP_CODE,
  PARTICLE_EFFECT_FLOATS,
  PARTICLE_EFFECT_TEXELS,
  PARTICLE_LUT_SAMPLES,
  PARTICLE_MAX_FRAMES,
  normalizeEffect,
  packEffect,
  parseColor,
  registerParticleEffect,
  registeredParticleEffect,
  sampleColorLut,
  sampleSizeLut,
  unregisterParticleEffect,
} from '../src/component/particle-manager/effect';
import { emitterReach } from '../src/component/particle-manager/motion';
import { particlePresets } from '../src/component/particle-manager/presets';
import { composeShader } from '../src/component/camera/shader/compose-shader';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed++;
    console.log(`  PASS  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL  ${label}${detail ? ` -- ${detail}` : ''}`);
  }
}

function near(a: number, b: number, eps = 1e-5): boolean {
  return Math.abs(a - b) <= eps;
}

/** Normalizes while collecting warnings, so the console stays quiet. */
function quiet(
  definition: Parameters<typeof normalizeEffect>[0],
): { effect: ReturnType<typeof normalizeEffect>; warnings: string[] } {
  const warnings: string[] = [];
  const effect = normalizeEffect(definition, 'test', (m) => warnings.push(m));
  return { effect, warnings };
}

// ---------------------------------------------------------------------------
console.log('\nDefaults');
{
  const { effect, warnings } = quiet({});
  check('no warnings for an empty definition', warnings.length === 0);
  check('shape defaults to soft-disc', effect.shape === 'soft-disc');
  check('blend defaults to alpha', effect.blend === 'alpha');
  check('layer defaults to overlay', effect.layer === 'overlay');
  check('pixelSnap defaults to full', effect.pixelSnap === 'full');
  check('fog defaults to emitter', effect.fog === 'emitter');
  check('unlit by default', effect.lit === false);
  check(
    'lifetime defaults to 1000 ms',
    effect.lifetimeMin === 1000 && effect.lifetimeMax === 1000,
  );
  check('rate defaults to 10 per second', effect.rate === 10);
  check(
    'direction defaults to straight up',
    effect.direction.x === 0 && effect.direction.y === 1 && effect.direction.z === 0,
  );
  check('default colour is opaque white', effect.colorLut[0] === 1 && effect.colorLut[3] === 1);
  check(
    'default cap covers rate x lifetime',
    effect.maxParticles >= 10,
    `maxParticles ${effect.maxParticles}`,
  );
}

// ---------------------------------------------------------------------------
console.log('\nUnits and ranges');
{
  const { effect } = quiet({
    lifetime: [900, 400],
    rotation: [0, 180],
    spin: 90,
    velocity: { direction: [0, 0, 5], spread: 400, speed: [20, 45] },
    forces: { gravity: { x: 0, y: -30, z: 0 }, drag: 1.5 },
  });
  check(
    'a reversed range is put in order',
    effect.lifetimeMin === 400 && effect.lifetimeMax === 900,
  );
  check('rotation is converted to radians', near(effect.rotationMax, Math.PI));
  check(
    'spin is converted to radians per second',
    near(effect.spinMin, Math.PI / 2) && near(effect.spinMax, Math.PI / 2),
  );
  check(
    'direction is normalized',
    near(effect.direction.z, 1) && near(effect.direction.x, 0),
  );
  check('spread is clamped to 180', effect.spread === 180);
  check('speed range is kept', effect.speedMin === 20 && effect.speedMax === 45);
  check('gravity accepts an {x,y,z} object', effect.gravity.y === -30);
  check('drag is kept', effect.drag === 1.5);
}

// ---------------------------------------------------------------------------
console.log('\nValidation');
{
  const short = quiet({ lifetime: 0.5 });
  check(
    'a sub-20 ms lifetime warns that the unit is milliseconds',
    short.warnings.some((w) => w.includes('MILLISECONDS')),
  );
  const zero = quiet({ lifetime: 0 });
  check(
    'a zero lifetime falls back to 1000 ms',
    zero.effect.lifetimeMax === 1000 && zero.warnings.length === 1,
  );
  const wind = quiet({ forces: { wind: [10, 0, 0] } });
  check(
    'wind without drag warns',
    wind.warnings.some((w) => w.includes('drag')),
  );
  const windOk = quiet({ forces: { wind: [10, 0, 0], drag: 1 } });
  check('wind with drag does not warn', windOk.warnings.length === 0);
  const bad = quiet({
    blend: 'screen' as unknown as 'alpha',
    color: 'not-a-colour',
  });
  check('an unknown enum value falls back', bad.effect.blend === 'alpha');
  check('a bad colour falls back to white', bad.effect.colorLut[1] === 1);
  check('both are reported', bad.warnings.length === 2);
  const garbage = quiet(null as unknown as object);
  check('a non-object definition yields the defaults', garbage.effect.rate === 10);
}

// ---------------------------------------------------------------------------
console.log('\nColours');
{
  const a = parseColor('#f80');
  check(
    '#rgb expands',
    !!a && near(a[0], 1) && near(a[1], 0x88 / 255) && near(a[2], 0),
  );
  const b = parseColor('#5a1400');
  check('#rrggbb parses', !!b && near(b[0], 0x5a / 255) && near(b[1], 0x14 / 255));
  const c = parseColor([2, 0.5, -1]);
  check('a tuple is clamped to 0-1', !!c && c[0] === 1 && c[1] === 0.5 && c[2] === 0);
  check('garbage is rejected', parseColor('#12') === null && parseColor(7) === null);
}

// ---------------------------------------------------------------------------
console.log('\nBaked curves');
{
  const { effect } = quiet({
    size: [
      [0, 6],
      [1, 0],
    ],
    sizeVariation: [0.5, 2],
    color: [
      [0, '#ffffff'],
      [1, '#000000'],
    ],
    opacity: [
      [0, 1],
      [0.5, 1],
      [1, 0],
    ],
  });
  check('size starts at the first key', near(effect.sizeLut[0], 6));
  check('size ends at the last key', near(effect.sizeLut[PARTICLE_LUT_SAMPLES - 1], 0));
  check('size is linear between keys', near(sampleSizeLut(effect, 0.5), 3, 1e-4));
  check('maxSize includes the size variation', near(effect.maxSize, 12));

  const rgba = [0, 0, 0, 0];
  sampleColorLut(effect, 0.5, rgba);
  check('colour is linear between keys', near(rgba[0], 0.5, 1e-4));
  sampleColorLut(effect, 0.25, rgba);
  check('opacity holds before its second key', near(rgba[3], 1, 0.02));
  sampleColorLut(effect, 1, rgba);
  check('opacity reaches its last key', near(rgba[3], 0));
  sampleColorLut(effect, 5, rgba);
  check('life past 1 clamps', near(rgba[0], 0) && near(rgba[3], 0));
}
{
  const { effect } = quiet({
    color: [
      [0, '#ffffff'],
      [1, '#000000'],
    ],
    colorSteps: 4,
  });
  const distinct = new Set<number>();
  for (let i = 0; i < PARTICLE_LUT_SAMPLES; i++) {
    distinct.add(Math.round(effect.colorLut[i * 4] * 1000));
  }
  check(
    'colorSteps: 4 bakes exactly four flat colours',
    distinct.size === 4,
    `${distinct.size} distinct`,
  );
  check(
    'the steps span the whole gradient',
    distinct.has(1000) && distinct.has(0),
  );
  const rgba = [0, 0, 0, 0];
  let offStep = 0;
  for (let i = 0; i <= 200; i++) {
    sampleColorLut(effect, i / 200, rgba);
    if (!distinct.has(Math.round(rgba[0] * 1000))) offStep++;
  }
  check(
    'a stepped gradient is never interpolated on lookup',
    offStep === 0,
    `${offStep} in-between values`,
  );
}

// ---------------------------------------------------------------------------
console.log('\nPacked row');
{
  check('a row is 48 texels', PARTICLE_EFFECT_TEXELS === 48);
  const { effect } = quiet({
    look: { shape: 'disc' },
    blend: 'additive',
    pixelSnap: 'position',
    fog: 'particle',
    lit: true,
    killOnSolid: true,
    colorSteps: 3,
    forces: { gravity: [1, 2, 3], drag: 4, wind: [5, 6, 7], turbulence: 8 },
    size: 9,
  });
  const out = new Float32Array(PARTICLE_EFFECT_FLOATS * 2).fill(99);
  packEffect(effect, out, PARTICLE_EFFECT_FLOATS);
  const o = PARTICLE_EFFECT_FLOATS;
  check('packing leaves the neighbouring row alone', out[o - 1] === 99);
  check(
    'gravity and drag',
    out[o + EFFECT_OFFSET_GRAVITY_DRAG] === 1 &&
      out[o + EFFECT_OFFSET_GRAVITY_DRAG + 2] === 3 &&
      out[o + EFFECT_OFFSET_GRAVITY_DRAG + 3] === 4,
  );
  check(
    'wind and turbulence',
    out[o + EFFECT_OFFSET_WIND_TURBULENCE] === 5 &&
      out[o + EFFECT_OFFSET_WIND_TURBULENCE + 3] === 8,
  );
  check(
    'shape and blend',
    out[o + EFFECT_OFFSET_LOOK + 2] === EFFECT_SHAPE_CODE.disc &&
      out[o + EFFECT_OFFSET_LOOK + 3] === 1,
  );
  check(
    'snap, fog, lit, kill-on-solid',
    out[o + EFFECT_OFFSET_MODES] === EFFECT_SNAP_CODE.position &&
      out[o + EFFECT_OFFSET_MODES + 1] === EFFECT_FOG_CODE.particle &&
      out[o + EFFECT_OFFSET_MODES + 2] === 1 &&
      out[o + EFFECT_OFFSET_MODES + 3] === 1,
  );
  check('stepped colour sets the nearest-lookup flag', out[o + EFFECT_OFFSET_FLAGS] === 1);
  check(
    'the colour table starts at texel 8',
    EFFECT_OFFSET_COLOR_LUT === 32 && out[o + EFFECT_OFFSET_COLOR_LUT + 3] === 1,
  );
  check(
    'the size table starts at texel 24',
    EFFECT_OFFSET_SIZE_LUT === 96 &&
      out[o + EFFECT_OFFSET_SIZE_LUT] === 9 &&
      out[o + EFFECT_OFFSET_SIZE_LUT + PARTICLE_LUT_SAMPLES - 1] === 9,
  );
  check(
    'the tables fit inside the row',
    EFFECT_OFFSET_SIZE_LUT + PARTICLE_LUT_SAMPLES <= PARTICLE_EFFECT_FLOATS,
  );
}

// ---------------------------------------------------------------------------
console.log('\nRegistry');
{
  const first = registerParticleEffect('test-sparks', { rate: 5 });
  check('a registered effect is found', registeredParticleEffect('test-sparks') === first);
  const second = registerParticleEffect('test-sparks', { rate: 7 });
  check(
    're-registering replaces it',
    registeredParticleEffect('test-sparks') === second && second.rate === 7,
  );
  check('unregistering removes it', unregisterParticleEffect('test-sparks'));
  check('and it is gone', registeredParticleEffect('test-sparks') === undefined);
}

// ---------------------------------------------------------------------------
console.log('\nTextured look');
{
  const plain = quiet({});
  check(
    'no texture by default, one frame, played over life',
    plain.effect.texture === null &&
      plain.effect.frames.length === 1 &&
      plain.effect.frames[0] === 0 &&
      plain.effect.frameRate === 0,
  );
  const one = quiet({ look: { texture: 'fx', frames: 7 } });
  check(
    'a single frame index',
    one.effect.texture === 'fx' && one.effect.frames.join() === '7' && one.warnings.length === 0,
  );
  const book = quiet({ look: { texture: 'fx', frames: [3, 4, 5], fps: 12 } });
  check(
    'a flipbook keeps its order and speed',
    book.effect.frames.join() === '3,4,5' && book.effect.frameRate === 12,
  );
  const long = quiet({
    look: { texture: 'fx', frames: Array.from({ length: 20 }, (_, i) => i) },
  });
  check(
    'more than 16 frames is cut to 16, with a warning',
    long.effect.frames.length === PARTICLE_MAX_FRAMES && long.warnings.length === 1,
  );
  const bad = quiet({ look: { texture: 'fx', frames: [-1, NaN] as number[] } });
  check('unusable frame indices fall back to frame 0', bad.effect.frames.join() === '0');

  const row = new Float32Array(PARTICLE_EFFECT_FLOATS);
  row.fill(9);
  packEffect(book.effect, row, 0);
  check(
    'packing leaves the frame count and rects to the renderer (zero)',
    row[EFFECT_OFFSET_FRAME] === 0 && row[EFFECT_OFFSET_FRAME_RECTS] === 0,
  );
}

// ---------------------------------------------------------------------------
console.log('\nPresets');
{
  const names = Object.keys(particlePresets);
  check(
    'the six presets exist',
    ['fire', 'smoke', 'sparks', 'dust', 'rain', 'snow'].every((n) => names.includes(n)),
  );
  let clean = true;
  for (const name of names) {
    const { warnings } = quiet(particlePresets[name as keyof typeof particlePresets]);
    if (warnings.length > 0) {
      clean = false;
      console.log(`        ${name}: ${warnings.join('; ')}`);
    }
  }
  check('every preset normalizes without a warning', clean);
  check('presets are frozen', Object.isFrozen(particlePresets.fire) && Object.isFrozen(particlePresets.fire.look));
  const rain = quiet(particlePresets.rain).effect;
  check(
    'rain follows the camera and stops at solid cells',
    rain.spawnShape === 'camera-volume' && rain.killOnSolid && emitterReach(rain) === Infinity,
  );
}

// ---------------------------------------------------------------------------
console.log('\nShader chunks');
{
  const source = '#version 300 es\n  #include "a"\nvoid main() {}\n#include "b"\n';
  const out = composeShader(source, { a: 'float a;', b: 'float b;' });
  check(
    'each include line is replaced by its chunk',
    out === '#version 300 es\nfloat a;\nvoid main() {}\nfloat b;\n',
    JSON.stringify(out),
  );
  check(
    'source without includes is returned unchanged',
    composeShader('void main() {}', {}) === 'void main() {}',
  );
  check(
    'an include inside a line comment is left alone',
    composeShader('// see #include "a"\n', { a: 'X' }) === '// see #include "a"\n',
  );
  let threw = false;
  try {
    composeShader('#include "missing"\n', { a: '' });
  } catch {
    threw = true;
  }
  check('an unknown chunk throws', threw);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
