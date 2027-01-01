/**
 * The scene's sprite list, kept up to date instead of rebuilt.
 *
 * A camera needs every visible sprite in the scene, with each sprite's
 * transform and whether its nexus carries a vision-source. That used to be a
 * walk of the whole tree (plus a layer sort and a per-sprite resolve) every
 * time any sprite anywhere was added, removed or shown/hidden -- so a game
 * that spawns steadily paid for every sprite in the scene every frame. Here
 * the list is a sequence of GROUPS, one per nexus that holds sprites, and a
 * change re-reads only the nexuses it touched.
 *
 * ## Order
 *
 * The draw path relies on two things about the flat list (see
 * `renderSprites`): the sprites of one nexus are ADJACENT and already in
 * `renderOrder` (an entity's layers share one depth, and the depth sort is
 * stable), and sprites at equal depth draw in list order. Groups give the
 * first by construction. For the second: **a group's place is the order in
 * which its nexus first got a sprite in the live tree.** A list built for an
 * existing scene starts in tree order, which is what a walk gave; after that
 * a new group is appended. A nexus that is detached and attached again (a
 * move, or `removeComponent` then `addComponent`) is a new arrival.
 *
 * Within a group: `renderOrder` ascending, ties in `components` order.
 * Hidden sprites (`visible === false`) are left out of the flat list; a
 * group whose sprites are all hidden keeps its place.
 *
 * ## How changes get here
 *
 * Nothing is watched. The places that change what a nexus contributes call
 * `noteSpriteNexusChanged` (its own sprites, first transform or
 * vision-sources changed; a sprite's `visible` or `renderOrder` changed) or
 * `noteSpriteSubtreeChanged` (a nexus was attached, detached or disposed).
 * Those only mark; `spriteListOf` does the re-reading, once, when a camera
 * next asks. Marks are kept on the RAW nexus, like the structure record.
 */

import type { ComponentData } from './types';
import { rawOf } from './types';
import type { NexusT } from './nexus/data';
import { structureOf } from './nexus/structure';
import type { SpriteT } from './sprite/data';
import type { TransformT } from './transform/data';

interface SpriteGroup {
  list: SpriteList;
  /** The raw nexus. */
  nexus: RawNexus;
  /** Visible sprites in draw order, as the tree holds them (Proxies). */
  sprites: SpriteT[];
  /** The same sprites, raw. */
  rawSprites: SpriteT[];
  transform: TransformT | null;
  selfLit: boolean;
  /** No longer part of the list; dropped at the next flatten. */
  dead: boolean;
}

export interface SpriteList {
  /** The raw root nexus the list belongs to. */
  root: NexusT;
  groups: SpriteGroup[];
  /**
   * Flat arrays, parallel. The SAME four arrays for the life of the list,
   * rewritten in place when the list changes: a game that spawns or toggles
   * sprites steadily changes the list every frame, and four new scene-sized
   * arrays a frame was megabytes of garbage a second.
   */
  sprites: SpriteT[];
  rawSprites: SpriteT[];
  transforms: (TransformT | null)[];
  selfLit: boolean[];
  /** Goes up each time the flat arrays are rewritten: the change signal. */
  version: number;
  /** A group changed since the flat arrays were built. */
  stale: boolean;
}

type RawNexus = NexusT & {
  _spriteGroup?: SpriteGroup;
  _spriteDirty?: boolean;
  _spriteList?: SpriteList;
};

/** Nexuses (raw) to re-read at the next `spriteListOf`. */
const dirty: RawNexus[] = [];

/** How many lists exist. With none, nothing needs marking. */
let listCount = 0;

/**
 * A nexus's own contribution changed: a sprite, transform or vision-source
 * was added to or removed from it, or one of its sprites changed `visible`
 * or `renderOrder`. Takes the nexus in either form; anything else is ignored.
 */
