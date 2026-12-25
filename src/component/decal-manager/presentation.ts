/**
 * Fog-of-war deferred presentation for decals.
 *
 * A decal that is added, changed, moved or removed where the player cannot see
 * must not change on screen until they see that spot again -- the same rule
 * cell-map/deferred-presentation.ts applies to terrain, and for the same
 * reason: anything else lets the player watch the world change through fog.
 *
 * The decal RECORD (./records.ts) is always authoritative and always current.
 * What the renderer draws is each decal's PRESENTED look, which this module
 * only lets catch up with the live one once the place is observed:
 *
 *   - new decal            -> drawn once its place is observed;
 *   - appearance changed   -> the old look keeps being drawn until then;
 *   - moved                -> treated as a removal plus an addition, so the
 *                             old place keeps a memory of it (a GHOST) and the
 *                             new place shows nothing, each until observed;
 *   - removed / hidden     -> its presented look stays on as a ghost until the
 *                             place is observed.
 *
 * With fog not running (`tracking` false) or `trackedByFog: false`, presented
 * always equals live and there are no ghosts: exactly as if this module did
 * not exist.
 *
 * Only decals whose presented look is BEHIND their live one, and ghosts, are
 * ever tested for observation, so the cost follows the amount of unseen change
 * rather than the number of decals -- and one that is nowhere near a vision
 * shape is rejected on a bounds check before the real test (see
 * `DecalVisionBounds`). The records themselves are only re-read on a frame
 * where a set's version moved, and then only the ones in its change log: a
 * scene whose decals are not changing costs a few compares per frame however
 * many it holds, and moving one decal costs one decal.
 *
 * The observation predicate is INSTALLED by fog-of-war rather than imported,
 * as terrain's is. A leaf module: besides types it imports only ./records.ts,
 * itself a leaf, so it runs headless (see test/decal-presentation.test.ts).
 */

import { clearDecalChangeLog } from './records';
import type { DecalRecord, DecalSet } from './records';

/**
 * Everything about one decal that affects what is drawn, as plain numbers and
 * strings (JSON-safe -- this is also the save format). It names its image by
 * texture key and frame, never by atlas coordinates, which move whenever the
 * atlas is repacked.
 */
export interface DecalLook {
  /** Centre, world units. */
  x: number;
  y: number;
  z: number;
  /** Unit projection axis. */
  nx: number;
  ny: number;
  nz: number;
  rotation: number;
  /** Resolved size on the decal plane and half-reach along the axis. */
  width: number;
  height: number;
  depth: number;
  textureMapKey: string;
  frame: number;
  tintR: number;
  tintG: number;
  tintB: number;
  tintA: number;
  opacity: number;
  emissionIntensity: number;
  faceCutoff: number;
  renderOrder: number;
}

/** "Can the player see this world point right now?" (world units). */
export type DecalObservationPredicate = (
  x: number,
  y: number,
  z: number,
) => boolean;

export interface DecalSyncEnv {
  /** Identity of the scene root; a different one resets all state. */
  scene: object;
  /** Frame counter, so a second camera in the same frame does no work. */
  frame: number;
  /** Whether fog-of-war is keeping history (a fog component, memory not 'none'). */
  tracking: boolean;
  /** A decal's `depth` when it is null. */
  defaultDepth: number;
  /** How far off the surface (along the normal) observation points are taken. */
  nudge: number;
  /** A frame's pixel size, for a decal whose `size` is null. Null when unresolvable. */
  frameSize: (
    textureMapKey: string,
    frame: number,
  ) => { x: number; y: number } | null | undefined;
  /**
   * Moves whenever `frameSize` could start answering differently (the atlas
   * version). Records are not re-read on a frame where nothing moved, so
   * without this a frame-sized decal would keep a stale size.
   */
  resolveVersion?: number;
}

/**
 * Where vision could possibly reach right now, as flat XZ rectangles
 * `[minX, minZ, maxX, maxZ, ...]` -- one per vision shape, padded enough that
 * a point outside all of them is certainly not observed. `null` means "no
 * idea", and every decal gets the real test.
 *
 * This is what keeps a map full of decals the player has never seen cheap:
 * they are all waiting to be observed, every frame, and without it each one
 * costs five predicate calls a turn.
 */
