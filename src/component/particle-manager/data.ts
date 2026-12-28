import {
  ComponentData,
  ComponentOptions,
  ComponentSerializer,
  ComponentUnique,
  ComponentInstanceMethods,
  DeserializationError,
  DeserializeResult,
  rawOf,
} from '../types';
import type { ParticleManagerMethods } from './methods';
import type { ParticleEffect } from './effect';
import { particleSetOf, setLocalEffect } from './records';
import { addStaticEmitter, listStaticEmitters } from './emitters';
import type { StaticEmitterInit } from './emitters';

/**
 * Owns a scene's particles: cheap, generative effects -- sparks, smoke, dust,
 * rain -- drawn as small camera-facing quads.
 *
 * Particles are NOT components, and neither is a one-shot effect. A particle
 * is one record in this manager's pool, written when it spawns and never
 * touched again: the shader works out where it is from its age. So a frame in
 * which nothing spawns costs nothing, whatever the particle count.
 *
 *   manager.burst('hit-sparks', { position, count: 24 });
 *
 * is fire-and-forget: nothing is returned to keep and nothing needs cleaning
 * up.
 *
 * What a particle looks like and how it moves is an EFFECT: plain, JSON-safe
 * data (see ./effect.ts) named by a key. An effect comes from this manager's
 * own `effects`, which are saved with it, or else from the global registry
 * (`registerParticleEffect`), which code must fill again before a saved scene
 * that uses it is loaded.
 *
 * Live particles are never saved: they are transient by nature.
 *
 * The particles themselves live beside this component at module level, keyed
 * by its raw object (./records.ts).
 */
export interface ParticleManagerT
  extends ComponentData, ComponentInstanceMethods<ParticleManagerMethods> {
  type: 'particle-manager';
  unique: ComponentUnique.GLOBAL;

  /** Total particle records in the pool. Fixed at creation. */
  maxParticles: number;
  /**
   * Fraction (0-1) of the pool reserved for world-layer effects, which are
   * sorted against sprites. Fixed at creation.
   */
  worldShare: number;
  /** Seed for spawn randomness, so a run can be reproduced. */
  seed: number;
}

export interface ParticleManagerOptions extends ComponentOptions {
  /**
   * Total particle records (default 65536). When the pool is full the oldest
   * particles are overwritten.
   */
  maxParticles?: number;
  /** Fraction of the pool reserved for world-layer effects (default 0.5). */
  worldShare?: number;
  /** Seed for spawn randomness (default: a fixed constant). */
  seed?: number;
  /** Effects owned by this manager, by key. Saved with it. */
  effects?: Record<string, ParticleEffect>;
  /** Static emitters to start with (see `addEmitter`). Saved with it. */
  emitters?: StaticEmitterInit[];
}

const DEFAULT_MAX_PARTICLES = 65536;
const DEFAULT_WORLD_SHARE = 0.5;
const DEFAULT_SEED = 0x9e3779b9;

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function builder(options: ParticleManagerOptions): ParticleManagerT {
  const maxParticles = Math.max(
    1,
    Math.floor(finiteOr(options.maxParticles, DEFAULT_MAX_PARTICLES)),
  );
  const worldShare = Math.min(
    1,
    Math.max(0, finiteOr(options.worldShare, DEFAULT_WORLD_SHARE)),
  );
  const seed = finiteOr(options.seed, DEFAULT_SEED) >>> 0;

  const manager = {
    type: 'particle-manager' as const,
    name: options.name,
    unique: ComponentUnique.GLOBAL,
    parent: null,
    _disposed: false,

    maxParticles,
    worldShare,
    seed,
  };

  // Keyed by this raw object, which is what `rawOf(proxy)` returns later.
  const set = particleSetOf(manager, { maxParticles, worldShare, seed });
  if (options.effects && typeof options.effects === 'object') {
    for (const key of Object.keys(options.effects)) {
      const definition = options.effects[key];
      if (definition && typeof definition === 'object') {
        setLocalEffect(set, key, definition);
      }
    }
  }
  if (Array.isArray(options.emitters)) {
    for (const init of options.emitters) addStaticEmitter(set, init);
  }

  return manager as unknown as ParticleManagerT;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serialize(component: ComponentData): any {
  const manager = component as ParticleManagerT;
  // Keyed by the RAW object: a caller may hand over the component's Proxy.
  const set = particleSetOf(rawOf(component));
  const effects: Record<string, ParticleEffect> = {};
  for (const [key, definition] of set.localDefinitions) {
    effects[key] = definition;
  }
  return {
    type: 'particle-manager',
    name: manager.name,
    maxParticles: manager.maxParticles,
    worldShare: manager.worldShare,
    seed: manager.seed,
    effects,
    emitters: listStaticEmitters(set),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function deserialize(data: any): DeserializeResult<ParticleManagerT> {
  const errors: DeserializationError[] = [];

  if (!data || typeof data !== 'object') {
    return {
      component: null,
      errors: [
        {
          code: 'INVALID_DATA',
          message: 'particle-manager deserialize received non-object data',
        },
      ],
    };
  }

  const { type, name } = data;
  if (type !== 'particle-manager') {
    errors.push({
      code: 'TYPE_MISMATCH',
      message: `type ${type} does not match "particle-manager"`,
    });
  }
  if (!name) {
    errors.push({
      code: 'MISSING_NAME',
      message: 'particle-manager requires a name',
    });
  }
  if (errors.length > 0) {
    return { component: null, errors };
  }

  // Field-level validation of each effect is normalizeEffect's: a bad field
  // falls back to its default with a warning.
  let effects: Record<string, ParticleEffect> | undefined;
  if (data.effects && typeof data.effects === 'object') {
    effects = {};
    for (const key of Object.keys(data.effects)) {
      const definition = data.effects[key];
      if (definition && typeof definition === 'object') {
        effects[key] = definition as ParticleEffect;
      } else {
        errors.push({
          code: 'INVALID_EFFECT',
          message: `particle-manager "${name}": effect "${key}" is not an object and was skipped`,
        });
      }
    }
  }

  return {
    component: builder({
      name: name as string,
      maxParticles: data.maxParticles as number | undefined,
      worldShare: data.worldShare as number | undefined,
      seed: data.seed as number | undefined,
      effects,
      emitters: Array.isArray(data.emitters)
        ? (data.emitters as StaticEmitterInit[])
        : undefined,
    }),
    errors,
  };
}

export const ParticleManagerSerializer: ComponentSerializer = {
  serialize,
  deserialize,
};

/**
 * particle-manager's own data fields. Its particles and effects are reached
 * through its methods.
 */
export const PROPERTY_ALLOWLIST: string[] = [
  'maxParticles',
  'worldShare',
  'seed',
];
