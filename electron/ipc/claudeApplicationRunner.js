// Headless Claude Code CLI stage for the Interview Helper, plus what it shares
// with the SDK stage (claudeApplicationSdkStage.js): the error type, the
// failure classification, the tool rules and the background-workflow tracking.
// Failures are final: there is no automatic retry, no fallback and no waiting
// here. This module imports no 'electron' API itself; everything
// environment-specific is injected so it can be tested with fakes.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { applyClaudeAccountEnv } from './claudeAccounts.js';
import { findClaudeBinaryCandidate } from './claudeBinaryCandidates.js';
import { CLAUDE_OUTPUT_TOKENS, CLAUDE_PROMPT_TOO_LONG } from './claudePromptLimit.js';
import { clipText, claudeResetTimeMs, describeClaudeSdkMessage } from './claudeTaskActivity.js';
import { CLAUDE_OPUS_MODEL, CLAUDE_SONNET_MODEL } from './careerWritingCore.js';

// The profile when a caller names none.
const CLAUDE_DEFAULT_MODEL = CLAUDE_SONNET_MODEL;
const CLAUDE_DEFAULT_EFFORT = 'high';
// Claude Code's aliases for the newest model in each line, so a new Sonnet or
// Opus release is used without a code change. The answer is checked by family.
const MODEL_FAMILIES = Object.freeze({
  [CLAUDE_SONNET_MODEL]: Object.freeze({ label: 'Sonnet', id: /^claude-sonnet-/ }),
  [CLAUDE_OPUS_MODEL]: Object.freeze({ label: 'Opus', id: /^claude-opus-/ }),
  haiku: Object.freeze({ label: 'Haiku', id: /^claude-haiku-/ }),
});

/** The model id in a run's modelUsage that belongs to the requested family, or null. */
export function answeringModel(requested, models) {
  const family = MODEL_FAMILIES[requested];
  const list = Array.isArray(models) ? models : [];
  return list.find(id => (family ? family.id.test(id) : id === requested)) || null;
}

// Normal Opus write stages take 5-7 minutes; the cap leaves room for Claude
// Code's own recovery after a cut-off API stream.
export const CLAUDE_STAGE_TIMEOUT_MS = 45 * 60_000;
// Appended to every CLI invocation so Claude replies in the format the app's
// validator accepts (no prose around a JSON answer).
export const CLAUDE_HANDOFF_SYSTEM_PROMPT = 'You are answering a structured handoff from a desktop application. When the message asks for a JSON object, reply with only that JSON object, optionally inside one json code fence, with no text before or after it. When it asks for plain text, reply with only the requested text.';
export const OUTPUT_CAP_BYTES = 16 * 1024 * 1024;
const KILL_GRACE_MS = 5000;

export const CLAUDE_MESSAGES = Object.freeze({
  missing: 'Claude Code is not installed or not on PATH. Install it and sign in with your Claude subscription, then retry.',
  usage: 'Claude usage limit reached. Retry this application after your limit resets.',
  promptTooLong: 'This AI request is too large for Claude to accept.',
  login: 'Claude Code is not signed in. Run claude in a terminal and sign in with your Claude subscription, then retry.',
  timeout: minutes => `Claude did not finish this stage within ${minutes} minutes.`,
  workflowTimeout: minutes => `Claude's workflow did not finish within ${minutes} minutes, so its answer was not used.`,
  cancelled: 'Claude run was cancelled.',
});
export const CLAUDE_SAFEGUARD_MESSAGE = 'Claude\'s safeguards stopped this request. This can be a false alarm on a normal job posting, so retrying may pass. The provider message is in the private run log.';

export class ClaudeRunnerError extends Error {
  constructor(code, message, detail, result) {
    super(message);
    this.name = 'ClaudeRunnerError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
    // Only the terminal result's plain text belongs here, never the stream's
    // assistant/thinking blocks, signatures, or transcript.
    if (typeof result === 'string') this.result = result;
  }
}

