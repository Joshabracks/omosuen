import {
  ComponentData,
  ComponentOptions,
  ComponentSerializer,
  ComponentUnique,
  ComponentInstanceMethods,
  DeserializationError,
  DeserializeResult,
} from '../types';
import { Vector2D, Vector3D, Vector4D } from '../../math';
import type { SpriteMethods } from './methods';
import {
  normalizePaletteRemap,
  clonePaletteRemap,
  type PaletteEntry,
  type PackedPalette,
} from './palette';

/**
 * Sprite component for multi-channel texture rendering.
 * Stores references to texture maps and visual appearance properties.
 */
export interface SpriteT
  extends ComponentData, ComponentInstanceMethods<SpriteMethods> {
  type: 'sprite';
  // FALSE (not LOCAL): a single nexus may hold multiple sprites — e.g. the
  // stacked layers (body/outline/hair/armor/weapon) of one composited entity,
  // all sharing the nexus's single transform/position.
  unique: ComponentUnique.FALSE;

  /**
   * Texture map keys for different rendering channels.
   * Each channel references a TextureMap component by its textureMapKey.
   */
  textureMapKeys: {
    albedo: string; // Base color texture
    normal: string; // Normal map for lighting
    material: string; // Material properties (roughness, metallic, etc.)
    emission: string; // Emissive/glow map
  };

  /**
   * Current frame index for each channel.
   * Allows independent frame selection per channel.
   */
  frame: {
    albedo: number;
    normal: number;
    emission: number;
    material: number;
  };

  /**
   * Anchor point in pixels (offset from top-left of sprite).
   * Used for positioning and rotation pivot.
   */
  anchor: Vector2D;

  /**
   * Color tint applied to the sprite (RGBA, 0-1 range).
   * Multiplied with texture color during rendering.
   */
  tint: Vector4D;

  /**
   * Exact-RGB swaps applied to the sampled albedo before lighting and before
   * `tint`. A texel whose 8-bit RGB equals an entry's `from` takes its `to`
   * colour (if given) and has its alpha multiplied by `alpha / 255` (if
   * given); alpha 0 switches the texel off (discarded — not drawn and kept
   * out of the per-pixel id mask). Up to `MAX_PALETTE_ENTRIES` (48) entries; null = no remap.
   * Lets many sprites share one atlas region yet each show its own colours
   * (skin, hair, clothing…) and hide or fade marked regions.
   *
   * Only fully opaque texels match reliably: the atlas goes through a 2D
   * canvas, which premultiplies alpha, so a semi-transparent texel's RGB can
   * shift by a step. Set via `setPaletteRemap` (which validates); a direct
   * assignment is also picked up, but is not validated.
   */
  paletteRemap: PaletteEntry[] | null;

  /** Runtime-only upload cache for `paletteRemap`, rebuilt by the renderer. Never serialized. */
  _palettePacked?: PackedPalette;

  /**
   * Opacity/alpha transparency (0-1 range).
   * 0 = fully transparent, 1 = fully opaque.
   */
  opacity: number;

  /**
   * Identifier this sprite writes into the camera's per-texel id mask, so a
   * post-process effect can tell which sprite painted a pixel (0 = none, the
   * default). Purely a tag — the renderer never interprets it — so it can be a
   * material index, an entity class, or any per-sprite key the game assigns.
   *
   * Stored in a 16-bit channel: values above 65535 truncate, and the renderer
   * warns once when it sees one.
   */
  shaderId: number;

  /**
   * When true, renders a flat-color silhouette when the sprite is
   * occluded by cell geometry instead of discarding the fragment.
   */
  showSilhouette: boolean;

  /**
   * Color of the silhouette (RGBA, 0-1 range).
   * Only used when showSilhouette is true.
   */
  silhouetteColor: Vector4D;

  /**
   * Whether the sprite is rendered. When false, the renderer skips it entirely
   * (no draw call) — distinct from opacity 0, which still submits a transparent
   * quad. Used to toggle composited layers on/off at runtime.
   */
  visible: boolean;

  /**
   * Draw order among sprites that share the same parent nexus (a composited
   * entity's layers). Lower draws first (underneath); higher draws on top.
   * Sprites in different nexuses are unaffected (see collect-renderables'
   * segmented sort). Default 0.
   */
  renderOrder: number;

  /**
   * Scales the emission texture (or albedo, when no emission texture is
   * assigned) that self-illuminates the sprite. 0 = no glow, 1 = full glow.
   */
  emissionIntensity: number;

  /**
   * Flat additive highlight color (RGB, 0-1 range), independent of
   * emissionIntensity. Default (0, 0, 0) is a no-op.
   */
  emissionColor: Vector3D;

  /**
   * Fog-of-war tracking gate. When true (the default), fog-of-war's own
   * update() drives this sprite's `_fowStatus` — it goes 'obscured' once it
   * leaves every vision source's live line of sight (a separate phantom
   * sprite renders a frozen "last seen here" stand-in in its place; this
   * sprite's own update/gameplay logic keeps running unaffected) and back to
   * 'visible' once seen again. Set false to opt a sprite out entirely (hard-
   * hidden outside live vision, no memory tier, `_fowStatus` untouched) —
   * there's rarely a reason to, since UI sprites don't go through this
   * render path at all (DOM-native via ui-overlay/state-overlay).
   */
  trackedByFog: boolean;

  /**
   * Draw this sprite fully live regardless of fog-of-war. Default false.
   *
   * RENDERING ONLY. The sprite is not a vision source and reveals nothing:
   * terrain and other sprites around it are fogged exactly as before. Fog
   * never hides it, never restyles it and never leaves a phantom for it. It is
   * still depth-tested against terrain as usual.
   *
   * Different from `trackedByFog: false`, which only opts out of the
   * hide/remember lifecycle -- such a sprite is still drawn in the fog style
   * while out of sight. This one is untouched by fog altogether.
   *
   * Setting it disposes any phantom this sprite had already left behind.
   * Clearing it while the sprite is out of sight leaves a memory where it
   * stood, since the player was watching it up to that moment.
   */
  ignoreFog: boolean;

  /**
   * When true, this sprite reveals the silhouettes of the sprites behind it:
   * a sprite with `showSilhouette` that this one covers is drawn over it as
   * its flat `silhouetteColor`, exactly as it would be behind terrain. A tree
   * or a building front is the usual case. Default false.
   *
   * Rendering only. Per pixel, the silhouette shown is that of the NEAREST
   * silhouette sprite under that pixel, and only when it is behind this one.
   */
  occludesSilhouettes: boolean;

  /**
   * Runtime-only fog-of-war state, driven entirely by fog-of-war's update()
   * (src/component/fog-of-war/methods.ts) — never set by application code,
   * never serialized.
   *
   * It also selects which of the two fog fades the renderer applies, which is
   * why the 'visible' threshold is FULL visibility rather than any visibility:
   * a sprite on its way in is still 'unseen', and the state alone therefore
   * says which direction it is travelling.
   *
   * - 'unseen' (the default): not yet fully in view — either never seen, or
   *   coming back after being obscured. Renders fading in from transparency
   *   in normal colours. Fog-of-war never spawns a phantom for an 'unseen'
   *   sprite, only for one that has genuinely gone out of sight after having
   *   been fully seen.
   * - 'visible': has reached FULL live visibility since it was last obscured.
   *   Renders dissolving toward the fog-of-war memory style as visibility
   *   drops, staying solid rather than thinning out.
   * - 'obscuring': visibility has reached zero and its phantom is being
   *   spawned. Still drawn — holding the memory look, which is what the
   *   phantom will show — so the handover happens on one frame instead of
   *   leaving a gap while the async spawn lands. `spawnPhantom` moves it to
   *   'obscured' once the stand-in is actually attached.
   * - 'obscured': the phantom has taken over; this sprite's own draw call is
   *   skipped, but its update/gameplay logic keeps running.
   * - 'phantom': this sprite *is* a stand-in spawned by fog-of-war for some
   *   other (obscured) sprite — renders with the fog-of-war memory style,
   *   disposed once vision returns to its position.
   */
  _fowStatus: 'unseen' | 'visible' | 'obscuring' | 'obscured' | 'phantom';
}

