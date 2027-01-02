import { ComponentData, ComponentMethods } from '../types';
import { SpriteT } from './data';
import { getActiveScene } from '../../scene';
import { Vector3D } from '../../math';
import type { NexusT } from '../nexus/data';
import type { TextureMapT } from '../texture-map/data';
import { bumpRenderableVersion } from '../renderable-version';
import { noteSpriteNexusChanged } from '../sprite-list';
import { normalizePaletteRemap, type PaletteEntry } from './palette';

export type ChannelType = 'albedo' | 'normal' | 'material' | 'emission';

export interface SpriteMethods extends ComponentMethods {
  init: (component: ComponentData) => Promise<void>;
  setFrame: (
    sprite: SpriteT,
    index: number,
    channels?: ChannelType | ChannelType[],
  ) => void;
  setTint: (
    sprite: SpriteT,
    r: number,
    g: number,
    b: number,
    a: number,
  ) => void;
  setPaletteRemap: (sprite: SpriteT, entries: PaletteEntry[] | null) => void;
  setOpacity: (sprite: SpriteT, alpha: number) => void;
  setVisible: (sprite: SpriteT, visible: boolean) => void;
  setRenderOrder: (sprite: SpriteT, order: number) => void;
  setEmissionIntensity: (sprite: SpriteT, intensity: number) => void;
  setEmissionColor: (sprite: SpriteT, r: number, g: number, b: number) => void;
  getEmissionColor: (sprite: SpriteT) => Vector3D;
  setTrackedByFog: (sprite: SpriteT, tracked: boolean) => void;
  setIgnoreFog: (sprite: SpriteT, ignore: boolean) => void;
  setOccludesSilhouettes: (sprite: SpriteT, occludes: boolean) => void;
}

