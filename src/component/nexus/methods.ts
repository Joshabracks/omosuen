import {
  ComponentData,
  ComponentMethods,
  ComponentUnique,
  bubbleUpdateWorkTrue,
  recomputeAndBubbleUpdateWork,
  recomputeSubtreeUpdateWork,
  getUpdateWorkEpoch,
  rawOf,
} from '../types';
import type { AnimationControllerT } from '../animation-controller/data';
import { unregisterMethod, disposeComponent } from '../registry';
import { bumpRenderableVersion, RenderableType } from '../renderable-version';
import {
  isTypeOptedIn,
  getTypeRegistrySet,
  isWithinSubtree,
  sameComponent,
  registerByType,
  registerByName as registerNameEntry,
  unregisterByName as unregisterNameEntry,
} from '../component-lookup-registry';
import { NexusT } from './data';
import {
  dropSpriteList,
  noteSpriteNexusChanged,
  noteSpriteSubtreeChanged,
  noteSpriteSubtreeDetached,
} from '../sprite-list';
import {
  noteTransformAttached,
  noteTransformDetached,
} from '../transform/mobility';

const RENDERABLE_TYPES = new Set<string>([
  'sprite',
  'cell-map',
  'light',
  'vision-source',
  'visibility-volume',
  'decal-manager',
  'particle-manager',
  'transform',
]);

/**
 * Tells the scene's sprite list what to look at again after `component` was
 * added to or taken out of `parent`: a whole subtree for a nexus, the one
 * nexus for anything its group is built from.
 */
function noteSpriteChange(parent: NexusT, component: ComponentData): void {
  switch (component.type) {
    case 'nexus':
      noteSpriteSubtreeChanged(component);
      break;
    case 'sprite':
    case 'transform':
    case 'vision-source':
      noteSpriteNexusChanged(parent);
      break;
  }
}

/**
 * Bumps the renderable version of every renderable type found anywhere under
 * `n` (once per type). See the attach branch in `addComponent`.
 */
function bumpSubtreeRenderables(n: NexusT): void {
  const seen = new Set<string>();
  const stack: NexusT[] = [n];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const c of cur.components) {
      if (c.type === 'nexus') {
        stack.push(c as unknown as NexusT);
      } else if (RENDERABLE_TYPES.has(c.type) && !seen.has(c.type)) {
        seen.add(c.type);
        bumpRenderableVersion(c.type as RenderableType);
        if (seen.size === RENDERABLE_TYPES.size) return;
      }
    }
  }
}

/**
 * Drops what an animation-controller resolved from its place in the tree (its
 * sibling transform, its layer sprites, the messenger its cues go through), so
 * each is resolved again on next use.
 */
function resetControllerTreeCaches(c: ComponentData): void {
  const controller = rawOf(c) as AnimationControllerT;
  controller._transformRef = undefined;
  controller._layerSprites = undefined;
  controller._cueMessenger = undefined;
}

/** `resetControllerTreeCaches` for every animation-controller under `n`. */
function resetSubtreeControllerCaches(n: NexusT): void {
  const stack: NexusT[] = [n];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const c of cur.components) {
      if (c.type === 'nexus') {
        stack.push(c as unknown as NexusT);
      } else if (c.type === 'animation-controller') {
        resetControllerTreeCaches(c);
      }
    }
  }
}

/**
 * Takes `component` out of the nexus it is currently in, without disposing
 * it, so `addComponent` can attach it somewhere else. Without this a
 * re-added component stayed in its old parent's `components` as well, and was
 * updated and collected from both places.
 *
 * `parent` is cleared so the uniqueness search in `addComponent` (which can
 * answer from the lookup registry by walking `parent` links) does not find
 * the component at its old place and dispose it.
 */
