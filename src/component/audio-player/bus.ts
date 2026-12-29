/**
 * Audio buses and insert stages.
 *
 *   bus:     bus.input → [insert entry … insert exit] → bus.output → master gain
 *            bus.wet ─────────────────────────────────→ shared reverb convolver
 *
 *   master:  master gain → [insert entry … insert exit] → master out → destination
 *
 * A bus is a named group of voices with its own level. `output` carries the
 * level for the dry signal and `wet` mirrors it for the voices' reverb sends,
 * so turning a bus down also turns its reverb down. An insert is a pair of
 * caller-owned nodes spliced between `input` and `output`; the engine connects
 * and disconnects them but never stops or frees them.
 *
 * A leaf module (see voice-chain.ts): nothing here touches the registry.
 */

import {
  createFadeState,
  fadeAround,
  flushFade,
  type FadeState,
  type VoiceDestination,
} from './voice-chain';

/** The bus every voice is on unless it names another. */
export const MAIN_BUS = 'main';

/**
 * Reserved name for the final stage (master gain → destination). It takes an
 * insert, but it is not a bus: voices cannot be assigned to it.
 */
export const MASTER_BUS = 'master';

/** The saved part of a bus. */
export interface AudioBusConfig {
  name: string;
  /** Bus level 0-1 (default 1). Applies to the dry signal and to reverb. */
  volume: number;
  muted: boolean;
}

export interface AudioBusOptions {
  volume?: number;
  muted?: boolean;
}

/** Caller-owned nodes spliced into a stage. One node may be both. */
export interface AudioInsert {
  entry: AudioNode;
  exit: AudioNode;
}

/** A point in the graph an insert can be spliced into. */
export interface InsertStage {
  input: AudioNode;
  output: GainNode;
  insert: AudioInsert | null;
  /** What `output.gain` should be when no fade is in flight. */
  level: number;
  fade: FadeState;
}

export interface AudioBus extends InsertStage, VoiceDestination {
  name: string;
  volume: number;
  muted: boolean;
  input: GainNode;
  wet: GainNode;
}

function clampVolume(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function busLevel(volume: number, muted: boolean): number {
  return muted ? 0 : clampVolume(volume);
}

/** True for a name a bus may have (`master` is reserved). */
export function isValidBusName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name !== MASTER_BUS;
}

/**
 * Cleans a `buses` option: drops entries with an unusable or repeated name,
 * fills defaults. Used by the builder and the deserializer.
 */
export function normalizeBusConfigs(input: unknown): AudioBusConfig[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: AudioBusConfig[] = [];
  for (const entry of input as unknown[]) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as Partial<AudioBusConfig>;
    if (!isValidBusName(raw.name) || seen.has(raw.name)) {
      console.warn(
        `[audio-player] Ignoring bus "${String(raw.name)}": the name is empty, repeated, or reserved.`,
      );
      continue;
    }
    seen.add(raw.name);
    out.push({
      name: raw.name,
      volume: typeof raw.volume === 'number' ? clampVolume(raw.volume) : 1,
      muted: !!raw.muted,
    });
  }
  return out;
}

/**
 * Creates a bus and connects it: `input → output → master`, `wet → reverb`.
 */
export function createBus(
  ctx: BaseAudioContext,
  config: AudioBusConfig,
  master: AudioNode,
  reverb: AudioNode | null,
): AudioBus {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const wet = ctx.createGain();
  const level = busLevel(config.volume, config.muted);
  output.gain.value = level;
  wet.gain.value = level;

  input.connect(output);
  output.connect(master);
  if (reverb) wet.connect(reverb);

  return {
    name: config.name,
    volume: clampVolume(config.volume),
    muted: config.muted,
    input,
    output,
    wet,
    insert: null,
    level,
    fade: createFadeState(),
  };
}

/** The master stage: `masterGain → [insert] → masterOut`. */
export function createMasterStage(
  masterGain: AudioNode,
  masterOut: GainNode,
): InsertStage {
  masterGain.connect(masterOut);
  return {
    input: masterGain,
    output: masterOut,
    insert: null,
    level: 1,
    fade: createFadeState(),
  };
}

