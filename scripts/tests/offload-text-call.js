import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLAUDE_HANDOFF_SYSTEM_PROMPT, ClaudeRunnerError } from '../../electron/ipc/claudeApplicationRunner.js';
import { handoffMessages, offloadFailure, offloadTextCall, runOffloadComplete } from '../../electron/ipc/offloadTextCall.js';
import {
  AI_CALL_PROVIDERS, OFFLOAD_REASONING_LEVELS, offloadReasoning, offloadStagesDisabled, routedCall,
} from '../../electron/ipc/aiCallProviders.js';
import { INTERVIEW_QA_STAGE_PROFILES } from '../../electron/ipc/careerWritingCore.js';

const OK = (text, extra = {}) => JSON.stringify({
  version: 1, ok: true, text, finishReason: 'stop', model: 'deepseek-v-test',
  usage: { inputTokens: 100, cacheHitTokens: 60, cacheMissTokens: 40, outputTokens: 7, reasoningTokens: 3 },
  costUsd: 0.0012, latencyMs: 321, ...extra,
});
const FAIL = (code, extra = {}) => JSON.stringify({
  version: 1, ok: false, error: { code, message: `failure ${code}`, retryable: code === 'rate_limited', httpStatus: 402, providerRequestId: 'req-1' },
  latencyMs: 55, ...extra,
});

// Each call to the fake CLI consumes the next canned reply: stdout text or a function of the request.
function fakeSpawn(replies) {
  const calls = [];
  const spawnImpl = (binary, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kills = [];
    child.stdinText = '';
    const call = { binary, args, options, child };
    calls.push(call);
    child.stdin.on('data', chunk => { child.stdinText += chunk.toString('utf8'); });
    child.stdin.on('end', () => {
      call.request = JSON.parse(child.stdinText);
      const reply = replies.length ? replies.shift() : '';
      const spec = typeof reply === 'function' ? reply(call.request, child) : reply;
      if (spec === 'hang') return;
      const { stdout = '', code = 0 } = typeof spec === 'string' ? { stdout: `${spec}\n` } : spec;
      setImmediate(() => { if (stdout) child.stdout.write(stdout); child.emit('close', code, null); });
    });
    child.kill = signal => {
      child.kills.push(signal);
      setImmediate(() => { child.stdout.write(`${FAIL('cancelled')}\n`); child.emit('close', null, signal); });
      return true;
    };
    return child;
  };
  return { calls, spawnImpl };
}

function setup(replies, options = {}) {
  const spawn = fakeSpawn(replies);
  const run = ({ text = 'x', stage, signal, reasoning } = {}) => offloadTextCall({
    messages: handoffMessages({ text }), route: 'deepseek-flash', reasoning, tag: stage, signal,
    binPath: '/fake/offload', nodePath: null, spawnImpl: spawn.spawnImpl, ...options,
  });
  return { run, ...spawn };
}

async function rejection(promise) {
  try { await promise; } catch (error) { return error; }
  throw new Error('expected a rejection');
}