export interface SpriteOptions extends ComponentOptions {
  textureMapKeys?: {
    albedo?: string;
    normal?: string;
    material?: string;
    emission?: string;
  };
  frame?: {
    albedo?: number;
    normal?: number;
    emission?: number;
    material?: number;
  };
  anchor?: Vector2D;
  tint?: Vector4D;
  /** Exact-RGB colour swaps; see `SpriteT.paletteRemap`. Validated by the builder. */
  paletteRemap?: PaletteEntry[] | null;
  opacity?: number;
  shaderId?: number;
  showSilhouette?: boolean;
  silhouetteColor?: Vector4D;
  visible?: boolean;
  renderOrder?: number;
  emissionIntensity?: number;
  emissionColor?: Vector3D;
  trackedByFog?: boolean;
  ignoreFog?: boolean;
  occludesSilhouettes?: boolean;
  /** Runtime-only; see `SpriteT._fowStatus`. Only fog-of-war's own update() should ever pass this. */
  _fowStatus?: 'unseen' | 'visible' | 'obscuring' | 'obscured' | 'phantom';
}

/**
 * Builder function for creating Sprite components.
 */
export function builder(options: SpriteOptions): SpriteT {
  const sprite = {
    type: 'sprite' as const,
    name: options.name,
    unique: ComponentUnique.FALSE,
    parent: null,
    _disposed: false,

    textureMapKeys: {
      albedo: options.textureMapKeys?.albedo ?? '',
      normal: options.textureMapKeys?.normal ?? '',
      material: options.textureMapKeys?.material ?? '',
      emission: options.textureMapKeys?.emission ?? '',
    },

    frame: {
      albedo: options.frame?.albedo ?? 0,
      normal: options.frame?.normal ?? 0,
      emission: options.frame?.emission ?? 0,
      material: options.frame?.material ?? 0,
    },

    anchor: options.anchor ?? new Vector2D(0, 0),
    tint: options.tint ?? new Vector4D(1, 1, 1, 1),
    paletteRemap: normalizePaletteRemap(
      options.paletteRemap,
      `sprite '${options.name}'`,
    ),
    opacity: options.opacity ?? 1.0,
    shaderId: options.shaderId ?? 0,
    showSilhouette: options.showSilhouette ?? false,
    silhouetteColor:
      options.silhouetteColor ?? new Vector4D(0.2, 0.4, 0.8, 0.5),
    visible: options.visible ?? true,
    renderOrder: options.renderOrder ?? 0,
    emissionIntensity: Math.max(0, Math.min(1, options.emissionIntensity ?? 0)),
    emissionColor: options.emissionColor ?? new Vector3D(0, 0, 0),
    trackedByFog: options.trackedByFog ?? true,
    ignoreFog: options.ignoreFog ?? false,
    occludesSilhouettes: options.occludesSilhouettes ?? false,
    _fowStatus: options._fowStatus ?? 'unseen',
  };

  return sprite as unknown as SpriteT;
}

