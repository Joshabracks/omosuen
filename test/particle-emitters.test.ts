/**
 * Continuous emitters (src/component/particle-manager/emitters.ts).
 *
 * The rules the rest of the system leans on:
 *
 *  - an emitter spawns `rate` particles per second of ITS OWN time, whatever
 *    the frame length;
 *  - one very long frame (a tab returning from the background) spawns at most
 *    a spawn window's worth;
 *  - a stopped or culled emitter writes no record but its clock still runs;
 *  - a run with a duration finishes exactly once, after its last particle
 *    could have died;
 *  - releasing an emitter leaves its live particles alone and gives its row
 *    back only once they are dead;
 *  - static emitters round-trip as plain records.
 *
 * Run: npx tsx test/particle-emitters.test.ts
 */

import { registerParticleEffect } from '../src/component/particle-manager/effect';
import {
  MAX_SPAWN_WINDOW_MS,
  addStaticEmitter,
  burstFromEmitter,
  createEmitterRuntime,
  getStaticEmitter,
  listStaticEmitters,
  releaseEmitterRuntime,
  removeStaticEmitter,
  restartEmitter,
  setStaticEmitter,
  staticEmitterCount,
  stepEmitter,
  stepStaticEmitters,
} from '../src/component/particle-manager/emitters';
import type { EmitterStep } from '../src/component/particle-manager/emitters';
import {
  PARTICLE_RECORD_FLOATS,
  RECORD_OFFSET_BIRTH,
  RECORD_OFFSET_EMITTER,
  RECORD_OFFSET_LIFETIME,
  RECORD_OFFSET_POSITION,
  freeWorldRecords,
} from '../src/component/particle-manager/pool';
import {
  EMITTER_FLAG_FOG,
  EMITTER_FLAG_LOCAL,
  EMITTER_OFFSET_FLAGS,
  EMITTER_OFFSET_POSITION,
  PARTICLE_EMITTER_FLOATS,
  advanceParticleSet,
  createParticleSet,
  emitterClock,
  setCameraFocus,
} from '../src/component/particle-manager/records';
import type { ParticleSet } from '../src/component/particle-manager/records';

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed++;
    console.log(`  PASS  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL  ${label}${detail ? `  (${detail})` : ''}`);
  }
}

// Silence expected warnings, but count them.
let warnings = 0;
const originalWarn = console.warn;
console.warn = (): void => {
  warnings++;
};

registerParticleEffect('t-stream', { rate: 100, lifetime: 500 });
registerParticleEffect('t-world', {
  rate: 50,
  lifetime: 400,
  layer: 'world',
  maxParticles: 64,
});

function step(overrides: Partial<EmitterStep> = {}): EmitterStep {
  return {
    position: { x: 10, y: 20, z: 30 },
    emitting: true,
    culled: false,
    rate: null,
    durationMs: 0,
    direction: null,
    sizeScale: 1,
    ...overrides,
  };
}

