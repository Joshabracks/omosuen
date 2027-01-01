/**
 * Drawing particles, in their two layers:
 *
 *  - OVERLAY: every overlay-layer particle of every manager, drawn over the
 *    finished sprite image and behind nothing but terrain. One instanced draw
 *    per particle set (`renderParticleOverlay`).
 *  - WORLD: each world-layer emitter or burst is a DRAW UNIT with a slab of
 *    records to itself. The sprite pass sorts units among its sprites by one
 *    depth key each and, when the order reaches one, switches to the particle
 *    program, draws the slab, and switches back (`enterParticlePass` /
 *    `drawParticleSlab` / `leaveParticlePassForSprites`).
 *
 * Particles are stateless (see particle-manager/pool.ts), so nothing here
 * visits a particle on the CPU: a draw binds the set's three data textures
 * and issues one instanced call, and the vertex shader parks dead records
 * outside the clip volume. What the renderer does work out on the CPU is per
 * EMITTER, once per camera per frame: fog visibility (particle-fog.ts), the
 * nearest lights (particle-lights.ts) and atlas frames (particle-frames.ts).
 *
 * Particles have their own program (the unified program has no sampler to
 * spare) and their own vertex array object, so nothing here touches the
 * attribute state the cell and sprite passes share.
 */
import { CellMapT } from '../../cell-map';
import type { ParticleSet } from '../../particle-manager/records';
import { TransformT } from '../../transform';
import { ViewportT } from '../../viewport';
import { CameraT } from '../data';
import { createShaderProgram } from '../shader/create-shader-program';
import { composeShader } from '../shader/compose-shader';
import { shaderChunks } from '../shader/chunks';
import particleVertexShader from '../shader/particle.vert';
import particleFragmentShader from '../shader/particle.frag';
import { computeFboUvBridge } from './framebuffers';
import { createDepthFrame, resolveDepthFrame } from './depth-frame';
import {
  UNIT_BINS,
  UNIT_SHAPES,
  bindVisibilityTextures,
  getVisibilityFrame,
} from './visibility-uniforms';
import {
  UNIT_PARTICLE_LIGHTS,
  bindParticleLights,
  clearParticleLights,
  particleBaseLight,
} from './particle-lights';
import { UNIT_PARTICLE_ATLAS } from './particle-frames';
import {
  UNIT_PARTICLE_EFFECTS,
  UNIT_PARTICLE_EMITTERS,
  UNIT_PARTICLE_RECORDS,
  bindParticleSet,
  clearParticleStore,
  sweepParticleStore,
} from './particle-store';

/** The cell framebuffer's depth texture, on the unit the sprite pass uses. */
const UNIT_DEPTH = 2;
/** Cell solidity, on the unit the cell and sprite passes keep it on. */
const UNIT_SOLIDITY = 3;

const ISO_H = 0.8660254; // cos(30deg)

interface ParticleProgram {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject | null;
  viewportSize: WebGLUniformLocation | null;
  cameraPosition: WebGLUniformLocation | null;
  zoom: WebGLUniformLocation | null;
  axonometricAngle: WebGLUniformLocation | null;
  orbitYaw: WebGLUniformLocation | null;
  cellSize: WebGLUniformLocation | null;
  windowSize: WebGLUniformLocation | null;
  worldOffset: WebGLUniformLocation | null;
  screenSize: WebGLUniformLocation | null;
  fboUvScale: WebGLUniformLocation | null;
  fboUvOffset: WebGLUniformLocation | null;
  fboSize: WebGLUniformLocation | null;
  instanceBase: WebGLUniformLocation | null;
  unitDepth: WebGLUniformLocation | null;
  visNumShapes: WebGLUniformLocation | null;
  visGridOrigin: WebGLUniformLocation | null;
  visBinSize: WebGLUniformLocation | null;
  visBinDims: WebGLUniformLocation | null;
  baseLight: WebGLUniformLocation | null;
  solidSize: WebGLUniformLocation | null;
  solidOrigin: WebGLUniformLocation | null;
  solidWrap: WebGLUniformLocation | null;
  /** Frame the per-frame uniforms were last set on. */
  uniformFrame: number;
}

/** Per camera; null when the program failed to build (particles disabled). */
const programs = new Map<number, ParticleProgram | null>();

/**
 * Builds this camera's particle program and vertex array. Called from
 * camera/init once the quad vertex buffer exists. A failure is reported once
 * and disables particles for this camera only -- everything else still draws.
 */
