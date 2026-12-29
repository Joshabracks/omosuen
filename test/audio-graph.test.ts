/**
 * Audio graph: the per-voice chain, buses and insert stages.
 *
 * `voice-chain.ts` and `bus.ts` are leaf modules that take a context and
 * build Web Audio nodes on it. Node has no Web Audio, so this runs them
 * against a fake context whose nodes only record `connect` / `disconnect`,
 * and pins the SHAPE of the graph: what reaches what. It cannot say anything
 * about sound; the browser scene `test/scenes/audio-test.js` is for that.
 *
 * Run: npx tsx test/audio-graph.test.ts
 */

import {
  MAIN_BUS,
  applyInsert,
  createBus,
  createMasterStage,
  disposeBus,
  insertProblem,
  normalizeBusConfigs,
  resolveBus,
  setBusLevel,
  spliceInsert,
  type AudioBus,
} from '../src/component/audio-player/bus';
import {
  buildVoiceChain,
  createFadeState,
  disconnectVoice,
  fadeAround,
  moveVoice,
  rewireVoiceSpatial,
  setVoiceMixBand,
  setVoiceReverb,
  setVoiceSpatialPosition,
  setVoiceVolume,
  voiceOutput,
  type VoiceSettings,
} from '../src/component/audio-player/voice-chain';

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

// ── Fake Web Audio ──

class FakeParam {
  value = 0;
  log: string[] = [];
  cancelScheduledValues(): void {
    this.log.push('cancel');
  }
  setValueAtTime(v: number): void {
    this.log.push(`set:${v}`);
    this.value = v;
  }
  exponentialRampToValueAtTime(v: number): void {
    this.log.push(`ramp:${v}`);
    this.value = v;
  }
}

class FakeNode {
  outputs = new Set<FakeNode>();
  gain = new FakeParam();
  pan = new FakeParam();
  frequency = new FakeParam();
  Q = new FakeParam();
  positionX = new FakeParam();
  positionY = new FakeParam();
  positionZ = new FakeParam();
  type = '';
  panningModel = '';
  distanceModel = '';

  constructor(
    public context: FakeContext,
    public kind: string,
  ) {
    this.gain.value = kind === 'gain' ? 1 : 0;
  }

  connect(to: FakeNode): FakeNode {
    if (to.context !== this.context) {
      throw new Error('InvalidAccessError: different context');
    }
    this.outputs.add(to);
    return to;
  }

  disconnect(to?: FakeNode): void {
    if (to === undefined) {
      this.outputs.clear();
      return;
    }
    if (!this.outputs.has(to)) {
      throw new Error('InvalidAccessError: not connected');
    }
    this.outputs.delete(to);
  }
}

class FakeContext {
  currentTime = 0;
  destination = new FakeNode(this, 'destination');
  createGain(): FakeNode {
    return new FakeNode(this, 'gain');
  }
  createStereoPanner(): FakeNode {
    return new FakeNode(this, 'stereo');
  }
  createPanner(): FakeNode {
    return new FakeNode(this, 'hrtf');
  }
  createBiquadFilter(): FakeNode {
    return new FakeNode(this, 'biquad');
  }
  createConvolver(): FakeNode {
    return new FakeNode(this, 'convolver');
  }
}

function asCtx(ctx: FakeContext): BaseAudioContext {
  return ctx as unknown as BaseAudioContext;
}
function asNode<T extends AudioNode = AudioNode>(node: FakeNode): T {
  return node as unknown as T;
}
function fake(node: AudioNode): FakeNode {
  return node as unknown as FakeNode;
}

/** Every node on some path from `from` to `to`, or null if none reaches. */
function path(from: FakeNode, to: FakeNode): FakeNode[] | null {
  if (from === to) return [from];
  const seen = new Set<FakeNode>([from]);
  const queue: FakeNode[][] = [[from]];
  while (queue.length > 0) {
    const trail = queue.shift()!;
    for (const next of trail[trail.length - 1].outputs) {
      if (seen.has(next)) continue;
      const extended = [...trail, next];
      if (next === to) return extended;
      seen.add(next);
      queue.push(extended);
    }
  }
  return null;
}

