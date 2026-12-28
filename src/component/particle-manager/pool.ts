/**
 * The particle pool: every particle record of one manager, in one flat
 * Float32Array laid out exactly as the RGBA32F texture the shader reads.
 *
 * A particle is STATELESS. Its record is written once, at spawn, and never
 * touched again: the vertex shader derives position, size and colour from the
 * particle's age. So a frame in which nothing spawns changes nothing here and
 * uploads nothing, whatever the particle count.
 *
 * The pool has two regions, because the two draw layers need different things:
 *
 *  - OVERLAY region `[0, overlayCapacity)`: one shared ring. Every overlay
 *    particle of every effect goes here and the whole region is one draw. When
 *    it is full the oldest record is overwritten.
 *  - WORLD region `[overlayCapacity, capacity)`: slab-allocated. A world-layer
 *    emitter is sorted against sprites as a unit and drawn on its own, so its
 *    records must be contiguous. Each gets a slab, used as its own ring.
 *
 * A record whose lifetime is 0 is a free slot and draws nothing.
 *
 * The record layout is hard-coded again in particle.vert -- change both
 * together.
 *
 * A leaf module: no imports, so it runs headless.
 */

/** Texels (RGBA32F) per particle record. */
export const PARTICLE_RECORD_TEXELS = 3;
/** Floats per particle record. */
export const PARTICLE_RECORD_FLOATS = PARTICLE_RECORD_TEXELS * 4;
/** Width of the record texture, in texels. Must stay a power of two. */
export const PARTICLE_TEX_WIDTH = 1024;

/** Float offsets within a record. */
export const RECORD_OFFSET_POSITION = 0; // spawn x, y, z
export const RECORD_OFFSET_BIRTH = 3; // birth time, ms, on the emitter's clock
export const RECORD_OFFSET_VELOCITY = 4; // x, y, z, world units per second
export const RECORD_OFFSET_LIFETIME = 7; // ms; 0 = free slot
export const RECORD_OFFSET_SEED = 8; // 0..1
export const RECORD_OFFSET_EFFECT = 9; // effect row index
export const RECORD_OFFSET_EMITTER = 10; // emitter row index
export const RECORD_OFFSET_SIZE = 11; // size multiplier

const FLOATS_PER_ROW = PARTICLE_TEX_WIDTH * 4;

/** Whole texture rows needed to hold `records` records (at least one). */
export function particleRecordRows(records: number): number {
  return Math.max(
    1,
    Math.ceil((records * PARTICLE_RECORD_TEXELS) / PARTICLE_TEX_WIDTH),
  );
}

/** A contiguous run of world-region records owned by one emitter. */
export interface ParticleSlab {
  /** Index of the slab's first record. */
  start: number;
  /** Records in the slab. */
  count: number;
  /** Next record to write, relative to `start`. */
  head: number;
  /** Records written so far, capped at `count`: the span worth drawing. */
  used: number;
}

interface FreeRun {
  start: number;
  count: number;
}

export interface ParticlePool {
  /** Total records. */
  capacity: number;
  /** Records in the overlay ring; the world region is the rest. */
  overlayCapacity: number;
  /** The records, sized to whole texture rows. */
  data: Float32Array;
  /** Texture rows `data` covers. */
  rows: number;
  /** Next overlay record to write. */
  overlayHead: number;
  /** Overlay records written so far, capped at `overlayCapacity`. */
  overlayUsed: number;
  /** Free runs of the world region, sorted by `start`, never adjacent. */
  freeRuns: FreeRun[];
  /**
   * Bumped on every write. `rowVersions[r]` is the version at which row `r`
   * last changed, so each GL context uploads only the rows newer than what it
   * last sent.
   */
  version: number;
  rowVersions: Uint32Array;
}

/**
 * Creates a pool of `capacity` records, `worldShare` (0-1) of them in the
 * world region.
 */
