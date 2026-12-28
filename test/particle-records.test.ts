/**
 * Particle pool and per-manager set (src/component/particle-manager/pool.ts,
 * records.ts).
 *
 * The pool is a flat array laid out as the texture particle.vert reads, so
 * records are replayed here at the offsets the shader uses. The properties
 * the renderer leans on are called out separately:
 *
 *  - only rows that changed are reported dirty (a frame with no spawn must
 *    upload nothing);
 *  - a slab is contiguous, never overlaps another, and comes back cleared;
 *  - freeing merges, so the world region does not fragment for good;
 *  - a clock rebase changes no live particle's age.
 *
 * Run: npx tsx test/particle-records.test.ts
 */

import {
  PARTICLE_RECORD_FLOATS,
  PARTICLE_RECORD_TEXELS,
  PARTICLE_TEX_WIDTH,
  RECORD_OFFSET_BIRTH,
  RECORD_OFFSET_EFFECT,
  RECORD_OFFSET_EMITTER,
  RECORD_OFFSET_LIFETIME,
  RECORD_OFFSET_POSITION,
  RECORD_OFFSET_SEED,
  RECORD_OFFSET_SIZE,
  RECORD_OFFSET_VELOCITY,
  allocateSlab,
  createParticlePool,
  dirtyRowRange,
  freeSlab,
  freeWorldRecords,
  particleRecordRows,
  rebaseEmitterClock,
  spawnOverlayRecord,
  spawnSlabRecord,
} from '../src/component/particle-manager/pool';
import type {
  ParticleRecordInit,
  ParticleSlab,
} from '../src/component/particle-manager/pool';
import {
  CLOCK_REBASE_MS,
  EMITTER_FLAG_FOG,
  EMITTER_FLAG_LOCAL,
  EMITTER_OFFSET_FLAGS,
  EMITTER_OFFSET_FOG,
  EMITTER_OFFSET_LIGHTS,
  EMITTER_OFFSET_OPACITY,
  EMITTER_OFFSET_POSITION,
  EMITTER_OFFSET_TINT,
  MANAGER_EMITTER_INDEX,
  PARTICLE_EMITTER_FLOATS,
  advanceEmitterClock,
  advanceParticleSet,
  allocateEmitter,
  burstParticles,
  createParticleSet,
  emitterClock,
  particleSetOf,
  resolveEffect,
  retireEmitter,
  setEmitterPosition,
  setLocalEffect,
  spawnParticles,
} from '../src/component/particle-manager/records';
import {
  EFFECT_OFFSET_GRAVITY_DRAG,
  PARTICLE_EFFECT_FLOATS,
  registerParticleEffect,
  unregisterParticleEffect,
} from '../src/component/particle-manager/effect';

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

/** Runs `fn` with console.warn captured. */
function captureWarnings(fn: () => void): string[] {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]): void => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    fn();
  } finally {
    console.warn = original;
  }
  return warnings;
}

