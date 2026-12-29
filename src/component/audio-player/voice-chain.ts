/**
 * The per-voice audio chain: the one statement of how a playing sound is wired.
 *
 *   head → [EQ filters] → gain → stereo panner | HRTF panner → destination.input
 *                                                   └→ reverb send → destination.wet
 *
 * `head` is whatever makes the sound: a buffer source, the stretcher worklet, or
 * the plain gain node of a live input. The destination is an audio bus.
 *
 * A leaf module: it takes a `BaseAudioContext` and imports nothing from the
 * component registry, so `test:audio-graph` can run it under bare `tsx`
 * against a fake context.
 */

/** Where a voice's dry and wet signals go. An audio bus satisfies this. */
export interface VoiceDestination {
  /** Receives the dry (panned) signal. */
  input: AudioNode;
  /** Receives the reverb send. */
  wet: AudioNode;
}

/** The per-voice settings the chain is built from (`audio-effect` data). */
export interface VoiceSettings {
  volume: number;
  pan: number;
  mix: number[];
  spatial: boolean;
  spatialX: number;
  spatialY: number;
  spatialZ: number;
  reverb: number;
}

/** The nodes of one voice's chain, after its head. */
export interface VoiceChain {
  gain: GainNode;
  panner: StereoPannerNode;
  filters: BiquadFilterNode[];
  spatialPanner: PannerNode | null;
  reverbSend: GainNode;
}

/** A pending fade; one per gain that `fadeAround` is used on. */
export interface FadeState {
  timer: ReturnType<typeof setTimeout> | null;
  pending: (() => void) | null;
}

export function createFadeState(): FadeState {
  return { timer: null, pending: null };
}

const FADE_SECONDS = 0.01;
const FADE_FLOOR = 0.001;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Compute log-spaced EQ band center frequencies from 20 Hz to 20 kHz.
 */
export function computeBandFrequencies(bandCount: number): number[] {
  const logMin = Math.log10(20);
  const logMax = Math.log10(20000);
  const freqs: number[] = [];
  for (let i = 0; i < bandCount; i++) {
    const logFreq = logMin + ((i + 0.5) / bandCount) * (logMax - logMin);
    freqs.push(Math.pow(10, logFreq));
  }
  return freqs;
}

function createSpatialPanner(
  ctx: BaseAudioContext,
  x: number,
  y: number,
  z: number,
): PannerNode {
  const sp = ctx.createPanner();
  sp.panningModel = 'HRTF';
  sp.distanceModel = 'inverse';
  sp.positionX.value = x;
  sp.positionY.value = y;
  sp.positionZ.value = z;
  return sp;
}

/** The node a voice's dry signal and reverb send leave from. */
export function voiceOutput(chain: VoiceChain): AudioNode {
  return chain.spatialPanner ?? chain.panner;
}

/**
 * Builds the chain after `head` and connects it to `destination`.
 */
export function buildVoiceChain(
  ctx: BaseAudioContext,
  head: AudioNode,
  settings: VoiceSettings,
  destination: VoiceDestination,
): VoiceChain {
  const gain = ctx.createGain();
  const panner = ctx.createStereoPanner();
  gain.gain.value = clamp(settings.volume, 0, 1);
  panner.pan.value = clamp(settings.pan, -1, 1);

  const filters: BiquadFilterNode[] = [];
  if (settings.mix.length > 0) {
    const freqs = computeBandFrequencies(settings.mix.length);
    for (let i = 0; i < settings.mix.length; i++) {
      const filter = ctx.createBiquadFilter();
      filter.type = 'peaking';
      filter.frequency.value = freqs[i];
      filter.Q.value = 1.0;
      filter.gain.value = settings.mix[i] * 12; // -12 to +12 dB
      filters.push(filter);
    }
  }

  const spatialPanner = settings.spatial
    ? createSpatialPanner(
        ctx,
        settings.spatialX,
        settings.spatialY,
        settings.spatialZ,
      )
    : null;

  const reverbSend = ctx.createGain();
  reverbSend.gain.value = clamp(settings.reverb, 0, 1);

  let lastNode: AudioNode = head;
  for (const filter of filters) {
    lastNode.connect(filter);
    lastNode = filter;
  }
  lastNode.connect(gain);

  const out: AudioNode = spatialPanner ?? panner;
  gain.connect(out);
  out.connect(destination.input);
  out.connect(reverbSend);
  reverbSend.connect(destination.wet);

  return { gain, panner, filters, spatialPanner, reverbSend };
}

// ── Live setters ──

export function setVoiceVolume(chain: VoiceChain, volume: number): void {
  chain.gain.gain.value = clamp(volume, 0, 1);
}