export const Sprite: SpriteMethods = {
  type: 'sprite',

  /**
   * Initializes the sprite component.
   * Validates that referenced texture maps exist in the scene.
   */
  async init(component: ComponentData): Promise<void> {
    const s = component as SpriteT;
    const scene = getActiveScene();

    if (!scene) {
      console.warn(`[sprite] Cannot initialize '${s.name}' - no active scene`);
      return;
    }

    // Validate texture map references
    const channels: ChannelType[] = [
      'albedo',
      'normal',
      'material',
      'emission',
    ];
    for (const channel of channels) {
      const key = s.textureMapKeys[channel];
      if (key) {
        // Try to find the texture map in the scene
        const textureMap = findTextureMapByKey(scene, key);
        if (!textureMap) {
          console.warn(
            `[sprite] Texture map '${key}' not found for ${channel} channel in sprite '${s.name}'`,
          );
        }
      }
    }
  },

  /**
   * Sets the frame index for one or more channels.
   *
   * @param sprite - The sprite component
   * @param index - Frame index to set
   * @param channels - Channel(s) to update. If undefined, updates all channels.
   *
   * @example
   * // Set all channels to frame 5
   * sprite.setFrame(5);
   *
   * // Set only albedo channel
   * sprite.setFrame(3, 'albedo');
   *
   * // Set albedo and emission channels
   * sprite.setFrame(7, ['albedo', 'emission']);
   */
  setFrame(
    sprite: SpriteT,
    index: number,
    channels?: ChannelType | ChannelType[],
  ) {
    // If no channels specified, update all channels
    if (channels === undefined) {
      sprite.frame.albedo = index;
      sprite.frame.normal = index;
      sprite.frame.material = index;
      sprite.frame.emission = index;
      return;
    }

    // If single channel specified
    if (typeof channels === 'string') {
      sprite.frame[channels] = index;
      return;
    }

    // If array of channels specified
    for (const channel of channels) {
      sprite.frame[channel] = index;
    }
  },

  /**
   * Sets the color tint for the sprite.
   *
   * @param sprite - The sprite component
   * @param r - Red component (0-1)
   * @param g - Green component (0-1)
   * @param b - Blue component (0-1)
   * @param a - Alpha component (0-1)
   */
  setTint(sprite: SpriteT, r: number, g: number, b: number, a: number) {
    sprite.tint.x = r;
    sprite.tint.y = g;
    sprite.tint.z = b;
    sprite.tint.w = a;
  },

  /**
   * Sets (or clears) the sprite's exact-RGB colour swaps — see
   * `SpriteT.paletteRemap`. Entries are validated and copied: channels are
   * rounded/clamped to 0-255, malformed or repeated-`from` entries are
   * dropped, and anything past 48 entries is dropped, each with a warning.
   *
   * @param sprite - The sprite component
   * @param entries - `{ from: [r,g,b], to: [r,g,b] }` pairs (0-255), or null to clear
   *
   * @example
   * sprite.setPaletteRemap([
   *   { from: [92, 62, 40], to: [230, 220, 200] },   // brown hair → white
   * ]);
   */
  setPaletteRemap(sprite: SpriteT, entries: PaletteEntry[] | null) {
    sprite.paletteRemap = normalizePaletteRemap(
      entries,
      `sprite '${sprite.name}'`,
    );
    sprite._palettePacked = undefined;
  },

  /**
   * Sets the opacity/alpha transparency of the sprite.
   *
   * @param sprite - The sprite component
   * @param alpha - Opacity value (0-1, where 0 is transparent and 1 is opaque)
   */
  setOpacity(sprite: SpriteT, alpha: number) {
    sprite.opacity = Math.max(0, Math.min(1, alpha)); // Clamp to 0-1
  },

  /**
   * Toggles whether the sprite is rendered. When false, the renderer skips it
   * entirely (no draw call) — cheaper and more decisive than opacity 0.
   *
   * @param sprite - The sprite component
   * @param visible - true to render, false to skip
   */
  setVisible(sprite: SpriteT, visible: boolean) {
    // Guarded on an actual change so a no-op call doesn't force every camera
    // to re-walk its sprite collection (see
    // 04-presentation-layer-visibility-skip/03-render-collection-visibility-split.md).
    // MethodRegistry dispatch always passes the raw component, not the Proxy,
    // so this write can't be caught by the Proxy `set` trap (types.ts) --
    // that trap only covers external code writing `sprite.visible = x`
    // directly; this explicit bump is what actually covers the documented
    // setVisible() API.
    if (sprite.visible === visible) return;
    sprite.visible = visible;
    bumpRenderableVersion('sprite');
    noteSpriteNexusChanged(sprite.parent);
  },

  /**
   * Sets the sprite's draw order relative to sibling sprites in the same nexus
   * (a composited entity's layers). Lower draws first (underneath).
   *
   * @param sprite - The sprite component
   * @param order - Draw-order key (default 0)
   */
  setRenderOrder(sprite: SpriteT, order: number) {
    if (sprite.renderOrder === order) return;
    sprite.renderOrder = order;
    // The scene's sprite list holds each entity's layers in this order.
    noteSpriteNexusChanged(sprite.parent);
  },

  /**
   * Sets how much of the sprite's emission (texture, or its own albedo when
   * no emission texture is assigned) is added to the final color.
   *
   * @param sprite - The sprite component
   * @param intensity - Emission dial (0-1, where 0 is off and 1 is full glow)
   */
  setEmissionIntensity(sprite: SpriteT, intensity: number) {
    sprite.emissionIntensity = Math.max(0, Math.min(1, intensity)); // Clamp to 0-1
  },

  /**
   * Sets the sprite's flat additive emission highlight color. Independent of
   * emissionIntensity — always added, regardless of the dial value.
   *
   * @param sprite - The sprite component
   * @param r - Red component (0-1)
   * @param g - Green component (0-1)
   * @param b - Blue component (0-1)
   */
  setEmissionColor(sprite: SpriteT, r: number, g: number, b: number) {
    sprite.emissionColor.x = r;
    sprite.emissionColor.y = g;
    sprite.emissionColor.z = b;
  },

  /**
   * Gets the sprite's flat additive emission highlight color.
   *
   * @param sprite - The sprite component
   */
  getEmissionColor(sprite: SpriteT): Vector3D {
    return new Vector3D(
      sprite.emissionColor.x,
      sprite.emissionColor.y,
      sprite.emissionColor.z,
    );
  },

  /**
   * Opts this sprite in (or out) of fog-of-war tracking -- see
   * `SpriteT.trackedByFog`'s doc comment.
   *
   * @param sprite - The sprite component
   * @param tracked - true to freeze/remember this sprite outside live vision
   */
  setTrackedByFog(sprite: SpriteT, tracked: boolean) {
    sprite.trackedByFog = tracked;
  },

  /**
   * Draws this sprite fully live regardless of fog-of-war (or stops doing
   * so) -- see `SpriteT.ignoreFog`'s doc comment.
   *
   * @param sprite - The sprite component
   * @param ignore - true to draw the sprite untouched by fog
   */
  setIgnoreFog(sprite: SpriteT, ignore: boolean) {
    sprite.ignoreFog = ignore;
  },

  /**
   * Makes this sprite reveal the silhouettes of the sprites it covers (or
   * stops doing so) -- see `SpriteT.occludesSilhouettes`.
   *
   * @param sprite - The sprite component
   * @param occludes - true to show silhouettes through this sprite
   */
  setOccludesSilhouettes(sprite: SpriteT, occludes: boolean) {
    sprite.occludesSilhouettes = occludes;
  },

  /**
   * Disposes the sprite component and cleans up resources.
   */
  dispose(c: ComponentData) {
    const s = c as SpriteT;
    s._disposed = true;
    bumpRenderableVersion('sprite');
  },
};

/**
 * Helper function to find a TextureMap by its textureMapKey in the scene.
 */
function findTextureMapByKey(
  scene: NexusT,
  textureMapKey: string,
): TextureMapT | null {
  // Get all texture maps in the scene
  const textureMaps = scene.getComponentsByType('texture-map', true) as
    | TextureMapT[]
    | undefined;

  if (!textureMaps) {
    return null;
  }

  // Find the one with matching textureMapKey
  for (const tm of textureMaps) {
    if (tm.textureMapKey === textureMapKey) {
      return tm;
    }
  }

  return null;
}
