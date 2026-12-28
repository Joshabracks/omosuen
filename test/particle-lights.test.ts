/**
 * Lighting for `lit: true` particle effects
 * (src/component/particle-manager/lights.ts, records.ts).
 *
 * A lit particle is shaded by a base light plus the four positional lights
 * picked for its emitter. The pick is checked against a brute-force sort, and
 * the flag that asks the renderer for a pick is checked on bursts and rows.
 *
 * Run: npx tsx test/particle-lights.test.ts
 */

import {
  PARTICLE_LIGHT_FLOATS,
  addBaseLight,
  addDirectionalLight,
  addPositionalLight,
  createParticleLightTable,
  particleLightAt,
  pickParticleLights,
  resetParticleLightTable,
} from '../src/component/particle-manager/lights';
import {
  EMITTER_FLAG_FOG,
  EMITTER_FLAG_LIT,
  EMITTER_OFFSET_FLAGS,
  EMITTER_OFFSET_LIGHTS,
  MANAGER_EMITTER_INDEX,
  PARTICLE_EMITTER_FLOATS,
  allocateEmitter,
  burstParticles,
  createParticleSet,
  setEmitterLit,
  setLocalEffect,
} from '../src/component/particle-manager/records';
import { RECORD_OFFSET_EMITTER } from '../src/component/particle-manager/pool';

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

function near(a: number, b: number, eps = 1e-6): boolean {
  return Math.abs(a - b) <= eps;
}

// ---------------------------------------------------------------------------
console.log('\nBase light');
{
  const table = createParticleLightTable();
  resetParticleLightTable(table);
  addBaseLight(table, 0.2, 0.3, 0.4);
  addDirectionalLight(table, 0, -2, 0, 1, 0.5, 0.25); // straight down
  check(
    'ambient plus a light straight down adds in full',
    near(table.base[0], 1.2) && near(table.base[1], 0.8) && near(table.base[2], 0.65),
  );
  addDirectionalLight(table, 0, 1, 0, 1, 1, 1); // shining upward
  check('a light from below adds nothing', near(table.base[0], 1.2));
  addDirectionalLight(table, 1, -1, 0, 1, 1, 1); // 45 degrees
  check('a slanted light adds its level-ground share', near(table.base[0], 1.2 + Math.SQRT1_2));
  addDirectionalLight(table, 0, 0, 0, 1, 1, 1);
  check('a zero direction is ignored', near(table.base[0], 1.2 + Math.SQRT1_2));
  resetParticleLightTable(table);
  check('reset clears it', table.base[0] === 0 && table.count === 0);
}

// ---------------------------------------------------------------------------
console.log('\nNearest-light pick');
{
  const table = createParticleLightTable();
  resetParticleLightTable(table);
  // A pseudo-random field of lights, more than the starting capacity.
  let state = 12345;
  const rnd = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  for (let i = 0; i < 40; i++) {
    addPositionalLight(
      table,
      rnd() * 400, rnd() * 50, rnd() * 400,
      20 + rnd() * 80, rnd(),
      1, 1, 1,
    );
  }
  addPositionalLight(table, 0, 0, 0, 0, 0.5, 1, 1, 1);
  check('the table grows, and a zero-radius light is dropped', table.count === 40);

  const out = new Float32Array(8);
  let agree = true;
  for (let trial = 0; trial < 50; trial++) {
    const x = rnd() * 400;
    const y = rnd() * 50;
    const z = rnd() * 400;
    pickParticleLights(table, x, y, z, out, 2);
    const order = Array.from({ length: table.count }, (_, i) => i)
      .map((i) => {
        const o = i * PARTICLE_LIGHT_FLOATS;
        const d = table.data;
        return { i, gap: Math.hypot(d[o] - x, d[o + 1] - y, d[o + 2] - z) - d[o + 3] };
      })
      .sort((a, b) => a.gap - b.gap);
    for (let k = 0; k < 4; k++) if (out[2 + k] !== order[k].i) agree = false;
  }
  check('picks the four nearest lit spheres, nearest first', agree);

  resetParticleLightTable(table);
  addPositionalLight(table, 10, 0, 0, 50, 0.5, 1, 0, 0);
  pickParticleLights(table, 0, 0, 0, out, 0);
  check(
    'fewer than four lights pads with -1',
    out[0] === 0 && out[1] === -1 && out[2] === -1 && out[3] === -1,
  );
  resetParticleLightTable(table);
  pickParticleLights(table, 0, 0, 0, out, 0);
  check('no lights at all gives four -1', out[0] === -1 && out[3] === -1);
}

