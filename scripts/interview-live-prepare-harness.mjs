#!/usr/bin/env node
/**
 * Plain-Node, private Interview Helper Prepare probe. Never starts Electron.
 *
 * node --import ./scripts/test-stubs/register.mjs scripts/interview-live-prepare-harness.mjs \
 *   --user-data "<dir>" --snapshot-id <id> --job-url <url> \
 *   --bundle-dir "<applied-job folder>" --out /tmp/interview-live-prep \
 *   [--transport claude|replay] [--ultracode on|off] [--ultracode-off-tasks <task,task>] \
 *   [--research native|tavily|parallel|merged] [--merge-from "<dirA>,<dirB>"] \
 *   [--merge-second tavily|parallel] [--stop-after all|brief] \
 *   [--research-profile <model>:<effort>]
 *
 * The Claude transport feeds the real Prepare handoffs (buildInterviewBrief
 * then buildInterviewPreparedAnswers) through the same headless Claude Code
 * runner and per-stage model/effort profiles as the app. --ultracode on
 * forwards ultracode:true to every stage, so one run can be compared with
 * --ultracode off (the default, as everywhere in the app).
 *
 * --research picks how the one 'interview-brief-research' call is answered.
 * The transport itself is Parallel-only for research, so native (the default)
 * is a measurement arm beside the others and answers through runClaudeSdkStage
 * directly with Claude's built-in WebSearch/WebFetch tools, no MCP servers and
 * no key; tavily calls runClaudeSdkStage with the Tavily MCP tools and
 * the qa-research profile; parallel does the same with the app's own Parallel
 * Search MCP tools and an optional Parallel key (no key is fine, Parallel runs
 * anonymously); merged researches nothing and reads the two source
 * sets from two earlier harness output dirs (--merge-from <dirA>,<dirB>, where
 * A is the built-in-search dir and B the second research dir), labelled and
 * proportionally trimmed to the research validator's maximum. --merge-second
 * picks set B's label (tavily, the default, or parallel) for that run. Every other call
 * keeps using the transport. --stop-after brief stops after final-brief.json
 * and still writes report.json and calls.jsonl.
 *
 * --research-profile <model>:<effort> answers the one research call at that
 * model/effort instead of its production profile (qa-research: opus xhigh), so
 * a cheaper research setting can be measured in the same run. Model is haiku,
 * sonnet or opus; effort is low, medium, high or xhigh. Every other stage
 * keeps its production profile, and report.json records the effective research
 * model/effort beside the production pair.
 *
 * Every Claude attempt is recorded: 001.prompt.txt / 001.response.txt and one
 * calls.jsonl line with task, stage, attempt, duration, cost, usage, Workflow
 * use and error code. Replay consumes those numbered response files verbatim
 * from --out, so a live run's transcripts replay without the CLI or network:
 * research is answered from its saved response like every other call, and an
 * attempt that saved an error fails with it again. Replay a run with the same
 * --research kind (merged or not) it was recorded with.
 * Prompts/responses and sealed artifacts contain private evidence: --out is
 * private (0700 directories/0600 files). Console output is metadata only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPathInside } from './lib/outside-repo.mjs';
import { isMainModule } from './lib/entrypoint.mjs';
import { TAVILY_RESEARCH_TOOLS, readTavilyKey, tavilyMcpServers } from './lib/tavily-arm.mjs';
import { PARALLEL_RESEARCH_TOOLS, readParallelKey, parallelMcpServers } from '../electron/ipc/parallelSearch.js';

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const WORKFLOW_TOOL = 'Workflow';
const TRANSPORTS = Object.freeze(['claude', 'replay']);
const ULTRACODE_SETTINGS = Object.freeze(['on', 'off']);
export const RESEARCH_MODES = Object.freeze(['native', 'tavily', 'parallel', 'merged']);
export const STOP_AFTER_SETTINGS = Object.freeze(['all', 'brief']);
export const MERGE_SECOND_SETTINGS = Object.freeze(['tavily', 'parallel']);
export const RESEARCH_PROFILE_MODELS = Object.freeze(['haiku', 'sonnet', 'opus']);
export const RESEARCH_PROFILE_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh']);
export const RESEARCH_TASK = 'interview-brief-research';
export const RESEARCH_STAGE = 'qa-research';
export const TAVILY_RESEARCH_MAX_TURNS = 24;
export const PARALLEL_RESEARCH_MAX_TURNS = 24;
// The built-in arm is measurement only: the app's transport never offers these.
export const NATIVE_RESEARCH_TOOLS = Object.freeze(['WebSearch', 'WebFetch']);
export const NATIVE_RESEARCH_MAX_TURNS = 24;
// The responseValidator buildInterviewBrief attaches (validateGroundedResearchText).
export const RESEARCH_MAX_CHARS = 80_000;
export const RESEARCH_SOURCE_LABELS = Object.freeze({
  builtIn: 'SOURCE SET A (built-in web search)',
  tavily: 'SOURCE SET B (Tavily search)',
  parallel: 'SOURCE SET B (Parallel search)',
});
const INPUT_FILES = ['Application.html', 'Original Job Listing.md', 'Generation Audit.json', 'Resume.pdf', 'Cover Letter.pdf'];

function fail(code) { const error = new Error(code); error.code = code; throw error; }

/** Parses a --research-profile value ("haiku:low") into { model, effort }. */
export function parseResearchProfile(value) {
  const [model, effort, ...rest] = String(value ?? '').split(':');
  if (rest.length > 0 || !RESEARCH_PROFILE_MODELS.includes(model)
    || !RESEARCH_PROFILE_EFFORTS.includes(effort)) fail('INVALID_ARGUMENTS');
  return { model, effort };
}