// Ultracode is a setting, not an effort level: `--effort ultracode` would force
// xhigh, while this setting leaves each stage's own effort in place.
export const CLAUDE_ULTRACODE_SETTINGS = Object.freeze({ ultracode: true });
// Ultracode orchestrates through the Workflow tool, so a call that opts into it
// is offered Workflow. Under --restricted the workflow's agents get no file, shell or web tools.
// Off by default since 2026-11-09 (see claudeApplicationSdkStage.js).
export const CLAUDE_WORKFLOW_TOOL = 'Workflow';
export const CLAUDE_WORKFLOW_UNFINISHED = 'CLAUDE_WORKFLOW_UNFINISHED';
export const CLAUDE_WORKFLOW_UNFINISHED_MESSAGE = 'Claude\'s workflow did not finish, so its answer was not used.';

/** A comma list or an array of tool names, trimmed and without blanks. */
function splitToolList(tools) {
  return (Array.isArray(tools) ? tools : String(tools ?? '').split(','))
    .map(name => String(name).trim()).filter(Boolean);
}

/** The offered tools plus Workflow, from a comma list or an array. */
export function withWorkflowTool(tools) {
  const list = splitToolList(tools);
  return list.includes(CLAUDE_WORKFLOW_TOOL) ? list : [...list, CLAUDE_WORKFLOW_TOOL];
}

// Claude's own web search is never used by this app: every AI web search goes
// through Parallel Search's MCP tools (mcp__parallel__*).
export const BUILT_IN_WEB_TOOLS = Object.freeze(['WebSearch', 'WebFetch']);
export const CLAUDE_BUILT_IN_WEB_TOOL_REFUSED = 'CLAUDE_BUILT_IN_WEB_TOOL_REFUSED';
export const CLAUDE_BUILT_IN_WEB_TOOL_REFUSED_MESSAGE = 'Claude\'s built-in web search is disabled in this app; web research uses Parallel Search.';

/**
 * Throws unless every offered tool is something other than a built-in web tool.
 * Only an explicit allowBuiltInWebTools (the measurement scripts' built-in arm)
 * lets WebSearch/WebFetch through.
 */
export function assertNoBuiltInWebTools(tools, allowBuiltInWebTools = false) {
  if (allowBuiltInWebTools === true) return;
  const refused = splitToolList(tools).filter(name => BUILT_IN_WEB_TOOLS.some(tool => tool.toLowerCase() === name.toLowerCase()));
  if (refused.length === 0) return;
  throw new ClaudeRunnerError(CLAUDE_BUILT_IN_WEB_TOOL_REFUSED, CLAUDE_BUILT_IN_WEB_TOOL_REFUSED_MESSAGE, {
    tools: refused,
    allowed: [...BUILT_IN_WEB_TOOLS],
  });
}

const TASK_END_STATUSES = new Set(['completed', 'failed', 'killed', 'stopped']);

function mainThreadBlocks(event, type) {
  if (event?.type !== type || event.parent_tool_use_id || event.agent_id) return [];
  return Array.isArray(event.message?.content) ? event.message.content.filter(block => block && typeof block === 'object') : [];
}

/**
 * Tells a run's real answer from the stub Claude writes after launching a
 * background workflow. A headless run then emits two results: the stub ("the
 * workflow is running in the background") and, after the task notification
 * starts another turn, the real answer. A result is provisional when its turn
 * launched a workflow or while any background task is still running; the
 * stub can arrive after the task already finished, so the launch itself must
 * count, not only the live task set. A Workflow call whose tool result is an
 * error (an invalid script, say) started nothing, so no follow-up turn will
 * come and the answer that follows it in the same turn is the real one.
 */