function reaches(from: FakeNode | AudioNode, to: FakeNode | AudioNode): boolean {
  return path(from as FakeNode, to as FakeNode) !== null;
}

function kinds(from: FakeNode | AudioNode, to: FakeNode | AudioNode): string {
  const trail = path(from as FakeNode, to as FakeNode);
  return trail ? trail.map((n) => n.kind).join('>') : 'unreachable';
}

function settings(over: Partial<VoiceSettings> = {}): VoiceSettings {
  return {
    volume: 1,
    pan: 0,
    mix: [],
    spatial: false,
    spatialX: 0,
    spatialY: 0,
    spatialZ: 0,
    reverb: 0,
    ...over,
  };
}

interface Rig {
  ctx: FakeContext;
  master: FakeNode;
  masterOut: FakeNode;
  convolver: FakeNode;
  buses: Map<string, AudioBus>;
  bus(name: string, volume?: number, muted?: boolean): AudioBus;
}

/** The graph the audio-player's init builds, with a `main` bus. */
function rig(): Rig {
  const ctx = new FakeContext();
  const master = ctx.createGain();
  const masterOut = ctx.createGain();
  masterOut.connect(ctx.destination);
  createMasterStage(asNode(master), asNode<GainNode>(masterOut));
  const convolver = ctx.createConvolver();
  convolver.connect(master);
  const buses = new Map<string, AudioBus>();
  const r: Rig = {
    ctx,
    master,
    masterOut,
    convolver,
    buses,
    bus(name, volume = 1, muted = false) {
      const bus = createBus(
        asCtx(ctx),
        { name, volume, muted },
        asNode(master),
        asNode(convolver),
      );
      buses.set(name, bus);
      return bus;
    },
  };
  r.bus(MAIN_BUS);
  return r;
}