/** Records in the pool that belong to `emitterIndex` and are not free. */
function recordsOf(set: ParticleSet, emitterIndex: number): number {
  let n = 0;
  for (let i = 0; i < set.pool.capacity; i++) {
    const o = i * PARTICLE_RECORD_FLOATS;
    if (
      set.pool.data[o + RECORD_OFFSET_LIFETIME] > 0 &&
      set.pool.data[o + RECORD_OFFSET_EMITTER] === emitterIndex
    ) {
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
console.log('\nRate');
{
  const set = createParticleSet({ maxParticles: 4096 });
  const rt = createEmitterRuntime(set, 't-stream', false);
  for (let i = 0; i < 60; i++) stepEmitter(set, rt, 1000 / 60, step());
  const at60 = recordsOf(set, rt.emitterIndex);
  check('100/s for one second at 60 fps spawns ~100', Math.abs(at60 - 100) <= 1, `${at60}`);

  const set2 = createParticleSet({ maxParticles: 4096 });
  const rt2 = createEmitterRuntime(set2, 't-stream', false);
  for (let i = 0; i < 20; i++) stepEmitter(set2, rt2, 50, step());
  const at20 = recordsOf(set2, rt2.emitterIndex);
  check('and the same at 20 fps', Math.abs(at20 - 100) <= 1, `${at20}`);

  const set3 = createParticleSet({ maxParticles: 4096 });
  const rt3 = createEmitterRuntime(set3, 't-stream', false);
  for (let i = 0; i < 60; i++) stepEmitter(set3, rt3, 1000 / 60, step({ rate: 30 }));
  const at30 = recordsOf(set3, rt3.emitterIndex);
  check('a rate override replaces the effect rate', Math.abs(at30 - 30) <= 1, `${at30}`);

  check('the emitter clock advanced by the time stepped', Math.abs(emitterClock(set, rt.emitterIndex) - 1000) < 0.01);
  check('an emitter has its own row, not the manager row', rt.emitterIndex !== 0);
}

// ---------------------------------------------------------------------------
console.log('\nLong frames, stops and culling');
{
  const set = createParticleSet({ maxParticles: 4096 });
  const rt = createEmitterRuntime(set, 't-stream', false);
  stepEmitter(set, rt, 30000, step());
  const n = recordsOf(set, rt.emitterIndex);
  const cap = Math.ceil((100 * MAX_SPAWN_WINDOW_MS) / 1000);
  check('a 30 s frame spawns at most one spawn window', n > 0 && n <= cap, `${n} <= ${cap}`);
  check('but the clock takes the whole frame', emitterClock(set, rt.emitterIndex) === 30000);

  // Births are staggered back over the window, never into the future.
  let future = 0;
  let oldest = 0;
  for (let i = 0; i < set.pool.capacity; i++) {
    const o = i * PARTICLE_RECORD_FLOATS;
    if (set.pool.data[o + RECORD_OFFSET_LIFETIME] <= 0) continue;
    const age = 30000 - set.pool.data[o + RECORD_OFFSET_BIRTH];
    if (age < 0) future++;
    if (age > oldest) oldest = age;
  }
  check('no particle is born in the future', future === 0);
  check('births are spread over at most the spawn window', oldest <= MAX_SPAWN_WINDOW_MS + 0.01, `${oldest}`);

  const set2 = createParticleSet({ maxParticles: 4096 });
  const rt2 = createEmitterRuntime(set2, 't-stream', false);
  const version = set2.pool.version;
  for (let i = 0; i < 30; i++) stepEmitter(set2, rt2, 16, step({ emitting: false }));
  check('a stopped emitter writes no record', set2.pool.version === version);
  check('its clock still runs', Math.abs(emitterClock(set2, rt2.emitterIndex) - 480) < 0.01);
  for (let i = 0; i < 30; i++) stepEmitter(set2, rt2, 16, step({ culled: true }));
  check('a culled emitter writes no record', set2.pool.version === version);
  stepEmitter(set2, rt2, 16, step());
  check('resuming owes no backlog', recordsOf(set2, rt2.emitterIndex) <= 2, `${recordsOf(set2, rt2.emitterIndex)}`);

  check('a zero-length frame does nothing', stepEmitter(set2, rt2, 0, step()) === false);
}

// ---------------------------------------------------------------------------
console.log('\nSpace');
{
  const set = createParticleSet({ maxParticles: 1024 });
  const world = createEmitterRuntime(set, 't-stream', false);
  const local = createEmitterRuntime(set, 't-stream', true);
  stepEmitter(set, world, 50, step());
  stepEmitter(set, local, 50, step());
  let worldX = NaN;
  let localX = NaN;
  for (let i = 0; i < set.pool.capacity; i++) {
    const o = i * PARTICLE_RECORD_FLOATS;
    if (set.pool.data[o + RECORD_OFFSET_LIFETIME] <= 0) continue;
    const emitter = set.pool.data[o + RECORD_OFFSET_EMITTER];
    if (emitter === world.emitterIndex) worldX = set.pool.data[o + RECORD_OFFSET_POSITION];
    if (emitter === local.emitterIndex) localX = set.pool.data[o + RECORD_OFFSET_POSITION];
  }
  check('a world-space record holds the world position', worldX === 10, `${worldX}`);
  check('a local-space record holds a position relative to the emitter', localX === 0, `${localX}`);
  const lo = local.emitterIndex * PARTICLE_EMITTER_FLOATS;
  check('the local emitter row carries its position and the local flag',
    set.emitterData[lo + EMITTER_OFFSET_POSITION] === 10 &&
      set.emitterData[lo + EMITTER_OFFSET_POSITION + 2] === 30 &&
      (set.emitterData[lo + EMITTER_OFFSET_FLAGS] & EMITTER_FLAG_LOCAL) !== 0);
  const wo = world.emitterIndex * PARTICLE_EMITTER_FLOATS;
  check('the world emitter row is not flagged local', (set.emitterData[wo + EMITTER_OFFSET_FLAGS] & EMITTER_FLAG_LOCAL) === 0);
  check('both are fog-tracked (the default fog mode)',
    (set.emitterData[wo + EMITTER_OFFSET_FLAGS] & EMITTER_FLAG_FOG) !== 0 &&
      (set.emitterData[lo + EMITTER_OFFSET_FLAGS] & EMITTER_FLAG_FOG) !== 0);
}

// ---------------------------------------------------------------------------
console.log('\nDuration');
{
  const set = createParticleSet({ maxParticles: 4096 });
  const rt = createEmitterRuntime(set, 't-stream', false);
  let finishes = 0;
  let finishedAt = -1;
  let countAtEnd = -1;
  for (let t = 16; t <= 2000; t += 16) {
    if (stepEmitter(set, rt, 16, step({ durationMs: 300 }))) {
      finishes++;
      finishedAt = t;
    }
    if (countAtEnd < 0 && rt.phase !== 'emitting') countAtEnd = recordsOf(set, rt.emitterIndex);
  }
  check('a 300 ms run at 100/s spawns ~30', Math.abs(countAtEnd - 30) <= 2, `${countAtEnd}`);
  check('it finishes exactly once', finishes === 1, `${finishes}`);
  check('after the duration plus the longest lifetime', finishedAt >= 800 && finishedAt <= 800 + 32, `${finishedAt}`);
  check('and spawns nothing after', recordsOf(set, rt.emitterIndex) === countAtEnd);
  check('the phase is finished', rt.phase === 'finished');

  restartEmitter(rt);
  stepEmitter(set, rt, 50, step({ durationMs: 300 }));
  check('restart begins a new run', rt.phase === 'emitting' && recordsOf(set, rt.emitterIndex) > countAtEnd);
}

// ---------------------------------------------------------------------------
console.log('\nWorld layer and release');
{
  const set = createParticleSet({ maxParticles: 1024, worldShare: 0.5 });
  const freeBefore = freeWorldRecords(set.pool);
  const rt = createEmitterRuntime(set, 't-world', false);
  check('no slab until the effect is first needed', freeWorldRecords(set.pool) === freeBefore);
  stepEmitter(set, rt, 50, step());
  check('a world-layer emitter takes a slab of its effect cap', freeBefore - freeWorldRecords(set.pool) === 64);
  check('and is a draw unit at its position', set.drawUnits.size === 1 && rt.unit !== null && rt.unit.position.x === 10);
  stepEmitter(set, rt, 50, step({ position: { x: 99, y: 0, z: 0 } }));
  check('the draw unit follows the emitter', rt.unit !== null && rt.unit.position.x === 99);

  const index = rt.emitterIndex;
  const alive = recordsOf(set, index);
  releaseEmitterRuntime(set, rt);
  check('release leaves live records alone', recordsOf(set, index) === alive && alive > 0);
  check('the slab is kept while they live', freeWorldRecords(set.pool) === freeBefore - 64);
  const clockBefore = emitterClock(set, index);
  advanceParticleSet(set, 200);
  check('the set keeps a released emitter clock running', emitterClock(set, index) === clockBefore + 200);
  check('the row is not reusable yet', !set.freeEmitters.includes(index));
  advanceParticleSet(set, 300);
  check('once the last particle is dead the slab is freed', freeWorldRecords(set.pool) === freeBefore);
  check('the draw unit is gone', set.drawUnits.size === 0);
  check('and the row is reusable', set.freeEmitters.includes(index));

  // Burst from an emitter: on its clock, in its layer.
  const set2 = createParticleSet({ maxParticles: 1024 });
  const rt2 = createEmitterRuntime(set2, 't-stream', false);
  const n = burstFromEmitter(set2, rt2, 12, { x: 1, y: 2, z: 3 }, null, 1);
  check('burstFromEmitter spawns the count asked for', n === 12 && recordsOf(set2, rt2.emitterIndex) === 12);

  const rt3 = createEmitterRuntime(set2, 't-no-such-effect', false);
  const before = warnings;
  stepEmitter(set2, rt3, 50, step());
  stepEmitter(set2, rt3, 50, step());
  check('an unknown effect spawns nothing and warns once', recordsOf(set2, rt3.emitterIndex) === 0 && warnings === before + 1);
}

// ---------------------------------------------------------------------------
console.log('\nStatic emitters');
{
  const set = createParticleSet({ maxParticles: 4096 });
  const id = addStaticEmitter(set, { effect: 't-stream', position: { x: 5, y: 6, z: 7 } });
  check('addEmitter returns an id', typeof id === 'string' && staticEmitterCount(set) === 1);
  const before = warnings;
  check('a bad init is refused with a warning',
    addStaticEmitter(set, { effect: 't-stream' } as never) === null && warnings === before + 1);

  const record = getStaticEmitter(set, id!);
  check('defaults: enabled, effect rate, no duration, size 1',
    !!record && record.enabled && record.rate === null && record.duration === 0 && record.sizeScale === 1);
  record!.position.x = 1234;
  check('getEmitter returns a copy', getStaticEmitter(set, id!)!.position.x === 5);

  for (let i = 0; i < 60; i++) stepStaticEmitters(set, 1000 / 60, null);
  let total = 0;
  for (let i = 0; i < set.pool.capacity; i++) {
    if (set.pool.data[i * PARTICLE_RECORD_FLOATS + RECORD_OFFSET_LIFETIME] > 0) total++;
  }
  check('it emits at the effect rate', Math.abs(total - 100) <= 1, `${total}`);

  const version = set.pool.version;
  for (let i = 0; i < 10; i++) stepStaticEmitters(set, 16, () => true);
  check('a culled static emitter writes nothing', set.pool.version === version);
  let seenReach = -1;
  stepStaticEmitters(set, 16, (_p, reach) => {
    seenReach = reach;
    return true;
  });
  check('the cull test is given the effect reach', seenReach >= 0);

  check('setEmitter patches fields',
    setStaticEmitter(set, id!, { enabled: false, rate: 7, position: { x: 1, y: 1, z: 1 } }) &&
      getStaticEmitter(set, id!)!.rate === 7 &&
      getStaticEmitter(set, id!)!.enabled === false &&
      getStaticEmitter(set, id!)!.position.x === 1);
  for (let i = 0; i < 10; i++) stepStaticEmitters(set, 16, null);
  check('a disabled static emitter writes nothing', set.pool.version === version);
  check('setEmitter on an unknown id is false', setStaticEmitter(set, 'nope', { enabled: true }) === false);

  // Round trip through JSON, ids included.
  const saved = JSON.parse(JSON.stringify(listStaticEmitters(set)));
  const set2 = createParticleSet({ maxParticles: 4096 });
  for (const init of saved) addStaticEmitter(set2, init);
  check('records round-trip through JSON with their ids',
    JSON.stringify(listStaticEmitters(set2)) === JSON.stringify(listStaticEmitters(set)));
  const second = addStaticEmitter(set2, { id: id!, effect: 't-stream', position: { x: 0, y: 0, z: 0 } });
  check('a taken id is replaced by a fresh one', second !== null && second !== id);

  check('removeEmitter removes', removeStaticEmitter(set, id!) && staticEmitterCount(set) === 0);
  check('and is false the second time', removeStaticEmitter(set, id!) === false);

  // A static emitter with a duration removes itself once drained.
  const set3 = createParticleSet({ maxParticles: 4096 });
  addStaticEmitter(set3, { effect: 't-stream', position: { x: 0, y: 0, z: 0 }, duration: 100 });
  for (let t = 0; t < 500; t += 16) stepStaticEmitters(set3, 16, null);
  check('still present while its particles live', staticEmitterCount(set3) === 1);
  for (let t = 0; t < 200; t += 16) stepStaticEmitters(set3, 16, null);
  check('removed once its run has finished', staticEmitterCount(set3) === 0);
}

// ---------------------------------------------------------------------------
console.log('\nCamera volume');
{
  registerParticleEffect('t-weather', {
    rate: 200,
    lifetime: 500,
    spawn: { shape: 'camera-volume', size: [100, 0, 100] },
    fog: 'ignore',
  });
  const set = createParticleSet({ maxParticles: 4096 });
  const runtime = createEmitterRuntime(set, 't-weather', false);
  const inBox = (cx: number, cz: number, from: number, to: number): boolean => {
    for (let i = from; i < to; i++) {
      const o = i * PARTICLE_RECORD_FLOATS + RECORD_OFFSET_POSITION;
      const d = set.pool.data;
      if (Math.abs(d[o] - cx) > 50.001 || d[o + 1] !== 300 || Math.abs(d[o + 2] - cz) > 50.001) {
        return false;
      }
    }
    return to > from;
  };
  const at = { x: 5, y: 300, z: 7 };

  stepEmitter(set, runtime, 50, step({ position: at }));
  const first = set.pool.overlayUsed;
  check('with no camera known it spawns around the emitter', inBox(5, 7, 0, first));

  setCameraFocus(set, { x: 1000, y: 40, z: -2000 });
  // Culled by the caller: a camera volume is never off screen.
  stepEmitter(set, runtime, 50, step({ position: at, culled: true }));
  const second = set.pool.overlayUsed;
  check(
    'with a camera it spawns around the camera X/Z at the emitter height, culled or not',
    inBox(1000, -2000, first, second),
    `${first} ${second}`,
  );
  const o = runtime.emitterIndex * PARTICLE_EMITTER_FLOATS + EMITTER_OFFSET_POSITION;
  check(
    'and its row sits there too',
    set.emitterData[o] === 1000 && set.emitterData[o + 1] === 300 && set.emitterData[o + 2] === -2000,
  );
}

console.warn = originalWarn;
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
