import { NexusT } from '../../nexus';
import { ComponentData, castTo } from '../../types';
import { ViewportT } from '../../viewport';
import { CameraT } from '../data';
import { clearLightUniformCache } from '../render/light-uniforms';
import { clearVisibilityUniformCache } from '../render/visibility-uniforms';
import { clearFogUniformCache } from '../render/fog-uniforms';
import { clearDecalUniformCache } from '../render/decal-uniforms';
import { clearSpriteInstanceCache } from '../render/sprite-instances';
import { clearSpriteUniformCache } from '../render/render-sprites';
import { clearParticleResources } from '../render/render-particles';
import { clearRenderablesCache } from '../collect-renderables/index';
import { disposeCameraTargets } from '../render/framebuffers';
import { clearPostChainCache } from '../render/post-chain';

/**
 * Disposes WebGL resources when the camera is removed.
 * Explicitly deletes all GPU resources to prevent memory leaks.
 *
 * @param component - The camera component
 */
export function dispose(component: ComponentData): void {
  const camera = component as CameraT;
  const res = camera.glResources;

  // Obtain the GL context via the same cached viewport lookup used elsewhere
  let gl: WebGL2RenderingContext | null = null;
  if (camera.parent && camera.parent.type === 'nexus') {
    const parentNexus = castTo<NexusT>(camera.parent!);
    if (parentNexus.parent) {
      const sceneRoot = castTo<NexusT>(parentNexus.parent!);
      const viewport = sceneRoot.getComponentByTypeAndName(
        'viewport',
        camera.viewportRef,
        true,
      ) as ViewportT | null;
      gl = viewport?.gl ?? null;
    }
  }

  // Delete GPU resources if GL context is available
  if (gl) {
    if (res.unifiedProgram) gl.deleteProgram(res.unifiedProgram);
    if (res.postProcessProgram) gl.deleteProgram(res.postProcessProgram);
    if (res.presentProgram) gl.deleteProgram(res.presentProgram);
    if (res.quadVertexBuffer) gl.deleteBuffer(res.quadVertexBuffer);
    if (res.quadUVBuffer) gl.deleteBuffer(res.quadUVBuffer);
    if (res.fullscreenQuadBuffer) gl.deleteBuffer(res.fullscreenQuadBuffer);
    for (const tex of res.atlasTextures) {
      if (tex) gl.deleteTexture(tex);
    }
  }

  // Framebuffer targets are owned by render/framebuffers.ts, which allocates
  // them; deleting them there keeps the two halves in one place.
  disposeCameraTargets(gl, camera);

  // Null all references for GC
  res.unifiedProgram = null;
  res.renderModeLocation = null;
  res.postProcessProgram = null;
  res.presentProgram = null;
  res.quadVertexBuffer = null;
  res.quadUVBuffer = null;
  res.fullscreenQuadBuffer = null;
  res.atlasTextures = [];

  // Clear module-level caches for this camera
  clearLightUniformCache(camera.id!);
  clearVisibilityUniformCache(gl, camera.id!);
  clearFogUniformCache(camera.id!);
  clearDecalUniformCache(gl, camera.id!);
  clearSpriteInstanceCache(gl, camera.id!);
  clearSpriteUniformCache(camera.id!);
  clearParticleResources(gl, camera.id!);
  clearRenderablesCache(camera.id!);
  clearPostChainCache(gl, camera.id!);

  camera._disposed = true;
}