/**
 * Serializes a sprite component to a plain object.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serialize(component: ComponentData): any {
  const s = component as SpriteT;

  return {
    type: 'sprite',
    name: s.name,
    unique: ComponentUnique.FALSE,
    textureMapKeys: {
      albedo: s.textureMapKeys.albedo,
      normal: s.textureMapKeys.normal,
      material: s.textureMapKeys.material,
      emission: s.textureMapKeys.emission,
    },
    frame: {
      albedo: s.frame.albedo,
      normal: s.frame.normal,
      emission: s.frame.emission,
      material: s.frame.material,
    },
    anchor: {
      _vectorType: 'Vector2D',
      x: s.anchor.x,
      y: s.anchor.y,
    },
    tint: {
      _vectorType: 'Vector4D',
      x: s.tint.x,
      y: s.tint.y,
      z: s.tint.z,
      w: s.tint.w,
    },
    paletteRemap: clonePaletteRemap(s.paletteRemap),
    opacity: s.opacity,
    shaderId: s.shaderId,
    showSilhouette: s.showSilhouette,
    silhouetteColor: {
      _vectorType: 'Vector4D',
      x: s.silhouetteColor.x,
      y: s.silhouetteColor.y,
      z: s.silhouetteColor.z,
      w: s.silhouetteColor.w,
    },
    visible: s.visible,
    renderOrder: s.renderOrder,
    emissionIntensity: s.emissionIntensity,
    emissionColor: {
      _vectorType: 'Vector3D',
      x: s.emissionColor.x,
      y: s.emissionColor.y,
      z: s.emissionColor.z,
    },
    trackedByFog: s.trackedByFog,
    ignoreFog: s.ignoreFog,
    occludesSilhouettes: s.occludesSilhouettes,
  };
}

/**
 * Deserializes a plain object back into a sprite component.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function deserialize(data: any): DeserializeResult<SpriteT> {
  const errors: DeserializationError[] = [];

  if (!data || typeof data !== 'object') {
    return {
      component: null,
      errors: [
        {
          code: 'INVALID_DATA',
          message: 'sprite deserialize received non-object data',
        },
      ],
    };
  }

  const {
    type,
    name,
    textureMapKeys,
    frame,
    anchor,
    tint,
    paletteRemap,
    opacity,
    shaderId,
    showSilhouette,
    silhouetteColor,
    visible,
    renderOrder,
    emissionIntensity,
    emissionColor,
    trackedByFog,
    ignoreFog,
    occludesSilhouettes,
  } = data;

  if (type !== 'sprite') {
    errors.push({
      code: 'TYPE_MISMATCH',
      message: `type ${type} does not match "sprite"`,
    });
  }
  if (!name) {
    errors.push({
      code: 'MISSING_NAME',
      message: 'sprite requires a name',
    });
  }
  if (errors.length > 0) {
    return { component: null, errors };
  }

  const componentName = name as string;

  let anchorVec = new Vector2D(0, 0);
  if (anchor !== undefined) {
    if (!anchor || typeof anchor !== 'object') {
      errors.push({
        code: 'INVALID_VECTOR',
        message: `sprite "${componentName}" anchor is not an object; defaulting to (0, 0)`,
      });
    } else if (
      !('_vectorType' in anchor) ||
      anchor._vectorType !== 'Vector2D'
    ) {
      errors.push({
        code: 'INVALID_VECTOR',
        message: `sprite "${componentName}" anchor missing _vectorType='Vector2D' marker; defaulting`,
      });
    } else {
      anchorVec = new Vector2D(anchor.x, anchor.y);
    }
  }

  let tintVec = new Vector4D(1, 1, 1, 1);
  if (tint !== undefined) {
    if (!tint || typeof tint !== 'object') {
      errors.push({
        code: 'INVALID_VECTOR',
        message: `sprite "${componentName}" tint is not an object; defaulting to (1, 1, 1, 1)`,
      });
    } else if (!('_vectorType' in tint) || tint._vectorType !== 'Vector4D') {
      errors.push({
        code: 'INVALID_VECTOR',
        message: `sprite "${componentName}" tint missing _vectorType='Vector4D' marker; defaulting`,
      });
    } else {
      tintVec = new Vector4D(tint.x, tint.y, tint.z, tint.w);
    }
  }

  let silhouetteColorVec: Vector4D | undefined;
  if (silhouetteColor !== undefined) {
    if (!silhouetteColor || typeof silhouetteColor !== 'object') {
      errors.push({
        code: 'INVALID_VECTOR',
        message: `sprite "${componentName}" silhouetteColor is not an object; defaulting`,
      });
    } else if (
      !('_vectorType' in silhouetteColor) ||
      silhouetteColor._vectorType !== 'Vector4D'
    ) {
      errors.push({
        code: 'INVALID_VECTOR',
        message: `sprite "${componentName}" silhouetteColor missing _vectorType='Vector4D' marker; defaulting`,
      });
    } else {
      silhouetteColorVec = new Vector4D(
        silhouetteColor.x,
        silhouetteColor.y,
        silhouetteColor.z,
        silhouetteColor.w,
      );
    }
  }

  let emissionColorVec = new Vector3D(0, 0, 0);
  if (emissionColor !== undefined) {
    if (!emissionColor || typeof emissionColor !== 'object') {
      errors.push({
        code: 'INVALID_VECTOR',
        message: `sprite "${componentName}" emissionColor is not an object; defaulting to (0, 0, 0)`,
      });
    } else if (
      !('_vectorType' in emissionColor) ||
      emissionColor._vectorType !== 'Vector3D'
    ) {
      errors.push({
        code: 'INVALID_VECTOR',
        message: `sprite "${componentName}" emissionColor missing _vectorType='Vector3D' marker; defaulting`,
      });
    } else {
      emissionColorVec = new Vector3D(
        emissionColor.x,
        emissionColor.y,
        emissionColor.z,
      );
    }
  }

  return {
    component: builder({
      name: componentName,
      textureMapKeys: textureMapKeys as SpriteOptions['textureMapKeys'],
      frame: frame as SpriteOptions['frame'],
      anchor: anchorVec,
      tint: tintVec,
      // The builder validates it (drops malformed entries with a warning).
      paletteRemap: paletteRemap as PaletteEntry[] | null | undefined,
      opacity: opacity as number,
      shaderId: shaderId as number | undefined,
      showSilhouette: showSilhouette as boolean | undefined,
      silhouetteColor: silhouetteColorVec,
      visible: visible as boolean | undefined,
      renderOrder: renderOrder as number | undefined,
      emissionIntensity: emissionIntensity as number | undefined,
      emissionColor: emissionColorVec,
      trackedByFog: trackedByFog as boolean | undefined,
      ignoreFog: typeof ignoreFog === 'boolean' ? ignoreFog : undefined,
      occludesSilhouettes:
        typeof occludesSilhouettes === 'boolean'
          ? occludesSilhouettes
          : undefined,
    }),
    errors,
  };
}

export const SpriteSerializer: ComponentSerializer = {
  serialize,
  deserialize,
};

/**
 * Allowlist of sprite-specific properties accessible via component Proxy.
 */
export const PROPERTY_ALLOWLIST: string[] = [
  'textureMapKeys',
  'frame',
  'anchor',
  'tint',
  'paletteRemap',
  '_palettePacked',
  'opacity',
  'shaderId',
  'showSilhouette',
  'silhouetteColor',
  'visible',
  'renderOrder',
  'emissionIntensity',
  'emissionColor',
  'trackedByFog',
  'ignoreFog',
  'occludesSilhouettes',
  '_fowStatus',
];