export function noteSpriteNexusChanged(nexus: ComponentData | null): void {
  if (listCount === 0 || !nexus || nexus.type !== 'nexus') return;
  const raw = rawOf(nexus) as unknown as RawNexus;
  if (raw._spriteDirty === true) return;
  raw._spriteDirty = true;
  dirty.push(raw);
}

/**
 * A nexus was attached to the tree, taken out of it or disposed: every nexus
 * under it (itself included) has to be looked at again.
 */
export function noteSpriteSubtreeChanged(nexus: ComponentData | null): void {
  if (listCount === 0 || !nexus || nexus.type !== 'nexus') return;
  const raw = rawOf(nexus) as unknown as RawNexus;
  noteSpriteNexusChanged(raw);
  const children = structureOf(raw).nexuses;
  for (let i = 0; i < children.length; i++) {
    noteSpriteSubtreeChanged(children[i]);
  }
}

/**
 * A nexus was taken out of its parent (a move or `removeComponent`). Every
 * group under it leaves its list NOW rather than when the list next looks,
 * so that coming back -- even within the same frame, which is what a move is
 * -- always makes it a new arrival, whatever the timing.
 */
export function noteSpriteSubtreeDetached(nexus: ComponentData | null): void {
  if (listCount === 0 || !nexus || nexus.type !== 'nexus') return;
  const raw = rawOf(nexus) as unknown as RawNexus;
  if (raw._spriteGroup !== undefined) dropGroup(raw._spriteGroup);
  const children = structureOf(raw).nexuses;
  for (let i = 0; i < children.length; i++) {
    noteSpriteSubtreeDetached(children[i]);
  }
}

/** The topmost raw nexus above `raw` (itself when it has no parent). */
function rootOf(raw: RawNexus): RawNexus {
  let current: ComponentData = raw;
  while (current.parent) current = current.parent;
  return rawOf(current) as unknown as RawNexus;
}

/** Fills a group from its nexus. Returns whether the nexus has sprites. */
function readGroup(group: SpriteGroup): boolean {
  const structure = structureOf(group.nexus);
  const all = structure.sprites;
  const allRaw = structure.rawSprites;
  group.sprites.length = 0;
  group.rawSprites.length = 0;
  group.transform = structure.transform;
  group.selfLit = structure.visionSources !== null;
  if (all === null || allRaw === null) return false;

  // Visible sprites in `components` order, then by `renderOrder`. Most
  // entities are already in order; checked first because the sort allocates.
  const sprites = group.sprites;
  const raws = group.rawSprites;
  let ordered = true;
  for (let i = 0; i < all.length; i++) {
    const raw = allRaw[i];
    if (raw.visible === false) continue;
    if (
      raws.length > 0 &&
      raw.renderOrder < raws[raws.length - 1].renderOrder
    ) {
      ordered = false;
    }
    sprites.push(all[i]);
    raws.push(raw);
  }
  if (!ordered) {
    // Sort positions rather than either array, so the Proxy and raw lists
    // stay parallel. Stable: equal `renderOrder` keeps `components` order.
    const order: number[] = [];
    for (let i = 0; i < raws.length; i++) order.push(i);
    order.sort((a, b) => raws[a].renderOrder - raws[b].renderOrder);
    const sortedSprites = order.map((i) => sprites[i]);
    const sortedRaws = order.map((i) => raws[i]);
    for (let i = 0; i < order.length; i++) {
      sprites[i] = sortedSprites[i];
      raws[i] = sortedRaws[i];
    }
  }
  return true;
}

function newGroup(list: SpriteList, nexus: RawNexus): SpriteGroup {
  return {
    list,
    nexus,
    sprites: [],
    rawSprites: [],
    transform: null,
    selfLit: false,
    dead: false,
  };
}

/** First build: tree order, exactly what a walk of the scene gave. */
function buildFromTree(list: SpriteList, raw: RawNexus): void {
  const structure = structureOf(raw);
  if (structure.sprites !== null) {
    const group = newGroup(list, raw);
    readGroup(group);
    raw._spriteGroup = group;
    list.groups.push(group);
  } else {
    raw._spriteGroup = undefined;
  }
  const children = structure.nexuses;
  for (let i = 0; i < children.length; i++) {
    buildFromTree(list, children[i] as RawNexus);
  }
}