export function initParticleResources(
  gl: WebGL2RenderingContext,
  camera: CameraT,
): void {
  const program = createShaderProgram(
    gl,
    composeShader(particleVertexShader, shaderChunks),
    particleFragmentShader,
  );
  if (!program) {
    console.error(
      `[camera] Camera '${camera.name}' failed to create the particle shader program; particles will not be drawn`,
    );
    programs.set(camera.id!, null);
    return;
  }

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const position = gl.getAttribLocation(program, 'a_position');
  gl.bindBuffer(gl.ARRAY_BUFFER, camera.glResources.quadVertexBuffer);
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);

  const u = (name: string): WebGLUniformLocation | null =>
    gl.getUniformLocation(program, name);

  // Samplers are pinned once, for the program's lifetime.
  gl.useProgram(program);
  gl.uniform1i(u('u_particleRecords'), UNIT_PARTICLE_RECORDS);
  gl.uniform1i(u('u_particleEmitters'), UNIT_PARTICLE_EMITTERS);
  gl.uniform1i(u('u_particleEffects'), UNIT_PARTICLE_EFFECTS);
  gl.uniform1i(u('u_depthTexture'), UNIT_DEPTH);
  // Fog-of-war's shape and bin textures, read where the unified program
  // already keeps them. One is an integer sampler: it must never be left on
  // unit 0 with the float samplers.
  gl.uniform1i(u('u_visShapes'), UNIT_SHAPES);
  gl.uniform1i(u('u_visBins'), UNIT_BINS);
  gl.uniform1i(u('u_particleLights'), UNIT_PARTICLE_LIGHTS);
  gl.uniform1i(u('u_particleAtlas'), UNIT_PARTICLE_ATLAS);
  // An array sampler: like the integer one, never to be left on unit 0.
  gl.uniform1i(u('u_cellSolidity'), UNIT_SOLIDITY);

  programs.set(camera.id!, {
    program,
    vao,
    viewportSize: u('u_viewportSize'),
    cameraPosition: u('u_cameraPosition'),
    zoom: u('u_zoom'),
    axonometricAngle: u('u_axonometricAngle'),
    orbitYaw: u('u_orbitYaw'),
    cellSize: u('u_cellSize'),
    windowSize: u('u_windowSize'),
    worldOffset: u('u_worldOffset'),
    screenSize: u('u_screenSize'),
    fboUvScale: u('u_fboUvScale'),
    fboUvOffset: u('u_fboUvOffset'),
    fboSize: u('u_fboSize'),
    instanceBase: u('u_instanceBase'),
    unitDepth: u('u_unitDepth'),
    visNumShapes: u('u_visNumShapes'),
    visGridOrigin: u('u_visGridOrigin'),
    visBinSize: u('u_visBinSize'),
    visBinDims: u('u_visBinDims'),
    baseLight: u('u_baseLight'),
    solidSize: u('u_solidSize'),
    solidOrigin: u('u_solidOrigin'),
    solidWrap: u('u_solidWrap'),
    uniformFrame: -1,
  });
}

/** Drops a disposed camera's particle program, and its context's textures. */
export function clearParticleResources(
  gl: WebGL2RenderingContext | null,
  cameraId: number,
): void {
  const state = programs.get(cameraId);
  if (state && gl) {
    gl.deleteProgram(state.program);
    if (state.vao) gl.deleteVertexArray(state.vao);
  }
  programs.delete(cameraId);
  clearParticleStore(gl);
  clearParticleLights(gl);
}

/** Whether any of `sets` has an overlay particle that could be drawn. */
export function hasOverlayParticles(sets: ParticleSet[]): boolean {
  for (let i = 0; i < sets.length; i++) {
    if (sets[i].pool.overlayUsed > 0) return true;
  }
  return false;
}

/** Whether any of `sets` has a world-layer draw unit. */
export function hasWorldParticles(sets: ParticleSet[]): boolean {
  for (let i = 0; i < sets.length; i++) {
    if (sets[i].drawUnits.size > 0) return true;
  }
  return false;
}

/**
 * Whether any effect in use by `sets` is `killOnSolid`: the cell pass must
 * then keep the solidity texture current, which it otherwise does only for
 * fog-of-war and the depth cues.
 */
export function particlesNeedSolidity(sets: ParticleSet[]): boolean {
  for (let i = 0; i < sets.length; i++) {
    for (const slot of sets[i].effectSlots.values()) {
      if (slot.effect.killOnSolid) return true;
    }
  }
  return false;
}

/** Everything a particle draw needs to know about the frame it is in. */
export interface ParticlePass {
  camera: CameraT;
  viewport: ViewportT;
  cellMaps: CellMapT[];
  /** The camera's transform. */
  transform: TransformT;
  gl: WebGL2RenderingContext;
  subPixelOffset: { remainderX: number; remainderY: number };
  /** The loop's frame counter. */
  frame: number;
  /** Atlas page textured effects draw from (`prepareParticleFrames`), or -1. */
  atlasPage: number;
  sinA: number;
  heightScale: number;
  cosYaw: number;
  sinYaw: number;
}

const depthFrame = createDepthFrame();

