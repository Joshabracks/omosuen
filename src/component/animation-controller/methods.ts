import { ComponentData, ComponentMethods, castTo } from '../types';
import { AnimationControllerT } from './data';
import type {
  Animation,
  AnimationCue,
  AnimationCueBody,
  AnimationLayer,
  AnimationState,
} from './types';
import { ANIMATION_CUE_MESSAGE } from './types';
import { advanceFrames, collectCues, normalizeAnimation } from './playback';
import type { ChannelType } from '../sprite/types';
import type { NexusT } from '../nexus/data';
import type { SpriteT } from '../sprite/data';
import {
  normalizePaletteRemap,
  clonePaletteRemap,
  type PaletteEntry,
} from '../sprite/palette';
import type { TransformT } from '../transform';
import { isTransformOnScreen } from '../transform/on-screen';
import type { AnimationMapT } from '../animation-map/data';
import type { MessengerT } from '../messenger/data';
import { MethodRegistry } from '../registry';

export interface AnimationControllerMethods extends ComponentMethods {
  init: (component: ComponentData) => Promise<void>;
  update: (component: ComponentData, deltaTime: number) => void;
  addAnimation: (
    controller: AnimationControllerT,
    animation: Animation,
  ) => void;
  removeAnimation: (controller: AnimationControllerT, name: string) => void;
  setCues: (
    controller: AnimationControllerT,
    name: string,
    cues: AnimationCue[] | null,
  ) => void;
  hasAnimation: (controller: AnimationControllerT, name: string) => boolean;
  getAnimation: (
    controller: AnimationControllerT,
    name: string,
  ) => Animation | null;
  play: (
    controller: AnimationControllerT,
    name: string,
    restart?: boolean,
  ) => void;
  pause: (controller: AnimationControllerT) => void;
  resume: (controller: AnimationControllerT) => void;
  stop: (controller: AnimationControllerT) => void;
  getState: (controller: AnimationControllerT) => AnimationState;
  isPlaying: (controller: AnimationControllerT) => boolean;
  getCurrentAnimation: (controller: AnimationControllerT) => string | null;
  getCurrentFrame: (controller: AnimationControllerT) => number;
  setSpeed: (controller: AnimationControllerT, speed: number) => void;
  getSpeed: (controller: AnimationControllerT) => number;
  setChannels: (
    controller: AnimationControllerT,
    channels: ChannelType[],
  ) => void;
  getChannels: (controller: AnimationControllerT) => ChannelType[];
  setLayerVisible: (
    controller: AnimationControllerT,
    layerName: string,
    visible: boolean,
  ) => void;
  addLayer: (controller: AnimationControllerT, layer: AnimationLayer) => void;
  setPaletteRemap: (
    controller: AnimationControllerT,
    layerName: string,
    entries: PaletteEntry[] | null,
  ) => void;
  getLayer: (
    controller: AnimationControllerT,
    layerName: string,
  ) => AnimationLayer | null;
  getLayers: (controller: AnimationControllerT) => AnimationLayer[];
}

