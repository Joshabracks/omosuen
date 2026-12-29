import type { AudioPlayerT } from './data';
import type { AudioTrackT } from '../audio-track/data';
import type { AudioEffectT } from '../audio-effect/data';
import { AudioPlayer } from './methods';
import { VoiceController } from './voice-controller';

/**
 * Convenience wrapper for concurrent track playback.
 * NOT a component — instantiated by user code.
 *
 * Deep-copies the effect data so mutations don't affect the
 * original AudioEffect component. Setters perform live updates
 * on the underlying Web Audio nodes when a source is playing.
 * Volume, pan, EQ, spatial, reverb and bus come from VoiceController.
 *
 * @example
 * ```typescript
 * const tc = new TrackController(audioPlayer, myTrack, myEffect, true);
 * tc.play();   // starts looping playback
 * tc.volume = 0.5; // live-updates gain node
 * tc.pause();  // pauses at current position
 * tc.play();   // resumes from paused position
 * tc.stop();   // stops and resets position
 * ```
 */
export class TrackController extends VoiceController {
  private _track: AudioTrackT;
  private _repeat: boolean;

  // Deep-copied effect data (the shared settings live on VoiceController)
  private _pitchShift: number;
  private _speedShift: number;
  private _transitionBuffer: number;

  /** Offset into buffer for resume-from-pause (seconds). */
  _pauseOffset: number = 0;

  constructor(
    audioPlayer: AudioPlayerT,
    track: AudioTrackT,
    effect?: AudioEffectT | null,
    repeat: boolean = false,
  ) {
    super(audioPlayer, effect);
    this._track = track;
    this._repeat = repeat;

    this._pitchShift = effect?.pitchShift ?? 0;
    this._speedShift = effect?.speedShift ?? 1.0;
    this._transitionBuffer = effect?.transitionBuffer ?? 0;
  }

  /** The AudioTrack this controller wraps. */
  get track(): AudioTrackT {
    return this._track;
  }

  /** Whether playback should loop. */
  get repeat(): boolean {
    return this._repeat;
  }

  set repeat(value: boolean) {
    this._repeat = value;
    const active = this._getActiveSource();
    if (active) {
      if (active.isStretched && active.workletNode) {
        active.workletNode.port.postMessage({ type: 'repeat', value });
      } else if (active.source) {
        active.source.loop = value;
      }
    }
  }

  /** Whether a source is currently playing. */
  get isPlaying(): boolean {
    if (this._sourceId === null) return false;
    return this._audioPlayer._activeSources.has(this._sourceId);
  }

  // ── Effect accessors with live updates ──

  get pitchShift(): number {
    return this._pitchShift;
  }
  set pitchShift(v: number) {
    this._pitchShift = v;
    const active = this._getActiveSource();
    if (active) {
      if (active.isStretched && active.workletNode) {
        if (this._transitionBuffer > 0) {
          active.workletNode.port.postMessage({
            type: 'pitch',
            value: this._pitchShift,
          });
        } else {
          this._crossfadeParam(active, () => {
            active.workletNode!.port.postMessage({
              type: 'pitch',
              value: this._pitchShift,
            });
          });
        }
      } else if (active.source) {
        active.source.detune.value = this._pitchShift * 100;
      }
    }
  }

  get speedShift(): number {
    return this._speedShift;
  }
  set speedShift(v: number) {
    this._speedShift = v;
    const active = this._getActiveSource();
    if (active) {
      if (active.isStretched && active.workletNode) {
        if (this._transitionBuffer > 0) {
          active.workletNode.port.postMessage({
            type: 'tempo',
            value: this._speedShift,
          });
        } else {
          this._crossfadeParam(active, () => {
            active.workletNode!.port.postMessage({
              type: 'tempo',
              value: this._speedShift,
            });
          });
        }
      } else if (active.source) {
        active.source.playbackRate.value = this._speedShift;
      }
    }
  }

  /** Pre-buffer duration in ms for seamless pitch/speed transitions. Takes effect on next play(). */
  get transitionBuffer(): number {
    return this._transitionBuffer;
  }

  // ── Track info & seeking ──

  /** Returns the track duration in milliseconds, or 0 if not loaded. */
  trackLength(): number {
    const buffer = this._audioPlayer._bufferCache.get(this._track.filePath);
    return buffer ? buffer.duration * 1000 : 0;
  }

  /** Returns the current playback position in milliseconds. */
  trackPosition(): number {
    if (this._sourceId === null) {
      return this._pauseOffset * 1000;
    }
    const active = this._getActiveSource();
    if (!active) return this._pauseOffset * 1000;

    if (active.isStretched) {
      const sampleRate = this._audioPlayer._audioContext?.sampleRate ?? 44100;
      return (active.sourcePosition / sampleRate) * 1000;
    } else if (active.source) {
      const ctx = this._audioPlayer._audioContext;
      if (ctx) {
        const elapsed =
          (ctx.currentTime - active.startTime) *
          active.source.playbackRate.value;
        const duration = active.source.buffer?.duration ?? Infinity;
        const pos = active.offset + elapsed;
        return (this._repeat ? pos % duration : Math.min(pos, duration)) * 1000;
      }
    }
    return 0;
  }

  /** Seeks to a position in milliseconds. */
  setTrackPosition(position: number): void {
    const lengthMs = this.trackLength();
    const posSec = Math.max(0, Math.min(position, lengthMs)) / 1000;

    if (this.isPlaying) {
      this.pause();
      this._pauseOffset = posSec;
      this.play();
    } else {
      this._pauseOffset = posSec;
    }
  }

  // ── Playback ──

  /** Starts (or resumes) playback, returning the source ID. */
  play(): number {
    const id = AudioPlayer._playController(this._audioPlayer, this);
    if (this._pauseOffset > 0) {
      this._pauseOffset = 0;
    }
    this._sourceId = id;
    return id;
  }

  /**
   * Pauses the current source and records the playback position.
   * Call play() again to resume from the paused position.
   */
  pause(): void {
    if (this._sourceId === null) return;
    const active = this._getActiveSource();
    if (!active) {
      this._sourceId = null;
      return;
    }

    if (active.isStretched) {
      // Stretched mode: get position from the source read cursor
      const sampleRate = this._audioPlayer._audioContext?.sampleRate ?? 44100;
      this._pauseOffset = active.sourcePosition / sampleRate;
      if (active.workletNode) {
        active.workletNode.port.postMessage({ type: 'stop' });
        active.workletNode.disconnect();
      }
    } else if (active.source) {
      // Native mode: calculate from ctx.currentTime
      const ctx = this._audioPlayer._audioContext;
      if (ctx) {
        const elapsed =
          (ctx.currentTime - active.startTime) *
          active.source.playbackRate.value;
        const duration = active.source.buffer?.duration ?? Infinity;
        this._pauseOffset = (active.offset + elapsed) % duration;
      }
      try {
        active.source.stop();
      } catch {
        // Source may already be stopped
      }
    }

    this._audioPlayer._activeSources.delete(this._sourceId);
    this._sourceId = null;
  }

  /** Stops the current source and resets the pause offset. */
  stop(): void {
    this._pauseOffset = 0;
    if (this._sourceId !== null) {
      AudioPlayer.stop(this._audioPlayer, this._sourceId);
      this._sourceId = null;
    }
  }
}