export function parseHarnessArgs(argv) {
  const args = { transport: 'claude', ultracode: 'off', research: 'native', 'stop-after': 'all', 'merge-second': 'tavily' };
  const allowed = new Set(['user-data', 'snapshot-id', 'job-url', 'bundle-dir', 'out', 'transport', 'ultracode', 'ultracode-off-tasks',
    'research', 'merge-from', 'merge-second', 'stop-after', 'research-profile']);
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]?.slice(2);
    if (!argv[index]?.startsWith('--') || !allowed.has(key) || seen.has(key)
      || !argv[index + 1] || argv[index + 1].startsWith('--')) fail('INVALID_ARGUMENTS');
    seen.add(key); args[key] = argv[index + 1];
  }
  for (const key of ['user-data', 'snapshot-id', 'job-url', 'bundle-dir', 'out']) if (!args[key]) fail('MISSING_ARGUMENTS');
  if (!/^[a-f0-9]{64}$/u.test(args['snapshot-id']) || !TRANSPORTS.includes(args.transport)
    || !ULTRACODE_SETTINGS.includes(args.ultracode) || !RESEARCH_MODES.includes(args.research)
    || !STOP_AFTER_SETTINGS.includes(args['stop-after']) || !MERGE_SECOND_SETTINGS.includes(args['merge-second'])) {
    fail('INVALID_ARGUMENTS');
  }
  // --merge-second names set B of a merged run: Tavily (the default) or Parallel.
  args.mergeSecond = args['merge-second'];
  // --research-profile re-labels the one research handoff; null (the flag is
  // omitted) keeps every recorded profile exactly as before.
  args.researchProfile = args['research-profile'] === undefined ? null : parseResearchProfile(args['research-profile']);
  // Tasks that keep ultracode off even under --ultracode on, so later stages can be
  // measured on top of a stage known to fail with it (comma list of task ids).
  args.ultracodeOffTasks = String(args['ultracode-off-tasks'] || '').split(',').map(task => task.trim()).filter(Boolean);
  if (args.ultracodeOffTasks.some(task => !/^interview-[a-z-]+$/u.test(task))) fail('INVALID_ARGUMENTS');
  for (const key of ['user-data', 'bundle-dir', 'out']) {
    if (!path.isAbsolute(args[key])) fail('ABSOLUTE_DIRECTORIES_REQUIRED');
    args[key] = path.resolve(args[key]);
  }
  // Only a merged run reads sources: exactly two earlier harness output dirs.
  const mergeFrom = String(args['merge-from'] ?? '').split(',').map(directory => directory.trim()).filter(Boolean);
  if (args.research === 'merged') {
    if (mergeFrom.length !== 2) fail('INVALID_ARGUMENTS');
    for (const directory of mergeFrom) if (!path.isAbsolute(directory)) fail('ABSOLUTE_DIRECTORIES_REQUIRED');
    args.mergeFrom = mergeFrom.map(directory => path.resolve(directory));
  } else {
    if (args['merge-from'] !== undefined) fail('INVALID_ARGUMENTS');
    args.mergeFrom = [];
  }
  return args;
}

async function realDirectory(directory) {
  const stat = await fs.promises.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('UNSAFE_DIRECTORY');
  return fs.promises.realpath(directory);
}

// Resolve existing ancestors before creating anything, including /tmp's macOS
// alias. No output may be within, or contain, either protected input tree.
function prospectiveRealPath(target) {
  let current = target;
  const tail = [];
  while (!fs.existsSync(current)) {
    try { fs.lstatSync(current); fail('UNSAFE_OUTPUT'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    tail.unshift(path.basename(current)); current = path.dirname(current);
  }
  return path.join(fs.realpathSync(current), ...tail);
}

/** Fail closed on filesystem mutations outside the owned output root.
 * Also check every existing output component for symlinks/hardlinks. This is
 * defense in depth around the production read-only readers, not an OS sandbox.
 * Like the production intake, this assumes no hostile concurrent same-user
 * replacement of the roots.
 */
export function installWriteGuard(roots) {
  const undo = [];
  // The harness's own stdout/stderr may be redirected to a log file; they are never inputs.
  const writableFds = new Set([1, 2]);
  const ownedInodes = new Set();
  const check = value => {
    if (typeof value === 'number') { if (!writableFds.has(value)) fail('INPUT_WRITE_REFUSED'); return; }
    const target = path.resolve(value instanceof URL ? fileURLToPath(value) : Buffer.isBuffer(value) ? value.toString() : String(value));
    const root = roots.find(candidate => isPathInside(candidate, target));
    if (!root) fail('INPUT_WRITE_REFUSED');
    let current = root;
    for (const part of ['', ...path.relative(root, target).split(path.sep).filter(Boolean)]) {
      if (part) current = path.join(current, part);
      let stat;
      try { stat = fs.lstatSync(current); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      const inode = `${stat.dev}:${stat.ino}`;
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1 && !ownedInodes.has(inode))) fail('UNSAFE_OUTPUT');
      // Atomic production publication temporarily gives a verified private
      // temporary file two names in this same output tree.
      if (stat.isFile() && stat.nlink === 1) ownedInodes.add(inode);
    }
  };
  const writeFlags = flags => typeof flags === 'number'
    ? !!(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND))
    : /[wa+]/u.test(String(flags || 'r'));
  const replace = (object, key, build) => {
    if (typeof object[key] !== 'function') return;
    const original = object[key]; object[key] = build(original);
    undo.push(() => { object[key] = original; });
  };
  const mutations = {
    appendFile: [0], writeFile: [0], mkdir: [0], mkdtemp: [0], rm: [0], rmdir: [0], unlink: [0],
    chmod: [0], lchmod: [0], chown: [0], lchown: [0], utimes: [0], lutimes: [0], truncate: [0],
    rename: [0, 1], link: [0, 1], symlink: [0, 1], copyFile: [1], cp: [1],
    write: [0], writev: [0], fchmod: [0], fchown: [0], futimes: [0], ftruncate: [0],
  };
  for (const [name, positions] of Object.entries(mutations)) {
    for (const [object, key] of [[fs, name], [fs, `${name}Sync`], [fs.promises, name]]) {
      replace(object, key, original => function (...args) {
        for (const position of positions) check(args[position]);
        return original.apply(this, args);
      });
    }
  }
  replace(fs.promises, 'open', original => async function (target, flags, ...rest) {
    const writable = writeFlags(flags);
    if (writable) check(target);
    const handle = await original.call(this, target, flags, ...rest);
    for (const key of ['appendFile', 'writeFile', 'write', 'writev', 'chmod', 'chown', 'utimes', 'truncate', 'createWriteStream']) {
      if (typeof handle[key] !== 'function') continue;
      const method = handle[key];
      handle[key] = function (...args) { check(target); return method.apply(this, args); };
    }
    return handle;
  });
  replace(fs, 'openSync', original => function (target, flags, ...rest) {
    if (writeFlags(flags)) check(target);
    const fd = original.call(this, target, flags, ...rest);
    if (roots.some(root => isPathInside(root, path.resolve(String(target))))) writableFds.add(fd);
    return fd;
  });
  replace(fs, 'open', original => function (target, flags, ...rest) {
    if (writeFlags(flags)) check(target);
    const callback = rest.pop();
    return original.call(this, target, flags, ...rest, (error, fd) => {
      if (!error && roots.some(root => isPathInside(root, path.resolve(String(target))))) writableFds.add(fd);
      callback(error, fd);
    });
  });
  for (const name of ['close', 'closeSync']) replace(fs, name, original => function (fd, ...rest) {
    writableFds.delete(fd); return original.call(this, fd, ...rest);
  });
  replace(fs, 'createWriteStream', original => function (target, options) {
    check(options?.fd ?? target); return original.call(this, target, options);
  });
  return () => { for (const restore of undo.reverse()) restore(); };
}