export const AnimationController: AnimationControllerMethods = {
  type: 'animation-controller',

  /**
   * Initializes the animation controller. Binds its layers to the sibling
   * sprites in the parent nexus and applies their initial visibility.
   *
   * If `layers` is empty, auto-binds one layer per sibling sprite (keyed by
   * sprite name) — preserving the classic single-sprite behavior.
   */
  async init(component: ComponentData): Promise<void> {
    const ac = component as AnimationControllerT;
    if (!ac.parent) {
      console.warn(
        `[animation-controller] Cannot initialize '${ac.name}' - no parent nexus`,
      );
      return;
    }
    // parent is stored raw; wrap it to reach the nexus's proxy methods.
    const parent = castTo<NexusT>(ac.parent);

    // Resolve a shared animation-map reference: share its (frozen) animations Map
    // by reference. Missing key errors like a missing texture-map.
    if (ac.animationMapRef) {
      const map = findAnimationMapByKey(parent, ac.animationMapRef);
      if (map) {
        ac.animations = map.animations;
      } else {
        console.error(
          `[animation-controller] '${ac.name}' references animation-map '${ac.animationMapRef}' but none was found in the scene`,
        );
      }
    }

    // Only sprites in THIS nexus (non-recursive) are layers of this entity.
    const sprites = parent.getComponentsByType('sprite') as SpriteT[];
    if (sprites.length === 0) {
      console.warn(
        `[animation-controller] No sibling sprite found for '${ac.name}'`,
      );
      return;
    }

    // Auto-bind one layer per sibling sprite when none were configured.
    if (ac.layers.length === 0) {
      ac.layers = sprites.map((s) => ({
        name: s.name,
        spriteName: s.name,
        visible: s.visible !== false,
      }));
    }

    // Resolve + cache each layer's sprite once, then apply visibility from it
    // (cache parallels `layers`). No explicit bumpRenderableVersion call
    // needed here -- unlike Sprite.setVisible() (which MethodRegistry
    // dispatches with the RAW component, bypassing the Proxy `set` trap),
    // `layerSprites[i]` here is the genuine Proxy-wrapped sprite (from
    // getComponentsByType, reading straight out of the array `addComponent`
    // pushes proxies into), so this direct `sprite.visible = ...` write
    // already goes through the trap in types.ts on its own. See
    // 04-presentation-layer-visibility-skip/03-render-collection-visibility-split.md.
    const layerSprites = resolveLayerSprites(ac);
    for (let i = 0; i < ac.layers.length; i++) {
      const sprite = layerSprites[i];
      if (sprite) sprite.visible = ac.layers[i].visible;
    }
  },

  /**
   * Updates the animation controller each frame.
   * Advances animation frames based on deltaTime.
   */
  update(component: ComponentData, deltaTime: number) {
    const ac = component as AnimationControllerT;

    // Only update if playing
    if (ac.state !== 'playing') {
      return;
    }

    // Get current animation
    if (!ac.currentAnimation) {
      return;
    }

    const animation = ac.animations.get(ac.currentAnimation);
    if (!animation) {
      console.warn(
        `[animation-controller] Animation '${ac.currentAnimation}' not found in '${ac.name}'`,
      );
      ac.state = 'stopped';
      return;
    }

    // Validate frames array
    if (!animation.frames || animation.frames.length === 0) {
      console.warn(
        `[animation-controller] Animation '${ac.currentAnimation}' has no frames in '${ac.name}'`,
      );
      ac.state = 'stopped';
      return;
    }

    // Timing/state-machine logic below always runs, regardless of visibility
    // -- only the sprite-array write is gated on it. Resolved once per call
    // (cheap, cached after the first) rather than per frame-boundary crossing
    // in the loop below: freezing frameTime/currentFrameIndex/onComplete timing
    // would save nothing (the O(1) state math was never the cost problem) while
    // making animation state depend on visibility for every consumer.
    const transform = resolveControllerTransform(ac);
    const shouldWriteSprites = !transform || isTransformOnScreen(transform);

    if (shouldWriteSprites) {
      if (ac._spriteFramesStale) {
        // Just came back on-screen after the gate skipped one or more
        // writes -- catch up immediately with the CURRENT frame (from
        // before this tick's own advancement below) rather than waiting for
        // the next frame-boundary crossing, which could be up to one full
        // animation-frame's duration away and would show a stale frame in
        // the meantime.
        updateSpriteFrames(ac, animation.frames[ac.currentFrameIndex]);
        ac._spriteFramesStale = false;
      }
    } else {
      ac._spriteFramesStale = true;
    }

    // Advance the timeline. `enteredScratch` receives every position entered
    // on the way (several, when one update crosses more than one frame).
    enteredScratch.length = 0;
    const completed = advanceFrames(
      ac,
      animation,
      deltaTime * ac.speed,
      enteredScratch,
    );
    if (enteredScratch.length === 0 && !completed) return;

    // One sprite write for wherever the timeline ended up: frames crossed in
    // between were never going to be drawn.
    if (shouldWriteSprites) {
      updateSpriteFrames(ac, animation.frames[ac.currentFrameIndex]);
    }

    // Cues go out for every entered position, on screen or not -- the
    // listener decides what to skip.
    if (animation.cues) sendCues(ac, animation, enteredScratch);

    // Last, so a callback that plays another animation is not then overwritten
    // by this one's final frame.
    if (completed && animation.onComplete) {
      const callback =
        MethodRegistry['animation-controller'][animation.onComplete];
      if (callback && typeof callback === 'function') {
        callback(ac);
      } else {
        console.warn(
          `[animation-controller] Callback '${animation.onComplete}' not found for animation '${animation.name}'`,
        );
      }
    }
  },

  /**
   * Adds an animation to the controller.
   */
  addAnimation(controller: AnimationControllerT, animation: Animation) {
    if (!animation.frames || animation.frames.length === 0) {
      console.error(
        `[animation-controller] Cannot add animation '${animation.name}' - frames array is empty`,
      );
      return;
    }

    const anim = normalizeAnimation(animation);

    detachAnimationsForWrite(controller);
    controller.animations.set(anim.name, anim);
  },

  /**
   * Replaces the cues of one of this controller's animations (`null` or an
   * empty list clears them). Like every edit, this detaches the controller
   * from a shared animation-map first; to cue every entity that shares a map,
   * call `setCues` on the animation-map instead.
   */
  setCues(
    controller: AnimationControllerT,
    name: string,
    cues: AnimationCue[] | null,
  ) {
    if (!controller.animations.has(name)) {
      console.error(
        `[animation-controller] Cannot set cues on animation '${name}' - not found in '${controller.name}'`,
      );
      return;
    }
    detachAnimationsForWrite(controller);
    const animation = controller.animations.get(name) as Animation;
    controller.animations.set(
      name,
      normalizeAnimation({ ...animation, cues: cues ?? undefined }),
    );
  },

  /**
   * Removes an animation from the controller.
   */
  removeAnimation(controller: AnimationControllerT, name: string) {
    detachAnimationsForWrite(controller);
    controller.animations.delete(name);

    // Stop if removing current animation
    if (controller.currentAnimation === name) {
      AnimationController.stop(controller);
    }
  },

  /**
   * Checks if an animation exists.
   */
  hasAnimation(controller: AnimationControllerT, name: string): boolean {
    return controller.animations.has(name);
  },

  /**
   * Gets an animation by name.
   */
  getAnimation(
    controller: AnimationControllerT,
    name: string,
  ): Animation | null {
    return controller.animations.get(name) ?? null;
  },

  /**
   * Plays an animation.
   */
  play(controller: AnimationControllerT, name: string, restart = false) {
    if (!controller.animations.has(name)) {
      console.error(
        `[animation-controller] Cannot play animation '${name}' - not found in '${controller.name}'`,
      );
      return;
    }

    const isDifferentAnimation = controller.currentAnimation !== name;
    const reset = restart || isDifferentAnimation;
    // Starting again from a stopped controller parked on position 0 (after
    // `stop()`) enters that position just as a reset does.
    const startsAtFirstFrame =
      reset ||
      (controller.state === 'stopped' && controller.currentFrameIndex === 0);

    // Reset if restart requested or switching animations
    if (reset) {
      controller.currentFrameIndex = 0;
      controller.frameTime = 0;

      // Update sprites to first frame immediately -- unconditional (not
      // gated by on-screen), since this is a rare user-triggered call, not
      // the per-frame hot path the gate exists for.
      const animation = controller.animations.get(name);
      if (animation && animation.frames.length > 0) {
        updateSpriteFrames(controller, animation.frames[0]);
        controller._spriteFramesStale = false;
      }
    }

    controller.currentAnimation = name;
    controller.state = 'playing';

    // Position 0 has just been entered. Sent after the state above is set, so
    // the message describes the animation that is now playing.
    if (startsAtFirstFrame) {
      const animation = controller.animations.get(name);
      if (animation && animation.cues) {
        enteredScratch.length = 0;
        enteredScratch.push(0);
        sendCues(controller, animation, enteredScratch);
      }
    }
  },

  /**
   * Pauses the current animation.
   */
  pause(controller: AnimationControllerT) {
    if (controller.state === 'playing') {
      controller.state = 'paused';
    }
  },

  /**
   * Resumes a paused animation.
   */
  resume(controller: AnimationControllerT) {
    if (controller.state === 'paused') {
      controller.state = 'playing';
    }
  },

  /**
   * Stops the current animation.
   */
  stop(controller: AnimationControllerT) {
    controller.state = 'stopped';
    controller.currentFrameIndex = 0;
    controller.frameTime = 0;

    // Set sprites to first frame of current animation -- unconditional (not
    // gated by on-screen), same reasoning as play().
    if (controller.currentAnimation) {
      const animation = controller.animations.get(controller.currentAnimation);
      if (animation && animation.frames.length > 0) {
        updateSpriteFrames(controller, animation.frames[0]);
        controller._spriteFramesStale = false;
      }
    }
  },

  /**
   * Gets the current playback state.
   */
  getState(controller: AnimationControllerT): AnimationState {
    return controller.state;
  },

  /**
   * Checks if an animation is currently playing.
   */
  isPlaying(controller: AnimationControllerT): boolean {
    return controller.state === 'playing';
  },

  /**
   * Gets the current animation name.
   */
  getCurrentAnimation(controller: AnimationControllerT): string | null {
    return controller.currentAnimation;
  },

  /**
   * Gets the current frame index within the animation's frames array.
   */
  getCurrentFrame(controller: AnimationControllerT): number {
    return controller.currentFrameIndex;
  },

  /**
   * Sets the playback speed multiplier.
   */
  setSpeed(controller: AnimationControllerT, speed: number) {
    controller.speed = Math.max(0, speed); // Prevent negative speed
  },

  /**
   * Gets the current playback speed.
   */
  getSpeed(controller: AnimationControllerT): number {
    return controller.speed;
  },

  /**
   * Sets which sprite channels to animate.
   */
  setChannels(controller: AnimationControllerT, channels: ChannelType[]) {
    controller.channels = channels;
  },

  /**
   * Gets the current channels array.
   */
  getChannels(controller: AnimationControllerT): ChannelType[] {
    return controller.channels;
  },

  /**
   * Toggles a layer's visibility, mirroring it onto the bound sibling sprite.
   * If the layer has a `slot`, showing it hides the other layers in that slot
   * (mutually-exclusive swap, e.g. hair A/B/C).
   */
  setLayerVisible(
    controller: AnimationControllerT,
    layerName: string,
    visible: boolean,
  ) {
    const layer = controller.layers.find((l) => l.name === layerName);
    if (!layer) {
      console.warn(
        `[animation-controller] setLayerVisible: no layer '${layerName}' in '${controller.name}'`,
      );
      return;
    }

    // Mutually-exclusive slot: hide other layers sharing the slot.
    if (visible && layer.slot) {
      for (const other of controller.layers) {
        if (other.slot === layer.slot && other.name !== layerName) {
          other.visible = false;
        }
      }
    }
    layer.visible = visible;

    // Sync all layers' visibility onto their sprites (so a slot-hide applies),
    // using the resolved-sprite cache (parallel to `layers`). A layer that's
    // just become visible gets its sprite stamped with the controller's
    // current frame immediately -- while hidden, updateSpriteFrames (above)
    // skips writing to it, so its frame index can be stale by however many
    // frames elapsed since it was hidden; waiting for the next natural
    // updateSpriteFrames call would show that stale frame for up to one tick.
    // No explicit bumpRenderableVersion call needed for the visibility write
    // itself -- see init()'s comment above; `sprite` here is the same kind of
    // genuine Proxy reference, already covered by the `set` trap.
    const currentFrameNumber = currentFrameNumberFor(controller);
    const layerSprites = layerSpritesFor(controller);
    for (let i = 0; i < controller.layers.length; i++) {
      const sprite = layerSprites[i];
      if (!sprite) continue;
      const wasVisible = sprite.visible !== false;
      const nowVisible = controller.layers[i].visible;
      sprite.visible = nowVisible;
      if (!wasVisible && nowVisible && currentFrameNumber !== undefined) {
        sprite.setFrame(currentFrameNumber, controller.channels);
      }
    }
  },

  /**
   * Adds (or replaces, by name) a layer binding.
   */
  addLayer(controller: AnimationControllerT, layer: AnimationLayer) {
    const existing = controller.layers.findIndex((l) => l.name === layer.name);
    if (existing !== -1) {
      controller.layers[existing] = layer;
    } else {
      controller.layers.push(layer);
    }
    // Invalidate the resolved-sprite cache; rebuilt on next use.
    controller._layerSprites = undefined;
  },

  /**
   * Sets (or clears, with null) the exact-RGB palette remap on one layer's
   * sprite, or on every layer's sprite with `'*'` — see
   * `SpriteT.paletteRemap`. With no configured layers, `'*'` covers all the
   * sibling sprites the controller drives. Entries are validated once and
   * each sprite gets its own copy.
   *
   * @example
   * controller.setPaletteRemap('*', unitPalette);          // whole unit
   * controller.setPaletteRemap('hair-short', hairPalette); // one layer
   */
  setPaletteRemap(
    controller: AnimationControllerT,
    layerName: string,
    entries: PaletteEntry[] | null,
  ) {
    const sprites = layerSpritesFor(controller);
    let targets: (SpriteT | null)[];
    if (layerName === '*') {
      targets = sprites;
    } else {
      const index = controller.layers.findIndex((l) => l.name === layerName);
      if (index === -1) {
        console.warn(
          `[animation-controller] setPaletteRemap: no layer '${layerName}' in '${controller.name}'`,
        );
        return;
      }
      targets = [sprites[index] ?? null];
    }

    const remap = normalizePaletteRemap(
      entries,
      `animation-controller '${controller.name}'`,
    );
    for (const sprite of targets) {
      if (!sprite) continue;
      sprite.paletteRemap = clonePaletteRemap(remap);
      sprite._palettePacked = undefined;
    }
  },

  /**
   * Gets a layer by name, or null if not found.
   */
  getLayer(
    controller: AnimationControllerT,
    layerName: string,
  ): AnimationLayer | null {
    return controller.layers.find((l) => l.name === layerName) ?? null;
  },

  /**
   * Gets all layer bindings.
   */
  getLayers(controller: AnimationControllerT): AnimationLayer[] {
    return controller.layers;
  },

  /**
   * Disposes the animation controller and cleans up resources.
   */
  dispose(c: ComponentData) {
    const ac = c as AnimationControllerT;
    ac.layers = [];
    ac._layerSprites = undefined;
    ac._transformRef = undefined;
    ac._cueMessenger = undefined;
    ac._spriteFramesStale = undefined;
    ac._disposed = true;
  },
};

