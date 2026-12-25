import type { ComponentData, ComponentMethods } from '../types';
import type { AnimationMapT } from './data';
import { freezeAnimation } from './data';
import type { Animation, AnimationCue } from '../animation-controller/types';
import { normalizeAnimation } from '../animation-controller/playback';

/**
 * Methods for the `animation-map` component: a shared, read-only library of named
 * animations referenced by key (mirrors how `texture-map` is referenced by
 * `textureMapKey`). Many `animation-controller`s can point at one `animation-map`
 * so identical art doesn't duplicate its timelines per entity.
 */
export interface AnimationMapMethods extends ComponentMethods {
  type: 'animation-map';

  /** Returns the named animation, or null. */
  getAnimation: (am: AnimationMapT, name: string) => Animation | null;

  /** Whether the named animation exists. */
  hasAnimation: (am: AnimationMapT, name: string) => boolean;

  /** All animation names in this map. */
  getAnimationNames: (am: AnimationMapT) => string[];

  /**
   * Replaces the cues of one animation (`null` or an empty list clears them).
   * The entry is swapped for a new frozen animation, and every controller
   * sharing this map sees it from its next update.
   */
  setCues: (
    am: AnimationMapT,
    name: string,
    cues: AnimationCue[] | null,
  ) => void;
}

export const AnimationMap: AnimationMapMethods = {
  type: 'animation-map',

  getAnimation: (am: AnimationMapT, name: string): Animation | null =>
    am.animations.get(name) ?? null,

  hasAnimation: (am: AnimationMapT, name: string): boolean =>
    am.animations.has(name),

  getAnimationNames: (am: AnimationMapT): string[] =>
    Array.from(am.animations.keys()),

  setCues: (
    am: AnimationMapT,
    name: string,
    cues: AnimationCue[] | null,
  ): void => {
    const animation = am.animations.get(name);
    if (!animation) {
      console.error(
        `[animation-map] Cannot set cues on animation '${name}' - not found in '${am.name}'`,
      );
      return;
    }
    am.animations.set(
      name,
      freezeAnimation(
        normalizeAnimation({ ...animation, cues: cues ?? undefined }),
      ),
    );
  },

  dispose: (component: ComponentData): void => {
    component._disposed = true;
  },
};
