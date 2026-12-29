import {
  ComponentData,
  ComponentOptions,
  ComponentSerializer,
  ComponentUnique,
  ComponentInstanceMethods,
  DeserializationError,
  DeserializeResult,
} from '../types';
import type { AudioPlayerMethods } from './methods';
import {
  normalizeBusConfigs,
  type AudioBus,
  type AudioBusConfig,
  type InsertStage,
} from './bus';

export interface ActiveSource {
  source: AudioBufferSourceNode | null;
  gain: GainNode;
  panner: StereoPannerNode;
  filters: BiquadFilterNode[];
  spatialPanner: PannerNode | null;
  reverbSend: GainNode;
  startTime: number;
  offset: number;

  // Stretched mode (WSOLA via AudioWorklet)
  workletNode: AudioWorkletNode | null;
  sourcePosition: number;
  isStretched: boolean;

  /** Name of the audio bus this voice is on. */
  bus: string;

  // Live input (openInput): the caller connects its own source to `head`.
  head: AudioNode | null;
  isInput: boolean;
}

export interface AudioPlayerT
  extends ComponentData, ComponentInstanceMethods<AudioPlayerMethods> {
  type: 'audio-player';
  unique: ComponentUnique.GLOBAL;

  /** Master volume 0-1. */
  masterVolume: number;

  /** Whether audio output is muted. */
  muted: boolean;

  /**
   * Named audio buses, saved with the scene. `main` always exists and need
   * not be listed (list it only to give it a level). Kept in step by
   * addBus / removeBus / setBusVolume / muteBus.
   */
  buses: AudioBusConfig[];

  // ── Runtime (non-serialised) ──

  _audioContext: AudioContext | null;
  _masterGain: GainNode | null;
  _reverbConvolver: ConvolverNode | null;

  /** Live buses keyed by name. Empty before init and after dispose. */
  _buses: Map<string, AudioBus>;

  /** master gain → [insert] → master out → destination. */
  _masterStage: InsertStage | null;

  /** Unknown bus names already warned about (one warning per name). */
  _warnedBuses: Set<string>;

  /** Decoded audio buffers keyed by filePath. */
  _bufferCache: Map<string, AudioBuffer>;

  /** In-flight decode promises keyed by filePath (dedup). */
  _bufferLoading: Map<string, Promise<AudioBuffer>>;

  /** Currently playing sources keyed by auto-increment ID. */
  _activeSources: Map<number, ActiveSource>;

  /** Next source ID counter. */
  _nextSourceId: number;

  /** Blob URL for the stretcher AudioWorklet module (revoked on dispose). */
  _workletBlobUrl: string | null;
}

export interface AudioPlayerOptions extends ComponentOptions {
  masterVolume?: number;
  muted?: boolean;
  buses?: { name: string; volume?: number; muted?: boolean }[];
}

export function builder(options: AudioPlayerOptions): AudioPlayerT {
  const audioPlayer = {
    type: 'audio-player' as const,
    name: options.name,
    unique: ComponentUnique.GLOBAL,
    parent: null,
    overrideKey: options.overrideKey,
    _disposed: false,

    masterVolume: options.masterVolume ?? 1.0,
    muted: options.muted ?? false,
    buses: normalizeBusConfigs(options.buses),

    _audioContext: null,
    _masterGain: null,
    _reverbConvolver: null,
    _buses: new Map<string, AudioBus>(),
    _masterStage: null,
    _warnedBuses: new Set<string>(),
    _bufferCache: new Map<string, AudioBuffer>(),
    _bufferLoading: new Map<string, Promise<AudioBuffer>>(),
    _activeSources: new Map<number, ActiveSource>(),
    _nextSourceId: 0,
    _workletBlobUrl: null,
  };

  return audioPlayer as unknown as AudioPlayerT;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serialize(component: ComponentData): any {
  const ap = component as AudioPlayerT;

  return {
    type: 'audio-player',
    name: ap.name,
    overrideKey: ap.overrideKey,
    masterVolume: ap.masterVolume,
    muted: ap.muted,
    buses: ap.buses.map((bus) => ({ ...bus })),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function deserialize(data: any): DeserializeResult<AudioPlayerT> {
  const errors: DeserializationError[] = [];

  if (!data || typeof data !== 'object') {
    return {
      component: null,
      errors: [
        {
          code: 'INVALID_DATA',
          message: 'audio-player deserialize received non-object data',
        },
      ],
    };
  }

  const { type, name } = data;

  if (type !== 'audio-player') {
    errors.push({
      code: 'TYPE_MISMATCH',
      message: `type ${type} does not match "audio-player"`,
    });
  }
  if (!name) {
    errors.push({
      code: 'MISSING_NAME',
      message: 'audio-player requires a name',
    });
  }
  if (errors.length > 0) {
    return { component: null, errors };
  }

  return {
    component: builder({
      name: name as string,

      overrideKey: data.overrideKey,
      masterVolume: (data.masterVolume as number) ?? 1.0,
      muted: !!data.muted,
      buses: Array.isArray(data.buses) ? data.buses : [],
    }),
    errors,
  };
}

export const AudioPlayerSerializer: ComponentSerializer = {
  serialize,
  deserialize,
};

export const PROPERTY_ALLOWLIST: string[] = [
  'masterVolume',
  'muted',
  'buses',
  '_buses',
  '_masterStage',
  '_warnedBuses',
  '_audioContext',
  '_masterGain',
  '_activeSources',
  '_nextSourceId',
  '_bufferCache',
  '_bufferLoading',
  '_reverbConvolver',
  '_workletBlobUrl',
];
