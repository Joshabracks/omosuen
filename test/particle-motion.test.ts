/**
 * Particle motion and spawning (src/component/particle-manager/motion.ts,
 * emit.ts).
 *
 * A particle's position is a closed-form function of its age -- nothing is
 * stepped frame to frame -- so the closed form is checked here against the
 * thing it claims to solve: the same forces integrated numerically in small
 * steps. `emitterReach` is the culling bound, so it is checked the way it is
 * used: no particle, at any age, may be further from its emitter than it says.
 *
 * Run: npx tsx test/particle-motion.test.ts
 */

import { normalizeEffect } from '../src/component/particle-manager/effect';
import type {
  NormalizedEffect,
  ParticleEffect,
  Vec3,
} from '../src/component/particle-manager/effect';
import {
  createRng,
  sampleSpawnOffset,
  sampleVelocity,
  spawnCountForFrame,
} from '../src/component/particle-manager/emit';
import {
  emitterReach,
  particlePositionAt,
} from '../src/component/particle-manager/motion';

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

function effectOf(definition: ParticleEffect): NormalizedEffect {
  return normalizeEffect(definition, 'test', () => {});
}

/** dv/dt = g - k (v - w), stepped with RK4 at 0.1 ms. */
function integrate(effect: NormalizedEffect, p0: Vec3, v0: Vec3, seconds: number): Vec3 {
  const h = 1e-4;
  const p = { ...p0 };
  const v = { ...v0 };
  const axes: (keyof Vec3)[] = ['x', 'y', 'z'];
  const steps = Math.round(seconds / h);
  for (let s = 0; s < steps; s++) {
    for (const a of axes) {
      const acc = (vel: number): number =>
        effect.gravity[a] - effect.drag * (vel - effect.wind[a]);
      const k1v = acc(v[a]);
      const k2v = acc(v[a] + 0.5 * h * k1v);
      const k3v = acc(v[a] + 0.5 * h * k2v);
      const k4v = acc(v[a] + h * k3v);
      const k1p = v[a];
      const k2p = v[a] + 0.5 * h * k1v;
      const k3p = v[a] + 0.5 * h * k2v;
      const k4p = v[a] + h * k3v;
      p[a] += (h / 6) * (k1p + 2 * k2p + 2 * k3p + k4p);
      v[a] += (h / 6) * (k1v + 2 * k2v + 2 * k3v + k4v);
    }
  }
  return p;
}

function distance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

// ---------------------------------------------------------------------------
console.log('\nClosed-form motion against numerical integration');
{
  const cases: [string, ParticleEffect][] = [
    ['no forces', {}],
    ['gravity only', { forces: { gravity: [0, -300, 0] } }],
    ['drag only', { forces: { drag: 2 } }],
    ['gravity + drag', { forces: { gravity: [0, -300, 40], drag: 1.2 } }],
    ['wind + drag', { forces: { wind: [80, 0, -20], drag: 3 } }],
    [
      'gravity + wind + drag',
      { forces: { gravity: [5, -120, 0], wind: [-30, 10, 60], drag: 0.6 } },
    ],
  ];
  const p0 = { x: 10, y: 20, z: -5 };
  const v0 = { x: 40, y: 90, z: -15 };
  const out = { x: 0, y: 0, z: 0 };
  for (const [label, definition] of cases) {
    const effect = effectOf(definition);
    let worst = 0;
    for (const t of [0.05, 0.4, 1, 2.5]) {
      particlePositionAt(effect, p0, v0, t, out);
      worst = Math.max(worst, distance(out, integrate(effect, p0, v0, t)));
    }
    check(`${label}`, worst < 1e-3, `worst error ${worst.toExponential(2)}`);
  }
}
{
  const effect = effectOf({ forces: { gravity: [0, -10, 0], drag: 1 } });
  const p0 = { x: 1, y: 2, z: 3 };
  const out = { x: 0, y: 0, z: 0 };
  particlePositionAt(effect, p0, { x: 5, y: 5, z: 5 }, 0, out);
  check('age 0 is the spawn position', distance(out, p0) === 0);
  particlePositionAt(effect, p0, { x: 5, y: 5, z: 5 }, -3, out);
  check('a negative age is treated as 0', distance(out, p0) === 0);
}
{
  // The two forms must meet: a vanishing drag has to give the no-drag answer.
  const p0 = { x: 0, y: 0, z: 0 };
  const v0 = { x: 30, y: 60, z: 10 };
  const none = { x: 0, y: 0, z: 0 };
  const tiny = { x: 0, y: 0, z: 0 };
  particlePositionAt(effectOf({ forces: { gravity: [0, -200, 0] } }), p0, v0, 1.5, none);
  particlePositionAt(
    effectOf({ forces: { gravity: [0, -200, 0], drag: 2e-4 } }),
    p0,
    v0,
    1.5,
    tiny,
  );
  check(
    'a tiny drag agrees with no drag',
    distance(none, tiny) < 0.1,
    `differ by ${distance(none, tiny).toFixed(4)}`,
  );
}

