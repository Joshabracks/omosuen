/**
 * Fog-of-war deferred presentation for decals (decal-manager/presentation.ts),
 * and the record store it reads (decal-manager/records.ts).
 *
 * Pins the rule that makes decals usable under fog: a decal added, changed,
 * moved or removed where the player cannot see does not change on screen until
 * that spot is observed -- and with fog off, none of this machinery shows.
 *
 * No WebGL, no scene, no registry: decals are plain records and "what the
 * player can see" is a set of world X ranges.
 *
 * Run: npx tsx test/decal-presentation.test.ts
 */

import {
  DECAL_GHOST_CAP,
  DECAL_OBSERVATION_BUDGET,
  captureDecalMemory,
  clearDecalMemory,
  decalBasis,
  decalPresentationStats,
  decalPresentationVersion,
  isDecalLook,
  presentedDecalLooks,
  resetDecalPresentation,
  restoreDecalMemory,
  setDecalObservationPredicate,
  syncDecalPresentation,
} from '../src/component/decal-manager/presentation';
import type {
  DecalLook,
  DecalSyncEnv,
} from '../src/component/decal-manager/presentation';
import {
  addDecalRecord,
  clearDecalRecords,
  copyDecalRecord,
  createDecalSet,
  decalSetOf,
  patchDecalRecord,
  removeDecalRecord,
} from '../src/component/decal-manager/records';
import type {
  DecalInit,
  DecalPatch,
  DecalSet,
} from '../src/component/decal-manager/records';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed++;
    console.log(`  PASS  ${label}`);
  } else {
    failed++;
    console.error(`  FAIL  ${label}${detail ? ` -- ${detail}` : ''}`);
  }
}

// ── Fixtures ───────────────────────────────────────────────────────────────

let set: DecalSet = createDecalSet();

/** Adds an 8x8 ground decal centred at world X = `x`; returns its id. */
function add(x: number, init: DecalInit = {}): string {
  return addDecalRecord(set, {
    textureMapKey: 'marks',
    size: { x: 8, y: 8 },
    position: { x, y: 0, z: 0 },
    ...init,
  });
}
const patch = (id: string, p: DecalPatch): boolean =>
  patchDecalRecord(set, id, p);
const move = (id: string, x: number): boolean =>
  patch(id, { position: { x, y: 0, z: 0 } });
const remove = (id: string): boolean => removeDecalRecord(set, id);

/** The player sees every point whose world X lies in one of these ranges. */
let seen: [number, number][] = [];
const canSee = (x: number): boolean =>
  seen.some(([lo, hi]) => x >= lo && x <= hi);

const SCENE = { name: 'scene' };
let frame = 0;

function env(overrides: Partial<DecalSyncEnv> = {}): DecalSyncEnv {
  return {
    scene: SCENE,
    frame: ++frame,
    tracking: true,
    defaultDepth: 16,
    nudge: 1,
    frameSize: () => ({ x: 16, y: 16 }),
    ...overrides,
  };
}

function sync(overrides: Partial<DecalSyncEnv> = {}): void {
  syncDecalPresentation([set], env(overrides));
}

function fresh(): void {
  resetDecalPresentation();
  setDecalObservationPredicate((x) => canSee(x));
  set = createDecalSet();
  seen = [];
}

/** X centres of everything currently drawn, sorted. */
function drawnAt(): number[] {
  return presentedDecalLooks()
    .map((l) => l.x)
    .sort((a, b) => a - b);
}
const drawnFrames = (): string =>
  presentedDecalLooks()
    .map((l) => l.frame)
    .sort((a, b) => a - b)
    .join(',');