// ---------------------------------------------------------------------------
console.log('\nShading');
{
  const table = createParticleLightTable();
  resetParticleLightTable(table);
  addBaseLight(table, 0.1, 0.1, 0.1);
  addPositionalLight(table, 0, 0, 0, 100, 0.5, 1, 0.5, 0);
  const indices = [0, -1, -1, -1];
  const inside = particleLightAt(table, indices, 0, 30, 0, 0);
  check('full strength inside the hard core', near(inside[0], 1.1) && near(inside[1], 0.6));
  const mid = particleLightAt(table, indices, 0, 75, 0, 0);
  check('half strength halfway through the falloff', near(mid[0], 0.6));
  const outside = particleLightAt(table, indices, 0, 100, 0, 0);
  check('only the base light at the radius and beyond', near(outside[0], 0.1) && near(outside[2], 0.1));
  const none = particleLightAt(table, [-1, -1, -1, -1], 0, 0, 0, 0);
  check('no picked light: base only', near(none[0], 0.1));
}

// ---------------------------------------------------------------------------
console.log('\nLit rows');
{
  const set = createParticleSet({ maxParticles: 200 });
  setLocalEffect(set, 'plain', { lifetime: 300, fog: 'ignore' });
  setLocalEffect(set, 'lit', { lifetime: 300, fog: 'ignore', lit: true });
  setLocalEffect(set, 'lit-fogged', { lifetime: 300, lit: true });

  burstParticles(set, 'plain', { position: { x: 0, y: 0, z: 0 }, count: 1 });
  check(
    'an unlit, fog-ignoring burst stays on the manager row',
    set.pool.data[RECORD_OFFSET_EMITTER] === MANAGER_EMITTER_INDEX,
  );
  burstParticles(set, 'lit', { position: { x: 0, y: 0, z: 0 }, count: 1 });
  const row = set.pool.data[3 * 4 + RECORD_OFFSET_EMITTER];
  const flags = set.emitterData[row * PARTICLE_EMITTER_FLOATS + EMITTER_OFFSET_FLAGS];
  check(
    'a lit burst gets a row of its own, flagged lit and not fog',
    row !== MANAGER_EMITTER_INDEX &&
      (flags & EMITTER_FLAG_LIT) !== 0 &&
      (flags & EMITTER_FLAG_FOG) === 0,
  );
  burstParticles(set, 'lit-fogged', { position: { x: 0, y: 0, z: 0 }, count: 1 });
  const row2 = set.pool.data[2 * 3 * 4 + RECORD_OFFSET_EMITTER];
  const flags2 = set.emitterData[row2 * PARTICLE_EMITTER_FLOATS + EMITTER_OFFSET_FLAGS];
  check(
    'a lit, fog-tracked burst carries both flags',
    (flags2 & EMITTER_FLAG_LIT) !== 0 && (flags2 & EMITTER_FLAG_FOG) !== 0,
  );

  const e = allocateEmitter(set);
  const o = e * PARTICLE_EMITTER_FLOATS;
  check('a new row has no lights', set.emitterData[o + EMITTER_OFFSET_LIGHTS] === -1);
  setEmitterLit(set, e, true);
  set.emitterData[o + EMITTER_OFFSET_LIGHTS] = 5;
  setEmitterLit(set, e, false);
  check(
    'turning lit off clears the flag and the picked lights',
    (set.emitterData[o + EMITTER_OFFSET_FLAGS] & EMITTER_FLAG_LIT) === 0 &&
      set.emitterData[o + EMITTER_OFFSET_LIGHTS] === -1,
  );
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