// ---------------------------------------------------------------------------
console.log('\nSpawn shapes');
{
  const rng = createRng(7);
  const out = { x: 0, y: 0, z: 0 };

  const sphere = effectOf({ spawn: { shape: 'sphere', radius: 10 } });
  let maxR = 0;
  let inner = 0;
  for (let i = 0; i < 4000; i++) {
    sampleSpawnOffset(sphere, rng, out);
    const r = Math.hypot(out.x, out.y, out.z);
    maxR = Math.max(maxR, r);
    if (r < 5) inner++;
  }
  check('sphere stays within its radius', maxR <= 10 + 1e-9, `max ${maxR}`);
  check(
    'sphere is uniform in volume (1/8 inside half the radius)',
    Math.abs(inner / 4000 - 0.125) < 0.03,
    `${(inner / 4000).toFixed(3)}`,
  );

  const disc = effectOf({ spawn: { shape: 'disc', radius: 4 } });
  let flat = true;
  let discMax = 0;
  for (let i = 0; i < 1000; i++) {
    sampleSpawnOffset(disc, rng, out);
    if (out.y !== 0) flat = false;
    discMax = Math.max(discMax, Math.hypot(out.x, out.z));
  }
  check('disc lies flat on XZ within its radius', flat && discMax <= 4 + 1e-9);

  const box = effectOf({ spawn: { shape: 'box', size: [2, 4, 6] } });
  let inside = true;
  for (let i = 0; i < 1000; i++) {
    sampleSpawnOffset(box, rng, out);
    if (Math.abs(out.x) > 1 || Math.abs(out.y) > 2 || Math.abs(out.z) > 3) inside = false;
  }
  check('box stays within its half-extents', inside);

  const line = effectOf({ spawn: { shape: 'line', to: [10, 0, 0] } });
  let onLine = true;
  for (let i = 0; i < 200; i++) {
    sampleSpawnOffset(line, rng, out);
    if (out.x < 0 || out.x > 10 || out.y !== 0 || out.z !== 0) onLine = false;
  }
  check('line stays on its segment', onLine);

  sampleSpawnOffset(effectOf({}), rng, out);
  check('point spawns at the emitter', out.x === 0 && out.y === 0 && out.z === 0);
}

// ---------------------------------------------------------------------------
console.log('\nVelocity');
{
  const rng = createRng(11);
  const out = { x: 0, y: 0, z: 0 };
  const zero = { x: 0, y: 0, z: 0 };

  for (const dir of [
    { x: 0, y: 1, z: 0 },
    { x: 1, y: 0, z: 0 },
    { x: 0, y: -1, z: 0 },
    { x: 0.6, y: 0, z: -0.8 },
  ]) {
    const effect = effectOf({
      velocity: { direction: dir, spread: 20, speed: [30, 50] },
    });
    let worstAngle = 0;
    let speedOk = true;
    for (let i = 0; i < 2000; i++) {
      sampleVelocity(effect, effect.direction, zero, rng, out);
      const speed = Math.hypot(out.x, out.y, out.z);
      if (speed < 30 - 1e-6 || speed > 50 + 1e-6) speedOk = false;
      const cos = (out.x * dir.x + out.y * dir.y + out.z * dir.z) / speed;
      worstAngle = Math.max(worstAngle, (Math.acos(Math.min(1, cos)) * 180) / Math.PI);
    }
    check(
      `cone around (${dir.x}, ${dir.y}, ${dir.z}) stays within its spread and speed`,
      speedOk && worstAngle <= 20 + 1e-4,
      `worst angle ${worstAngle.toFixed(3)}`,
    );
  }

  const straight = effectOf({ velocity: { direction: [0, 0, 1], speed: 10 } });
  sampleVelocity(straight, straight.direction, zero, rng, out);
  check(
    'spread 0 is exactly the direction',
    Math.abs(out.x) < 1e-9 && Math.abs(out.y) < 1e-9 && Math.abs(out.z - 10) < 1e-9,
  );

  const all = effectOf({ velocity: { spread: 180, speed: 1 } });
  let sumY = 0;
  for (let i = 0; i < 4000; i++) {
    sampleVelocity(all, all.direction, zero, rng, out);
    sumY += out.y;
  }
  check(
    'spread 180 covers the whole sphere evenly',
    Math.abs(sumY / 4000) < 0.05,
    `mean y ${(sumY / 4000).toFixed(3)}`,
  );

  const override = { x: 1, y: 0, z: 0 };
  sampleVelocity(straight, override, zero, rng, out);
  check('a direction override replaces the effect direction', Math.abs(out.x - 10) < 1e-9);

  const radial = effectOf({ velocity: { radial: 25 } });
  sampleVelocity(radial, radial.direction, { x: 0, y: 0, z: 3 }, rng, out);
  check(
    'radial speed points away from the emitter centre',
    Math.abs(out.z - 25) < 1e-9 && Math.abs(out.x) < 1e-9,
  );
  sampleVelocity(radial, radial.direction, zero, rng, out);
  check(
    'radial speed at the exact centre still has full magnitude',
    Math.abs(Math.hypot(out.x, out.y, out.z) - 25) < 1e-6,
  );
}
{
  const a = createRng(123);
  const b = createRng(123);
  let same = true;
  for (let i = 0; i < 100; i++) if (a() !== b()) same = false;
  check('the same seed reproduces the same sequence', same);
}

