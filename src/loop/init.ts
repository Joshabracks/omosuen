/**
 * Progressive Initialization System
 *
 * Manages time-limited component initialization to prevent frame drops
 * during scene loading. Initialization is spread across multiple frames
 * if necessary to maintain target frame rate.
 */

import { ComponentData } from '../component';
import type { NexusT } from '../component/nexus/data';
import { MethodRegistry } from '../component/registry';
import { sameComponent } from '../component/component-lookup-registry';

/**
 * One queued initialization. `ref` is the component itself when the caller
 * had it in hand (`queueInitComponent`, which is how the engine queues), and
 * null for an entry queued by id alone (`queueInit`), which has to be looked
 * up in the scene.
 */
interface InitEntry {
  id: number;
  ref: ComponentData | null;
}

/**
 * Queue of components awaiting initialization.
 * Components are initialized in FIFO order.
 */
const INIT_QUEUE: InitEntry[] = [];

/**
 * Index of the next entry to initialize. The queue is consumed by advancing
 * this, not by `shift()`: shifting moves every remaining entry, which on a
 * queue of a hundred thousand components cost more than the inits themselves.
 * Everything before it is spent; `pendingCount` is what is left.
 */
let INIT_HEAD = 0;

function pendingCount(): number {
  return INIT_QUEUE.length - INIT_HEAD;
}

/** Empties the queue. */
function emptyQueue(): void {
  INIT_QUEUE.length = 0;
  INIT_HEAD = 0;
}

/**
 * Total number of components to initialize in the current cycle.
 * Set to -1 when idle (no initialization in progress).
 */
let INIT_QUEUE_LENGTH = -1;

/**
 * Flag indicating whether initialization is currently in progress.
 * When true, only components with loader=true will be updated.
 */
let INITIALIZATION_IN_PROGRESS = false;

/**
 * "Queue is sorted" flag. The queue is sorted ONCE per cycle (again only when
 * new items are queued mid-cycle), instead of re-sorting every frame.
 */
let QUEUE_SORTED = false;

/**
 * The component whose init is currently running (or paused mid-progressive-init),
 * exposed via getInitializingComponent() so a loading UI can show what's loading.
 */
let CURRENT_INIT: ComponentData | null = null;

/**
 * Active progressive-init generator, persisted across frames so a heavy init can
 * be advanced in per-frame slices (resumed where it left off) instead of blocking
 * the game loop for its full duration.
 */
let ACTIVE_GEN: AsyncGenerator<void> | null = null;

/**
 * id → resolver for the awaitable `component.ready` promise (see
 * attachReady/markInitialized). Keyed by id (not the component object) so it
 * works across the raw/proxy identity split — newComponent holds the raw
 * object while the scheduler holds the proxy.
 */
const READY_RESOLVERS = new Map<number, (ready: boolean) => void>();

/**
 * Attaches an awaitable `ready` promise that resolves true when the component's
 * init completes. Called by newComponent so the promise exists before init runs
 * (init is queued and runs frame-budgeted on a later frame).
 */
export function attachReady(component: ComponentData): void {
  if (component.id === undefined || component._initialized) return;
  component.ready = new Promise<boolean>((resolve) => {
    READY_RESOLVERS.set(component.id!, resolve);
  });
}

/** Sets _initialized and resolves the component's ready promise (if any). */
function markInitialized(component: ComponentData): void {
  component._initialized = true;
  if (component.id === undefined) return;
  const resolve = READY_RESOLVERS.get(component.id);
  if (resolve) {
    resolve(true);
    READY_RESOLVERS.delete(component.id);
  }
}

/**
 * Indexes every component in the scene tree by id (single O(scene) walk), so the
 * init cycle can resolve queued ids in O(1) instead of recursive getComponentById.
 */
function indexScene(n: NexusT, map: Map<number, ComponentData>): void {
  if (n.id !== undefined) map.set(n.id, n);
  for (let i = 0; i < n.components.length; i++) {
    const c = n.components[i];
    if (c.id !== undefined) map.set(c.id, c);
    if (c.type === 'nexus') {
      indexScene(c as NexusT, map);
    }
  }
}

/**
 * Adds a component ID to the initialization queue.
 *
 * This function is called automatically by newComponent() when a
 * component is created. Components are initialized at the start of
 * the next frame.
 *
 * @param id - The ID of the component to initialize
 *
 * @example
 * ```typescript
 * const component = await newComponent("sprite", { name: "Player" });
 * // Component is automatically queued for init
 * ```
 */
export function queueInit(id: number): void {
  INIT_QUEUE.push({ id, ref: null });
  // Force a re-sort on the next processInitQueue (handles components
  // created mid-cycle by another component's init()).
  QUEUE_SORTED = false;
}

