import {
  Nexus,
  builder as nexusBuilder,
  PROPERTY_ALLOWLIST as NexusPropertyAllowlist,
} from './nexus';
import {
  UIOverlay,
  builder as uiOverlayBuilder,
  PROPERTY_ALLOWLIST as UIOverlayPropertyAllowlist,
} from './ui-overlay';
import {
  DataLayer,
  builder as dataLayerBuilder,
  PROPERTY_ALLOWLIST as DataLayerPropertyAllowlist,
} from './data-layer';
import {
  FlagManager,
  builder as flagManagerBuilder,
  PROPERTY_ALLOWLIST as FlagManagerPropertyAllowlist,
} from './flag-manager';
import {
  Messenger,
  builder as messengerBuilder,
  PROPERTY_ALLOWLIST as MessengerPropertyAllowlist,
} from './messenger';
import {
  Viewport,
  builder as viewportBuilder,
  PROPERTY_ALLOWLIST as ViewportPropertyAllowlist,
} from './viewport';
import {
  TextureMap,
  builder as textureMapBuilder,
  PROPERTY_ALLOWLIST as TextureMapPropertyAllowlist,
} from './texture-map';
import {
  AtlasManager,
  builder as atlasManagerBuilder,
  PROPERTY_ALLOWLIST as AtlasManagerPropertyAllowlist,
} from './atlas-manager';
import {
  Sprite,
  builder as spriteBuilder,
  PROPERTY_ALLOWLIST as SpritePropertyAllowlist,
} from './sprite';
import {
  Transform,
  builder as transformBuilder,
  PROPERTY_ALLOWLIST as TransformPropertyAllowlist,
} from './transform';
import {
  AnimationController,
  builder as animationControllerBuilder,
  PROPERTY_ALLOWLIST as AnimationControllerPropertyAllowlist,
} from './animation-controller';
import {
  AnimationMap,
  builder as animationMapBuilder,
  PROPERTY_ALLOWLIST as AnimationMapPropertyAllowlist,
} from './animation-map';
import {
  CellMap,
  builder as cellMapBuilder,
  PROPERTY_ALLOWLIST as CellMapPropertyAllowlist,
} from './cell-map';
import {
  Camera,
  builder as cameraBuilder,
  PROPERTY_ALLOWLIST as CameraPropertyAllowlist,
} from './camera';
import {
  InputController,
  builder as inputControllerBuilder,
  PROPERTY_ALLOWLIST as InputControllerPropertyAllowlist,
} from './input-controller';
import {
  Collider,
  builder as colliderBuilder,
  PROPERTY_ALLOWLIST as ColliderPropertyAllowlist,
} from './collider';
import {
  EventCollider,
  builder as eventColliderBuilder,
  PROPERTY_ALLOWLIST as EventColliderPropertyAllowlist,
} from './event-collider';
import {
  Timer,
  builder as timerBuilder,
  PROPERTY_ALLOWLIST as TimerPropertyAllowlist,
} from './timer';
import {
  SpeedDial,
  builder as speedDialBuilder,
  PROPERTY_ALLOWLIST as SpeedDialPropertyAllowlist,
} from './speed-dial';
import {
  Light,
  builder as lightBuilder,
  PROPERTY_ALLOWLIST as LightPropertyAllowlist,
} from './light';
import {
  VisionSource,
  builder as visionSourceBuilder,
  PROPERTY_ALLOWLIST as VisionSourcePropertyAllowlist,
} from './vision-source';
import {
  VisibilityVolume,
  builder as visibilityVolumeBuilder,
  PROPERTY_ALLOWLIST as VisibilityVolumePropertyAllowlist,
} from './visibility-volume';
import {
  DecalManager,
  builder as decalManagerBuilder,
  PROPERTY_ALLOWLIST as DecalManagerPropertyAllowlist,
} from './decal-manager';
import {
  ParticleManager,
  builder as particleManagerBuilder,
  PROPERTY_ALLOWLIST as ParticleManagerPropertyAllowlist,
} from './particle-manager';
import {
  ParticleEmitter,
  builder as particleEmitterBuilder,
  PROPERTY_ALLOWLIST as ParticleEmitterPropertyAllowlist,
} from './particle-emitter';
import {
  FogOfWar,
  builder as fogOfWarBuilder,
  PROPERTY_ALLOWLIST as FogOfWarPropertyAllowlist,
} from './fog-of-war';
import {
  AudioTrack,
  builder as audioTrackBuilder,
  PROPERTY_ALLOWLIST as AudioTrackPropertyAllowlist,
} from './audio-track';
import {
  AudioEffect,
  builder as audioEffectBuilder,
  PROPERTY_ALLOWLIST as AudioEffectPropertyAllowlist,
} from './audio-effect';
import {
  AudioPlayer,
  builder as audioPlayerBuilder,
  PROPERTY_ALLOWLIST as AudioPlayerPropertyAllowlist,
} from './audio-player';
import type {
  COMPONENT_TYPE,
  ComponentData,
  ComponentOptions,
  ComponentMethods,
  ComponentSerializer,
} from './types';
import {
  noteUpdateMethodChanged,
  recomputeAndBubbleUpdateWork,
  rawOf,
} from './types';
import type { NexusT } from './nexus/data';
import { noteTransformDetached } from './transform/mobility';
import { noteSpriteNexusChanged } from './sprite-list';
import {
  unregisterByType,
  unregisterByName,
} from './component-lookup-registry';

