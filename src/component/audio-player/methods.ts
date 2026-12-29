import { ComponentData, ComponentMethods } from '../types';
import type { NexusT } from '../nexus/data';
import { Nexus } from '../nexus/methods';
import type { AudioPlayerT, ActiveSource } from './data';
import type { AudioTrackT } from '../audio-track/data';
import type { AudioEffectT } from '../audio-effect/data';
import type { TrackController } from './track-controller';
import { InputController } from './input-controller';
import type { VoiceControllerSettings } from './voice-controller';
import {
  MAIN_BUS,
  MASTER_BUS,
  createBus,
  createMasterStage,
  disposeBus,
  disposeStage,
  insertProblem,
  isValidBusName,
  resolveBus,
  setBusLevel,
  spliceInsert,
  type AudioBus,
  type AudioBusConfig,
  type AudioBusOptions,
  type InsertStage,
} from './bus';
import {
  buildVoiceChain,
  disconnectVoice,
  moveVoice,
  type VoiceSettings,
} from './voice-chain';

// Fully-processed AudioWorklet shell source (worklet shell + inlined audio wasm
// base64), injected by webpack DefinePlugin from audioWorklet.script.js.

declare const __AUDIO_WORKLET_SCRIPT__: string;

export interface AudioPlayerMethods extends ComponentMethods {
  type: 'audio-player';
  init: (component: ComponentData) => Promise<void>;
  dispose: (component: ComponentData) => void;

  play: (
    ap: AudioPlayerT,
    track: AudioTrackT,
    repeat?: boolean,
    effect?: AudioEffectT,
  ) => number;

  stop: (ap: AudioPlayerT, sourceId: number) => void;
  stopAll: (ap: AudioPlayerT) => void;

  setMasterVolume: (ap: AudioPlayerT, volume: number) => void;
  mute: (ap: AudioPlayerT) => void;
  unmute: (ap: AudioPlayerT) => void;

  /** The player's AudioContext, or null before init / after dispose. */
  getAudioContext: (ap: AudioPlayerT) => AudioContext | null;

  // ── Buses ──

  /** Declares a bus. False (with a warning) if the name is taken or unusable. */
  addBus: (
    ap: AudioPlayerT,
    name: string,
    options?: AudioBusOptions,
  ) => boolean;
  /** Removes a bus; its live voices move to `main`. */
  removeBus: (ap: AudioPlayerT, name: string) => boolean;
  getBusNames: (ap: AudioPlayerT) => string[];
  /** A bus's volume, or -1 if there is no such bus. */
  getBusVolume: (ap: AudioPlayerT, name: string) => number;
  setBusVolume: (ap: AudioPlayerT, name: string, volume: number) => boolean;
  muteBus: (ap: AudioPlayerT, name: string) => boolean;
  unmuteBus: (ap: AudioPlayerT, name: string) => boolean;
  /**
   * A bus's raw input node, for audio that should skip the per-voice chain
   * (no EQ, pan, spatial or reverb send -- just the bus).
   */
  getBusInput: (ap: AudioPlayerT, name: string) => AudioNode | null;

  // ── Live inputs ──

  /**
   * Opens a live input: a voice with the full per-voice chain whose sound is
   * whatever the caller connects to the returned controller's `node`.
   */
  openInput: (
    ap: AudioPlayerT,
    options?: OpenInputOptions,
  ) => InputController | null;

  // ── Inserts ──

  /**
   * Splices caller-owned nodes into a bus, or into the final stage for
   * `'master'`. Replaces any insert already there. `exit` defaults to `entry`.
   */
  setInsert: (
    ap: AudioPlayerT,
    name: string,
    entry: AudioNode,
    exit?: AudioNode,
  ) => boolean;
  clearInsert: (ap: AudioPlayerT, name: string) => boolean;

  _playController: (ap: AudioPlayerT, controller: TrackController) => number;
  _getActiveSource: (
    ap: AudioPlayerT,
    sourceId: number,
  ) => ActiveSource | undefined;
}

export interface OpenInputOptions {
  /** Bus to play on. Overrides `effect.bus`. */
  bus?: string;
  /** Starting settings: an audio-effect component or a plain object. */
  effect?: VoiceControllerSettings | null;
}

// ── Helpers ──

