/**
 * Particle effect definitions: the plain, JSON-safe description of how one
 * kind of particle is spawned, moves and looks.
 *
 * A definition is DATA, never code: curves are keyframe arrays, colours are
 * strings or tuples, and behaviour is chosen with enums. That is what lets a
 * scene that references an effect be saved and loaded.
 *
 * `normalizeEffect` is the single statement of the defaults. Everything
 * downstream (spawning, the CPU motion mirror, the packed row the shader
 * reads) works from a `NormalizedEffect`, never from the raw definition.
 *
 * UNITS: durations are MILLISECONDS (`lifetime`), matching `dt`, `timer` and
 * `animation-controller`. Rates, speeds and accelerations are PER SECOND
 * (`rate` in particles/s, speed in world units/s, gravity in units/s^2),
 * because per-millisecond values are unusably small. Angles are degrees.
 *
 * A leaf module: no imports, so it runs headless.
 */

// ---------------------------------------------------------------------------
// Definition (what a developer writes)
// ---------------------------------------------------------------------------

/** A fixed value, or `[min, max]` sampled uniformly per particle. */
export type Range = number | [number, number];
/** A vector as a tuple or an `{x, y, z}` object. */
export type VecInput =
  | [number, number, number]
  | { x: number; y: number; z: number };
/** `[position 0..1 over the particle's life, value]`. */
export type CurveKey = [number, number];
/** A colour as `#rgb` / `#rrggbb`, or an `[r, g, b]` tuple in 0-1. */
export type ColorInput = string | [number, number, number];
/** `[position 0..1 over the particle's life, colour]`. */
export type ColorKey = [number, ColorInput];

export type ParticleShape = 'square' | 'disc' | 'soft-disc';
export type ParticleBlend = 'alpha' | 'additive';
export type ParticleLayer = 'overlay' | 'world';
export type ParticlePixelSnap = 'full' | 'position' | 'none';
export type ParticleFog = 'emitter' | 'particle' | 'ignore';
export type ParticleSpawnShape =
  | 'point'
  | 'sphere'
  | 'box'
  | 'disc'
  | 'line'
  | 'camera-volume';

/** The most frames one effect's flipbook can hold. particle.vert hard-codes it. */
export const PARTICLE_MAX_FRAMES = 16;