/** Positions entered by the current `update` / `play` call (reused). */
const enteredScratch: number[] = [];
/** Cues on those positions (reused). */
const cueScratch: AnimationCue[] = [];
/** Whether the "no messenger" warning has been logged. */
let warnedNoCueMessenger = false;

/**
 * Broadcasts the cues of `animation` that sit on the `entered` positions, as
 * `ANIMATION_CUE_MESSAGE`s through the controller's messenger. Messages are
 * queued, and delivered when the loop polls messages at the end of this frame.
 */
function sendCues(
  controller: AnimationControllerT,
  animation: Animation,
  entered: readonly number[],
): void {
  cueScratch.length = 0;
  collectCues(animation, entered, cueScratch);
  if (cueScratch.length === 0) return;

  const messenger = resolveCueMessenger(controller);
  if (!messenger) {
    if (!warnedNoCueMessenger) {
      warnedNoCueMessenger = true;
      console.warn(
        `[animation-controller] '${controller.name}' reached an animation cue but has no messenger to send it through. Add a messenger to its nexus or to any ancestor nexus (one at the scene root serves every controller). Further cues without a messenger are dropped silently.`,
      );
    }
    return;
  }

  const proxy = castTo<AnimationControllerT>(controller);
  for (let i = 0; i < cueScratch.length; i++) {
    const cue = cueScratch[i];
    const body: AnimationCueBody = {
      cue: cue.name,
      at: cue.at,
      animation: animation.name,
      controller: proxy,
    };
    messenger.broadcast(ANIMATION_CUE_MESSAGE, { ...body });
  }
}