function detachFromParent(component: ComponentData): void {
  const oldParent = component.parent;
  component.parent = null;
  if (!oldParent || oldParent.type !== 'nexus') return;

  const old = oldParent as unknown as NexusT;
  // The array holds whatever reference was added (normally the Proxy) while
  // `component` may be either form, so compare the raw objects.
  const raw = rawOf(component);
  old.components = old.components.filter((c) => rawOf(c) !== raw);

  // The old ancestors may have just lost their only update work.
  if (component._hasUpdateWork !== false) {
    recomputeAndBubbleUpdateWork(old);
  }
  // ...and their only per-frame transform work; a transform that left also
  // changes what the rest of the old nexus's subtree inherits.
  noteTransformDetached(old, component);
  if (component.type === 'nexus') {
    noteSpriteSubtreeDetached(component);
  } else {
    noteSpriteChange(old, component);
  }

  // Controllers cache what they found around them. One inside a moved nexus
  // can have resolved a messenger above the old place; one left behind can
  // have resolved the transform or sprite that is leaving.
  if (component.type === 'nexus') {
    resetSubtreeControllerCaches(component as unknown as NexusT);
  } else {
    if (component.type === 'animation-controller') {
      resetControllerTreeCaches(component);
    }
    for (const sibling of old.components) {
      if (sibling.type === 'animation-controller') {
        resetControllerTreeCaches(sibling);
      }
    }
  }
}

export interface NexusMethods extends ComponentMethods {
  addComponent: (
    n: NexusT,
    component: ComponentData,
    registerByName?: boolean,
  ) => void;
  addComponents: (
    n: NexusT,
    components: ComponentData[] | { [index: string]: ComponentData },
  ) => void;
  removeComponent: (n: NexusT, component: ComponentData) => boolean;
  getComponentById: (
    n: NexusT,
    id: number,
    recursive?: boolean,
  ) => ComponentData | null;
  getComponentByType: (
    n: NexusT,
    type: string,
    recursive?: boolean,
  ) => ComponentData | null;
  getComponentsByType: (
    n: NexusT,
    type: string,
    recursive?: boolean,
  ) => ComponentData[];
  getComponentByName: (
    n: NexusT,
    name: string,
    recursive?: boolean,
  ) => ComponentData | null;
  getComponentsByName: (
    n: NexusT,
    name: string,
    recursive?: boolean,
  ) => ComponentData[];
  getComponentByTypeAndName: (
    n: NexusT,
    type: string,
    name: string,
    recursive?: boolean,
  ) => ComponentData | null;
  getComponentsByTypeAndName: (
    n: NexusT,
    type: string,
    name: string,
    recursive?: boolean,
  ) => ComponentData[];
  dispose: (component: ComponentData) => void;
}

