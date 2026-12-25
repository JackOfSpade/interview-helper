import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { bundleComponent, withDom } from './fixtures/practice-connector/mountComponent.js';
import { BUNDLE_TIMEOUT_MS, withTimeout } from './fixtures/practice-connector/harness.js';
import { CLAUDE_TASK_STATUS_CHANNEL, claudeTaskWorkerStatus, registerClaudeTaskStatusHandler } from '../../electron/ipc/claudeTaskWorker.js';
import { noteParallelLimit, parallelPath, resetParallelLimit } from '../../electron/ipc/parallelSearch.js';
import { CLAUDE_PAUSE_COPY, claudePauseNotice, claudeUsageLimitNotice, searchLimitNotice } from '../../src/utils/claudeTaskPause.js';
import { normalizeClaudeTaskActivity } from '../../src/utils/claudeTaskActivityStore.js';
import { claudeAccountAddMessage } from '../../src/utils/claudeAccountsActions.js';
import { applyClaudeTaskStatus, getClaudeTaskStatus, subscribeClaudeTaskStatus } from '../../src/utils/claudeTaskStatusStore.js';

const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };
// The codes the renderer's notice knows.
const CLAUDE_TASK_PAUSE_CODES = ['CLAUDE_USAGE_LIMIT', 'CLAUDE_NOT_SIGNED_IN', 'CLAUDE_CLI_MISSING', 'PARALLEL_SEARCH_EXHAUSTED', 'OFFLOAD_CREDIT_EXHAUSTED'];
const source = path => fs.readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

