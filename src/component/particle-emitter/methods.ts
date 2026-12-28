import { ComponentData, ComponentMethods, castTo, rawOf } from '../types';
import { markForDisposal } from '../../loop/dispose';
import type { MessengerT } from '../messenger';
import type { NexusT } from '../nexus';
import type { TransformT } from '../transform';
import { isWorldPointOnScreen } from '../transform/on-screen';
import type { Vec3 } from '../particle-manager/effect';
import {
  burstFromEmitter,
  createEmitterRuntime,
  releaseEmitterRuntime,
  restartEmitter,
  stepEmitter,
  unitDirection,
} from '../particle-manager/emitters';
import type { EmitterRuntime, EmitterStep } from '../particle-manager/emitters';
import { particleSetOf } from '../particle-manager/records';
import type { ParticleSet } from '../particle-manager/records';
import { PARTICLE_FINISHED_MESSAGE } from './data';
import type { ParticleEmitterT, ParticleFinishedBody } from './data';

/**
 * Methods interface for the particle-emitter component.
 */
export interface ParticleEmitterMethods extends ComponentMethods {
  type: 'particle-emitter';
  init: (component: ComponentData) => Promise<void>;
  update: (component: ComponentData, deltaTime: number) => void;
  dispose: (component: ComponentData) => void;
  /**
   * Starts spawning. If the emitter's run had ended (its `duration` ran
   * out), starts a new one from the beginning.
   */
  start: (emitter: ParticleEmitterT) => void;
  /** Stops spawning. Particles already alive finish their lives. */
  stop: (emitter: ParticleEmitterT) => void;
  /**
   * Spawns `count` particles at once, at the emitter, whether or not it is
   * emitting. Returns how many were spawned.
   */
  burst: (emitter: ParticleEmitterT, count: number) => number;
}

/**
 * An emitter's runtime state, held beside the component (keyed by its RAW
 * object) so none of it is component data.
 */
interface EmitterState {
  /** The manager this emitter spawns into, raw. */
  manager: ComponentData;
  set: ParticleSet;
  runtime: EmitterRuntime;
  /** `direction` as last normalized, and the object it was normalized from. */
  directionSource: Vec3 | null;
  direction: Vec3 | null;
}

const states = new WeakMap<object, EmitterState>();

let warnedNoManager = false;
let warnedNoMessenger = false;

/** The scene's particle-manager (raw), found from the root; null if none. */
function findManager(emitter: ParticleEmitterT): ComponentData | null {
  let node = emitter.parent;
  if (!node || node.type !== 'nexus') return null;
  let root = castTo<NexusT>(node);
  while (root.parent && root.parent.type === 'nexus') {
    node = root.parent;
    root = castTo<NexusT>(node);
  }
  const manager = root.getComponentByType('particle-manager', true);
  return manager && manager._disposed !== true ? rawOf(manager) : null;
}

/**
 * The emitter's state, created on first use and rebuilt when its effect key
 * changes or its manager is replaced. Null (with one warning) while the
 * scene has no particle-manager.
 */
function stateOf(emitter: ParticleEmitterT): EmitterState | null {
  const raw = rawOf(emitter);
  let state = states.get(raw);
  if (state && state.manager._disposed === true) {
    // Its pool went with the manager; there is nothing to release.
    states.delete(raw);
    state = undefined;
  }
  if (state && state.runtime.effectKey !== raw.effect) {
    // A new stream; particles of the old effect finish their lives.
    releaseEmitterRuntime(state.set, state.runtime);
    state.runtime = createEmitterRuntime(
      state.set,
      raw.effect,
      raw.space === 'local',
    );
  }
  if (state) return state;

  const manager = findManager(emitter);
  if (!manager) {
    if (!warnedNoManager) {
      warnedNoManager = true;
      console.warn(
        `[particles] particle-emitter '${emitter.name}' found no particle-manager in its scene and will emit nothing. Add one: newComponent('particle-manager', { name: 'Particles' }, scene).`,
      );
    }
    return null;
  }
  const set = particleSetOf(manager);
  state = {
    manager,
    set,
    runtime: createEmitterRuntime(set, raw.effect, raw.space === 'local'),
    directionSource: null,
    direction: null,
  };
  states.set(raw, state);
  return state;
}

const ORIGIN: Vec3 = { x: 0, y: 0, z: 0 };

