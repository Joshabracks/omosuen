/**
 * Decal storage: plain records in a per-manager set, held at module level.
 *
 * A decal is NOT a component. A scene can hold thousands, and a component per
 * decal means a nexus and a transform per decal too -- measured, that scene
 * tree overhead cost several times what drawing the decals did. So a decal is
 * one plain, JSON-safe record carrying its own position, owned by a
 * `decal-manager` component and addressed by a stable string id.
 *
 * Every change goes through the functions here, which bump the set's
 * `version` and note the record in the set's change log. Those are the ONLY
 * change signals: the fog presentation layer does no per-frame work for a set
 * whose version has not moved, and otherwise re-reads just the records in the
 * log. So do not mutate a record in place -- call `patchDecalRecord`.
 *
 * A leaf module: no imports, so it runs headless.
 */

export interface DecalRecord {
  /** Stable, unique within its manager. Also the key fog memory is saved under. */
  id: string;
  /** Centre, world units. */
  position: { x: number; y: number; z: number };
  /** The albedo texture map and frame to draw. */
  textureMapKey: string;
  frame: number;
  /**
   * Width and height on the decal plane, in world units. `null` uses the
   * frame's own pixel size, which matches terrain texel density: one world
   * unit is one texel, as it is for triplanar terrain textures.
   */
  size: { x: number; y: number } | null;
  /**
   * How far the projection reaches either side of the decal plane, in world
   * units. `null` is one cell height. Larger lets one decal drape over steps;
   * smaller keeps it off the ledge above or below.
   */
  depth: number | null;
  /**
   * The projection axis, pointing OUT of the surface the decal sits on.
   * `(0, 1, 0)` lays it on the ground; `(1, 0, 0)` puts it on a wall facing
   * +X. Need not be unit length.
   */
  normal: { x: number; y: number; z: number };
  /** Rotation about `normal`, in radians. */
  rotation: number;
  /** Colour tint (RGBA, 0-1), multiplied with the image. */
  tint: { x: number; y: number; z: number; w: number };
  /** Opacity, 0-1. */
  opacity: number;
  /**
   * How much the decal glows, 0-1: this fraction of its own (tinted) colour is
   * added on top of lighting. 0 is an ordinary, lit-only surface mark.
   */
  emissionIntensity: number;
  /**
   * How squarely a surface must face along `normal` to take the decal: the dot
   * product of the surface normal and `normal` below which nothing is drawn,
   * fading in just above it. The default (0.3) keeps a ground decal off the
   * cliff faces inside its box, where a planar projection would smear.
   */
  faceCutoff: number;
  /** Where decals overlap, higher draws over lower. */
  renderOrder: number;
  /**
   * Whether the decal is drawn. Under fog-of-war, hiding a decal is a change
   * like any other: one hidden out of sight stays on screen as a memory until
   * the player looks.
   */
  visible: boolean;
  /**
   * Fog-of-war tracking. True (the default): changes made where the player
   * cannot see are held back until that spot is observed. False: the decal
   * always shows its current state -- for a cursor, a placement preview, a
   * selection ring. It is still fog-STYLED with the terrain it is on either way.
   */
  trackedByFog: boolean;
}

/** Any subset of a decal's fields. Vector fields are given whole. */
export type DecalPatch = Partial<Omit<DecalRecord, 'id'>>;

/** A new decal: any fields, plus an optional id (one is generated otherwise). */
export type DecalInit = DecalPatch & { id?: string };

export interface DecalSet {
  records: Map<string, DecalRecord>;
  /** Bumped by every add, patch, remove and clear. */
  version: number;
  /** Next generated id's number. */
  nextId: number;
  /**
   * The change log, read and emptied by the fog presentation layer each
   * frame: records added or patched, and records removed, since it last
   * looked. `logOverflow` means "too much changed to list -- re-read
   * everything", which is also how a set starts out.
   */
  changed: Set<DecalRecord>;
  removed: DecalRecord[];
  logOverflow: boolean;
}

/** Changes listed individually before the log gives up and asks for a full read. */
const CHANGE_LOG_CAP = 2048;

export function createDecalSet(): DecalSet {
  return {
    records: new Map(),
    version: 0,
    nextId: 1,
    changed: new Set(),
    removed: [],
    logOverflow: true,
  };
}

function overflowLog(set: DecalSet): void {
  set.logOverflow = true;
  set.changed.clear();
  set.removed.length = 0;
}

function logChanged(set: DecalSet, record: DecalRecord): void {
  if (set.logOverflow) return;
  if (set.changed.size + set.removed.length >= CHANGE_LOG_CAP) overflowLog(set);
  else set.changed.add(record);
}

/** Empties the change log. Called by its one reader once it has caught up. */
export function clearDecalChangeLog(set: DecalSet): void {
  set.changed.clear();
  set.removed.length = 0;
  set.logOverflow = false;
}

const sets = new WeakMap<object, DecalSet>();

/**
 * The set belonging to `owner` (a decal-manager's RAW data object), created on
 * first use. Held weakly, so a manager that is dropped takes its decals along.
 */
export function decalSetOf(owner: object): DecalSet {
  let set = sets.get(owner);
  if (!set) {
    set = createDecalSet();
    sets.set(owner, set);
  }
  return set;
}