async function readPrivate(file, limit = MAX_RESPONSE_BYTES) {
  const before = await fs.promises.lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > limit) fail('UNSAFE_SAVED_FILE');
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (stat.dev !== before.dev || stat.ino !== before.ino || stat.size > limit) fail('UNSAFE_SAVED_FILE');
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length <= limit) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (length > limit || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) fail('SAVED_FILE_CHANGED');
    return buffer.subarray(0, length).toString('utf8');
  } finally { await handle.close(); }
}

/** Workflow launches in one onActivity event. Only a tool frame's calls count. */
export function workflowToolCalls(event) {
  if (!event || event.kind !== 'tool' || !Array.isArray(event.calls)) return 0;
  return event.calls.filter(call => call && call.tool === WORKFLOW_TOOL).length;
}

/**
 * Per-attempt metrics for the Claude transport. `save(name, text)` writes the
 * numbered prompt/response files, `append(line)` appends one calls.jsonl line,
 * and `now` is injectable so tests can pin durations.
 */
export function createCallRecorder({ save, append, now = () => Date.now() } = {}) {
  if (typeof save !== 'function' || typeof append !== 'function' || typeof now !== 'function') {
    throw new TypeError('CALL_RECORDER_NEEDS_SAVE_APPEND_AND_CLOCK');
  }
  const calls = [];
  let sequence = 0;
  const file = (number, kind) => `${number}.${kind}`;
  async function write(record) {
    await append(JSON.stringify(record));
    return record;
  }
  return {
    calls,
    begin({ task = null, stage = null, attempt = null, model = null, effort = null } = {}) {
      sequence += 1;
      const number = String(sequence).padStart(3, '0');
      const startedAt = now();
      const record = {
        number, task, stage, attempt, startedAt: new Date(startedAt).toISOString(),
        durationMs: null, costUsd: null, usage: null, workflowCalls: 0, model: null,
        // The model/effort this attempt was asked for; `model` above is what the
        // reply reported back, so an overridden research profile stays visible.
        requestedModel: typeof model === 'string' && model ? model : null,
        effort: typeof effort === 'string' && effort ? effort : null,
        outcome: 'running', errorCode: null,
      };
      let workflowCalls = 0;
      calls.push(record);
      return {
        record,
        async prompt(text) { await save(file(number, 'prompt.txt'), String(text ?? '')); },
        activity(event) { workflowCalls += workflowToolCalls(event); },
        async succeed(reply) {
          Object.assign(record, {
            durationMs: Math.max(0, now() - startedAt),
            providerDurationMs: Number.isFinite(reply?.durationMs) ? reply.durationMs : null,
            costUsd: typeof reply?.costUsd === 'number' && Number.isFinite(reply.costUsd) ? reply.costUsd : null,
            usage: reply?.usage && typeof reply.usage === 'object' ? reply.usage : null,
            workflowCalls, model: typeof reply?.model === 'string' ? reply.model : null, outcome: 'ok',
          });
          // Written after the reply; replay runs skip this write so their saved inputs stay intact.
          await save(file(number, 'response.txt'), String(reply?.text ?? ''));
          return write(record);
        },
        async fail(error) {
          Object.assign(record, {
            durationMs: Math.max(0, now() - startedAt),
            workflowCalls,
            errorCode: typeof error?.code === 'string' && error.code ? error.code : 'CALL_FAILED',
            outcome: 'failed',
          });
          // No response transcript for a failed attempt, but keep its private diagnostic.
          await save(file(number, 'error.txt'), `${record.errorCode}\n${String(error?.message ?? '').slice(0, 8000)}\n`);
          return write(record);
        },
      };
    },
  };
}

/** opts.ultracode is true only for an explicit harness --ultracode on. */
export function withUltracode(call, setting) {
  if (typeof call !== 'function') throw new TypeError('ULTRACODE_WRAPPER_NEEDS_CALL');
  const ultracode = setting === 'on';
  return (prompt, opts = {}) => call(prompt, { ...opts, ultracode });
}

/**
 * Wraps the transport's runStage so every Claude attempt is recorded. The
 * transport awaits each runStage call, so `currentCall()` names the handoff
 * that is running; each invocation of it is one attempt of that handoff.
 * `onActivity` is added (or chained) to observe Workflow tool launches.
 */
export function createMeasuredRunStage({ runStage, recorder, currentCall = () => null } = {}) {
  if (typeof runStage !== 'function' || !recorder || typeof recorder.begin !== 'function') {
    throw new TypeError('MEASURED_RUN_STAGE_NEEDS_RUN_STAGE_AND_RECORDER');
  }
  return async function measuredRunStage(args = {}) {
    const context = currentCall();
    const attempt = Number.isInteger(context?.attempts) ? context.attempts : 0;
    if (context && typeof context === 'object') context.attempts = attempt + 1;
    const call = recorder.begin({
      task: context?.task ?? null,
      stage: context?.stage ?? null,
      attempt: context && typeof context === 'object' ? attempt : null,
      model: typeof args.model === 'string' ? args.model : null,
      effort: typeof args.effort === 'string' ? args.effort : null,
    });
    await call.prompt(args.text);
    let reply;
    try {
      reply = await runStage({
        ...args,
        // Which numbered transcript this attempt is; a replay reads that one.
        callNumber: call.record.number,
        onActivity: event => {
          call.activity(event);
          if (typeof args.onActivity === 'function') args.onActivity(event);
        },
      });
    } catch (error) {
      await call.fail(error);
      throw error;
    }
    await call.succeed(reply);
    return reply;
  };
}

/** A research key never reaches a transcript, a report or console output. */
function redactResearchKey(value, key) {
  const text = String(value ?? '');
  const secret = String(key ?? '');
  if (!secret) return text;
  return text.split(secret).join('[REDACTED]').split(encodeURIComponent(secret)).join('[REDACTED]');
}

/**
 * The effective research profile: the production qa-research pair unless
 * --research-profile overrides its model/effort. Everything else (ultracode and
 * any future profile field) stays as production has it.
 */
export function effectiveResearchProfile({ production, override = null } = {}) {
  if (!production || typeof production.model !== 'string' || !production.model
    || typeof production.effort !== 'string' || !production.effort) {
    throw new TypeError('RESEARCH_PROFILE_NEEDS_PRODUCTION_MODEL_AND_EFFORT');
  }
  if (override === null) return production;
  if (typeof override.model !== 'string' || !override.model || typeof override.effort !== 'string' || !override.effort) {
    throw new TypeError('RESEARCH_PROFILE_NEEDS_MODEL_AND_EFFORT');
  }
  return { ...production, model: override.model, effort: override.effort };
}