function record(overrides: Partial<ParticleRecordInit> = {}): ParticleRecordInit {
  return {
    x: 1,
    y: 2,
    z: 3,
    vx: 4,
    vy: 5,
    vz: 6,
    birth: 100,
    lifetime: 500,
    seed: 0.25,
    effectIndex: 7,
    emitterIndex: 0,
    sizeScale: 1.5,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
console.log('\nPool layout');
{
  check('a record is 3 texels', PARTICLE_RECORD_TEXELS === 3 && PARTICLE_RECORD_FLOATS === 12);
  check(
    'row count covers the records',
    particleRecordRows(1) === 1 &&
      particleRecordRows(341) === 1 &&
      particleRecordRows(342) === 2 &&
      particleRecordRows(65536) === 192,
  );
  const pool = createParticlePool(1000, 0.25);
  check(
    'the pool is split into overlay and world regions',
    pool.overlayCapacity === 750 && freeWorldRecords(pool) === 250,
  );
  check(
    'data is sized to whole texture rows',
    pool.data.length === pool.rows * PARTICLE_TEX_WIDTH * 4 &&
      pool.data.length >= 1000 * PARTICLE_RECORD_FLOATS,
  );
  const all = createParticlePool(10, 1);
  check('the overlay region always keeps at least one record', all.overlayCapacity === 1);
  const none = createParticlePool(10, 0);
  check(
    'worldShare 0 leaves no world region',
    none.overlayCapacity === 10 && allocateSlab(none, 1) === null,
  );
}

// ---------------------------------------------------------------------------
console.log('\nRecords');
{
  const pool = createParticlePool(100, 0.5);
  const index = spawnOverlayRecord(pool, record());
  const o = index * PARTICLE_RECORD_FLOATS;
  const d = pool.data;
  check(
    'texel 0: spawn position and birth time',
    d[o + RECORD_OFFSET_POSITION] === 1 &&
      d[o + RECORD_OFFSET_POSITION + 2] === 3 &&
      d[o + RECORD_OFFSET_BIRTH] === 100 &&
      RECORD_OFFSET_BIRTH === 3,
  );
  check(
    'texel 1: velocity and lifetime',
    d[o + RECORD_OFFSET_VELOCITY] === 4 &&
      d[o + RECORD_OFFSET_VELOCITY + 2] === 6 &&
      d[o + RECORD_OFFSET_LIFETIME] === 500 &&
      RECORD_OFFSET_VELOCITY === 4 &&
      RECORD_OFFSET_LIFETIME === 7,
  );
  check(
    'texel 2: seed, effect, emitter, size',
    d[o + RECORD_OFFSET_SEED] === 0.25 &&
      d[o + RECORD_OFFSET_EFFECT] === 7 &&
      d[o + RECORD_OFFSET_EMITTER] === 0 &&
      d[o + RECORD_OFFSET_SIZE] === 1.5 &&
      RECORD_OFFSET_SEED === 8,
  );
}
{
  const pool = createParticlePool(8, 0.5); // overlay 4, world 4
  const order: number[] = [];
  for (let i = 0; i < 6; i++) order.push(spawnOverlayRecord(pool, record({ seed: i })));
  check(
    'the overlay ring wraps onto its oldest record',
    order.join(',') === '0,1,2,3,0,1',
    order.join(','),
  );
  check('used count stops at the ring size', pool.overlayUsed === 4);
  check(
    'the wrap did not write into the world region',
    pool.data[4 * PARTICLE_RECORD_FLOATS + RECORD_OFFSET_LIFETIME] === 0,
  );
}

// ---------------------------------------------------------------------------
console.log('\nDirty rows');
{
  const pool = createParticlePool(2000, 0.5);
  check('a fresh pool has nothing to upload', dirtyRowRange(pool, pool.version) === null);
  const before = pool.version;
  spawnOverlayRecord(pool, record());
  const first = dirtyRowRange(pool, before);
  check('one spawn dirties one row', !!first && first.first === 0 && first.last === 0);
  const mid = pool.version;
  check('nothing is dirty for a context that is up to date', dirtyRowRange(pool, mid) === null);

  // Record 341 straddles rows 0 and 1 (texels 1023..1025).
  while (pool.overlayHead < 341) spawnOverlayRecord(pool, record());
  const beforeStraddle = pool.version;
  spawnOverlayRecord(pool, record());
  const straddle = dirtyRowRange(pool, beforeStraddle);
  check(
    'a record straddling two rows dirties both',
    !!straddle && straddle.first === 0 && straddle.last === 1,
    JSON.stringify(straddle),
  );
  const stale = dirtyRowRange(pool, before);
  check(
    'a context that is behind gets the whole changed span',
    !!stale && stale.first === 0 && stale.last === 1,
  );
}

// ---------------------------------------------------------------------------
console.log('\nSlabs');
{
  const pool = createParticlePool(100, 0.6); // overlay 40, world 60
  const a = allocateSlab(pool, 10) as ParticleSlab;
  const b = allocateSlab(pool, 20) as ParticleSlab;
  const c = allocateSlab(pool, 30) as ParticleSlab;
  check(
    'slabs are contiguous, in the world region, and do not overlap',
    a.start === 40 && b.start === 50 && c.start === 70 && c.start + c.count === 100,
  );
  check('a full region refuses another slab', allocateSlab(pool, 1) === null);

  const order: number[] = [];
  for (let i = 0; i < 12; i++) order.push(spawnSlabRecord(pool, a, record()));
  check(
    'a slab is its own ring',
    order[9] === 49 && order[10] === 40 && order[11] === 41 && a.used === 10,
  );
  check(
    'a slab write never leaves the slab',
    pool.data[50 * PARTICLE_RECORD_FLOATS + RECORD_OFFSET_LIFETIME] === 0,
  );

  freeSlab(pool, a);
  freeSlab(pool, c);
  check('two separate free runs remain', pool.freeRuns.length === 2);
  check('largest run decides what fits', allocateSlab(pool, 31) === null);
  freeSlab(pool, b);
  check(
    'freeing the middle slab merges everything into one run',
    pool.freeRuns.length === 1 &&
      pool.freeRuns[0].start === 40 &&
      pool.freeRuns[0].count === 60,
  );

  const reused = allocateSlab(pool, 10) as ParticleSlab;
  let cleared = true;
  for (let i = 0; i < reused.count; i++) {
    if (pool.data[(reused.start + i) * PARTICLE_RECORD_FLOATS + RECORD_OFFSET_LIFETIME] !== 0)
      cleared = false;
  }
  check('a reused slab starts with every record free', reused.start === 40 && cleared);
}
{
  // Random allocate/free churn: slabs must never overlap, and freeing
  // everything must leave the region whole again.
  const pool = createParticlePool(4096, 0.75);
  const worldTotal = freeWorldRecords(pool);
  const live: ParticleSlab[] = [];
  let seed = 12345;
  const rand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  let overlap = false;
  let accounted = true;
  for (let step = 0; step < 3000; step++) {
    if (live.length > 0 && rand() < 0.45) {
      const [slab] = live.splice(Math.floor(rand() * live.length), 1);
      freeSlab(pool, slab);
    } else {
      const slab = allocateSlab(pool, 1 + Math.floor(rand() * 200));
      if (slab) {
        for (const other of live) {
          if (slab.start < other.start + other.count && other.start < slab.start + slab.count)
            overlap = true;
        }
        live.push(slab);
      }
    }
    let held = 0;
    for (const slab of live) held += slab.count;
    if (held + freeWorldRecords(pool) !== worldTotal) accounted = false;
  }
  check('3000 random allocations and frees never overlap', !overlap);
  check('every record is always either held or free', accounted);
  for (const slab of live) freeSlab(pool, slab);
  check(
    'freeing everything restores one whole run',
    pool.freeRuns.length === 1 && pool.freeRuns[0].count === worldTotal,
  );
}

// ---------------------------------------------------------------------------
console.log('\nClock rebase');
{
  const pool = createParticlePool(100, 0.5);
  const clock = 5000;
  const alive = spawnOverlayRecord(pool, record({ birth: 4800, lifetime: 500, emitterIndex: 2 }));
  const dead = spawnOverlayRecord(pool, record({ birth: 1000, lifetime: 500, emitterIndex: 2 }));
  const other = spawnOverlayRecord(pool, record({ birth: 4800, lifetime: 500, emitterIndex: 3 }));
  const ageBefore = clock - pool.data[alive * PARTICLE_RECORD_FLOATS + RECORD_OFFSET_BIRTH];
  const before = pool.version;
  rebaseEmitterClock(pool, 2, clock, 4096);
  const ageAfter =
    clock - 4096 - pool.data[alive * PARTICLE_RECORD_FLOATS + RECORD_OFFSET_BIRTH];
  check('a live particle keeps its age', ageBefore === ageAfter, `${ageBefore} vs ${ageAfter}`);
  check(
    'an expired particle is freed',
    pool.data[dead * PARTICLE_RECORD_FLOATS + RECORD_OFFSET_LIFETIME] === 0,
  );
  check(
    "another emitter's particle is untouched",
    pool.data[other * PARTICLE_RECORD_FLOATS + RECORD_OFFSET_BIRTH] === 4800,
  );
  check('the rebase is reported for upload', dirtyRowRange(pool, before) !== null);
}

// ---------------------------------------------------------------------------
console.log('\nSet: emitters');
{
  const set = createParticleSet({ maxParticles: 1000 });
  const o = MANAGER_EMITTER_INDEX * PARTICLE_EMITTER_FLOATS;
  check(
    'row 0 is the manager, with neutral defaults',
    set.emitterCount === 1 &&
      set.emitterData[o + EMITTER_OFFSET_FOG] === 1 &&
      set.emitterData[o + EMITTER_OFFSET_OPACITY] === 1 &&
      set.emitterData[o + EMITTER_OFFSET_TINT + 3] === 1 &&
      set.emitterData[o + EMITTER_OFFSET_LIGHTS] === -1 &&
      set.emitterData[o + EMITTER_OFFSET_LIGHTS + 3] === -1,
  );
  const a = allocateEmitter(set);
  const b = allocateEmitter(set);
  check('emitters get their own rows', a === 1 && b === 2);
  advanceEmitterClock(set, a, 250);
  advanceParticleSet(set, 100);
  check(
    'each emitter has its own clock',
    emitterClock(set, a) === 250 &&
      emitterClock(set, b) === 0 &&
      emitterClock(set, MANAGER_EMITTER_INDEX) === 100,
  );
  setEmitterPosition(set, b, { x: 9, y: 8, z: 7 }, true);
  const bo = b * PARTICLE_EMITTER_FLOATS;
  check(
    'a local-space emitter carries its position and flag',
    set.emitterData[bo + EMITTER_OFFSET_POSITION] === 9 &&
      set.emitterData[bo + EMITTER_OFFSET_POSITION + 2] === 7 &&
      set.emitterData[bo + EMITTER_OFFSET_FLAGS] === EMITTER_FLAG_LOCAL,
  );
  for (let i = 0; i < 40; i++) allocateEmitter(set);
  check(
    'the emitter table grows, keeping earlier rows',
    set.emitterData.length >= set.emitterCount * PARTICLE_EMITTER_FLOATS &&
      emitterClock(set, a) === 250,
  );
}
{
  const set = createParticleSet({ maxParticles: 1000 });
  const a = allocateEmitter(set);
  advanceEmitterClock(set, a, 1000);
  retireEmitter(set, a, 500, null);
  advanceParticleSet(set, 300);
  check(
    'a retired emitter keeps its clock running',
    emitterClock(set, a) === 1300 && set.freeEmitters.length === 0,
  );
  const fresh = allocateEmitter(set);
  check('its row is not reused while its particles may be alive', fresh !== a);
  advanceParticleSet(set, 300);
  check('the row is released once they are gone', set.freeEmitters.includes(a));
  const reused = allocateEmitter(set);
  check(
    'and comes back with its clock kept',
    reused === a && emitterClock(set, reused) === 1600,
  );
}
{
  // A reused row must not replay its last owner's dead particles: they are
  // dead only because their end time is behind the row's clock.
  const set = createParticleSet({ maxParticles: 1000 });
  setLocalEffect(set, 'fogged', { lifetime: 300 });
  burstParticles(set, 'fogged', { position: { x: 0, y: 0, z: 0 }, count: 4 });
  const row = set.pool.data[RECORD_OFFSET_EMITTER];
  advanceParticleSet(set, 400);
  check('a burst row is freed after its particles die', set.freeEmitters.includes(row));
  burstParticles(set, 'fogged', { position: { x: 50, y: 0, z: 0 }, count: 4 });
  check(
    'the next burst reuses the row',
    set.pool.data[4 * PARTICLE_RECORD_FLOATS + RECORD_OFFSET_EMITTER] === row,
  );
  advanceParticleSet(set, 100);
  const clock = emitterClock(set, row);
  const oldAge = clock - set.pool.data[RECORD_OFFSET_BIRTH];
  const newAge = clock - set.pool.data[4 * PARTICLE_RECORD_FLOATS + RECORD_OFFSET_BIRTH];
  check(
    'the old particles stay dead and the new ones are alive',
    oldAge >= set.pool.data[RECORD_OFFSET_LIFETIME] && newAge === 100,
    `${oldAge} ${newAge}`,
  );
}

// ---------------------------------------------------------------------------
console.log('\nSet: effects');
{
  const set = createParticleSet({ maxParticles: 1000 });
  let missing: ReturnType<typeof resolveEffect> = null;
  const warnings = captureWarnings(() => {
    missing = resolveEffect(set, 'nope');
    resolveEffect(set, 'nope');
  });
  check('an unknown effect resolves to null', missing === null);
  check('and warns exactly once', warnings.length === 1, `${warnings.length}`);

  registerParticleEffect('rec-global', { forces: { gravity: [0, -5, 0] } });
  const g = resolveEffect(set, 'rec-global');
  check('a global effect gets row 0', !!g && g.index === 0 && set.effectCount === 1);
  check(
    'and is packed into the table',
    set.effectData[EFFECT_OFFSET_GRAVITY_DRAG + 1] === -5,
  );
  const versionAfterFirst = set.effectVersion;
  resolveEffect(set, 'rec-global');
  check('resolving again repacks nothing', set.effectVersion === versionAfterFirst);

  registerParticleEffect('rec-global', { forces: { gravity: [0, -9, 0] } });
  const g2 = resolveEffect(set, 'rec-global');
  check(
    're-registering repacks the same row',
    !!g2 &&
      g2.index === 0 &&
      set.effectData[EFFECT_OFFSET_GRAVITY_DRAG + 1] === -9 &&
      set.effectVersion === versionAfterFirst + 1,
  );

  setLocalEffect(set, 'rec-global', { forces: { gravity: [0, -1, 0] } });
  const local = resolveEffect(set, 'rec-global');
  check(
    "the manager's own effect takes precedence over the registry",
    !!local && local.index === 0 && set.effectData[EFFECT_OFFSET_GRAVITY_DRAG + 1] === -1,
  );
  setLocalEffect(set, 'rec-global', null);
  resolveEffect(set, 'rec-global');
  check(
    'removing it falls back to the registry',
    set.effectData[EFFECT_OFFSET_GRAVITY_DRAG + 1] === -9,
  );

  for (let i = 0; i < 20; i++) setLocalEffect(set, `rec-local-${i}`, { rate: i });
  for (let i = 0; i < 20; i++) resolveEffect(set, `rec-local-${i}`);
  check(
    'the effect table grows, keeping earlier rows',
    set.effectCount === 21 &&
      set.effectData.length >= 21 * PARTICLE_EFFECT_FLOATS &&
      set.effectData[EFFECT_OFFSET_GRAVITY_DRAG + 1] === -9,
  );
  check('local definitions are kept for saving', set.localDefinitions.size === 20);
  unregisterParticleEffect('rec-global');
}

// ---------------------------------------------------------------------------
console.log('\nSet: spawning');
{
  const set = createParticleSet({ maxParticles: 1000, seed: 42 });
  setLocalEffect(set, 'puff', {
    fog: 'ignore', // so the burst runs on the manager's own row
    lifetime: [400, 900],
    spawn: { shape: 'sphere', radius: 2 },
    velocity: { spread: 30, speed: [10, 20] },
  });
  advanceParticleSet(set, 1234);
  const before = set.pool.version;
  const n = burstParticles(set, 'puff', { position: { x: 100, y: 50, z: -20 }, count: 24 });
  check('a burst spawns what was asked', n === 24 && set.pool.overlayUsed === 24);
  check('and reports rows to upload', dirtyRowRange(set.pool, before) !== null);

  const d = set.pool.data;
  let ok = true;
  const seeds = new Set<number>();
  for (let i = 0; i < 24; i++) {
    const o = i * PARTICLE_RECORD_FLOATS;
    const lifetime = d[o + RECORD_OFFSET_LIFETIME];
    const dist = Math.hypot(
      d[o + RECORD_OFFSET_POSITION] - 100,
      d[o + RECORD_OFFSET_POSITION + 1] - 50,
      d[o + RECORD_OFFSET_POSITION + 2] + 20,
    );
    const speed = Math.hypot(
      d[o + RECORD_OFFSET_VELOCITY],
      d[o + RECORD_OFFSET_VELOCITY + 1],
      d[o + RECORD_OFFSET_VELOCITY + 2],
    );
    if (lifetime < 400 || lifetime > 900) ok = false;
    if (dist > 2.001) ok = false;
    if (speed < 9.999 || speed > 20.001) ok = false;
    if (d[o + RECORD_OFFSET_BIRTH] !== 1234) ok = false;
    if (d[o + RECORD_OFFSET_EMITTER] !== MANAGER_EMITTER_INDEX) ok = false;
    if (d[o + RECORD_OFFSET_EFFECT] !== 0) ok = false;
    seeds.add(d[o + RECORD_OFFSET_SEED]);
  }
  check('every record is within the effect and on the manager clock', ok);
  check('every particle gets its own seed', seeds.size === 24);

  const again = createParticleSet({ maxParticles: 1000, seed: 42 });
  setLocalEffect(again, 'puff', {
    fog: 'ignore',
    lifetime: [400, 900],
    spawn: { shape: 'sphere', radius: 2 },
    velocity: { spread: 30, speed: [10, 20] },
  });
  advanceParticleSet(again, 1234);
  burstParticles(again, 'puff', { position: { x: 100, y: 50, z: -20 }, count: 24 });
  let identical = true;
  for (let i = 0; i < 24 * PARTICLE_RECORD_FLOATS; i++) {
    if (again.pool.data[i] !== d[i]) identical = false;
  }
  check('the same seed reproduces the same burst', identical);

  const quietVersion = set.pool.version;
  for (let i = 0; i < 100; i++) advanceParticleSet(set, 16);
  check(
    'frames with no spawn change nothing in the pool',
    set.pool.version === quietVersion,
  );
  let none = -1;
  captureWarnings(() => {
    none = burstParticles(set, 'missing', { position: { x: 0, y: 0, z: 0 } });
  });
  check('a burst of an unknown effect spawns nothing', none === 0);
}
{
  const set = createParticleSet({ maxParticles: 1000 });
  setLocalEffect(set, 'stream', { lifetime: 1000 });
  const resolved = resolveEffect(set, 'stream');
  const emitter = allocateEmitter(set);
  advanceEmitterClock(set, emitter, 500);
  if (resolved) {
    spawnParticles(set, {
      effect: resolved.effect,
      effectIndex: resolved.index,
      emitterIndex: emitter,
      slab: null,
      count: 50,
      position: { x: 0, y: 0, z: 0 },
      spreadMs: 16,
      sizeScale: 2,
    });
  }
  let inWindow = true;
  const births = new Set<number>();
  for (let i = 0; i < 50; i++) {
    const birth = set.pool.data[i * PARTICLE_RECORD_FLOATS + RECORD_OFFSET_BIRTH];
    if (birth > 500 || birth < 484) inWindow = false;
    births.add(birth);
  }
  check('spreadMs staggers births back over the frame', inWindow && births.size > 10);
  check(
    'spawns live on the given emitter and carry the size scale',
    set.pool.data[RECORD_OFFSET_EMITTER] === emitter &&
      set.pool.data[RECORD_OFFSET_SIZE] === 2,
  );
}

// ---------------------------------------------------------------------------
console.log('\nSet: world-layer bursts');
{
  const set = createParticleSet({ maxParticles: 200, worldShare: 0.5 });
  setLocalEffect(set, 'smoke', { layer: 'world', lifetime: 800 });
  const worldTotal = freeWorldRecords(set.pool);
  burstParticles(set, 'smoke', { position: { x: 5, y: 6, z: 7 }, count: 30 });
  const [unit] = [...set.drawUnits];
  check(
    'a world burst gets its own slab and draw unit',
    set.drawUnits.size === 1 &&
      unit.slab.count === 30 &&
      unit.slab.used === 30 &&
      unit.position.x === 5 &&
      unit.reach > 0 &&
      set.pool.overlayUsed === 0,
  );
  advanceParticleSet(set, 700);
  check('the slab is held while particles may be alive', set.drawUnits.size === 1);
  advanceParticleSet(set, 200);
  check(
    'and released once the longest lifetime has passed',
    set.drawUnits.size === 0 && freeWorldRecords(set.pool) === worldTotal,
  );

  let fallback = 0;
  const warnings = captureWarnings(() => {
    burstParticles(set, 'smoke', { position: { x: 0, y: 0, z: 0 }, count: 90 });
    fallback = burstParticles(set, 'smoke', { position: { x: 0, y: 0, z: 0 }, count: 40 });
    burstParticles(set, 'smoke', { position: { x: 0, y: 0, z: 0 }, count: 40 });
  });
  check(
    'a full world region falls back to the overlay ring',
    fallback === 40 && set.pool.overlayUsed === 80 && set.drawUnits.size === 1,
  );
  check('with one warning', warnings.length === 1, `${warnings.length}`);
}

// ---------------------------------------------------------------------------
console.log('\nSet: fog-tracked bursts');
{
  // The default fog mode hides a burst with its PLACE, so the burst needs a
  // row of its own to carry that place and the renderer's answer for it.
  const set = createParticleSet({ maxParticles: 200, worldShare: 0.5 });
  setLocalEffect(set, 'fogged', { lifetime: 300 });
  setLocalEffect(set, 'fogged-world', { lifetime: 300, layer: 'world' });
  setLocalEffect(set, 'per-particle', { lifetime: 300, fog: 'particle' });
  advanceParticleSet(set, 5000);

  burstParticles(set, 'fogged', { position: { x: 7, y: 8, z: 9 }, count: 3 });
  const row = set.pool.data[RECORD_OFFSET_EMITTER];
  const o = row * PARTICLE_EMITTER_FLOATS;
  check('a fog-tracked burst gets a row of its own', row !== MANAGER_EMITTER_INDEX);
  check(
    'flagged for the renderer, at the burst position',
    (set.emitterData[o + EMITTER_OFFSET_FLAGS] & EMITTER_FLAG_FOG) !== 0 &&
      set.emitterData[o + EMITTER_OFFSET_POSITION] === 7 &&
      set.emitterData[o + EMITTER_OFFSET_POSITION + 2] === 9,
  );
  check(
    'its records are born at its own clock, not the manager one',
    set.pool.data[RECORD_OFFSET_BIRTH] === emitterClock(set, row) &&
      emitterClock(set, row) !== emitterClock(set, MANAGER_EMITTER_INDEX),
  );

  burstParticles(set, 'per-particle', { position: { x: 0, y: 0, z: 0 }, count: 2 });
  check(
    'a per-particle-fog burst stays on the manager row',
    set.pool.data[3 * PARTICLE_RECORD_FLOATS + RECORD_OFFSET_EMITTER] === MANAGER_EMITTER_INDEX,
  );

  burstParticles(set, 'fogged-world', { position: { x: 0, y: 0, z: 0 }, count: 5 });
  check('a fog-tracked world burst is a draw unit', set.drawUnits.size === 1);

  advanceParticleSet(set, 200);
  check('the row clock runs with the manager', emitterClock(set, row) === set.pool.data[RECORD_OFFSET_BIRTH] + 200);
  check('nothing is released while particles live', set.drawUnits.size === 1 && !set.freeEmitters.includes(row));
  advanceParticleSet(set, 150);
  check('the row is given back once the last particle is dead', set.freeEmitters.includes(row));
  check('its flags are cleared', set.emitterData[o + EMITTER_OFFSET_FLAGS] === 0);
  check('and the world burst slab and unit are freed', set.drawUnits.size === 0);
}

// ---------------------------------------------------------------------------
console.log('\nSet: clock rebase');
{
  const set = createParticleSet({ maxParticles: 200, worldShare: 0.5 });
  setLocalEffect(set, 'long', { layer: 'world', lifetime: 2000, fog: 'ignore' });
  advanceParticleSet(set, CLOCK_REBASE_MS - 1000);
  burstParticles(set, 'long', { position: { x: 0, y: 0, z: 0 }, count: 4 });
  const [unit] = [...set.drawUnits];
  const o = unit.slab.start * PARTICLE_RECORD_FLOATS;
  const ageBefore =
    emitterClock(set, MANAGER_EMITTER_INDEX) - set.pool.data[o + RECORD_OFFSET_BIRTH];
  advanceParticleSet(set, 1500); // crosses the threshold
  const clock = emitterClock(set, MANAGER_EMITTER_INDEX);
  check('the clock was rebased', clock === 500, `${clock}`);
  const ageAfter = clock - set.pool.data[o + RECORD_OFFSET_BIRTH];
  check(
    'a live particle aged by exactly the elapsed time',
    ageAfter === ageBefore + 1500,
    `${ageBefore} -> ${ageAfter}`,
  );
  check('its slab is still held (age 1500 of 2000)', set.drawUnits.size === 1);
  advanceParticleSet(set, 400);
  check('held until the lifetime is nearly up', set.drawUnits.size === 1);
  advanceParticleSet(set, 200);
  check('and the pending release survived the rebase', set.drawUnits.size === 0);
}

// ---------------------------------------------------------------------------
console.log('\nSet lookup');
{
  const owner = {};
  const a = particleSetOf(owner, { maxParticles: 123 });
  const b = particleSetOf(owner, { maxParticles: 999 });
  check('one set per owner; options apply only on creation', a === b && a.pool.capacity === 123);
  check('a different owner gets a different set', particleSetOf({}) !== a);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
