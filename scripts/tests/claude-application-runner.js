import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import {
  answeringModel,
  assertNoBuiltInWebTools,
  BUILT_IN_WEB_TOOLS,
  CLAUDE_HANDOFF_SYSTEM_PROMPT,
  CLAUDE_STAGE_TIMEOUT_MS,
  ClaudeRunnerError,
  buildClaudeInputMessage,
  CLAUDE_MAX_OUTPUT_TOKENS,
  claudeChildEnv,
  claudeCliArgs,
  classifyClaudeFailure,
  parseClaudeStreamOutput,
  resolveClaudeBinary,
  runClaudeStage,
  withWorkflowTool,
} from '../../electron/ipc/claudeApplicationRunner.js';

const USAGE_MESSAGE = 'Claude usage limit reached. Retry this application after your limit resets.';
const LOGIN_MESSAGE = 'Claude Code is not signed in. Run claude in a terminal and sign in with your Claude subscription, then retry.';

function resultLine({ result = 'final answer', isError = false, subtype = 'success', models = ['claude-sonnet-5-5'], apiErrorStatus, totalCostUsd, usage } = {}) {
  const modelUsage = Object.fromEntries(models.map(model => [model, { inputTokens: 1 }]));
  return JSON.stringify({
    type: 'result', subtype, is_error: isError, result, session_id: 's1', duration_ms: 42, modelUsage,
    ...(apiErrorStatus !== undefined ? { api_error_status: apiErrorStatus } : {}),
    ...(totalCostUsd !== undefined ? { total_cost_usd: totalCostUsd } : {}),
    ...(usage !== undefined ? { usage } : {}),
  });
}

function workflowLaunchLine() {
  return JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Workflow', input: {} }] } });
}

function fakeSpawnFactory() {
  const calls = [];
  const spawnImpl = (binary, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kills = [];
    child.kill = signal => { child.kills.push(signal); return true; };
    child.stdinText = '';
    child.stdin.on('data', chunk => { child.stdinText += chunk.toString('utf8'); });
    calls.push({ binary, args, options, child });
    return child;
  };
  return { calls, spawnImpl };
}

function finishChild(child, { stdout = '', stderr = '', code = 0 } = {}) {
  if (stdout) child.stdout.write(stdout);
  if (stderr) child.stderr.write(stderr);
  setImmediate(() => child.emit('close', code, null));
}

async function stageWith(output, profile = {}) {
  const { calls, spawnImpl } = fakeSpawnFactory();
  const promise = runClaudeStage({ text: 'secret prompt', pageImages: [], binary: '/bin/claude', env: { PATH: '/bin' }, cwd: '/tmp/ws', spawnImpl, ...profile });
  await new Promise(resolve => setImmediate(resolve));
  finishChild(calls[0].child, output);
  return { promise, calls };
}

async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