// ---------------------------------------------------------------------------
console.log('\nSpawn rate');
{
  const state = { carry: 0 };
  let total = 0;
  for (let i = 0; i < 600; i++) total += spawnCountForFrame(state, 10, 1000 / 60, 100);
  check('10 per second over 10 seconds is 100', Math.abs(total - 100) <= 1, `${total}`);

  const slow = { carry: 0 };
  let slowTotal = 0;
  for (let i = 0; i < 6000; i++) slowTotal += spawnCountForFrame(slow, 0.5, 1000 / 60, 100);
  check(
    'a rate below one per frame still spawns (0.5/s over 100 s)',
    Math.abs(slowTotal - 50) <= 1,
    `${slowTotal}`,
  );

  const spike = { carry: 0.5 };
  const dumped = spawnCountForFrame(spike, 100, 60_000, 32);
  check('a huge frame is capped', dumped === 32, `${dumped}`);
  check('and the excess is dropped, not carried', spike.carry === 0);

  check('zero rate spawns nothing', spawnCountForFrame({ carry: 0 }, 0, 16, 100) === 0);
  check('zero dt spawns nothing', spawnCountForFrame({ carry: 0.9 }, 100, 0, 100) === 0);
}

// ---------------------------------------------------------------------------
console.log('\nEmitter reach bounds every particle');
{
  const cases: [string, ParticleEffect][] = [
    ['still', { lifetime: 500, size: 8 }],
    [
      'fountain',
      {
        lifetime: [800, 1500],
        velocity: { spread: 30, speed: [60, 120] },
        forces: { gravity: [0, -250, 0] },
        size: 4,
      },
    ],
    [
      'smoke',
      {
        lifetime: 3000,
        spawn: { shape: 'disc', radius: 6 },
        velocity: { spread: 180, speed: [5, 20], radial: [0, 10] },
        forces: { gravity: [0, 15, 0], wind: [40, 0, 10], drag: 1.5 },
        size: [
          [0, 4],
          [1, 20],
        ],
        sizeVariation: [1, 2],
      },
    ],
    [
      'box burst',
      {
        lifetime: 1200,
        spawn: { shape: 'box', size: [20, 4, 20] },
        velocity: { spread: 180, speed: [0, 200] },
        forces: { drag: 4 },
      },
    ],
  ];
  const rng = createRng(99);
  const origin = { x: 0, y: 0, z: 0 };
  const offset = { x: 0, y: 0, z: 0 };
  const velocity = { x: 0, y: 0, z: 0 };
  const at = { x: 0, y: 0, z: 0 };
  for (const [label, definition] of cases) {
    const effect = effectOf(definition);
    const reach = emitterReach(effect);
    let worst = 0;
    for (let i = 0; i < 400; i++) {
      sampleSpawnOffset(effect, rng, offset);
      sampleVelocity(effect, effect.direction, offset, rng, velocity);
      for (let s = 0; s <= 20; s++) {
        const t = (effect.lifetimeMax / 1000) * (s / 20);
        particlePositionAt(effect, offset, velocity, t, at);
        // The particle's own half-size counts: its quad must be inside too.
        worst = Math.max(worst, distance(at, origin) + effect.maxSize * 0.5);
      }
    }
    check(
      `${label}`,
      worst <= reach + 1e-6,
      `furthest ${worst.toFixed(2)} vs reach ${reach.toFixed(2)}`,
    );
  }
  const windy = effectOf({ forces: { turbulence: 5 } });
  check(
    'turbulence widens the reach',
    emitterReach(windy) > emitterReach(effectOf({})),
  );
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