function clampVolume(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function getRootNexus(component: ComponentData): NexusT | null {
  let current: ComponentData | null = component;
  while (current && current.parent) {
    current = current.parent;
  }
  if (current && current.type === 'nexus') {
    return current as NexusT;
  }
  return null;
}

// ── Lifecycle ──

async function init(component: ComponentData): Promise<void> {
  const ap = component as AudioPlayerT;

  const audioContext = new window.AudioContext();
  const masterGain = audioContext.createGain();
  masterGain.gain.value = ap.muted ? 0 : ap.masterVolume;

  // master gain → [insert] → master out → destination
  const masterOut = audioContext.createGain();
  masterOut.connect(audioContext.destination);
  ap._masterStage = createMasterStage(masterGain, masterOut);

  ap._audioContext = audioContext;
  ap._masterGain = masterGain;

  // Create shared reverb convolver with synthetic impulse response
  const reverbConvolver = audioContext.createConvolver();
  const irDuration = 2.0;
  const irLength = Math.floor(audioContext.sampleRate * irDuration);
  const irBuffer = audioContext.createBuffer(
    2,
    irLength,
    audioContext.sampleRate,
  );
  for (let ch = 0; ch < 2; ch++) {
    const data = irBuffer.getChannelData(ch);
    for (let i = 0; i < irLength; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / irLength, 3);
    }
  }
  reverbConvolver.buffer = irBuffer;
  reverbConvolver.connect(masterGain);
  ap._reverbConvolver = reverbConvolver;

  // Buses: `main` always, then every declared one.
  ap._buses.clear();
  ap._warnedBuses.clear();
  const mainConfig = ap.buses.find((bus) => bus.name === MAIN_BUS) ?? {
    name: MAIN_BUS,
    volume: 1,
    muted: false,
  };
  ap._buses.set(
    MAIN_BUS,
    createBus(audioContext, mainConfig, masterGain, reverbConvolver),
  );
  for (const config of ap.buses) {
    if (ap._buses.has(config.name)) continue;
    ap._buses.set(
      config.name,
      createBus(audioContext, config, masterGain, reverbConvolver),
    );
  }

  // Register AudioWorklet for stretched playback (WSOLA pitch/speed separation)
  const workletSource = __AUDIO_WORKLET_SCRIPT__;
  const blob = new Blob([workletSource], { type: 'application/javascript' });
  ap._workletBlobUrl = URL.createObjectURL(blob);
  await audioContext.audioWorklet.addModule(ap._workletBlobUrl);

  // Auto-discover all AudioTrack components in the scene (atlas-manager pattern)
  const rootNexus = getRootNexus(ap);
  if (rootNexus) {
    const allTracks = Nexus.getComponentsByType(
      rootNexus,
      'audio-track',
      true,
    ) as AudioTrackT[];

    // Load all tracks in parallel with dedup
    const loadPromises = allTracks.map((track) =>
      loadAudioBuffer(ap, track.filePath),
    );

    try {
      await Promise.all(loadPromises);
    } catch (error) {
      console.error('[audio-player] Some tracks failed to load:', error);
    }
  }
}

function dispose(component: ComponentData): void {
  const ap = component as AudioPlayerT;

  // Stop all active sources
  for (const [, active] of ap._activeSources) {
    stopActive(active);
  }
  ap._activeSources.clear();

  // Take the buses and the master stage down. Inserts are the caller's nodes:
  // they are disconnected from the engine's graph and otherwise left alone.
  for (const [, bus] of ap._buses) {
    disposeBus(bus);
  }
  ap._buses.clear();
  if (ap._masterStage) {
    disposeStage(ap._masterStage);
    ap._masterStage = null;
  }

  // Clear caches
  ap._bufferCache.clear();
  ap._bufferLoading.clear();

  // Close audio context
  if (ap._audioContext) {
    ap._audioContext.close().catch(() => {
      // Context may already be closed
    });
    ap._audioContext = null;
  }

  ap._masterGain = null;
  ap._reverbConvolver = null;

  if (ap._workletBlobUrl) {
    URL.revokeObjectURL(ap._workletBlobUrl);
    ap._workletBlobUrl = null;
  }

  ap._disposed = true;
}

// ── Loading (internal) ──