/** World position of the emitter: its nexus's first transform, or the origin. */
function emitterPosition(emitter: ParticleEmitterT): Vec3 {
  const parent = emitter.parent ? rawOf(emitter.parent) : null;
  if (parent && parent.type === 'nexus') {
    const components = (parent as NexusT).components;
    for (let i = 0; i < components.length; i++) {
      if (components[i].type === 'transform') {
        return (rawOf(components[i]) as TransformT).worldPosition;
      }
    }
  }
  return ORIGIN;
}

/** The nearest messenger up the tree, or null. Not cached: finishing is rare. */
function findMessenger(emitter: ParticleEmitterT): MessengerT | null {
  let node = emitter.parent;
  while (node && node.type === 'nexus') {
    const nexus = castTo<NexusT>(node);
    const messenger = nexus.getComponentByType(
      'messenger',
      false,
    ) as MessengerT | null;
    if (messenger && !messenger._disposed) return messenger;
    node = nexus.parent;
  }
  return null;
}

function onFinished(emitter: ParticleEmitterT): void {
  emitter.emitting = false;

  const messenger = findMessenger(emitter);
  if (messenger) {
    const body: ParticleFinishedBody = {
      emitter: castTo<ParticleEmitterT>(emitter),
      effect: emitter.effect,
    };
    messenger.broadcast(PARTICLE_FINISHED_MESSAGE, { ...body });
  } else if (emitter.autoDispose === 'none' && !warnedNoMessenger) {
    // With autoDispose the emitter is doing its job without a listener.
    warnedNoMessenger = true;
    console.warn(
      `[particles] particle-emitter '${emitter.name}' finished but has no messenger to say so through. Add a messenger to its nexus or to any ancestor nexus (one at the scene root serves every emitter), or set autoDispose.`,
    );
  }

  if (emitter.autoDispose === 'emitter') {
    markForDisposal(emitter);
  } else if (emitter.autoDispose === 'nexus' && emitter.parent) {
    markForDisposal(emitter.parent);
  }
}

const stepScratch: EmitterStep = {
  position: ORIGIN,
  emitting: true,
  culled: false,
  rate: null,
  durationMs: 0,
  direction: null,
  sizeScale: 1,
};

export const ParticleEmitter: ParticleEmitterMethods = {
  type: 'particle-emitter',

  async init(_component: ComponentData): Promise<void> {
    // No-op: the emitter finds its manager on its first update, so the two
    // may be added to the scene in either order.
  },

  update(component: ComponentData, deltaTime: number): void {
    const emitter = component as ParticleEmitterT;
    const state = stateOf(emitter);
    if (!state) return;
    const runtime = state.runtime;
    if (runtime.phase === 'finished') return;

    const position = emitterPosition(emitter);
    if (emitter.direction !== state.directionSource) {
      state.directionSource = emitter.direction;
      state.direction = unitDirection(emitter.direction);
    }

    const step = stepScratch;
    step.position = position;
    step.emitting = emitter.emitting;
    step.culled =
      emitter.emitting &&
      emitter.cullOffscreen &&
      !isWorldPointOnScreen(position.x, position.y, position.z, runtime.reach);
    step.rate = emitter.rate;
    step.durationMs = emitter.duration;
    step.direction = state.direction;
    step.sizeScale = emitter.sizeScale;

    if (stepEmitter(state.set, runtime, deltaTime, step)) onFinished(emitter);
  },

  dispose(component: ComponentData): void {
    component._disposed = true;
    const raw = rawOf(component);
    const state = states.get(raw);
    if (!state) return;
    states.delete(raw);
    // Live particles finish their lives -- unless the manager went first.
    if (state.manager._disposed !== true) {
      releaseEmitterRuntime(state.set, state.runtime);
    }
  },

  start(emitter: ParticleEmitterT): void {
    emitter.emitting = true;
    const state = states.get(rawOf(emitter));
    if (state && state.runtime.phase !== 'emitting') {
      restartEmitter(state.runtime);
    }
  },

  stop(emitter: ParticleEmitterT): void {
    emitter.emitting = false;
  },

  burst(emitter: ParticleEmitterT, count: number): number {
    const state = stateOf(emitter);
    if (!state) return 0;
    return burstFromEmitter(
      state.set,
      state.runtime,
      count,
      emitterPosition(emitter),
      unitDirection(emitter.direction),
      emitter.sizeScale,
    );
  },
};