function wrapMod(v: number, d: number): number {
  return d > 0 ? ((v % d) + d) % d : 0;
}

/**
 * Makes the particle program current, with the GL state it draws under, and
 * sets its per-frame uniforms the first time it is entered in a frame.
 * Assumes the composite target is bound. Returns false when this camera has
 * no particle program (it failed to build): nothing was changed.
 */
export function enterParticlePass(
  pass: ParticlePass,
  depthTested = false,
): boolean {
  const { camera, viewport, gl } = pass;
  const state = programs.get(camera.id!);
  if (!state) return false;

  // Colour only. The composite's id and aux attachments feed post-effect
  // masks, and a particle must not stamp over the sprite or cell id under it.
  gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.NONE, gl.NONE]);
  // Premultiplied output (see particle.frag): one blend function serves both
  // alpha and additive particles, in one draw.
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  // Occlusion by TERRAIN is the fragment shader's test against the cell depth
  // texture, exactly as for sprites. The hardware test is only for a
  // world-layer unit drawn in the middle of the sprite pass (`depthTested`):
  // it hides the unit behind the opaque sprites in front of it. A particle
  // never writes depth.
  if (depthTested) {
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
  } else {
    gl.disable(gl.DEPTH_TEST);
  }
  gl.depthMask(false);
  gl.disable(gl.CULL_FACE);

  gl.useProgram(state.program);
  gl.bindVertexArray(state.vao);

  // Safe to sample: the cell framebuffer is not the bound one.
  gl.activeTexture(gl.TEXTURE0 + UNIT_DEPTH);
  gl.bindTexture(gl.TEXTURE_2D, camera.glResources.depthTexture);

  // Fog-of-war shapes for `fog: 'particle'` effects. Bound on every entry:
  // the post chain and other passes are free to rebind these units.
  bindVisibilityTextures(gl, camera.id!);
  // Scene lights for `lit` effects; nothing is bound when none is in use.
  bindParticleLights(gl);
  // The atlas page textured effects are on, and cell solidity for
  // `killOnSolid` -- the same texture the sprite pass keeps on this unit.
  if (pass.atlasPage >= 0) {
    gl.activeTexture(gl.TEXTURE0 + UNIT_PARTICLE_ATLAS);
    gl.bindTexture(
      gl.TEXTURE_2D,
      camera.glResources.atlasTextures[pass.atlasPage] ?? null,
    );
  }
  const solidity = camera.glResources.visibilityTexture;
  if (solidity) {
    gl.activeTexture(gl.TEXTURE0 + UNIT_SOLIDITY);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, solidity);
  }

  if (state.uniformFrame === pass.frame) return true;
  state.uniformFrame = pass.frame;

  // --- Projection. Same values as the sprite pass: the depth a particle
  // computes is compared against depth the cell pass wrote, and a sprite at
  // the same place must get the same answer.
  gl.uniform2f(
    state.viewportSize,
    viewport.width / camera.zoom,
    viewport.height / camera.zoom,
  );
  const camPos = pass.transform.worldPosition;
  const camRx = camPos.x * pass.cosYaw + camPos.z * pass.sinYaw;
  const camRz = -camPos.x * pass.sinYaw + camPos.z * pass.cosYaw;
  gl.uniform2f(
    state.cameraPosition,
    camRx * ISO_H - camRz * ISO_H,
    camRx * pass.sinA - camPos.y * pass.heightScale + camRz * pass.sinA,
  );
  gl.uniform1f(state.zoom, camera.zoom);
  gl.uniform1f(state.axonometricAngle, camera.axonometricAngle);
  gl.uniform1f(state.orbitYaw, camera.orbitYaw);

  const depth = resolveDepthFrame(pass.cellMaps, depthFrame);
  gl.uniform3f(
    state.cellSize,
    depth.cellSizeX,
    depth.cellSizeY,
    depth.cellSizeZ,
  );
  gl.uniform3f(state.windowSize, depth.windowX, depth.windowY, depth.windowZ);
  gl.uniform3f(state.worldOffset, depth.offsetX, depth.offsetY, depth.offsetZ);

  // --- Fog-of-war shapes, exactly as this camera's unified program has them.
  const visFrame = getVisibilityFrame();
  gl.uniform1i(state.visNumShapes, visFrame.count);
  gl.uniform2f(
    state.visGridOrigin,
    visFrame.grid.originX,
    visFrame.grid.originZ,
  );
  gl.uniform1f(state.visBinSize, visFrame.grid.binSize);
  gl.uniform2i(state.visBinDims, visFrame.grid.binsX, visFrame.grid.binsZ);

  // --- Cell solidity addressing, as the sprite pass does it: the texture is
  // the first cell-map's resident window, stored toroidally.
  const solidMap = pass.cellMaps.length > 0 ? pass.cellMaps[0] : null;
  const solidOrigin = solidMap ? solidMap.window.origin : null;
  const solidDims = camera.glResources.solidityDims;
  if (solidity && solidMap && solidOrigin && solidDims) {
    const ox = solidOrigin.cx * solidMap.chunkSize.x;
    const oy = solidOrigin.cy * solidMap.chunkSize.y;
    const oz = solidOrigin.cz * solidMap.chunkSize.z;
    gl.uniform3i(state.solidSize, solidDims.x, solidDims.y, solidDims.z);
    gl.uniform3i(state.solidOrigin, ox, oy, oz);
    gl.uniform3i(
      state.solidWrap,
      wrapMod(ox, solidDims.x),
      wrapMod(oy, solidDims.y),
      wrapMod(oz, solidDims.z),
    );
  } else {
    gl.uniform3i(state.solidSize, 0, 0, 0);
  }

  const base = particleBaseLight();
  gl.uniform3f(state.baseLight, base[0], base[1], base[2]);

  // --- Screen <-> cell framebuffer bridge: the occlusion test and the pixel
  // snap both need it, and it is the same one the upscale blit used.
  const bridge = computeFboUvBridge(camera, pass.subPixelOffset);
  gl.uniform2f(state.fboUvScale, bridge.scaleX, bridge.scaleY);
  gl.uniform2f(state.fboUvOffset, bridge.offsetX, bridge.offsetY);
  gl.uniform2f(state.screenSize, viewport.width, viewport.height);
  gl.uniform2f(
    state.fboSize,
    camera.glResources.baseResolution.width,
    camera.glResources.baseResolution.height,
  );
  return true;
}

