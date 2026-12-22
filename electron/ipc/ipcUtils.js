/**
 * IPC Utility functions for robust handler lifecycle management.
 */
import electronPkg from 'electron';
import { logger } from '../logger.js';
const { ipcMain } = electronPkg;

// ── Node Task Registry ──────────────────────────────────────────────────────
// WebContents -> Map<nodeId, Map<AbortController, { registeredAt, channel }>>.
// Node IDs are unique only inside one canvas. Keep ordinary cancellation local
// to its sender.
const nodeTasks = new Map();
// File exports/imports can own durable transactions without a canvas node id.
// Track every invoke by sender as well, so cancellation can wait for them to
// settle. Diagnostics keep using the node-only map.
const senderTasks = new Map();
// Startup can dispatch dozens of invokes against one WebContents before any
// settles. Share its lifecycle subscriptions instead of adding four listeners
// per invoke; controllers still cancel independently.
const senderLifecycleSubscriptions = new WeakMap();
const taskRegistrySenders = new WeakSet();
// Aborted controllers remain registered until their handleSafe `finally` runs.
// That makes repeated acknowledged cancellation join the same cleanup barrier
// instead of falsely reporting success merely because an earlier raw abort
// removed the registry row first.
const nodeTaskSettlements = new WeakMap();

function ensureSenderRegistryCleanup(sender) {
  if (!sender || taskRegistrySenders.has(sender)) return;
  taskRegistrySenders.add(sender);
  sender.once('destroyed', () => {
    for (const ac of senderTasks.get(sender)?.keys() || []) {
      if (!ac.signal.aborted) ac.abort(Object.assign(new Error('Sender destroyed'), { code: 'IPC_SENDER_DESTROYED' }));
    }
    // A handler is expected to settle cooperatively, but a broken dependency
    // can ignore AbortSignal forever. Do not retain the destroyed WebContents
    // in diagnostics/registry state while waiting for that detached promise.
    nodeTasks.delete(sender);
    senderTasks.delete(sender);
  });
}

function senderTaskMap(sender, create = false) {
  let tasks = nodeTasks.get(sender);
  if (!tasks && create) {
    tasks = new Map();
    nodeTasks.set(sender, tasks);
  }
  return tasks;
}

/**
 * Register an AbortController for a specific node.
 * Allows cancelling background tasks (e.g. search, analysis) when the node is deleted.
 */
function registerNodeTask(sender, nodeId, ac, channel) {
  if (!sender || !nodeId) return;
  ensureSenderRegistryCleanup(sender);
  const tasks = senderTaskMap(sender, true);
  if (!tasks.has(nodeId)) {
    tasks.set(nodeId, new Map());
  }
  tasks.get(nodeId).set(ac, {
    registeredAt: Date.now(),
    channel: channel || null,
  });
  // Name the channel. Every invoke registers its own AbortController, so two
  // registrations for one node a millisecond apart are ordinarily two
  // concurrent operations and nothing is overwritten — but without the
  // channel the line cannot be told apart from the same channel being
  // dispatched twice, which would be a renderer-side duplicate. A reader of
  // the bug report had to correlate against source to reach "benign".
  logger.info(`[IPC] Registered task for sender ${sender.id ?? '?'} node ${nodeId} channel ${channel || '?'}`);
}

/**
 * Unregister an AbortController when a task completes.
 */
function unregisterNodeTask(sender, nodeId, ac) {
  const tasks = senderTaskMap(sender);
  const set = tasks?.get(nodeId);
  if (set) {
    set.delete(ac);
    if (set.size === 0) tasks.delete(nodeId);
    if (tasks.size === 0) nodeTasks.delete(sender);
  }
}

function registerSenderTask(sender, ac, { channel, nodeId }) {
  ensureSenderRegistryCleanup(sender);
  let tasks = senderTasks.get(sender);
  if (!tasks) { tasks = new Map(); senderTasks.set(sender, tasks); }
  let resolveSettled;
  const settled = new Promise(resolve => { resolveSettled = resolve; });
  nodeTaskSettlements.set(ac, { settled, resolveSettled });
  tasks.set(ac, { channel, nodeId: nodeId || null });
}