// ── The record store ───────────────────────────────────────────────────────
console.log('\nrecords');
{
  const s = createDecalSet();
  const a = addDecalRecord(s, {});
  const b = addDecalRecord(s, {});
  check('generated ids are distinct', a !== b && s.records.size === 2);
  const named = addDecalRecord(s, { id: 'blood-7', frame: 3 });
  check('a chosen id is kept', named === 'blood-7' && s.records.get('blood-7')!.frame === 3);

  const v = s.version;
  const pos = { x: 1, y: 2, z: 3 };
  patchDecalRecord(s, a, { position: pos, opacity: 7, tint: { x: 0.5, y: 1, z: 1, w: 1 } });
  const rec = s.records.get(a)!;
  check('a patch bumps the version', s.version === v + 1);
  check('...clamps opacity', rec.opacity === 1);
  pos.x = 99;
  check('...and never keeps the caller\'s vector', rec.position.x === 1 && rec.position !== pos);
  check('patching a missing id reports false and changes nothing',
    patchDecalRecord(s, 'nope', { frame: 1 }) === false && s.version === v + 1);
  patchDecalRecord(s, a, { frame: NaN, rotation: Infinity });
  check('non-finite numbers are ignored', rec.frame === 0 && rec.rotation === 0);

  const same = s.records.get('blood-7');
  addDecalRecord(s, { id: 'blood-7', frame: 9 });
  check('re-adding an id replaces in place, resetting unspecified fields',
    s.records.get('blood-7') === same && same!.frame === 9 && s.records.size === 3);

  const copy = copyDecalRecord(rec);
  copy.position.x = -1;
  check('a copy is detached', rec.position.x === 1);
  check('a record survives JSON', JSON.stringify(JSON.parse(JSON.stringify(copy))) === JSON.stringify(copy));

  check('remove reports whether it removed', removeDecalRecord(s, a) && !removeDecalRecord(s, a));
  clearDecalRecords(s);
  check('clear empties the set', s.records.size === 0);

  const owner = {};
  check('a set is per owner and stable', decalSetOf(owner) === decalSetOf(owner) && decalSetOf(owner) !== decalSetOf({}));
}

// ── Adding ─────────────────────────────────────────────────────────────────
console.log('\nadding');
{
  fresh();
  add(100);
  sync();
  check('a decal added out of sight is not drawn', drawnAt().length === 0);
  check('...and is counted as pending', decalPresentationStats().pending === 1);

  sync();
  check('it stays undrawn while unseen', drawnAt().length === 0);

  seen = [[90, 110]];
  sync();
  check('it is drawn once its place is observed', drawnAt()[0] === 100);

  seen = [];
  sync();
  check('...and stays drawn after vision leaves', drawnAt()[0] === 100);
  check('...with nothing pending', decalPresentationStats().pending === 0);
}
{
  fresh();
  seen = [[90, 110]];
  add(100);
  sync();
  check('a decal added in plain sight is drawn the same frame', drawnAt()[0] === 100);
}
{
  fresh();
  // Centre at 100 is unseen; only the +U corner (x = 104) is in view.
  seen = [[103.5, 104.5]];
  add(100);
  sync();
  check('seeing one corner presents the whole decal', drawnAt()[0] === 100);
}

// ── Appearance changes ─────────────────────────────────────────────────────
console.log('\nappearance changes');
{
  fresh();
  seen = [[90, 110]];
  const d = add(100, { frame: 1 });
  sync();
  seen = [];
  patch(d, { frame: 2, opacity: 0.5 });
  sync();
  const held = presentedDecalLooks()[0];
  check(
    'a change made out of sight keeps the old look on screen',
    held.frame === 1 && held.opacity === 1,
  );
  sync();
  sync();
  check('...for as long as it stays unseen', presentedDecalLooks()[0].frame === 1);
  seen = [[90, 110]];
  sync();
  const shown = presentedDecalLooks()[0];
  check(
    'the new look appears once the place is observed',
    shown.frame === 2 && shown.opacity === 0.5,
  );
  check('no ghost is left behind by an appearance change', decalPresentationStats().ghosts === 0);
}
{
  fresh();
  seen = [[90, 110]];
  const d = add(100, { frame: 1 });
  sync();
  seen = [];
  add(100, { id: d, frame: 6 });
  sync();
  check('re-adding an id out of sight is a change, not a new decal',
    drawnAt().length === 1 && presentedDecalLooks()[0].frame === 1 &&
      decalPresentationStats().ghosts === 0);
}

