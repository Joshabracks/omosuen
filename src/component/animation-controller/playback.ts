/**
 * Frame-advance rules for animation playback, and the per-animation defaults.
 *
 * A leaf module: no registry import, so it can be exercised by a bare
 * `tsx test/*.test.ts` script. `methods.ts` owns everything that touches
 * sprites, messengers or the method registry; this file only does the timing
 * math and reports which positions were entered.
 */

import type { Animation, AnimationCue, AnimationState } from './types';

/** The slice of an animation-controller the frame-advance loop reads and writes. */
export interface PlaybackState {
  state: AnimationState;
  currentFrameIndex: number;
  frameTime: number;
}

/**
 * Backstop on frames crossed in one update, against a pathological near-zero
 * frame duration that would otherwise spin the loop.
 */
const MAX_FRAMES_PER_UPDATE = 1024;

/**
 * Returns the duration (ms) of the frame at `frameIndex` (position within the
 * animation's `frames` array): the per-frame override when present and > 0,
 * else the uniform 1000/frameRate fallback.
 */
export function frameDurationFor(
  animation: Animation,
  frameIndex: number,
): number {
  const d = animation.frameDurations?.[frameIndex];
  return d !== undefined && d > 0 ? d : 1000 / animation.frameRate;
}

/**
 * Validates and copies a cue list for an animation of `frameCount` frames.
 * A cue needs an integer `at` inside the animation and a non-empty `name`;
 * anything else is dropped with a warning. Returns `undefined` when nothing
 * valid is left, so "no cues" always has one representation.
 */
export function normalizeCues(
  cues: readonly AnimationCue[] | null | undefined,
  frameCount: number,
  animationName: string,
): AnimationCue[] | undefined {
  if (!Array.isArray(cues) || cues.length === 0) return undefined;
  const out: AnimationCue[] = [];
  for (const cue of cues as readonly AnimationCue[]) {
    if (
      !cue ||
      typeof cue.name !== 'string' ||
      cue.name.length === 0 ||
      !Number.isInteger(cue.at) ||
      cue.at < 0 ||
      cue.at >= frameCount
    ) {
      console.warn(
        `[animation] Dropped an invalid cue on animation '${animationName}' (needs a name and an integer 'at' within its ${frameCount} frames):`,
        cue,
      );
      continue;
    }
    out.push({ at: cue.at, name: cue.name });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Applies the per-animation defaults and returns a fresh `Animation`. The one
 * statement of those defaults, shared by the animation-controller builder,
 * `addAnimation` and the animation-map builder.
 */
export function normalizeAnimation(animation: Animation): Animation {
  const normalized: Animation = {
    name: animation.name,
    frames: animation.frames,
    frameRate: animation.frameRate ?? 12,
    frameDurations: animation.frameDurations,
    loop: animation.loop ?? true,
    onComplete: animation.onComplete,
  };
  const cues = normalizeCues(
    animation.cues,
    animation.frames?.length ?? 0,
    animation.name,
  );
  if (cues) normalized.cues = cues;
  return normalized;
}

/**
 * Advances playback by `elapsedMs` (already scaled by playback speed).
 *
 * Every position ENTERED on the way is appended to `entered`, in order: one
 * update that crosses several frames reports each of them, and a loop wrap
 * reports position 0 again. A non-looping animation that runs out stays on its
 * last frame, is set to `stopped`, and the function returns `true`; reaching
 * the end is not an entry, so nothing is appended for it.
 *
 * @returns Whether a non-looping animation completed during this call.
 */
export function advanceFrames(
  playback: PlaybackState,
  animation: Animation,
  elapsedMs: number,
  entered: number[],
): boolean {
  playback.frameTime += elapsedMs;

  // The threshold is the duration of the frame currently being shown (the one
  // being left), which may vary per frame.
  let guard = 0;
  while (
    playback.frameTime >=
    frameDurationFor(animation, playback.currentFrameIndex)
  ) {
    playback.frameTime -= frameDurationFor(
      animation,
      playback.currentFrameIndex,
    );
    playback.currentFrameIndex++;

    if (playback.currentFrameIndex >= animation.frames.length) {
      if (animation.loop) {
        playback.currentFrameIndex = 0;
      } else {
        playback.currentFrameIndex = animation.frames.length - 1;
        playback.state = 'stopped';
        playback.frameTime = 0;
        return true;
      }
    }

    entered.push(playback.currentFrameIndex);

    if (++guard > MAX_FRAMES_PER_UPDATE) {
      playback.frameTime = 0;
      break;
    }
  }
  return false;
}

/**
 * Appends to `out` the cues of `animation` that sit on the `entered`
 * positions: in the order the positions were entered, and in authored order
 * for cues sharing a position. A position entered twice yields its cues twice.
 */
export function collectCues(
  animation: Animation,
  entered: readonly number[],
  out: AnimationCue[],
): void {
  const cues = animation.cues;
  if (!cues) return;
  for (let i = 0; i < entered.length; i++) {
    const position = entered[i];
    for (let c = 0; c < cues.length; c++) {
      if (cues[c].at === position) out.push(cues[c]);
    }
  }
}