export default [
  {
    name: 'claude runner: CLI args are exactly the headless latest-Sonnet invocation with ultracode off by default',
    run() {
      assert.deepEqual(claudeCliArgs(), [
        '-p', '--model', 'sonnet', '--effort', 'high', '--append-system-prompt', CLAUDE_HANDOFF_SYSTEM_PROMPT, '--restricted', '--strict-mcp-config',
        '--tools', '', '--allowedTools', '', '--input-format', 'stream-json',
        '--output-format', 'stream-json', '--verbose',
      ]);
      assert.equal(claudeCliArgs().includes('--settings'), false, 'no ultracode setting by default');
      assert.equal(claudeCliArgs().includes('Workflow'), false, 'no Workflow tool by default');
      assert.equal(claudeCliArgs().includes('--no-session-persistence'), false);
      // Only an explicit opt-in restores the Workflow-only ultracode invocation.
      assert.deepEqual(claudeCliArgs({ ultracode: true }), [
        '-p', '--model', 'sonnet', '--effort', 'high', '--append-system-prompt', CLAUDE_HANDOFF_SYSTEM_PROMPT, '--restricted', '--strict-mcp-config',
        '--settings', '{"ultracode":true}', '--tools', 'Workflow', '--allowedTools', 'Workflow', '--input-format', 'stream-json',
        '--output-format', 'stream-json', '--verbose',
      ]);
    },
  },
  {
    name: 'claude runner: CLI args start a session with --session-id or continue it with --resume right after -p, with ultracode off unless opted in',
    run() {
      const tail = ['--model', 'opus', '--effort', 'xhigh', '--append-system-prompt', CLAUDE_HANDOFF_SYSTEM_PROMPT, '--restricted', '--strict-mcp-config',
        '--tools', '', '--allowedTools', '', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
      assert.deepEqual(claudeCliArgs({ model: 'opus', effort: 'xhigh', sessionId: 'S', resume: false }), ['-p', '--session-id', 'S', ...tail]);
      assert.deepEqual(claudeCliArgs({ model: 'opus', effort: 'xhigh', sessionId: 'S', resume: true }), ['-p', '--resume', 'S', ...tail]);
      assert.deepEqual(claudeCliArgs({ model: 'opus', effort: 'xhigh', resume: true }), ['-p', ...tail]);
      const optInTail = [...tail.slice(0, 8), '--settings', '{"ultracode":true}', '--tools', 'Workflow', '--allowedTools', 'Workflow', ...tail.slice(12)];
      assert.deepEqual(claudeCliArgs({ model: 'opus', effort: 'xhigh', sessionId: 'S', resume: false, ultracode: true }), ['-p', '--session-id', 'S', ...optInTail]);
      assert.deepEqual(claudeCliArgs({ model: 'opus', effort: 'xhigh', sessionId: 'S', resume: true, ultracode: true }), ['-p', '--resume', 'S', ...optInTail]);
    },
  },
  {
    name: 'claude runner: every CLI invocation appends the handoff reply-format system prompt right after the effort pair',
    run() {
      assert.equal(CLAUDE_HANDOFF_SYSTEM_PROMPT, 'You are answering a structured handoff from a desktop application. When the message asks for a JSON object, reply with only that JSON object, optionally inside one json code fence, with no text before or after it. When it asks for plain text, reply with only the requested text.');
      for (const options of [{}, { sessionId: 'S', resume: false }, { sessionId: 'S', resume: true }]) {
        const args = claudeCliArgs({ model: 'sonnet', effort: 'medium', ...options });
        const at = args.indexOf('--effort');
        assert.deepEqual(args.slice(at, at + 5), ['--effort', 'medium', '--append-system-prompt', CLAUDE_HANDOFF_SYSTEM_PROMPT, '--restricted']);
        assert.equal(args.filter(arg => arg === '--append-system-prompt').length, 1);
      }
    },
  },
  {
    name: 'claude runner: a resumed stage spawns the CLI with --resume and the session id',
    async run() {
      const { promise, calls } = await stageWith({ stdout: `${resultLine({ models: ['claude-sonnet-5-5', 'claude-opus-5-5'] })}\n` }, { sessionId: 'abc', resume: true });
      assert.deepEqual(await promise, { text: 'final answer', model: 'claude-sonnet-5-5', durationMs: 42 });
      assert.deepEqual(calls[0].args.slice(0, 3), ['-p', '--resume', 'abc']);
    },
  },
  {
    name: 'claude runner: child env strips ANTHROPIC_*, CLAUDE_CODE_USE_*, desktop identity and CLAUDE_CONFIG_DIR, and prefixes PATH',
    run() {
      const env = claudeChildEnv({
        ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'u', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1',
        HOME: '/home/me', CLAUDE_CONFIG_DIR: '/cfg', PATH: '/usr/bin',
        CLAUDE_CODE_ACCOUNT_UUID: 'acct', CLAUDE_CODE_ORGANIZATION_UUID: 'org', CLAUDE_CODE_USER_EMAIL: 'me@example.com',
        CLAUDE_CODE_OAUTH_SCOPES: 'scopes', CLAUDE_CODE_OAUTH_TOKEN: 'token', CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH: '1',
        CLAUDE_CODE_SESSION_ID: 'session', CLAUDE_CODE_HOST_SESSION_ID: 'host', CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/sock',
        CLAUDE_CODE_MESSAGING_TOKEN: 'mtoken', CLAUDE_CODE_CHILD_SESSION: 'child',
      }, '/opt/claude/bin');
      // The account layer sets CLAUDE_CONFIG_DIR per call; a desktop session's copy must not leak in.
      assert.deepEqual(env, { HOME: '/home/me', CLAUDE_CODE_MAX_OUTPUT_TOKENS: CLAUDE_MAX_OUTPUT_TOKENS, PATH: `/opt/claude/bin${path.delimiter}/usr/bin` });
      assert.deepEqual(claudeChildEnv({ HOME: '/h' }), { HOME: '/h', CLAUDE_CODE_MAX_OUTPUT_TOKENS: CLAUDE_MAX_OUTPUT_TOKENS });
    },
  },
  {
    name: 'claude runner: binary resolution walks PATH then fallbacks, and reports a missing CLI',
    run() {
      const found = resolveClaudeBinary({ env: { PATH: ['/a', '/b'].join(path.delimiter) }, homedir: '/home/me', isExecutable: p => p === path.join('/b', 'claude') });
      assert.equal(found, path.join('/b', 'claude'));
      const home = resolveClaudeBinary({ env: { PATH: '/a' }, homedir: '/home/me', isExecutable: p => p === path.join('/home/me', '.local', 'bin', 'claude') });
      assert.equal(home, path.join('/home/me', '.local', 'bin', 'claude'));
      assert.throws(() => resolveClaudeBinary({ env: { PATH: '/a' }, homedir: '/home/me', isExecutable: () => false }), error => {
        assert.equal(error.code, 'CLAUDE_CLI_MISSING');
        assert.equal(error.message, 'Claude Code is not installed or not on PATH. Install it and sign in with your Claude subscription, then retry.');
        return true;
      });
    },
  },
  {
    name: 'claude runner: input message carries the text then each page image in order',
    run() {
      const line = buildClaudeInputMessage({
        text: 'Review these pages',
        pageImages: [
          { candidateId: 'c1', document: 'resume', mimeType: 'image/png', data: 'AAA' },
          { candidateId: 'c2', document: 'cover-letter', data: 'BBB' },
        ],
      });
      assert.equal(line.endsWith('\n'), true);
      assert.equal(line.indexOf('\n'), line.length - 1);
      assert.deepEqual(JSON.parse(line), {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Review these pages' },
            { type: 'text', text: 'Page image 1: candidate c1, resume' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
            { type: 'text', text: 'Page image 2: candidate c2, cover-letter' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBB' } },
          ],
        },
      });
    },
  },
  {
    name: 'claude runner: stream parsing picks the last result line',
    run() {
      const text = [
        JSON.stringify({ type: 'system', subtype: 'init' }),
        resultLine({ result: 'first' }),
        'not json',
        JSON.stringify({ type: 'assistant', message: {} }),
        resultLine({ result: 'second', models: ['claude-sonnet-5-5', 'claude-haiku'] }),
        '',
      ].join('\n');
      assert.deepEqual(parseClaudeStreamOutput(text), {
        isError: false, subtype: 'success', result: 'second', apiErrorStatus: null,
        models: ['claude-sonnet-5-5', 'claude-haiku'], sessionId: 's1', durationMs: 42,
      });
      assert.equal(parseClaudeStreamOutput(JSON.stringify({ type: 'assistant' })), null);
      assert.equal(parseClaudeStreamOutput(resultLine({ subtype: 'error_during_execution' })).isError, true);
    },
  },
  {
    name: 'claude runner: stream parsing keeps the reported cost and token usage',
    run() {
      const usage = { input_tokens: 10, output_tokens: 5 };
      const parsed = parseClaudeStreamOutput(resultLine({ result: 'priced', totalCostUsd: 0.42, usage }));
      assert.deepEqual(parsed, {
        isError: false, subtype: 'success', result: 'priced', apiErrorStatus: null,
        models: ['claude-sonnet-5-5'], sessionId: 's1', durationMs: 42,
        costUsd: 0.42, usage: { input_tokens: 10, output_tokens: 5 },
      });
      assert.equal(parsed.costUsd, 0.42);
      assert.equal(parsed.usage.input_tokens, 10);
      assert.equal(parsed.usage.output_tokens, 5);
      // A zero-cost run is still a real cost, not a missing one.
      assert.equal(parseClaudeStreamOutput(resultLine({ totalCostUsd: 0 })).costUsd, 0);
    },
  },
  {
    name: 'claude runner: an unusable cost or usage leaves its key out',
    run() {
      const parseExtra = extra => parseClaudeStreamOutput(JSON.stringify({
        type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's1', duration_ms: 42, ...extra,
      }));
      const has = (parsed, key) => Object.prototype.hasOwnProperty.call(parsed, key);
      for (const total_cost_usd of ['0.42', 'NaN', -0.01, -1, null, true, {}]) {
        assert.equal(has(parseExtra({ total_cost_usd }), 'costUsd'), false, `total_cost_usd ${JSON.stringify(total_cost_usd)} is not a usable cost`);
      }
      assert.equal(has(parseExtra({}), 'costUsd'), false, 'a missing total_cost_usd yields no costUsd');
      assert.equal(has(parseExtra({ total_cost_usd: 0 }), 'costUsd'), true, 'a zero cost is reported');
      for (const usage of ['input_tokens', 12, true, [10, 5], null]) {
        assert.equal(has(parseExtra({ usage }), 'usage'), false, `usage ${JSON.stringify(usage)} is not an object`);
      }
      assert.equal(has(parseExtra({}), 'usage'), false, 'a missing usage yields no usage key');
      assert.deepEqual(parseExtra({ usage: { input_tokens: 10 } }).usage, { input_tokens: 10 });
    },
  },
  {
    name: 'claude runner: a successful stage returns the cost and usage the stream carried',
    async run() {
      const usage = { input_tokens: 10, output_tokens: 5 };
      const priced = await stageWith({ stdout: `${JSON.stringify({ type: 'system' })}\n${resultLine({ result: '{"ok":true}', totalCostUsd: 0.42, usage })}\n` });
      assert.deepEqual(await priced.promise, {
        text: '{"ok":true}', model: 'claude-sonnet-5-5', durationMs: 42,
        costUsd: 0.42, usage: { input_tokens: 10, output_tokens: 5 },
      });
      // A stream without them returns exactly the fields it always did.
      const plain = await stageWith({ stdout: `${resultLine({ result: '{"ok":true}' })}\n` });
      assert.deepEqual(await plain.promise, { text: '{"ok":true}', model: 'claude-sonnet-5-5', durationMs: 42 });
    },
  },
  {
    name: 'claude runner: a stage spawns the CLI with the exact args, writes the input and returns the result',
    async run() {
      const { promise, calls } = await stageWith({ stdout: `${JSON.stringify({ type: 'system' })}\n${resultLine({ result: '{"ok":true}' })}\n` });
      const value = await promise;
      assert.deepEqual(value, { text: '{"ok":true}', model: 'claude-sonnet-5-5', durationMs: 42 });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].binary, '/bin/claude');
      assert.deepEqual(calls[0].args, claudeCliArgs());
      assert.deepEqual(calls[0].options, { cwd: '/tmp/ws', env: { PATH: '/bin' }, stdio: ['pipe', 'pipe', 'pipe'] });
      assert.equal(calls[0].child.stdinText, buildClaudeInputMessage({ text: 'secret prompt', pageImages: [] }));
    },
  },
  {
    name: 'claude runner: an answer from another model is CLAUDE_WRONG_MODEL',
    async run() {
      const { promise } = await stageWith({ stdout: `${resultLine({ models: ['claude-opus-4-1'] })}\n` });
      const error = await rejection(promise);
      assert.equal(error instanceof ClaudeRunnerError, true);
      assert.equal(error.code, 'CLAUDE_WRONG_MODEL');
      assert.equal(error.message, 'Claude answered with claude-opus-4-1 instead of Sonnet.');
    },
  },
  {
    name: 'claude runner: an Opus stage spawns Opus and rejects a Sonnet answer as CLAUDE_WRONG_MODEL',
    async run() {
      const opus = { model: 'opus', effort: 'high' };
      const ok = await stageWith({ stdout: `${resultLine({ models: ['claude-opus-5-5'] })}\n` }, opus);
      assert.deepEqual(await ok.promise, { text: 'final answer', model: 'claude-opus-5-5', durationMs: 42 });
      assert.deepEqual(ok.calls[0].args, claudeCliArgs(opus));
      const wrong = await stageWith({ stdout: `${resultLine({ models: ['claude-sonnet-5-5'] })}\n` }, opus);
      const error = await rejection(wrong.promise);
      assert.equal(error.code, 'CLAUDE_WRONG_MODEL');
      assert.equal(error.message, 'Claude answered with claude-sonnet-5-5 instead of Opus.');
    },
  },
  {
    name: 'claude runner: the latest-model aliases accept any release of their own line and nothing else',
    run() {
      assert.equal(answeringModel('sonnet', ['claude-sonnet-5-5']), 'claude-sonnet-5-5');
      assert.equal(answeringModel('sonnet', ['claude-haiku-5-5', 'claude-sonnet-6-0']), 'claude-sonnet-6-0');
      assert.equal(answeringModel('opus', ['claude-opus-7-1']), 'claude-opus-7-1');
      assert.equal(answeringModel('opus', ['claude-sonnet-5-5']), null);
      assert.equal(answeringModel('sonnet', ['claude-opus-5-5', 'claude-haiku-5-5']), null);
      assert.equal(answeringModel('sonnet', []), null);
    },
  },
  {
    name: 'claude runner: api status 429 is CLAUDE_USAGE_LIMIT',
    async run() {
      const { promise } = await stageWith({ stdout: `${resultLine({ result: 'API Error 429', isError: true, apiErrorStatus: 429 })}\n`, code: 1 });
      const error = await rejection(promise);
      assert.equal(error.code, 'CLAUDE_USAGE_LIMIT');
      assert.equal(error.message, `${USAGE_MESSAGE} (API Error 429)`);
      assert.equal(error.message.includes('secret prompt'), false);
    },
  },
  {
    name: 'claude runner: usage-limit text is CLAUDE_USAGE_LIMIT; login text is CLAUDE_NOT_SIGNED_IN',
    async run() {
      const usage = await rejection((await stageWith({ stdout: `${resultLine({ result: "You've hit your limit · resets 5pm", isError: true })}\n`, code: 1 })).promise);
      assert.equal(usage.code, 'CLAUDE_USAGE_LIMIT');
      assert.equal(usage.message, `${USAGE_MESSAGE} (You've hit your limit · resets 5pm)`);
      const login = await rejection((await stageWith({ stdout: `${resultLine({ result: 'Not logged in · Please run /login', isError: true })}\n`, code: 1 })).promise);
      assert.equal(login.code, 'CLAUDE_NOT_SIGNED_IN');
      assert.equal(login.message, LOGIN_MESSAGE);
      const generic = classifyClaudeFailure({ parsed: null, stderr: 'segfault', exitCode: 2 });
      assert.equal(generic.code, 'CLAUDE_ERROR');
      assert.equal(generic.message, 'Claude Code failed (exit 2): segfault');
    },
  },
  {
    name: 'claude runner: only explicit provider error phrasing is classified as a safeguard block',
    async run() {
      const result = "API Error: Opus 5.5's safeguards flagged this message (https://www.anthropic.com/legal/aup). This sometimes happens with safe, normal conversations.\nDetails: `[reasoning_extraction]`\nRequest ID: req_011CgE69C2EX1378K7bDBwD2\nMessage ID: msg_011CgE69CGrrrez7psX9N3ji";
      const error = await rejection((await stageWith({ stdout: resultLine({ result, models: ['claude-opus-5-5'] }), code: 1 }, { model: 'opus', effort: 'low' })).promise);
      assert.equal(error.code, 'CLAUDE_SAFEGUARD_BLOCKED');
      assert.equal(error.result, result);
      assert.equal(error.detail.exitCode, 1);
      assert.equal(error.detail.subtype, 'success', 'nonzero CLI exit still establishes transport failure');
      assert.equal(error.detail.refusalCategory, 'reasoning_extraction');
      assert.equal(error.detail.requestId, 'req_011CgE69C2EX1378K7bDBwD2');
      assert.equal(error.detail.messageId, 'msg_011CgE69CGrrrez7psX9N3ji');
      const blocked = classifyClaudeFailure({ parsed: { result: 'Your request was blocked by our safeguards.' }, exitCode: 1 });
      assert.equal(blocked.code, 'CLAUDE_SAFEGUARD_BLOCKED');
      for (const mention of ['Please explain the safeguards in this system.', 'The user quoted “safeguards flagged this message” in a bug report.', 'A discussion of a blocked request and safeguards is not a provider rejection.']) {
        assert.equal(classifyClaudeFailure({ parsed: { result: mention }, exitCode: 1 }).code, 'CLAUDE_ERROR');
      }
      const normal = await stageWith({ stdout: resultLine({ result: 'Your request was blocked by our safeguards.' }) });
      assert.equal((await normal.promise).text, 'Your request was blocked by our safeguards.', 'a successful answer is not reclassified by its subject');
    },
  },
  {
    name: 'claude runner: timeout kills the child (TERM then KILL) and reports CLAUDE_TIMEOUT',
    async run() {
      const { calls, spawnImpl } = fakeSpawnFactory();
      const timers = [];
      const promise = runClaudeStage({
        text: 't', binary: '/bin/claude', env: {}, cwd: '/tmp', spawnImpl, timeoutMs: 3 * 60_000,
        setTimeoutImpl: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeoutImpl: () => {},
      });
      assert.equal(timers.length, 1);
      assert.equal(timers[0].ms, 180_000);
      timers[0].fn();
      const error = await rejection(promise);
      assert.equal(error.code, 'CLAUDE_TIMEOUT');
      assert.equal(error.message, 'Claude did not finish this stage within 3 minutes.');
      assert.deepEqual(calls[0].child.kills, ['SIGTERM']);
      assert.equal(timers[1].ms, 5000);
      timers[1].fn();
      assert.deepEqual(calls[0].child.kills, ['SIGTERM', 'SIGKILL']);
    },
  },
  {
    name: 'claude runner: research tools are offered and allowed without Workflow by default and with it only on an explicit opt-in; effort is never ultracode',
    run() {
      // A measurement script's built-in arm: the only caller allowed to opt in.
      const args = claudeCliArgs({ model: 'opus', effort: 'high', tools: 'WebSearch,WebFetch', allowBuiltInWebTools: true });
      const at = args.indexOf('--tools');
      assert.deepEqual(args.slice(at, at + 4), ['--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch']);
      assert.equal(args[args.indexOf('--effort') + 1], 'high');
      assert.equal(args.includes('ultracode'), false);
      const optedIn = claudeCliArgs({ model: 'opus', effort: 'high', tools: 'WebSearch,WebFetch', ultracode: true, allowBuiltInWebTools: true });
      const onAt = optedIn.indexOf('--tools');
      assert.deepEqual(optedIn.slice(onAt, onAt + 4), ['--tools', 'WebSearch,WebFetch,Workflow', '--allowedTools', 'WebSearch,WebFetch,Workflow']);
      assert.equal(optedIn[optedIn.indexOf('--effort') + 1], 'high', 'ultracode is a setting; the stage effort is unchanged');
      assert.deepEqual(optedIn.slice(optedIn.indexOf('--settings'), optedIn.indexOf('--settings') + 2), ['--settings', '{"ultracode":true}']);
      assert.deepEqual(withWorkflowTool('Workflow'), ['Workflow']);
      assert.deepEqual(withWorkflowTool(['WebSearch']), ['WebSearch', 'Workflow']);
    },
  },
  {
    name: 'claude runner: WebSearch and WebFetch are refused for the CLI args and the stage, as a string or an array, before anything is spawned',
    async run() {
      assert.deepEqual([...BUILT_IN_WEB_TOOLS], ['WebSearch', 'WebFetch']);
      assert.equal(Object.isFrozen(BUILT_IN_WEB_TOOLS), true);
      // Alone or mixed with Parallel Search tool names, as a comma string or an array.
      for (const tools of ['WebSearch', 'WebFetch', 'mcp__parallel__web_search,WebFetch', ['WebSearch', 'mcp__parallel__web_fetch'], ['  webfetch  ']]) {
        assert.throws(() => claudeCliArgs({ tools }), error => error instanceof ClaudeRunnerError
          && error.code === 'CLAUDE_BUILT_IN_WEB_TOOL_REFUSED'
          && error.message === "Claude's built-in web search is disabled in this app; web research uses Parallel Search.");
        assert.throws(() => assertNoBuiltInWebTools(tools), { code: 'CLAUDE_BUILT_IN_WEB_TOOL_REFUSED' });
        const { calls, spawnImpl } = fakeSpawnFactory();
        const error = await rejection(runClaudeStage({ text: 't', binary: '/bin/claude', env: {}, cwd: '/tmp', spawnImpl, tools }));
        assert.equal(error.code, 'CLAUDE_BUILT_IN_WEB_TOOL_REFUSED');
        assert.equal(calls.length, 0, 'refused before any process is spawned');
      }
      // Parallel Search tools, Workflow and an empty list are unaffected.
      for (const tools of ['mcp__parallel__web_search,mcp__parallel__web_fetch', ['mcp__parallel__web_search'], '', []]) {
        assert.doesNotThrow(() => assertNoBuiltInWebTools(tools));
        assert.doesNotThrow(() => claudeCliArgs({ tools }));
      }
      const parallel = claudeCliArgs({ tools: 'mcp__parallel__web_search' });
      assert.deepEqual(parallel.slice(parallel.indexOf('--tools'), parallel.indexOf('--tools') + 4),
        ['--tools', 'mcp__parallel__web_search', '--allowedTools', 'mcp__parallel__web_search']);
    },
  },
  {
    name: 'claude runner: allowBuiltInWebTools true lets the built-in comparison arm spawn with WebSearch and WebFetch',
    async run() {
      const args = claudeCliArgs({ model: 'opus', effort: 'high', tools: 'WebSearch,WebFetch', allowBuiltInWebTools: true });
      assert.deepEqual(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 4), ['--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch']);
      const { promise, calls } = await stageWith({ stdout: `${resultLine()}\n` }, { tools: ['WebSearch', 'WebFetch'], allowBuiltInWebTools: true });
      assert.deepEqual(await promise, { text: 'final answer', model: 'claude-sonnet-5-5', durationMs: 42 });
      const at = calls[0].args.indexOf('--tools');
      assert.deepEqual(calls[0].args.slice(at, at + 4), ['--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch']);
      // An explicit false is still refused, before the spawn.
      const { calls: refusedCalls, spawnImpl } = fakeSpawnFactory();
      const error = await rejection(runClaudeStage({ text: 't', binary: '/bin/claude', env: {}, cwd: '/tmp', spawnImpl, tools: 'WebSearch', allowBuiltInWebTools: false }));
      assert.equal(error.code, 'CLAUDE_BUILT_IN_WEB_TOOL_REFUSED');
      assert.equal(refusedCalls.length, 0);
    },
  },
  {
    name: 'claude runner: the stub result after a workflow launch is skipped and the final result is the answer',
    async run() {
      const stdout = [
        workflowLaunchLine(),
        JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'w1', task_type: 'local_workflow', description: 'd' }] }),
        JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'w1', task_type: 'local_workflow' }),
        resultLine({ result: 'The workflow is running in the background.' }),
        JSON.stringify({ type: 'system', subtype: 'task_progress', task_id: 'w1' }),
        JSON.stringify({ type: 'system', subtype: 'task_updated', task_id: 'w1', patch: { status: 'completed' } }),
        JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 'w1', status: 'completed' }),
        JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }),
        resultLine({ result: '{"ok":true}' }),
        '',
      ].join('\n');
      const { promise } = await stageWith({ stdout });
      assert.deepEqual(await promise, { text: '{"ok":true}', model: 'claude-sonnet-5-5', durationMs: 42 });
    },
  },
  {
    name: 'claude runner: a stub that arrives after the workflow finished is still not the answer',
    run() {
      const lines = [
        workflowLaunchLine(),
        JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'w1' }),
        JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 'w1', status: 'completed' }),
        resultLine({ result: 'stub' }),
      ];
      assert.equal(parseClaudeStreamOutput(lines.join('\n')).workflowUnfinished, true);
      assert.equal(parseClaudeStreamOutput([...lines, resultLine({ result: 'final' })].join('\n')).result, 'final');
      assert.equal('workflowUnfinished' in parseClaudeStreamOutput([...lines, resultLine({ result: 'final' })].join('\n')), false);
    },
  },
  {
    name: 'claude runner: exit with a pending workflow task after the stub is CLAUDE_WORKFLOW_UNFINISHED',
    async run() {
      const stdout = [
        workflowLaunchLine(),
        JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'w1', task_type: 'local_workflow' }),
        resultLine({ result: 'The workflow is running in the background.' }),
        '',
      ].join('\n');
      const { promise } = await stageWith({ stdout });
      const error = await rejection(promise);
      assert.equal(error.code, 'CLAUDE_WORKFLOW_UNFINISHED');
      assert.equal(error.message, 'Claude\'s workflow did not finish, so its answer was not used.');
      assert.equal(error.result, undefined, 'the stub is never handed back as an answer');
    },
  },
  {
    name: 'claude runner: exit with a pending task and no result is CLAUDE_WORKFLOW_UNFINISHED',
    async run() {
      const stdout = `${JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'w1' })}\n`;
      const { promise } = await stageWith({ stdout });
      assert.equal((await rejection(promise)).code, 'CLAUDE_WORKFLOW_UNFINISHED');
    },
  },
  {
    name: 'claude runner: an error result after a workflow stub keeps its own classification',
    async run() {
      const stdout = [
        workflowLaunchLine(),
        JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'w1' }),
        resultLine({ result: 'stub' }),
        resultLine({ result: 'Claude usage limit reached', isError: true, subtype: 'error_during_execution', apiErrorStatus: 429 }),
        '',
      ].join('\n');
      const { promise } = await stageWith({ stdout, code: 1 });
      assert.equal((await rejection(promise)).code, 'CLAUDE_USAGE_LIMIT');
    },
  },
  {
    name: 'claude runner: a Workflow call that fails starts nothing, so the answer after it is used',
    async run() {
      const stdout = [
        workflowLaunchLine(),
        JSON.stringify({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: '<tool_use_error>Invalid workflow script</tool_use_error>' }] } }),
        resultLine({ result: 'DONE' }),
        '',
      ].join('\n');
      assert.equal('workflowUnfinished' in parseClaudeStreamOutput(stdout), false);
      const { promise } = await stageWith({ stdout });
      assert.equal((await promise).text, 'DONE');
    },
  },
  {
    name: 'claude runner: a successful Workflow tool result keeps the following result provisional',
    run() {
      const stdout = [
        workflowLaunchLine(),
        JSON.stringify({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'started' }] } }),
        resultLine({ result: 'The workflow is running in the background.' }),
      ].join('\n');
      assert.equal(parseClaudeStreamOutput(stdout).workflowUnfinished, true);
    },
  },
  {
    name: 'claude runner: a stream cut off after an interim error_max_turns with a pending task is CLAUDE_WORKFLOW_UNFINISHED',
    async run() {
      const stdout = [
        workflowLaunchLine(),
        JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'w1' }),
        resultLine({ result: '', isError: true, subtype: 'error_max_turns' }),
        '',
      ].join('\n');
      const { promise } = await stageWith({ stdout, code: 1 });
      assert.equal((await rejection(promise)).code, 'CLAUDE_WORKFLOW_UNFINISHED');
    },
  },
  {
    name: 'claude runner: error_max_turns then the workflow final result uses the final result',
    async run() {
      const stdout = [
        workflowLaunchLine(),
        JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'w1' }),
        resultLine({ result: '', isError: true, subtype: 'error_max_turns' }),
        JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 'w1', status: 'completed' }),
        resultLine({ result: 'final' }),
        '',
      ].join('\n');
      const { promise } = await stageWith({ stdout });
      assert.equal((await promise).text, 'final');
    },
  },
  {
    name: 'claude runner: ambient tasks never hold an answer back',
    async run() {
      const stdout = [
        JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'a1', ambient: true }),
        JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'a1', ambient: true }] }),
        resultLine({ result: 'answer' }),
        '',
      ].join('\n');
      const { promise } = await stageWith({ stdout });
      assert.equal((await promise).text, 'answer');
    },
  },
  {
    name: 'claude runner: a timeout while a workflow runs is CLAUDE_WORKFLOW_UNFINISHED',
    async run() {
      const { calls, spawnImpl } = fakeSpawnFactory();
      const timers = [];
      const promise = runClaudeStage({
        text: 't', binary: '/bin/claude', env: {}, cwd: '/tmp', spawnImpl, timeoutMs: 3 * 60_000,
        setTimeoutImpl: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeoutImpl: () => {},
      });
      calls[0].child.stdout.write(`${workflowLaunchLine()}\n${JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'w1' })}\n${resultLine({ result: 'stub' })}\n`);
      await new Promise(resolve => setImmediate(resolve));
      timers[0].fn();
      const error = await rejection(promise);
      assert.equal(error.code, 'CLAUDE_WORKFLOW_UNFINISHED');
      assert.equal(error.message, 'Claude\'s workflow did not finish within 3 minutes, so its answer was not used.');
      assert.deepEqual(calls[0].child.kills, ['SIGTERM']);
    },
  },
  {
    name: 'claude runner: the default stage timeout is 45 minutes',
    run() {
      assert.equal(CLAUDE_STAGE_TIMEOUT_MS, 45 * 60_000);
    },
  },
  {
    name: 'claude runner: a CLI stage runs as the active account, and a usage limit names that account, its window and its reset',
    async run() {
      const limit = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_900_000_000, rateLimitType: 'five_hour' } });
      const { calls, spawnImpl } = fakeSpawnFactory();
      const promise = runClaudeStage({
        text: 't', binary: '/bin/claude', env: { PATH: '/bin' }, cwd: '/tmp', spawnImpl,
        accountEnv: env => ({ env: { ...env, CLAUDE_CONFIG_DIR: '/accounts/second' }, accountId: 'acct-0000000b' }),
      });
      assert.equal(calls[0].options.env.CLAUDE_CONFIG_DIR, '/accounts/second');
      finishChild(calls[0].child, { stdout: `${limit}\n${resultLine({ result: "You've hit your limit", isError: true })}\n`, code: 1 });
      const error = await rejection(promise);
      assert.equal(error.code, 'CLAUDE_USAGE_LIMIT');
      assert.deepEqual([error.detail.accountId, error.detail.resetsAt, error.detail.limitType], ['acct-0000000b', 1_900_000_000_000, 'five_hour']);
    },
  },
  {
    name: 'claude runner: quitting the app kills a running CLI stage, and a finished one leaves no exit listener',
    async run() {
      const before = process.listeners('exit');
      const { calls, spawnImpl } = fakeSpawnFactory();
      const promise = runClaudeStage({ text: 't', binary: '/bin/claude', env: {}, cwd: '/tmp', spawnImpl });
      const added = process.listeners('exit').filter(listener => !before.includes(listener));
      assert.equal(added.length, 1);
      added[0]();
      assert.deepEqual(calls[0].child.kills, ['SIGKILL']);
      finishChild(calls[0].child, { stdout: `${resultLine()}\n` });
      await promise;
      assert.equal(process.listeners('exit').length, before.length);
    },
  },
];