// ── Removal ────────────────────────────────────────────────────────────────
console.log('\nremoval');
{
  fresh();
  seen = [[90, 110]];
  const d = add(100);
  sync();
  seen = [];
  remove(d);
  sync();
  check('a decal removed out of sight is still drawn (a ghost)', drawnAt()[0] === 100);
  check('...as exactly one ghost', decalPresentationStats().ghosts === 1);
  sync();
  check('the ghost persists while unseen', drawnAt().length === 1);
  seen = [[90, 110]];
  sync();
  check('the ghost goes once its place is observed', drawnAt().length === 0);
}
{
  fresh();
  seen = [[90, 110]];
  const d = add(100);
  sync();
  remove(d);
  sync();
  check('a decal removed in plain sight vanishes at once', drawnAt().length === 0);
  check('...leaving no ghost', decalPresentationStats().ghosts === 0);
}
{
  fresh();
  seen = [[90, 110]];
  const d = add(100);
  sync();
  seen = [];
  patch(d, { visible: false });
  sync();
  check('hiding a decal out of sight leaves it on screen', drawnAt()[0] === 100);
  patch(d, { visible: true });
  seen = [[90, 110]];
  sync();
  check(
    'showing it again in sight draws it once, not twice',
    drawnAt().length === 1 && drawnAt()[0] === 100,
  );
}
{
  fresh();
  const d = add(100);
  sync();
  remove(d);
  sync();
  check('a never-seen decal leaves nothing behind when removed', drawnAt().length === 0);
}
{
  fresh();
  seen = [[90, 110]];
  add(100);
  add(104);
  sync();
  seen = [];
  // The manager going away (its set no longer passed) removes all its decals.
  syncDecalPresentation([], env());
  check('a manager disposed out of sight leaves its decals as ghosts',
    drawnAt().length === 2 && decalPresentationStats().ghosts === 2);
}

// ── Moving ─────────────────────────────────────────────────────────────────
console.log('\nmoving');
{
  fresh();
  seen = [[90, 110]];
  const d = add(100);
  sync();
  seen = [];
  move(d, 300);
  sync();
  check(
    'moved out of sight: remembered at the old place, nothing at the new',
    drawnAt().length === 1 && drawnAt()[0] === 100,
  );
  // Moving again while unseen must not litter ghosts along the way.
  move(d, 400);
  sync();
  move(d, 500);
  sync();
  check('further unseen moves add no ghosts', decalPresentationStats().ghosts === 1);

  seen = [[490, 510]];
  sync();
  check(
    'seeing the new place shows it there, old memory intact',
    drawnAt().length === 2 && drawnAt()[0] === 100 && drawnAt()[1] === 500,
  );
  seen = [[90, 110]];
  sync();
  check(
    'seeing the old place clears the memory',
    drawnAt().length === 1 && drawnAt()[0] === 500,
  );
}
{
  fresh();
  seen = [[0, 1000]];
  const d = add(100);
  sync();
  move(d, 300);
  sync();
  check(
    'moved while watched: follows at once with no ghost',
    drawnAt().length === 1 &&
      drawnAt()[0] === 300 &&
      decalPresentationStats().ghosts === 0,
  );
}
{
  fresh();
  seen = [[90, 110]];
  const d = add(100);
  sync();
  move(d, 300); // watched leaving, arriving somewhere unseen
  sync();
  check('watched leaving for an unseen place: gone from both', drawnAt().length === 0);
}

