/**
 * Animation playback: the frame-advance loop and the cue rules.
 *
 * `playback.ts` is the leaf that decides which positions an update ENTERS;
 * `animation-controller/methods.ts` turns the cues on those positions into
 * messenger broadcasts. This pins the first half: every crossed frame is
 * reported once and in order, a loop wrap re-enters position 0, a finished
 * non-looping animation is not an entry, and cue lists are validated.
 *
 * Run: npx tsx test/animation-cues.test.ts
 */

import {
  advanceFrames,
  collectCues,
  frameDurationFor,
  normalizeAnimation,
  normalizeCues,
  type PlaybackState,
} from '../src/component/animation-controller/playback';
import type {
  Animation,
  AnimationCue,
} from '../src/component/animation-controller/types';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed++;
    console.log(`  PASS  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL  ${label}${detail ? ` -- ${detail}` : ''}`);
  }
}

function same(a: readonly unknown[], b: readonly unknown[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function playing(): PlaybackState {
  return { state: 'playing', currentFrameIndex: 0, frameTime: 0 };
}

/** Runs one update and returns what it entered. */
function step(
  pb: PlaybackState,
  animation: Animation,
  ms: number,
): { entered: number[]; completed: boolean } {
  const entered: number[] = [];
  const completed = advanceFrames(pb, animation, ms, entered);
  return { entered, completed };
}

function names(animation: Animation, entered: number[]): string[] {
  const out: AnimationCue[] = [];
  collectCues(animation, entered, out);
  return out.map((c) => c.name);
}

// Silence the expected "dropped an invalid cue" warnings, but count them.
let warnings = 0;
const realWarn = console.warn;
console.warn = (): void => {
  warnings++;
};

console.log('frame advance');
{
  // 4 frames at 10 fps: 100 ms each.
  const walk = normalizeAnimation({
    name: 'walk',
    frames: [10, 11, 12, 13],
    frameRate: 10,
    loop: true,
  });

  let pb = playing();
  let r = step(pb, walk, 99);
  check('under one frame enters nothing', same(r.entered, []) && pb.currentFrameIndex === 0);

  r = step(pb, walk, 1);
  check('reaching the duration enters the next position', same(r.entered, [1]));
  check('and keeps no leftover time', pb.frameTime === 0);

  pb = playing();
  r = step(pb, walk, 250);
  check('one update crossing two frames enters both, in order', same(r.entered, [1, 2]));
  check('and carries the remainder', pb.frameTime === 50 && pb.currentFrameIndex === 2);

  pb = playing();
  r = step(pb, walk, 400);
  check('a full loop wraps and re-enters position 0', same(r.entered, [1, 2, 3, 0]));
  check('a looping animation never completes', r.completed === false && pb.state === 'playing');

  pb = playing();
  r = step(pb, walk, 900);
  check(
    'two and a quarter loops enter every position each time round',
    same(r.entered, [1, 2, 3, 0, 1, 2, 3, 0, 1]),
  );

  // Split the same 900 ms over uneven updates: the entries must be identical.
  pb = playing();
  const split: number[] = [];
  for (const ms of [30, 170, 5, 395, 300]) split.push(...step(pb, walk, ms).entered);
  check('the same time in uneven updates enters the same positions', same(split, [1, 2, 3, 0, 1, 2, 3, 0, 1]));

  const one = normalizeAnimation({ name: 'hold', frames: [7], frameRate: 10, loop: true });
  pb = playing();
  r = step(pb, one, 300);
  check('a one-frame loop re-enters position 0 on each wrap', same(r.entered, [0, 0, 0]));
}

console.log('per-frame durations');
{
  const strike = normalizeAnimation({
    name: 'strike',
    frames: [0, 1, 2],
    frameRate: 10,
    frameDurations: [200, 20, 0],
    loop: true,
  });
  check('a per-frame duration wins', frameDurationFor(strike, 0) === 200);
  check('a missing or zero duration falls back to the frame rate', frameDurationFor(strike, 2) === 100);

  const pb = playing();
  let r = step(pb, strike, 199);
  check('a held frame is not left early', same(r.entered, []));
  r = step(pb, strike, 30);
  check('a short frame is entered and crossed in one update', same(r.entered, [1, 2]));
}

console.log('non-looping');
{
  const chop = normalizeAnimation({
    name: 'chop',
    frames: [0, 1, 2],
    frameRate: 10,
    loop: false,
    cues: [{ at: 2, name: 'strike' }],
  });

  const pb = playing();
  let r = step(pb, chop, 250);
  check('the last frame is entered before the animation ends', same(r.entered, [1, 2]) && !r.completed);
  check('its cue is collected on that entry', same(names(chop, r.entered), ['strike']));

  r = step(pb, chop, 100);
  check('running out completes', r.completed === true);
  check('completion is not an entry', same(r.entered, []));
  check(
    'it stops on the last frame with no leftover time',
    pb.state === 'stopped' && pb.currentFrameIndex === 2 && pb.frameTime === 0,
  );

  const pb2 = playing();
  r = step(pb2, chop, 5000);
  check('one long update enters each position once, then completes', same(r.entered, [1, 2]) && r.completed);
}

console.log('guard');
{
  // A near-zero frame duration must not spin the loop.
  const fast = normalizeAnimation({ name: 'fast', frames: [0, 1], frameRate: 1e9, loop: true });
  const pb = playing();
  const r = step(pb, fast, 1000);
  check('a pathological duration is cut off', r.entered.length > 0 && r.entered.length <= 1025);
  check('and the backlog is dropped', pb.frameTime === 0);
}

console.log('cues');
{
  const walk = normalizeAnimation({
    name: 'walk',
    frames: [0, 1, 2, 3],
    frameRate: 10,
    loop: true,
    cues: [
      { at: 1, name: 'footstep' },
      { at: 3, name: 'footstep' },
      { at: 3, name: 'scuff' },
      { at: 0, name: 'start' },
    ],
  });

  check('position 0 (what play() enters) yields its cue', same(names(walk, [0]), ['start']));
  check('a position with no cue yields nothing', same(names(walk, [2]), []));
  check('cues sharing a position keep authored order', same(names(walk, [3]), ['footstep', 'scuff']));

  const pb = playing();
  const r = step(pb, walk, 400);
  check(
    'a crossed loop yields every cue once, in timeline order',
    same(names(walk, r.entered), ['footstep', 'footstep', 'scuff', 'start']),
  );

  const plain = normalizeAnimation({ name: 'idle', frames: [0, 1], frameRate: 10, loop: true });
  check('an animation without cues has no cues field', plain.cues === undefined);
  check('and collects nothing', same(names(plain, [0, 1, 0]), []));
}

console.log('normalization');
{
  const defaults = normalizeAnimation({ name: 'a', frames: [0, 1] } as Animation);
  check('frameRate defaults to 12 and loop to true', defaults.frameRate === 12 && defaults.loop === true);

  const source: AnimationCue[] = [{ at: 1, name: 'x' }];
  const copied = normalizeCues(source, 3, 'a');
  check('cues are copied, not shared', copied !== undefined && copied[0] !== source[0] && same(copied, source));

  warnings = 0;
  const bad = [
    { at: 3, name: 'past the end' },
    { at: -1, name: 'negative' },
    { at: 1.5, name: 'fractional' },
    { at: 1, name: '' },
    { at: 2, name: 'kept' },
  ] as AnimationCue[];
  const kept = normalizeCues(bad, 3, 'a');
  check('invalid cues are dropped', same(kept ?? [], [{ at: 2, name: 'kept' }]));
  check('each drop warns', warnings === 4, `${warnings} warnings`);

  check('an empty list is no cues', normalizeCues([], 3, 'a') === undefined);
  check('null is no cues', normalizeCues(null, 3, 'a') === undefined);
  check(
    'a list with nothing valid is no cues',
    normalizeCues([{ at: 9, name: 'x' }], 3, 'a') === undefined,
  );
}

console.warn = realWarn;

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
