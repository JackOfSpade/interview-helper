import assert from 'node:assert/strict';
import { describeClaudeSdkMessage } from '../../electron/ipc/claudeTaskActivity.js';
import { clearClaudeUsageLimit, claudeUsageLimit, claudeUsageWaitMs, drainClaudeCalls, holdClaude, trackClaudeCall, releaseClaude, reportClaudeUsageLimit, recheckClaudeUsageAfterAccountChange, setClaudeAccountLayerForTest, waitForClaudeRelease, waitForClaudeUsage } from '../../electron/ipc/claudePause.js';
import { createClaudeTaskActivity } from '../../electron/ipc/claudeTaskActivity.js';
import { registerClaudePauseHandlers, startClaudeTaskWorker, wakeClaudeTaskWorker } from '../../electron/ipc/claudeTaskWorker.js';
import { CLAUDE_STALE_AFTER_MS, claudeProgressTimeLines, deriveClaudeTaskProgress } from '../../src/utils/claudeJobProgress.js';
import { normalizeClaudeTaskActivity } from '../../src/utils/claudeTaskActivityStore.js';
import { claudeUsageLimitNotice } from '../../src/utils/claudeTaskPause.js';
import { __resetClaudePauseFlowsForTests, getClaudePauseFlow, resumeClaude, startClaudePause } from '../../src/utils/claudePauseFlow.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 20; i += 1) await tick(); };
const stream = event => ({ type: 'stream_event', event });
export default [
  {
    name: 'claude task activity: SDK messages describe each kind of activity',
    run() {
      assert.deepEqual(describeClaudeSdkMessage({ type: 'system', subtype: 'init' }), { kind: 'started' });
      assert.deepEqual(describeClaudeSdkMessage(stream({ type: 'message_start' })), { kind: 'request' });
      assert.deepEqual(describeClaudeSdkMessage(stream({ type: 'content_block_start', content_block: { type: 'thinking' } })), { kind: 'thinking' });
      assert.deepEqual(describeClaudeSdkMessage(stream({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'abc' } })), { kind: 'thinking' });
      assert.deepEqual(describeClaudeSdkMessage(stream({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } })), { kind: 'writing' });
      assert.deepEqual(describeClaudeSdkMessage({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true }] } }), { kind: 'tool-result', isError: true });
      assert.deepEqual(describeClaudeSdkMessage({ type: 'tool_progress', tool_name: 'WebFetch', elapsed_time_seconds: 9 }), { kind: 'tool-progress', tool: 'WebFetch', seconds: 9 });
      assert.deepEqual(describeClaudeSdkMessage({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10, retry_delay_ms: 8000, error_status: 529 }),
        { kind: 'api-retry', attempt: 2, maxRetries: 10, delayMs: 8000, status: 529 });
      assert.deepEqual(describeClaudeSdkMessage({ type: 'result' }), { kind: 'finished' });
      assert.deepEqual(describeClaudeSdkMessage({ type: 'assistant', parent_tool_use_id: 'x', message: { content: [{ type: 'tool_use', name: 'WebFetch' }] } }), { kind: 'subagent' });
    },
  },
  {
    name: 'claude task activity: events carry no prompt, thinking or answer text and no URL query',
    run() {
      const secret = 'private-career-text';
      for (const message of [
        stream({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: secret } }),
        stream({ type: 'content_block_delta', delta: { type: 'text_delta', text: secret } }),
        { type: 'assistant', message: { content: [{ type: 'text', text: secret }, { type: 'tool_use', name: 'Bash', input: { command: secret } }] } },
      ]) assert(!JSON.stringify(describeClaudeSdkMessage(message)).includes(secret));
      const fetched = describeClaudeSdkMessage({ type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', name: 'WebFetch', input: { url: 'https://jobs.example.com/apply/1?token=abc#top' } }] } });
      assert.deepEqual(fetched.calls, [{ tool: 'WebFetch', target: 'jobs.example.com/apply/1' }]);
      const parallelFetch = describeClaudeSdkMessage({ type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', name: 'mcp__parallel__web_fetch', input: { urls: ['https://jobs.example.com/apply/2?token=abc'], objective: 'x' } }] } });
      assert.deepEqual(parallelFetch.calls, [{ tool: 'mcp__parallel__web_fetch', target: 'jobs.example.com/apply/2' }], 'the page address loses its query string');
      const parallelSearch = describeClaudeSdkMessage({ type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', name: 'mcp__parallel__web_search', input: { search_queries: ['Acme jobs'] } }] } });
      assert.deepEqual(parallelSearch.calls, [{ tool: 'mcp__parallel__web_search', target: 'Acme jobs' }]);
      const parallelObjective = describeClaudeSdkMessage({ type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', name: 'mcp__parallel__web_search', input: { objective: 'Find the Acme careers page' } }] } });
      assert.deepEqual(parallelObjective.calls, [{ tool: 'mcp__parallel__web_search', target: 'Find the Acme careers page' }]);
      const parallelOther = describeClaudeSdkMessage({ type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', name: 'mcp__parallel__web_decisions', input: { objective: 'x' } }] } });
      assert.deepEqual(parallelOther.calls, [{ tool: 'mcp__parallel__web_decisions', target: null }], 'only the two named web tools label a target');
      const searched = describeClaudeSdkMessage({ type: 'assistant', message: { content: [{ type: 'server_tool_use', name: 'WebSearch', input: { query: 'x'.repeat(500) } }] } });
      assert.equal(searched.calls[0].target.length, 120);
      const unknown = describeClaudeSdkMessage({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Other', input: { query: secret, url: secret } }] } });
      assert.equal(unknown.calls[0].target, null);
      for (const bad of [null, undefined, 42, 'text', [], {}, { type: 'stream_event' }, { type: 'assistant', message: { content: 'nope' } }]) {
        assert.equal(describeClaudeSdkMessage(bad), null);
      }
    },
  },
  {
    name: 'claude task activity: steps change with the phase, not with each streamed delta',
    run() {
      let clock = 100;
      const tracker = createClaudeTaskActivity({ now: () => clock });
      tracker.begin('a', { task: 't', model: 'opus', effort: 'low' });
      for (let i = 0; i < 5; i += 1) { clock += 1; tracker.event('a', { kind: 'thinking' }); }
      for (let i = 0; i < 5; i += 1) tracker.event('a', { kind: 'writing' });
      let task = tracker.snapshot().tasks.a;
      assert.deepEqual(task.steps.map(step => step.label), ['Thinking', 'Writing the answer']);
      assert.equal(task.phase, 'writing');
      for (let i = 0; i < 20; i += 1) tracker.event('a', { kind: 'tool', messageId: `m${i % 3}`, calls: [{ tool: 'WebSearch', target: `q${i}` }] });
      task = tracker.snapshot().tasks.a;
      assert.equal(task.steps.length, 12, 'the step log is bounded');
      assert.equal(task.steps.at(-1).label, 'Searching the web: q19');
      assert.equal(task.toolTurns, 3, 'turns count distinct assistant messages');
      assert.equal('turnIds' in task, false, 'the snapshot crosses IPC as plain data');
      assert.doesNotThrow(() => JSON.stringify(tracker.snapshot()));
    },
  },
  {
    name: 'claude task activity: an undescribed message still proves Claude is alive',
    run() {
      let clock = 100;
      const tracker = createClaudeTaskActivity({ now: () => clock });
      tracker.begin('a', {});
      assert.equal(tracker.snapshot().tasks.a.lastActivityAt, null);
      clock = 500;
      tracker.event('a', null);
      assert.equal(tracker.snapshot().tasks.a.lastActivityAt, 500);
      assert.equal(tracker.snapshot().tasks.a.phase, 'starting');
    },
  },
  {
    name: 'claude task activity: the store keeps only bounded known fields',
    run() {
      const hostile = normalizeClaudeTaskActivity({
        running: -1, waiting: 'many', paused: 'yes', tasks: {
          a: { state: 'running', phase: 'nonsense', prompt: 'secret', firstStartedAt: -5, target: 'x'.repeat(500), failure: 'no',
            steps: [{ at: 1, label: 'ok' }, { at: 'late', label: 'bad time' }, { at: 2, label: 42 }, null] },
          b: { state: 'unknown' },
          c: 'text',
        },
      });
      assert.equal(hostile.running, 0);
      assert.equal(hostile.waiting, 0);
      assert.equal(hostile.paused, false);
      assert.deepEqual(Object.keys(hostile.tasks), ['a']);
      const task = hostile.tasks.a;
      assert.equal(task.phase, 'starting');
      assert.equal('prompt' in task, false);
      assert.equal(task.firstStartedAt, null);
      assert.equal(task.target.length, 160);
      assert.equal(task.failure, null);
      assert.deepEqual(task.steps, [{ at: 1, label: 'ok' }]);
      for (const bad of [null, 42, [], 'x']) assert.deepEqual({ ...normalizeClaudeTaskActivity(bad).tasks }, {});
    },
  },
  {
    name: 'claude task activity: the view says what is known for every state',
    run() {
      const view = (task, extra = {}) => deriveClaudeTaskProgress({ activity: { running: 1, waiting: 0, ...extra, tasks: task ? { a: task } : {} }, requestId: 'a' });
      const unknown = view(null);
      assert.equal(unknown.headline, 'Waiting for Claude to pick this up');
      assert.equal(unknown.since, null);
      assert.equal(view(null, { paused: true }).headline, 'Paused until Claude is available');
      assert.equal(view({ state: 'queued', phaseStartedAt: 5, firstStartedAt: 5 }).headline, 'Waiting for an available Claude slot');
      assert.equal(view({ state: 'queued' }, { paused: true }).tone, 'attention');
      const base = { state: 'running', model: 'opus', effort: 'low', round: 1, firstStartedAt: 1, phaseStartedAt: 2, lastActivityAt: 3 };
      assert.equal(view({ ...base, phase: 'starting' }).headline, 'Starting Claude');
      assert.equal(view({ ...base, phase: 'thinking' }).headline, 'Claude is thinking');
      assert.equal(view({ ...base, phase: 'writing' }).headline, 'Claude is writing the answer');
      const searching = view({ ...base, phase: 'tool', tool: 'WebSearch', target: 'Acme jobs' });
      assert.equal(searching.headline, 'Searching the web');
      assert.equal(searching.detail, 'Acme jobs');
      assert.equal(view({ ...base, phase: 'tool', tool: 'mcp__parallel__web_search', target: 'Acme jobs' }).headline, 'Searching the web');
      assert.equal(view({ ...base, phase: 'tool', tool: 'mcp__parallel__web_decisions', target: null }).headline, 'Searching the web');
      assert.equal(view({ ...base, phase: 'tool', tool: 'mcp__parallel__find_verticals' }).headline, 'Searching the web');
      assert.equal(view({ ...base, phase: 'tool', tool: 'mcp__parallel__image_search' }).headline, 'Searching the web');
      const parallelPage = view({ ...base, phase: 'tool', tool: 'mcp__parallel__web_fetch', target: 'jobs.example.com/apply/1' });
      assert.equal(parallelPage.headline, 'Reading a page');
      assert.equal(parallelPage.detail, 'jobs.example.com/apply/1');
      assert.equal(view({ ...base, phase: 'tool', tool: 'WebFetch' }).headline, 'Reading a page');
      assert.equal(view({ ...base, phase: 'waiting' }).headline, 'Waiting for Claude to respond');
      const finishedTool = createClaudeTaskActivity();
      finishedTool.begin('a', {});
      finishedTool.event('a', { kind: 'tool', messageId: 'm', calls: [{ tool: 'WebFetch', target: 'a.com' }] });
      finishedTool.event('a', { kind: 'tool-result', isError: false });
      assert.equal(finishedTool.snapshot().tasks.a.phase, 'waiting', 'a finished tool no longer reads as running');
      assert.equal(finishedTool.snapshot().tasks.a.target, null);
      const retry = view({ ...base, phase: 'api-retry', apiRetry: { attempt: 2, maxRetries: 10, delayMs: 8000, status: 529 } });
      assert.equal(retry.tone, 'attention');
      assert.equal(retry.detail, 'Attempt 2 of 10, waiting 8s (HTTP 529).');
      const checking = view({ ...base, state: 'checking' });
      assert.equal(checking.kind, 'claude-checking');
      assert.equal(checking.lastHeard, null, 'host checks do not claim Claude is streaming');
      const retrying = view({ ...base, state: 'retrying', failure: { label: 'Claude did not finish in time', retryAt: 31000 } });
      assert.equal(retrying.kind, 'claude-retrying');
      assert.equal(retrying.detail, 'Claude did not finish in time.');
      assert.equal(claudeProgressTimeLines(retrying, 1000).next, 'Next attempt in 30s');
      assert.equal(claudeProgressTimeLines(retrying, 31000).next, 'Next attempt now');
      assert.equal(claudeProgressTimeLines(retrying, 1000).heard, null);
      const full = view({ ...base, phase: 'writing', round: 2, rejections: 1, toolTurns: 3, maxTurns: 16 }, { running: 4, waiting: 12 });
      assert.equal(full.contextLabel, 'Opus · low effort · round 2');
      assert.equal(full.summary, '1 rejected · Web research turn 3 of 16 · 4 tasks running · 12 waiting for a slot');
      const many = view({ ...base, phase: 'writing', steps: Array.from({ length: 12 }, (_, at) => ({ at, label: `s${at}` })) });
      assert.deepEqual(many.steps.map(step => step.label), ['s4', 's5', 's6', 's7', 's8', 's9', 's10', 's11']);
    },
  },
  {
    name: 'claude task activity: a staged job is headed by its stage, with what Claude is doing as the detail',
    run() {
      let clock = 100;
      const activity = createClaudeTaskActivity({ now: () => clock });
      const view = (extra = {}) => deriveClaudeTaskProgress({ activity: normalizeClaudeTaskActivity({ ...activity.snapshot(), ...extra }), requestId: 'job' });
      // A stage may arrive before any call has begun.
      activity.stage('job', 'Reading what you typed', { nodeId: 'node-1' });
      assert.equal(activity.view('job').nodeId, 'node-1');
      assert.equal(view().headline, 'Reading what you typed');
      assert.equal(view({ paused: true }).headline, 'Paused until Claude is available', 'a pause still says so');
      activity.begin('job', { model: 'sonnet', effort: 'high', countRound: false });
      assert.deepEqual([view().headline, view().detail], ['Reading what you typed', 'Starting Claude']);
      clock = 200;
      activity.stage('job', 'Researching Acme');
      activity.stage('job', 'Researching Acme');
      assert.equal(activity.view('job').phaseStartedAt, 200, 'a new stage restarts the action clock');
      activity.event('job', { kind: 'tool', messageId: 'm', calls: [{ tool: 'WebSearch', target: 'Acme careers' }] });
      assert.deepEqual([view().headline, view().detail], ['Researching Acme', 'Searching the web: Acme careers']);
      assert.deepEqual(view().steps.map(step => step.label), ['Reading what you typed', 'Researching Acme', 'Searching the web: Acme careers'], 'a repeated stage adds no step');
      // Between two calls the app does the stage's own work: no "checking Claude's answer".
      activity.checking('job');
      activity.stage('job', 'Reading the posting found for this role');
      assert.deepEqual([view().headline, view().detail, view().lastHeard], ['Reading the posting found for this role', '', null]);
      activity.stage('job', '   ');
      assert.equal(activity.view('job').stage, 'Reading the posting found for this role', 'an empty stage is ignored');
      assert.equal(normalizeClaudeTaskActivity({ tasks: { a: { state: 'running', stage: 'x'.repeat(500) } } }).tasks.a.stage.length, 160);
      assert.equal(normalizeClaudeTaskActivity({ tasks: { a: { state: 'running', stage: 7 } } }).tasks.a.stage, null);
    },
  },
  {
    name: 'claude task activity: silence is flagged from exactly the limit and never hides the clock',
    run() {
      const running = { kind: 'claude-writing', lastHeard: 1000, since: 1000, startedAt: 1000 };
      assert.equal(claudeProgressTimeLines(running, 1000 + CLAUDE_STALE_AFTER_MS - 1).stale, false);
      const stale = claudeProgressTimeLines(running, 1000 + CLAUDE_STALE_AFTER_MS);
      assert.equal(stale.stale, true);
      assert.equal(stale.heard, 'Last heard from Claude 2 min ago');
      assert.equal(claudeProgressTimeLines({ kind: 'claude-queued', since: 1000 }, 500000).stale, false, 'a queued task is not silent');
    },
  },
  {
    name: 'claude clean pause: waiting for release ends on release or on an abort, so a discard still works',
    async run() {
      holdClaude('application:job');
      let released = false;
      const waiting = waitForClaudeRelease('application:job').then(() => { released = true; });
      await settle();
      assert.equal(released, false);
      releaseClaude('application:job');
      await waiting;
      holdClaude('application:job');
      const controller = new AbortController();
      const aborted = waitForClaudeRelease('application:job', controller.signal);
      controller.abort();
      await aborted;
      releaseClaude('application:job');
      await waitForClaudeRelease('application:job');
    },
  },
  {
    name: 'claude usage limit: a known reset sets the wait, an unknown one probes, and later failures cannot shorten it',
    async run() {
      assert.equal(claudeUsageWaitMs(161_000, 100_000), 121_000, 'reset plus a grace minute');
      assert.equal(claudeUsageWaitMs(null, 100_000), 600_000);
      assert.equal(claudeUsageWaitMs(50_000, 100_000), 600_000, 'a reset in the past is not a wait');
      const resetsAt = Date.now() + 3_600_000;
      try {
        reportClaudeUsageLimit({ resetsAt });
        const first = claudeUsageLimit().resumeAt;
        reportClaudeUsageLimit({ resetsAt: null });
        assert.equal(claudeUsageLimit().resumeAt, first);
        let woke = false;
        const waiting = waitForClaudeUsage().then(() => { woke = true; });
        await settle();
        assert.equal(woke, false);
        clearClaudeUsageLimit();
        await waiting;
        assert.equal(claudeUsageLimit(), null);
      } finally { clearClaudeUsageLimit(); }
    },
  },
  {
    name: 'claude usage limit: the SDK reset arrives on the event and the notice names what is safe',
    run() {
      assert.deepEqual(describeClaudeSdkMessage({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_700_000_000 } }), { kind: 'rate-limited', resetsAt: 1_700_000_000_000 });
      assert.equal(describeClaudeSdkMessage({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1 } }), null);
      assert.match(claudeUsageLimitNotice({ resumeAt: Date.now(), knownReset: true }).reason, /finished work is saved.*when usage resets/u);
      assert.match(claudeUsageLimitNotice({ resumeAt: Date.now(), knownReset: false }).reason, /did not say when/u);
      assert.equal(claudeUsageLimitNotice(null), null);
    },
  },
  {
    name: 'claude status views: paused, pausing and usage-limited each say so, for tasks',
    run() {
      const task = state => deriveClaudeTaskProgress({ activity: { held: ['node:hub'], tasks: { a: { state, nodeId: 'hub', phase: 'writing', model: 'opus' } } }, requestId: 'a' });
      assert.equal(task('queued').headline, 'Paused');
      assert.equal(task('retrying').retryAt, null, 'a paused task promises no next attempt');
      assert.equal(task('running').headline, 'Claude is writing the answer');
      assert.match(task('running').summary, /Pausing after this call finishes/u);
      const limited = deriveClaudeTaskProgress({ activity: { usageLimit: { resumeAt: 1 }, tasks: { a: { state: 'queued' } } }, requestId: 'a' });
      assert.equal(limited.headline, 'Paused until Claude usage resets');
    },
  },
  {
    name: 'claude clean pause: drain waits for the exact key and only that key',
    async run() {
      const endA = trackClaudeCall('application:a');
      const endA2 = trackClaudeCall('application:a');
      const endB = trackClaudeCall('application:b');
      let drained = false;
      const draining = drainClaudeCalls('application:a').then(() => { drained = true; });
      endB();
      endA();
      await settle();
      assert.equal(drained, false, 'one call for this key is still running');
      endA2();
      endA2();
      await draining;
      await drainClaudeCalls('application:never-ran');
    },
  },
  {
    name: 'claude clean pause: a pause drains the running calls and keeps the hold until Resume',
    async run() {
      const calls = [];
      const previous = globalThis.window;
      globalThis.window = { electronAPI: {
        holdClaude: async key => calls.push(`hold ${key}`), releaseClaude: async key => calls.push(`release ${key}`), drainClaude: async key => calls.push(`drain ${key}`),
      } };
      try {
        __resetClaudePauseFlowsForTests();
        await startClaudePause(['interview:m']);
        assert.deepEqual(calls, ['hold interview:m', 'drain interview:m']);
        assert.equal(getClaudePauseFlow('interview:m').phase, 'paused');
        await resumeClaude(['interview:m']);
        assert.equal(calls.at(-1), 'release interview:m');
        assert.equal(getClaudePauseFlow('interview:m').phase, 'idle');
      } finally { globalThis.window = previous; __resetClaudePauseFlowsForTests(); }
    },
  },
  {
    name: 'claude clean pause: a failing release on resume publishes an error and does not reject',
    async run() {
      const previous = globalThis.window;
      globalThis.window = { electronAPI: { releaseClaude: async () => { throw new Error('Release failed.'); } } };
      try {
        __resetClaudePauseFlowsForTests();
        await resumeClaude(['node:r']);
        assert.deepEqual({ ...getClaudePauseFlow('node:r') }, { phase: 'paused', error: 'Release failed.' });
      } finally { globalThis.window = previous; __resetClaudePauseFlowsForTests(); }
    },
  },
  {
    name: 'claude usage limit: an account added during a pause ends it, and waiting calls go on',
    async run() {
      let eligible = [];
      setClaudeAccountLayerForTest({
        markClaudeAccountLimited: () => ({ accountId: 'default', limitType: null }),
        claudeAccountLimitState: () => ({ accountCount: 1 + eligible.length, activeId: 'default', accounts: [], limited: [], eligible }),
        clearClaudeAccountLimits: () => { throw new Error('the other limits stay'); },
      });
      try {
        reportClaudeUsageLimit({ resetsAt: null });
        let woke = false;
        const waiting = waitForClaudeUsage().then(() => { woke = true; });
        assert.equal(recheckClaudeUsageAfterAccountChange(), false);
        await settle();
        assert.equal(woke, false);
        eligible = [{ id: 'acct-0000000b' }];
        assert.equal(recheckClaudeUsageAfterAccountChange(), true);
        await waiting;
        assert.equal(claudeUsageLimit(), null);
      } finally {
        eligible = [{}];
        recheckClaudeUsageAfterAccountChange();
        setClaudeAccountLayerForTest();
      }
    },
  },
  {
    name: 'claude activity: a new call does not inherit the reset an earlier one reported',
    run() {
      const activity = createClaudeTaskActivity();
      activity.begin('a', { model: 'opus' });
      activity.event('a', { kind: 'rate-limited', resetsAt: 5 });
      activity.begin('a', { model: 'opus' });
      assert.equal(activity.view('a').rateLimitResetsAt, null);
    },
  },
  {
    name: 'claude pause handlers: hold, drain and release act on the calls interview work tracks, and windows hear of it',
    async run() {
      const handlers = new Map();
      registerClaudePauseHandlers({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) } });
      const invoke = (channel, args) => handlers.get(channel)({}, args);
      const sent = [];
      const contents = { isDestroyed: () => false, send: (channel, snapshot) => sent.push({ channel, snapshot }) };
      const broken = { isDestroyed: () => { throw new Error('closing'); } };
      const worker = startClaudeTaskWorker({ getAllWindows: () => [broken, { isDestroyed: () => false, webContents: contents }] });
      try {
        const key = 'interview:run-1';
        const ended = trackClaudeCall(key);
        assert.deepEqual(await invoke('claude-pause:hold', { key }), { held: true });
        let drained = null;
        const draining = invoke('claude-pause:drain', { key }).then(reply => { drained = reply; });
        await settle();
        assert.equal(drained, null, 'the running call is waited for');
        ended();
        await draining;
        assert.deepEqual(drained, { drained: true });
        assert.deepEqual(await invoke('claude-pause:hold', { key: 'nonsense' }), { error: 'Unknown pause key.' });
        wakeClaudeTaskWorker();
        assert.equal(sent.at(-1).channel, 'claude-task:activity');
        assert.deepEqual(sent.at(-1).snapshot.held, [key]);
        assert.deepEqual(await invoke('claude-pause:release', { key }), { held: false });
      } finally { worker.stop(); }
      const count = sent.length;
      wakeClaudeTaskWorker();
      assert.equal(sent.length, count, 'a stopped worker sends nothing');
    },
  },
];
