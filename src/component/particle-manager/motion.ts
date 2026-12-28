/**
 * Particle motion: the CPU statement of what particle.vert computes.
 *
 * A particle's position is a closed-form function of its age, so nothing is
 * integrated frame to frame. With gravity `g`, air velocity (wind) `w`, and
 * drag `k` pulling velocity toward the wind:
 *
 *   dv/dt = g - k (v - w)
 *
 *   k = 0:  p(t) = p0 + v0 t + (1/2) g t^2
 *   k > 0:  p(t) = p0 + vT t + (v0 - vT) (1 - e^(-k t)) / k,   vT = w + g / k
 *
 * `vT` is the terminal velocity. `t` is in SECONDS here and in the shader;
 * records and clocks hold milliseconds and are converted at the boundary.
 *
 * The shader hard-codes the same expressions -- change both together.
 * `test:particle-motion` pins these against a numerically integrated
 * reference.
 *
 * TURBULENCE is deliberately not part of this function. It is a bounded,
 * seed-driven wander added in the shader, and the things the CPU needs motion
 * for (culling bounds) only need its bound, which `emitterReach` includes.
 *
 * A leaf module (type-only imports), so it runs headless.
 */
import type { NormalizedEffect, Vec3 } from './effect';

/** Below this, drag is treated as zero (the k > 0 form divides by it). */
export const DRAG_EPSILON = 1e-4;

/**
 * Position at age `seconds` of a particle spawned at `p0` with velocity `v0`
 * (world units per second), written to `out`. Excludes turbulence.
 */
export function particlePositionAt(
  effect: NormalizedEffect,
  p0: Vec3,
  v0: Vec3,
  seconds: number,
  out: Vec3,
): void {
  const t = seconds > 0 ? seconds : 0;
  const k = effect.drag;
  if (k < DRAG_EPSILON) {
    const half = 0.5 * t * t;
    out.x = p0.x + v0.x * t + effect.gravity.x * half;
    out.y = p0.y + v0.y * t + effect.gravity.y * half;
    out.z = p0.z + v0.z * t + effect.gravity.z * half;
    return;
  }
  const decay = (1 - Math.exp(-k * t)) / k;
  const tx = effect.wind.x + effect.gravity.x / k;
  const ty = effect.wind.y + effect.gravity.y / k;
  const tz = effect.wind.z + effect.gravity.z / k;
  out.x = p0.x + tx * t + (v0.x - tx) * decay;
  out.y = p0.y + ty * t + (v0.y - ty) * decay;
  out.z = p0.z + tz * t + (v0.z - tz) * decay;
}

/**
 * How far the turbulence wander can carry a particle from its path, in world
 * units. The shader's wander is the difference of two samples of a noise
 * whose components stay within +/-1.5, scaled by the effect's amplitude.
 */
export function turbulenceReach(effect: NormalizedEffect): number {
  return effect.turbulence * 3;
}

/**
 * A conservative bound on how far any particle of `effect` can be from its
 * emitter at any point in its life, in world units, including the spawn
 * shape, turbulence and the particle's own half-size. Used to cull an emitter
 * whose every possible particle is off screen, so it errs large.
 */
export function emitterReach(effect: NormalizedEffect): number {
  // Its particles are left behind wherever the camera has been: unbounded.
  if (effect.spawnShape === 'camera-volume') return Infinity;
  const t = effect.lifetimeMax / 1000;

  let spawn = 0;
  switch (effect.spawnShape) {
    case 'sphere':
    case 'disc':
      spawn = effect.spawnRadius;
      break;
    case 'box':
      spawn =
        0.5 *
        Math.hypot(effect.spawnSize.x, effect.spawnSize.y, effect.spawnSize.z);
      break;
    case 'line':
      spawn = Math.hypot(effect.spawnTo.x, effect.spawnTo.y, effect.spawnTo.z);
      break;
    default:
      spawn = 0;
  }

  const speed =
    Math.max(Math.abs(effect.speedMin), Math.abs(effect.speedMax)) +
    Math.max(Math.abs(effect.radialMin), Math.abs(effect.radialMax));
  const gravity = Math.hypot(
    effect.gravity.x,
    effect.gravity.y,
    effect.gravity.z,
  );

  let travel: number;
  const k = effect.drag;
  if (k < DRAG_EPSILON) {
    travel = speed * t + 0.5 * gravity * t * t;
  } else {
    // |p - p0| <= |vT| t + |v0 - vT| (1 - e^(-k t)) / k, and
    // |v0 - vT| <= |v0| + |vT|.
    const terminal =
      Math.hypot(effect.wind.x, effect.wind.y, effect.wind.z) + gravity / k;
    travel = terminal * t + ((speed + terminal) * (1 - Math.exp(-k * t))) / k;
  }

  return spawn + travel + turbulenceReach(effect) + effect.maxSize * 0.5;
}
