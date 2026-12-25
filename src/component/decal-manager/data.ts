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
import type { DecalManagerMethods } from './methods';
import { addDecalRecord, copyDecalRecord, decalSetOf } from './records';
import type { DecalInit } from './records';

/**
 * Owns a scene's decals: single images projected onto cell-map terrain -- a
 * stain, a road marking, a crack, a zone outline.
 *
 * Where a `sprite` is a screen-space billboard drawn over the finished terrain,
 * a decal is part of the terrain's own surface. The cell fragment shader blends
 * it into the terrain's albedo BEFORE lighting, so it is lit, shadowed,
 * fog-styled and pixelated exactly like the ground it sits on, and it follows
 * whatever geometry is there -- cubes, smoothed terrain, custom shapes. There is
 * no decal geometry at all (see camera/render/decal-store.ts).
 *
 * Decals are NOT components. Each is a plain record (./records.ts) carrying
 * its own world position, held in a set that belongs to this manager and
 * addressed by a string id: `manager.addDecal({...})` returns the id,
 * `setDecal(id, patch)` changes it, `removeDecal(id)` drops it. Thousands cost
 * the scene tree nothing.
 *
 * A decal's projection is a box: the image lies on the plane through
 * `position` perpendicular to `normal`, and reaches `depth` either side of
 * that plane. A surface inside the box that faces along `normal` shows the
 * image; one that faces away from it, or across it, does not (`faceCutoff`).
 * A planar projection cannot wrap a corner -- use one decal per face.
 *
 * Under fog-of-war a decal is tracked like terrain: a change made out of sight
 * is not drawn until the player sees that spot again (see ./presentation.ts).
 *
 * This component has no data fields of its own. The decals live beside it at
 * module level, keyed by this component's raw object, and are saved and loaded
 * with it.
 */
export interface DecalManagerT
  extends ComponentData, ComponentInstanceMethods<DecalManagerMethods> {
  type: 'decal-manager';
  unique: ComponentUnique.GLOBAL;
}

export interface DecalManagerOptions extends ComponentOptions {
  /** Decals to start with. */
  decals?: DecalInit[];
}

export function builder(options: DecalManagerOptions): DecalManagerT {
  const manager = {
    type: 'decal-manager' as const,
    name: options.name,
    unique: ComponentUnique.GLOBAL,
    parent: null,
    _disposed: false,
  };

  if (Array.isArray(options.decals)) {
    const set = decalSetOf(manager);
    for (const init of options.decals) {
      if (init && typeof init === 'object') addDecalRecord(set, init);
    }
  }

  return manager as unknown as DecalManagerT;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serialize(component: ComponentData): any {
  const decals = [];
  // Keyed by the RAW object: a caller may hand over the component's Proxy.
  for (const record of decalSetOf(rawOf(component)).records.values()) {
    decals.push(copyDecalRecord(record));
  }
  return { type: 'decal-manager', name: component.name, decals };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function deserialize(data: any): DeserializeResult<DecalManagerT> {
  const errors: DeserializationError[] = [];

  if (!data || typeof data !== 'object') {
    return {
      component: null,
      errors: [
        {
          code: 'INVALID_DATA',
          message: 'decal-manager deserialize received non-object data',
        },
      ],
    };
  }

  const { type, name } = data;
  if (type !== 'decal-manager') {
    errors.push({
      code: 'TYPE_MISMATCH',
      message: `type ${type} does not match "decal-manager"`,
    });
  }
  if (!name) {
    errors.push({
      code: 'MISSING_NAME',
      message: 'decal-manager requires a name',
    });
  }
  if (errors.length > 0) {
    return { component: null, errors };
  }

  let decals: DecalInit[] = [];
  if (Array.isArray(data.decals)) {
    // Field-level validation is the record store's: anything that is not a
    // finite number where one is needed falls back to the default.
    decals = (data.decals as unknown[]).filter(
      (d): d is DecalInit => !!d && typeof d === 'object',
    );
    if (decals.length !== data.decals.length) {
      errors.push({
        code: 'INVALID_DECAL',
        message: `decal-manager "${name}": ${data.decals.length - decals.length} malformed decal(s) skipped`,
      });
    }
  }

  return { component: builder({ name: name as string, decals }), errors };
}

export const DecalManagerSerializer: ComponentSerializer = {
  serialize,
  deserialize,
};

/**
 * decal-manager has no data fields beyond the base set: its decals are reached
 * through its methods.
 */
export const PROPERTY_ALLOWLIST: string[] = [];
