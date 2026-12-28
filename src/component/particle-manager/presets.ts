/**
 * Ready-made particle effects: starting points, not a fixed look.
 *
 * Nothing here is registered. Register one under a key of your own, changing
 * whatever you like on the way:
 *
 *   registerParticleEffect('campfire', {
 *     ...particlePresets.fire,
 *     rate: 60,
 *   });
 *
 * Sizes and speeds are in world units and assume a cell about 32 units wide;
 * scale `size`, `velocity.speed` and `forces` together for another scale.
 * The definitions are frozen, so a preset cannot be changed by accident for
 * everything else that uses it -- spread it into a new object, as above.
 *
 * A leaf module.
 */
import type { ParticleEffect } from './effect';

export type ParticlePresetName =
  | 'fire'
  | 'smoke'
  | 'sparks'
  | 'dust'
  | 'rain'
  | 'snow';

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

export const particlePresets: Readonly<
  Record<ParticlePresetName, ParticleEffect>
> = deepFreeze({
  /** A small flame: additive, rising, yellow to red. */
  fire: {
    look: { shape: 'soft-disc' },
    blend: 'additive',
    rate: 40,
    lifetime: [350, 650],
    spawn: { shape: 'disc', radius: 3 },
    velocity: { direction: [0, 1, 0], spread: 14, speed: [22, 40] },
    forces: { drag: 1.2, turbulence: 2, turbulenceFrequency: 2 },
    size: [
      [0, 9],
      [1, 2],
    ],
    sizeVariation: [0.7, 1.2],
    color: [
      [0, '#fff3b0'],
      [0.35, '#ff9a2e'],
      [1, '#b3200f'],
    ],
    opacity: [
      [0, 0.9],
      [0.7, 0.6],
      [1, 0],
    ],
    pixelSnap: 'position',
  },

  /** Slow grey smoke that swells and thins as it rises. Shaded by scene lights. */
  smoke: {
    look: { shape: 'soft-disc' },
    rate: 10,
    lifetime: [1600, 2600],
    spawn: { shape: 'disc', radius: 4 },
    velocity: { direction: [0, 1, 0], spread: 16, speed: [16, 28] },
    forces: { drag: 0.9, turbulence: 5, turbulenceFrequency: 0.5 },
    size: [
      [0, 8],
      [1, 30],
    ],
    sizeVariation: [0.8, 1.3],
    color: [
      [0, '#b8b8b8'],
      [1, '#6a6a6a'],
    ],
    opacity: [
      [0, 0],
      [0.15, 0.6],
      [1, 0],
    ],
    pixelSnap: 'none',
    lit: true,
    softness: 6,
  },

  /** A spray of hot sparks that arc and fall. Made for `burst`. */
  sparks: {
    look: { shape: 'square' },
    blend: 'additive',
    rate: 0,
    maxParticles: 96,
    lifetime: [350, 800],
    velocity: { direction: [0, 1, 0], spread: 65, speed: [60, 150] },
    forces: { gravity: [0, -320, 0], drag: 0.6 },
    size: [
      [0, 3],
      [1, 1],
    ],
    color: [
      [0, '#ffffff'],
      [0.3, '#ffd24a'],
      [1, '#ff5a1e'],
    ],
    opacity: [
      [0, 1],
      [0.8, 1],
      [1, 0],
    ],
  },

  /** A low puff kicked off the ground: footsteps, landings, impacts. Made for `burst`. */
  dust: {
    look: { shape: 'disc' },
    rate: 0,
    maxParticles: 64,
    lifetime: [450, 900],
    spawn: { shape: 'disc', radius: 3 },
    velocity: {
      direction: [0, 1, 0],
      spread: 80,
      speed: [8, 22],
      radial: [10, 26],
    },
    forces: { gravity: [0, -30, 0], drag: 2.5 },
    size: [
      [0, 3],
      [1, 8],
    ],
    sizeVariation: [0.7, 1.3],
    color: '#b9a98a',
    opacity: [
      [0, 0.7],
      [1, 0],
    ],
    lit: true,
  },

  /**
   * Rain over the whole view. Give the emitter a height well above the
   * ground (its position's Y); the drops follow the camera on X and Z and
   * stop at the first solid cell.
   */
  rain: {
    look: { shape: 'square' },
    rate: 260,
    lifetime: [700, 900],
    spawn: { shape: 'camera-volume', size: [900, 0, 900] },
    velocity: { direction: [-0.12, -1, 0], spread: 1, speed: [520, 600] },
    size: 2,
    color: '#a9c4e6',
    opacity: 0.7,
    pixelSnap: 'position',
    fog: 'particle',
    killOnSolid: true,
  },

  /** Snow over the whole view: as `rain`, slower and drifting. */
  snow: {
    look: { shape: 'disc' },
    rate: 90,
    lifetime: [5000, 6500],
    spawn: { shape: 'camera-volume', size: [900, 0, 900] },
    velocity: { direction: [0, -1, 0], spread: 8, speed: [38, 60] },
    forces: { turbulence: 10, turbulenceFrequency: 0.25 },
    size: 3,
    sizeVariation: [0.6, 1.2],
    color: '#ffffff',
    opacity: [
      [0, 0],
      [0.08, 0.9],
      [1, 0.9],
    ],
    fog: 'particle',
    killOnSolid: true,
  },
} satisfies Record<ParticlePresetName, ParticleEffect>);
