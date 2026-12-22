// One stateless text call through the local `offload complete` CLI (DeepSeek).
// Interview Q&A resends its whole message list on every call, so no session file
// is kept. Failures throw ClaudeRunnerError codes (OFFLOAD_*); no routed call
// falls back to Claude.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { CLAUDE_HANDOFF_SYSTEM_PROMPT, ClaudeRunnerError } from './claudeApplicationRunner.js';
import { offloadReasoning } from './aiCallProviders.js';

const OFFLOAD_DEFAULT_BIN = path.join(os.homedir(), '.local/bin/offload');
const OFFLOAD_MAX_TOKENS = 32000;
const OFFLOAD_TIMEOUT_MS = 900000;
const OUTPUT_CAP_BYTES = 16 * 1024 * 1024;

/** The CLI path: an explicit option, then INFINITE_CANVAS_OFFLOAD_BIN, then the installed default. */
function resolveOffloadBin(binPath, env = process.env) {
  if (typeof binPath === 'string' && binPath) return binPath;
  const fromEnv = env?.INFINITE_CANVAS_OFFLOAD_BIN;
  return typeof fromEnv === 'string' && fromEnv ? fromEnv : OFFLOAD_DEFAULT_BIN;
}

function parseResultLine(stdout) {
  const lines = stdout.split('\n').map(line => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const value = JSON.parse(lines[i]);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch { /* try an earlier line */ }
  }
  return null;
}

function unavailable(message, cause) {
  return new ClaudeRunnerError('OFFLOAD_UNAVAILABLE', message, cause ? { cause: String(cause).slice(0, 200) } : undefined);
}

// The installed CLI is a `#!/usr/bin/env node` script. An app opened from
// Finder has no node on its PATH, so the launcher fails with "env: node: No
// such file" and every routed stage would fail. With a
// nodePath (production passes the app's own executable), the script is run by
// that interpreter instead; ELECTRON_RUN_AS_NODE makes Electron act as Node.
function spawnCommand(binPath, nodePath) {
  if (!nodePath) return { command: binPath, args: ['complete'], options: { stdio: ['pipe', 'pipe', 'pipe'] } };
  return {
    command: nodePath,
    args: [fs.realpathSync(binPath), 'complete'],
    options: { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
  };
}

function exchange({ spawnImpl, binPath, nodePath, request, signal }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      const { command, args, options } = spawnCommand(binPath, nodePath);
      child = spawnImpl(command, args, options);
    } catch (error) {
      reject(unavailable('The offload CLI could not be started.', error?.code || error?.message));
      return;
    }
    let stdout = '';
    // A multi-byte character can straddle two chunks; decode statefully so it is not corrupted.
    const decoder = new StringDecoder('utf8');
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    function onAbort() {
      // The CLI prints a `cancelled` result after SIGTERM, which settles the call.
      try { child.kill('SIGTERM'); } catch { /* already exited */ }
    }
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.on('error', error => finish(reject, unavailable('The offload CLI could not be run.', error?.code || error?.message)));
    child.stdout?.on('data', chunk => {
      if (stdout.length < OUTPUT_CAP_BYTES) stdout += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    });
    child.stderr?.on?.('data', () => { /* diagnostics may echo prompts; never kept */ });
    child.on('close', () => {
      stdout += decoder.end();
      const result = parseResultLine(stdout);
      if (result) finish(resolve, result);
      // A call the person cancelled whose CLI died without printing its `cancelled` result is still a cancellation.
      else if (signal?.aborted) finish(reject, new ClaudeRunnerError('CLAUDE_CANCELLED', 'Offload run was cancelled.'));
      else finish(reject, unavailable('The offload CLI returned no readable result.'));
    });
    child.stdin?.on?.('error', () => { /* a dead child is reported by close */ });
    try {
      child.stdin.write(JSON.stringify(request));
      child.stdin.end();
    } catch (error) {
      finish(reject, unavailable('The offload CLI did not accept its request.', error?.code || error?.message));
    }
  });
}

/** Sends one request to `offload complete` and returns the parsed result object. */
export async function runOffloadComplete({ request, binPath, nodePath = null, spawnImpl = childProcess.spawn, signal } = {}) {
  return exchange({ spawnImpl, binPath: resolveOffloadBin(binPath), nodePath, request, signal });
}