// ── Untracked / fog off ────────────────────────────────────────────────────
console.log('\nuntracked and fog off');
{
  fresh();
  const d = add(100, { trackedByFog: false });
  sync();
  check('trackedByFog:false is drawn without being observed', drawnAt()[0] === 100);
  move(d, 300);
  patch(d, { frame: 5 });
  sync();
  check(
    '...and follows every change at once, leaving no ghost',
    drawnAt().length === 1 &&
      drawnAt()[0] === 300 &&
      presentedDecalLooks()[0].frame === 5,
  );
  remove(d);
  sync();
  check('...and vanishes at once when removed', drawnAt().length === 0);
}
{
  fresh();
  const d = add(100);
  sync({ tracking: false });
  check('with fog off a decal is drawn immediately', drawnAt()[0] === 100);
  move(d, 300);
  sync({ tracking: false });
  check(
    'with fog off a move leaves no ghost',
    drawnAt().length === 1 && drawnAt()[0] === 300,
  );
}
{
  fresh();
  seen = [[90, 110]];
  const d = add(100);
  sync();
  seen = [];
  remove(d);
  sync();
  check('(setup) a ghost exists under fog', decalPresentationStats().ghosts === 1);
  sync({ tracking: false });
  check('turning fog off drops the ghosts', drawnAt().length === 0);
}
{
  fresh();
  add(100);
  sync();
  check('(setup) unseen under fog: not drawn', drawnAt().length === 0);
  sync({ tracking: false });
  check('turning fog off with nothing else changed presents it', drawnAt()[0] === 100);
}
{
  fresh();
  setDecalObservationPredicate(null);
  add(100);
  sync();
  check(
    'tracking with no predicate yet holds decals back rather than showing all',
    drawnAt().length === 0,
  );
  setDecalObservationPredicate(() => true);
  sync();
  check('...and presents once the predicate can answer', drawnAt()[0] === 100);
}

// ── Version, frame guard, scene change ─────────────────────────────────────
console.log('\nbookkeeping');
{
  fresh();
  seen = [[0, 1000]];
  const d = add(100);
  sync();
  const v = decalPresentationVersion();
  sync();
  sync();
  check('a settled scene does not bump the version', decalPresentationVersion() === v);
  patch(d, { tint: { x: 0.5, y: 1, z: 1, w: 1 } });
  sync();
  check('a presented change bumps it', decalPresentationVersion() !== v);

  // Same frame number again: a second camera's call must be a no-op.
  const v2 = decalPresentationVersion();
  patch(d, { tint: { x: 0.25, y: 1, z: 1, w: 1 } });
  syncDecalPresentation([set], env({ frame }));
  check('a second sync in one frame does nothing', decalPresentationVersion() === v2);
}
{
  fresh();
  seen = [[0, 1000]];
  const d = add(100);
  sync();
  // The contract: the set's version is the only change signal. Records are
  // not re-read on a frame where it has not moved -- that is what makes
  // thousands of still decals free -- so an in-place write goes unseen until
  // the next real change.
  let reads = 0;
  const counting = { frameSize: () => { reads++; return { x: 16, y: 16 }; } };
  patch(d, { size: null });
  sync(counting);
  const afterChange = reads;
  sync(counting);
  sync(counting);
  check('a frame with no change does not re-read the records',
    afterChange > 0 && reads === afterChange, `${afterChange} then ${reads}`);
  set.records.get(d)!.frame = 77;
  sync(counting);
  check('...so an in-place write is not seen', presentedDecalLooks()[0].frame === 0);
  patch(d, {});
  sync(counting);
  check('...until the version moves', presentedDecalLooks()[0].frame === 77);
}
{
  fresh();
  seen = [[90, 110]];
  add(100);
  sync();
  seen = [];
  // A different scene root: the old scene's decals must not haunt the new one.
  syncDecalPresentation([], env({ scene: { name: 'other' } }));
  check('switching scene leaves no ghosts of the old one', drawnAt().length === 0);
}
{
  fresh();
  add(100, { size: null });
  sync({ tracking: false, frameSize: () => null });
  check('an unresolvable frame size draws nothing', drawnAt().length === 0);
  // Nothing about the set changed; the texture simply finished loading.
  sync({ tracking: false, frameSize: () => ({ x: 24, y: 12 }) });
  const look = presentedDecalLooks()[0];
  check(
    'size null takes the frame size once it resolves, with no change needed',
    !!look && look.width === 24 && look.height === 12,
  );
  check('depth null takes the default depth', !!look && look.depth === 16);
  sync({ tracking: false, frameSize: () => ({ x: 32, y: 32 }), resolveVersion: 2 });
  check('a new resolveVersion (atlas repack) re-reads frame sizes',
    presentedDecalLooks()[0].width === 32);
}
{
  fresh();
  add(0, { normal: { x: 0, y: 5, z: 0 } });
  sync({ tracking: false });
  const look = presentedDecalLooks()[0];
  check('the normal is stored unit length', look.ny === 1 && look.nx === 0);
}
{
  fresh();
  const other = createDecalSet();
  add(100, { id: 'same' });
  addDecalRecord(other, { id: 'same', textureMapKey: 'marks', size: { x: 8, y: 8 }, position: { x: 300, y: 0, z: 0 } });
  syncDecalPresentation([set, other], env({ tracking: false }));
  check('two managers reusing an id both draw', drawnAt().join(',') === '100,300');
}