/**
 * Adds a component to the initialization queue by reference.
 *
 * Preferred over `queueInit(id)`: an id has to be found in the scene again,
 * and finding it meant indexing the whole tree on every frame in which
 * anything had been created -- a full walk per frame for a game that spawns
 * steadily. Pass the Proxy (what `newComponent` returns), since that is what
 * the component's `init` receives.
 *
 * @param component - The component to initialize
 */
export function queueInitComponent(component: ComponentData): void {
  if (component.id === undefined) return;
  INIT_QUEUE.push({ id: component.id, ref: component });
  QUEUE_SORTED = false;
}

/**
 * Whether `component` is in the tree under `scene`, by walking its `parent`
 * links. What the id lookup used to establish as a side effect: a component
 * that is not in the active scene is not initialized.
 */
function isInScene(component: ComponentData, scene: NexusT): boolean {
  let current: ComponentData | null = component;
  while (current) {
    if (sameComponent(current, scene)) return true;
    current = current.parent;
  }
  return false;
}

/**
 * Processes the initialization queue with time-limited execution.
 *
 * This function is called automatically at the start of each frame.
 * It initializes as many components as possible within the target
 * frame time budget. If the budget is exceeded, initialization
 * continues in the next frame.
 *
 * Algorithm:
 * 1. If starting a new cycle, record total queue length
 * 2. Record start time
 * 3. Process components from queue until:
 *    - Queue is empty (all done), OR
 *    - Time budget exceeded (continue next frame)
 * 4. Set INITIALIZATION_IN_PROGRESS flag accordingly
 *
 * Performance: O(n) where n is number of components initialized
 * per frame. Time-limited to maintain target FPS.
 *
 * @param scene - The active scene to search for components
 * @param targetFrameTime - Target frame time in milliseconds (e.g., 16.67 for 60fps)
 *
 * @example
 * ```typescript
 * // Called automatically by game loop
 * processInitQueue(activeScene, 16.67);
 * ```
 */
export async function processInitQueue(
  scene: NexusT,
  targetFrameTime: number,
): Promise<void> {
  // Start new init cycle
  if (INIT_QUEUE_LENGTH === -1 && pendingCount() > 0) {
    INIT_QUEUE_LENGTH = pendingCount();
  }

  const deadline = performance.now() + targetFrameTime;

  // Resume a progressive init that paused on a previous frame.
  if (ACTIVE_GEN) {
    let done: boolean;
    try {
      done = await pumpGenerator(ACTIVE_GEN, deadline);
    } catch (error) {
      resetInitState();
      throw error;
    }
    if (!done) {
      INITIALIZATION_IN_PROGRESS = true;
      return; // still initializing — continue next frame
    }
    if (CURRENT_INIT) markInitialized(CURRENT_INIT);
    ACTIVE_GEN = null;
    CURRENT_INIT = null;
  }

  // Nothing to initialize
  if (pendingCount() === 0) {
    emptyQueue();
    resetInitState();
    return;
  }

  // Budget already spent this frame (e.g. by the resumed generator) — yield.
  if (performance.now() >= deadline) {
    INITIALIZATION_IN_PROGRESS = true;
    return;
  }

  // Sort ONCE per cycle (again only when items are queued mid-cycle, flagged
  // by queueInit*). Entries queued by reference need no lookup at all. Only
  // entries queued by bare id are resolved, through one index of the scene --
  // built only if there are any, so the usual frame walks nothing here.
  if (!QUEUE_SORTED) {
    // Drop the spent entries first, so the sort sees only what is pending.
    if (INIT_HEAD > 0) {
      INIT_QUEUE.splice(0, INIT_HEAD);
      INIT_HEAD = 0;
    }
    let idx: Map<number, ComponentData> | null = null;
    for (let i = 0; i < INIT_QUEUE.length; i++) {
      const entry = INIT_QUEUE[i];
      if (entry.ref !== null) continue;
      if (idx === null) {
        idx = new Map<number, ComponentData>();
        indexScene(scene, idx);
      }
      entry.ref = idx.get(entry.id) ?? null;
    }
    INIT_QUEUE.sort(
      (a, b) => (a.ref?._initDefer || 0) - (b.ref?._initDefer || 0),
    );
    QUEUE_SORTED = true;
  }

  while (pendingCount() > 0) {
    const entry = INIT_QUEUE[INIT_HEAD++];
    const id = entry.id;
    // A referenced component still has to be in the active scene, as the id
    // lookup it replaces required. An unresolved id gets one more search: it
    // may have been attached since the queue was sorted.
    const component: ComponentData | null =
      entry.ref !== null
        ? isInScene(entry.ref, scene)
          ? entry.ref
          : null
        : scene.getComponentById(id, true);

    if (!component) {
      console.warn(`[INIT] Component ID ${id} not found in scene`);
      continue;
    }

    // Skip if already initialized, or disposed while it waited. A disposed
    // component keeps its `parent` link, so the in-scene check above cannot
    // tell on its own (the id lookup simply never found it).
    if (component._initialized || component._disposed) {
      continue;
    }

    const method = MethodRegistry[component.type];
    CURRENT_INIT = component;

    if (
      method.initProgressive &&
      typeof method.initProgressive === 'function'
    ) {
      // Resumable init: drive the generator within the frame budget. If it
      // doesn't finish this frame, it's persisted in ACTIVE_GEN and resumed
      // next frame (the loop keeps rendering in between).

      const gen: AsyncGenerator<void> = method.initProgressive(component);
      ACTIVE_GEN = gen;
      let done: boolean;
      try {
        done = await pumpGenerator(gen, deadline);
      } catch (error) {
        resetInitState();
        throw error;
      }
      if (!done) {
        INITIALIZATION_IN_PROGRESS = true;
        return; // paused — resume next frame
      }
      markInitialized(component);
      ACTIVE_GEN = null;
      CURRENT_INIT = null;
    } else {
      // Call init if it exists (async)
      if (method.init && typeof method.init === 'function') {
        await method.init(component);
      }

      // Call instance-specific init override if set
      if (component.initOverride) {
        const overrideMethod = method[component.initOverride];
        if (overrideMethod && typeof overrideMethod === 'function') {
          await overrideMethod(component);
        } else {
          console.warn(
            `[INIT] Custom init method '${component.initOverride}' not found for component '${component.name}'`,
          );
        }
      }

      markInitialized(component);
      CURRENT_INIT = null;
    }

    // Check time budget
    if (performance.now() >= deadline) {
      INITIALIZATION_IN_PROGRESS = true;
      return; // Exit early, continue next frame
    }
  }

  // All done
  emptyQueue();
  resetInitState();
}