export function offloadFailure(result) {
  const info = result?.error && typeof result.error === 'object' ? result.error : {};
  const rawCode = typeof info.code === 'string' ? info.code : '';
  const message = typeof info.message === 'string' && info.message ? info.message.slice(0, 400) : 'The offload call failed.';
  const detail = {
    offloadCode: rawCode || null,
    retryable: info.retryable === true,
    httpStatus: Number.isInteger(info.httpStatus) ? info.httpStatus : null,
    providerRequestId: typeof info.providerRequestId === 'string' ? info.providerRequestId : null,
    latencyMs: Number.isFinite(result?.latencyMs) ? result.latencyMs : null,
    costUsd: typeof result?.costUsd === 'number' ? result.costUsd : null,
  };
  if (rawCode.toLowerCase() === 'cancelled') return new ClaudeRunnerError('CLAUDE_CANCELLED', message, detail);
  const suffix = rawCode.toUpperCase().replace(/[^A-Z0-9]+/gu, '_').replace(/^_+|_+$/gu, '');
  // Nothing falls back to Claude for a routed call, so the person is told what to do about an empty balance.
  if (suffix === 'CREDIT_EXHAUSTED') return new ClaudeRunnerError('OFFLOAD_CREDIT_EXHAUSTED', 'DeepSeek credit is exhausted. Top up DeepSeek, then retry; saved progress is kept.', detail);
  return new ClaudeRunnerError(`OFFLOAD_${suffix || 'ERROR'}`, message, detail);
}

/** The error for a successful call whose answer text is blank. */
function offloadEmptyAnswer(result) {
  return new ClaudeRunnerError('OFFLOAD_EMPTY', 'The offload provider returned an empty answer.', {
    offloadCode: 'empty', latencyMs: Number.isFinite(result?.latencyMs) ? result.latencyMs : null,
    costUsd: typeof result?.costUsd === 'number' ? result.costUsd : null });
}

/** The CLI's usage counters in the Claude usage shape. */
function offloadUsage(result) {
  const raw = result?.usage && typeof result.usage === 'object' ? result.usage : {};
  return {
    input_tokens: raw.cacheMissTokens ?? 0,
    cache_read_input_tokens: raw.cacheHitTokens ?? 0,
    output_tokens: raw.outputTokens ?? 0,
    reasoning_tokens: raw.reasoningTokens ?? 0,
    provider_usage: raw,
  };
}

/** The CLI reasoning request for a level, after the cancel pre-check. Throws the runner's OFFLOAD_* and CLAUDE_CANCELLED codes. */
function offloadRequestReasoning(reasoning, signal) {
  let request;
  try { request = offloadReasoning(reasoning ?? 'high'); } catch {
    throw new ClaudeRunnerError('OFFLOAD_INVALID_REQUEST', 'The offload reasoning level is not valid.');
  }
  if (signal?.aborted) throw new ClaudeRunnerError('CLAUDE_CANCELLED', 'Offload run was cancelled.');
  return request;
}

/** The result fields shared by every answered offload call. */
function offloadAnswerFields(result, route) {
  return {
    model: typeof result.model === 'string' ? result.model : route,
    durationMs: Number.isFinite(result.latencyMs) ? result.latencyMs : null,
    usage: offloadUsage(result),
    costUsd: typeof result.costUsd === 'number' ? result.costUsd : undefined,
    provider: 'offload',
    route,
  };
}

/** The handoff system prompt (plus any shared reference) and the user text, as CLI messages. */
export function handoffMessages({ text, systemAppend = '' }) {
  return [
    { role: 'system', content: CLAUDE_HANDOFF_SYSTEM_PROMPT + (systemAppend ? `\n\n${systemAppend}` : '') },
    { role: 'user', content: String(text ?? '') },
  ];
}

export async function offloadTextCall({
  messages, route, reasoning, tag, signal, maxTokens = OFFLOAD_MAX_TOKENS, timeoutMs = OFFLOAD_TIMEOUT_MS,
  binPath, nodePath = process.execPath, spawnImpl = childProcess.spawn, caller = 'infinite-canvas',
} = {}) {
  const reasoningRequest = offloadRequestReasoning(reasoning, signal);
  const request = {
    version: 1, route, messages, maxTokens, reasoning: reasoningRequest, timeoutMs,
    caller, tag: String(tag ?? 'text'),
  };
  const result = await runOffloadComplete({ request, binPath, nodePath, spawnImpl, signal });
  if (result?.ok !== true) throw offloadFailure(result);
  if (result.finishReason === 'tool_calls') {
    throw new ClaudeRunnerError('OFFLOAD_UNSUPPORTED', 'The offload provider asked for tools this call cannot run.', {
      offloadCode: 'tool_calls', latencyMs: Number.isFinite(result.latencyMs) ? result.latencyMs : null,
      costUsd: typeof result.costUsd === 'number' ? result.costUsd : null });
  }
  const answer = typeof result.text === 'string' ? result.text : '';
  if (!answer.trim()) {
    throw offloadEmptyAnswer(result);
  }
  return {
    text: answer,
    ...offloadAnswerFields(result, route),
    reasoning,
  };
}