// ── Budget and cap ─────────────────────────────────────────────────────────
console.log('\nbudget and cap');
{
  fresh();
  const n = DECAL_OBSERVATION_BUDGET * 2 + 10;
  for (let i = 0; i < n; i++) add(100);
  seen = [[90, 110]];
  sync();
  check(
    'one frame reveals at most the observation budget',
    drawnAt().length === DECAL_OBSERVATION_BUDGET,
    `${drawnAt().length}`,
  );
  sync();
  sync();
  check('round-robin reaches every pending decal', drawnAt().length === n, `${drawnAt().length}`);
}
{
  fresh();
  seen = [[0, 1e9]];
  const n = DECAL_GHOST_CAP + 5;
  for (let i = 0; i < n; i++) add(i * 20);
  // Present them all (several frames of budget), then remove them unseen.
  for (let k = 0; k < Math.ceil(n / DECAL_OBSERVATION_BUDGET) + 1; k++) sync();
  check('(setup) every decal presented', drawnAt().length === n, `${drawnAt().length}`);
  seen = [];
  clearDecalRecords(set);
  sync();
  check(
    'overflowing the ghost cap drops the ghosts instead of growing',
    decalPresentationStats().ghosts <= DECAL_GHOST_CAP,
    `${decalPresentationStats().ghosts}`,
  );
}

// ── Change log: one change costs one decal ────────────────────────────────
console.log('\nchange log');
{
  fresh();
  seen = [[0, 1e9]];
  const ids: string[] = [];
  for (let i = 0; i < 500; i++) ids.push(add(i * 20, { size: null }));
  let reads = 0;
  const counting = { frameSize: () => { reads++; return { x: 8, y: 8 }; } };
  sync(counting);
  check('the first pass reads every record', reads === 500, `${reads}`);
  reads = 0;
  move(ids[7], 7 * 20 + 1);
  patch(ids[9], { frame: 4 });
  sync(counting);
  check('a later change re-reads only the changed records', reads === 2, `${reads}`);
  check('...and is presented', drawnAt().includes(141) && presentedDecalLooks().some((l) => l.frame === 4));

  reads = 0;
  remove(ids[3]);
  const late = add(123456, { size: null });
  sync(counting);
  check('add and remove are incremental too', reads === 1 && drawnAt().length === 500, `${reads} reads, ${drawnAt().length} drawn`);
  check('...removal took effect, addition appeared', !drawnAt().includes(60) && drawnAt().includes(123456));

  // Removed before the layer ever saw it changed: nothing to do, no crash.
  const blink = add(5, { size: null });
  remove(blink);
  remove(late);
  sync(counting);
  check('a decal added and removed between frames leaves nothing', drawnAt().length === 499);

  reads = 0;
  for (let i = 100; i < 100 + 3000; i++) patch(ids[i % 500], { rotation: i });
  sync(counting);
  check('a flood of changes falls back to one full read', reads === 499, `${reads}`);
}
{
  fresh();
  seen = [[90, 110]];
  const a = add(100);
  const b = add(300);
  sync();
  check('(setup) one shown, one pending', drawnAt().join(',') === '100' && decalPresentationStats().pending === 1);
  // Incremental: the pending one is removed, the shown one changes out of sight.
  seen = [];
  remove(b);
  patch(a, { frame: 3 });
  sync();
  check('pending bookkeeping survives incremental passes',
    decalPresentationStats().pending === 1 && presentedDecalLooks()[0].frame === 0 &&
      decalPresentationStats().ghosts === 0);
  patch(a, { frame: 0 });
  sync();
  check('changing back to what is shown stops it pending', decalPresentationStats().pending === 0);
}

