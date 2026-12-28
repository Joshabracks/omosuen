import {
  ComponentData,
  ComponentOptions,
  ComponentSerializer,
  ComponentUnique,
  ComponentInstanceMethods,
  DeserializationError,
  DeserializeResult,
} from '../types';
import type { Vec3 } from '../particle-manager/effect';
import type { ParticleEmitterMethods } from './methods';

/** Sent through the nearest messenger when an emitter's run finishes. */
export const PARTICLE_FINISHED_MESSAGE = 'particle:finished';

/**
 * Body of a `PARTICLE_FINISHED_MESSAGE`. `emitter` is the particle-emitter
 * component whose run finished and `effect` its effect key.
 */
export interface ParticleFinishedBody {
  emitter: ParticleEmitterT;
  effect: string;
}

/**
 * `'world'`: a particle stays where it was spawned (smoke left behind by a
 * moving torch). `'local'`: particles move with the emitter (a shield aura).
 */
export type ParticleEmitterSpace = 'world' | 'local';

/**
 * What happens when a run with a `duration` finishes: nothing, the emitter
 * component is disposed, or its whole nexus is.
 */
export type ParticleEmitterAutoDispose = 'none' | 'emitter' | 'nexus';

/**
 * A continuous stream of particles that follows an entity.
 *
 * Position is NOT stored here: the emitter sits at its nexus's sibling
 * `transform`, like a light or a vision source. Its particles belong to the
 * scene's `particle-manager`, which must exist -- an emitter never creates
 * one, and warns once if there is none.
 *
 * The emitter runs on its OWN clock, fed by its `update`: under a
 * `speed-dial` its particles slow with everything else in that subtree, and
 * under a paused nexus they hang in the air until it resumes.
 *
 * For a one-off puff that needs no entity, use `particleManager.burst()`;
 * for a fixed stream that needs no entity, `particleManager.addEmitter()`.
 */
export interface ParticleEmitterT
  extends ComponentData, ComponentInstanceMethods<ParticleEmitterMethods> {
  type: 'particle-emitter';
  unique: ComponentUnique.FALSE;

  /** Effect key (see `registerParticleEffect`). May be changed at any time. */
  effect: string;
  /**
   * Whether it is spawning. Clearing it lets live particles finish. Use
   * `start()` rather than setting it to restart a run that has finished.
   */
  emitting: boolean;
  /** Fixed at creation. */
  space: ParticleEmitterSpace;
  /** Particles per second; null uses the effect's own rate. */
  rate: number | null;
  /**
   * Milliseconds of emitting after which the run ends; 0 = until stopped.
   * When the last particle of a finished run has died the emitter sends
   * `PARTICLE_FINISHED_MESSAGE` and applies `autoDispose`.
   */
  duration: number;
  /** Centre of the emission cone; null uses the effect's own. */
  direction: Vec3 | null;
  /** Multiplies every particle's size. */
  sizeScale: number;
  autoDispose: ParticleEmitterAutoDispose;
  /**
   * Spawn nothing while no camera can see anywhere the stream reaches
   * (default true). Turn off for an emitter whose particles must already be
   * in the air when it scrolls into view.
   */
  cullOffscreen: boolean;
}

export interface ParticleEmitterOptions extends ComponentOptions {
  effect: string;
  /** Default true. */
  emitting?: boolean;
  /** Default `'world'`. */
  space?: ParticleEmitterSpace;
  rate?: number | null;
  /** Milliseconds; default 0 (until stopped). */
  duration?: number;
  direction?: Vec3 | null;
  sizeScale?: number;
  /** Default `'none'`. */
  autoDispose?: ParticleEmitterAutoDispose;
  /** Default true. */
  cullOffscreen?: boolean;
}

function isVec(v: unknown): v is Vec3 {
  if (!v || typeof v !== 'object') return false;
  const c = v as Record<string, unknown>;
  return (
    Number.isFinite(c.x as number) &&
    Number.isFinite(c.y as number) &&
    Number.isFinite(c.z as number)
  );
}

export function builder(options: ParticleEmitterOptions): ParticleEmitterT {
  const direction = options.direction;
  const emitter = {
    type: 'particle-emitter' as const,
    name: options.name,
    unique: ComponentUnique.FALSE,
    parent: null,
    _disposed: false,

    effect: typeof options.effect === 'string' ? options.effect : '',
    emitting: options.emitting !== false,
    space: options.space === 'local' ? 'local' : 'world',
    rate:
      typeof options.rate === 'number' && Number.isFinite(options.rate)
        ? Math.max(0, options.rate)
        : null,
    duration:
      typeof options.duration === 'number' && options.duration > 0
        ? options.duration
        : 0,
    direction: isVec(direction)
      ? { x: direction.x, y: direction.y, z: direction.z }
      : null,
    sizeScale:
      typeof options.sizeScale === 'number' &&
      Number.isFinite(options.sizeScale)
        ? options.sizeScale
        : 1,
    autoDispose:
      options.autoDispose === 'emitter' || options.autoDispose === 'nexus'
        ? options.autoDispose
        : 'none',
    cullOffscreen: options.cullOffscreen !== false,
  };

  return emitter as unknown as ParticleEmitterT;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serialize(component: ComponentData): any {
  const emitter = component as ParticleEmitterT;
  const direction = emitter.direction;
  return {
    type: 'particle-emitter',
    name: emitter.name,
    effect: emitter.effect,
    emitting: emitter.emitting,
    space: emitter.space,
    rate: emitter.rate,
    duration: emitter.duration,
    direction: direction
      ? { x: direction.x, y: direction.y, z: direction.z }
      : null,
    sizeScale: emitter.sizeScale,
    autoDispose: emitter.autoDispose,
    cullOffscreen: emitter.cullOffscreen,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function deserialize(data: any): DeserializeResult<ParticleEmitterT> {
  const errors: DeserializationError[] = [];

  if (!data || typeof data !== 'object') {
    return {
      component: null,
      errors: [
        {
          code: 'INVALID_DATA',
          message: 'particle-emitter deserialize received non-object data',
        },
      ],
    };
  }

  const { type, name, effect } = data;
  if (type !== 'particle-emitter') {
    errors.push({
      code: 'TYPE_MISMATCH',
      message: `type ${type} does not match "particle-emitter"`,
    });
  }
  if (!name) {
    errors.push({
      code: 'MISSING_NAME',
      message: 'particle-emitter requires a name',
    });
  }
  if (typeof effect !== 'string' || !effect) {
    errors.push({
      code: 'MISSING_EFFECT',
      message: 'particle-emitter requires an effect key',
    });
  }
  if (errors.length > 0) {
    return { component: null, errors };
  }

  return {
    component: builder({
      name: name as string,
      effect: effect as string,
      emitting: data.emitting as boolean | undefined,
      space: data.space as ParticleEmitterSpace | undefined,
      rate: data.rate as number | null | undefined,
      duration: data.duration as number | undefined,
      direction: data.direction as Vec3 | null | undefined,
      sizeScale: data.sizeScale as number | undefined,
      autoDispose: data.autoDispose as ParticleEmitterAutoDispose | undefined,
      cullOffscreen: data.cullOffscreen as boolean | undefined,
    }),
    errors,
  };
}

export const ParticleEmitterSerializer: ComponentSerializer = {
  serialize,
  deserialize,
};

export const PROPERTY_ALLOWLIST: string[] = [
  'effect',
  'emitting',
  'space',
  'rate',
  'duration',
  'direction',
  'sizeScale',
  'autoDispose',
  'cullOffscreen',
];