export default [
  {
    name: 'offloadTextCall: request carries route, caller, tag, reasoning and ends on a user turn',
    async run() {
      const t = setup([OK('first answer')]);
      const result = await t.run({ text: 'Hello prompt', stage: 'convert' });
      assert.equal(t.calls.length, 1);
      assert.equal(t.calls[0].binary, '/fake/offload');
      assert.deepEqual(t.calls[0].args, ['complete']);
      const request = t.calls[0].request;
      assert.equal(request.version, 1);
      assert.equal(request.route, 'deepseek-flash');
      assert.equal(request.caller, 'infinite-canvas');
      assert.equal(request.tag, 'convert');
      assert.equal(request.maxTokens, 32000);
      assert.equal(request.timeoutMs, 900000);
      assert.deepEqual(request.reasoning, { enabled: true, effort: 'high' });
      assert.deepEqual(request.messages, [
        { role: 'system', content: CLAUDE_HANDOFF_SYSTEM_PROMPT },
        { role: 'user', content: 'Hello prompt' },
      ]);
      assert.equal(request.messages.at(-1).role, 'user');
      assert.equal(result.text, 'first answer');
      assert.equal(result.model, 'deepseek-v-test');
      assert.equal(result.durationMs, 321);
      assert.equal(result.costUsd, 0.0012);
      assert.deepEqual(result.usage, {
        input_tokens: 40, cache_read_input_tokens: 60, output_tokens: 7, reasoning_tokens: 3,
        provider_usage: { inputTokens: 100, cacheHitTokens: 60, cacheMissTokens: 40, outputTokens: 7, reasoningTokens: 3 },
      });
      assert.equal(result.provider, 'offload');
      assert.equal(result.route, 'deepseek-flash');
    },
  },
  {
    name: 'offloadTextCall: provider failure codes map to OFFLOAD_<CODE> with detail, and cancelled maps to CLAUDE_CANCELLED',
    async run() {
      const codes = ['invalid_request', 'credit_exhausted', 'auth_failed', 'rate_limited', 'provider_error', 'truncated', 'refused', 'timeout', 'budget_cap', 'unpriced_model', 'brand_new_code'];
      for (const code of codes) {
        const t = setup([FAIL(code, { costUsd: 0.5 })]);
        const error = await rejection(t.run({ text: 'x', stage: 'convert' }));
        assert.ok(error instanceof ClaudeRunnerError, code);
        assert.equal(error.code, `OFFLOAD_${code.toUpperCase()}`);
        // Credit exhaustion tells the person what to do: nothing falls back to Claude for a routed call.
        assert.equal(error.message, code === 'credit_exhausted' ? 'DeepSeek credit is exhausted. Top up DeepSeek, then retry; saved progress is kept.' : `failure ${code}`);
        assert.deepEqual(error.detail, { offloadCode: code, retryable: code === 'rate_limited', httpStatus: 402, providerRequestId: 'req-1', latencyMs: 55, costUsd: 0.5 });
      }
      const cancelled = setup([FAIL('cancelled')]);
      const error = await rejection(cancelled.run({ text: 'x', stage: 'convert' }));
      assert.equal(error.code, 'CLAUDE_CANCELLED');
    },
  },
  {
    name: 'offloadTextCall: an empty ok answer is OFFLOAD_EMPTY',
    async run() {
      const t = setup([OK('   ')]);
      const error = await rejection(t.run({ text: 'x', stage: 'convert' }));
      assert.equal(error.code, 'OFFLOAD_EMPTY');
    },
  },
  {
    name: 'offloadTextCall: non-JSON output, a spawn error and a missing binary are OFFLOAD_UNAVAILABLE',
    async run() {
      const garbage = setup(['definitely not json']);
      assert.equal((await rejection(garbage.run({ text: 'x', stage: 'convert' }))).code, 'OFFLOAD_UNAVAILABLE');
      const silent = setup([{ stdout: '', code: 1 }]);
      assert.equal((await rejection(silent.run({ text: 'x', stage: 'convert' }))).code, 'OFFLOAD_UNAVAILABLE');
      const throwing = setup([], { spawnImpl: () => { throw Object.assign(new Error('spawn offload ENOENT'), { code: 'ENOENT' }); } });
      assert.equal((await rejection(throwing.run({ text: 'x', stage: 'convert' }))).code, 'OFFLOAD_UNAVAILABLE');
      const emitting = setup([], { spawnImpl: () => {
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => true;
        setImmediate(() => child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
        return child;
      } });
      assert.equal((await rejection(emitting.run({ text: 'x', stage: 'convert' }))).code, 'OFFLOAD_UNAVAILABLE');
    },
  },
  {
    name: 'offloadTextCall: a multi-byte character split across stdout chunks is decoded intact',
    async run() {
      const line = Buffer.from(`${OK('caf\u00e9 \u65e5\u672c')}\n`, 'utf8');
      const cut = line.indexOf(Buffer.from('\u65e5', 'utf8')) + 1;
      const t = setup([(request, child) => {
        setImmediate(() => {
          child.stdout.write(line.subarray(0, cut));
          setImmediate(() => { child.stdout.write(line.subarray(cut)); child.emit('close', 0, null); });
        });
        return 'hang';
      }]);
      const result = await t.run({ text: 'x', stage: 'convert' });
      assert.equal(result.text, 'caf\u00e9 \u65e5\u672c');
    },
  },
  {
    name: 'offloadTextCall: a cancelled call whose CLI exits without a result is CLAUDE_CANCELLED, not unavailable',
    async run() {
      const t = setup(['hang']);
      const controller = new AbortController();
      const promise = t.run({ text: 'x', stage: 'convert', signal: controller.signal });
      await new Promise(resolve => setTimeout(resolve, 10));
      t.calls[0].child.kill = () => { setImmediate(() => t.calls[0].child.emit('close', null, 'SIGTERM')); return true; };
      controller.abort();
      assert.equal((await rejection(promise)).code, 'CLAUDE_CANCELLED');
    },
  },
  {
    name: 'offloadTextCall: aborting the signal sends SIGTERM and surfaces the cancelled result',
    async run() {
      const t = setup(['hang']);
      const controller = new AbortController();
      const promise = t.run({ text: 'x', stage: 'convert', signal: controller.signal });
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(t.calls[0].child.kills.length, 0);
      controller.abort();
      const error = await rejection(promise);
      assert.deepEqual(t.calls[0].child.kills, ['SIGTERM']);
      assert.equal(error.code, 'CLAUDE_CANCELLED');
    },
  },
  {
    // A Finder-launched app has no node on PATH, so the `#!/usr/bin/env node`
    // launcher cannot start; with nodePath the resolved script runs under it.
    name: 'offloadTextCall: nodePath runs the resolved CLI script under that interpreter as Node',
    async run() {
      const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offload-bin-test-'));
      const script = path.join(scriptDir, 'offload.mjs');
      fs.writeFileSync(script, '// fake CLI entry\n');
      const link = path.join(scriptDir, 'offload');
      fs.symlinkSync(script, link);
      const t = setup([OK('answer')], { binPath: link, nodePath: '/fake/Electron' });
      await t.run({ text: 'prompt', stage: 'convert' });
      assert.equal(t.calls[0].binary, '/fake/Electron');
      assert.deepEqual(t.calls[0].args, [fs.realpathSync(script), 'complete']);
      assert.equal(t.calls[0].options.env.ELECTRON_RUN_AS_NODE, '1');
      const plain = setup([OK('answer')]);
      await plain.run({ text: 'prompt', stage: 'convert' });
      assert.equal(plain.calls[0].options.env, undefined, 'without nodePath the launcher runs with the inherited environment');
    },
  },
  {
    name: 'offloadTextCall: reasoning off sends enabled false with no effort key',
    async run() {
      const t = setup([OK('answer')]);
      await t.run({ text: 'prompt', stage: 'convert', reasoning: 'off' });
      assert.deepEqual(t.calls[0].request.reasoning, { enabled: false });
      assert.equal('effort' in t.calls[0].request.reasoning, false);
    },
  },
  {
    name: 'offloadTextCall: reasoning low sends its effort and an omitted level defaults to high',
    async run() {
      const t = setup([OK('one'), OK('two')]);
      await t.run({ text: 'prompt', stage: 'convert', reasoning: 'low' });
      assert.deepEqual(t.calls[0].request.reasoning, { enabled: true, effort: 'low' });
      await t.run({ text: 'prompt', stage: 'convert' });
      assert.deepEqual(t.calls[1].request.reasoning, { enabled: true, effort: 'high' });
    },
  },
  {
    name: 'offloadTextCall: an invalid reasoning level rejects with OFFLOAD_INVALID_REQUEST and never spawns',
    async run() {
      const t = setup([OK('never used')]);
      const error = await rejection(t.run({ text: 'prompt', stage: 'convert', reasoning: 'extreme' }));
      assert.ok(error instanceof ClaudeRunnerError);
      assert.equal(error.code, 'OFFLOAD_INVALID_REQUEST');
      assert.equal(t.calls.length, 0);
    },
  },
  {
    name: 'runOffloadComplete: returns the parsed result line from the CLI',
    async run() {
      const spawn = fakeSpawn([OK('direct answer')]);
      const request = { version: 1, route: 'deepseek-pro', messages: [{ role: 'user', content: 'hi' }] };
      const result = await runOffloadComplete({ request, binPath: '/fake/offload', spawnImpl: spawn.spawnImpl });
      assert.equal(result.ok, true);
      assert.equal(result.text, 'direct answer');
      assert.equal(result.costUsd, 0.0012);
      assert.equal(spawn.calls[0].binary, '/fake/offload');
      assert.deepEqual(spawn.calls[0].args, ['complete']);
      assert.deepEqual(spawn.calls[0].request, request);
    },
  },
  {
    name: 'offloadReasoning: maps levels and throws on an unknown one',
    async run() {
      assert.deepEqual(OFFLOAD_REASONING_LEVELS, ['off', 'low', 'medium', 'high', 'max']);
      assert.deepEqual(offloadReasoning('off'), { enabled: false });
      for (const level of ['low', 'medium', 'high', 'max']) assert.deepEqual(offloadReasoning(level), { enabled: true, effort: level });
      assert.throws(() => offloadReasoning('xhigh'));
      assert.throws(() => offloadReasoning(undefined));
    },
  },
  {
    name: 'aiCallProviders: every entry names route, reasoning, Claude profile, date and rationale',
    async run() {
      const keys = Object.keys(AI_CALL_PROVIDERS);
      assert.deepEqual(keys, ['qa:qa-brief', 'qa:qa-approach-reminders', 'qa:qa-technical-topics', 'qa:typed-job-intake']);
      const reasoning = { 'qa:qa-brief': 'low', 'qa:qa-approach-reminders': 'medium', 'qa:qa-technical-topics': 'low', 'qa:typed-job-intake': 'low' };
      const routes = { 'qa:qa-brief': 'deepseek-pro' };
      for (const key of keys) {
        const entry = AI_CALL_PROVIDERS[key];
        assert.equal(entry.provider, 'offload', key);
        assert.equal(entry.route, routes[key] || 'deepseek-flash', key);
        assert.equal(entry.reasoning, reasoning[key], key);
        assert.equal(typeof entry.claude.model, 'string', key);
        assert.equal(typeof entry.claude.effort, 'string', key);
        assert.match(entry.decided, /^\d{4}-\d{2}-\d{2}$/u, key);
        assert.ok(entry.why.length > 0, key);
        assert.equal(Object.isFrozen(entry), true, key);
      }
      for (const stage of ['qa-brief', 'qa-approach-reminders', 'qa-technical-topics', 'typed-job-intake']) {
        assert.deepEqual(AI_CALL_PROVIDERS[`qa:${stage}`].claude, INTERVIEW_QA_STAGE_PROFILES[stage], stage);
      }
      // Research, image reading and card repair never route (interviewStageMayOffload).
      for (const stage of ['qa-research', 'typed-job-research', 'career-file-to-text', 'qa-card-repair']) assert.equal(Object.hasOwn(AI_CALL_PROVIDERS, `qa:${stage}`), false, stage);
      // The call planner went back to Claude on 2026-12-26 (docs/ai-model-selection.md).
      assert.equal(routedCall('qa:practice-call-plan', { env: {} }), null);
      assert.deepEqual(INTERVIEW_QA_STAGE_PROFILES['practice-call-plan'], { model: 'opus', effort: 'low' });
    },
  },
  {
    name: 'aiCallProviders: routedCall applies env overrides, ignores invalid ones and returns null when off or unknown',
    async run() {
      const key = 'qa:qa-technical-topics';
      assert.equal(routedCall(key, { env: { INFINITE_CANVAS_OFFLOAD_STAGES: 'off' } }), null);
      assert.equal(offloadStagesDisabled({ INFINITE_CANVAS_OFFLOAD_STAGES: 'off' }), true);
      assert.equal(offloadStagesDisabled({}), false);
      assert.equal(routedCall('qa:nope', { env: {} }), null);
      assert.equal(routedCall(key, { env: {}, table: { [key]: { provider: 'claude' } } }), null);
      const plain = routedCall(key, { env: {} });
      assert.equal(plain.route, 'deepseek-flash');
      assert.equal(plain.reasoning, 'low');
      const overridden = routedCall(key, { env: { INFINITE_CANVAS_OFFLOAD_ROUTE: 'deepseek-pro', INFINITE_CANVAS_OFFLOAD_REASONING: 'max' } });
      assert.equal(overridden.route, 'deepseek-pro');
      assert.equal(overridden.reasoning, 'max');
      assert.equal(overridden.decided, AI_CALL_PROVIDERS[key].decided);
      const offReasoning = routedCall(key, { env: { INFINITE_CANVAS_OFFLOAD_REASONING: 'off' } });
      assert.equal(offReasoning.reasoning, 'off');
      const invalid = routedCall(key, { env: { INFINITE_CANVAS_OFFLOAD_ROUTE: 'gpt-9', INFINITE_CANVAS_OFFLOAD_REASONING: 'extreme' } });
      assert.equal(invalid.route, 'deepseek-flash');
      assert.equal(invalid.reasoning, 'low');
      assert.equal(Object.hasOwn(plain, 'maxRejections'), false, 'the shipped table sets no maxRejections');
      const limited = routedCall(key, { env: {}, table: { [key]: { provider: 'offload', route: 'deepseek-flash', reasoning: 'off', maxRejections: 3 } } });
      assert.equal(limited.maxRejections, 3, 'routedCall preserves maxRejections from a table entry');
    },
  },
  {
    name: 'offloadTextCall: handoffMessages builds the system and user turns, with the shared reference appended',
    run() {
      assert.deepEqual(handoffMessages({ text: 'T' }), [
        { role: 'system', content: CLAUDE_HANDOFF_SYSTEM_PROMPT },
        { role: 'user', content: 'T' },
      ]);
      assert.equal(handoffMessages({ text: 'T', systemAppend: 'SHARED REFERENCE:\nX' })[0].content, `${CLAUDE_HANDOFF_SYSTEM_PROMPT}\n\nSHARED REFERENCE:\nX`);
    },
  },
  {
    name: 'offloadTextCall: success sends the request statelessly and maps the Claude-shaped result',
    async run() {
      const spawn = fakeSpawn([OK('the answer')]);
      const messages = handoffMessages({ text: 'Hello' });
      const result = await offloadTextCall({ messages, route: 'deepseek-pro', reasoning: 'medium', tag: 'job-scoring', binPath: '/fake/offload', nodePath: null, spawnImpl: spawn.spawnImpl });
      assert.equal(spawn.calls.length, 1);
      assert.deepEqual(spawn.calls[0].args, ['complete']);
      const request = spawn.calls[0].request;
      assert.equal(request.route, 'deepseek-pro');
      assert.equal(request.tag, 'job-scoring');
      assert.equal(request.caller, 'infinite-canvas');
      assert.equal(request.maxTokens, 32000);
      assert.equal(request.timeoutMs, 900000);
      assert.deepEqual(request.reasoning, { enabled: true, effort: 'medium' });
      assert.deepEqual(request.messages, messages);
      assert.equal(result.text, 'the answer');
      assert.equal(result.model, 'deepseek-v-test');
      assert.equal(result.durationMs, 321);
      assert.equal(result.costUsd, 0.0012);
      assert.equal(result.provider, 'offload');
      assert.equal(result.route, 'deepseek-pro');
      assert.equal(result.reasoning, 'medium');
      assert.equal(result.usage.input_tokens, 40);
      assert.equal(result.usage.cache_read_input_tokens, 60);
      assert.equal(result.usage.output_tokens, 7);
      assert.equal(result.usage.reasoning_tokens, 3);
      assert.deepEqual(result.usage.provider_usage, { inputTokens: 100, cacheHitTokens: 60, cacheMissTokens: 40, outputTokens: 7, reasoningTokens: 3 });
      const shadow = fakeSpawn([OK('x')]);
      await offloadTextCall({ messages, route: 'deepseek-flash', reasoning: 'off', tag: 'shadow-x', caller: 'infinite-canvas-shadow', binPath: '/fake/offload', nodePath: null, spawnImpl: shadow.spawnImpl });
      assert.equal(shadow.calls[0].request.caller, 'infinite-canvas-shadow');
      assert.deepEqual(shadow.calls[0].request.reasoning, { enabled: false });
    },
  },
  {
    name: 'offloadTextCall: failures map to OFFLOAD_ codes; credit exhaustion, empty text and cancel are distinguished',
    async run() {
      const messages = handoffMessages({ text: 'Hello' });
      const call = (reply, extra = {}) => offloadTextCall({ messages, route: 'deepseek-flash', reasoning: 'high', tag: 't', binPath: '/fake/offload', nodePath: null, spawnImpl: fakeSpawn([reply]).spawnImpl, ...extra });
      const credit = await rejection(call(FAIL('credit_exhausted')));
      assert(credit instanceof ClaudeRunnerError);
      assert.equal(credit.code, 'OFFLOAD_CREDIT_EXHAUSTED');
      assert.equal(offloadFailure({ ok: false, error: { code: 'credit_exhausted', message: 'm' } }).code, 'OFFLOAD_CREDIT_EXHAUSTED');
      const limited = await rejection(call(FAIL('rate_limited')));
      assert.equal(limited.code, 'OFFLOAD_RATE_LIMITED');
      assert.equal(limited.detail.retryable, true);
      assert.equal((await rejection(call(OK('   ')))).code, 'OFFLOAD_EMPTY');
      assert.equal((await rejection(call(FAIL('cancelled')))).code, 'CLAUDE_CANCELLED');
      assert.equal((await rejection(call('not json at all'))).code, 'OFFLOAD_UNAVAILABLE');
      assert.equal((await rejection(call(OK('x'), { reasoning: 'extreme' }))).code, 'OFFLOAD_INVALID_REQUEST');
      const controller = new AbortController();
      controller.abort();
      const spawn = fakeSpawn([OK('x')]);
      const cancelled = await rejection(offloadTextCall({ messages, route: 'deepseek-flash', reasoning: 'high', tag: 't', binPath: '/fake/offload', nodePath: null, spawnImpl: spawn.spawnImpl, signal: controller.signal }));
      assert.equal(cancelled.code, 'CLAUDE_CANCELLED');
      assert.equal(spawn.calls.length, 0, 'an already cancelled call never starts the CLI');
    },
  },
  {
    name: 'offloadTextCall: finishReason tool_calls is an OFFLOAD_UNSUPPORTED failure',
    async run() {
      const messages = handoffMessages({ text: 'Hello' });
      const error = await rejection(offloadTextCall({
        messages, route: 'deepseek-flash', reasoning: 'high', tag: 't', binPath: '/fake/offload', nodePath: null,
        spawnImpl: fakeSpawn([OK('partial text', { finishReason: 'tool_calls' })]).spawnImpl,
      }));
      assert(error instanceof ClaudeRunnerError);
      assert.equal(error.code, 'OFFLOAD_UNSUPPORTED');
    },
  },
];
