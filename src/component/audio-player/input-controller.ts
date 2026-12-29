import type { AudioPlayerT } from './data';
import {
  VoiceController,
  type VoiceControllerSettings,
} from './voice-controller';

/**
 * A live input: a voice whose sound comes from whatever the caller connects
 * to `node`, instead of from a track. Returned by `audioPlayer.openInput()`;
 * not constructed directly, and NOT a component.
 *
 * The input gets the same per-voice chain a track does (EQ, volume, pan or
 * spatial position, reverb send, bus), with the same live setters. It has no
 * pitch, speed, pause or seek: those belong to whatever is making the sound.
 *
 * @example
 * ```typescript
 * const input = audioPlayer.openInput({ bus: 'music', effect: myEffect });
 * const osc = audioPlayer.getAudioContext().createOscillator();
 * osc.connect(input.node);
 * osc.start();
 * input.volume = 0.5;   // live-updates the gain node
 * input.close();        // takes the chain down; `osc` is left alone
 * ```
 */
export class InputController extends VoiceController {
  private _node: AudioNode;
  private _close: () => void;

  constructor(
    audioPlayer: AudioPlayerT,
    sourceId: number,
    node: AudioNode,
    settings: VoiceControllerSettings | null | undefined,
    close: () => void,
  ) {
    super(audioPlayer, settings);
    this._sourceId = sourceId;
    this._node = node;
    this._close = close;
  }

  /**
   * Connect a source here. Any AudioNode made on the player's AudioContext
   * (`audioPlayer.getAudioContext()`) will do, and several may be connected.
   */
  get node(): AudioNode {
    return this._node;
  }

  /** The id this input has among the player's active sources. */
  get sourceId(): number {
    return this._sourceId ?? -1;
  }

  /** False once the input is closed (by `close`, `stop`, `stopAll` or dispose). */
  get isOpen(): boolean {
    return this._getActiveSource() !== undefined;
  }

  /**
   * Takes the input's chain out of the graph. Whatever was connected to
   * `node` is not stopped or freed -- it simply goes nowhere.
   */
  close(): void {
    if (this.isOpen) this._close();
  }
}