/**
 * Method type registry for non-component functions.
 * Used for UI bindings, HTML constructors, message listeners, and other registered functions.
 */

export type METHOD_TYPE =
  | 'ui-binding'
  | 'html-constructor'
  | 'message-listener'
  | 'cell-map-generator'
  | 'post-effect'
  | 'fog-selection';

// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
export const BUILDERS: Record<COMPONENT_TYPE, Function> = {
  nexus: nexusBuilder,
  'ui-overlay': uiOverlayBuilder,
  'data-layer': dataLayerBuilder,
  'flag-manager': flagManagerBuilder,
  messenger: messengerBuilder,
  viewport: viewportBuilder,
  'texture-map': textureMapBuilder,
  'atlas-manager': atlasManagerBuilder,
  sprite: spriteBuilder,
  transform: transformBuilder,
  'animation-controller': animationControllerBuilder,
  'animation-map': animationMapBuilder,
  'cell-map': cellMapBuilder,
  camera: cameraBuilder,
  'input-controller': inputControllerBuilder,
  collider: colliderBuilder,
  'event-collider': eventColliderBuilder,
  timer: timerBuilder,
  'speed-dial': speedDialBuilder,
  light: lightBuilder,
  'vision-source': visionSourceBuilder,
  'visibility-volume': visibilityVolumeBuilder,
  'decal-manager': decalManagerBuilder,
  'particle-manager': particleManagerBuilder,
  'particle-emitter': particleEmitterBuilder,
  'fog-of-war': fogOfWarBuilder,
  'audio-track': audioTrackBuilder,
  'audio-effect': audioEffectBuilder,
  'audio-player': audioPlayerBuilder,
};

/**
 * Unified method registry for component methods and registered functions.
 * - Component types (nexus, ui-overlay, etc.) contain component methods
 * - Method types (ui-binding, html-constructor, message-listener) contain registered functions
 */
export const MethodRegistry: Record<
  COMPONENT_TYPE | METHOD_TYPE,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Record<string, any>
> = {
  nexus: Nexus,
  'ui-overlay': UIOverlay,
  'data-layer': DataLayer,
  'flag-manager': FlagManager,
  messenger: Messenger,
  viewport: Viewport,
  'texture-map': TextureMap,
  'atlas-manager': AtlasManager,
  sprite: Sprite,
  transform: Transform,
  'animation-controller': AnimationController,
  'animation-map': AnimationMap,
  'cell-map': CellMap,
  camera: Camera,
  'input-controller': InputController,
  collider: Collider,
  'event-collider': EventCollider,
  timer: Timer,
  'speed-dial': SpeedDial,
  light: Light,
  'vision-source': VisionSource,
  'visibility-volume': VisibilityVolume,
  'decal-manager': DecalManager,
  'particle-manager': ParticleManager,
  'particle-emitter': ParticleEmitter,
  'fog-of-war': FogOfWar,
  'audio-track': AudioTrack,
  'audio-effect': AudioEffect,
  'audio-player': AudioPlayer,
  'ui-binding': {},
  'html-constructor': {},
  'message-listener': {},
  'cell-map-generator': {},
  // Values here are GLSL source strings, not functions -- a keyed post-effect
  // is what lets a camera's chain survive save/load.
  'post-effect': {},
  // Keyed replacements for the default "which shapes survive a consumer cap"
  // policy -- see FogOfWarT.selectionKey. Keyed rather than a function on the
  // component so the choice survives save/load.
  'fog-selection': {},
};