async function loadAudioBuffer(
  ap: AudioPlayerT,
  filePath: string,
): Promise<AudioBuffer> {
  // Already decoded
  if (ap._bufferCache.has(filePath)) {
    return ap._bufferCache.get(filePath)!;
  }

  // Currently loading — return existing promise (dedup)
  if (ap._bufferLoading.has(filePath)) {
    return ap._bufferLoading.get(filePath)!;
  }

  if (!ap._audioContext) {
    throw new Error('[audio-player] Cannot load audio: not initialized');
  }

  const ctx = ap._audioContext;
  const loadPromise = (async () => {
    const response = await fetch(filePath);
    if (!response.ok) {
      throw new Error(`Failed to fetch audio file: ${filePath}`);
    }
    const arrayBuffer = await response.arrayBuffer();
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    ap._bufferCache.set(filePath, audioBuffer);
    ap._bufferLoading.delete(filePath);
    return audioBuffer;
  })();

  ap._bufferLoading.set(filePath, loadPromise);

  loadPromise.catch(() => {
    ap._bufferLoading.delete(filePath);
  });

  return loadPromise;
}

// ── Playback ──

interface PlayEffectData extends VoiceSettings {
  pitchShift: number;
  speedShift: number;
  transitionBuffer: number;
  offset: number;
  bus: string;
}

function busFor(ap: AudioPlayerT, name: string | undefined): AudioBus | null {
  return resolveBus(ap._buses, name, ap._warnedBuses);
}

function playInternal(
  ap: AudioPlayerT,
  filePath: string,
  repeat: boolean,
  effectData: PlayEffectData,
): number {
  if (!ap._audioContext || !ap._masterGain) {
    console.warn('[audio-player] Cannot play: not initialized');
    return -1;
  }

  const buffer = ap._bufferCache.get(filePath);
  if (!buffer) {
    console.warn(
      `[audio-player] Audio "${filePath}" not loaded. Ensure an AudioTrack component exists and AudioPlayer has initialized.`,
    );
    return -1;
  }

  const ctx = ap._audioContext;
  const bus = busFor(ap, effectData.bus);
  if (!bus) {
    console.warn('[audio-player] Cannot play: not initialized');
    return -1;
  }

  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }

  const source = ctx.createBufferSource();

  source.buffer = buffer;
  source.loop = repeat;

  // Speed via playbackRate, pitch via detune (cents) — separate controls
  source.playbackRate.value = effectData.speedShift;
  source.detune.value = effectData.pitchShift * 100;

  const chain = buildVoiceChain(ctx, source, effectData, bus);

  const sourceId = ap._nextSourceId++;
  const startTime = ctx.currentTime;
  ap._activeSources.set(sourceId, {
    source,
    ...chain,
    startTime,
    offset: effectData.offset,
    workletNode: null,
    sourcePosition: 0,
    isStretched: false,
    bus: bus.name,
    head: null,
    isInput: false,
  });

  // Auto-cleanup on end
  source.onended = () => {
    ap._activeSources.delete(sourceId);
  };

  source.start(0, effectData.offset);
  return sourceId;
}

function play(
  ap: AudioPlayerT,
  track: AudioTrackT,
  repeat: boolean = false,
  effect?: AudioEffectT,
): number {
  return playInternal(ap, track.filePath, repeat, {
    pitchShift: effect?.pitchShift ?? 0,
    speedShift: effect?.speedShift ?? 1.0,
    volume: effect?.volume ?? 1.0,
    pan: effect?.pan ?? 0,
    mix: effect?.mix ? [...effect.mix] : [],
    spatial: effect?.spatial ?? false,
    spatialX: effect?.spatialX ?? 0,
    spatialY: effect?.spatialY ?? 0,
    spatialZ: effect?.spatialZ ?? 0,
    reverb: effect?.reverb ?? 0,
    transitionBuffer: effect?.transitionBuffer ?? 0,
    offset: 0,
    bus: effect?.bus ?? MAIN_BUS,
  });
}

// ── Stretched Playback (WSOLA via AudioWorklet) ──