/**
 * The narrow seam for --research-profile: the transport still picks every
 * stage's production profile and hands model/effort to this runStage, so
 * re-labelling the qa-research attempt changes that one handoff only. With no
 * override the original runStage is returned untouched.
 */
export function createResearchProfileRunStage({ runStage, profile = null, currentCall = () => null, researchStage = RESEARCH_STAGE } = {}) {
  if (typeof runStage !== 'function') throw new TypeError('RESEARCH_PROFILE_RUN_STAGE_NEEDS_RUN_STAGE');
  if (profile === null) return runStage;
  if (typeof profile?.model !== 'string' || !profile.model
    || typeof profile?.effort !== 'string' || !profile.effort) throw new TypeError('RESEARCH_PROFILE_RUN_STAGE_NEEDS_MODEL_AND_EFFORT');
  return async function researchProfileRunStage(stageArgs = {}) {
    if (currentCall()?.stage !== researchStage) return runStage(stageArgs);
    return runStage({ ...stageArgs, model: profile.model, effort: profile.effort });
  };
}

const redactedError = (error, key) => {
  const copy = new Error(redactResearchKey(error?.message ?? '', key));
  if (typeof error?.code === 'string' && error.code) copy.code = error.code;
  return copy;
};

// Each MCP research arm differs only in its tools, its server builder, whether
// it needs a key and the error codes it reports; the call body is shared.
const MCP_RESEARCH_ARMS = Object.freeze({
  native: Object.freeze({
    // Built-in web tools for measurement only; no MCP server, no key. The
    // guard needs this explicit opt-in.
    tools: NATIVE_RESEARCH_TOOLS,
    allowBuiltInWebTools: true,
    mcpServers: () => ({}),
    requiresKey: false,
    codes: Object.freeze({
      runStage: 'NATIVE_RESEARCH_NEEDS_RUN_CLAUDE_SDK_STAGE',
      readKey: 'NATIVE_RESEARCH_NEEDS_READ_KEY',
      profile: 'NATIVE_RESEARCH_NEEDS_QA_RESEARCH_PROFILE',
      missingKey: null,
    }),
  }),
  tavily: Object.freeze({
    tools: TAVILY_RESEARCH_TOOLS,
    mcpServers: key => tavilyMcpServers(key),
    requiresKey: true,
    codes: Object.freeze({
      runStage: 'TAVILY_RESEARCH_NEEDS_RUN_CLAUDE_SDK_STAGE',
      readKey: 'TAVILY_RESEARCH_NEEDS_READ_KEY',
      profile: 'TAVILY_RESEARCH_NEEDS_QA_RESEARCH_PROFILE',
      missingKey: 'TAVILY_KEY_MISSING',
    }),
  }),
  parallel: Object.freeze({
    tools: PARALLEL_RESEARCH_TOOLS,
    mcpServers: key => parallelMcpServers(key),
    // Parallel also answers anonymously, so an empty key is not an error.
    requiresKey: false,
    codes: Object.freeze({
      runStage: 'PARALLEL_RESEARCH_NEEDS_RUN_CLAUDE_SDK_STAGE',
      readKey: 'PARALLEL_RESEARCH_NEEDS_READ_KEY',
      profile: 'PARALLEL_RESEARCH_NEEDS_QA_RESEARCH_PROFILE',
      missingKey: null,
    }),
  }),
});

/**
 * Answers the one 'interview-brief-research' call with runClaudeSdkStage
 * directly (no CLI transport): the qa-research profile's model and effort (the
 * effective pair, so --research-profile reaches this path too), the arm's MCP
 * tools, maxTurns 24, persistSession false and ultracode off. The
 * SDK reply is recorded like a transport attempt (duration, cost, usage and
 * Workflow/tool counts), then validated by the same responseValidator the
 * transport's call carried.
 */
function createMcpResearchCall({ arm, runClaudeSdkStage, readKey, profile, recorder = null, beginCall, maxTurns }) {
  if (typeof runClaudeSdkStage !== 'function') throw new TypeError(arm.codes.runStage);
  if (typeof readKey !== 'function') throw new TypeError(arm.codes.readKey);
  if (!profile || typeof profile.model !== 'string' || !profile.model
    || typeof profile.effort !== 'string' || !profile.effort) throw new TypeError(arm.codes.profile);
  return async function mcpResearch(prompt, opts = {}) {
    let key = '';
    try { key = String((await readKey()) ?? '').trim(); } catch { key = ''; }
    if (!key && arm.requiresKey) fail(arm.codes.missingKey);
    const call = recorder && typeof recorder.begin === 'function' ? recorder.begin({
      ...beginCall({
        task: typeof opts.task === 'string' && opts.task ? opts.task : RESEARCH_TASK, stage: RESEARCH_STAGE,
      }),
      // The profile actually sent to the SDK, which --research-profile may override.
      model: profile.model,
      effort: profile.effort,
    }) : null;
    if (call) await call.prompt(String(prompt ?? ''));
    let reply;
    try {
      reply = await runClaudeSdkStage({
        text: String(prompt ?? ''),
        signal: opts.signal,
        model: profile.model,
        effort: profile.effort,
        tools: [...arm.tools],
        // Only the native comparison arm sets this; Tavily and Parallel never do.
        ...(arm.allowBuiltInWebTools === true ? { allowBuiltInWebTools: true } : {}),
        mcpServers: arm.mcpServers(key),
        maxTurns,
        persistSession: false,
        ultracode: false,
        onActivity: event => {
          call?.activity?.(event);
          if (typeof opts.onActivity === 'function') opts.onActivity(event);
        },
      });
    } catch (error) {
      const sanitized = redactedError(error, key);
      if (call) await call.fail(sanitized);
      throw sanitized;
    }
    const text = String(reply?.text ?? '');
    let rejected = null;
    try { if (typeof opts.responseValidator === 'function') opts.responseValidator(text); } catch (error) { rejected = redactedError(error, key); }
    if (rejected) {
      if (call?.record && typeof call.record === 'object') {
        // A rejected reply still spent money, and its model is worth knowing.
        Object.assign(call.record, {
          providerDurationMs: Number.isFinite(reply?.durationMs) ? reply.durationMs : null,
          costUsd: typeof reply?.costUsd === 'number' && Number.isFinite(reply.costUsd) ? reply.costUsd : null,
          usage: reply?.usage && typeof reply.usage === 'object' ? reply.usage : null,
          model: typeof reply?.model === 'string' ? reply.model : null,
        });
      }
      if (call) await call.fail(rejected);
      throw rejected;
    }
    if (call) await call.succeed({ ...reply, text });
    return text;
  };
}

