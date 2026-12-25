import { ComponentData, ComponentMethods, rawOf } from '../types';
import { DecalManagerT } from './data';
import { bumpRenderableVersion } from '../renderable-version';
import {
  addDecalRecord,
  clearDecalRecords,
  copyDecalRecord,
  decalSetOf,
  patchDecalRecord,
  removeDecalRecord,
} from './records';
import type { DecalInit, DecalPatch, DecalRecord, DecalSet } from './records';

/**
 * Methods interface for the decal-manager component.
 *
 * There is deliberately no `update`: decals do nothing per frame. Every
 * change here bumps the manager's set version, which is all the renderer and
 * the fog presentation layer watch.
 */
export interface DecalManagerMethods extends ComponentMethods {
  type: 'decal-manager';
  init: (component: ComponentData) => Promise<void>;
  dispose: (component: ComponentData) => void;
  /**
   * Adds a decal and returns its id. Pass `id` to choose it (it is what
   * fog-of-war's saved decal memory is keyed by, so a game that saves should
   * use ids it can reproduce); an id already in use replaces that decal.
   */
  addDecal: (manager: DecalManagerT, decal: DecalInit) => string;
  /** Adds many decals; returns their ids in order. */
  addDecals: (manager: DecalManagerT, decals: DecalInit[]) => string[];
  /** Changes some fields of a decal. False when there is no such decal. */
  setDecal: (manager: DecalManagerT, id: string, patch: DecalPatch) => boolean;
  /** Removes a decal. False when there is no such decal. */
  removeDecal: (manager: DecalManagerT, id: string) => boolean;
  /**
   * A COPY of a decal's current state, or null. Changing the copy changes
   * nothing: use `setDecal`.
   */
  getDecal: (manager: DecalManagerT, id: string) => DecalRecord | null;
  hasDecal: (manager: DecalManagerT, id: string) => boolean;
  decalCount: (manager: DecalManagerT) => number;
  decalIds: (manager: DecalManagerT) => string[];
  clearDecals: (manager: DecalManagerT) => void;
}

function setOf(manager: ComponentData): DecalSet {
  return decalSetOf(rawOf(manager));
}

export const DecalManager: DecalManagerMethods = {
  type: 'decal-manager',

  async init(_component: ComponentData): Promise<void> {
    // No-op
  },

  dispose(component: ComponentData): void {
    component._disposed = true;
    // Under fog-of-war the presentation layer then decides whether each decal
    // leaves a memory behind, exactly as if it had been removed by id.
    clearDecalRecords(setOf(component));
    bumpRenderableVersion('decal-manager');
  },

  addDecal(manager: DecalManagerT, decal: DecalInit): string {
    return addDecalRecord(setOf(manager), decal ?? {});
  },

  addDecals(manager: DecalManagerT, decals: DecalInit[]): string[] {
    const set = setOf(manager);
    return decals.map((decal) => addDecalRecord(set, decal ?? {}));
  },

  setDecal(manager: DecalManagerT, id: string, patch: DecalPatch): boolean {
    return patchDecalRecord(setOf(manager), id, patch ?? {});
  },

  removeDecal(manager: DecalManagerT, id: string): boolean {
    return removeDecalRecord(setOf(manager), id);
  },

  getDecal(manager: DecalManagerT, id: string): DecalRecord | null {
    const record = setOf(manager).records.get(id);
    return record ? copyDecalRecord(record) : null;
  },

  hasDecal(manager: DecalManagerT, id: string): boolean {
    return setOf(manager).records.has(id);
  },

  decalCount(manager: DecalManagerT): number {
    return setOf(manager).records.size;
  },

  decalIds(manager: DecalManagerT): string[] {
    return Array.from(setOf(manager).records.keys());
  },

  clearDecals(manager: DecalManagerT): void {
    clearDecalRecords(setOf(manager));
  },
};