function playStretched(
  ap: AudioPlayerT,
  filePath: string,
  repeat: boolean,
  effectData: PlayEffectData,
): number {
  if (!ap._audioContext || !ap._masterGain) {
    console.warn('[audio-player] Cannot play: not initialized');
    return -1;
  }

  const buffer = ap._bufferCache.get(filePath);
  if (!buffer) {
    console.warn(
      `[audio-player] Audio "${filePath}" not loaded. Ensure an AudioTrack component exists and AudioPlayer has initialized.`,
    );
    return -1;
  }

  const ctx = ap._audioContext;
  const bus = busFor(ap, effectData.bus);
  if (!bus) {
    console.warn('[audio-player] Cannot play: not initialized');
    return -1;
  }

  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }

  const sourceId = ap._nextSourceId++;

  // Copy channel data for transfer to worklet
  const channelL = new Float32Array(buffer.getChannelData(0));
  const channelR = new Float32Array(
    buffer.numberOfChannels > 1
      ? buffer.getChannelData(1)
      : buffer.getChannelData(0),
  );

  // Create AudioWorkletNode
  const workletNode = new AudioWorkletNode(ctx, 'stretcher-processor', {
    outputChannelCount: [2],
    numberOfInputs: 0,
    numberOfOutputs: 1,
  });

  // Send audio data and initial parameters (transfer buffers for zero-copy)
  const sourcePos = Math.floor(effectData.offset * ctx.sampleRate);
  workletNode.port.postMessage(
    {
      type: 'init',
      channelL,
      channelR,
      sourcePos,
      pitchShift: effectData.pitchShift,
      tempo: effectData.speedShift,
      repeat,
      transitionBuffer: effectData.transitionBuffer,
    },
    [channelL.buffer, channelR.buffer],
  );

  // Detect worklet crashes and clean up leaked sources
  workletNode.addEventListener('processorerror', () => {
    console.error(
      '[audio-player] Worklet processor error for source',
      sourceId,
    );
    ap._activeSources.delete(sourceId);
    workletNode.disconnect();
  });

  // Listen for position updates and end detection
  workletNode.port.onmessage = (e: MessageEvent) => {
    const msg = e.data as { type: string; value?: number };
    if (msg.type === 'position') {
      const active = ap._activeSources.get(sourceId);
      if (active) active.sourcePosition = msg.value!;
    } else if (msg.type === 'ended') {
      ap._activeSources.delete(sourceId);
    } else if (msg.type === 'wasm-error') {
      console.error(
        '[audio-player] stretched playback unavailable — audio WASM failed to initialize',
      );
      ap._activeSources.delete(sourceId);
      workletNode.disconnect();
    }
  };

  const chain = buildVoiceChain(ctx, workletNode, effectData, bus);

  const startTime = ctx.currentTime;
  ap._activeSources.set(sourceId, {
    source: null,
    ...chain,
    startTime,
    offset: effectData.offset,
    workletNode,
    sourcePosition: sourcePos,
    isStretched: true,
    bus: bus.name,
    head: null,
    isInput: false,
  });

  return sourceId;
}

function _playController(
  ap: AudioPlayerT,
  controller: TrackController,
): number {
  return playStretched(ap, controller.track.filePath, controller.repeat, {
    pitchShift: controller.pitchShift,
    speedShift: controller.speedShift,
    volume: controller.volume,
    pan: controller.pan,
    mix: [...controller.mix],
    spatial: controller.spatial,
    spatialX: controller.spatialX,
    spatialY: controller.spatialY,
    spatialZ: controller.spatialZ,
    reverb: controller.reverb,
    transitionBuffer: controller.transitionBuffer,
    offset: controller._pauseOffset,
    bus: controller.bus,
  });
}

function _getActiveSource(
  ap: AudioPlayerT,
  sourceId: number,
): ActiveSource | undefined {
  return ap._activeSources.get(sourceId);
}

function stopActive(active: ActiveSource): void {
  if (active.isInput) {
    // The caller's source keeps running; only the engine's chain comes down.
    disconnectVoice(active, active.head);
  } else if (active.isStretched) {
    if (active.workletNode) {
      active.workletNode.port.postMessage({ type: 'stop' });
      active.workletNode.disconnect();
    }
  } else if (active.source) {
    try {
      active.source.stop();
    } catch {
      // Source may already be stopped
    }
  }
}

function stop(ap: AudioPlayerT, sourceId: number): void {
  const active = ap._activeSources.get(sourceId);
  if (active) {
    stopActive(active);
    ap._activeSources.delete(sourceId);
  }
}