export default [
  {
    name: 'claude pause notice: the status never reports a paused queue',
    run() {
      assert.deepEqual({ ...claudeTaskWorkerStatus() }, { paused: false, pauseCode: null });
    },
  },
  {
    name: 'claude pause notice: web search is reported paused only when free and paid are both out, and Resume clears both',
    run() {
      resetParallelLimit();
      try {
        noteParallelLimit('free', { status: 429 });
        parallelPath('pk-test-key-0123456789');
        assert.deepEqual({ ...claudeTaskWorkerStatus() }, { paused: false, pauseCode: null }, 'paid still answers: nothing to say');
        noteParallelLimit('paid', { text: 'Error executing tool web_search: 402: Insufficient credit in account' });
        const status = claudeTaskWorkerStatus();
        assert.equal(status.searchPaused, true);
        assert.match(status.searchNotice, /free Parallel Search has reached its limit and the paid account is out of usage/u);
        assert(status.searchNotice.length <= 300, 'the renderer cuts at 300 characters');
        assert(source('src/components/ClaudePauseNotice.jsx').includes('status?.searchPaused === true'), 'the notice offers Resume');
        resetParallelLimit();
        assert.deepEqual({ ...claudeTaskWorkerStatus() }, { paused: false, pauseCode: null });
        assert.equal(parallelPath('pk-test-key-0123456789'), 'free');
      } finally { resetParallelLimit(); }
    },
  },
  {
    name: 'claude pause notice: one IPC channel returns the status, ',
    async run() {
      const handlers = new Map();
      const removed = [];
      registerClaudeTaskStatusHandler({
        ipcMain: { removeHandler: channel => removed.push(channel), handle: (channel, fn) => handlers.set(channel, fn) },
        status: () => ({ active: true, paused: true, pauseCode: 'CLAUDE_NOT_SIGNED_IN' }),
      });
      assert.deepEqual(removed, [CLAUDE_TASK_STATUS_CHANNEL]);
      assert.deepEqual(await handlers.get(CLAUDE_TASK_STATUS_CHANNEL)(), { active: true, paused: true, pauseCode: 'CLAUDE_NOT_SIGNED_IN' });
      assert(source('electron/interviewApp/main.js').includes('registerClaudeTaskStatusHandler({ ipcMain })'));
    },
  },
  {
    name: 'claude pause notice: shows a short line with the reason only while paused',
    run() {
      assert.equal(claudePauseNotice(null), null);
      assert.equal(claudePauseNotice({ active: true, paused: false, pauseCode: null }), null);
      assert.equal(claudePauseNotice({ paused: true, pauseCode: 'SOMETHING_ELSE' }), null, 'an unknown code is not shown');
      for (const code of CLAUDE_TASK_PAUSE_CODES) {
        const notice = claudePauseNotice({ active: true, paused: true, pauseCode: code });
        assert.equal(notice.headline, CLAUDE_PAUSE_COPY.headline);
        assert(notice.headline.includes('paused') && notice.headline.includes('resume'));
        assert(notice.reason.length > 20 && !notice.reason.includes('ChatGPT'));
      }
    },
  },
  {
    name: 'claude pause notice: a limited web-search service shows its own line and reaches the dock store',
    run() {
      assert.equal(searchLimitNotice(null), null);
      assert.equal(searchLimitNotice({ searchNotice: '   ' }), null);
      assert.equal(searchLimitNotice({ searchNotice: 42 }), null);
      const notice = searchLimitNotice({ searchNotice: ' Parallel Search looks rate-limited. ' });
      assert.deepEqual(notice, { headline: 'Web search needs attention', reason: 'Parallel Search looks rate-limited.' });
      let calls = 0;
      const stop = subscribeClaudeTaskStatus(() => { calls += 1; });
      try {
        applyClaudeTaskStatus({ paused: false, pauseCode: null, searchNotice: 'Limited.' });
        applyClaudeTaskStatus({ paused: false, pauseCode: null, searchNotice: 'Limited.' });
        assert.equal(calls, 1, 'an unchanged notice does not notify again');
        assert.equal(getClaudeTaskStatus().searchNotice, 'Limited.');
        applyClaudeTaskStatus({ paused: false, pauseCode: null, searchNotice: 'Limited.', searchPaused: true });
        assert.equal(calls, 2, 'a pause behind the same words still notifies');
        assert.equal(getClaudeTaskStatus().searchPaused, true, 'so the notice can offer Resume');
        applyClaudeTaskStatus({ paused: false, pauseCode: null });
        assert.equal(getClaudeTaskStatus().searchNotice, null, 'the notice clears when the worker stops reporting it');
        assert.equal(getClaudeTaskStatus().searchPaused, false);
        applyClaudeTaskStatus(null);
      } finally { stop(); }
      assert(source('src/components/ClaudePauseNotice.jsx').includes('searchLimitNotice(status)'), 'the dock notice renders it');
    },
  },
  {
    name: 'claude pause notice: the dock status store notifies only on a real change',
    run() {
      let calls = 0;
      const stop = subscribeClaudeTaskStatus(() => { calls += 1; });
      try {
        applyClaudeTaskStatus({ active: true, paused: true, pauseCode: 'CLAUDE_USAGE_LIMIT' });
        applyClaudeTaskStatus({ active: true, paused: true, pauseCode: 'CLAUDE_USAGE_LIMIT' });
        assert.equal(calls, 1);
        assert.equal(getClaudeTaskStatus().pauseCode, 'CLAUDE_USAGE_LIMIT');
        applyClaudeTaskStatus(null);
        assert.equal(getClaudeTaskStatus().paused, false);
      } finally { stop(); }
    },
  },
  {
    name: 'claude pause notice: a handoff held by the worker renders as Claude working, with no controls',
    async run() {
      const directory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'ic-claude-working-'));
      const entry = path.join(directory, 'WorkingProbe.jsx');
      await fsPromises.writeFile(entry, `import React from 'react';\nimport { ClaudeTaskProgress } from ${JSON.stringify(path.resolve('src/components/ClaudeProgress.jsx'))};\nimport { applyClaudeTaskActivity } from ${JSON.stringify(path.resolve('src/utils/claudeTaskActivityStore.js'))};\nexport { applyClaudeTaskActivity };\nexport function WorkingProbe() { return React.createElement(ClaudeTaskProgress, { requestId: 'a' }); }\n`);
      const controller = new AbortController();
      let bundle;
      try {
        bundle = await withTimeout(bundleComponent(entry, { signal: controller.signal }), BUNDLE_TIMEOUT_MS);
        await withDom(async window => {
          const rootNode = bundle.module.createRoot(window.document.getElementById('root'));
          try {
            await bundle.module.act(async () => {
              rootNode.render(bundle.module.React.createElement(bundle.module.WorkingProbe));
              await Promise.resolve();
            });
            const region = window.document.querySelector('section[aria-label="Claude progress"]');
            assert(region, 'the working row is a labelled Claude progress region');
            assert.match(region.textContent, /Waiting for Claude to pick this up/);
            assert.equal(window.document.querySelectorAll('button, a, input, select').length, 0, 'the row has no controls');
            await bundle.module.act(async () => {
              bundle.module.applyClaudeTaskActivity({ running: 1, waiting: 0, tasks: { a: {
                state: 'running', phase: 'tool', tool: 'WebSearch', target: 'Acme careers', model: 'opus', effort: 'low', round: 1,
                toolTurns: 3, maxTurns: 16, firstStartedAt: Date.now() - 65000, phaseStartedAt: Date.now() - 5000, lastActivityAt: Date.now() - 1000,
                steps: [{ at: Date.now() - 5000, label: 'Searching the web: Acme careers' }],
              } } });
            });
            assert.match(region.textContent, /Searching the web/);
            assert.match(region.textContent, /Web research turn 3 of 16/);
            assert.match(region.textContent, /Total elapsed: 1 min/);
            assert.equal(window.document.querySelector('ol li span').textContent, 'Searching the web: Acme careers');
            assert.equal(window.document.querySelectorAll('button, a, input, select').length, 0, 'live steps add no controls');
          } finally { await bundle.module.act(async () => rootNode.unmount()); }
        });
      } finally {
        controller.abort();
        await bundle?.dispose();
        await fsPromises.rm(directory, { recursive: true, force: true });
      }
    },
  },
  {
    name: 'claude pause notice: the usage-limit headline names the limit kind',
    run() {
      const base = { resumeAt: Date.parse('2026-02-03T15:20:00Z'), knownReset: true, accountCount: 1 };
      const headlines = [
        ['five_hour', 'Claude 5-hour limit reached'],
        ['seven_day', 'Claude weekly limit reached'],
        ['seven_day_opus', 'Claude weekly Opus limit reached'],
        ['seven_day_sonnet', 'Claude weekly Sonnet limit reached'],
        ['seven_day_overage_included', 'Claude extra usage limit reached'],
        ['overage', 'Claude extra usage limit reached'],
      ];
      for (const [limitType, headline] of headlines) {
        assert.equal(claudeUsageLimitNotice({ ...base, limitType }).headline, headline, `${limitType} has its own headline`);
      }
      assert.equal(claudeUsageLimitNotice({ ...base, limitType: 'mystery' }).headline, 'Claude usage limit reached');
      assert.equal(claudeUsageLimitNotice({ ...base, limitType: null }).headline, 'Claude usage limit reached');
      assert.equal(claudeUsageLimitNotice(null), null);
      assert.notEqual(
        claudeUsageLimitNotice({ ...base, limitType: 'five_hour' }).headline,
        claudeUsageLimitNotice({ ...base, limitType: 'seven_day' }).headline,
        'two limit kinds never share a headline',
      );
    },
  },
  {
    name: 'claude pause notice: the reason names the blocked account or how many are limited',
    run() {
      const limit = { resumeAt: Date.parse('2026-02-03T15:20:00Z'), knownReset: true, limitType: 'seven_day', accountCount: 1 };
      const ada = { id: 'a', isDefault: true, active: true, loggedIn: true, email: 'ada@example.com', subscriptionType: 'pro', limitedUntil: null, limitType: 'seven_day' };
      const single = claudeUsageLimitNotice(limit, [ada]);
      assert(single.reason.includes('All finished work is saved and nothing was lost.'), 'the saved-work sentence survives');
      assert(single.reason.includes('Signed in as ada@example.com (Pro).'), 'the one blocked account is named with its plan');
      assert(single.reason.includes('Add another Claude account to keep working now.'), 'the way out is offered');
      assert(!single.reason.includes('All 1'), 'one account is named, not counted');
      const noPlan = claudeUsageLimitNotice(limit, [{ ...ada, subscriptionType: null }]);
      assert(noPlan.reason.includes('Signed in as ada@example.com.'), 'no plan means no parenthesis');
      assert(!noPlan.reason.includes('ada@example.com ('), 'a missing plan leaves no empty parenthesis');
      const anonymous = claudeUsageLimitNotice(limit, [{ ...ada, email: null }]);
      assert(!anonymous.reason.includes('Signed in as'), 'an unnamed account is not announced');
      assert(anonymous.reason.includes('Add another Claude account to keep working now.'));
      const guessing = claudeUsageLimitNotice({ ...limit, knownReset: false }, []);
      assert(guessing.reason.includes('Claude did not say when usage resets'), 'an unknown reset time is admitted');
      const both = claudeUsageLimitNotice({ ...limit, limitType: null, accountCount: 2 }, []);
      assert(both.reason.includes('All 2 signed-in Claude accounts are at their limit.'), 'two accounts are counted');
      assert(!both.reason.includes('Signed in as'), 'a count is not a single email');
      assert.equal(both.headline, 'Claude usage limit reached');
      const bothNamed = claudeUsageLimitNotice({ ...limit, accountCount: 2 }, [ada]);
      assert(bothNamed.reason.includes('All 2 signed-in Claude accounts are at their limit.'), 'the count wins over one named account');
      assert(!bothNamed.reason.includes('ada@example.com'));
    },
  },
  {
    name: 'claude pause notice: activity normalization keeps only CONTRACT account fields',
    run() {
      const snapshot = normalizeClaudeTaskActivity({
        claudeAccounts: [
          { id: 'acc-1', isDefault: true, active: true, loggedIn: true, email: 'ada@example.com', subscriptionType: 'pro', limitedUntil: 1700000000000, limitType: 'five_hour', dir: '/Users/ada/.claude-2', token: 'secret-token' },
          { id: 'acc-2', isDefault: false, active: false, loggedIn: null, email: null, subscriptionType: null, limitedUntil: null, limitType: 'unheard_of' },
          { id: '', email: 'nobody@example.com' },
          'not-an-account',
        ],
        usageLimit: { resumeAt: 1700000000000, resetsAt: 1700000000000, limitType: 'seven_day', accountCount: 2, dir: '/Users/ada/.claude' },
      });
      assert.equal(snapshot.claudeAccounts.length, 2, 'an account without an id is dropped');
      assert.deepEqual({ ...snapshot.claudeAccounts[0] }, {
        id: 'acc-1', isDefault: true, active: true, loggedIn: true, email: 'ada@example.com',
        subscriptionType: 'pro', limitedUntil: 1700000000000, limitType: 'five_hour',
      });
      assert.equal(snapshot.claudeAccounts[1].limitType, null, 'an unknown limit kind is dropped');
      assert.equal(snapshot.claudeAccounts[1].loggedIn, null);
      assert(Object.isFrozen(snapshot.claudeAccounts) && Object.isFrozen(snapshot.claudeAccounts[0]));
      assert(!JSON.stringify(snapshot.claudeAccounts).includes('/Users/'), 'no account directory reaches the renderer');
      assert(!JSON.stringify(snapshot.claudeAccounts).includes('secret-token'), 'no token reaches the renderer');
      assert.deepEqual({ ...snapshot.usageLimit }, { resumeAt: 1700000000000, knownReset: true, limitType: 'seven_day', accountCount: 2 });
      assert.equal(normalizeClaudeTaskActivity(null).claudeAccounts.length, 0);
      assert.equal(normalizeClaudeTaskActivity({}).claudeAccounts.length, 0);
      const many = normalizeClaudeTaskActivity({ claudeAccounts: Array.from({ length: 12 }, (_, index) => ({ id: `acc-${index}` })) });
      assert.equal(many.claudeAccounts.length, 10, 'at most ten accounts are kept');
      const long = normalizeClaudeTaskActivity({ claudeAccounts: [{ id: 'i'.repeat(80), email: `${'e'.repeat(300)}@example.com`, subscriptionType: 'p'.repeat(80), limitType: 'five_hour' }] });
      assert.equal(long.claudeAccounts[0].id.length, 60);
      assert.equal(long.claudeAccounts[0].email.length, 200);
      assert.equal(long.claudeAccounts[0].subscriptionType.length, 40);
    },
  },
  {
    name: 'claude pause notice: the add-account result reads as one short line',
    run() {
      assert.equal(claudeAccountAddMessage({ ok: true, account: { email: 'ada@example.com' } }), 'Added ada@example.com.');
      assert.equal(claudeAccountAddMessage({ ok: true, account: {} }), 'Added the account.');
      assert.equal(claudeAccountAddMessage({ ok: false, reason: 'duplicate' }), 'That account is already added.');
      assert.equal(claudeAccountAddMessage({ ok: false, reason: 'cli-missing' }), 'Claude Code is not installed.');
      assert.equal(claudeAccountAddMessage({ ok: false, reason: 'timeout' }), 'Sign-in timed out.');
      assert.equal(claudeAccountAddMessage({ ok: false, reason: 'cancelled' }), null, 'a cancelled sign-in says nothing');
      assert.equal(claudeAccountAddMessage({ ok: false, reason: 'busy', message: 'Another sign-in is already open.' }), 'Another sign-in is already open.');
      assert.equal(claudeAccountAddMessage({ ok: false, reason: 'failed' }), 'Sign-in did not finish.');
      assert.equal(claudeAccountAddMessage(null), 'Sign-in did not finish.');
    },
  },
  {
    name: 'claude pause notice: exhausted Parallel Search shows its own paused message with the fix',
    run() {
      const notice = claudePauseNotice({ active: true, paused: true, pauseCode: 'PARALLEL_SEARCH_EXHAUSTED' });
      assert.equal(notice.headline, CLAUDE_PAUSE_COPY.headline);
      assert.equal(notice.reason, CLAUDE_PAUSE_COPY.reasons.PARALLEL_SEARCH_EXHAUSTED);
      assert(notice.reason.includes('so web research is paused. Finished work is saved.'));
      assert(notice.reason.includes('platform.parallel.ai'), 'the message names where to add credits or a key');
      assert(notice.reason.includes('then press Resume'));
      assert.equal(/built-in search/u.test(notice.reason), false, 'no built-in fallback is ever mentioned');
      // The same notice renders for every pause code the worker reports.
      assert.equal(claudePauseNotice({ active: false, paused: false, pauseCode: null }), null);
      assert.equal(claudePauseNotice({ active: true, paused: false, pauseCode: 'PARALLEL_SEARCH_EXHAUSTED' }), null);
    },
  },
  {
    name: 'claude pause notice: a plain subscriber that attaches after others left reads the status again',
    async run() {
      const previous = globalThis.window;
      let reads = 0;
      globalThis.window = { electronAPI: { getClaudeTaskStatus: async () => { reads += 1; return { paused: true, pauseCode: 'CLAUDE_USAGE_LIMIT' }; } } };
      try {
        for (let round = 0; round < 2; round += 1) {
          const stop = subscribeClaudeTaskStatus(() => {});
          await settle();
          stop();
          applyClaudeTaskStatus(null);
        }
        assert.equal(reads, 2, 'each first subscriber triggers a read');
      } finally { globalThis.window = previous; applyClaudeTaskStatus(null); }
    },
  },
];
