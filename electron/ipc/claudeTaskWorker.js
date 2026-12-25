// What the panels see of Claude work, and the one control over it: status and live
// activity, pause holds, "resume now" after a usage limit, and the signed-in accounts.
// The calls themselves are made by interviewClaudeTransport.js, which reports here
// through claudeTaskActivity.js and claudePause.js.
import { logger } from '../logger.js';
import {
  addClaudeAccount, cancelClaudeAccountLogin, listClaudeAccounts, listClaudeAccountsCached,
  subscribeClaudeAccounts,
} from './claudeAccounts.js';
import { claudeUsageLimit, clearClaudeUsageLimit, drainClaudeCalls, heldClaudeKeys, holdClaude, isClaudeHeld, isClaudePauseKey, recheckClaudeUsageAfterAccountChange, releaseClaude, subscribeClaudeHolds } from './claudePause.js';
import { standaloneClaudeActivity, subscribeStandaloneClaudeActivity } from './claudeTaskActivity.js';
import { configureAiRecording } from './aiReplaySamples.js';
import { parallelBlocked, parallelSearchNotice, resetParallelLimit } from './parallelSearch.js';

const ACTIVITY_NOTIFY_MS = 500;

export const CLAUDE_TASK_STATUS_CHANNEL = 'get-claude-task-status';
const CLAUDE_TASK_ACTIVITY_CHANNEL = 'get-claude-task-activity';
const CLAUDE_TASK_ACTIVITY_EVENT = 'claude-task:activity';

let current = null;

/** What the dock may show: only that web search needs attention, and whether it is paused so Resume can help. Waits show through the activity feed. */
export function claudeTaskWorkerStatus() {
  const searchNotice = parallelSearchNotice();
  return Object.freeze({ paused: false, pauseCode: null, ...(searchNotice ? { searchNotice } : {}), ...(parallelBlocked() ? { searchPaused: true } : {}) });
}

/** Let the renderer ask whether AI work is paused. */
export function registerClaudeTaskStatusHandler({ ipcMain, status = claudeTaskWorkerStatus } = {}) {
  ipcMain.removeHandler?.(CLAUDE_TASK_STATUS_CHANNEL);
  ipcMain.handle(CLAUDE_TASK_STATUS_CHANNEL, () => status());
}

/** The dock's live steps for every Claude call, with what is held or limited. */
export function claudeTaskWorkerActivity() {
  return {
    ...standaloneClaudeActivity.snapshot(),
    held: heldClaudeKeys(),
    usageLimit: claudeUsageLimit(),
    // Cached only: an activity push must never wait on the CLI.
    claudeAccounts: listClaudeAccountsCached(),
  };
}

/** Push the current activity again, e.g. after the system wakes from sleep. */
export function wakeClaudeTaskWorker() { current?.broadcast(); }

/** Hold, release and drain every Claude call, from the panel's one control. */
export function registerClaudePauseHandlers({ ipcMain } = {}) {
  const handlers = {
    'claude-pause:hold': ({ key }) => { holdClaude(key); return { held: isClaudeHeld(key) }; },
    'claude-pause:release': ({ key }) => { releaseClaude(key); return { held: false }; },
    // Resolves once no call for this key is still running, its answer saved.
    'claude-pause:drain': async ({ key }) => {
      await drainClaudeCalls(key);
      return { drained: true };
    },
  };
  // Try now instead of waiting for the reset. A limit that still stands simply reports itself again.
  ipcMain.removeHandler?.('claude-usage:resume-now');
  ipcMain.handle('claude-usage:resume-now', () => {
    clearClaudeUsageLimit('resume-now');
    // Resume also forgets both Parallel limits and a rejected key, so the next research tries at once, free first.
    resetParallelLimit();
    return { resumed: true };
  });
  // Signed-in Claude accounts: each one is its own CLAUDE_CONFIG_DIR.
  const accountHandlers = {
    'claude-accounts:add': () => addClaudeAccount(),
    'claude-accounts:cancel-login': () => cancelClaudeAccountLogin(),
  };
  for (const [channel, handler] of Object.entries(accountHandlers)) {
    ipcMain.removeHandler?.(channel);
    ipcMain.handle(channel, (_event, args) => handler(args ?? {}));
  }
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.removeHandler?.(channel);
    ipcMain.handle(channel, (_event, args) => (isClaudePauseKey(args?.key) ? handler(args) : { error: 'Unknown pause key.' }));
  }
}

export function registerClaudeTaskActivityHandler({ ipcMain, activity = claudeTaskWorkerActivity } = {}) {
  ipcMain.removeHandler?.(CLAUDE_TASK_ACTIVITY_CHANNEL);
  ipcMain.handle(CLAUDE_TASK_ACTIVITY_CHANNEL, () => activity());
}

/** Start reporting this process's Claude work to its windows. */
export function startClaudeTaskWorker({ userData, getAllWindows = () => [] } = {}) {
  // Where the transport's replay samples and usage rows are written.
  configureAiRecording({ userData });
  const broadcast = () => {
    const snapshot = claudeTaskWorkerActivity();
    for (const win of getAllWindows() || []) {
      try {
        if (!win || win.isDestroyed?.()) continue;
        const contents = win.webContents;
        if (!contents || contents.isDestroyed?.()) continue;
        contents.send(CLAUDE_TASK_ACTIVITY_EVENT, snapshot);
      } catch { /* a closing window cannot fail a call */ }
    }
  };
  // Streamed deltas arrive many times a second; the dock needs at most two a second.
  let timer = null;
  const scheduleBroadcast = () => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; broadcast(); }, ACTIVITY_NOTIFY_MS);
    timer.unref?.();
  };
  const unsubscribers = [
    subscribeStandaloneClaudeActivity(scheduleBroadcast),
    subscribeClaudeHolds(scheduleBroadcast),
    // A switched or limited account changes the dock and the pause notice alike.
    subscribeClaudeAccounts(() => {
      // An account with usage (just added, say) ends a pause without waiting for the reset.
      recheckClaudeUsageAfterAccountChange();
      scheduleBroadcast();
    }),
  ];
  // Learn each account's email and sign-in once, so a later pause notice can name it.
  void listClaudeAccounts().catch(() => {});
  const worker = Object.freeze({
    broadcast,
    stop() {
      for (const unsubscribe of unsubscribers) unsubscribe();
      if (timer) clearTimeout(timer);
      timer = null;
      if (current === worker) current = null;
    },
  });
  current = worker;
  logger.info('[Claude tasks] Worker started.');
  return worker;
}