function stopAll(ap: AudioPlayerT): void {
  for (const [id, active] of ap._activeSources) {
    stopActive(active);
    ap._activeSources.delete(id);
  }
}

// ── Volume ──

function setMasterVolume(ap: AudioPlayerT, volume: number): void {
  ap.masterVolume = clampVolume(volume);
  if (!ap.muted && ap._masterGain) {
    ap._masterGain.gain.value = ap.masterVolume;
  }
}

function mute(ap: AudioPlayerT): void {
  ap.muted = true;
  if (ap._masterGain) {
    ap._masterGain.gain.value = 0;
  }
}

function unmute(ap: AudioPlayerT): void {
  ap.muted = false;
  if (ap._masterGain) {
    ap._masterGain.gain.value = ap.masterVolume;
  }
}

// ── Audio context ──

function getAudioContext(ap: AudioPlayerT): AudioContext | null {
  return ap._audioContext;
}

// ── Buses ──

/** Keeps the saved `buses` list in step with a live or pending bus. */
function storeBusConfig(ap: AudioPlayerT, config: AudioBusConfig): void {
  const existing = ap.buses.find((bus) => bus.name === config.name);
  if (existing) {
    existing.volume = config.volume;
    existing.muted = config.muted;
  } else {
    ap.buses.push({ ...config });
  }
}

function busExists(ap: AudioPlayerT, name: string): boolean {
  return (
    name === MAIN_BUS ||
    ap._buses.has(name) ||
    ap.buses.some((bus) => bus.name === name)
  );
}

function addBus(
  ap: AudioPlayerT,
  name: string,
  options?: AudioBusOptions,
): boolean {
  if (!isValidBusName(name)) {
    console.warn(
      `[audio-player] "${String(name)}" cannot be a bus name (empty, or the reserved "${MASTER_BUS}").`,
    );
    return false;
  }
  if (busExists(ap, name)) {
    console.warn(`[audio-player] Audio bus "${name}" already exists.`);
    return false;
  }

  const config: AudioBusConfig = {
    name,
    volume: clampVolume(options?.volume ?? 1),
    muted: options?.muted ?? false,
  };
  storeBusConfig(ap, config);

  // Before init the config is enough: init builds every declared bus.
  if (ap._audioContext && ap._masterGain) {
    ap._buses.set(
      name,
      createBus(ap._audioContext, config, ap._masterGain, ap._reverbConvolver),
    );
  }
  return true;
}

function removeBus(ap: AudioPlayerT, name: string): boolean {
  if (name === MAIN_BUS || name === MASTER_BUS) {
    console.warn(`[audio-player] The "${name}" bus cannot be removed.`);
    return false;
  }
  if (!busExists(ap, name)) return false;

  const index = ap.buses.findIndex((bus) => bus.name === name);
  if (index !== -1) ap.buses.splice(index, 1);

  const bus = ap._buses.get(name);
  const main = ap._buses.get(MAIN_BUS);
  if (bus) {
    if (main) {
      for (const [, active] of ap._activeSources) {
        if (active.bus !== name) continue;
        moveVoice(active, bus, main);
        active.bus = MAIN_BUS;
      }
    }
    disposeBus(bus);
    ap._buses.delete(name);
  }
  return true;
}

function getBusNames(ap: AudioPlayerT): string[] {
  const names = new Set<string>([MAIN_BUS]);
  for (const bus of ap.buses) names.add(bus.name);
  for (const name of ap._buses.keys()) names.add(name);
  return [...names];
}

function currentBusConfig(
  ap: AudioPlayerT,
  name: string,
): AudioBusConfig | null {
  if (!busExists(ap, name)) return null;
  const live = ap._buses.get(name);
  if (live) return { name, volume: live.volume, muted: live.muted };
  const saved = ap.buses.find((bus) => bus.name === name);
  return saved ? { ...saved } : { name, volume: 1, muted: false };
}

function updateBus(
  ap: AudioPlayerT,
  name: string,
  change: AudioBusOptions,
): boolean {
  const config = currentBusConfig(ap, name);
  if (!config) {
    console.warn(`[audio-player] No audio bus named "${name}".`);
    return false;
  }
  if (change.volume !== undefined) config.volume = clampVolume(change.volume);
  if (change.muted !== undefined) config.muted = change.muted;

  const live = ap._buses.get(name);
  if (live) setBusLevel(live, config.volume, config.muted);
  storeBusConfig(ap, config);
  return true;
}

