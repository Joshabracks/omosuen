/**
 * Update Traversal System
 *
 * Recursively traverses the component tree and calls update() on each
 * component, respecting pause states and loader flags.
 */

import type { ComponentData } from '../component/types';
import {
  rawOf,
  getUpdateWorkEpoch,
  recomputeSubtreeUpdateWork,
} from '../component/types';
import type { NexusT } from '../component/nexus/data';
import { structureOf } from '../component/nexus/structure';
import { MethodRegistry } from '../component/registry';
import { isInitializing } from './init';
import { isProfilingEnabled, recordComponentUpdate } from './profile';

/**
 * Recursively traverses and updates a component and its children.
 *
 * This function performs depth-first traversal of the component tree,
 * calling the update() method on each component that meets the following
 * criteria:
 * - Not disposed (_disposed !== true)
 * - Has update-dispatchable work somewhere in its own subtree (_hasUpdateWork !== false)
 * - Not paused (respects parent nexus pause state)
 * - Either:
 *   - Initialization is complete, OR
 *   - Component has loader=true flag
 *
 * Pause Propagation:
 * If a nexus has paused=true, all descendants are skipped regardless
 * of their individual pause state. This allows entire subtrees to be
 * paused efficiently.
 *
 * Structural Work Skip:
 * A component whose type has no registered `update()` and whose instance
 * has no `updateOverride` -- and, for a nexus, whose whole subtree is the
 * same -- can never be dispatched to. `_hasUpdateWork` tracks this per
 * component (see its doc comment in `component/types.ts`) so such subtrees
 * are skipped without walking them, not just short-circuited once visited.
 *
 * Loader Mode:
 * During progressive initialization, only components with loader=true
 * are updated. This allows loading screens, progress bars, and other
 * UI elements to continue functioning during large scene loads.
 *
 * Performance: O(n) where n is the number of components with update-pass
 * work (and their ancestors). A nexus's children with no such work are not
 * looked at at all: the walk iterates the nexus's cached `updaters` list
 * (see `nexus/structure.ts`), not its whole `components` array.
 *
 * Every field the walk itself reads comes off the RAW object (`rawOf`), so
 * the walk pays no Proxy `get` trap; the component's methods are still
 * handed the Proxy.
 *
 * A component added to a nexus while that nexus's children are being updated
 * gets its first update on the next frame, and one disposed mid-walk is
 * skipped by its `_disposed` flag.
 *
 * @param component - The component to update (its Proxy)
 * @param deltaTime - Time elapsed since last frame in milliseconds
 * @param isPaused - Whether the parent is paused (propagated from ancestors)
 *
 * @example
 * ```typescript
 * // Called internally by updateScene()
 * traverseAndUpdate(scene, 16.67, false);
 * ```
 */
