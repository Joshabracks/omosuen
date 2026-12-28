import { ComponentData, ComponentMethods, rawOf } from '../types';
import { ParticleManagerT } from './data';
import { bumpRenderableVersion } from '../renderable-version';
import { registeredParticleEffect } from './effect';
import type { ParticleEffect } from './effect';
import {
  advanceParticleSet,
  burstParticles,
  deleteParticleSet,
  particleSetOf,
  setCameraFocus,
  setLocalEffect,
} from './records';
import type { BurstOptions, ParticleSet } from './records';
import {
  addStaticEmitter,
  getStaticEmitter,
  listStaticEmitters,
  removeStaticEmitter,
  setStaticEmitter,
  staticEmitterCount,
  stepStaticEmitters,
} from './emitters';
import type {
  StaticEmitterInit,
  StaticEmitterPatch,
  StaticEmitterRecord,
} from './emitters';
import type { Vec3 } from './effect';
import {
  isWorldPointOnScreen,
  primaryCameraPosition,
} from '../transform/on-screen';

/**
 * Methods interface for the particle-manager component.
 *
 * `update` only advances the manager's clock and releases what has expired:
 * no particle is visited. Spawning writes records; everything else about a
 * particle is the shader's.
 */
export interface ParticleManagerMethods extends ComponentMethods {
  type: 'particle-manager';
  init: (component: ComponentData) => Promise<void>;
  update: (component: ComponentData, deltaTime: number) => void;
  dispose: (component: ComponentData) => void;
  /**
   * Spawns a one-shot group of particles of effect `effectKey` at a world
   * position. Fire-and-forget: nothing to keep, nothing to clean up. Returns
   * how many were spawned -- 0, with one warning per key, for an unknown
   * effect.
   */
  burst: (
    manager: ParticleManagerT,
    effectKey: string,
    options: BurstOptions,
  ) => number;
  /**
   * Adds or replaces one of this manager's own effects, or removes it with
   * `null`. Its own effects take precedence over `registerParticleEffect` and
   * are saved with the manager. Particles already alive take on a replaced
   * effect's new look and motion at once.
   */
  setEffect: (
    manager: ParticleManagerT,
    key: string,
    definition: ParticleEffect | null,
  ) => void;
  /** Whether `key` names an effect, here or in the global registry. */
  hasEffect: (manager: ParticleManagerT, key: string) => boolean;
  /** The keys of this manager's own effects. */
  effectKeys: (manager: ParticleManagerT) => string[];
  /**
   * Adds a STATIC EMITTER: a continuous stream of effect `init.effect` at a
   * fixed world position, with no nexus or component behind it. Returns its
   * id, or null (with a warning) when the effect key or position is missing.
   * Static emitters are saved with the manager.
   */
  addEmitter: (
    manager: ParticleManagerT,
    init: StaticEmitterInit,
  ) => string | null;
  /** Changes a static emitter. Returns false when there is no such id. */
  setEmitter: (
    manager: ParticleManagerT,
    id: string,
    patch: StaticEmitterPatch,
  ) => boolean;
  /**
   * Removes a static emitter; its live particles finish their lives. Returns
   * false when there is no such id.
   */
  removeEmitter: (manager: ParticleManagerT, id: string) => boolean;
  /** A copy of a static emitter's record, or null. */
  getEmitter: (
    manager: ParticleManagerT,
    id: string,
  ) => StaticEmitterRecord | null;
  /** The ids of every static emitter, in the order they were added. */
  emitterIds: (manager: ParticleManagerT) => string[];
}

/** An emitter is culled when no camera can see anywhere its stream reaches. */
function emitterOffScreen(position: Vec3, reach: number): boolean {
  return !isWorldPointOnScreen(position.x, position.y, position.z, reach);
}

function setOf(manager: ComponentData): ParticleSet {
  return particleSetOf(rawOf(manager));
}

export const ParticleManager: ParticleManagerMethods = {
  type: 'particle-manager',

  async init(_component: ComponentData): Promise<void> {
    // No-op: the pool is created by the builder and GPU resources by the
    // camera, the first time it draws this manager.
  },

  update(component: ComponentData, deltaTime: number): void {
    const set = setOf(component);
    advanceParticleSet(set, deltaTime);
    // For `camera-volume` effects (weather that follows the view).
    setCameraFocus(set, primaryCameraPosition());
    if (staticEmitterCount(set) > 0) {
      stepStaticEmitters(set, deltaTime, emitterOffScreen);
    }
  },

  dispose(component: ComponentData): void {
    component._disposed = true;
    deleteParticleSet(rawOf(component));
    bumpRenderableVersion('particle-manager');
  },

  burst(
    manager: ParticleManagerT,
    effectKey: string,
    options: BurstOptions,
  ): number {
    if (!options || !options.position) {
      console.warn(
        `[particles] burst('${effectKey}') needs a position: ` +
          '{ position: { x, y, z } }',
      );
      return 0;
    }
    return burstParticles(setOf(manager), effectKey, options);
  },

  setEffect(
    manager: ParticleManagerT,
    key: string,
    definition: ParticleEffect | null,
  ): void {
    setLocalEffect(setOf(manager), key, definition);
  },

  hasEffect(manager: ParticleManagerT, key: string): boolean {
    return (
      setOf(manager).localEffects.has(key) ||
      registeredParticleEffect(key) !== undefined
    );
  },

  effectKeys(manager: ParticleManagerT): string[] {
    return Array.from(setOf(manager).localEffects.keys());
  },

  addEmitter(
    manager: ParticleManagerT,
    init: StaticEmitterInit,
  ): string | null {
    return addStaticEmitter(setOf(manager), init);
  },

  setEmitter(
    manager: ParticleManagerT,
    id: string,
    patch: StaticEmitterPatch,
  ): boolean {
    return setStaticEmitter(setOf(manager), id, patch);
  },

  removeEmitter(manager: ParticleManagerT, id: string): boolean {
    return removeStaticEmitter(setOf(manager), id);
  },

  getEmitter(
    manager: ParticleManagerT,
    id: string,
  ): StaticEmitterRecord | null {
    return getStaticEmitter(setOf(manager), id);
  },

  emitterIds(manager: ParticleManagerT): string[] {
    return listStaticEmitters(setOf(manager)).map((record) => record.id);
  },
};