// ── Vision bounds: unseen decals far from any vision cost nothing ──────────
console.log('\nvision bounds');
{
  fresh();
  let asked = 0;
  setDecalObservationPredicate(
    (x) => { asked++; return canSee(x); },
    () => [90, -50, 110, 50],
  );
  seen = [[90, 110]];
  const n = DECAL_OBSERVATION_BUDGET * 3;
  for (let i = 0; i < n; i++) add(10000 + i * 20);
  add(100);
  sync();
  check('a decal in view is revealed at once behind thousands that are not',
    drawnAt().join(',') === '100', `${drawnAt().length} drawn`);
  check('...and the far ones were never put to the real test', asked <= 5, `${asked} predicate calls`);
  asked = 0;
  sync();
  sync();
  check('...on any later frame either', asked === 0, `${asked}`);
}
{
  fresh();
  setDecalObservationPredicate((x) => canSee(x), () => [90, -50, 110, 50]);
  seen = [[0, 1e9]];
  const d = add(100);
  sync();
  seen = [];
  remove(d);
  sync();
  // The predicate would say yes everywhere, but vision is nowhere near.
  seen = [[0, 1e9]];
  setDecalObservationPredicate((x) => canSee(x), () => [5000, 5000, 5100, 5100]);
  sync();
  check('a ghost outside the vision bounds is left alone', decalPresentationStats().ghosts === 1);
  setDecalObservationPredicate((x) => canSee(x), () => [95, -4, 96, 4]);
  sync();
  check('...and tested once the bounds reach its footprint', decalPresentationStats().ghosts === 0);
  setDecalObservationPredicate((x) => canSee(x), () => null);
  add(700);
  sync();
  check('null bounds means everything gets the real test', drawnAt().includes(700));
}

