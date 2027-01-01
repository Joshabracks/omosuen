/**
 * Game Loop System
 *
 * Manages the main game loop, component lifecycle, and frame timing.
 */

// ============================================================================
// Loop Control
// ============================================================================
export {
  start,
  stop,
  pause,
  resume,
  isRunning,
  isPaused,
  getFrameTime,
  getFPS,
  getFrameCount,
  getTargetFPS,
} from './manager';

// ============================================================================
// Initialization System
// ============================================================================
export {
  queueInit,
  queueInitComponent,
  processInitQueue,
  isInitializing,
  clearInitQueue,
  getInitQueueSize,
  getInitQueueLength,
  getInitializingComponent,
} from './init';

// ============================================================================
// Update System
// ============================================================================
export { updateScene } from './update';

// ============================================================================
// Disposal System
// ============================================================================
export {
  queueDispose,
  markForDisposal,
  processDisposeQueue,
  clearDisposeQueue,
  getDisposeQueueSize,
} from './dispose';

// ============================================================================
// Render System (Stub)
// ============================================================================
export { renderScene } from './render';

// ============================================================================
// Messaging System (Stub)
// ============================================================================
export { pollMessages } from './messaging';

// ============================================================================
// Flag System (Stub)
// ============================================================================
export { pollFlags } from './flags';

// ============================================================================
// Frame Profiler (opt-in, see loop/profile.ts)
// ============================================================================
export {
  setProfilingEnabled,
  isProfilingEnabled,
  getLastFrameProfile,
  getFrameHistory,
  startSpikeCapture,
  isSpikeCaptureActive,
} from './profile';
export type {
  LoopPhase,
  ComponentTypeTiming,
  ComponentInstanceTiming,
  FrameProfile,
  SpikeCaptureResult,
} from './profile';