/**
 * The messenger this controller's cues go out through: a messenger in its own
 * nexus, else the first one that is a direct child of the nearest ancestor
 * nexus that has one. Cached once found (and re-resolved if that messenger is
 * disposed). A miss is NOT cached, so a messenger added to the scene later is
 * still picked up.
 */
function resolveCueMessenger(
  controller: AnimationControllerT,
): MessengerT | null {
  const cached = controller._cueMessenger;
  if (cached && !cached._disposed) return cached;

  let node = controller.parent;
  while (node && node.type === 'nexus') {
    const nexus = castTo<NexusT>(node);
    const messenger = nexus.getComponentByType(
      'messenger',
      false,
    ) as MessengerT | null;
    if (messenger && !messenger._disposed) {
      controller._cueMessenger = messenger;
      return messenger;
    }
    node = nexus.parent;
  }
  controller._cueMessenger = undefined;
  return null;
}

/**
 * Resolves the sprite bound to each layer ONCE and caches it on the controller
 * (parallel to `layers`; null where a layer's sprite isn't found). With no
 * configured layers, caches all sibling sprites (auto-bound single-sprite case).
 * Walking the nexus + searching by name happens here, not per frame.
 */
/**
 * Finds the `animation-map` with the given key, searching the whole scene tree
 * from the root (shared animation-maps live at the scene root, not the entity
 * nexus). Mirrors sprite's `findTextureMapByKey`.
 */