export function createClaudeBackgroundTasks() {
  const live = new Set();
  const ended = new Set();
  const foreground = new Set();
  // Workflow calls of the current turn that have not failed.
  const launches = new Set();
  let provisionalSeen = false;
  const start = id => { if (id && !ended.has(id)) live.add(id); };
  const end = id => { if (!id) return; live.delete(id); foreground.delete(id); ended.add(id); };
  return {
    observe(event) {
      if (!event || typeof event !== 'object') return;
      for (const block of mainThreadBlocks(event, 'assistant')) {
        if (block.type === 'tool_use' && block.name === CLAUDE_WORKFLOW_TOOL) launches.add(String(block.id ?? `workflow-${launches.size}`));
      }
      for (const block of mainThreadBlocks(event, 'user')) {
        if (block.type === 'tool_result' && block.is_error === true) launches.delete(String(block.tool_use_id ?? ''));
      }
      if (event.type !== 'system') return;
      const id = typeof event.task_id === 'string' ? event.task_id : null;
      if (event.subtype === 'task_started') {
        // Housekeeping tasks never start another turn, so they cannot hold an answer back.
        if (event.ambient === true || event.skip_transcript === true) return;
        if (event.is_backgrounded === false) { if (id && !ended.has(id)) foreground.add(id); return; }
        start(id);
      } else if (event.subtype === 'task_updated') {
        if (TASK_END_STATUSES.has(event.patch?.status)) end(id);
        else if (event.patch?.is_backgrounded === true && foreground.has(id)) { foreground.delete(id); start(id); }
      } else if (event.subtype === 'task_notification') {
        end(id);
      } else if (event.subtype === 'background_tasks_changed' && Array.isArray(event.tasks)) {
        // A level signal with replace semantics: anything missing has ended.
        const current = new Set(event.tasks
          .filter(task => task && task.ambient !== true && typeof task.task_id === 'string')
          .map(task => task.task_id));
        for (const id of [...live]) if (!current.has(id)) end(id);
        for (const id of current) { foreground.delete(id); start(id); }
      }
    },
    /** Classify a result frame; true when it is provisional (a stub). Error results are never stubs. */
    settle(result) {
      const isError = result?.is_error === true || (typeof result?.subtype === 'string' && result.subtype !== 'success');
      const provisional = !isError && (launches.size > 0 || live.size > 0);
      launches.clear();
      if (provisional) provisionalSeen = true;
      return provisional;
    },
    get pending() { return live.size; },
    /** True once a stub arrived or while a task runs: a cut-off run then lost the workflow's answer. */
    get workflowStarted() { return provisionalSeen || live.size > 0; },
  };
}

export function claudeCliArgs({
  model = CLAUDE_DEFAULT_MODEL,
  effort = CLAUDE_DEFAULT_EFFORT,
  sessionId,
  resume = false,
  // A stage that opts into ultracode is offered Workflow; research gets Parallel
  // Search's MCP tools (mcp__parallel__*) instead, because Claude's built-in web
  // tools (search/fetch) are refused here. No file or shell tools.
  tools = '', partialMessages = false,
  // Only a measurement script's built-in comparison arm sets this.
  allowBuiltInWebTools = false,
  // Ultracode is a setting that only acts through Workflow; off unless a stage opts in.
  ultracode = false } = {}) {
  assertNoBuiltInWebTools(tools, allowBuiltInWebTools);
  let sessionArgs = [];
  if (typeof sessionId === 'string' && sessionId.length > 0) {
    sessionArgs = resume === true ? ['--resume', sessionId] : ['--session-id', sessionId];
  }
  const offered = (ultracode === true
    ? withWorkflowTool(tools)
    : splitToolList(tools).filter(name => name !== CLAUDE_WORKFLOW_TOOL)).join(',');
  return [
    '-p',
    ...sessionArgs,
    '--model', model,
    '--effort', effort,
    '--append-system-prompt', CLAUDE_HANDOFF_SYSTEM_PROMPT,
    '--restricted',
    '--strict-mcp-config',
    ...(ultracode === true ? ['--settings', JSON.stringify(CLAUDE_ULTRACODE_SETTINGS)] : []),
    // An empty list is the CLI's "no tools" when a stage has none.
    '--tools', offered,
    // Headless runs cannot prompt, so an offered tool must also be allowed.
    '--allowedTools', offered,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    ...(partialMessages ? ['--include-partial-messages'] : []),
  ];
}