export function createParticlePool(
  capacity: number,
  worldShare: number,
): ParticlePool {
  const total = Math.max(1, Math.floor(capacity));
  const share = Math.min(1, Math.max(0, worldShare));
  const worldCapacity = Math.min(total - 1, Math.floor(total * share));
  const overlayCapacity = total - worldCapacity;
  const rows = particleRecordRows(total);
  return {
    capacity: total,
    overlayCapacity,
    data: new Float32Array(rows * FLOATS_PER_ROW),
    rows,
    overlayHead: 0,
    overlayUsed: 0,
    freeRuns:
      worldCapacity > 0
        ? [{ start: overlayCapacity, count: worldCapacity }]
        : [],
    version: 0,
    rowVersions: new Uint32Array(rows),
  };
}

/** Marks the rows holding records `[first, first + count)` as changed. */
function touchRecords(pool: ParticlePool, first: number, count: number): void {
  if (count <= 0) return;
  pool.version++;
  const firstRow = Math.floor(
    (first * PARTICLE_RECORD_TEXELS) / PARTICLE_TEX_WIDTH,
  );
  const lastRow = Math.floor(
    ((first + count) * PARTICLE_RECORD_TEXELS - 1) / PARTICLE_TEX_WIDTH,
  );
  for (let r = firstRow; r <= lastRow; r++) pool.rowVersions[r] = pool.version;
}

/**
 * The inclusive row range changed since `sinceVersion`, or null when nothing
 * has. A GL context passes the pool version it last uploaded.
 */
export function dirtyRowRange(
  pool: ParticlePool,
  sinceVersion: number,
): { first: number; last: number } | null {
  if (pool.version === sinceVersion) return null;
  let first = -1;
  let last = -1;
  for (let r = 0; r < pool.rows; r++) {
    if (pool.rowVersions[r] > sinceVersion) {
      if (first < 0) first = r;
      last = r;
    }
  }
  return first < 0 ? null : { first, last };
}

/** The values of one record. */
export interface ParticleRecordInit {
  x: number;
  y: number;
  z: number;
  /** World units per second. */
  vx: number;
  vy: number;
  vz: number;
  /** Milliseconds, on the emitter's clock. */
  birth: number;
  /** Milliseconds. */
  lifetime: number;
  /** 0..1. */
  seed: number;
  effectIndex: number;
  emitterIndex: number;
  sizeScale: number;
}

function writeRecord(
  pool: ParticlePool,
  index: number,
  init: ParticleRecordInit,
): void {
  const o = index * PARTICLE_RECORD_FLOATS;
  const d = pool.data;
  d[o + RECORD_OFFSET_POSITION] = init.x;
  d[o + RECORD_OFFSET_POSITION + 1] = init.y;
  d[o + RECORD_OFFSET_POSITION + 2] = init.z;
  d[o + RECORD_OFFSET_BIRTH] = init.birth;
  d[o + RECORD_OFFSET_VELOCITY] = init.vx;
  d[o + RECORD_OFFSET_VELOCITY + 1] = init.vy;
  d[o + RECORD_OFFSET_VELOCITY + 2] = init.vz;
  d[o + RECORD_OFFSET_LIFETIME] = init.lifetime;
  d[o + RECORD_OFFSET_SEED] = init.seed;
  d[o + RECORD_OFFSET_EFFECT] = init.effectIndex;
  d[o + RECORD_OFFSET_EMITTER] = init.emitterIndex;
  d[o + RECORD_OFFSET_SIZE] = init.sizeScale;
  touchRecords(pool, index, 1);
}

/**
 * Writes a record into the overlay ring, overwriting the oldest one when the
 * ring is full. Returns the record's index.
 */
export function spawnOverlayRecord(
  pool: ParticlePool,
  init: ParticleRecordInit,
): number {
  const index = pool.overlayHead;
  writeRecord(pool, index, init);
  pool.overlayHead = (index + 1) % pool.overlayCapacity;
  if (pool.overlayUsed < pool.overlayCapacity) pool.overlayUsed++;
  return index;
}