function findAnimationMapByKey(
  fromNexus: NexusT,
  key: string,
): AnimationMapT | null {
  // Walk up to the scene root so the search covers the whole tree.
  let root: NexusT = fromNexus;
  while (root.parent && root.parent.type === 'nexus') {
    root = castTo<NexusT>(root.parent);
  }
  const maps = root.getComponentsByType('animation-map', true) as
    | AnimationMapT[]
    | undefined;
  if (!maps) return null;
  for (const m of maps) {
    if (m.animationMapKey === key) return m;
  }
  return null;
}

/**
 * If this controller's `animations` are shared from an animation-map (frozen),
 * clone them into an owned, mutable Map and detach — so a per-entity edit never
 * mutates the shared set. No-op once the controller owns its Map.
 */
function detachAnimationsForWrite(controller: AnimationControllerT): void {
  if (!controller.animationMapRef) return;
  const owned = new Map<string, Animation>();
  for (const [name, anim] of controller.animations) {
    // Copy each (frozen) animation so the owned entries are mutable.
    owned.set(name, {
      ...anim,
      frames: anim.frames.slice(),
      cues: anim.cues?.map((cue) => ({ ...cue })),
    });
  }
  controller.animations = owned;
  controller.animationMapRef = undefined;
}

function resolveLayerSprites(
  controller: AnimationControllerT,
): (SpriteT | null)[] {
  if (!controller.parent) {
    controller._layerSprites = [];
    return controller._layerSprites;
  }
  // parent is stored raw; wrap it to reach the nexus's proxy methods.
  const parent = castTo<NexusT>(controller.parent);
  const sprites = parent.getComponentsByType('sprite') as SpriteT[];

  const resolved: (SpriteT | null)[] =
    controller.layers.length === 0
      ? sprites
      : controller.layers.map(
          (layer) => sprites.find((s) => s.name === layer.spriteName) ?? null,
        );

  controller._layerSprites = resolved;
  return resolved;
}