function getBusVolume(ap: AudioPlayerT, name: string): number {
  return currentBusConfig(ap, name)?.volume ?? -1;
}

function setBusVolume(ap: AudioPlayerT, name: string, volume: number): boolean {
  return updateBus(ap, name, { volume });
}

function muteBus(ap: AudioPlayerT, name: string): boolean {
  return updateBus(ap, name, { muted: true });
}

function unmuteBus(ap: AudioPlayerT, name: string): boolean {
  return updateBus(ap, name, { muted: false });
}

function getBusInput(ap: AudioPlayerT, name: string): AudioNode | null {
  const bus = ap._buses.get(name);
  if (!bus) {
    console.warn(
      `[audio-player] No live audio bus named "${name}" (is the player initialized?).`,
    );
    return null;
  }
  return bus.input;
}

// ── Live inputs ──

function openInput(
  ap: AudioPlayerT,
  options?: OpenInputOptions,
): InputController | null {
  const ctx = ap._audioContext;
  const effect = options?.effect ?? null;
  const busName = options?.bus ?? effect?.bus ?? MAIN_BUS;
  const bus = ctx ? busFor(ap, busName) : null;
  if (!ctx || !bus) {
    console.warn('[audio-player] Cannot open an input: not initialized');
    return null;
  }

  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }

  const settings: VoiceSettings = {
    volume: effect?.volume ?? 1.0,
    pan: effect?.pan ?? 0,
    mix: effect?.mix ? [...effect.mix] : [],
    spatial: effect?.spatial ?? false,
    spatialX: effect?.spatialX ?? 0,
    spatialY: effect?.spatialY ?? 0,
    spatialZ: effect?.spatialZ ?? 0,
    reverb: effect?.reverb ?? 0,
  };

  const head = ctx.createGain();
  const chain = buildVoiceChain(ctx, head, settings, bus);

  const sourceId = ap._nextSourceId++;
  ap._activeSources.set(sourceId, {
    source: null,
    ...chain,
    startTime: ctx.currentTime,
    offset: 0,
    workletNode: null,
    sourcePosition: 0,
    isStretched: false,
    bus: bus.name,
    head,
    isInput: true,
  });

  return new InputController(
    ap,
    sourceId,
    head,
    { ...settings, bus: bus.name },
    () => stop(ap, sourceId),
  );
}

// ── Inserts ──

function stageFor(ap: AudioPlayerT, name: string): InsertStage | null {
  const stage =
    name === MASTER_BUS ? ap._masterStage : (ap._buses.get(name) ?? null);
  if (!stage) {
    console.warn(
      `[audio-player] No live audio bus named "${name}" (is the player initialized?).`,
    );
  }
  return stage;
}

function setInsert(
  ap: AudioPlayerT,
  name: string,
  entry: AudioNode,
  exit?: AudioNode,
): boolean {
  const ctx = ap._audioContext;
  const stage = ctx ? stageFor(ap, name) : null;
  if (!ctx || !stage) return false;

  const insert = { entry, exit: exit ?? entry };
  const problem = insertProblem(ctx, insert);
  if (problem) {
    console.error(
      `[audio-player] Cannot set the "${name}" insert: ${problem}.`,
    );
    return false;
  }
  spliceInsert(ctx, stage, insert);
  return true;
}

function clearInsert(ap: AudioPlayerT, name: string): boolean {
  const ctx = ap._audioContext;
  const stage = ctx ? stageFor(ap, name) : null;
  if (!ctx || !stage) return false;
  spliceInsert(ctx, stage, null);
  return true;
}

export const AudioPlayer: AudioPlayerMethods = {
  type: 'audio-player',
  init,
  dispose,
  play,
  stop,
  stopAll,
  setMasterVolume,
  mute,
  unmute,
  getAudioContext,
  addBus,
  removeBus,
  getBusNames,
  getBusVolume,
  setBusVolume,
  muteBus,
  unmuteBus,
  getBusInput,
  openInput,
  setInsert,
  clearInsert,
  _playController,
  _getActiveSource,
};