/**
 * Registry of component-specific property allowlists.
 * Used by the component Proxy wrapper to distinguish data properties from methods.
 */
export const PROPERTY_ALLOWLIST: Record<COMPONENT_TYPE, string[]> = {
  nexus: NexusPropertyAllowlist,
  'ui-overlay': UIOverlayPropertyAllowlist,
  'data-layer': DataLayerPropertyAllowlist,
  'flag-manager': FlagManagerPropertyAllowlist,
  messenger: MessengerPropertyAllowlist,
  viewport: ViewportPropertyAllowlist,
  'texture-map': TextureMapPropertyAllowlist,
  'atlas-manager': AtlasManagerPropertyAllowlist,
  sprite: SpritePropertyAllowlist,
  transform: TransformPropertyAllowlist,
  'animation-controller': AnimationControllerPropertyAllowlist,
  'animation-map': AnimationMapPropertyAllowlist,
  'cell-map': CellMapPropertyAllowlist,
  camera: CameraPropertyAllowlist,
  'input-controller': InputControllerPropertyAllowlist,
  collider: ColliderPropertyAllowlist,
  'event-collider': EventColliderPropertyAllowlist,
  timer: TimerPropertyAllowlist,
  'speed-dial': SpeedDialPropertyAllowlist,
  light: LightPropertyAllowlist,
  'vision-source': VisionSourcePropertyAllowlist,
  'visibility-volume': VisibilityVolumePropertyAllowlist,
  'decal-manager': DecalManagerPropertyAllowlist,
  'particle-manager': ParticleManagerPropertyAllowlist,
  'particle-emitter': ParticleEmitterPropertyAllowlist,
  'fog-of-war': FogOfWarPropertyAllowlist,
  'audio-track': AudioTrackPropertyAllowlist,
  'audio-effect': AudioEffectPropertyAllowlist,
  'audio-player': AudioPlayerPropertyAllowlist,
};

// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
const methodTypeCache: Record<string, Record<string, Function>> = {};

export function invalidateMethodCache(): void {
  for (const key in methodTypeCache) {
    delete methodTypeCache[key];
  }
}

/**
 * Registers a method in the unified method registry.
 * Can be used for component methods, UI bindings, HTML constructors, etc.
 *
 * @param type - The component or method type to register for
 * @param key - The unique key for this method
 * @param func - The function implementation
 *
 * @example
 * ```typescript
 * // Register a UI binding
 * registerMethod('ui-binding', 'closeMenu', (e) => { ... });
 *
 * // Register a component method
 * registerMethod('ui-overlay', 'fadeButton-show', (u) => { ... });
 *
 * // Register an HTML constructor
 * registerMethod('html-constructor', 'myOverlay', (overlay) => '<div>...</div>');
 * ```
 */
export function registerMethod(
  type: COMPONENT_TYPE | METHOD_TYPE,
  key: string,
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  func: Function,
): void {
  if (!MethodRegistry[type]) {
    console.error(
      `Cannot register method '${key}': type '${type}' does not exist in registry`,
    );
    return;
  }
  MethodRegistry[type][key] = func;
  invalidateMethodCache();
  if (key === 'update') noteUpdateMethodChanged();
}

/**
 * Unregisters a method from the unified method registry.
 *
 * @param type - The component or method type to unregister from
 * @param key - The unique key for the method to remove
 *
 * @example
 * ```typescript
 * unregisterMethod('ui-binding', 'closeMenu');
 * ```
 */
export function unregisterMethod(
  type: COMPONENT_TYPE | METHOD_TYPE,
  key: string,
): void {
  if (!MethodRegistry[type]) {
    console.error(
      `Cannot unregister method '${key}': type '${type}' does not exist in registry`,
    );
    return;
  }
  delete MethodRegistry[type][key];
  invalidateMethodCache();
  if (key === 'update') noteUpdateMethodChanged();
}