/**
 * Writes a record into `slab`, overwriting that slab's oldest one when it is
 * full. Returns the record's index.
 */
export function spawnSlabRecord(
  pool: ParticlePool,
  slab: ParticleSlab,
  init: ParticleRecordInit,
): number {
  const index = slab.start + slab.head;
  writeRecord(pool, index, init);
  slab.head = (slab.head + 1) % slab.count;
  if (slab.used < slab.count) slab.used++;
  return index;
}

/**
 * Takes `count` contiguous records from the world region (first fit), or
 * returns null when no free run is that long. The slab's records are cleared,
 * so nothing left by a previous owner can be drawn.
 */
export function allocateSlab(
  pool: ParticlePool,
  count: number,
): ParticleSlab | null {
  const need = Math.max(1, Math.floor(count));
  for (let i = 0; i < pool.freeRuns.length; i++) {
    const run = pool.freeRuns[i];
    if (run.count < need) continue;
    const start = run.start;
    if (run.count === need) {
      pool.freeRuns.splice(i, 1);
    } else {
      run.start += need;
      run.count -= need;
    }
    pool.data.fill(
      0,
      start * PARTICLE_RECORD_FLOATS,
      (start + need) * PARTICLE_RECORD_FLOATS,
    );
    touchRecords(pool, start, need);
    return { start, count: need, head: 0, used: 0 };
  }
  return null;
}

/** Returns a slab to the world region, merging it with adjacent free runs. */
export function freeSlab(pool: ParticlePool, slab: ParticleSlab): void {
  if (slab.count <= 0) return;
  const runs = pool.freeRuns;
  let i = 0;
  while (i < runs.length && runs[i].start < slab.start) i++;
  runs.splice(i, 0, { start: slab.start, count: slab.count });
  // Merge with the run after, then the run before.
  if (
    i + 1 < runs.length &&
    runs[i].start + runs[i].count === runs[i + 1].start
  ) {
    runs[i].count += runs[i + 1].count;
    runs.splice(i + 1, 1);
  }
  if (i > 0 && runs[i - 1].start + runs[i - 1].count === runs[i].start) {
    runs[i - 1].count += runs[i].count;
    runs.splice(i, 1);
  }
  slab.count = 0;
  slab.head = 0;
  slab.used = 0;
}

/** Records in the world region that are not in any slab. */
export function freeWorldRecords(pool: ParticlePool): number {
  let total = 0;
  for (const run of pool.freeRuns) total += run.count;
  return total;
}

/**
 * Shifts one emitter's clock origin back by `amount` ms: every record of
 * `emitterIndex` that is still alive at `clock` has its birth time reduced by
 * `amount`, and every expired one is freed. The caller subtracts the same
 * amount from the emitter's clock, so no particle's age changes.
 *
 * Clocks and birth times are float32 milliseconds, which run out of
 * sub-millisecond precision after a few hours. Rebasing before then keeps
 * motion smooth in a long session. One pass over the pool; called rarely.
 */
export function rebaseEmitterClock(
  pool: ParticlePool,
  emitterIndex: number,
  clock: number,
  amount: number,
): void {
  const d = pool.data;
  let firstTouched = -1;
  let lastTouched = -1;
  for (let i = 0; i < pool.capacity; i++) {
    const o = i * PARTICLE_RECORD_FLOATS;
    const lifetime = d[o + RECORD_OFFSET_LIFETIME];
    if (lifetime <= 0 || d[o + RECORD_OFFSET_EMITTER] !== emitterIndex)
      continue;
    if (d[o + RECORD_OFFSET_BIRTH] + lifetime <= clock) {
      d[o + RECORD_OFFSET_LIFETIME] = 0;
    } else {
      d[o + RECORD_OFFSET_BIRTH] -= amount;
    }
    if (firstTouched < 0) firstTouched = i;
    lastTouched = i;
  }
  if (firstTouched >= 0) {
    touchRecords(pool, firstTouched, lastTouched - firstTouched + 1);
  }
}