function unregisterSenderTask(sender, ac) {
  const tasks = senderTasks.get(sender);
  tasks?.delete(ac);
  if (tasks?.size === 0) senderTasks.delete(sender);
  nodeTaskSettlements.get(ac)?.resolveSettled?.();
  nodeTaskSettlements.delete(ac);
}

/**
 * The cancellation sentinel every node-scoped abort carries. The MESSAGE is
 * load-bearing — `jobs.js` keys its "intentional abandonment, drop this run's
 * recovery sidecars" branch on `reason.message === 'Node deleted'`, and the IPC
 * layer forwards it verbatim as the caller-visible error — so it must not
 * change. The NAME is what identifies this as a cancellation to generic
 * abort-aware code (`fetch` rejects with this exact object, and a bare `Error`
 * made a user's Stop read as a network failure in `safeApiFetch`).
 */
export function cancellationError(message, cause = null) {
  const error = Object.assign(new Error(message), { name: 'AbortError' });
  // A bounded, renderer-supplied label for WHY this was cancelled. The message
  // cannot carry it (control flow and IPC contracts key on the message), so
  // diagnostics read this instead of guessing from the sentinel.
  const label = String(cause || '').trim().toLowerCase().slice(0, 40);
  if (/^[a-z][a-z0-9-]*$/.test(label)) error.cancelCause = label;
  return error;
}

export function nodeCancellationError(cause = null) {
  return cancellationError('Node deleted', cause);
}

/** This sender's tasks for a node; with no sender, every sender's. */
function nodeTaskCancellationEntries(nodeId, sender) {
  const entries = [];
  for (const [owner, tasks] of nodeTasks) {
    if (sender && owner !== sender) continue;
    for (const [controller, meta] of tasks.get(nodeId) || []) entries.push({ owner, controller, meta });
  }
  return entries;
}

function abortNodeTaskEntries(nodeId, entries, reason) {
  const counts = new Map();
  for (const { owner } of entries) counts.set(owner, (counts.get(owner) || 0) + 1);
  for (const [owner, count] of counts) logger.info(`[IPC] Aborting ${count} tasks for sender ${owner?.id ?? '?'} node ${nodeId}`);
  for (const { controller } of entries) controller.abort(reason);
}

/** Cancel a node's work. */
export function abortNodeTasks(nodeId, sender = null, reason = nodeCancellationError()) {
  abortNodeTaskEntries(nodeId, nodeTaskCancellationEntries(nodeId, sender), reason);
}

/**
 * Abort node-scoped handlers and wait until their `handleSafe` finally blocks
 * have run. The bounded wait reports failure while a non-cooperative handler is
 * still draining.
 */
export async function abortNodeTasksAndWait(
  nodeId,
  sender,
  reason = nodeCancellationError(),
  timeoutMs = 30_000,
) {
  const entries = nodeTaskCancellationEntries(nodeId, sender);
  const controllers = entries.map(({ controller }) => controller);
  const settlements = controllers
    .map(controller => nodeTaskSettlements.get(controller)?.settled)
    .filter(Boolean);
  abortNodeTaskEntries(nodeId, entries, reason);
  if (settlements.length === 0) {
    return { abortedCount: controllers.length, settled: true };
  }

  let timeoutId = null;
  const timeout = new Promise(resolve => {
    timeoutId = setTimeout(() => resolve(false), Math.max(1, Number(timeoutMs) || 30_000));
  });
  const settled = await Promise.race([
    Promise.allSettled(settlements).then(() => true),
    timeout,
  ]);
  if (timeoutId) clearTimeout(timeoutId);
  return { abortedCount: controllers.length, settled };
}

/**
 * Returns a snapshot of every node currently holding active IPC tasks.
 * Used by the bug-report generator so "I clicked Cancel but the pipeline
 * kept running" reports immediately reveal whether the cancel call actually
 * cleared the tasks or never fired at all.
 */