export interface ParticleEffect {
  /** What one particle looks like. Default: a soft disc. */
  look?: {
    shape?: ParticleShape;
    /**
     * Draw a frame of this texture map (its `textureMapKey`) instead of a
     * shape, multiplied by `color`. Every textured effect drawn together
     * must be on one atlas page.
     */
    texture?: string;
    /**
     * Which frame of `texture`: one index, or a list (at most 16) played as
     * a flipbook. Default 0.
     */
    frames?: number | number[];
    /**
     * Flipbook speed in frames per SECOND, looping. 0 (default) plays the
     * list once over the particle's life.
     */
    fps?: number;
  };
  /** `'alpha'` (default) or `'additive'` (glows, order-independent). */
  blend?: ParticleBlend;
  /**
   * `'overlay'` (default): drawn over every sprite. `'world'`: sorted with
   * sprites, one depth key per emitter.
   */
  layer?: ParticleLayer;
  /** How long a particle lives, in MILLISECONDS. Default 1000. */
  lifetime?: Range;
  /** Particles per SECOND from a continuous emitter. Default 10. */
  rate?: number;
  /**
   * The most particles one emitter of this effect can have alive. Default:
   * `rate x longest lifetime`, with room for one burst.
   */
  maxParticles?: number;
  /** Where particles appear, relative to the emitter. Default: a point. */
  spawn?: {
    shape?: ParticleSpawnShape;
    /** `sphere` and `disc` (a disc lies flat on XZ). World units. */
    radius?: number;
    /**
     * `box` and `camera-volume`: full extent on each axis. World units.
     * A `camera-volume` is a box that follows the camera on X and Z (its
     * height is the emitter's own), for weather: size it to cover the view.
     */
    size?: VecInput;
    /** `line`: the far end, relative to the emitter. */
    to?: VecInput;
  };
  /** Initial velocity. */
  velocity?: {
    /** Centre of the emission cone. Default straight up, `[0, 1, 0]`. */
    direction?: VecInput;
    /** Half-angle of the cone in DEGREES. 0 = a line, 180 = every direction. */
    spread?: number;
    /** Speed along the cone, world units per SECOND. Default 0. */
    speed?: Range;
    /** Extra speed directly away from the emitter's centre, units per SECOND. */
    radial?: Range;
  };
  forces?: {
    /** Constant acceleration, world units per SECOND squared. */
    gravity?: VecInput;
    /**
     * Velocity of the air, world units per SECOND. A particle is pulled
     * toward it by `drag`, so wind does nothing while `drag` is 0.
     */
    wind?: VecInput;
    /** How quickly velocity decays toward the wind, per SECOND. Default 0. */
    drag?: number;
    /** How far a particle wanders off its path, in world units. Default 0. */
    turbulence?: number;
    /** Wander cycles per SECOND. Default 1. */
    turbulenceFrequency?: number;
  };
  /** Size in world units: a constant, or a curve over the particle's life. */
  size?: number | CurveKey[];
  /** Per-particle multiplier on `size`. Default 1. */
  sizeVariation?: Range;
  /** Colour: a constant, or a gradient over the particle's life. */
  color?: ColorInput | ColorKey[];
  /** Opacity 0-1: a constant, or a curve over the particle's life. */
  opacity?: number | CurveKey[];
  /** Starting rotation in DEGREES. Default 0. */
  rotation?: Range;
  /** Rotation speed in DEGREES per SECOND. Default 0. */
  spin?: Range;
  /**
   * Quantise the colour gradient to this many flat steps (a retro, banded
   * look). 0 (default) leaves it smooth.
   */
  colorSteps?: number;
  /**
   * `'full'` (default): position and size snap to terrain's pixel grid and
   * the particle is drawn in whole terrain pixels. `'position'`: position and
   * size only. `'none'`: crisp, like a sprite.
   */
  pixelSnap?: ParticlePixelSnap;
  /**
   * `'emitter'` (default): hidden with its emitter. `'particle'`: each
   * particle is tested by distance (no line of sight). `'ignore'`: drawn
   * regardless of fog.
   */
  fog?: ParticleFog;
  /** Shaded by scene lights. Default false (self-lit). */
  lit?: boolean;
  /**
   * Fade out within this many world units of the terrain behind the
   * particle, hiding the hard line where they meet. 0 (default) is off.
   */
  softness?: number;
  /**
   * Hidden while inside a solid cell. Default false. A particle has no
   * memory, so one that passes right through a wall shows again beyond it.
   */
  killOnSolid?: boolean;
}

// ---------------------------------------------------------------------------
// Normalized form
// ---------------------------------------------------------------------------

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** Samples in each baked curve. The shader hard-codes the same number. */
export const PARTICLE_LUT_SAMPLES = 16;