/**
 * Disposes a component and detaches it from its parent Nexus.
 *
 * This is the single canonical disposal path -- it unregisters any
 * `updateOverride` method, calls the component type's own `dispose` (falling
 * back to just setting `_disposed`), and removes the component from its
 * parent's `components` array. That last step matters: disposing a
 * component alone does not remove it from the tree anywhere else in the
 * engine, so without this, every future tree query
 * (`getComponentByType`/`getComponentsByType`/`getComponentById`/etc.)
 * against that parent keeps finding the disposed husk indefinitely.
 *
 * @param component - The component to dispose
 * @param parentTornDown - True only from `Nexus.dispose`'s own cascade: the
 *   parent is clearing its whole `components` array right after, so removing
 *   each child from it one at a time (and re-evaluating the parent's update
 *   work each time) is wasted work that made a large teardown quadratic.
 */
export function disposeComponent(
  component: ComponentData,
  parentTornDown = false,
): void {
  if (component.updateOverride) {
    unregisterMethod(component.type, component.updateOverride);
    component.updateOverride = undefined;
  }

  const method = MethodRegistry[component.type as COMPONENT_TYPE];
  if (method.dispose && typeof method.dispose === 'function') {
    method.dispose(component);
  } else {
    component._disposed = true;
  }

  unregisterByType(component);
  unregisterByName(component);

  if (
    !parentTornDown &&
    component.parent &&
    component.parent.type === 'nexus'
  ) {
    const parentNexus = component.parent as unknown as NexusT;
    // Removed in place (no copy of every sibling per disposal), keeping the
    // order of the rest: sprite layering reads it. The array holds whatever
    // reference was added, normally the Proxy, while `component` can be
    // either form -- so compare raw objects.
    const siblings = parentNexus.components;
    const raw = rawOf(component);
    for (let i = 0; i < siblings.length; i++) {
      if (rawOf(siblings[i]) === raw) {
        siblings.splice(i, 1);
        break;
      }
    }
    // The ancestors may have just lost their only update work. Without this
    // a nexus whose last working child was disposed stayed on the update
    // walk for good.
    if (component._hasUpdateWork !== false) {
      recomputeAndBubbleUpdateWork(parentNexus);
    }
    // Same for per-frame transform work (see transform/mobility.ts).
    noteTransformDetached(parentNexus, component);
    // ...and for what the parent contributes to the scene's sprite list.
    if (
      component.type === 'sprite' ||
      component.type === 'transform' ||
      component.type === 'vision-source'
    ) {
      noteSpriteNexusChanged(parentNexus);
    }
  }
}

/**
 * Checks if a method exists in the unified method registry.
 *
 * @param type - The component or method type to check
 * @param key - The unique key for the method
 * @returns True if the method exists, false otherwise
 *
 * @example
 * ```typescript
 * if (hasMethod('ui-binding', 'closeMenu')) {
 *   // Method is registered and ready to use
 * }
 * ```
 */
export function hasMethod(
  type: COMPONENT_TYPE | METHOD_TYPE,
  key: string,
): boolean {
  if (!MethodRegistry[type]) {
    return false;
  }
  return typeof MethodRegistry[type][key] === 'function';
}

/**
 * Registers a UI binding event handler.
 * Convenience wrapper around registerMethod('ui-binding', ...).
 *
 * @param key - The unique key for this binding
 * @param func - The event handler function (signature: (e: Event) => void)
 *
 * @example
 * ```typescript
 * registerBinding('closeMenu', (e) => {
 *   document.getElementById('menu').style.display = 'none';
 * });
 * ```
 */
export function registerBinding(key: string, func: (e: Event) => void): void {
  registerMethod('ui-binding', key, func);
}

/**
 * Retrieves a UI binding event handler.
 *
 * @param key - The unique key for the binding
 * @returns The binding function, or null if not found
 */
export function getBinding(key: string): ((e: Event) => void) | null {
  const func = MethodRegistry['ui-binding'][key];
  return typeof func === 'function' ? (func as (e: Event) => void) : null;
}

/**
 * Checks if a UI binding exists.
 *
 * @param key - The unique key for the binding
 * @returns True if the binding exists, false otherwise
 */
export function hasBinding(key: string): boolean {
  return hasMethod('ui-binding', key);
}

/**
 * Registers an HTML constructor function.
 * Convenience wrapper around registerMethod('html-constructor', ...).
 *
 * @param key - The unique key for this constructor
 * @param func - The constructor function (signature: (overlay: UIOverlayT) => string)
 *
 * @example
 * ```typescript
 * registerHtmlConstructor('myOverlay', (overlay) => {
 *   return `<div id="${overlay.name}">Hello World</div>`;
 * });
 * ```
 */
export function registerHtmlConstructor(
  key: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  func: (overlay: any) => string,
): void {
  registerMethod('html-constructor', key, func);
}

