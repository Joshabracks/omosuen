import type { AudioPlayerT, ActiveSource } from './data';
import { MAIN_BUS, resolveBus, type AudioBus } from './bus';
import {
  createFadeState,
  fadeAround,
  moveVoice,
  rewireVoiceSpatial,
  setVoiceMix,
  setVoiceMixBand,
  setVoicePan,
  setVoiceReverb,
  setVoiceSpatialPosition,
  setVoiceVolume,
  type FadeState,
  type VoiceSettings,
} from './voice-chain';

/** What a controller copies its starting values from (`audio-effect` data). */
export type VoiceControllerSettings = Partial<VoiceSettings> & {
  bus?: string;
};

/**
 * The live controls every voice has, whatever makes its sound: volume, pan,
 * EQ, spatial position, reverb send and bus. `TrackController` (a track) and
 * `InputController` (a live input) both extend it.
 *
 * NOT a component. Values are copied from the settings it is given, so
 * changing them here never touches the original `audio-effect`. Each setter
 * updates the underlying Web Audio nodes when the voice is live, and is
 * remembered for the next time it starts when it is not.
 */
export abstract class VoiceController {
  protected _audioPlayer: AudioPlayerT;
  protected _sourceId: number | null = null;

  protected _volume: number;
  protected _pan: number;
  protected _mix: number[];
  protected _spatial: boolean;
  protected _spatialX: number;
  protected _spatialY: number;
  protected _spatialZ: number;
  protected _reverb: number;
  protected _bus: string;

  private _fade: FadeState = createFadeState();

  constructor(
    audioPlayer: AudioPlayerT,
    settings?: VoiceControllerSettings | null,
  ) {
    this._audioPlayer = audioPlayer;
    this._volume = settings?.volume ?? 1.0;
    this._pan = settings?.pan ?? 0;
    this._mix = settings?.mix ? [...settings.mix] : [];
    this._spatial = settings?.spatial ?? false;
    this._spatialX = settings?.spatialX ?? 0;
    this._spatialY = settings?.spatialY ?? 0;
    this._spatialZ = settings?.spatialZ ?? 0;
    this._reverb = settings?.reverb ?? 0;
    this._bus = settings?.bus ?? MAIN_BUS;
  }

  // ── Helpers ──

  protected _getActiveSource(): ActiveSource | undefined {
    if (this._sourceId === null) return undefined;
    return this._audioPlayer._activeSources.get(this._sourceId);
  }

  protected _resolveBus(name: string): AudioBus | null {
    return resolveBus(
      this._audioPlayer._buses,
      name,
      this._audioPlayer._warnedBuses,
    );
  }

  /**
   * Micro-crossfade: fade the voice's gain to near-zero, apply the change,
   * fade back up. Masks discontinuities from a stretcher reset or a rewire.
   */
  protected _crossfadeParam(active: ActiveSource, apply: () => void): void {
    const ctx = this._audioPlayer._audioContext;
    if (!ctx) {
      apply();
      return;
    }
    fadeAround(ctx, active.gain.gain, () => this._volume, this._fade, apply);
  }

  // ── Settings with live updates ──

  get volume(): number {
    return this._volume;
  }
  set volume(v: number) {
    this._volume = Math.max(0, Math.min(1, v));
    const active = this._getActiveSource();
    if (active) setVoiceVolume(active, this._volume);
  }

  get pan(): number {
    return this._pan;
  }
  set pan(v: number) {
    this._pan = Math.max(-1, Math.min(1, v));
    const active = this._getActiveSource();
    if (active) setVoicePan(active, this._pan);
  }

  get mix(): number[] {
    return [...this._mix];
  }
  set mix(arr: number[]) {
    this._mix = [...arr];
    const active = this._getActiveSource();
    if (active) setVoiceMix(active, this._mix);
  }

  /** Update a single EQ band live. */
  setMixBand(index: number, value: number): void {
    if (index >= 0 && index < this._mix.length) {
      this._mix[index] = value;
    }
    const active = this._getActiveSource();
    if (active) setVoiceMixBand(active, index, value);
  }

  get spatial(): boolean {
    return this._spatial;
  }
  set spatial(v: boolean) {
    if (v === this._spatial) return;
    this._spatial = v;
    const active = this._getActiveSource();
    const ctx = this._audioPlayer._audioContext;
    if (!active || !ctx) return;

    this._crossfadeParam(active, () => {
      // Resolved here, not above: the voice stays on whatever bus it is on
      // when the rewire actually happens.
      const bus = this._resolveBus(active.bus);
      if (!bus) return;
      rewireVoiceSpatial(
        ctx,
        active,
        bus,
        this._spatial,
        this._spatialX,
        this._spatialY,
        this._spatialZ,
      );
    });
  }

  get spatialX(): number {
    return this._spatialX;
  }
  set spatialX(v: number) {
    this.setSpatialPosition(v, this._spatialY, this._spatialZ);
  }

  get spatialY(): number {
    return this._spatialY;
  }
  set spatialY(v: number) {
    this.setSpatialPosition(this._spatialX, v, this._spatialZ);
  }

  get spatialZ(): number {
    return this._spatialZ;
  }
  set spatialZ(v: number) {
    this.setSpatialPosition(this._spatialX, this._spatialY, v);
  }

  /** Set spatial position (all three axes at once). */
  setSpatialPosition(x: number, y: number, z: number): void {
    this._spatialX = x;
    this._spatialY = y;
    this._spatialZ = z;
    const active = this._getActiveSource();
    if (active) setVoiceSpatialPosition(active, x, y, z);
  }

  get reverb(): number {
    return this._reverb;
  }
  set reverb(v: number) {
    this._reverb = Math.max(0, Math.min(1, v));
    const active = this._getActiveSource();
    if (active) setVoiceReverb(active, this._reverb);
  }

  /**
   * The audio bus this voice plays on. Setting it moves a live voice. A name
   * with no bus behind it falls back to `main`.
   */
  get bus(): string {
    return this._bus;
  }
  set bus(name: string) {
    if (name === this._bus) return;
    this._bus = name;
    const active = this._getActiveSource();
    if (!active) return;

    this._crossfadeParam(active, () => {
      const from = this._resolveBus(active.bus);
      const to = this._resolveBus(this._bus);
      if (!from || !to || from === to) return;
      moveVoice(active, from, to);
      active.bus = to.name;
    });
  }
}