/**
 * Draws records `[first, first + count)` of `set`. The particle program must
 * be current (`enterParticlePass`).
 */
export function drawParticleSlab(
  pass: ParticlePass,
  set: ParticleSet,
  first: number,
  count: number,
  unitPosition: { x: number; y: number; z: number } | null = null,
): void {
  if (count <= 0) return;
  const state = programs.get(pass.camera.id!);
  if (!state) return;
  const gl = pass.gl;
  // A world-layer unit is depth-tested as one item, at its centre; the
  // overlay layer is not tested at all. See u_unitDepth in particle.vert.
  if (unitPosition) {
    gl.uniform4f(
      state.unitDepth,
      unitPosition.x,
      unitPosition.y,
      unitPosition.z,
      1,
    );
  } else {
    gl.uniform4f(state.unitDepth, 0, 0, 0, 0);
  }
  bindParticleSet(gl, set, pass.frame, pass.camera.id!);
  // gl_InstanceID restarts at 0 for every draw.
  gl.uniform1i(state.instanceBase, first);
  gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
}

/**
 * Hands the GL state back to the sprite pass after a world-layer draw in the
 * middle of it: its program, its blend function, all three draw buffers and
 * the default vertex array. Texture units 0-15 were never touched.
 */
export function leaveParticlePassForSprites(
  gl: WebGL2RenderingContext,
  spriteProgram: WebGLProgram,
): void {
  gl.bindVertexArray(null);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.drawBuffers([
    gl.COLOR_ATTACHMENT0,
    gl.COLOR_ATTACHMENT1,
    gl.COLOR_ATTACHMENT2,
  ]);
  gl.useProgram(spriteProgram);
}

/**
 * Draws the overlay layer of every set in `sets` into the composite target.
 * Must run after the sprite pass and before the post-effect chain.
 */
export function renderParticleOverlay(
  pass: ParticlePass,
  sets: ParticleSet[],
): void {
  const { camera, viewport, gl } = pass;
  // Before the early-outs, so a context that stops drawing a set frees it.
  sweepParticleStore(gl, pass.frame);
  if (!hasOverlayParticles(sets)) return;

  gl.bindFramebuffer(gl.FRAMEBUFFER, camera.glResources.framebufferB);
  gl.viewport(0, 0, viewport.width, viewport.height);
  if (!enterParticlePass(pass)) return;

  for (let i = 0; i < sets.length; i++) {
    // The overlay ring starts at record 0.
    drawParticleSlab(pass, sets[i], 0, sets[i].pool.overlayUsed);
  }

  // Leave things as the rest of the frame expects them.
  gl.bindVertexArray(null);
  gl.depthMask(true);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.drawBuffers([
    gl.COLOR_ATTACHMENT0,
    gl.COLOR_ATTACHMENT1,
    gl.COLOR_ATTACHMENT2,
  ]);
  // The cell framebuffer uses this texture as its depth attachment; left
  // bound as a sampler it would be a feedback loop on the next cell pass.
  gl.activeTexture(gl.TEXTURE0 + UNIT_DEPTH);
  gl.bindTexture(gl.TEXTURE_2D, null);
}
