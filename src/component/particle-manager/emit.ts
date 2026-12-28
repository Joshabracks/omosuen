/**
 * Spawning: the random choices made once per particle, on the CPU.
 *
 * Where a particle starts and how fast it leaves are decided here and written
 * into its record; the shader never re-derives them. (Per-particle variation
 * in size, rotation and colour is the opposite: it comes from the record's
 * seed, hashed in the shader, and costs nothing here.)
 *
 * Everything takes an explicit random source, so an emitter with a seed is
 * reproducible.
 *
 * A leaf module (type-only imports), so it runs headless.
 */
import type { NormalizedEffect, Vec3 } from './effect';

/** A random source returning values in `[0, 1)`. */
export type Rng = () => number;

/** A small, fast, seedable generator (mulberry32). */
export function createRng(seed: number): Rng {
  let a = seed >>> 0;
  return (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A uniform value in `[min, max]`. */
export function sampleRange(min: number, max: number, rng: Rng): number {
  return min === max ? min : min + (max - min) * rng();
}

/** A uniformly distributed direction on the unit sphere. */
function sampleUnitSphere(rng: Rng, out: Vec3): void {
  const y = 1 - 2 * rng();
  const r = Math.sqrt(Math.max(0, 1 - y * y));
  const phi = 2 * Math.PI * rng();
  out.x = r * Math.cos(phi);
  out.y = y;
  out.z = r * Math.sin(phi);
}

/**
 * Where a particle appears, relative to its emitter, written to `out`.
 * Uniform over the shape's volume (sphere, box), area (disc) or length (line).
 */
export function sampleSpawnOffset(
  effect: NormalizedEffect,
  rng: Rng,
  out: Vec3,
): void {
  switch (effect.spawnShape) {
    case 'sphere': {
      sampleUnitSphere(rng, out);
      // Cube root: uniform in volume, not bunched at the centre.
      const r = effect.spawnRadius * Math.cbrt(rng());
      out.x *= r;
      out.y *= r;
      out.z *= r;
      return;
    }
    case 'disc': {
      // Square root: uniform in area. Flat on the XZ plane.
      const r = effect.spawnRadius * Math.sqrt(rng());
      const phi = 2 * Math.PI * rng();
      out.x = r * Math.cos(phi);
      out.y = 0;
      out.z = r * Math.sin(phi);
      return;
    }
    case 'box':
    case 'camera-volume':
      out.x = (rng() - 0.5) * effect.spawnSize.x;
      out.y = (rng() - 0.5) * effect.spawnSize.y;
      out.z = (rng() - 0.5) * effect.spawnSize.z;
      return;
    case 'line': {
      const t = rng();
      out.x = effect.spawnTo.x * t;
      out.y = effect.spawnTo.y * t;
      out.z = effect.spawnTo.z * t;
      return;
    }
    default:
      out.x = 0;
      out.y = 0;
      out.z = 0;
  }
}

const DEG_TO_RAD = Math.PI / 180;

/**
 * A particle's initial velocity in world units per second, written to `out`.
 *
 * `direction` is the centre of the emission cone (unit length) -- normally the
 * effect's own, or a caller's override such as a hit normal. The result is
 * uniform over the cone's solid angle. `spawnOffset` is where the particle
 * appeared relative to the emitter; the effect's `radial` speed pushes it
 * directly away from the emitter's centre along that offset (a particle at
 * the exact centre gets a random direction).
 */
export function sampleVelocity(
  effect: NormalizedEffect,
  direction: Vec3,
  spawnOffset: Vec3,
  rng: Rng,
  out: Vec3,
): void {
  const speed = sampleRange(effect.speedMin, effect.speedMax, rng);

  // A direction within `spread` degrees of +Y, uniform in solid angle...
  const cosMax = Math.cos(effect.spread * DEG_TO_RAD);
  const cosTheta = 1 - rng() * (1 - cosMax);
  const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
  const phi = 2 * Math.PI * rng();
  const lx = sinTheta * Math.cos(phi);
  const ly = cosTheta;
  const lz = sinTheta * Math.sin(phi);

  // ...rotated so +Y lands on `direction`. Build a basis around it; the
  // helper axis is whichever world axis is less aligned, so the cross product
  // never degenerates.
  const dx = direction.x;
  const dy = direction.y;
  const dz = direction.z;
  let ax = 1;
  let ay = 0;
  let az = 0;
  if (Math.abs(dx) > 0.9) {
    ax = 0;
    ay = 1;
  }
  // tangent = normalize(cross(direction, helper))
  let tx = dy * az - dz * ay;
  let ty = dz * ax - dx * az;
  let tz = dx * ay - dy * ax;
  const tLength = Math.hypot(tx, ty, tz) || 1;
  tx /= tLength;
  ty /= tLength;
  tz /= tLength;
  // bitangent = cross(tangent, direction)
  const bx = ty * dz - tz * dy;
  const by = tz * dx - tx * dz;
  const bz = tx * dy - ty * dx;

  out.x = (tx * lx + dx * ly + bx * lz) * speed;
  out.y = (ty * lx + dy * ly + by * lz) * speed;
  out.z = (tz * lx + dz * ly + bz * lz) * speed;

  if (effect.radialMin !== 0 || effect.radialMax !== 0) {
    const radial = sampleRange(effect.radialMin, effect.radialMax, rng);
    let ox = spawnOffset.x;
    let oy = spawnOffset.y;
    let oz = spawnOffset.z;
    const length = Math.hypot(ox, oy, oz);
    if (length > 1e-6) {
      ox /= length;
      oy /= length;
      oz /= length;
    } else {
      sampleUnitSphere(rng, radialScratch);
      ox = radialScratch.x;
      oy = radialScratch.y;
      oz = radialScratch.z;
    }
    out.x += ox * radial;
    out.y += oy * radial;
    out.z += oz * radial;
  }
}

const radialScratch: Vec3 = { x: 0, y: 0, z: 0 };

/** Carries the fraction of a particle a continuous emitter has not spawned yet. */
export interface RateState {
  carry: number;
}

/**
 * How many particles a continuous emitter spawns this frame.
 *
 * `rate` is particles per second and `dtMs` the frame's milliseconds. The
 * fractional remainder carries to the next frame, so a rate of 10 at 60 fps
 * is one particle every six frames, not zero forever.
 *
 * `maxPerFrame` bounds the answer. `dt` is uncapped in this engine -- a tab
 * that was in the background returns one very large frame -- and without the
 * bound that frame would spawn seconds' worth of particles at one instant.
 * The excess is dropped, not carried.
 */
export function spawnCountForFrame(
  state: RateState,
  rate: number,
  dtMs: number,
  maxPerFrame: number,
): number {
  if (rate <= 0 || dtMs <= 0) return 0;
  const exact = state.carry + (rate * dtMs) / 1000;
  const whole = Math.floor(exact);
  if (whole > maxPerFrame) {
    state.carry = 0;
    return Math.max(0, Math.floor(maxPerFrame));
  }
  state.carry = exact - whole;
  return whole;
}