export function snapshotActiveNodeTasks(senderId = null) {
  const out = [];
  const now = Date.now();
  for (const [sender, tasks] of nodeTasks.entries()) {
    if (senderId != null && sender?.id !== senderId) continue;
    for (const [nodeId, set] of tasks.entries()) {
      let oldestRegisteredAt = now;
      const channels = new Set();
      for (const meta of set.values()) {
        if (meta.registeredAt < oldestRegisteredAt) oldestRegisteredAt = meta.registeredAt;
        if (meta.channel) channels.add(meta.channel);
      }
      out.push({
        senderId: sender?.id ?? null,
        nodeId,
        taskCount: set.size,
        oldestAgeMs: now - oldestRegisteredAt,
        channels: [...channels],
      });
    }
  }
  return out;
}

/** Subscribe active invokes through one set of listeners per WebContents. */
function subscribeSenderLifecycle(sender, ac) {
  let subscription = senderLifecycleSubscriptions.get(sender);
  if (subscription) {
    subscription.controllers.add(ac);
    return subscription;
  }
  const controllers = new Set([ac]);
  const abortAll = (message, code) => {
    for (const controller of [...controllers]) controller.abort(Object.assign(new Error(message), { code }));
  };
  const onSenderDestroyed = () => abortAll('Sender destroyed', 'IPC_SENDER_DESTROYED');
  const onRendererGone = () => abortAll('Renderer stopped', 'IPC_RENDERER_STOPPED');
  // A main-frame navigation loses the invoke's continuation.
  const onMainFrameNavigation = (_event, _url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return;
    abortAll('Renderer navigated', 'IPC_RENDERER_NAVIGATED');
  };

  subscription = {
    controllers,
    detach: () => {
      sender.removeListener?.('destroyed', onSenderDestroyed);
      sender.removeListener?.('render-process-gone', onRendererGone);
      sender.removeListener?.('did-start-navigation', onMainFrameNavigation);
    },
  };
  senderLifecycleSubscriptions.set(sender, subscription);
  sender.once('destroyed', onSenderDestroyed);
  sender.on?.('render-process-gone', onRendererGone);
  sender.on?.('did-start-navigation', onMainFrameNavigation);
  return subscription;
}

/**
 * Creates an AbortController tied to the IPC event sender's lifecycle.
 * If the sender window is destroyed (e.g., closed by the user), the signal aborts.
 * Optionally aborts after a timeout.
 *
 * @param {Electron.IpcMainInvokeEvent} event - The IPC event
 * @param {number} timeoutMs - Optional timeout in milliseconds
 * @returns {{ ac: AbortController, signal: AbortSignal, cleanup: Function }}
 */
function createSenderAbortController(event, timeoutMs = 0) {
  const ac = new AbortController();
  const subscription = subscribeSenderLifecycle(event.sender, ac);

  let timeoutId = null;
  if (timeoutMs > 0) {
    timeoutId = setTimeout(() => ac.abort(Object.assign(new Error('Timeout'), { code: 'IPC_REQUEST_TIMEOUT' })), timeoutMs);
  }

  return {
    ac,
    signal: ac.signal,
    cleanup: () => {
      if (timeoutId) clearTimeout(timeoutId);
      subscription.controllers.delete(ac);
      if (subscription.controllers.size === 0) {
        subscription.detach();
        senderLifecycleSubscriptions.delete(event.sender);
      }
    }
  };
}

/**
 * Return the cancellation reason without relying on the error a downstream
 * operation happened to throw. Fetch and browser libraries often replace an
 * AbortController's reason with a generic AbortError.
 */
function abortErrorMessage(signal, fallbackError) {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.message) return reason.message;
  if (typeof reason === 'string' && reason) return reason;
  if (fallbackError?.message) return fallbackError.message;
  return 'Operation cancelled';
}

/** Preserve only compact primitive error identifiers across the IPC boundary. */
function ipcErrorCode(error) {
  const value = error?.code;
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const normalized = String(value).trim();
  return normalized ? normalized.slice(0, 128) : undefined;
}

/** Preserve a compact capability identifier when an IPC route is unsupported. */
function ipcErrorCapability(error) {
  const value = error?.capability;
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized ? normalized.slice(0, 128) : undefined;
}

/**
 * Report-safe top frames of a thrown error. A bare `error.message` such as
 * "Cannot read properties of undefined (reading 'length')" names no code, so a
 * bug report could not locate the throw. Bug-report redaction blanks everything
 * from an absolute path to the end of its line, which would erase the
 * file:line:col, so reduce each frame to its basename here. Frames are joined
 * on one line because the report renders each log entry as a single line.
 */