async function main(): Promise<void> {
  // ── Voice chain ──
  console.log('\nVoice chain');
  {
    const r = rig();
    const mainBus = r.buses.get(MAIN_BUS)!;
    const head = r.ctx.createGain();
    head.kind = 'head';
    const chain = buildVoiceChain(
      asCtx(r.ctx),
      asNode(head),
      settings({ volume: 0.5, pan: -0.25, reverb: 0.4, mix: [0, 0.5, -1] }),
      mainBus,
    );

    check(
      'stereo voice: head → 3 EQ → gain → stereo panner → bus input',
      kinds(head, mainBus.input) ===
        'head>biquad>biquad>biquad>gain>stereo>gain',
      kinds(head, mainBus.input),
    );
    check(
      'dry path reaches the destination',
      reaches(head, r.ctx.destination),
    );
    check(
      'wet path: panner → reverb send → bus wet → convolver → master',
      fake(chain.panner).outputs.has(fake(chain.reverbSend)) &&
        kinds(chain.reverbSend, r.master) === 'gain>gain>convolver>gain' &&
        fake(chain.reverbSend).outputs.has(fake(mainBus.wet)),
      kinds(chain.reverbSend, r.master),
    );
    check(
      'settings land on the nodes',
      chain.gain.gain.value === 0.5 &&
        chain.panner.pan.value === -0.25 &&
        chain.reverbSend.gain.value === 0.4 &&
        chain.filters[1].gain.value === 6 &&
        chain.filters[2].gain.value === -12,
    );
    check('a stereo voice has no spatial panner', chain.spatialPanner === null);

    setVoiceVolume(chain, 2);
    setVoiceReverb(chain, -1);
    setVoiceMixBand(chain, 0, 1);
    setVoiceMixBand(chain, 9, 1);
    check(
      'live setters clamp, and an out-of-range band is ignored',
      chain.gain.gain.value === 1 &&
        chain.reverbSend.gain.value === 0 &&
        chain.filters[0].gain.value === 12,
    );
  }
  {
    const r = rig();
    const mainBus = r.buses.get(MAIN_BUS)!;
    const head = r.ctx.createGain();
    head.kind = 'head';
    const chain = buildVoiceChain(
      asCtx(r.ctx),
      asNode(head),
      settings({ spatial: true, spatialX: 1, spatialY: 2, spatialZ: 3 }),
      mainBus,
    );
    check(
      'spatial voice: head → gain → HRTF panner → bus input',
      kinds(head, mainBus.input) === 'head>gain>hrtf>gain',
      kinds(head, mainBus.input),
    );
    check(
      'the stereo panner is not in a spatial voice',
      fake(chain.panner).outputs.size === 0 &&
        !fake(chain.gain).outputs.has(fake(chain.panner)),
    );
    check(
      'spatial position lands on the panner',
      chain.spatialPanner!.positionX.value === 1 &&
        chain.spatialPanner!.positionY.value === 2 &&
        chain.spatialPanner!.positionZ.value === 3,
    );
    check(
      'reverb send is fed by the spatial panner',
      fake(chain.spatialPanner!).outputs.has(fake(chain.reverbSend)),
    );
  }

  // ── Spatial rewire stays on the voice's bus ──
  console.log('\nSpatial rewire');
  {
    const r = rig();
    const sfx = r.bus('sfx');
    const mainBus = r.buses.get(MAIN_BUS)!;
    const head = r.ctx.createGain();
    const chain = buildVoiceChain(asCtx(r.ctx), asNode(head), settings(), sfx);

    rewireVoiceSpatial(asCtx(r.ctx), chain, sfx, true, 4, 5, 6);
    check(
      'stereo → spatial keeps the voice on its bus',
      chain.spatialPanner !== null &&
        fake(chain.spatialPanner).outputs.has(fake(sfx.input)) &&
        !reaches(head, mainBus.input),
    );
    check(
      'the old panner is fully detached',
      fake(chain.panner).outputs.size === 0,
    );
    check(
      'the reverb send follows the new panner, once',
      fake(chain.spatialPanner!).outputs.has(fake(chain.reverbSend)) &&
        fake(chain.reverbSend).outputs.size === 1 &&
        fake(chain.reverbSend).outputs.has(fake(sfx.wet)),
    );

    setVoiceSpatialPosition(chain, 7, 8, 9);
    check(
      'position updates reach the new panner',
      chain.spatialPanner!.positionX.value === 7,
    );

    const hrtf = chain.spatialPanner!;
    rewireVoiceSpatial(asCtx(r.ctx), chain, sfx, false, 0, 0, 0);
    check(
      'spatial → stereo restores the stereo panner on the same bus',
      chain.spatialPanner === null &&
        fake(chain.panner).outputs.has(fake(sfx.input)) &&
        fake(chain.panner).outputs.has(fake(chain.reverbSend)) &&
        fake(hrtf).outputs.size === 0 &&
        fake(chain.gain).outputs.size === 1,
    );

    const before = [...fake(chain.gain).outputs];
    rewireVoiceSpatial(asCtx(r.ctx), chain, sfx, false, 0, 0, 0);
    check(
      'rewiring to the mode already in use changes nothing',
      fake(chain.gain).outputs.size === 1 &&
        fake(chain.gain).outputs.has(before[0]),
    );
  }

  // ── Buses ──
  console.log('\nBuses');
  {
    const r = rig();
    const music = r.bus('music', 0.5);
    const mainBus = r.buses.get(MAIN_BUS)!;

    check(
      'bus: input → output → master → master out → destination',
      kinds(music.input, r.ctx.destination) ===
        'gain>gain>gain>gain>destination',
    );
    check(
      'bus level is on both the dry output and the wet gain',
      music.output.gain.value === 0.5 && music.wet.gain.value === 0.5,
    );

    setBusLevel(music, 0.8, true);
    check(
      'muting silences dry and wet but keeps the volume',
      music.output.gain.value === 0 &&
        music.wet.gain.value === 0 &&
        music.volume === 0.8 &&
        music.muted,
    );
    setBusLevel(music, 0.8, false);
    check(
      'unmuting restores the volume on both',
      music.output.gain.value === 0.8 && music.wet.gain.value === 0.8,
    );

    const head = r.ctx.createGain();
    const chain = buildVoiceChain(
      asCtx(r.ctx),
      asNode(head),
      settings(),
      music,
    );
    moveVoice(chain, music, mainBus);
    check(
      'moving a voice re-points dry and wet, leaving nothing behind',
      fake(voiceOutput(chain)).outputs.has(fake(mainBus.input)) &&
        !fake(voiceOutput(chain)).outputs.has(fake(music.input)) &&
        fake(chain.reverbSend).outputs.size === 1 &&
        fake(chain.reverbSend).outputs.has(fake(mainBus.wet)),
    );

    disposeBus(music);
    check(
      'a disposed bus feeds nothing',
      !reaches(music.input, r.master) && !reaches(music.wet, r.convolver),
    );

    disconnectVoice(chain, asNode(head));
    check(
      'a disconnected voice reaches nothing',
      !reaches(head, r.ctx.destination) &&
        fake(head).outputs.size === 0 &&
        fake(chain.reverbSend).outputs.size === 0,
    );
  }

  // ── Bus lookup ──
  console.log('\nBus lookup');
  {
    const r = rig();
    const sfx = r.bus('sfx');
    const warned = new Set<string>();
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (msg: string): void => {
      warnings.push(msg);
    };
    try {
      check('a known name resolves', resolveBus(r.buses, 'sfx', warned) === sfx);
      check(
        'no name means main',
        resolveBus(r.buses, undefined, warned) === r.buses.get(MAIN_BUS),
      );
      const fallback = resolveBus(r.buses, 'sxf', warned);
      resolveBus(r.buses, 'sxf', warned);
      check(
        'an unknown name falls back to main',
        fallback === r.buses.get(MAIN_BUS),
      );
      check(
        'and warns once per name',
        warnings.length === 1,
        `${warnings.length} warnings`,
      );
      resolveBus(r.buses, 'master', warned);
      check('"master" is not a bus a voice can use', warnings.length === 2);
      check(
        'no buses at all (before init) resolves to null, silently',
        resolveBus(new Map(), 'x', warned) === null && warnings.length === 2,
      );

      const configs = normalizeBusConfigs([
        { name: 'a', volume: 3 },
        { name: 'a' },
        { name: 'master' },
        { name: '' },
        null,
        { name: 'b', muted: 1 },
      ]);
      check(
        'bus configs: bad and repeated names dropped, defaults filled',
        JSON.stringify(configs) ===
          JSON.stringify([
            { name: 'a', volume: 1, muted: false },
            { name: 'b', volume: 1, muted: true },
          ]),
        JSON.stringify(configs),
      );
      check('a non-array option is no buses', normalizeBusConfigs(7).length === 0);
    } finally {
      console.warn = realWarn;
    }
  }

  // ── Inserts ──
  console.log('\nInserts');
  {
    const r = rig();
    const sfx = r.bus('sfx');
    const entry = r.ctx.createGain();
    entry.kind = 'entry';
    const exit = r.ctx.createGain();
    exit.kind = 'exit';
    entry.connect(exit);

    applyInsert(sfx, { entry: asNode(entry), exit: asNode(exit) });
    check(
      'insert: input → entry … exit → output, and no direct path',
      kinds(sfx.input, sfx.output) === 'gain>entry>exit>gain' &&
        !fake(sfx.input).outputs.has(fake(sfx.output)),
      kinds(sfx.input, sfx.output),
    );

    const single = r.ctx.createGain();
    single.kind = 'single';
    applyInsert(sfx, { entry: asNode(single), exit: asNode(single) });
    check(
      'replacing an insert detaches the old one from the stage',
      kinds(sfx.input, sfx.output) === 'gain>single>gain' &&
        !fake(sfx.input).outputs.has(entry) &&
        !exit.outputs.has(fake(sfx.output)),
    );
    check(
      "the old insert's own wiring is left alone",
      entry.outputs.has(exit),
    );

    applyInsert(sfx, null);
    check(
      'clearing restores the direct connection',
      fake(sfx.input).outputs.has(fake(sfx.output)) &&
        fake(sfx.input).outputs.size === 1 &&
        single.outputs.size === 0 &&
        sfx.insert === null,
    );

    const other = new FakeContext();
    const foreign = other.createGain();
    check(
      'a node from another context is refused before anything is touched',
      insertProblem(asCtx(r.ctx), {
        entry: asNode(foreign),
        exit: asNode(foreign),
      }) !== null &&
        insertProblem(asCtx(r.ctx), {
          entry: asNode(single),
          exit: asNode(single),
        }) === null,
    );
    check(
      'a wrapper that is not an AudioNode is refused',
      insertProblem(asCtx(r.ctx), {
        entry: {} as AudioNode,
        exit: {} as AudioNode,
      }) !== null,
    );

    let threw = false;
    try {
      applyInsert(sfx, { entry: asNode(single), exit: asNode(foreign) });
    } catch {
      threw = true;
    }
    check(
      'a connect that fails halfway restores the direct connection',
      threw &&
        sfx.insert === null &&
        fake(sfx.input).outputs.size === 1 &&
        fake(sfx.input).outputs.has(fake(sfx.output)),
    );

    // Master stage
    const masterStage = createMasterStage(
      asNode(r.master),
      asNode<GainNode>(r.masterOut),
    );
    applyInsert(masterStage, { entry: asNode(single), exit: asNode(single) });
    check(
      'master insert sits between the master gain and the destination',
      kinds(r.master, r.ctx.destination) === 'gain>single>gain>destination' &&
        !r.master.outputs.has(r.masterOut),
      kinds(r.master, r.ctx.destination),
    );
    check(
      'and every bus now passes through it',
      path(fake(sfx.input), r.ctx.destination)?.includes(single) === true,
    );
  }

  // ── Fades ──
  console.log('\nFades');
  {
    const r = rig();
    const sfx = r.bus('sfx', 0.6);
    const a = r.ctx.createGain();
    a.kind = 'a';
    const b = r.ctx.createGain();
    b.kind = 'b';

    spliceInsert(asCtx(r.ctx), sfx, { entry: asNode(a), exit: asNode(a) });
    check(
      'a splice does not rewire until the fade is down',
      sfx.insert === null && fake(sfx.input).outputs.has(fake(sfx.output)),
    );
    // A second change before the first has landed must not drop the first.
    spliceInsert(asCtx(r.ctx), sfx, { entry: asNode(b), exit: asNode(b) });
    check(
      'a second splice applies the waiting one first',
      sfx.insert !== null && fake(sfx.insert.entry) === a,
    );
    setBusLevel(sfx, 0.3, false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    check(
      'after the fade the latest insert is in',
      kinds(sfx.input, sfx.output) === 'gain>b>gain',
      kinds(sfx.input, sfx.output),
    );
    check(
      'and the gain came back to the level set DURING the fade',
      sfx.output.gain.value === 0.3,
      String(sfx.output.gain.value),
    );

    setBusLevel(sfx, 0.3, true);
    spliceInsert(asCtx(r.ctx), sfx, null);
    check(
      'a muted bus is rewired at once and stays silent',
      sfx.insert === null &&
        fake(sfx.input).outputs.has(fake(sfx.output)) &&
        sfx.output.gain.value === 0,
    );

    // fadeAround to a zero level must end at exactly zero.
    const param = new FakeParam();
    param.value = 1;
    let level = 1;
    let applied = 0;
    fadeAround(
      asCtx(r.ctx),
      param as unknown as AudioParam,
      () => level,
      createFadeState(),
      () => {
        applied++;
      },
    );
    level = 0;
    await new Promise((resolve) => setTimeout(resolve, 40));
    check(
      'a fade back to level 0 ends at exactly 0',
      applied === 1 && param.value === 0,
      `${applied} applied, value ${param.value}`,
    );
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void main();