/**
 * The SDK stage with the signed-in CLI's binary, child environment and working
 * directory, as the app's worker binds it. Without them the SDK call is not signed in.
 */
async function boundSdkStage(runClaudeSdkStage) {
  const runner = await import('../electron/ipc/claudeApplicationRunner.js');
  const os = await import('node:os');
  const binary = runner.resolveClaudeBinary({ env: process.env, homedir: os.homedir() });
  const stage = { binary, env: runner.claudeChildEnv(process.env, path.dirname(binary)), cwd: os.tmpdir() };
  return request => runClaudeSdkStage({ ...stage, ...request });
}

/**
 * The native arm: built-in WebSearch/WebFetch for measurement only, with no MCP
 * servers and no key. The app's transport no longer answers research this way.
 */
export function createNativeResearchCall({
  runClaudeSdkStage, readKey = async () => '', profile, recorder = null,
  beginCall = () => ({ task: RESEARCH_TASK, stage: RESEARCH_STAGE, attempt: 0 }),
  maxTurns = NATIVE_RESEARCH_MAX_TURNS,
} = {}) {
  return createMcpResearchCall({ arm: MCP_RESEARCH_ARMS.native, runClaudeSdkStage, readKey, profile, recorder, beginCall, maxTurns });
}

/** The Tavily arm: needs its key and sends the Tavily MCP tools. */
export function createTavilyResearchCall({
  runClaudeSdkStage, readKey = readTavilyKey, profile, recorder = null,
  beginCall = () => ({ task: RESEARCH_TASK, stage: RESEARCH_STAGE, attempt: 0 }),
  maxTurns = TAVILY_RESEARCH_MAX_TURNS,
} = {}) {
  return createMcpResearchCall({ arm: MCP_RESEARCH_ARMS.tavily, runClaudeSdkStage, readKey, profile, recorder, beginCall, maxTurns });
}

/**
 * The Parallel arm: the same body with the app's Parallel MCP tools and
 * servers. A missing or empty key is not an error (Parallel answers
 * anonymously); the key is only used, and redacted, when one is present.
 */
export function createParallelResearchCall({
  runClaudeSdkStage, readKey = readParallelKey, profile, recorder = null,
  beginCall = () => ({ task: RESEARCH_TASK, stage: RESEARCH_STAGE, attempt: 0 }),
  maxTurns = PARALLEL_RESEARCH_MAX_TURNS,
} = {}) {
  return createMcpResearchCall({ arm: MCP_RESEARCH_ARMS.parallel, runClaudeSdkStage, readKey, profile, recorder, beginCall, maxTurns });
}

/** Sends only the research task to the alternative path; every other handoff keeps the transport. */
export function createResearchRouter({ call, research = null } = {}) {
  if (typeof call !== 'function') throw new TypeError('RESEARCH_ROUTER_NEEDS_TRANSPORT_CALL');
  if (research !== null && typeof research !== 'function') throw new TypeError('RESEARCH_ROUTER_NEEDS_RESEARCH_CALL');
  return function routedCall(prompt, opts = {}) {
    return research && opts?.task === RESEARCH_TASK ? research(prompt, opts) : call(prompt, opts);
  };
}

/**
 * The merged research text: both source sets labelled in a fixed order, where
 * set B is whichever second arm (Tavily by default, or Parallel) the run
 * measured. When it would exceed the validator's maximum, each set loses the
 * same fraction of its length, so neither source's share of the evidence grows
 * or shrinks.
 */
export function buildMergedResearchText({ builtIn = '', tavily = '', second = 'tavily', maxLength = RESEARCH_MAX_CHARS } = {}) {
  if (!Number.isInteger(maxLength) || maxLength <= 0) throw new TypeError('MERGED_RESEARCH_NEEDS_MAX_LENGTH');
  if (!MERGE_SECOND_SETTINGS.includes(second)) throw new TypeError('MERGED_RESEARCH_NEEDS_SECOND');
  const a = String(builtIn ?? '');
  const b = String(tavily ?? '');
  const secondLabel = RESEARCH_SOURCE_LABELS[second];
  const head = `${RESEARCH_SOURCE_LABELS.builtIn}:\n`;
  const separator = `\n\n${secondLabel}:\n`;
  const budget = Math.max(0, maxLength - (head.length + separator.length));
  const total = a.length + b.length;
  let keptA = a.length;
  let keptB = b.length;
  if (total > budget) {
    keptA = Math.min(a.length, Math.floor((budget * a.length) / total));
    keptB = Math.min(b.length, budget - keptA);
    // A capped set can leave budget behind; the other set then keeps it, so the text fits.
    keptA = Math.min(a.length, budget - keptB);
  }
  return {
    text: `${head}${a.slice(0, keptA)}${separator}${b.slice(0, keptB)}`,
    trimmed: keptA < a.length || keptB < b.length,
    maxLength,
    sets: [
      { source: 'built-in-web-search', label: RESEARCH_SOURCE_LABELS.builtIn, length: a.length, kept: keptA, dropped: a.length - keptA },
      { source: second, label: secondLabel, length: b.length, kept: keptB, dropped: b.length - keptB },
    ],
  };
}

/**
 * One merge source: an earlier harness output directory. Its accepted
 * 'interview-brief-research' attempt is the highest-numbered calls.jsonl line
 * with that task; the numbered response file beside it holds the text.
 */
export async function readResearchResponse({ directory, readFile = readPrivate } = {}) {
  if (typeof directory !== 'string' || !directory) throw new TypeError('RESEARCH_SOURCE_NEEDS_DIRECTORY');
  if (typeof readFile !== 'function') throw new TypeError('RESEARCH_SOURCE_NEEDS_READ_FILE');
  const lines = String(await readFile(path.join(directory, 'calls.jsonl'))).split('\n').map(line => line.trim()).filter(Boolean);
  let found = null;
  for (const line of lines) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record?.task !== RESEARCH_TASK || record?.outcome !== 'ok' || !/^\d{3,}$/u.test(String(record?.number ?? ''))) continue;
    if (!found || Number(record.number) > Number(found.number)) found = record;
  }
  if (!found) fail('MERGE_RESEARCH_RESPONSE_MISSING');
  const text = String(await readFile(path.join(directory, `${found.number}.response.txt`)));
  return { directory, callNumber: found.number, stage: typeof found.stage === 'string' ? found.stage : null,
    model: typeof found.model === 'string' ? found.model : null, length: text.length, text };
}