function compactErrorStack(error, maxFrames = 6) {
  const stack = typeof error?.stack === 'string' ? error.stack : '';
  const frames = stack.split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('at '))
    .slice(0, maxFrames)
    // The directory part may contain spaces ("My Apps", "Application Support"),
    // so it cannot be matched as a non-space run: that left a stray path prefix
    // that the report's path redactor then swallowed together with the whole
    // rest of the line, reducing every frame to `at <local-path>`.
    .map(frame => frame.replace(/(^at (?:async )?|\()(?:file:\/\/)?[^()]*[\\/]([^\\/():]+:\d+(?::\d+)?)(?=\)?$)/, '$1$2'));
  return frames.join(' ← ');
}

/**
 * Wraps an IPC handler with standardized error handling, lifecycle-aware abort signaling,
 * and standard `{ success, data, error }` return payloads.
 *
 * @param {string} channel - The IPC channel name
 * @param {Function} handler - Async function taking (event, args, signal)
 * @param {number|object} timeoutOrOptions - Optional timeout, or lifecycle hooks.
 * Set `validateArgs(args, event)` for a synchronous route-specific boundary
 * check. It runs before `args.nodeId` is read, registered, or logged, making
 * it safe for routes whose node ID grammar is stricter than the generic task
 * registry. Throws use the normal IPC error payload and cleanup path. Do not
 * return a Promise: registration must not begin until validation has settled.
 */
export function handleSafe(channel, handler, timeoutOrOptions = 0) {
  const options = timeoutOrOptions && typeof timeoutOrOptions === 'object'
    ? timeoutOrOptions
    : {};
  const timeoutMs = Number.isFinite(timeoutOrOptions) ? timeoutOrOptions : 0;
  ipcMain.handle(channel, async (event, args) => {
    const { ac, signal, cleanup } = createSenderAbortController(event, timeoutMs);
    let nodeId = null;
    let senderTaskRegistered = false;

    try {
      // This must stay ahead of every `args.nodeId` read. Node IDs feed the
      // task registry and its diagnostic logging, so route-owned validation
      // belongs at this generic lifecycle boundary rather than only inside a
      // route handler (which runs after registration).
      if (typeof options.validateArgs === 'function') {
        const validationResult = options.validateArgs(args, event);
        if (validationResult && typeof validationResult.then === 'function') {
          throw new TypeError('IPC argument validation must be synchronous.');
        }
      }

      nodeId = args?.nodeId;
      registerSenderTask(event.sender, ac, { channel, nodeId });
      senderTaskRegistered = true;
      if (nodeId) registerNodeTask(event.sender, nodeId, ac, channel);

      if (signal.aborted) throw signal.reason || nodeCancellationError();
      const result = await handler(event, args, signal);

      // Guard: Window may have been closed during await
      if (event.sender.isDestroyed()) return { success: false, error: 'Window closed', errorCode: ipcErrorCode(signal.reason) || 'IPC_SENDER_DESTROYED' };
      // A cooperative handler may finish just after its cancellation signal
      // fired. Do not report that detached work as successful.
      if (signal.aborted) return { success: false, error: abortErrorMessage(signal), errorCode: ipcErrorCode(signal.reason) };

      return { success: true, ...result };
    } catch (e) {
      if (signal.aborted) {
        return { success: false, error: abortErrorMessage(signal, e), errorCode: ipcErrorCode(signal.reason) };
      }
      const failureStack = compactErrorStack(e);
      logger.error(`[${channel}] failed:`, e?.message || String(e), ...(failureStack ? [`stack: ${failureStack}`] : []));
      return {
        success: false,
        error: e?.message || String(e),
        errorCode: ipcErrorCode(e),
        capability: ipcErrorCapability(e),
        isRateLimit: e?.isRateLimit,
        provider: e?.provider
      };
    } finally {
      if (nodeId) unregisterNodeTask(event.sender, nodeId, ac);
      try { cleanup(); }
      finally { if (senderTaskRegistered) unregisterSenderTask(event.sender, ac); }
    }
  });
}
