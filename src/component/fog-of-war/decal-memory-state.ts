/**
 * The portable form of fog-of-war's decal memory: what the player remembers
 * about decals that is no longer true of the scene.
 *
 * A leaf module (types only), like `phantom-state.ts`.
 *
 * Decals are addressed by their own string id (decal-manager/records.ts),
 * which a game chooses or gets back from `addDecal` and which is saved with
 * the manager -- so, unlike a phantom, a held decal needs no owner lookup to
 * find its way home after a load. Give decals ids you can reproduce if you
 * rebuild the scene from your own data rather than from the engine's
 * serializer.
 */

import type { DecalLook } from '../decal-manager/presentation';

export type { DecalLook } from '../decal-manager/presentation';

export interface HeldDecal {
  /** The decal's id in its manager. */
  id: string;
  /** What the player last saw there; `null` if they have never seen it. */
  look: DecalLook | null;
}

export interface DecalMemoryState {
  version: 1;
  /** Remembered decals that no longer exist where they are drawn. */
  ghosts: DecalLook[];
  /** Decals drawn as something other than their current state. */
  held: HeldDecal[];
}