/** Per-stage and overall totals from recorded attempts plus handoff calls. */
export function summarizeStageTotals({ calls = [], transportCalls = [] } = {}) {
  const empty = () => ({ calls: 0, attempts: 0, costUsd: 0, durationMs: 0, workflowCalls: 0, failures: 0 });
  const stages = {};
  const entry = stage => {
    const key = typeof stage === 'string' && stage ? stage : 'unknown';
    stages[key] ||= empty();
    return stages[key];
  };
  for (const call of transportCalls) entry(call?.stage).calls += 1;
  for (const record of calls) {
    const stage = entry(record?.stage);
    stage.attempts += 1;
    if (Number.isFinite(record?.costUsd)) stage.costUsd += record.costUsd;
    if (Number.isFinite(record?.durationMs)) stage.durationMs += record.durationMs;
    if (Number.isFinite(record?.workflowCalls)) stage.workflowCalls += record.workflowCalls;
    if (record?.errorCode) stage.failures += 1;
  }
  const totals = empty();
  for (const stage of Object.values(stages)) for (const key of Object.keys(totals)) totals[key] += stage[key];
  totals.costUsd = Math.round(totals.costUsd * 1e6) / 1e6;
  return { stages, totals };
}

/**
 * A replayed attempt: the saved response of that attempt number. An attempt that
 * failed in the saved run has only its error file, and fails with it again.
 */
export function createReplayRunStage({ output, readFile = readPrivate } = {}) {
  const saved = async name => {
    try { return await readFile(path.join(output, name)); }
    catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
  };
  return async function replayRunStage({ callNumber } = {}) {
    const text = await saved(`${callNumber}.response.txt`);
    if (text !== null) return { text, model: 'replay', durationMs: 0 };
    const failure = await saved(`${callNumber}.error.txt`);
    if (failure === null) {
      throw Object.assign(new Error(`The saved run has no ${callNumber}.response.txt or ${callNumber}.error.txt.`), { code: 'REPLAY_RESPONSE_MISSING' });
    }
    const [code, ...message] = failure.replace(/\n$/u, '').split('\n');
    throw Object.assign(new Error(message.join('\n')), { code });
  };
}

/**
 * The call that answers research outside the transport, for every --research
 * but merged. A replay answers from the saved run: the live arms spend money,
 * so none of them is built, nor the SDK they run on loaded.
 */
export async function createResearchCall({ transport, research, profile, recorder, beginCall, replayStage,
  loadSdkStage = async () => boundSdkStage((await import('../electron/ipc/claudeApplicationSdkStage.js')).runClaudeSdkStage),
} = {}) {
  if (transport === 'replay') {
    return async function replayResearch(prompt, opts = {}) {
      beginCall({ task: RESEARCH_TASK, stage: RESEARCH_STAGE });
      const { text } = await replayStage({ text: String(prompt ?? ''), model: profile.model, effort: profile.effort });
      opts.responseValidator?.(text);
      return text;
    };
  }
  const { create, readKey } = RESEARCH_ARM_SETUP[research];
  // An unset or unreadable Parallel key is fine: Parallel also answers anonymously.
  return create({ runClaudeSdkStage: await loadSdkStage(), ...(readKey ? { readKey } : {}), profile, recorder, beginCall });
}

// How runHarness wires each live research arm (tools, server label, turn cap).
const RESEARCH_ARM_SETUP = Object.freeze({
  native: { create: createNativeResearchCall, tools: NATIVE_RESEARCH_TOOLS, mcpServer: null, maxTurns: NATIVE_RESEARCH_MAX_TURNS },
  tavily: { create: createTavilyResearchCall, readKey: readTavilyKey, tools: TAVILY_RESEARCH_TOOLS, mcpServer: 'tavily', maxTurns: TAVILY_RESEARCH_MAX_TURNS },
  parallel: { create: createParallelResearchCall, readKey: readParallelKey, tools: PARALLEL_RESEARCH_TOOLS, mcpServer: 'parallel', maxTurns: PARALLEL_RESEARCH_MAX_TURNS },
});