/** Has no audible effect while the voice is spatial; the value is kept. */
export function setVoicePan(chain: VoiceChain, pan: number): void {
  chain.panner.pan.value = clamp(pan, -1, 1);
}

export function setVoiceMix(chain: VoiceChain, mix: readonly number[]): void {
  for (let i = 0; i < chain.filters.length && i < mix.length; i++) {
    chain.filters[i].gain.value = mix[i] * 12;
  }
}

export function setVoiceMixBand(
  chain: VoiceChain,
  index: number,
  value: number,
): void {
  if (index >= 0 && index < chain.filters.length) {
    chain.filters[index].gain.value = value * 12;
  }
}

export function setVoiceReverb(chain: VoiceChain, reverb: number): void {
  chain.reverbSend.gain.value = clamp(reverb, 0, 1);
}

export function setVoiceSpatialPosition(
  chain: VoiceChain,
  x: number,
  y: number,
  z: number,
): void {
  if (!chain.spatialPanner) return;
  chain.spatialPanner.positionX.value = x;
  chain.spatialPanner.positionY.value = y;
  chain.spatialPanner.positionZ.value = z;
}

/**
 * Switches a live voice between the stereo panner and an HRTF panner. The
 * voice stays on `destination` -- the caller passes the bus the voice is on.
 * Not click-free by itself; wrap it in `fadeAround`.
 */
export function rewireVoiceSpatial(
  ctx: BaseAudioContext,
  chain: VoiceChain,
  destination: VoiceDestination,
  spatial: boolean,
  x: number,
  y: number,
  z: number,
): void {
  if (spatial === (chain.spatialPanner !== null)) return;

  voiceOutput(chain).disconnect();
  chain.gain.disconnect();

  chain.spatialPanner = spatial ? createSpatialPanner(ctx, x, y, z) : null;

  const out = voiceOutput(chain);
  chain.gain.connect(out);
  out.connect(destination.input);
  out.connect(chain.reverbSend);
}

/** Moves a live voice's dry and wet outputs from one destination to another. */
export function moveVoice(
  chain: VoiceChain,
  from: VoiceDestination,
  to: VoiceDestination,
): void {
  if (from === to) return;
  const out = voiceOutput(chain);
  out.disconnect(from.input);
  out.connect(to.input);
  chain.reverbSend.disconnect();
  chain.reverbSend.connect(to.wet);
}

/**
 * Detaches a whole chain from whatever it feeds. `head`, when given, is
 * detached from the chain too (the caller's own connections INTO the head are
 * the caller's and are left alone).
 */
export function disconnectVoice(
  chain: VoiceChain,
  head: AudioNode | null,
): void {
  if (head) head.disconnect();
  for (const filter of chain.filters) filter.disconnect();
  chain.gain.disconnect();
  chain.panner.disconnect();
  if (chain.spatialPanner) chain.spatialPanner.disconnect();
  chain.reverbSend.disconnect();
}

// ── Click-free changes ──

/**
 * Micro-crossfade: fades `param` to near zero, runs `apply`, fades back to
 * `level()`. Masks the discontinuity of a rewire or a stretcher reset.
 *
 * `level` is read when the fade comes back up, so a volume change made during
 * the fade is the one that lands. A change still waiting from an earlier call
 * is applied first, never dropped.
 */
export function fadeAround(
  ctx: BaseAudioContext,
  param: AudioParam,
  level: () => number,
  state: FadeState,
  apply: () => void,
): void {
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
    const pending = state.pending;
    state.pending = null;
    if (pending) pending();
  }

  const now = ctx.currentTime;
  param.cancelScheduledValues(now);
  param.setValueAtTime(param.value, now);
  param.exponentialRampToValueAtTime(FADE_FLOOR, now + FADE_SECONDS);

  state.pending = apply;
  state.timer = setTimeout(
    () => {
      state.timer = null;
      state.pending = null;
      apply();
      const target = level();
      const t = ctx.currentTime;
      param.cancelScheduledValues(t);
      param.setValueAtTime(FADE_FLOOR, t);
      param.exponentialRampToValueAtTime(
        Math.max(target, FADE_FLOOR),
        t + FADE_SECONDS,
      );
      if (target <= 0) param.setValueAtTime(0, t + FADE_SECONDS);
    },
    FADE_SECONDS * 1000 + 2,
  );
}

/** Runs a change still waiting in `state` now, without the fade back up. */
export function flushFade(state: FadeState): void {
  if (state.timer === null) return;
  clearTimeout(state.timer);
  state.timer = null;
  const pending = state.pending;
  state.pending = null;
  if (pending) pending();
}