export interface NormalizedEffect {
  shape: ParticleShape;
  blend: ParticleBlend;
  layer: ParticleLayer;
  /** Milliseconds. */
  lifetimeMin: number;
  lifetimeMax: number;
  /** Particles per second. */
  rate: number;
  maxParticles: number;
  spawnShape: ParticleSpawnShape;
  spawnRadius: number;
  spawnSize: Vec3;
  spawnTo: Vec3;
  /** Unit length. */
  direction: Vec3;
  /** Degrees, 0-180. */
  spread: number;
  speedMin: number;
  speedMax: number;
  radialMin: number;
  radialMax: number;
  gravity: Vec3;
  wind: Vec3;
  drag: number;
  turbulence: number;
  turbulenceFrequency: number;
  sizeVariationMin: number;
  sizeVariationMax: number;
  /** Radians. */
  rotationMin: number;
  rotationMax: number;
  /** Radians per second. */
  spinMin: number;
  spinMax: number;
  colorSteps: number;
  pixelSnap: ParticlePixelSnap;
  fog: ParticleFog;
  lit: boolean;
  softness: number;
  killOnSolid: boolean;
  /** `textureMapKey` of the texture map drawn, or null for a plain shape. */
  texture: string | null;
  /** Frame indices of `texture`, 1 to `PARTICLE_MAX_FRAMES` of them. */
  frames: number[];
  /** Flipbook frames per second; 0 = once over the particle's life. */
  frameRate: number;
  /** RGBA over life, `PARTICLE_LUT_SAMPLES x 4`; opacity is the alpha. */
  colorLut: Float32Array;
  /** Size in world units over life, `PARTICLE_LUT_SAMPLES` values. */
  sizeLut: Float32Array;
  /** Largest value in `sizeLut` times the largest size variation. */
  maxSize: number;
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readRange(
  value: Range | undefined,
  fallback: number,
): [number, number] {
  if (Array.isArray(value)) {
    const a = finite(value[0], fallback);
    const b = finite(value[1], a);
    return a <= b ? [a, b] : [b, a];
  }
  const v = finite(value, fallback);
  return [v, v];
}

function readVec(value: VecInput | undefined, fallback: Vec3): Vec3 {
  if (Array.isArray(value)) {
    return {
      x: finite(value[0], fallback.x),
      y: finite(value[1], fallback.y),
      z: finite(value[2], fallback.z),
    };
  }
  if (value && typeof value === 'object') {
    return {
      x: finite(value.x, fallback.x),
      y: finite(value.y, fallback.y),
      z: finite(value.z, fallback.z),
    };
  }
  return { x: fallback.x, y: fallback.y, z: fallback.z };
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Parses a colour to RGB in 0-1, or null when it is not one. */
export function parseColor(input: unknown): [number, number, number] | null {
  if (Array.isArray(input)) {
    if (input.length < 3) return null;
    const r = finite(input[0], NaN);
    const g = finite(input[1], NaN);
    const b = finite(input[2], NaN);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return [clamp01(r), clamp01(g), clamp01(b)];
  }
  if (typeof input !== 'string') return null;
  const hex = input.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
  if (hex.length === 3) {
    return [
      parseInt(hex[0] + hex[0], 16) / 255,
      parseInt(hex[1] + hex[1], 16) / 255,
      parseInt(hex[2] + hex[2], 16) / 255,
    ];
  }
  if (hex.length === 6) {
    return [
      parseInt(hex.slice(0, 2), 16) / 255,
      parseInt(hex.slice(2, 4), 16) / 255,
      parseInt(hex.slice(4, 6), 16) / 255,
    ];
  }
  return null;
}

/** Keys sorted by position and clamped to 0-1; never empty. */
function readCurve(
  value: number | CurveKey[] | undefined,
  fallback: number,
): CurveKey[] {
  if (Array.isArray(value)) {
    const keys: CurveKey[] = [];
    for (const key of value) {
      if (!Array.isArray(key)) continue;
      const at = finite(key[0], NaN);
      const v = finite(key[1], NaN);
      if (Number.isNaN(at) || Number.isNaN(v)) continue;
      keys.push([clamp01(at), v]);
    }
    if (keys.length > 0) return keys.sort((a, b) => a[0] - b[0]);
  }
  return [[0, finite(value, fallback)]];
}

function sampleCurve(keys: CurveKey[], t: number): number {
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    if (t <= keys[i][0]) {
      const span = keys[i][0] - keys[i - 1][0];
      const f = span > 0 ? (t - keys[i - 1][0]) / span : 1;
      return keys[i - 1][1] + (keys[i][1] - keys[i - 1][1]) * f;
    }
  }
  return keys[keys.length - 1][1];
}

type RgbKey = [number, [number, number, number]];

function readGradient(
  value: ColorInput | ColorKey[] | undefined,
  warn: (message: string) => void,
): RgbKey[] {
  const white: [number, number, number] = [1, 1, 1];
  if (value === undefined) return [[0, white]];
  const single = parseColor(value);
  if (single) return [[0, single]];
  if (Array.isArray(value)) {
    const keys: RgbKey[] = [];
    for (const key of value as unknown[]) {
      if (!Array.isArray(key)) continue;
      const at = finite(key[0], NaN);
      const rgb = parseColor(key[1]);
      if (Number.isNaN(at) || !rgb) {
        warn(`ignoring colour key ${JSON.stringify(key)}`);
        continue;
      }
      keys.push([clamp01(at), rgb]);
    }
    if (keys.length > 0) return keys.sort((a, b) => a[0] - b[0]);
  }
  warn(`colour ${JSON.stringify(value)} is not valid; using white`);
  return [[0, white]];
}

function sampleGradient(
  keys: RgbKey[],
  t: number,
  out: Float32Array,
  offset: number,
): void {
  let a = keys[0];
  let b = keys[0];
  let f = 0;
  if (t > keys[0][0]) {
    a = keys[keys.length - 1];
    b = a;
    for (let i = 1; i < keys.length; i++) {
      if (t <= keys[i][0]) {
        a = keys[i - 1];
        b = keys[i];
        const span = b[0] - a[0];
        f = span > 0 ? (t - a[0]) / span : 1;
        break;
      }
    }
  }
  out[offset] = a[1][0] + (b[1][0] - a[1][0]) * f;
  out[offset + 1] = a[1][1] + (b[1][1] - a[1][1]) * f;
  out[offset + 2] = a[1][2] + (b[1][2] - a[1][2]) * f;
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
  field: string,
  warn: (message: string) => void,
): T {
  if (value === undefined) return fallback;
  if (
    typeof value === 'string' &&
    (allowed as readonly string[]).includes(value)
  )
    return value as T;
  warn(
    `${field} ${JSON.stringify(value)} is not one of ${allowed.join(', ')}; ` +
      `using '${fallback}'`,
  );
  return fallback;
}

// ---------------------------------------------------------------------------
// normalizeEffect
// ---------------------------------------------------------------------------

const DEG_TO_RAD = Math.PI / 180;

/** A lifetime below this is almost certainly seconds given by mistake. */
const SUSPICIOUS_LIFETIME_MS = 20;

/**
 * Resolves a definition into its full form, filling every default. Never
 * throws: a bad field is replaced by its default and reported through `warn`
 * (which defaults to `console.warn`, prefixed with the effect's `label`).
 */
export function normalizeEffect(
  definition: ParticleEffect,
  label = 'effect',
  warn?: (message: string) => void,
): NormalizedEffect {
  const report =
    warn ??
    ((message: string): void =>
      console.warn(`[particles] ${label}: ${message}`));
  const def: ParticleEffect =
    definition && typeof definition === 'object' ? definition : {};

  let [lifetimeMin, lifetimeMax] = readRange(def.lifetime, 1000);
  if (lifetimeMax <= 0) {
    report('lifetime must be above 0 ms; using 1000');
    lifetimeMin = 1000;
    lifetimeMax = 1000;
  } else if (lifetimeMax < SUSPICIOUS_LIFETIME_MS) {
    report(
      `lifetime ${lifetimeMax} is in MILLISECONDS and will be barely ` +
        'visible; multiply by 1000 if seconds were meant',
    );
  }
  lifetimeMin = Math.max(lifetimeMin, 1);
  lifetimeMax = Math.max(lifetimeMax, lifetimeMin);

  const rate = Math.max(0, finite(def.rate, 10));

  const spawn = def.spawn ?? {};
  const velocity = def.velocity ?? {};
  const forces = def.forces ?? {};

  let direction = readVec(velocity.direction, { x: 0, y: 1, z: 0 });
  const dirLength = Math.hypot(direction.x, direction.y, direction.z);
  if (dirLength > 1e-9) {
    direction = {
      x: direction.x / dirLength,
      y: direction.y / dirLength,
      z: direction.z / dirLength,
    };
  } else {
    direction = { x: 0, y: 1, z: 0 };
  }

  const [speedMin, speedMax] = readRange(velocity.speed, 0);
  const [radialMin, radialMax] = readRange(velocity.radial, 0);

  const drag = Math.max(0, finite(forces.drag, 0));
  const wind = readVec(forces.wind, { x: 0, y: 0, z: 0 });
  if (drag === 0 && (wind.x !== 0 || wind.y !== 0 || wind.z !== 0)) {
    report('forces.wind has no effect while forces.drag is 0');
  }

  const [sizeVariationMin, sizeVariationMax] = readRange(def.sizeVariation, 1);
  const [rotationMin, rotationMax] = readRange(def.rotation, 0);
  const [spinMin, spinMax] = readRange(def.spin, 0);
  const colorSteps = Math.max(0, Math.floor(finite(def.colorSteps, 0)));

  // Bake the curves. With `colorSteps`, each sample takes the colour of its
  // step, so the gradient is flat inside a step; the shader then reads the
  // table without interpolating.
  const sizeKeys = readCurve(def.size, 4);
  const opacityKeys = readCurve(def.opacity, 1);
  const gradient = readGradient(def.color, report);
  const colorLut = new Float32Array(PARTICLE_LUT_SAMPLES * 4);
  const sizeLut = new Float32Array(PARTICLE_LUT_SAMPLES);
  let maxCurveSize = 0;
  for (let i = 0; i < PARTICLE_LUT_SAMPLES; i++) {
    const t = i / (PARTICLE_LUT_SAMPLES - 1);
    let colorT = t;
    if (colorSteps > 0) {
      const step = Math.min(
        colorSteps - 1,
        Math.floor((i * colorSteps) / PARTICLE_LUT_SAMPLES),
      );
      colorT = colorSteps > 1 ? step / (colorSteps - 1) : 0;
    }
    sampleGradient(gradient, colorT, colorLut, i * 4);
    colorLut[i * 4 + 3] = clamp01(sampleCurve(opacityKeys, t));
    sizeLut[i] = Math.max(0, sampleCurve(sizeKeys, t));
    if (sizeLut[i] > maxCurveSize) maxCurveSize = sizeLut[i];
  }

  const look = def.look ?? {};
  const texture =
    typeof look.texture === 'string' && look.texture !== ''
      ? look.texture
      : null;
  let frames: number[] = (
    Array.isArray(look.frames) ? look.frames : [look.frames]
  )
    .map((f) => Math.floor(finite(f, NaN)))
    .filter((f) => f >= 0);
  if (frames.length === 0) frames = [0];
  if (frames.length > PARTICLE_MAX_FRAMES) {
    report(
      `look.frames has ${frames.length} frames; only the first ` +
        `${PARTICLE_MAX_FRAMES} are used`,
    );
    frames = frames.slice(0, PARTICLE_MAX_FRAMES);
  }

  const defaultCap = Math.ceil((rate * lifetimeMax) / 1000) + 64;
  const maxParticles = Math.max(
    1,
    Math.floor(finite(def.maxParticles, defaultCap)),
  );

  return {
    shape: oneOf(
      look.shape,
      ['square', 'disc', 'soft-disc'] as const,
      'soft-disc',
      'look.shape',
      report,
    ),
    blend: oneOf(
      def.blend,
      ['alpha', 'additive'] as const,
      'alpha',
      'blend',
      report,
    ),
    layer: oneOf(
      def.layer,
      ['overlay', 'world'] as const,
      'overlay',
      'layer',
      report,
    ),
    lifetimeMin,
    lifetimeMax,
    rate,
    maxParticles,
    spawnShape: oneOf(
      spawn.shape,
      ['point', 'sphere', 'box', 'disc', 'line', 'camera-volume'] as const,
      'point',
      'spawn.shape',
      report,
    ),
    spawnRadius: Math.max(0, finite(spawn.radius, 0)),
    spawnSize: readVec(spawn.size, { x: 0, y: 0, z: 0 }),
    spawnTo: readVec(spawn.to, { x: 0, y: 0, z: 0 }),
    direction,
    spread: Math.min(180, Math.max(0, finite(velocity.spread, 0))),
    speedMin,
    speedMax,
    radialMin,
    radialMax,
    gravity: readVec(forces.gravity, { x: 0, y: 0, z: 0 }),
    wind,
    drag,
    turbulence: Math.max(0, finite(forces.turbulence, 0)),
    turbulenceFrequency: Math.max(0, finite(forces.turbulenceFrequency, 1)),
    sizeVariationMin: Math.max(0, sizeVariationMin),
    sizeVariationMax: Math.max(0, sizeVariationMax),
    rotationMin: rotationMin * DEG_TO_RAD,
    rotationMax: rotationMax * DEG_TO_RAD,
    spinMin: spinMin * DEG_TO_RAD,
    spinMax: spinMax * DEG_TO_RAD,
    colorSteps,
    pixelSnap: oneOf(
      def.pixelSnap,
      ['full', 'position', 'none'] as const,
      'full',
      'pixelSnap',
      report,
    ),
    fog: oneOf(
      def.fog,
      ['emitter', 'particle', 'ignore'] as const,
      'emitter',
      'fog',
      report,
    ),
    lit: def.lit === true,
    softness: Math.max(0, finite(def.softness, 0)),
    killOnSolid: def.killOnSolid === true,
    texture,
    frames,
    frameRate: Math.max(0, finite(look.fps, 0)),
    colorLut,
    sizeLut,
    maxSize: maxCurveSize * Math.max(sizeVariationMax, 0),
  };
}

// ---------------------------------------------------------------------------
// Baked-curve lookup (CPU mirror of the shader's)
// ---------------------------------------------------------------------------

/**
 * Size at normalized life `t`, interpolated between table samples exactly as
 * particle.vert does.
 */
export function sampleSizeLut(effect: NormalizedEffect, t: number): number {
  const x = clamp01(t) * (PARTICLE_LUT_SAMPLES - 1);
  const i = Math.min(PARTICLE_LUT_SAMPLES - 2, Math.floor(x));
  const f = x - i;
  return effect.sizeLut[i] + (effect.sizeLut[i + 1] - effect.sizeLut[i]) * f;
}

/**
 * RGBA at normalized life `t`, written to `out[0..3]`. Interpolated between
 * table samples, or the nearest sample when the effect has `colorSteps`.
 */
export function sampleColorLut(
  effect: NormalizedEffect,
  t: number,
  out: Float32Array | number[],
): void {
  const x = clamp01(t) * (PARTICLE_LUT_SAMPLES - 1);
  if (effect.colorSteps > 0) {
    const n = Math.min(PARTICLE_LUT_SAMPLES - 1, Math.floor(x + 0.5)) * 4;
    for (let c = 0; c < 4; c++) out[c] = effect.colorLut[n + c];
    return;
  }
  const i = Math.min(PARTICLE_LUT_SAMPLES - 2, Math.floor(x));
  const f = x - i;
  for (let c = 0; c < 4; c++) {
    const a = effect.colorLut[i * 4 + c];
    out[c] = a + (effect.colorLut[(i + 1) * 4 + c] - a) * f;
  }
}

// ---------------------------------------------------------------------------
// Packed row (what the shader reads)
// ---------------------------------------------------------------------------

/** Texels (RGBA32F) per effect row. particle.vert hard-codes the same. */
export const PARTICLE_EFFECT_TEXELS = 48;
export const PARTICLE_EFFECT_FLOATS = PARTICLE_EFFECT_TEXELS * 4;

/** Float offsets of each texel within an effect row. */
export const EFFECT_OFFSET_GRAVITY_DRAG = 0; // gravity x, y, z, drag
export const EFFECT_OFFSET_WIND_TURBULENCE = 4; // wind x, y, z, turbulence
export const EFFECT_OFFSET_MOTION = 8; // turbulence freq, spin min, spin max, rotation min
export const EFFECT_OFFSET_VARIATION = 12; // rotation max, size var min, size var max, softness
export const EFFECT_OFFSET_FRAME = 16; // frame count (0 = a plain shape), flipbook fps, -, -
export const EFFECT_OFFSET_LOOK = 20; // -, -, shape, additive
export const EFFECT_OFFSET_MODES = 24; // pixel snap, fog, lit, kill on solid
export const EFFECT_OFFSET_FLAGS = 28; // nearest colour lookup, -, -, -
export const EFFECT_OFFSET_COLOR_LUT = 32; // 16 texels of RGBA
export const EFFECT_OFFSET_SIZE_LUT = 96; // 4 texels, 4 sizes each
/**
 * 16 texels: each frame's atlas rect (minU, minV, maxU, maxV). These, and the
 * frame count, are written by the RENDERER (camera/render/particle-frames.ts)
 * -- only it knows where the atlas has put a frame -- so `packEffect` leaves
 * a textured effect as a plain shape until the renderer has seen it.
 */
export const EFFECT_OFFSET_FRAME_RECTS = 128;

/** Enum values as the shader sees them. */
export const EFFECT_SHAPE_CODE: Record<ParticleShape, number> = {
  square: 0,
  disc: 1,
  'soft-disc': 2,
};
export const EFFECT_SNAP_CODE: Record<ParticlePixelSnap, number> = {
  none: 0,
  position: 1,
  full: 2,
};
export const EFFECT_FOG_CODE: Record<ParticleFog, number> = {
  emitter: 0,
  particle: 1,
  ignore: 2,
};

/** Writes `effect`'s row into `out` starting at float `offset`. */
export function packEffect(
  effect: NormalizedEffect,
  out: Float32Array,
  offset: number,
): void {
  out.fill(0, offset, offset + PARTICLE_EFFECT_FLOATS);

  let o = offset + EFFECT_OFFSET_GRAVITY_DRAG;
  out[o] = effect.gravity.x;
  out[o + 1] = effect.gravity.y;
  out[o + 2] = effect.gravity.z;
  out[o + 3] = effect.drag;

  o = offset + EFFECT_OFFSET_WIND_TURBULENCE;
  out[o] = effect.wind.x;
  out[o + 1] = effect.wind.y;
  out[o + 2] = effect.wind.z;
  out[o + 3] = effect.turbulence;

  o = offset + EFFECT_OFFSET_MOTION;
  out[o] = effect.turbulenceFrequency;
  out[o + 1] = effect.spinMin;
  out[o + 2] = effect.spinMax;
  out[o + 3] = effect.rotationMin;

  o = offset + EFFECT_OFFSET_VARIATION;
  out[o] = effect.rotationMax;
  out[o + 1] = effect.sizeVariationMin;
  out[o + 2] = effect.sizeVariationMax;
  out[o + 3] = effect.softness;

  o = offset + EFFECT_OFFSET_LOOK;
  out[o + 2] = EFFECT_SHAPE_CODE[effect.shape];
  out[o + 3] = effect.blend === 'additive' ? 1 : 0;

  o = offset + EFFECT_OFFSET_MODES;
  out[o] = EFFECT_SNAP_CODE[effect.pixelSnap];
  out[o + 1] = EFFECT_FOG_CODE[effect.fog];
  out[o + 2] = effect.lit ? 1 : 0;
  out[o + 3] = effect.killOnSolid ? 1 : 0;

  out[offset + EFFECT_OFFSET_FLAGS] = effect.colorSteps > 0 ? 1 : 0;

  out.set(effect.colorLut, offset + EFFECT_OFFSET_COLOR_LUT);
  out.set(effect.sizeLut, offset + EFFECT_OFFSET_SIZE_LUT);
}

// ---------------------------------------------------------------------------
// Global registry
// ---------------------------------------------------------------------------

const registeredEffects = new Map<string, NormalizedEffect>();

/**
 * Registers an effect under `key` for every scene, replacing any earlier one.
 * The definition is validated and resolved here, so a mistake is reported
 * where it was made, not when the first particle spawns. Returns the resolved
 * form.
 *
 * A `particle-manager`'s own `effects` take precedence over this registry.
 */
export function registerParticleEffect(
  key: string,
  definition: ParticleEffect,
): NormalizedEffect {
  const effect = normalizeEffect(definition, `effect "${key}"`);
  registeredEffects.set(key, effect);
  return effect;
}

/** The globally registered effect under `key`, or undefined. */
export function registeredParticleEffect(
  key: string,
): NormalizedEffect | undefined {
  return registeredEffects.get(key);
}

/** Removes a globally registered effect. Returns whether there was one. */
export function unregisterParticleEffect(key: string): boolean {
  return registeredEffects.delete(key);
}