// ── Save / restore ─────────────────────────────────────────────────────────
console.log('\nsave and restore');
{
  fresh();
  // a: seen and settled. b: seen, then changed unseen. c: never seen.
  // d: seen, then removed unseen (a ghost). e: seen, changed unseen, and
  // missing from the rebuilt scene.
  add(100, { id: 'a', frame: 1 });
  add(200, { id: 'b', frame: 2 });
  add(300, { id: 'c', frame: 3 });
  add(400, { id: 'd', frame: 4 });
  add(500, { id: 'e', frame: 5 });
  seen = [
    [90, 110],
    [190, 210],
    [390, 410],
    [490, 510],
  ];
  sync();
  seen = [];
  patch('b', { frame: 20 });
  patch('e', { frame: 50 });
  remove('d');
  sync();

  const capture = JSON.parse(JSON.stringify(captureDecalMemory())) as ReturnType<typeof captureDecalMemory>;
  check('capture: one ghost', capture.ghosts.length === 1 && capture.ghosts[0].frame === 4);
  check('capture: the settled decal is not recorded', !capture.held.some((h) => h.id === 'a'));
  const heldB = capture.held.find((h) => h.id === 'b');
  const heldC = capture.held.find((h) => h.id === 'c');
  check('capture: the changed decal holds its old look, by id', heldB?.look?.frame === 2);
  check('capture: the unseen decal is held as null', !!heldC && heldC.look === null);
  check('captured looks are valid looks after JSON', isDecalLook(capture.ghosts[0]));

  // Rebuild "the scene": a new set with the same ids, restored from the capture.
  const rebuilt = createDecalSet();
  const again = (id: string, x: number, f: number): string =>
    addDecalRecord(rebuilt, { id, frame: f, textureMapKey: 'marks', size: { x: 8, y: 8 }, position: { x, y: 0, z: 0 } });
  again('a', 100, 1);
  again('b', 200, 20);
  again('c', 300, 3);
  const held = new Map<string, DecalLook | null>(capture.held.map((h) => [h.id, h.look]));
  const scene2 = { name: 'reloaded' };
  const matched = restoreDecalMemory(scene2, [rebuilt], held, capture.ghosts);
  check('restore reports the held looks it reconnected', matched === 2, `${matched}`);
  setDecalObservationPredicate((x) => canSee(x));
  seen = [];
  syncDecalPresentation([rebuilt], env({ scene: scene2 }));
  check(
    'restore: settled shows current, changed shows OLD, unseen hidden, ghosts back',
    drawnFrames() === '1,2,4,5',
    drawnFrames(),
  );

  seen = [[0, 1000]];
  syncDecalPresentation([rebuilt], env({ scene: scene2 }));
  check(
    'restore: observing everything converges on the real scene',
    drawnFrames() === '1,3,20',
    drawnFrames(),
  );
}
{
  fresh();
  const scene = { name: 'pre-explored' };
  add(100);
  clearDecalMemory(scene);
  sync({ scene });
  check('clearDecalMemory presents unseen decals as they are', drawnAt()[0] === 100);
  add(300);
  sync({ scene });
  check('...but only once: a later unseen decal is tracked again', drawnAt().length === 1);
}
{
  check('isDecalLook rejects junk', !isDecalLook(null) && !isDecalLook({ x: 1 }));
}

// ── Basis ──────────────────────────────────────────────────────────────────
console.log('\nbasis');
{
  const b = new Float64Array(6);
  const near = (v: number, e: number): boolean => Math.abs(v - e) < 1e-9;
  decalBasis(0, 1, 0, 0, b);
  check(
    'ground: U = +X, V = +Z',
    near(b[0], 1) && near(b[1], 0) && near(b[2], 0) && near(b[3], 0) && near(b[5], 1),
  );
  decalBasis(0, 0, 1, 0, b);
  check('+Z wall: U = +X, V = down', near(b[0], 1) && near(b[4], -1));
  decalBasis(1, 0, 0, 0, b);
  check('+X wall: U = -Z, V = down', near(b[2], -1) && near(b[4], -1));
  decalBasis(0, 1, 0, Math.PI / 2, b);
  check('a quarter turn on the ground sends U to +Z', near(b[0], 0) && near(b[2], 1));
  // Orthonormal and perpendicular to the normal for an arbitrary axis.
  const n = [0.3, 0.5, -0.4];
  const len = Math.hypot(n[0], n[1], n[2]);
  decalBasis(n[0] / len, n[1] / len, n[2] / len, 0.7, b);
  const dotUV = b[0] * b[3] + b[1] * b[4] + b[2] * b[5];
  const dotUN = (b[0] * n[0] + b[1] * n[1] + b[2] * n[2]) / len;
  const lenU = Math.hypot(b[0], b[1], b[2]);
  check(
    'an arbitrary axis gives unit, perpendicular axes',
    near(dotUV, 0) && near(dotUN, 0) && near(lenU, 1),
  );
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
