export * from './types';
export * from './registry';

// Re-export component-specific types and methods (but not builders to avoid conflicts)
export type { NexusT as nexus, NexusMethods } from './nexus';
export type {
  UIOverlayT as ui_overlay,
  UIOverlayMethods,
  UIBinding,
} from './ui-overlay';
export type {
  InputControllerT as input_controller,
  InputControllerMethods,
} from './input-controller';
export type {
  DataLayer as data_layer,
  DataLayerMethods,
  DataLayerType,
} from './data-layer';
export type {
  FlagManagerT as flag_manager,
  FlagManagerMethods,
} from './flag-manager';
export type { MessengerT as messenger, MessengerMethods } from './messenger';
export type { ViewportT as viewport, ViewportMethods } from './viewport';
export type {
  TextureMapT as texture_map,
  TextureMapMethods,
  FrameMap,
  GridConfig,
  ImageType,
  OriginalFrame,
  PackedFrame,
} from './texture-map';
export type {
  AtlasManagerT as atlas_manager,
  AtlasManagerMethods,
  AtlasSize,
  AtlasManagerConfig,
} from './atlas-manager';
export type { SpriteT as sprite, SpriteMethods, ChannelType } from './sprite';
export type { PaletteEntry, Rgb8 } from './sprite/palette';
export { MAX_PALETTE_ENTRIES } from './sprite/palette';
export type { TransformT as transform, TransformMethods } from './transform';
export type {
  AnimationControllerT as animation_controller,
  AnimationControllerMethods,
  Animation,
  AnimationCue,
  AnimationCueBody,
  AnimationState,
} from './animation-controller';
export type {
  AnimationMapT as animation_map,
  AnimationMapMethods,
} from './animation-map';
export type { CameraT as camera, CameraMethods } from './camera';
export {
  screenPick,
  screenToWorldRay,
  PickBuffer,
  PickKind,
  createPickBuffer,
} from './camera';
export type {
  PickHit,
  PickKindValue,
  PickOptions,
  PickTargets,
} from './camera';
export type {
  CellMapT as cell_map,
  CellMapMethods,
  Material,
  Mesh,
  CellData,
} from './cell-map';
export type {
  ColliderT as collider,
  ColliderMethods,
  CellMapCollisionResult,
  CollisionPipelineResult,
  ProcessCollisionsOptions,
} from './collider';
export type {
  EventColliderT as event_collider,
  EventColliderMethods,
} from './event-collider';
export type { TimerT as timer, TimerMethods } from './timer';
export type { SpeedDialT as speed_dial, SpeedDialMethods } from './speed-dial';
export type { LightT as light, LightMethods, LightType } from './light';
export type {
  VisionSourceT as vision_source,
  VisionSourceMethods,
} from './vision-source';
export type {
  VisibilityVolumeT as visibility_volume,
  VisibilityVolumeMethods,
} from './visibility-volume';
export type {
  DecalManagerT as decal_manager,
  DecalManagerMethods,
} from './decal-manager';
export type {
  ParticleManagerT as particle_manager,
  ParticleManagerMethods,
  ParticleManagerOptions,
} from './particle-manager';
export type {
  ParticleEffect,
  ParticleShape,
  ParticleBlend,
  ParticleLayer,
  ParticlePixelSnap,
  ParticleFog,
  ParticleSpawnShape,
} from './particle-manager/effect';
export type { BurstOptions } from './particle-manager/records';
export type {
  StaticEmitterRecord,
  StaticEmitterInit,
  StaticEmitterPatch,
} from './particle-manager/emitters';
export type {
  ParticleEmitterT as particle_emitter,
  ParticleEmitterMethods,
  ParticleEmitterOptions,
  ParticleEmitterSpace,
  ParticleEmitterAutoDispose,
  ParticleFinishedBody,
} from './particle-emitter';
export { PARTICLE_FINISHED_MESSAGE } from './particle-emitter/data';
export {
  registerParticleEffect,
  unregisterParticleEffect,
} from './particle-manager/effect';
export { particleDebugStats } from './camera/render/particle-store';
export { particlePresets } from './particle-manager/presets';
export type { ParticlePresetName } from './particle-manager/presets';
export type {
  DecalRecord,
  DecalInit,
  DecalPatch,
} from './decal-manager/records';
export type {
  DecalLook,
  DecalMemoryState,
  HeldDecal,
} from './fog-of-war/decal-memory-state';
export type {
  FogOfWarT as fog_of_war,
  FogOfWarMethods,
  FogOfWarStyle,
} from './fog-of-war';
export type {
  PhantomState,
  PhantomSnapshot,
  PhantomOwnerRef,
  PhantomImportOptions,
} from './fog-of-war/phantom-state';
export type {
  ExploredState,
  ExploredChunkData,
} from './cell-map/explored-state';
export type {
  VisibilityCandidate,
  VisibilitySelector,
  VisibilityStats,
} from './camera/render/visibility-uniforms';
export type {
  AudioTrackT as audio_track,
  AudioTrackMethods,
} from './audio-track';
export type {
  AudioEffectT as audio_effect,
  AudioEffectMethods,
} from './audio-effect';
export type {
  AudioPlayerT as audio_player,
  AudioPlayerMethods,
  ActiveSource,
} from './audio-player';
export {
  TrackController,
  InputController,
  VoiceController,
  MAIN_BUS,
  MASTER_BUS,
} from './audio-player';
export type {
  AudioBus,
  AudioBusConfig,
  AudioBusOptions,
  AudioInsert,
  OpenInputOptions,
  VoiceControllerSettings,
  VoiceSettings,
} from './audio-player';