function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function blankRecord(id: string): DecalRecord {
  return {
    id,
    position: { x: 0, y: 0, z: 0 },
    textureMapKey: '',
    frame: 0,
    size: null,
    depth: null,
    normal: { x: 0, y: 1, z: 0 },
    rotation: 0,
    tint: { x: 1, y: 1, z: 1, w: 1 },
    opacity: 1,
    emissionIntensity: 0,
    faceCutoff: 0.3,
    renderOrder: 0,
    visible: true,
    trackedByFog: true,
  };
}

/**
 * Copies the fields `patch` defines onto `record`, into the record's OWN
 * vector objects (a caller's vector is never kept), ignoring anything that is
 * not a finite number where one is needed.
 */
function applyPatch(record: DecalRecord, patch: DecalPatch): void {
  const p = patch.position;
  if (p) {
    record.position.x = finite(p.x, record.position.x);
    record.position.y = finite(p.y, record.position.y);
    record.position.z = finite(p.z, record.position.z);
  }
  if (typeof patch.textureMapKey === 'string') {
    record.textureMapKey = patch.textureMapKey;
  }
  if (patch.frame !== undefined)
    record.frame = finite(patch.frame, record.frame);
  if (patch.size !== undefined) {
    const s = patch.size;
    record.size =
      s && Number.isFinite(s.x) && Number.isFinite(s.y)
        ? { x: s.x, y: s.y }
        : null;
  }
  if (patch.depth !== undefined) {
    record.depth =
      typeof patch.depth === 'number' && Number.isFinite(patch.depth)
        ? patch.depth
        : null;
  }
  const n = patch.normal;
  if (n) {
    record.normal.x = finite(n.x, record.normal.x);
    record.normal.y = finite(n.y, record.normal.y);
    record.normal.z = finite(n.z, record.normal.z);
  }
  if (patch.rotation !== undefined) {
    record.rotation = finite(patch.rotation, record.rotation);
  }
  const t = patch.tint;
  if (t) {
    record.tint.x = finite(t.x, record.tint.x);
    record.tint.y = finite(t.y, record.tint.y);
    record.tint.z = finite(t.z, record.tint.z);
    record.tint.w = finite(t.w, record.tint.w);
  }
  if (patch.opacity !== undefined) {
    record.opacity = clamp01(finite(patch.opacity, record.opacity));
  }
  if (patch.emissionIntensity !== undefined) {
    record.emissionIntensity = clamp01(
      finite(patch.emissionIntensity, record.emissionIntensity),
    );
  }
  if (patch.faceCutoff !== undefined) {
    record.faceCutoff = finite(patch.faceCutoff, record.faceCutoff);
  }
  if (patch.renderOrder !== undefined) {
    record.renderOrder = finite(patch.renderOrder, record.renderOrder);
  }
  if (typeof patch.visible === 'boolean') record.visible = patch.visible;
  if (typeof patch.trackedByFog === 'boolean') {
    record.trackedByFog = patch.trackedByFog;
  }
}

/**
 * Adds a decal and returns its id. An `id` already in use REPLACES that decal
 * (under fog-of-war, as a change to it -- not as a removal and a new decal).
 */
export function addDecalRecord(set: DecalSet, init: DecalInit): string {
  let id = typeof init.id === 'string' && init.id !== '' ? init.id : '';
  if (id === '') {
    do {
      id = `decal-${set.nextId++}`;
    } while (set.records.has(id));
  }
  // Replacing keeps the same record object, so everything keyed on it (the
  // fog presentation layer) sees a change rather than a stranger.
  let record = set.records.get(id);
  if (record) {
    const fresh = blankRecord(id);
    applyPatch(fresh, init);
    applyPatch(record, fresh);
  } else {
    record = blankRecord(id);
    applyPatch(record, init);
    set.records.set(id, record);
  }
  logChanged(set, record);
  set.version++;
  return id;
}

/** Changes some of a decal's fields. False when there is no such decal. */
export function patchDecalRecord(
  set: DecalSet,
  id: string,
  patch: DecalPatch,
): boolean {
  const record = set.records.get(id);
  if (!record) return false;
  applyPatch(record, patch);
  logChanged(set, record);
  set.version++;
  return true;
}

/** Removes a decal. False when there is no such decal. */
export function removeDecalRecord(set: DecalSet, id: string): boolean {
  const record = set.records.get(id);
  if (!record) return false;
  set.records.delete(id);
  if (!set.logOverflow) {
    set.changed.delete(record);
    if (set.changed.size + set.removed.length >= CHANGE_LOG_CAP) {
      overflowLog(set);
    } else {
      set.removed.push(record);
    }
  }
  set.version++;
  return true;
}

export function clearDecalRecords(set: DecalSet): void {
  if (set.records.size === 0) return;
  set.records.clear();
  overflowLog(set);
  set.version++;
}

/** A detached, JSON-safe copy of a record. */
export function copyDecalRecord(record: DecalRecord): DecalRecord {
  return {
    id: record.id,
    position: { ...record.position },
    textureMapKey: record.textureMapKey,
    frame: record.frame,
    size: record.size ? { ...record.size } : null,
    depth: record.depth,
    normal: { ...record.normal },
    rotation: record.rotation,
    tint: { ...record.tint },
    opacity: record.opacity,
    emissionIntensity: record.emissionIntensity,
    faceCutoff: record.faceCutoff,
    renderOrder: record.renderOrder,
    visible: record.visible,
    trackedByFog: record.trackedByFog,
  };
}