function defaultIsExecutable(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveClaudeBinary({ env = process.env, homedir = '', isExecutable = defaultIsExecutable } = {}) {
  const found = findClaudeBinaryCandidate({ env, home: homedir, isExecutable });
  if (found) return found;
  throw new ClaudeRunnerError('CLAUDE_CLI_MISSING', CLAUDE_MESSAGES.missing);
}

// Anthropic's official maximum output per call for the latest Haiku, Sonnet and
// Opus models (platform.claude.com/docs/en/models/overview). Every Claude child
// is told to use all of it, so batch sizes derived from that limit can be met.
export const CLAUDE_MAX_OUTPUT_TOKENS = String(CLAUDE_OUTPUT_TOKENS);

// Inherited from a Claude desktop session; each one names that session's account,
// socket or OAuth grant. CLAUDE_CONFIG_DIR belongs to the account layer instead.
const DESKTOP_IDENTITY_VARS = new Set([
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_ACCOUNT_UUID',
  'CLAUDE_CODE_ORGANIZATION_UUID',
  'CLAUDE_CODE_USER_EMAIL',
  'CLAUDE_CODE_OAUTH_SCOPES',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_CHILD_SESSION',
]);

export function claudeChildEnv(env = {}, binaryDir = '') {
  const out = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_CODE_USE_')) continue;
    // Desktop-session identity must not follow the app's child: it would run as
    // whichever account launched the desktop app, not the account we chose.
    if (DESKTOP_IDENTITY_VARS.has(key)) continue;
    out[key] = value;
  }
  out.CLAUDE_CODE_MAX_OUTPUT_TOKENS = CLAUDE_MAX_OUTPUT_TOKENS;
  if (binaryDir) out.PATH = out.PATH ? `${binaryDir}${path.delimiter}${out.PATH}` : binaryDir;
  return out;
}

export function buildClaudeInputMessage({ text, pageImages } = {}) {
  const content = [{ type: 'text', text: String(text ?? '') }];
  const images = Array.isArray(pageImages) ? pageImages : [];
  images.forEach((image, i) => {
    content.push({ type: 'text', text: image?.label || `Page image ${i + 1}: candidate ${image?.candidateId}, ${image?.document}` });
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: image?.mimeType || 'image/png', data: image?.data },
    });
  });
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;
}

/** `{ resetsAt, limitType }` of a rejected rate-limit frame, or null for any other frame. */
export function claudeRateLimit(message) {
  const info = message?.type === 'rate_limit_event' ? message.rate_limit_info : null;
  if (info?.status !== 'rejected') return null;
  return { resetsAt: claudeResetTimeMs(info.resetsAt), limitType: typeof info.rateLimitType === 'string' ? clipText(info.rateLimitType, 40) : null };
}