// Export ComponentUnique enum for developers to use
export { ComponentUnique } from './types';

// Export messenger constants for developer use
export { ALL_MESSAGES, ANY_MESSAGES } from './messenger/types';
export { ANIMATION_CUE_MESSAGE } from './animation-controller/types';

// Export cell-map utility functions
export { createDefaultCellData, packCell, unpackCell } from './cell-map';

// Export the general component-name-registry accessor (see
// component-lookup-registry.ts) -- only returns instances deliberately
// opted in via registerByName, not a general "does this name exist" search.
export { getRegisteredByName } from './component-lookup-registry';
// Ready-made cube mesh with per-face 0-1 UVs (drop into a cell-map `meshes` slot
// for crisp per-face texturing). Exposed as both names; `uvCube` is the short alias.
export {
  generateDefaultCubeMesh,
  generateDefaultCubeMesh as uvCube,
} from './cell-map';
// Channel packing: build a sprite `material` texture (R=metallic, G=roughness,
// B=region mask) from separate grayscale sources, without merging channels by
// hand in external software. Returns a canvas, which drops straight into a
// texture-map's `sourceImage`.
export { interleaveChannels, packChannels, packMaterial } from './texture-map';
export type {
  ChannelPackOptions,
  ChannelSource,
  ChannelSpec,
  PackChannel,
} from './texture-map';
// Lays separate per-frame files out as one horizontal strip + FrameMap. Use a
// `GridConfig` instead when a sheet already exists — this is for loose files.
export { packFrameStrip } from './texture-map';
export type { FrameStripOptions, FrameStripResult } from './texture-map';

// Export serializers for scene management
export { NexusSerializer } from './nexus/data';
export { UIOverlaySerializer } from './ui-overlay/data';
export { DataLayerSerializer } from './data-layer/data';
export { FlagManagerSerializer } from './flag-manager/data';
export { MessengerSerializer } from './messenger/data';
export { ViewportSerializer } from './viewport/data';
export { SpriteSerializer } from './sprite/data';
export { TransformSerializer } from './transform/data';
export { AnimationControllerSerializer } from './animation-controller/data';
export { AnimationMapSerializer } from './animation-map/data';
export { InputControllerSerializer } from './input-controller/data';
export { CameraSerializer } from './camera/data';
export { ColliderSerializer } from './collider/data';
export { EventColliderSerializer } from './event-collider/data';
export { TimerSerializer } from './timer/data';
export { SpeedDialSerializer } from './speed-dial/data';
export { LightSerializer } from './light/data';
export { VisionSourceSerializer } from './vision-source/data';
export { VisibilityVolumeSerializer } from './visibility-volume/data';
export { DecalManagerSerializer } from './decal-manager/data';
export { ParticleManagerSerializer } from './particle-manager/data';
export { ParticleEmitterSerializer } from './particle-emitter/data';
export { FogOfWarSerializer } from './fog-of-war/data';
export { AudioTrackSerializer } from './audio-track/data';
export { AudioEffectSerializer } from './audio-effect/data';
export { AudioPlayerSerializer } from './audio-player/data';