export const Nexus: NexusMethods = {
  type: 'nexus',
  addComponent: (
    n: NexusT,
    component: ComponentData,
    registerByName?: boolean,
  ) => {
    // A nexus placed inside itself or one of its own descendants would make
    // every tree walk loop forever.
    if (
      component.type === 'nexus' &&
      (sameComponent(component, n) || isWithinSubtree(n, component))
    ) {
      console.error(
        `[nexus] cannot add nexus '${component.name}' to '${n.name}': it would become its own descendant`,
      );
      return;
    }

    // Adding a component that already has a parent MOVES it: it leaves the
    // old nexus first, so it is never in two `components` arrays at once.
    if (component.parent) {
      if (sameComponent(component.parent, n)) {
        const raw = rawOf(component);
        if (n.components.some((c) => rawOf(c) === raw)) return;
      }
      detachFromParent(component);
    }

    if (component.unique === ComponentUnique.LOCAL) {
      // LOCAL: Dispose existing components of same type in THIS Nexus only
      const existing = n.components.filter((c) => c.type === component.type);
      existing.forEach((c) => disposeComponent(c));
    } else if (component.unique === ComponentUnique.GLOBAL) {
      // GLOBAL: Dispose ALL instances in entire scene hierarchy
      // Find root nexus by traversing up the parent chain
      let root: ComponentData = n;
      while (root.parent && root.parent.type === 'nexus') {
        root = root.parent;
      }

      // Recursively find and dispose all instances of this type in entire scene
      const allInstances = Nexus.getComponentsByType(
        root as NexusT,
        component.type,
        true,
      );
      allInstances.forEach((c) => disposeComponent(c));
    } else if (component.unique === ComponentUnique.NAME) {
      // NAME: Dispose all instances with same type AND same name in entire scene
      let root: ComponentData = n;
      while (root.parent && root.parent.type === 'nexus') {
        root = root.parent;
      }

      const allInstances = Nexus.getComponentsByTypeAndName(
        root as NexusT,
        component.type,
        component.name,
        true,
      );
      allInstances.forEach((c) => disposeComponent(c));
    }

    component.parent = n;
    n.components.push(component);
    // The new component's own `_hasUpdateWork` was already computed at its
    // own construction time (wrapInProxy) -- if it has work, its new
    // ancestors need to reflect that too. If it doesn't, adding it can't
    // change any ancestor's aggregate, so nothing to do.
    // (Unless a type's `update` was registered or unregistered late, which
    // can have happened after this component -- or the subtree it brings --
    // was built: then its flags are recomputed here. See `updateWorkEpoch`.)
    if (getUpdateWorkEpoch() !== 0) {
      recomputeSubtreeUpdateWork(component);
    }
    if (component._hasUpdateWork) {
      bubbleUpdateWorkTrue(n);
    }
    // World transforms: the new place changes what a subtree inherits, and a
    // dynamic transform puts its ancestors on the per-frame walk.
    noteTransformAttached(n, component);
    // The scene's sprite list (sprite-list.ts) re-reads what this touched.
    noteSpriteChange(n, component);
    // See renderable-version.ts -- lets collect-renderables' per-camera cache
    // detect "did a sprite/cell-map/light get added anywhere" cheaply.
    if (RENDERABLE_TYPES.has(component.type)) {
      bumpRenderableVersion(component.type as RenderableType);
    } else if (component.type === 'nexus') {
      // Attaching an already-assembled entity (a nexus that already holds its
      // sprite / vision-source / visibility-volume) never passes those
      // components through this branch -- they were added to the detached
      // nexus earlier, when a camera re-walk could not reach them. Without
      // this a camera kept serving its stale list until some unrelated add
      // bumped the same type, so a freshly spawned entity could fail to
      // render or reveal for an arbitrary stretch. Only nexus adds pay for the
      // subtree walk.
      bumpSubtreeRenderables(component as NexusT);
    }
    // See component-lookup-registry.ts -- self-checks opt-in internally, so
    // safe to call unconditionally for every add.
    registerByType(component);
    if (registerByName) {
      registerNameEntry(component);
    }
  },
  /**
   * Takes a component out of this nexus WITHOUT disposing it. A removed nexus
   * takes its whole subtree with it. The component keeps all of its state and
   * simply stops taking part: no update, no world transform, no rendering,
   * and tree queries (`getComponentByType` and friends) no longer find it.
   * Put it back, here or under any other nexus, with `addComponent`.
   *
   * For pooling entities and for parking what is out of play, in place of
   * disposing and rebuilding. Nothing is freed: a removed component that is
   * never added back must still be disposed (`markForDisposal(component)`)
   * when it is finished with.
   *
   * A component added with `registerByName` loses that registration; pass
   * `registerByName` again when adding it back.
   *
   * Remove a component only after it has initialized (`await
   * component.ready`): one removed while still waiting in the init queue is
   * dropped from the queue and is not initialized when added back.
   *
   * @returns false (with a warning) when the component is not a child of
   *   this nexus; true once removed.
   */
  removeComponent: (n: NexusT, component: ComponentData): boolean => {
    const raw = rawOf(component);
    if (
      !component.parent ||
      !sameComponent(component.parent, n) ||
      !n.components.some((c) => rawOf(c) === raw)
    ) {
      console.warn(
        `[nexus] removeComponent: '${component.name}' is not a child of '${n.name}'`,
      );
      return false;
    }

    // Leaves the array, and the old ancestors' update-work and
    // transform-work flags and the controllers' tree caches are put right.
    detachFromParent(component);

    // The cameras' collected lists still hold it (or what is under it).
    if (RENDERABLE_TYPES.has(component.type)) {
      bumpRenderableVersion(component.type as RenderableType);
    } else if (component.type === 'nexus') {
      bumpSubtreeRenderables(component as NexusT);
    }
    // The type registry is left as it is: its queries are scoped to a
    // subtree by the `parent` chain, which no longer reaches this component,
    // and registering it again on the way back is a no-op. The name registry
    // is a plain list, so the entry is dropped here: pass `registerByName`
    // again when adding the component back if it was registered by name.
    unregisterNameEntry(component);
    return true;
  },
  addComponents: (
    n: NexusT,
    components: ComponentData[] | { [index: string]: ComponentData },
  ) => {
    switch (components.constructor.name) {
      case 'Object':
        for (const key in components) {
          Nexus.addComponent(
            n,
            (components as Record<string, ComponentData>)[key],
          );
        }
        break;
      case 'Array':
        (components as ComponentData[]).forEach((component: ComponentData) =>
          Nexus.addComponent(n, component),
        );
        break;
      default:
        throw new Error(
          `Invalid components type: ${components.constructor.name}`,
        );
    }
  },
  getComponentByType: (n: NexusT, type: string, recursive: boolean = false) => {
    // See component-lookup-registry.ts: for an opted-in type, the registry
    // set is always complete, so it's safe to answer from it alone -- no
    // fallback tree walk needed either way (registry set empty means truly
    // zero instances exist; a match means a real one was found).
    if (isTypeOptedIn(type)) {
      const set = getTypeRegistrySet(type);
      if (recursive) {
        for (const c of set) {
          if (isWithinSubtree(c, n)) return c;
        }
        return null;
      }
      if (set.size < n.components.length) {
        for (const c of set) {
          if (sameComponent(c.parent, n)) return c;
        }
        return null;
      }
      // else: registry isn't smaller here, fall through to the plain scan below
    }

    const match = n.components.find((c) => c.type === type);
    if (match || !recursive) return match ?? null;

    // Recurse into child nexuses only (no intermediate array allocation)
    for (let i = 0; i < n.components.length; i++) {
      const c = n.components[i];
      if (c.type !== 'nexus') continue;
      const childMatch = Nexus.getComponentByType(c as NexusT, type, true);
      if (childMatch) return childMatch;
    }
    return null;
  },
  getComponentsByType: (
    n: NexusT,
    type: string,
    recursive: boolean = false,
  ) => {
    if (isTypeOptedIn(type)) {
      const set = getTypeRegistrySet(type);
      if (recursive) {
        const matches: ComponentData[] = [];
        for (const c of set) {
          if (isWithinSubtree(c, n)) matches.push(c);
        }
        return matches;
      }
      if (set.size < n.components.length) {
        const matches: ComponentData[] = [];
        for (const c of set) {
          if (sameComponent(c.parent, n)) matches.push(c);
        }
        return matches;
      }
      // else: registry isn't smaller here, fall through to the plain scan below
    }

    const matches: ComponentData[] = [];

    // Collect matches in this nexus (no filter allocation)
    for (let i = 0; i < n.components.length; i++) {
      const c = n.components[i];
      if (c.type === type) matches.push(c);
    }

    if (!recursive) return matches;

    // Recurse into child nexuses only (no intermediate array, no spread operator)
    for (let i = 0; i < n.components.length; i++) {
      const c = n.components[i];
      if (c.type !== 'nexus') continue;
      const childMatches = Nexus.getComponentsByType(c as NexusT, type, true);
      for (let j = 0; j < childMatches.length; j++) {
        matches.push(childMatches[j]);
      }
    }
    return matches;
  },
  getComponentByName: (n: NexusT, name: string, recursive: boolean = false) => {
    const match = n.components.find((c) => c.name === name);
    if (match || !recursive) return match ?? null;

    // Recurse into child nexuses only (no intermediate array allocation)
    for (let i = 0; i < n.components.length; i++) {
      const c = n.components[i];
      if (c.type !== 'nexus') continue;
      const childMatch = Nexus.getComponentByName(c as NexusT, name, true);
      if (childMatch) return childMatch;
    }
    return null;
  },
  getComponentsByName: (
    n: NexusT,
    name: string,
    recursive: boolean = false,
  ) => {
    const matches: ComponentData[] = [];

    // Collect matches in this nexus (no filter allocation)
    for (let i = 0; i < n.components.length; i++) {
      const c = n.components[i];
      if (c.name === name) matches.push(c);
    }

    if (!recursive) return matches;

    // Recurse into child nexuses only (no intermediate array, no spread operator)
    for (let i = 0; i < n.components.length; i++) {
      const c = n.components[i];
      if (c.type !== 'nexus') continue;
      const childMatches = Nexus.getComponentsByName(c as NexusT, name, true);
      for (let j = 0; j < childMatches.length; j++) {
        matches.push(childMatches[j]);
      }
    }
    return matches;
  },
  getComponentByTypeAndName: (
    n: NexusT,
    type: string,
    name: string,
    recursive: boolean = false,
  ) => {
    if (isTypeOptedIn(type)) {
      const set = getTypeRegistrySet(type);
      if (recursive) {
        for (const c of set) {
          if (c.name === name && isWithinSubtree(c, n)) return c;
        }
        return null;
      }
      if (set.size < n.components.length) {
        for (const c of set) {
          if (c.name === name && sameComponent(c.parent, n)) return c;
        }
        return null;
      }
      // else: registry isn't smaller here, fall through to the plain scan below
    }

    const match = n.components.find((c) => c.type === type && c.name === name);
    if (match || !recursive) return match ?? null;

    // Recurse into child nexuses only (no intermediate array allocation)
    for (let i = 0; i < n.components.length; i++) {
      const c = n.components[i];
      if (c.type !== 'nexus') continue;
      const childMatch = Nexus.getComponentByTypeAndName(
        c as NexusT,
        type,
        name,
        true,
      );
      if (childMatch) return childMatch;
    }
    return null;
  },
  getComponentsByTypeAndName: (
    n: NexusT,
    type: string,
    name: string,
    recursive: boolean = false,
  ) => {
    if (isTypeOptedIn(type)) {
      const set = getTypeRegistrySet(type);
      if (recursive) {
        const matches: ComponentData[] = [];
        for (const c of set) {
          if (c.name === name && isWithinSubtree(c, n)) matches.push(c);
        }
        return matches;
      }
      if (set.size < n.components.length) {
        const matches: ComponentData[] = [];
        for (const c of set) {
          if (c.name === name && sameComponent(c.parent, n)) matches.push(c);
        }
        return matches;
      }
      // else: registry isn't smaller here, fall through to the plain scan below
    }

    const matches: ComponentData[] = [];

    // Collect matches in this nexus (no filter allocation)
    for (let i = 0; i < n.components.length; i++) {
      const c = n.components[i];
      if (c.type === type && c.name === name) matches.push(c);
    }

    if (!recursive) return matches;

    // Recurse into child nexuses only (no intermediate array, no spread operator)
    for (let i = 0; i < n.components.length; i++) {
      const c = n.components[i];
      if (c.type !== 'nexus') continue;
      const childMatches = Nexus.getComponentsByTypeAndName(
        c as NexusT,
        type,
        name,
        true,
      );
      for (let j = 0; j < childMatches.length; j++) {
        matches.push(childMatches[j]);
      }
    }
    return matches;
  },
  getComponentById: (n: NexusT, id: number, recursive: boolean = false) => {
    if (n.id === id) return n;
    const match = n.components.find((c) => c.id === id);
    if (match || !recursive) return match ?? null;

    // Recurse into child nexuses only (no intermediate array allocation)
    for (let i = 0; i < n.components.length; i++) {
      const c = n.components[i];
      if (c.type !== 'nexus') continue;
      const childMatch = Nexus.getComponentById(c as NexusT, id, true);
      if (childMatch) return childMatch;
    }
    return null;
  },
  dispose: (component: ComponentData) => {
    const n = component as NexusT;
    // Its sprites leave the scene's sprite list (a disposed nexus is dropped
    // when the list next looks), and a root takes its own list with it.
    noteSpriteNexusChanged(n);
    dropSpriteList(n);
    // Recursively dispose all child components (depth-first). Routed through
    // disposeComponent (not a direct MethodRegistry[c.type].dispose(c) call)
    // so every disposal path -- including this whole-subtree cascade --
    // consistently cleans up the lookup registries (component-lookup-registry.ts)
    // too. `true` tells it to skip its own parent-array removal, which is
    // redundant here (n.components is wiped wholesale right below) and made
    // a large teardown quadratic.
    n.components.forEach((c) => {
      disposeComponent(c, true);
    });

    // Unregister script methods if this nexus had a script
    if (n.script) {
      const filename = n.script.split('/').pop() || n.script;
      const baseName = filename
        .replace(/\.omo\.(ts|js)$/, '')
        .replace(/\.(ts|js)$/, '');
      unregisterMethod('nexus', `${baseName}-init`);
      unregisterMethod('nexus', `${baseName}-update`);
    }

    // Clear the components array
    n.components = [];

    // Mark this Nexus as disposed
    n._disposed = true;
  },
};