/** Returns the cached layer sprites, building the cache on first use. */
function layerSpritesFor(controller: AnimationControllerT): (SpriteT | null)[] {
  return controller._layerSprites ?? resolveLayerSprites(controller);
}

/**
 * Resolves the sibling transform consulted for the on-screen write-gate,
 * caching the result on first use (`_transformRef`). `Nexus.addComponent`
 * resets the cache when it moves a component whose move could change the
 * answer; nothing else re-resolves it. `null`
 * (no parent, or no sibling transform found) is cached just as much as a
 * found transform, so a controller with no transform doesn't pay the lookup
 * cost every frame either.
 */
function resolveControllerTransform(
  controller: AnimationControllerT,
): TransformT | null {
  if (controller._transformRef !== undefined) return controller._transformRef;
  if (!controller.parent) {
    controller._transformRef = null;
    return null;
  }
  // parent is stored raw; wrap it to reach the nexus's proxy methods.
  const parent = castTo<NexusT>(controller.parent);
  const transform =
    (parent.getComponentByType('transform', false) as TransformT | null) ??
    null;
  controller._transformRef = transform;
  return transform;
}

/**
 * The frame number the controller is currently showing, or `undefined` if
 * there's no current animation (or it's since been removed).
 */
function currentFrameNumberFor(
  controller: AnimationControllerT,
): number | undefined {
  if (!controller.currentAnimation) return undefined;
  const animation = controller.animations.get(controller.currentAnimation);
  return animation?.frames[controller.currentFrameIndex];
}

/**
 * Sets the given frame on EVERY layer sprite driven by this controller, in
 * lockstep, using the resolved-sprite cache (no per-tick nexus walk or name
 * search). All layers share one frame timeline, so a single frame index applies
 * to every layer's texture-map.
 */
function updateSpriteFrames(
  controller: AnimationControllerT,
  frameNumber: number,
): void {
  const sprites = layerSpritesFor(controller);
  for (const sprite of sprites) {
    // `=== false` (not a truthy check) so a legacy sprite lacking the field
    // still gets written, matching the fail-open idiom used elsewhere for
    // this field (e.g. render-sprites.ts's own `sprite.visible === false`
    // skip).
    if (sprite && !sprite._disposed && sprite.visible !== false) {
      sprite.setFrame(frameNumber, controller.channels);
    }
  }
}