/** Sets a bus's volume and mute, on both the dry and the wet path. */
export function setBusLevel(
  bus: AudioBus,
  volume: number,
  muted: boolean,
): void {
  bus.volume = clampVolume(volume);
  bus.muted = muted;
  bus.level = busLevel(bus.volume, muted);
  bus.wet.gain.value = bus.level;
  // A fade in flight reads `bus.level` when it comes back up; writing the gain
  // now would only be overwritten by its ramp.
  if (bus.fade.timer !== null) return;
  const gain = bus.output.gain;
  gain.cancelScheduledValues(bus.output.context.currentTime);
  gain.value = bus.level;
}

function safeDisconnect(from: AudioNode, to: AudioNode): void {
  try {
    from.disconnect(to);
  } catch {
    // Not connected (or a node from a closed context) -- nothing to undo.
  }
}

/**
 * Why `insert` cannot go into a graph on `ctx`, or null when it can. A node
 * from another context (or a library's wrapper object that is not a native
 * AudioNode at all) would make `connect` throw halfway through a splice.
 */
export function insertProblem(
  ctx: BaseAudioContext,
  insert: AudioInsert,
): string | null {
  for (const node of [insert.entry, insert.exit]) {
    if (!node || typeof (node as AudioNode).connect !== 'function') {
      return 'entry and exit must be native AudioNodes';
    }
    if ((node as AudioNode).context !== ctx) {
      return "the node is not a native AudioNode on this player's AudioContext (make it with getAudioContext(); a library's own node type needs a native node on each side)";
    }
  }
  return null;
}

/**
 * Rewires a stage, synchronously: removes its current insert (if any) and
 * splices in `insert`, or restores the direct connection for null. If the new
 * insert cannot be connected the direct connection is restored and the error
 * is rethrown.
 */
export function applyInsert(
  stage: InsertStage,
  insert: AudioInsert | null,
): void {
  if (stage.insert) {
    safeDisconnect(stage.input, stage.insert.entry);
    safeDisconnect(stage.insert.exit, stage.output);
  } else {
    safeDisconnect(stage.input, stage.output);
  }
  stage.insert = null;

  if (!insert) {
    stage.input.connect(stage.output);
    return;
  }

  try {
    stage.input.connect(insert.entry);
    insert.exit.connect(stage.output);
    stage.insert = insert;
  } catch (error) {
    safeDisconnect(stage.input, insert.entry);
    safeDisconnect(insert.exit, stage.output);
    stage.input.connect(stage.output);
    throw error;
  }
}

/**
 * Click-free `applyInsert`: fades the stage's output down, rewires, fades back
 * to the stage's level. A silent stage is rewired at once.
 */
export function spliceInsert(
  ctx: BaseAudioContext,
  stage: InsertStage,
  insert: AudioInsert | null,
): void {
  if (stage.level <= 0) {
    flushFade(stage.fade);
    applyInsert(stage, insert);
    return;
  }
  fadeAround(
    ctx,
    stage.output.gain,
    () => stage.level,
    stage.fade,
    () => {
      try {
        applyInsert(stage, insert);
      } catch (error) {
        console.error('[audio-player] Could not connect the insert:', error);
      }
    },
  );
}

/**
 * Takes a stage out of the graph. Its insert's nodes are disconnected from the
 * stage and otherwise left as they are.
 */
export function disposeStage(stage: InsertStage): void {
  flushFade(stage.fade);
  if (stage.insert) {
    safeDisconnect(stage.input, stage.insert.entry);
    safeDisconnect(stage.insert.exit, stage.output);
    stage.insert = null;
  }
  stage.output.disconnect();
}

export function disposeBus(bus: AudioBus): void {
  disposeStage(bus);
  bus.input.disconnect();
  bus.wet.disconnect();
}

/**
 * The bus a voice asking for `name` goes to. An unknown name falls back to
 * `main` with one warning per name: creating a bus on first use would turn a
 * typo into a silent new bus. Null only before init / after dispose.
 */
export function resolveBus(
  buses: Map<string, AudioBus>,
  name: string | undefined,
  warned: Set<string>,
): AudioBus | null {
  const wanted = name ?? MAIN_BUS;
  const bus = buses.get(wanted);
  if (bus) return bus;
  const main = buses.get(MAIN_BUS) ?? null;
  if (main && !warned.has(wanted)) {
    warned.add(wanted);
    console.warn(
      wanted === MASTER_BUS
        ? `[audio-player] "${MASTER_BUS}" is the final stage, not a bus; using "${MAIN_BUS}".`
        : `[audio-player] No audio bus named "${wanted}"; using "${MAIN_BUS}". Declare it in the audio-player's \`buses\` option or with addBus().`,
    );
  }
  return main;
}