export type DecalVisionBounds = () => ArrayLike<number> | null;

/** Ghosts kept at once. On overflow they are all dropped (see `pushGhost`). */
export const DECAL_GHOST_CAP = 4096;

/**
 * Pending decals and ghosts given the real observation test per frame (ones
 * the vision bounds rule out are free and do not count). The rest wait their
 * turn (round-robin), so a scene with thousands of unseen changes in view
 * spends a bounded amount per frame and reveals at most a few frames late.
 */
export const DECAL_OBSERVATION_BUDGET = 256;

interface Entry {
  decal: DecalRecord;
  /** The live look as of the last sync; scratch, rewritten every frame. */
  live: DecalLook;
  liveValid: boolean;
  /** What is drawn for this decal, or null for nothing. */
  presented: DecalLook | null;
  /** Take the live look as presented at the next sync, without observation. */
  adopt: boolean;
  tracked: boolean;
  synced: boolean;
  /** In `pendingList`: presented is behind live and waiting to be observed. */
  pending: boolean;
  epoch: number;
}

/** Keyed by record OBJECT, so two managers reusing an id cannot collide. */
const entries = new Map<DecalRecord, Entry>();
/** Presented looks that have outlived, or moved away from, their decal. */
let ghosts: DecalLook[] = [];
/** Persists across frames; rebuilt only by a full pass. */
let pendingList: Entry[] = [];

let predicate: DecalObservationPredicate | null = null;
let visionBounds: DecalVisionBounds | null = null;
/** `pendingList` holds entries no longer pending; compact before use. */
let pendingStale = false;
let currentScene: object | null = null;
let lastFrame = -1;
let epoch = 0;
let version = 0;
let adoptAll = false;
/**
 * What the last full pass read. A frame where all of it is unchanged skips
 * re-reading the records and goes straight to observation.
 */
let syncedSets: readonly DecalSet[] = [];
let syncedVersionSum = -1;
let syncedTracking = false;
let syncedDepth = NaN;
let syncedResolveVersion = NaN;
/** A decal's frame size could not be resolved last pass: keep re-reading. */
let unresolved = false;
let pendingCursor = 0;
let ghostCursor = 0;

let drawList: DecalLook[] = [];
let drawListVersion = -1;

function blankLook(): DecalLook {
  return {
    x: 0,
    y: 0,
    z: 0,
    nx: 0,
    ny: 1,
    nz: 0,
    rotation: 0,
    width: 0,
    height: 0,
    depth: 0,
    textureMapKey: '',
    frame: 0,
    tintR: 1,
    tintG: 1,
    tintB: 1,
    tintA: 1,
    opacity: 1,
    emissionIntensity: 0,
    faceCutoff: 0,
    renderOrder: 0,
  };
}

function copyLook(src: DecalLook, into: DecalLook | null): DecalLook {
  const out = into ?? blankLook();
  out.x = src.x;
  out.y = src.y;
  out.z = src.z;
  out.nx = src.nx;
  out.ny = src.ny;
  out.nz = src.nz;
  out.rotation = src.rotation;
  out.width = src.width;
  out.height = src.height;
  out.depth = src.depth;
  out.textureMapKey = src.textureMapKey;
  out.frame = src.frame;
  out.tintR = src.tintR;
  out.tintG = src.tintG;
  out.tintB = src.tintB;
  out.tintA = src.tintA;
  out.opacity = src.opacity;
  out.emissionIntensity = src.emissionIntensity;
  out.faceCutoff = src.faceCutoff;
  out.renderOrder = src.renderOrder;
  return out;
}

/** Whether two looks occupy the same place (centre, orientation, footprint). */
function samePlace(a: DecalLook, b: DecalLook): boolean {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.z === b.z &&
    a.nx === b.nx &&
    a.ny === b.ny &&
    a.nz === b.nz &&
    a.rotation === b.rotation &&
    a.width === b.width &&
    a.height === b.height
  );
}

