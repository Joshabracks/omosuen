/**
 * Scene lights for `lit: true` particle effects, as the particle shader
 * reads them. A leaf module: no GL, no component imports.
 *
 * A lit particle is shaded at its centre, in the vertex shader, by
 *
 *   base light  +  up to four positional lights chosen for its EMITTER
 *
 * The base light is ambient plus every directional light, folded into one
 * colour on the CPU: a particle is a camera-facing dot with no surface, so
 * directional light is taken as it falls on level ground (normal +Y), which
 * keeps smoke as bright as the floor it drifts over. Point and spot lights
 * both act by distance alone, with the terrain shader's falloff.
 *
 * The four positional lights are picked per emitter row, not per particle:
 * the ones whose lit sphere is nearest the emitter. That is the cap that
 * keeps the cost flat however many lights a scene has; its price is that a
 * particle which has travelled far from its emitter can miss a light it has
 * wandered into.
 *
 * The table layout is hard-coded again in particle.vert.
 */

/** Texels (RGBA32F) per light: (x, y, z, radius), (r, g, b, hardness). */
export const PARTICLE_LIGHT_TEXELS = 2;
export const PARTICLE_LIGHT_FLOATS = PARTICLE_LIGHT_TEXELS * 4;
/** Positional lights one emitter's particles can be shaded by. */
export const PARTICLE_LIGHTS_PER_EMITTER = 4;

export interface ParticleLightTable {
  /** `count` lights of `PARTICLE_LIGHT_FLOATS` each; colour is pre-multiplied by brightness. */
  data: Float32Array;
  count: number;
  /** Ambient plus level-ground directional light. */
  base: [number, number, number];
}

export function createParticleLightTable(): ParticleLightTable {
  return {
    data: new Float32Array(16 * PARTICLE_LIGHT_FLOATS),
    count: 0,
    base: [1, 1, 1],
  };
}

export function resetParticleLightTable(table: ParticleLightTable): void {
  table.count = 0;
  table.base[0] = 0;
  table.base[1] = 0;
  table.base[2] = 0;
}

/** Adds ambient light (colour already scaled by brightness) to the base. */
export function addBaseLight(
  table: ParticleLightTable,
  r: number,
  g: number,
  b: number,
): void {
  table.base[0] += r;
  table.base[1] += g;
  table.base[2] += b;
}

/**
 * Adds a directional light to the base, as it falls on level ground.
 * `(dx, dy, dz)` is the direction the light travels, any length.
 */
export function addDirectionalLight(
  table: ParticleLightTable,
  dx: number,
  dy: number,
  dz: number,
  r: number,
  g: number,
  b: number,
): void {
  const length = Math.hypot(dx, dy, dz);
  if (!(length > 1e-9)) return;
  const facing = Math.max(0, -dy / length);
  addBaseLight(table, r * facing, g * facing, b * facing);
}

/** Adds a point or spot light. Colour is already scaled by brightness. */
export function addPositionalLight(
  table: ParticleLightTable,
  x: number,
  y: number,
  z: number,
  radius: number,
  hardness: number,
  r: number,
  g: number,
  b: number,
): void {
  if (!(radius > 0)) return;
  const needed = (table.count + 1) * PARTICLE_LIGHT_FLOATS;
  if (needed > table.data.length) {
    const grown = new Float32Array(table.data.length * 2);
    grown.set(table.data);
    table.data = grown;
  }
  const o = table.count++ * PARTICLE_LIGHT_FLOATS;
  const d = table.data;
  d[o] = x;
  d[o + 1] = y;
  d[o + 2] = z;
  d[o + 3] = radius;
  d[o + 4] = r;
  d[o + 5] = g;
  d[o + 6] = b;
  d[o + 7] = hardness;
}

const pickGap = new Float64Array(PARTICLE_LIGHTS_PER_EMITTER);

/**
 * Writes into `out[offset .. offset + 4)` the indices of the lights whose lit
 * sphere is nearest `(x, y, z)` (nearest first; inside a sphere counts as
 * nearer than outside any), padding with -1.
 */
export function pickParticleLights(
  table: ParticleLightTable,
  x: number,
  y: number,
  z: number,
  out: Float32Array,
  offset: number,
): void {
  const n = PARTICLE_LIGHTS_PER_EMITTER;
  let held = 0;
  const d = table.data;
  for (let i = 0; i < table.count; i++) {
    const o = i * PARTICLE_LIGHT_FLOATS;
    const gap = Math.hypot(d[o] - x, d[o + 1] - y, d[o + 2] - z) - d[o + 3];
    if (held === n && gap >= pickGap[n - 1]) continue;
    // Insertion into the short sorted list.
    let at = held < n ? held++ : n - 1;
    while (at > 0 && pickGap[at - 1] > gap) {
      pickGap[at] = pickGap[at - 1];
      out[offset + at] = out[offset + at - 1];
      at--;
    }
    pickGap[at] = gap;
    out[offset + at] = i;
  }
  for (let i = held; i < n; i++) out[offset + i] = -1;
}

/** The terrain shader's falloff: full inside `radius * hardness`, zero at `radius`. */
function attenuate(dist: number, radius: number, hardness: number): number {
  const inner = radius * hardness;
  if (dist <= inner) return 1;
  if (dist >= radius) return 0;
  const t = (dist - inner) / (radius - inner);
  return 1 - t * t * (3 - 2 * t);
}

/**
 * The light a lit particle at `(x, y, z)` receives from `table.base` and the
 * four lights at `indices[offset ..]`: the CPU mirror of particle.vert.
 */
export function particleLightAt(
  table: ParticleLightTable,
  indices: ArrayLike<number>,
  offset: number,
  x: number,
  y: number,
  z: number,
): [number, number, number] {
  const light: [number, number, number] = [
    table.base[0],
    table.base[1],
    table.base[2],
  ];
  const d = table.data;
  for (let k = 0; k < PARTICLE_LIGHTS_PER_EMITTER; k++) {
    const index = indices[offset + k];
    if (index < 0) continue;
    const o = index * PARTICLE_LIGHT_FLOATS;
    const dist = Math.hypot(d[o] - x, d[o + 1] - y, d[o + 2] - z);
    const a = attenuate(dist, d[o + 3], d[o + 7]);
    light[0] += d[o + 4] * a;
    light[1] += d[o + 5] * a;
    light[2] += d[o + 6] * a;
  }
  return light;
}