function dropGroup(group: SpriteGroup): void {
  group.dead = true;
  group.list.stale = true;
  group.nexus._spriteGroup = undefined;
}

/** Re-reads every marked nexus. */
function applyDirty(): void {
  const count = dirty.length;
  if (count === 0) return;
  for (let i = 0; i < count; i++) {
    const raw = dirty[i];
    raw._spriteDirty = false;

    const list = raw._disposed === true ? undefined : rootOf(raw)._spriteList;
    let group = raw._spriteGroup;
    if (group !== undefined && group.list !== list) {
      // Left the tree it was listed in (detached, moved to another scene or
      // disposed). Arriving anywhere else makes it a new group there.
      dropGroup(group);
      group = undefined;
    }
    if (list === undefined) continue;

    if (group === undefined) {
      if (structureOf(raw).sprites === null) continue;
      group = newGroup(list, raw);
      raw._spriteGroup = group;
      list.groups.push(group);
    }
    if (!readGroup(group)) dropGroup(group);
    list.stale = true;
  }
  // Drop the ones just read, keeping any marked meanwhile. Not `splice`,
  // which returns a new array of what it removed: this runs every frame a
  // sprite changes.
  const left = dirty.length - count;
  for (let i = 0; i < left; i++) dirty[i] = dirty[count + i];
  dirty.length = left;
}

function flatten(list: SpriteList): void {
  const groups = list.groups;
  const sprites = list.sprites;
  const rawSprites = list.rawSprites;
  const transforms = list.transforms;
  const selfLit = list.selfLit;
  let kept = 0;
  let n = 0;
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g];
    if (group.dead) continue;
    groups[kept++] = group;
    const from = group.sprites;
    const raws = group.rawSprites;
    for (let i = 0; i < from.length; i++) {
      sprites[n] = from[i];
      rawSprites[n] = raws[i];
      transforms[n] = group.transform;
      selfLit[n] = group.selfLit;
      n++;
    }
  }
  groups.length = kept;
  sprites.length = n;
  rawSprites.length = n;
  transforms.length = n;
  selfLit.length = n;
  list.version++;
  list.stale = false;
}

/**
 * The up-to-date sprite list of the scene whose root is `root` (either
 * form). `root` must be a true root: a nexus with no parent.
 *
 * The flat arrays are shared with every caller and are rewritten in place
 * by this call when something changed (`list.version` then goes up). Read
 * them before the next call; do not mutate them, and do not keep a copy of
 * the reference expecting a snapshot.
 */
export function spriteListOf(root: NexusT): SpriteList {
  const raw = rawOf(root) as RawNexus;
  let list = raw._spriteList;
  if (list === undefined) {
    list = {
      root: raw,
      groups: [],
      sprites: [],
      rawSprites: [],
      transforms: [],
      selfLit: [],
      version: 0,
      stale: true,
    };
    // Marks made so far belong to other lists, or name nexuses the build
    // below reads anyway. Applied BEFORE this list exists, so none of them
    // adds a group here ahead of the tree-order build.
    applyDirty();
    raw._spriteList = list;
    listCount++;
    buildFromTree(list, raw);
  } else {
    applyDirty();
  }
  if (list.stale) flatten(list);
  return list;
}

/** Forgets a root's list. Called when that root nexus is disposed. */
export function dropSpriteList(root: ComponentData): void {
  const raw = rawOf(root) as unknown as RawNexus;
  if (raw._spriteList === undefined) return;
  raw._spriteList = undefined;
  listCount--;
  if (listCount === 0) {
    for (let i = 0; i < dirty.length; i++) dirty[i]._spriteDirty = false;
    dirty.length = 0;
  }
}