/**
 * Retrieves an HTML constructor function.
 *
 * @param key - The unique key for the constructor
 * @returns The constructor function, or null if not found
 */
export function getHtmlConstructor(
  key: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): ((overlay: any) => string) | null {
  const func = MethodRegistry['html-constructor'][key];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return typeof func === 'function' ? (func as (overlay: any) => string) : null;
}

/**
 * Checks if an HTML constructor exists.
 *
 * @param key - The unique key for the constructor
 * @returns True if the constructor exists, false otherwise
 */
export function hasHtmlConstructor(key: string): boolean {
  return hasMethod('html-constructor', key);
}

// ── Plugin component types ──────────────────────────────────────────────────
//
// Built-in component types are registered statically above (BUILDERS,
// MethodRegistry, PROPERTY_ALLOWLIST) and via SERIALIZERS in scene/loader.ts.
// Plugin component types are registered at runtime through the functions below.
// COMPONENT_TYPE stays a strict closed union for built-ins; a plugin's string
// `type` is cast to it once, here, at the registration boundary — the registries
// are plain lookups so a runtime key that isn't in the union resolves fine.

/**
 * The full definition a plugin supplies to register a new component type.
 */
export interface ComponentTypeDefinition {
  /** Unique component type string (e.g. 'state-overlay'). Free-form at runtime. */
  type: string;
  builder: (
    options: ComponentOptions,
  ) => ComponentData | Promise<ComponentData>;
  /** MethodRegistry entry: carries `type` plus init/update/dispose/etc. */
  methods: ComponentMethods;
  propertyAllowlist?: string[];
  serializer?: ComponentSerializer;
}

/**
 * Serializers for plugin component types. Built-in serializers live in
 * scene/loader.ts's SERIALIZERS map; the loader falls back to this for plugin
 * types via getPluginSerializer(). Kept here (not imported into the loader the
 * other way) so the scene→component import direction stays one-way.
 */
const pluginSerializers: Record<string, ComponentSerializer> = {};

/**
 * Returns the serializer registered for a plugin component type, if any.
 * Consumed by scene/loader.ts as a fallback to the built-in SERIALIZERS map.
 */
export function getPluginSerializer(
  type: string,
): ComponentSerializer | undefined {
  return pluginSerializers[type];
}

/**
 * Internal: writes a component type into every registry. Performs the single
 * `as COMPONENT_TYPE` cast that bridges a plugin's string type to the strict
 * registries. Use {@link registerPluginComponent} from plugin code.
 */
export function registerComponentType(def: ComponentTypeDefinition): void {
  const type = def.type as COMPONENT_TYPE;
  if (BUILDERS[type]) {
    console.error(
      `[plugin] component type '${def.type}' is already registered`,
    );
    return;
  }
  BUILDERS[type] = def.builder;
  MethodRegistry[type] = def.methods;
  PROPERTY_ALLOWLIST[type] = def.propertyAllowlist ?? [];
  if (def.serializer) pluginSerializers[type] = def.serializer;
  invalidateMethodCache();
}

/**
 * Public plugin entry point. Validates a ComponentTypeDefinition, then registers
 * it. Called by the engine's `plugins` init option (TS defs) and by
 * self-registering JS plugin files via the `Omosuen` global.
 *
 * Plugin types must be registered before a scene that uses them is loaded /
 * deserialized (same ordering rule as registerBinding).
 *
 * @example
 * ```typescript
 * Omosuen.registerPluginComponent({
 *   type: 'state-overlay',
 *   builder, methods, propertyAllowlist, serializer,
 * });
 * ```
 */
export function registerPluginComponent(def: ComponentTypeDefinition): void {
  if (
    !def ||
    typeof def !== 'object' ||
    typeof def.type !== 'string' ||
    typeof def.builder !== 'function' ||
    !def.methods
  ) {
    console.warn(
      '[plugin] registerPluginComponent: invalid ComponentTypeDefinition',
      def,
    );
    return;
  }
  registerComponentType(def);
}

/**
 * Removes a plugin component type from every registry. For teardown/tests.
 */
export function unregisterComponentType(type: string): void {
  delete (BUILDERS as Record<string, unknown>)[type];
  delete (MethodRegistry as Record<string, unknown>)[type];
  delete (PROPERTY_ALLOWLIST as Record<string, unknown>)[type];
  delete pluginSerializers[type];
  invalidateMethodCache();
}