function traverseAndUpdate(
  component: ComponentData,
  deltaTime: number,
  isPaused: boolean,
): void {
  const raw = rawOf(component);

  // Skip disposed components
  if (raw._disposed) {
    return;
  }

  // Skip subtrees that structurally can never have update-dispatchable work
  // (no registered `update()` anywhere in them, no `updateOverride` set
  // anywhere in them). `undefined` (not yet computed) is treated as "has
  // work" -- only an explicit `false` skips. See `_hasUpdateWork`'s doc
  // comment in `component/types.ts`.
  if (raw._hasUpdateWork === false) {
    return;
  }

  const nexus = raw.type === 'nexus' ? (raw as NexusT) : null;

  // Propagate pause state from nexus, and skip paused components
  if (isPaused || (nexus !== null && nexus.paused)) {
    return;
  }

  // During init, only update loader components
  if (isInitializing() && !raw.loader) {
    return;
  }

  // Get component method registry entry
  const method = MethodRegistry[raw.type];

  if (!method) {
    console.error(
      `[UPDATE] No method registry found for component type '${raw.type}' (component: '${raw.name}')`,
    );
    return;
  }

  // A nexus scales the time delivered to ITSELF and its whole subtree by the product
  // of any `speed-dial` children (default 1). This gives scoped, "global-like at the
  // root / granular deep" time control; ancestors are unaffected because the scaling
  // happens inside this nexus's own recursion. Nested dials compose multiplicatively.
  let dt = deltaTime;
  const structure = nexus !== null ? structureOf(nexus) : null;
  if (structure !== null) {
    const dials = structure.speedDials;
    if (dials.length > 0) {
      let scale = 1;
      for (let i = 0; i < dials.length; i++) {
        const dial = dials[i];
        if (!dial._disposed) {
          scale *= (dial as unknown as { speed: number }).speed;
        }
      }
      dt = deltaTime * scale;
    }
  }

  const profiling = isProfilingEnabled();
  const t0 = profiling ? performance.now() : 0;

  // Always call base update first (for initialization, HTML construction, etc.)
  if (method.update && typeof method.update === 'function') {
    method.update(component, dt);
  }

  // Then call instance-specific update override if set
  const updateOverride = raw.updateOverride;
  if (updateOverride) {
    const overrideMethod = method[updateOverride];
    if (overrideMethod && typeof overrideMethod === 'function') {
      overrideMethod(component, dt);
    } else {
      console.warn(
        `[UPDATE] Custom update method '${updateOverride}' not found for component '${raw.name}'`,
      );
    }
  }

  if (profiling) {
    recordComponentUpdate(
      raw.id ?? -1,
      raw.name,
      raw.type,
      performance.now() - t0,
    );
  }

  // Recurse into the nexus's children that can have update work, with the
  // (possibly dial-scaled) dt. `updaters` is the cached list of exactly those
  // children, so e.g. the many sibling sprites next to one working
  // animation-controller are never even looked at. The list was read before
  // this nexus's own update ran; if that update (or a child's) changes the
  // nexus, this frame keeps walking the list as it was.
  if (structure !== null) {
    const updaters = structure.updaters;
    for (let i = 0; i < updaters.length; i++) {
      traverseAndUpdate(updaters[i], dt, false);
    }
  }
}

/** The `updateWorkEpoch` and scene the flags were last brought up to date for. */
let flagsEpoch = 0;
let flagsScene: NexusT | null = null;

/**
 * Updates the entire scene tree.
 *
 * This is the main entry point for the update cycle, called once per
 * frame by the game loop manager. It performs a depth-first traversal
 * of the component tree, calling update() on all active components.
 *
 * The deltaTime parameter represents the actual time elapsed since the
 * last frame, allowing for frame-rate independent updates. Components
 * should multiply velocities and other time-based values by deltaTime
 * to ensure consistent behavior regardless of frame rate.
 *
 * @param scene - The active scene (root nexus) to update
 * @param deltaTime - Time elapsed since last frame in milliseconds
 *
 * @example
 * ```typescript
 * // Called automatically by game loop
 * const scene = getActiveScene();
 * if (scene) {
 *   updateScene(scene, deltaTime);
 * }
 * ```
 *
 * @example
 * ```typescript
 * // Example component update method
 * export const Sprite: SpriteMethods = {
 *   type: 'sprite',
 *   update: (component: ComponentData, deltaTime: number) => {
 *     const s = component as sprite;
 *     // Move at 100 pixels per second
 *     s.position.x += s.velocity.x * (deltaTime / 1000);
 *     s.position.y += s.velocity.y * (deltaTime / 1000);
 *   }
 * };
 * ```
 */
export function updateScene(scene: NexusT, deltaTime: number): void {
  // A component type's `update` was registered or unregistered since this
  // scene's flags were last known good: every `_hasUpdateWork` under it may
  // be stale, so rebuild them once. Never taken by a game that registers its
  // `update` methods before creating components.
  const epoch = getUpdateWorkEpoch();
  if (epoch !== flagsEpoch || (epoch !== 0 && scene !== flagsScene)) {
    flagsEpoch = epoch;
    flagsScene = scene;
    recomputeSubtreeUpdateWork(scene);
  }
  traverseAndUpdate(scene, deltaTime, false);
}