/** The last result of a stream-json run, with whether a workflow left it unfinished. */
function readClaudeStream(stdoutText) {
  const tasks = createClaudeBackgroundTasks();
  let last = null;
  let provisional = false;
  let limit = null;
  for (const raw of String(stdoutText ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    tasks.observe(obj);
    limit = claudeRateLimit(obj) ?? limit;
    if (obj.type !== 'result') continue;
    provisional = tasks.settle(obj);
    last = obj;
  }
  return { last, provisional, limit, pendingTasks: tasks.pending, workflowStarted: tasks.workflowStarted };
}

export function parseClaudeStreamOutput(stdoutText) {
  return parsedClaudeStream(readClaudeStream(stdoutText));
}

function parsedClaudeStream({ last: obj, provisional, pendingTasks }) {
  if (!obj) return null;
  const isError = obj.is_error === true || obj.subtype !== 'success';
  // The CLI reports the run's spend here; callers record it against the step.
  const costUsd = obj.total_cost_usd;
  const usage = obj.usage;
  return {
    isError,
    subtype: obj.subtype,
    result: typeof obj.result === 'string' ? obj.result : '',
    apiErrorStatus: obj.api_error_status ?? null,
    models: Object.keys(obj.modelUsage || {}),
    sessionId: obj.session_id,
    durationMs: obj.duration_ms,
    ...(typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0 ? { costUsd } : {}),
    ...(usage && typeof usage === 'object' && !Array.isArray(usage) ? { usage } : {}),
    // The stub after a workflow launch is never the answer.
    ...(!isError && (provisional || pendingTasks > 0) ? { workflowUnfinished: true } : {}),
  };
}

const USAGE_RE = /usage limit|limit reached|hit your limit|rate.?limit|out of (extra )?usage/i;
const PROMPT_TOO_LONG_RE = /prompt is too long|exceed context limit/i;
const LOGIN_RE = /not logged in|log ?in|\/login|authenticat|credential|invalid api key/i;
// These are provider error sentences, not a keyword detector. A normal answer
// or an incidental mention of safeguards cannot establish a blocked request.
const SAFEGUARD_ERROR_RE = /^(?:API Error:\s*)?(?:(?:Opus|Sonnet|Haiku)\s+\d+(?:\.\d+)*['’]s safeguards flagged this message\b|Your (?:request|message) (?:was|has been) blocked by (?:our |the )?safeguards\b)/iu;

function plainSafeguardStderr(stderr) {
  const text = stderr.trim();
  if (!SAFEGUARD_ERROR_RE.test(text)) return '';
  // Only a recognized plain provider error may be retained from stderr. Do
  // not bring along any following JSON stream record or reasoning block.
  const lines = text.split(/\r?\n/u);
  const streamAt = lines.findIndex(line => /^\s*(?:\[|\{|<\/?(?:thinking|analysis|redacted_thinking)\b)/iu.test(line));
  return (streamAt < 0 ? lines : lines.slice(0, streamAt)).join('\n').trim();
}

export function classifyClaudeFailure({ parsed, stderr, exitCode } = {}) {
  const resultText = typeof parsed?.result === 'string' ? parsed.result : '';
  const stderrText = String(stderr ?? '');
  const combined = `${resultText}\n${stderrText}`;
  const clipped = clipText(resultText.trim() ? resultText : stderrText);
  const detail = { exitCode: exitCode ?? null, subtype: parsed?.subtype ?? null, apiErrorStatus: parsed?.apiErrorStatus ?? null,
    models: parsed?.models ?? [], durationMs: parsed?.durationMs ?? null };
  if (parsed?.apiErrorStatus === 429 || USAGE_RE.test(combined)) {
    return new ClaudeRunnerError('CLAUDE_USAGE_LIMIT', clipped ? `${CLAUDE_MESSAGES.usage} (${clipped})` : CLAUDE_MESSAGES.usage, detail, resultText);
  }
  if (LOGIN_RE.test(combined)) {
    return new ClaudeRunnerError('CLAUDE_NOT_SIGNED_IN', CLAUDE_MESSAGES.login, detail, resultText);
  }
  // Retrying cannot help: the same prompt gets the same answer.
  if (PROMPT_TOO_LONG_RE.test(combined)) {
    return new ClaudeRunnerError(CLAUDE_PROMPT_TOO_LONG, CLAUDE_MESSAGES.promptTooLong, detail, resultText);
  }
  const providerText = resultText.trim() || plainSafeguardStderr(stderrText);
  if (SAFEGUARD_ERROR_RE.test(providerText)) {
    const category = providerText.match(/\bDetails:\s*`\[([a-z][a-z_]{0,79})\]`/u)?.[1];
    const requestId = providerText.match(/\bRequest ID:\s*(req_[A-Za-z0-9]{8,120})\b/u)?.[1];
    const messageId = providerText.match(/\bMessage ID:\s*(msg_[A-Za-z0-9]{8,120})\b/u)?.[1];
    return new ClaudeRunnerError('CLAUDE_SAFEGUARD_BLOCKED', CLAUDE_SAFEGUARD_MESSAGE,
      { ...detail, ...(category ? { refusalCategory: category } : {}), ...(requestId ? { requestId } : {}), ...(messageId ? { messageId } : {}) },
      resultText.trim() ? resultText : providerText);
  }
  return new ClaudeRunnerError(
    'CLAUDE_ERROR',
    `Claude Code failed (exit ${exitCode ?? 'unknown'})${clipped ? `: ${clipped}` : ''}`,
    detail,
    resultText,
  );
}

export function runClaudeStage({
  text,
  pageImages,
  signal,
  binary,
  env,
  cwd,
  model = CLAUDE_DEFAULT_MODEL,
  effort = CLAUDE_DEFAULT_EFFORT,
  sessionId,
  resume = false,
  tools = '',
  // Only a measurement script's built-in comparison arm sets this.
  allowBuiltInWebTools = false,
  // Passed straight through: only true adds the ultracode setting and Workflow.
  ultracode = false,
  onActivity = null,
  spawnImpl = childProcess.spawn,
  // Every call routes through the account layer (as the SDK stage does), so a
  // caller's cached env still runs as the account that is active now.
  accountEnv = applyClaudeAccountEnv,
  timeoutMs = CLAUDE_STAGE_TIMEOUT_MS,
  setTimeoutImpl = globalThis.setTimeout,
  clearTimeoutImpl = globalThis.clearTimeout,
} = {}) {
  return new Promise((resolve, reject) => {
    // Refused before anything is spawned: no app stage may offer WebSearch or WebFetch.
    try {
      assertNoBuiltInWebTools(tools, allowBuiltInWebTools);
    } catch (error) {
      reject(error);
      return;
    }
    if (signal?.aborted) {
      reject(new ClaudeRunnerError('CLAUDE_CANCELLED', CLAUDE_MESSAGES.cancelled));
      return;
    }
    let child;
    let accountId = null;
    try {
      const bound = accountEnv(env) || {};
      accountId = typeof bound.accountId === 'string' ? bound.accountId : null;
      child = spawnImpl(binary, claudeCliArgs({ model, effort, sessionId, resume, tools, ultracode, allowBuiltInWebTools, partialMessages: typeof onActivity === 'function' }), { cwd, env: bound.env ?? env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      reject(error?.code === 'ENOENT'
        ? new ClaudeRunnerError('CLAUDE_CLI_MISSING', CLAUDE_MESSAGES.missing)
        : new ClaudeRunnerError('CLAUDE_ERROR', `Claude Code could not start: ${clipText(error?.message || error)}`));
      return;
    }

    let settled = false;
    let timer = null;
    let killTimer = null;
    let killed = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    const stdoutDecoder = new StringDecoder('utf8');
    let activityTail = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const onAbort = () => {
      killChild();
      finish(new ClaudeRunnerError('CLAUDE_CANCELLED', CLAUDE_MESSAGES.cancelled));
    };

    // Liveness only: the answer is still parsed from the whole output on close.
    function reportActivity(buffer) {
      if (typeof onActivity !== 'function') return;
      activityTail += stdoutDecoder.write(buffer);
      const lines = activityTail.split('\n');
      activityTail = lines.pop();
      for (const line of lines) {
        try { onActivity(describeClaudeSdkMessage(JSON.parse(line))); } catch { /* not a whole frame */ }
      }
    }

    function killChild() {
      if (killed) return;
      killed = true;
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      killTimer = setTimeoutImpl(() => {
        killTimer = null;
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }, KILL_GRACE_MS);
      killTimer?.unref?.();
    }

    // Quitting must not leave a CLI running, and spending, behind the app.
    const onExit = () => { try { child.kill('SIGKILL'); } catch { /* already gone */ } };

    function finish(error, value) {
      if (settled) return;
      settled = true;
      if (timer !== null) { clearTimeoutImpl(timer); timer = null; }
      signal?.removeEventListener?.('abort', onAbort);
      if (error) reject(error); else resolve(value);
    }

    signal?.addEventListener?.('abort', onAbort, { once: true });
    process.once('exit', onExit);
    timer = setTimeoutImpl(() => {
      timer = null;
      killChild();
      const minutes = Math.round(timeoutMs / 60000);
      const stream = readClaudeStream(Buffer.concat(stdoutChunks).toString('utf8'));
      finish(stream.workflowStarted
        ? new ClaudeRunnerError(CLAUDE_WORKFLOW_UNFINISHED, CLAUDE_MESSAGES.workflowTimeout(minutes))
        : new ClaudeRunnerError('CLAUDE_TIMEOUT', CLAUDE_MESSAGES.timeout(minutes)));
    }, timeoutMs);
    timer?.unref?.();

    child.on('error', error => {
      // A failed spawn need not be followed by 'close'.
      if (child.pid === undefined) process.removeListener('exit', onExit);
      if (error?.code === 'ENOENT') finish(new ClaudeRunnerError('CLAUDE_CLI_MISSING', CLAUDE_MESSAGES.missing));
      else finish(new ClaudeRunnerError('CLAUDE_ERROR', `Claude Code could not run: ${clipText(error?.message || error)}`));
    });

    child.stdout?.on('data', chunk => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      stdoutBytes += buffer.length;
      if (stdoutBytes > OUTPUT_CAP_BYTES) {
        killChild();
        finish(new ClaudeRunnerError('CLAUDE_ERROR', 'Claude Code produced more than 16 MB of output.'));
        return;
      }
      stdoutChunks.push(buffer);
      reportActivity(buffer);
    });
    child.stderr?.on('data', chunk => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      stderrBytes += buffer.length;
      if (stderrBytes > OUTPUT_CAP_BYTES) {
        killChild();
        finish(new ClaudeRunnerError('CLAUDE_ERROR', 'Claude Code produced more than 16 MB of error output.'));
        return;
      }
      stderrChunks.push(buffer);
    });

    child.on('close', (code, closeSignal) => {
      process.removeListener('exit', onExit);
      if (killTimer !== null) { clearTimeoutImpl(killTimer); killTimer = null; }
      if (settled) return;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const exitCode = code ?? (closeSignal ? closeSignal : null);
      const stream = readClaudeStream(stdout);
      const parsed = parsedClaudeStream(stream);
      const unfinishedError = () => new ClaudeRunnerError(CLAUDE_WORKFLOW_UNFINISHED, CLAUDE_WORKFLOW_UNFINISHED_MESSAGE,
        { models: parsed?.models ?? [], subtype: parsed?.subtype ?? null, apiErrorStatus: parsed?.apiErrorStatus ?? null, exitCode, durationMs: parsed?.durationMs ?? null });
      const { pendingTasks } = stream;
      if (parsed?.workflowUnfinished || (!parsed && pendingTasks > 0)) {
        finish(unfinishedError());
        return;
      }
      if (!parsed || parsed.isError || code !== 0) {
        const failure = classifyClaudeFailure({ parsed, stderr, exitCode });
        // Which account and window ran out decides what the caller waits for.
        if (failure.code === 'CLAUDE_USAGE_LIMIT') Object.assign(failure.detail, { accountId, ...stream.limit });
        // An interim error (error_max_turns while the workflow runs) followed
        // by a cut-off stream lost the workflow's answer. Usage, sign-in,
        // prompt-size and safeguard failures keep their own classification.
        finish(failure.code === 'CLAUDE_ERROR' && pendingTasks > 0 ? unfinishedError() : failure);
        return;
      }
      const answered = answeringModel(model, parsed.models);
      if (!answered) {
        finish(new ClaudeRunnerError(
          'CLAUDE_WRONG_MODEL',
          `Claude answered with ${parsed.models.join(', ')} instead of ${MODEL_FAMILIES[model]?.label || model}.`,
          { models: parsed.models, subtype: parsed.subtype, apiErrorStatus: parsed.apiErrorStatus, exitCode, durationMs: parsed.durationMs },
          parsed.result,
        ));
        return;
      }
      if (!parsed.result.trim()) {
        finish(new ClaudeRunnerError('CLAUDE_ERROR', 'Claude Code returned an empty answer.',
          { models: parsed.models, subtype: parsed.subtype, apiErrorStatus: parsed.apiErrorStatus, exitCode, durationMs: parsed.durationMs }, parsed.result));
        return;
      }
      finish(null, {
        text: parsed.result,
        model: answered,
        durationMs: parsed.durationMs,
        ...(parsed.costUsd !== undefined ? { costUsd: parsed.costUsd } : {}),
        ...(parsed.usage !== undefined ? { usage: parsed.usage } : {}),
      });
    });

    if (child.stdin) {
      child.stdin.on?.('error', () => { /* a dead child reports through close */ });
      try {
        child.stdin.end(buildClaudeInputMessage({ text, pageImages }));
      } catch (error) {
        killChild();
        finish(new ClaudeRunnerError('CLAUDE_ERROR', `Claude Code input could not be written: ${clipText(error?.message || error)}`));
      }
    }
  });
}