/**
 * Advances a progressive-init generator until it completes or the per-frame
 * deadline is reached. Always runs at least one step so progress is guaranteed.
 * Returns true when the generator is done.
 */
async function pumpGenerator(
  gen: AsyncGenerator<void>,
  deadline: number,
): Promise<boolean> {
  for (;;) {
    const res = await gen.next();
    if (res.done) return true;
    if (performance.now() >= deadline) return false;
  }
}

/** Resets the scheduler to idle (no cycle in progress). */
function resetInitState(): void {
  INITIALIZATION_IN_PROGRESS = false;
  INIT_QUEUE_LENGTH = -1;
  QUEUE_SORTED = false;
  ACTIVE_GEN = null;
  CURRENT_INIT = null;
}

/**
 * Checks if progressive initialization is currently in progress.
 *
 * When initialization is in progress, only components with loader=true
 * will be updated, allowing loading screens and progress indicators to
 * function during large scene loads.
 *
 * @returns True if initialization is in progress, false otherwise
 *
 * @example
 * ```typescript
 * if (isInitializing()) {
 *   // Only update loader components
 *   if (component.loader) {
 *     updateLoadingBar();
 *   }
 * }
 * ```
 */
export function isInitializing(): boolean {
  return INITIALIZATION_IN_PROGRESS;
}

/**
 * Returns the component currently being initialized (running, or paused
 * mid-progressive-init), or null when idle. Lets a loading UI show what's
 * loading, e.g. `Omosuen.getInitializingComponent()?.name`.
 */
export function getInitializingComponent(): ComponentData | null {
  return CURRENT_INIT;
}

/**
 * Clears the initialization queue without processing.
 *
 * This is primarily used for testing or when resetting the game state.
 *
 * @example
 * ```typescript
 * clearInitQueue();
 * ```
 */
export function clearInitQueue(): void {
  emptyQueue();
  INIT_QUEUE_LENGTH = -1;
  INITIALIZATION_IN_PROGRESS = false;
  READY_RESOLVERS.clear();
}

/**
 * Gets the current size of the initialization queue.
 *
 * Useful for debugging and monitoring initialization progress.
 *
 * @returns The number of components waiting for initialization
 *
 * @example
 * ```typescript
 * const pending = getInitQueueSize();
 * console.log(`${pending} components pending initialization`);
 * ```
 */
export function getInitQueueSize(): number {
  return pendingCount();
}

/**
 * Gets the total number of components to initialize in the current cycle.
 *
 * Returns -1 if no initialization cycle is active.
 *
 * @returns Total components in current init cycle, or -1 if idle
 *
 * @example
 * ```typescript
 * const total = getInitQueueLength();
 * const remaining = getInitQueueSize();
 * const progress = (total - remaining) / total;
 * ```
 */
export function getInitQueueLength(): number {
  return INIT_QUEUE_LENGTH;
}