/** Whether two looks would draw identically. */
export function decalLooksEqual(a: DecalLook, b: DecalLook): boolean {
  return (
    samePlace(a, b) &&
    a.depth === b.depth &&
    a.textureMapKey === b.textureMapKey &&
    a.frame === b.frame &&
    a.tintR === b.tintR &&
    a.tintG === b.tintG &&
    a.tintB === b.tintB &&
    a.tintA === b.tintA &&
    a.opacity === b.opacity &&
    a.emissionIntensity === b.emissionIntensity &&
    a.faceCutoff === b.faceCutoff &&
    a.renderOrder === b.renderOrder
  );
}

const LOOK_NUMBER_KEYS: readonly (keyof DecalLook)[] = [
  'x',
  'y',
  'z',
  'nx',
  'ny',
  'nz',
  'rotation',
  'width',
  'height',
  'depth',
  'frame',
  'tintR',
  'tintG',
  'tintB',
  'tintA',
  'opacity',
  'emissionIntensity',
  'faceCutoff',
  'renderOrder',
];

/** Whether `value` is a complete look -- the guard a restored save goes through. */
export function isDecalLook(value: unknown): value is DecalLook {
  if (!value || typeof value !== 'object') return false;
  const look = value as Record<string, unknown>;
  if (typeof look.textureMapKey !== 'string') return false;
  for (const key of LOOK_NUMBER_KEYS) {
    const v = look[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  }
  return true;
}

/**
 * The decal plane's two image axes in world space: `out[0..2]` is U (image
 * left to right), `out[3..5]` is V (image top to bottom). Both unit length and
 * perpendicular to the normal.
 *
 * Chosen so the image reads unmirrored and upright from outside the surface:
 * on the ground (normal up, rotation 0) U is world +X and V is world +Z, the
 * same mapping triplanar terrain uses for its top plane; on a wall V points
 * down. `rotation` turns both about the normal.
 *
 * The shader never derives this -- it receives the axes in the decal's record
 * -- so this is the single definition of a decal's orientation.
 */
export function decalBasis(
  nx: number,
  ny: number,
  nz: number,
  rotation: number,
  out: Float64Array | number[],
): void {
  let vx = 0;
  let vy = 0;
  let vz = 1;
  if (Math.abs(ny) < 0.999) {
    // World-down with its along-normal part removed.
    vx = nx * ny;
    vy = ny * ny - 1;
    vz = nz * ny;
    const len = Math.sqrt(vx * vx + vy * vy + vz * vz);
    vx /= len;
    vy /= len;
    vz /= len;
  }
  // U = N x V.
  const ux = ny * vz - nz * vy;
  const uy = nz * vx - nx * vz;
  const uz = nx * vy - ny * vx;
  const c = Math.cos(rotation);
  const s = Math.sin(rotation);
  out[0] = ux * c + vx * s;
  out[1] = uy * c + vy * s;
  out[2] = uz * c + vz * s;
  out[3] = vx * c - ux * s;
  out[4] = vy * c - uy * s;
  out[5] = vz * c - uz * s;
}

const basisScratch = new Float64Array(6);
/** Corner signs, preceded by the centre. */
const SAMPLE_U = [0, -1, 1, -1, 1];
const SAMPLE_V = [0, -1, -1, 1, 1];

/**
 * Whether the player can see the place a look occupies: its centre or any of
 * its four corners, each lifted `nudge` off the surface so the point lies in
 * the open cell the decal faces rather than inside the solid it is painted on.
 *
 * Any one point is enough, so a decal presents WHOLE the moment a corner comes
 * into view. With no predicate installed the answer is "not yet": fog is
 * meant to be running (the caller only asks while tracking), it just cannot
 * answer this frame.
 */
function isObserved(look: DecalLook, nudge: number): boolean {
  if (!predicate) return false;
  decalBasis(look.nx, look.ny, look.nz, look.rotation, basisScratch);
  const hw = look.width / 2;
  const hh = look.height / 2;
  const bx = look.x + look.nx * nudge;
  const by = look.y + look.ny * nudge;
  const bz = look.z + look.nz * nudge;
  for (let i = 0; i < 5; i++) {
    const su = SAMPLE_U[i] * hw;
    const sv = SAMPLE_V[i] * hh;
    if (
      predicate(
        bx + basisScratch[0] * su + basisScratch[3] * sv,
        by + basisScratch[1] * su + basisScratch[4] * sv,
        bz + basisScratch[2] * su + basisScratch[5] * sv,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Keeps `look` on screen as a ghost. Takes ownership of the object. On
 * overflow every ghost is dropped, the incoming one included -- a visible pop,
 * but bounded memory and a bounded per-frame scan, the same trade terrain's
 * `DEFERRED_CELL_CAP` makes.
 */
function pushGhost(look: DecalLook): void {
  if (ghosts.length >= DECAL_GHOST_CAP) {
    ghosts = [];
    return;
  }
  ghosts.push(look);
}

/**
 * Stops drawing an entry's presented look as the decal's own. If the place is
 * tracked and unobserved the look lives on as a ghost; otherwise the player is
 * watching it go (or fog is off) and it simply disappears.
 */
function retire(entry: Entry, tracked: boolean, nudge: number): void {
  const look = entry.presented;
  if (!look) return;
  entry.presented = null;
  version++;
  if (tracked && !isObserved(look, nudge)) pushGhost(look);
}

/** Writes a decal's current state into `look`. False when there is nothing to draw. */
function fillLook(
  look: DecalLook,
  decal: DecalRecord,
  env: DecalSyncEnv,
): boolean {
  if (decal.visible === false || !decal.textureMapKey) return false;

  let width = 0;
  let height = 0;
  if (decal.size) {
    width = decal.size.x;
    height = decal.size.y;
  } else {
    const size = env.frameSize(decal.textureMapKey, decal.frame);
    if (!size) {
      // Usually a texture still loading: look again next frame.
      unresolved = true;
      return false;
    }
    width = size.x;
    height = size.y;
  }
  if (!(width > 0) || !(height > 0)) return false;

  let nx = decal.normal.x;
  let ny = decal.normal.y;
  let nz = decal.normal.z;
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (len > 0) {
    nx /= len;
    ny /= len;
    nz /= len;
  } else {
    nx = 0;
    ny = 1;
    nz = 0;
  }

  const p = decal.position;
  look.x = p.x;
  look.y = p.y;
  look.z = p.z;
  look.nx = nx;
  look.ny = ny;
  look.nz = nz;
  look.rotation = decal.rotation;
  look.width = width;
  look.height = height;
  look.depth =
    typeof decal.depth === 'number' && decal.depth > 0
      ? decal.depth
      : env.defaultDepth;
  look.textureMapKey = decal.textureMapKey;
  look.frame = decal.frame;
  look.tintR = decal.tint.x;
  look.tintG = decal.tint.y;
  look.tintB = decal.tint.z;
  look.tintA = decal.tint.w;
  look.opacity = decal.opacity;
  look.emissionIntensity = decal.emissionIntensity;
  look.faceCutoff = decal.faceCutoff;
  look.renderOrder = decal.renderOrder;
  return true;
}

function newEntry(decal: DecalRecord): Entry {
  return {
    decal,
    live: blankLook(),
    liveValid: false,
    presented: null,
    adopt: false,
    tracked: false,
    synced: false,
    pending: false,
    epoch: 0,
  };
}

function resetState(): void {
  if (entries.size > 0 || ghosts.length > 0) version++;
  entries.clear();
  ghosts = [];
  pendingList = [];
  pendingStale = false;
  lastFrame = -1;
  adoptAll = false;
  syncedSets = [];
  syncedVersionSum = -1;
  pendingCursor = 0;
  ghostCursor = 0;
}

/**
 * Installs (or removes, with `null`) the "can the player see this point"
 * predicate. Fog-of-war installs it as it runs and clears it on dispose.
 *
 * Whether decals are tracked AT ALL is not decided here but by
 * `DecalSyncEnv.tracking`, which the renderer derives from the fog component
 * itself. That split matters at scene start: a fog scene whose first fog
 * update has not run yet has no predicate, and must hold its decals back
 * rather than show every one of them for a frame.
 */
export function setDecalObservationPredicate(
  fn: DecalObservationPredicate | null,
  bounds: DecalVisionBounds | null = null,
): void {
  predicate = fn;
  visionBounds = fn ? bounds : null;
}

/** Whether a look's footprint comes anywhere near a vision rectangle. */
function nearVision(
  look: DecalLook,
  reach: ArrayLike<number> | null,
  nudge: number,
): boolean {
  if (!reach) return true;
  // Centre and corners all lie within this distance of the centre, on any axis.
  const r =
    0.5 * Math.sqrt(look.width * look.width + look.height * look.height) +
    nudge;
  for (let i = 0; i + 3 < reach.length; i += 4) {
    if (
      look.x + r >= reach[i] &&
      look.z + r >= reach[i + 1] &&
      look.x - r <= reach[i + 2] &&
      look.z - r <= reach[i + 3]
    ) {
      return true;
    }
  }
  return false;
}

/** Forgets everything: every entry, every ghost. For scene teardown and tests. */
export function resetDecalPresentation(): void {
  resetState();
  currentScene = null;
}

/**
 * Brings the presented looks up to date for this frame. `sets` is the decal
 * set of every decal-manager in the scene.
 *
 * Call once per frame per camera, before reading `presentedDecalLooks`; a
 * second call in the same frame for the same scene returns at once.
 */
export function syncDecalPresentation(
  sets: readonly DecalSet[],
  env: DecalSyncEnv,
): void {
  if (env.scene !== currentScene) {
    resetState();
    currentScene = env.scene;
  } else if (env.frame === lastFrame) {
    return;
  }
  lastFrame = env.frame;
  epoch++;

  const tracking = env.tracking;
  const nudge = env.nudge;
  if (!tracking && ghosts.length > 0) {
    ghosts = [];
    version++;
  }

  // Re-read the records only if something a look depends on moved. Set
  // versions only ever grow, so with the same sets an equal sum means every
  // one of them is unchanged.
  let versionSum = 0;
  let sameSets = sets.length === syncedSets.length;
  for (let i = 0; i < sets.length; i++) {
    versionSum += sets[i].version;
    if (sameSets && sets[i] !== syncedSets[i]) sameSets = false;
  }
  const resolveVersion = env.resolveVersion ?? 0;
  let overflow = false;
  for (let i = 0; i < sets.length; i++) {
    if (sets[i].logOverflow) overflow = true;
  }
  if (
    !sameSets ||
    overflow ||
    tracking !== syncedTracking ||
    env.defaultDepth !== syncedDepth ||
    resolveVersion !== syncedResolveVersion ||
    adoptAll ||
    unresolved
  ) {
    syncedSets = sets.slice();
    syncedTracking = tracking;
    syncedDepth = env.defaultDepth;
    syncedResolveVersion = resolveVersion;
    readRecords(sets, env);
  } else if (versionSum !== syncedVersionSum) {
    readChanges(sets, env);
  }
  syncedVersionSum = versionSum;
  for (let i = 0; i < sets.length; i++) clearDecalChangeLog(sets[i]);
  if (pendingStale) {
    pendingList = pendingList.filter((entry) => entry.pending);
    pendingStale = false;
  }

  if (!tracking) return;

  // Reveal what the player can now see. Decals nowhere near a vision shape
  // are skipped for free; the rest share this frame's budget, round-robin.
  const reach = visionBounds ? visionBounds() : null;
  let budget = DECAL_OBSERVATION_BUDGET;
  const pendingCount = pendingList.length;
  if (pendingCount > 0) {
    const start = pendingCursor % pendingCount;
    let revealed = 0;
    let k = 0;
    for (; k < pendingCount && budget > 0; k++) {
      const entry = pendingList[(start + k) % pendingCount];
      if (!nearVision(entry.live, reach, nudge)) continue;
      budget--;
      if (!isObserved(entry.live, nudge)) continue;
      entry.presented = copyLook(entry.live, entry.presented);
      entry.pending = false;
      revealed++;
    }
    pendingCursor = start + k;
    if (revealed > 0) {
      pendingList = pendingList.filter((entry) => entry.pending);
      version++;
    }
  }

  const ghostCount = ghosts.length;
  if (ghostCount > 0 && budget > 0) {
    const start = ghostCursor % ghostCount;
    let removed = 0;
    let k = 0;
    for (; k < ghostCount && budget > 0; k++) {
      const index = (start + k) % ghostCount;
      if (!nearVision(ghosts[index], reach, nudge)) continue;
      budget--;
      if (isObserved(ghosts[index], nudge)) {
        // Marked, then compacted below, so indices stay valid for this pass.
        ghosts[index] = SPENT_GHOST;
        removed++;
      }
    }
    ghostCursor = start + k;
    if (removed > 0) {
      ghosts = ghosts.filter((g) => g !== SPENT_GHOST);
      version++;
    }
  }
}

/**
 * Compares one record with what is presented for it, and puts it on (or takes
 * it off) the list of decals waiting to be observed.
 */
function readRecord(decal: DecalRecord, env: DecalSyncEnv): void {
  const tracking = env.tracking;
  const nudge = env.nudge;
  let entry = entries.get(decal);
  if (!entry) {
    entry = newEntry(decal);
    entries.set(decal, entry);
  }
  entry.epoch = epoch;
  entry.synced = true;
  const tracked = tracking && decal.trackedByFog !== false;
  entry.tracked = tracked;
  entry.liveValid = fillLook(entry.live, decal, env);

  let pending = false;
  if (!entry.liveValid) {
    // Hidden, or nothing resolvable to draw: a removal.
    entry.adopt = false;
    retire(entry, tracked, nudge);
  } else if (entry.adopt || adoptAll || !tracked) {
    entry.adopt = false;
    if (!entry.presented || !decalLooksEqual(entry.presented, entry.live)) {
      entry.presented = copyLook(entry.live, entry.presented);
      version++;
    }
  } else if (
    !entry.presented ||
    !decalLooksEqual(entry.presented, entry.live)
  ) {
    // Moved: the old place keeps its memory, the new one starts unseen.
    if (entry.presented && !samePlace(entry.presented, entry.live)) {
      retire(entry, true, nudge);
    }
    pending = true;
  }

  if (pending && !entry.pending) pendingList.push(entry);
  else if (!pending && entry.pending) pendingStale = true;
  entry.pending = pending;
}

/** Stops tracking a record that has left its set. */
function dropRecord(decal: DecalRecord, env: DecalSyncEnv): void {
  const entry = entries.get(decal);
  if (!entry) return;
  retire(entry, env.tracking && entry.tracked, env.nudge);
  if (entry.pending) {
    entry.pending = false;
    pendingStale = true;
  }
  entries.delete(decal);
}

/** The full pass: every record of every set. */
function readRecords(sets: readonly DecalSet[], env: DecalSyncEnv): void {
  unresolved = false;
  for (const entry of pendingList) entry.pending = false;
  pendingList = [];
  pendingStale = false;
  let total = 0;
  for (let s = 0; s < sets.length; s++) {
    for (const decal of sets[s].records.values()) {
      total++;
      readRecord(decal, env);
    }
  }
  adoptAll = false;

  // Decals that are no longer in any set.
  if (entries.size > total) {
    for (const [decal, entry] of entries) {
      if (entry.epoch !== epoch) dropRecord(decal, env);
    }
  }
}

/** The usual pass: only the records each set's change log names. */
function readChanges(sets: readonly DecalSet[], env: DecalSyncEnv): void {
  for (let s = 0; s < sets.length; s++) {
    const set = sets[s];
    for (const decal of set.changed) readRecord(decal, env);
    for (let i = 0; i < set.removed.length; i++)
      dropRecord(set.removed[i], env);
  }
}

/** Placeholder for a ghost removed mid-pass; never drawn. */
const SPENT_GHOST: DecalLook = blankLook();

/**
 * Bumped whenever the set of looks to draw changes. The renderer rebuilds its
 * decal store only when this moves, so a static scene costs it nothing.
 */
export function decalPresentationVersion(): number {
  return version;
}

/**
 * Every look to draw: each decal's presented look, then the ghosts. Rebuilt
 * only when the version moved. Module-owned -- read it, don't keep or change it.
 */
export function presentedDecalLooks(): readonly DecalLook[] {
  if (drawListVersion !== version) {
    drawList = [];
    for (const entry of entries.values()) {
      if (entry.presented) drawList.push(entry.presented);
    }
    for (let i = 0; i < ghosts.length; i++) drawList.push(ghosts[i]);
    drawListVersion = version;
  }
  return drawList;
}

/** Counts for tests and profiling. */
export function decalPresentationStats(): {
  decals: number;
  presented: number;
  pending: number;
  ghosts: number;
} {
  let presented = 0;
  for (const entry of entries.values()) if (entry.presented) presented++;
  return {
    decals: entries.size,
    presented,
    pending: pendingList.length,
    ghosts: ghosts.length,
  };
}

/** Fog-of-war's decal memory, JSON-safe (see `captureDecalMemory`). */
export interface DecalMemoryCapture {
  ghosts: DecalLook[];
  /** Tracked decals drawn as something other than their current state, by id. */
  held: { id: string; look: DecalLook | null }[];
}

/**
 * Copies out everything that cannot be re-derived from the scene: the ghosts,
 * and each tracked decal whose presented look differs from its live one
 * (`look: null` for a decal the player has not seen yet). A decal showing its
 * current state is deliberately absent -- that is the default on restore.
 */
export function captureDecalMemory(): DecalMemoryCapture {
  const held: DecalMemoryCapture['held'] = [];
  for (const entry of entries.values()) {
    if (entry.adopt) continue;
    if (entry.synced) {
      if (!entry.tracked || !entry.liveValid) continue;
      if (entry.presented && decalLooksEqual(entry.presented, entry.live)) {
        continue;
      }
    }
    held.push({
      id: entry.decal.id,
      look: entry.presented ? copyLook(entry.presented, null) : null,
    });
  }
  return { ghosts: ghosts.map((g) => copyLook(g, null)), held };
}

/**
 * Replaces all state for `scene` with a restored memory. Every decal in
 * `sets` whose id is NOT in `held` is taken as already seen in its current
 * state, which it adopts at the next sync -- not here, because its frame size
 * may not be resolvable until its texture has loaded. A held look whose decal
 * no longer exists is kept as a ghost: what the player remembers there still
 * stands. Returns how many held entries were matched to a decal.
 */
export function restoreDecalMemory(
  scene: object,
  sets: readonly DecalSet[],
  held: ReadonlyMap<string, DecalLook | null>,
  ghostLooks: readonly DecalLook[],
): number {
  resetState();
  currentScene = scene;
  const matched = new Set<string>();
  for (const set of sets) {
    for (const decal of set.records.values()) {
      const entry = newEntry(decal);
      const look = held.get(decal.id);
      if (look === undefined) {
        entry.adopt = true;
      } else {
        entry.presented = look ? copyLook(look, null) : null;
        matched.add(decal.id);
      }
      entries.set(decal, entry);
    }
  }
  for (const look of ghostLooks) {
    if (ghosts.length >= DECAL_GHOST_CAP) break;
    ghosts.push(copyLook(look, null));
  }
  for (const [id, look] of held) {
    if (!look || matched.has(id)) continue;
    if (ghosts.length >= DECAL_GHOST_CAP) break;
    ghosts.push(copyLook(look, null));
  }
  version++;
  return matched.size;
}

/**
 * Drops every ghost and has every decal in `scene` show its current state from
 * the next sync on, observed or not. Also the way to start a pre-explored map
 * with its decals already known.
 */
export function clearDecalMemory(scene: object): void {
  resetState();
  currentScene = scene;
  adoptAll = true;
  version++;
}