export async function runHarness(args) {
  // Loaded dynamically so importing this module (tests) never needs Electron.
  const electronPkg = (await import('electron')).default;
  if (electronPkg?.app?.getVersion?.() !== '0.0.0-test') fail('NODE_TEST_STUBS_REQUIRED');
  const sourceUserData = await realDirectory(args['user-data']);
  const bundleDirectory = await realDirectory(args['bundle-dir']);
  const output = prospectiveRealPath(args.out);
  const mergeDirectories = [];
  for (const directory of args.mergeFrom ?? []) mergeDirectories.push(await realDirectory(directory));
  for (const source of [sourceUserData, bundleDirectory, ...mergeDirectories]) {
    if (isPathInside(source, output) || isPathInside(output, source)) fail('OUTPUT_OVERLAPS_INPUT');
  }
  // Refuse symlink output leaves, including a dangling symlink.
  try { if ((await fs.promises.lstat(args.out)).isSymbolicLink()) fail('UNSAFE_OUTPUT'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await fs.promises.mkdir(output, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(output, 0o700);
  // A live run must start in a directory without transcripts, or a later
  // replay could mix one run's prompts with another run's responses.
  if (args.transport === 'claude') {
    const existing = (await fs.promises.readdir(output)).filter(name => /^\d{3,}\.response\.txt$/u.test(name));
    if (existing.length) fail('LIVE_OUTPUT_HAS_TRANSCRIPTS');
  }
  const restoreGuard = installWriteGuard([output]);
  const writeText = async (name, value) => {
    const file = path.join(output, name);
    await fs.promises.writeFile(file, value, { mode: 0o600, flag: 'w' });
    await fs.promises.chmod(file, 0o600);
  };
  const json = (name, value) => writeText(name, `${JSON.stringify(value, null, 2)}\n`);
  // A replay directory already holds the numbered transcripts; never overwrite them.
  const saveTranscript = async (name, value) => {
    if (args.transport === 'replay' && /\.(response|error)\.txt$/u.test(name)) return;
    await writeText(name, value);
  };
  const appendCall = async line => {
    const file = path.join(output, 'calls.jsonl');
    await fs.promises.appendFile(file, `${line}\n`, { mode: 0o600 });
    await fs.promises.chmod(file, 0o600);
  };
  let recorder = null;
  const transportCalls = [];
  // The research setup is reported, never the Tavily or Parallel key (each only
  // rides in the MCP server headers/URL handed to the SDK inside this process).
  const report = {
    version: 4, transport: args.transport, ultracode: args.ultracode, ultracodeOffTasks: args.ultracodeOffTasks,
    stopAfter: args['stop-after'], status: 'running',
    research: { mode: args.research, task: RESEARCH_TASK, stage: RESEARCH_STAGE, mergeFrom: mergeDirectories,
      mergeSecond: args.mergeSecond ?? 'tavily', maxLength: RESEARCH_MAX_CHARS, mergeSources: [], sets: [], trimmed: false },
    callsFile: 'calls.jsonl', calls: [], stageTotals: {}, totals: {}, transportStages: [],
    answerValidationRounds: [], timings: {},
  };
  const writeReport = async () => {
    const summary = summarizeStageTotals({ calls: recorder?.calls ?? [], transportCalls });
    report.stageTotals = summary.stages;
    report.totals = summary.totals;
    await json('report.json', report);
  };
  let claimedAnswerCalls = 0;
  const onValidationRound = async diagnostics => {
    // These are the host's complete card checks, after both mechanical and
    // semantic review. A transport's accepted draft is not a surviving card.
    const entry = structuredClone(diagnostics);
    report.answerValidationRounds.push(entry);
    const number = String(report.answerValidationRounds.length).padStart(3, '0');
    await json(`answer-round-${number}.validation.json`, entry);
    const calls = recorder?.calls ?? [];
    const answerCalls = calls.slice(claimedAnswerCalls).filter(record => record.task === 'interview-answer-bank');
    claimedAnswerCalls = calls.length;
    for (const record of answerCalls) {
      (record.answerValidationRounds ||= []).push(entry);
      await json(`${record.number}.validation.json`, record);
    }
    if (entry.phase === 'final') {
      report.survivingCardCount = entry.survivingCardCount;
      report.droppedCards = entry.droppedCards || [];
      await json('final-dropped-cards.json', report.droppedCards);
    }
    await writeReport();
  };
  const started = performance.now();
  const abort = new AbortController();
  const cancel = () => abort.abort(new Error('HARNESS_CANCELLED'));
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
  let restoreLogger = () => {};
  let stage = 'inputs';
  try {
    // Never leave a prior successful run's final artifacts beside a failed
    // current report. Numbered transcripts remain intact for replay.
    for (const name of ['final-brief.json', 'final-answer-bank.json', 'final-dropped-cards.json', 'failure.json',
      'calls.jsonl', 'report.json',
      ...(await fs.promises.readdir(output)).filter(name => /^answer-round-\d+\.validation\.json$/u.test(name))]) {
      await fs.promises.unlink(path.join(output, name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    const prep = {
      ...await import('../electron/ipc/interviewPreparationCommon.js'),
      ...await import('../electron/ipc/interviewPreparationBundle.js'),
      ...await import('../electron/ipc/interviewBriefResearch.js'),
      ...await import('../electron/ipc/interviewPreparedBrief.js'),
      ...await import('../electron/ipc/interviewPreparedAnswers.js'),
    };
    const helper = await import('../electron/ipc/interviewHelper.js');
    const career = await import('../electron/ipc/careerText.js');
    const transportModule = await import('../electron/ipc/interviewClaudeTransport.js');
    const runner = await import('../electron/ipc/claudeApplicationRunner.js');
    const { logger } = await import('../electron/logger.js');
    const logMethods = { ...logger };
    for (const name of Object.keys(logMethods)) logger[name] = () => {};
    restoreLogger = () => Object.assign(logger, logMethods);
    const canonicalJobUrl = prep.normalizeInterviewPreparationJobUrl(args['job-url']);
    if (!canonicalJobUrl) fail('INVALID_JOB_URL');
    // Only this approved pin is ever read, through the production gate and
    // projection. Do not copy or enumerate unrelated userData/private records.
    const loadSnapshot = ({ snapshotId }) => helper.loadInterviewHelperCareerSnapshot({ snapshotId, userDataPath: sourceUserData,
      readSnapshot: (root, id) => career.readPinnedCareerSnapshot(root, id) });
    const snapshot = await loadSnapshot({ snapshotId: args['snapshot-id'] });
    if (!snapshot) fail('PINNED_SNAPSHOT_UNAVAILABLE');
    // Production capture reads the real fixed bundle files; its artifact store
    // and every subsequent publication target the isolated output directory.
    const captured = await prep.captureInterviewPreparationBundle({ directory: bundleDirectory, userDataPath: output, signal: abort.signal });
    report.inputs = { snapshotId: args['snapshot-id'], bundleArtifactId: captured.artifactId,
      reads: [path.join(career.careerSnapshotStorageRoot(sourceUserData), `${args['snapshot-id']}.json`),
        ...INPUT_FILES.map(name => path.join(bundleDirectory, name))] };
    recorder = createCallRecorder({ save: saveTranscript, append: appendCall });
    report.calls = recorder.calls;
    const replayRunStage = createReplayRunStage({ output });
    const { careerWritingStageProfile } = await import('../electron/ipc/careerWritingCore.js');
    const productionResearchProfile = careerWritingStageProfile(RESEARCH_STAGE);
    if (!productionResearchProfile?.model || !productionResearchProfile?.effort) fail('RESEARCH_PROFILE_UNAVAILABLE');
    // --research-profile re-labels the research handoff only; every other stage
    // keeps the production profile the transport itself picks for it.
    const researchProfile = effectiveResearchProfile({ production: productionResearchProfile, override: args.researchProfile });
    const researchOverride = args.researchProfile ? researchProfile : null;
    let currentCall = null;
    const transport = transportModule.createInterviewClaudeTransport({
      // Claude-only: an offload route would confound an ultracode comparison.
      routeFor: () => null,
      shadow: { enabled: false, measure() {} },
      // Replay runs no process, so it must not require an installed Claude CLI.
      ...(args.transport === 'replay' ? { resolveBinary: () => path.join(output, 'claude-replay') } : {}),
      // The harness's own runStage is the seam: the transport still picks the
      // production profile per stage, and only the research attempt is relabelled.
      // The override sits inside the measurement so calls.jsonl records the
      // model/effort the research attempt actually ran with.
      runStage: createResearchProfileRunStage({
        runStage: createMeasuredRunStage({
          runStage: args.transport === 'replay' ? replayRunStage : runner.runClaudeStage,
          recorder,
          currentCall: () => currentCall,
        }),
        profile: researchOverride,
        currentCall: () => currentCall,
      }),
      onStage: event => {
        report.transportStages.push({ task: event?.task ?? null, stage: event?.stage ?? null, attempt: event?.attempt ?? null,
          model: event?.model ?? null, provider: event?.provider ?? null, durationMs: event?.durationMs ?? null });
      },
    });
    // Name the handoff before its first attempt, so each recorded attempt carries task and stage.
    const measured = call => (prompt, opts = {}) => {
      const task = typeof opts?.task === 'string' ? opts.task : null;
      currentCall = { task, stage: transportModule.interviewClaudeStage(task, opts?.claudeStage), attempts: 0 };
      transportCalls.push(currentCall);
      return withUltracode(call, args.ultracodeOffTasks.includes(task) ? 'off' : args.ultracode)(prompt, opts);
    };
    Object.assign(report.research, { model: researchProfile.model, effort: researchProfile.effort,
      // With --research-profile, keep the production pair beside the effective one.
      ...(researchOverride ? { profileOverride: true, productionModel: productionResearchProfile.model,
        productionEffort: productionResearchProfile.effort } : {}),
      callPath: args.research === 'merged' ? 'merged' : 'runClaudeSdkStage' });
    const transportRaw = measured(transport.callRaw);
    let researchCall = null;
    if (args.research in RESEARCH_ARM_SETUP) {
      const { tools, mcpServer, maxTurns } = RESEARCH_ARM_SETUP[args.research];
      // Booked like a transport call, so stageTotals counts the research handoff.
      const beginCall = ({ task, stage: researchStage }) => {
        currentCall = { task, stage: researchStage, attempts: 0 };
        transportCalls.push(currentCall);
        return { task, stage: researchStage, attempt: 0 };
      };
      researchCall = await createResearchCall({
        transport: args.transport, research: args.research, profile: researchProfile, recorder, beginCall,
        replayStage: createMeasuredRunStage({ runStage: replayRunStage, recorder, currentCall: () => currentCall }),
      });
      if (args.transport === 'replay') report.research.callPath = 'replay';
      else Object.assign(report.research, { tools: [...tools], mcpServer, maxTurns, persistSession: false, ultracode: false });
    } else if (args.research === 'merged') {
      // No research: both source sets come from two earlier runs' accepted research.
      const sources = [];
      for (const directory of mergeDirectories) sources.push(await readResearchResponse({ directory }));
      const merged = buildMergedResearchText({ builtIn: sources[0].text, tavily: sources[1].text,
        second: args.mergeSecond ?? 'tavily', maxLength: RESEARCH_MAX_CHARS });
      report.research.mergeSources = sources.map(({ text, ...rest }) => ({ ...rest, textLength: text.length }));
      report.research.sets = merged.sets;
      report.research.trimmed = merged.trimmed;
      report.research.mergedLength = merged.text.length;
      // Same acceptance check the transport would run on this call's text.
      researchCall = async (prompt, opts = {}) => {
        if (typeof opts.responseValidator === 'function') opts.responseValidator(merged.text);
        return merged.text;
      };
    }
    const callRaw = createResearchRouter({ call: transportRaw, research: researchCall });
    const callText = measured(transport.callText);
    const common = { nodeId: 'interview-live-prepare-harness', snapshotId: args['snapshot-id'], canonicalJobUrl,
      bundleArtifactId: captured.artifactId, manualAiRunId: 'interview-live-prepare-harness', signal: abort.signal,
      userDataPath: output, callRaw, callText };
    stage = 'brief';
    const briefStart = performance.now();
    const { brief } = await prep.buildInterviewBrief(common);
    const published = await prep.publishInterviewPreparedBrief({ brief, userDataPath: output, signal: abort.signal });
    report.timings.briefMs = performance.now() - briefStart;
    await json('final-brief.json', published.brief);
    if (args['stop-after'] === 'brief') {
      report.status = 'brief-only';
      return report;
    }
    stage = 'answer-bank';
    const answerStart = performance.now();
    const { bank } = await prep.buildInterviewPreparedAnswers({ ...common, brief: published.brief, loadSnapshot, onValidationRound });
    await prep.publishInterviewPreparedAnswers({ bank, brief: published.brief, userDataPath: output, signal: abort.signal, loadSnapshot });
    const sealed = await prep.loadInterviewPreparedAnswerBank({ brief: published.brief, userDataPath: output, snapshot, loadSnapshot });
    if (!sealed) fail('SEALED_BANK_RELOAD_FAILED');
    await json('final-answer-bank.json', sealed);
    report.timings.answerBankMs = performance.now() - answerStart;
    report.status = 'accepted';
    return report;
  } catch (error) {
    report.status = 'failed'; report.failedStage = stage;
    // Private diagnostics stay in the private output, never in console logs.
    await json('failure.json', { stage, code: error.code || 'PREPARE_FAILED', message: error.message });
    throw Object.assign(new Error('Interview Prepare harness failed; inspect the private output diagnostics.'), { code: 'HARNESS_FAILED' });
  } finally {
    abort.abort(new Error('HARNESS_FINISHED'));
    report.timings.totalMs = performance.now() - started;
    try { await writeReport(); } finally {
      restoreLogger(); restoreGuard();
      process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel);
    }
  }
}

if (isMainModule(import.meta.url)) {
  // Restrict file modes for everything this process and the Claude CLI create.
  process.umask(0o077);
  try {
    const report = await runHarness(parseHarnessArgs(process.argv.slice(2)));
    const totals = report.totals || {};
    const stages = Object.entries(report.stageTotals || {})
      .map(([name, stage]) => `${name} ${stage.attempts}/${stage.calls}`).join(', ') || 'none';
    process.stdout.write(`Interview Prepare harness: ${report.transport} transport, research ${report.research?.mode || 'native'} `
      + `(${report.research?.model}/${report.research?.effort}), ultracode ${report.ultracode}; `
      + `${totals.attempts || 0} Claude attempts (${totals.failures || 0} failed) over ${totals.calls || 0} calls in ${Math.round(totals.durationMs || 0)} ms `
      + `(attempts/calls by stage: ${stages}); ${Math.round(report.timings?.totalMs || 0)} ms wall clock. `
      + `${report.status === 'brief-only' ? 'Sealed brief saved; answer bank skipped.' : 'Sealed brief and answer bank saved.'}\n`);
  } catch (error) {
    const safeCodes = new Set(['INVALID_ARGUMENTS', 'MISSING_ARGUMENTS', 'ABSOLUTE_DIRECTORIES_REQUIRED', 'NODE_TEST_STUBS_REQUIRED', 'OUTPUT_OVERLAPS_INPUT', 'UNSAFE_DIRECTORY', 'UNSAFE_OUTPUT', 'LIVE_OUTPUT_HAS_TRANSCRIPTS', 'TAVILY_KEY_MISSING', 'MERGE_RESEARCH_RESPONSE_MISSING']);
    process.stderr.write(`Interview Prepare harness failed (${safeCodes.has(error.code) ? error.code : 'inspect private output diagnostics'}).\n`);
    process.exitCode = 1;
  }
}
