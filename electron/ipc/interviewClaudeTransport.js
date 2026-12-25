/**
 * Claude CLI transport for Interview Helper preparation.
 *
 * Exposes `callText` / `callRaw` with the signatures interviewPreparation.js
 * already injects, so the research → brief → answer-bank pipeline runs on the
 * headless Claude Code runners and the stage model profiles of
 * careerWritingCore.js. Each call is one Claude session; a reply the caller's
 * validator rejects is retried in that same session with the rejection text.
 *
 * A stage with a `qa:<stage>` entry in AI_CALL_PROVIDERS is answered through
 * the offload CLI instead (stateless: the messages are resent each attempt).
 * A routed stage is DeepSeek's alone (the owner's rule, 2026-11-15): an OFFLOAD_*
 * error fails the call loudly with that code (OFFLOAD_CREDIT_EXHAUSTED when
 * credit has run out) and a rejected reply is corrected by DeepSeek again; Claude
 * never steps in. Research and fact-check stages never route: tool use and truth
 * checks stay on Claude.
 *
 * Research (qa-research, and typed-job-research for a typed company and role) is Parallel Search only: the Parallel MCP server and
 * its six tools, through the SDK stage. Measured 2026-11-14 on 4 briefs with a
 * blind judge (out of 5): built-in 3.43, Parallel 4.05, both merged 3.85. There
 * is no built-in fallback: no stage here is offered WebSearch or WebFetch.
 * Research runs on Parallel's free search first; when that reports its limit the
 * same call runs again at once on the paid key, which costs no attempt. Only when
 * neither can answer does research fail loudly with code PARALLEL_SEARCH_EXHAUSTED.
 */
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { claudeChildEnv, resolveClaudeBinary, runClaudeStage } from './claudeApplicationRunner.js';
import { runClaudeSdkStage } from './claudeApplicationSdkStage.js';
import {
  PARALLEL_EXHAUSTED_CODE, PARALLEL_TOOL_GUIDE, parallelResearchTools, isParallelToolName, noteParallelLimit,
  parallelExhaustedError, parallelKeyAccepted, parallelMcpServers, parallelPath, parallelPathDown, readParallelKey,
} from './parallelSearch.js';
import { reportClaudeUsageLimit, trackClaudeCall, waitForClaudeRelease, waitForClaudeUsage } from './claudePause.js';
import { standaloneClaudeActivity } from './claudeTaskActivity.js';
import { careerWritingStageProfile } from './careerWritingCore.js';
import { routedCall } from './aiCallProviders.js';
import { recordAiReplaySample, recordAiUsage } from './aiReplaySamples.js';
import { createShadowMeasure } from './aiShadowMeasure.js';
import { handoffMessages, offloadTextCall } from './offloadTextCall.js';

// Parallel search/fetch turns: enough to read several briefs' worth of pages in one session.
export const INTERVIEW_RESEARCH_MAX_TURNS = 24;
const INTERVIEW_CLAUDE_MAX_ATTEMPTS = 3;
const MAX_REJECTION_CHARS = 6000;
const SHADOW_STAGES = Object.freeze(['qa-brief', 'qa-write']);

/** The stages that search the web through Parallel: Prepare research and the typed-job company research. */
function isInterviewResearchStage(stage) {
  return stage === 'qa-research' || stage === 'typed-job-research';
}

/** Research, image reading and card repair stay on Claude even if a table entry exists. */
export function interviewStageMayOffload(stage) {
  return typeof stage === 'string' && !isInterviewResearchStage(stage) && stage !== 'career-file-to-text' && stage !== 'qa-card-repair';
}

/** The Claude stage for an interview task. `stage` from the caller wins. */
export function interviewClaudeStage(task, explicitStage) {
  if (typeof explicitStage === 'string' && explicitStage) return explicitStage;
  if (task === 'interview-brief-research') return 'qa-research';
  if (task === 'interview-brief-assessment') return 'qa-brief';
  return 'qa-write';
}

/** The first complete top-level JSON object in a reply (string-aware brace scan). */
export function firstJsonObject(text) {
  const source = String(text ?? '');
  const start = source.indexOf('{');
  if (start < 0) throw new Error('The reply contained no JSON object.');
  let depth = 0; let quoted = false; let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === '{') depth += 1;
    else if (character === '}' && --depth === 0) return JSON.parse(source.slice(start, index + 1));
  }
  throw brokenReply(source.slice(start));
}

// The scan found no closing brace. That is a cut-off reply or a stray quote
// inside it, so say what the parser says and show where, instead of guessing.
function brokenReply(rest) {
  const body = rest.replace(/\s*```\s*$/u, '');
  try { JSON.parse(body); } catch (error) {
    const at = Number(/position (\d+)/u.exec(error.message)?.[1] ?? body.length);
    return new Error(`The reply is not one complete JSON object: ${error.message}. The text there: ${JSON.stringify(body.slice(Math.max(0, at - 80), at + 40))}`);
  }
  return new Error('The reply is not one complete JSON object.');
}

function schemaInstruction(responseSchema) {
  return responseSchema
    ? `\n\nREPLY FORMAT: one JSON object that validates against this JSON Schema, and nothing else (no prose, no code fence):\n${JSON.stringify(responseSchema)}`
    : '';
}

function rejectionPrompt(error) {
  const message = String(error?.message || error || 'The reply was rejected.').slice(0, MAX_REJECTION_CHARS);
  return `YOUR PREVIOUS REPLY WAS REJECTED BY THE APP. The app's checks returned the text below verbatim. Reply again with the complete corrected answer in the same format as before; change only what the text names.\n${message}`;
}

// A caller that names its own stages (scope.stepNotes false) already said what
// this call is for, so only a repeated attempt is worth a step of its own.
function noteStep(scope, task, attempt) {
  if (scope.stepNotes === false) { if (attempt > 0) standaloneClaudeActivity.note(scope.key, 'Asking again for a corrected reply'); return; }
  standaloneClaudeActivity.note(scope.key, attempt > 0 ? `${stepLabel(task)}, corrected reply` : stepLabel(task));
}

function stepLabel(task) {
  const words = String(task || '').replace(/^interview-/u, '').replace(/-/gu, ' ').trim() || 'Claude call';
  return `${words[0].toUpperCase()}${words.slice(1)}`;
}

// Every answered AI step of this process, newest last, for the bug report: names, times and outcomes only.
const AI_STEPS_MAX = 2000;
const aiSteps = [];
function noteAiStep(step) {
  aiSteps.push(step);
  if (aiSteps.length > AI_STEPS_MAX) aiSteps.shift();
}
export const aiStepsSinceStart = () => aiSteps.map(step => ({ ...step }));

export function createInterviewClaudeTransport({
  runStage = runClaudeStage,
  // Research runs through the SDK runner: the CLI runner has no MCP option.
  runResearchStage = runClaudeSdkStage,
  // `enabled` answering false turns Parallel off (tests); which path answers is parallelPath's to say.
  parallel = { readKey: readParallelKey, keyAccepted: parallelKeyAccepted, pathDown: parallelPathDown },
  resolveBinary = () => resolveClaudeBinary({ env: process.env, homedir: os.homedir() }),
  env = process.env,
  cwd = os.tmpdir(),
  maxAttempts = INTERVIEW_CLAUDE_MAX_ATTEMPTS,
  onStage = () => {},
  routeFor = stage => routedCall(`qa:${stage}`),
  offloadCall = offloadTextCall,
  shadow = createShadowMeasure(),
  now = () => Date.now(),
  // Every Claude attempt is recorded for offline re-measurement; tests inject
  // recorders so a sample's contents can be inspected without touching disk.
  recordSample = recordAiReplaySample,
  recordUsage = recordAiUsage,
} = {}) {
  let bound = null;
  const binding = () => {
    if (!bound) {
      const binary = resolveBinary();
      bound = { binary, env: claudeChildEnv(env, path.dirname(binary)), cwd };
    }
    return bound;
  };

  /**
   * How research can run now: { path, key }, free first, or null when neither Parallel path is usable
   * (research then fails loudly). `key` is what the MCP server gets: '' on the free path.
   */
  async function parallelRoute(signal) {
    try { if (typeof parallel?.enabled === 'function' && (await parallel.enabled()) === false) return null; } catch { return null; }
    let key = '';
    try { key = (await parallel?.readKey?.()) || ''; } catch { key = ''; }
    let path = parallelPath(key, now());
    // A rejected key would start a paid research call with no search tool at all, so ask first.
    if (path === 'paid' && typeof parallel?.keyAccepted === 'function' && !(await parallel.keyAccepted({ key, signal, now }))) path = parallelPath(key, now());
    return path ? { path, key: path === 'paid' ? key : '' } : null;
  }

  /**
   * One research call's tool-result callback. A limit is noted for the path that call was started on,
   * even if others have moved on meanwhile, and the exhaustion error ends the stage; the attempt loop
   * then runs it again on the other path, or fails with PARALLEL_SEARCH_EXHAUSTED.
   */
  function parallelToolResult(path) {
    return ({ toolName, isError, text }) => {
      if (!isParallelToolName(toolName) || isError !== true || !noteParallelLimit(path, { text }, now())) return;
      throw parallelExhaustedError();
    };
  }

  async function call(prompt, opts = {}, { json, scope = null }) {
    const { signal, task, responseSchema, responseValidator, claudeStage } = opts;
    // Page images (base64) for a stage that reads a picture: sent with the first message only, never recorded.
    const pageImages = Array.isArray(opts.pageImages) && opts.pageImages.length ? opts.pageImages : null;
    const stage = interviewClaudeStage(task, claudeStage);
    const research = isInterviewResearchStage(stage);
    const profile = careerWritingStageProfile(stage);
    // Ultracode is off by default: only an explicit opt-in (call or stage profile) is forwarded.
    const ultracode = opts.ultracode === true || (opts.ultracode !== false && profile.ultracode === true);
    let sessionId = crypto.randomUUID();
    const originalText = `${prompt}${research ? `\n\n${PARALLEL_TOOL_GUIDE}` : ''}${json ? schemaInstruction(responseSchema) : ''}`;
    // The text the next Claude attempt sends; a resumed session gets only the rejection.
    let text = originalText;
    let lastError = null;
    let lastRejection = null;
    let claudeStarted = false;
    // Research never routes: interviewStageMayOffload excludes it, so it has no offload mode.
    const route = interviewStageMayOffload(stage) ? routeFor(stage) : null;
    const mode = route ? 'offload' : 'claude';
    // Parallel only: with neither path usable, Claude is never called.
    let searchRoute = research ? await parallelRoute(signal) : null;
    if (research && !searchRoute) throw parallelExhaustedError();
    // The Parallel paths that reported a limit during the current attempt: each gets one try.
    const limitedPaths = new Set();
    const messages = handoffMessages({ text: originalText });
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const started = Date.now();
      let reply = null;
      let provider = 'claude';
      // What this attempt actually offered, recorded on its sample.
      let attemptTools = '';
      if (mode === 'offload') {
        if (scope) {
          standaloneClaudeActivity.begin(scope.key, { nodeId: scope.nodeId, model: route.route, effort: route.reasoning });
          noteStep(scope, task, attempt);
        }
        // No Claude fallback: a DeepSeek failure ends this call with its own code.
        try {
          reply = await offloadCall({ messages, route: route.route, reasoning: route.reasoning, tag: stage, signal });
        } catch (error) {
          if (scope) standaloneClaudeActivity.released(scope.key);
          throw error;
        }
        if (!reply) {
          if (scope) standaloneClaudeActivity.released(scope.key);
          throw Object.assign(new Error('The offload call returned no reply.'), { code: 'OFFLOAD_EMPTY_REPLY' });
        }
        provider = 'offload';
      }
      if (mode === 'claude') {
        if (scope) {
          const waitingSince = now();
          await waitForClaudeUsage(signal);
          await waitForClaudeRelease(scope.key, signal);
          if (research && now() - waitingSince >= 1000) {
            // The wait may have outlasted a Parallel limit, so the path is chosen afresh, free first.
            limitedPaths.clear();
            searchRoute = await parallelRoute(signal);
            if (!searchRoute) throw parallelExhaustedError();
          }
          standaloneClaudeActivity.begin(scope.key, { nodeId: scope.nodeId, model: profile.model, effort: profile.effort });
          noteStep(scope, task, attempt);
        }
        const callEnded = scope ? trackClaudeCall(scope.key) : () => {};
        let ranCliStage = false;
        try {
          if (research) {
            const tools = parallelResearchTools(searchRoute.key);
            attemptTools = tools.join(',');
            reply = await runResearchStage({ ...binding(), text, signal, model: profile.model, effort: profile.effort, sessionId, resume: false,
              tools, mcpServers: parallelMcpServers(searchRoute.key), maxTurns: INTERVIEW_RESEARCH_MAX_TURNS,
              persistSession: false, ultracode: false, requireMcpServers: true, onToolResult: parallelToolResult(searchRoute.path),
              ...(scope ? { onActivity: event => standaloneClaudeActivity.event(scope.key, event) } : {}) });
          } else {
            ranCliStage = true;
            reply = await runStage({ ...binding(), text, signal, model: profile.model, effort: profile.effort, sessionId, resume: claudeStarted, tools: '',
              ...(pageImages && !claudeStarted ? { pageImages } : {}),
              ...(ultracode ? { ultracode: true } : {}),
              ...(scope ? { onActivity: event => standaloneClaudeActivity.event(scope.key, event) } : {}) });
          }
        } catch (error) {
          // A server that never connected is a limit only when that path says so; otherwise the call just failed.
          const limited = research && !signal?.aborted && (error?.code === PARALLEL_EXHAUSTED_CODE
            || (error?.code === 'CLAUDE_MCP_UNAVAILABLE' && await parallel?.pathDown?.({ path: searchRoute.path, key: searchRoute.key, signal, now })));
          if (limited) {
            limitedPaths.add(searchRoute.path);
            const next = await parallelRoute(signal);
            if (signal?.aborted) throw error;
            if (!next || limitedPaths.has(next.path)) throw parallelExhaustedError();
            searchRoute = next;
            // The same research again on the other path: not a failed attempt.
            attempt -= 1;
            continue;
          }
          if (error?.code !== 'CLAUDE_USAGE_LIMIT' || signal?.aborted) throw error;
          const { paused } = reportClaudeUsageLimit({
            resetsAt: error.detail?.resetsAt ?? (scope ? standaloneClaudeActivity.view(scope.key)?.rateLimitResetsAt : null) ?? null,
            accountId: error.detail?.accountId ?? null,
            limitType: error.detail?.limitType ?? null,
          });
          // A call with no panel cannot show a wait: it goes on only when another account is ready.
          if (scope) {
            // Earlier stages are saved; this one waits for the reset and asks again.
            standaloneClaudeActivity.note(scope.key, 'Claude usage limit reached');
            standaloneClaudeActivity.released(scope.key);
          } else if (paused) throw error;
          if (!claudeStarted) sessionId = crypto.randomUUID();
          attempt -= 1;
          continue;
        } finally { callEnded(); }
        if (ranCliStage) claudeStarted = true;
      }
      if (scope) standaloneClaudeActivity.checking(scope.key);
      onStage({ task, stage, attempt, model: reply?.model, durationMs: Date.now() - started, provider,
        ...(provider === 'offload' ? { route: route.route } : {}) });
      let value;
      let failure = null;
      try {
        value = json ? firstJsonObject(reply?.text) : String(reply?.text ?? '');
        if (typeof responseValidator === 'function') responseValidator(value);
      } catch (error) { failure = error; }
      noteAiStep({ at: new Date(now()).toISOString(), task, stage, attempt, provider, model: reply?.model ?? null, durationMs: Date.now() - started, outcome: failure ? 'rejected' : 'accepted', code: failure ? failure.code || 'invalid' : null });
      if (provider === 'claude') {
        // The exact text this attempt sent and how the app judged the reply,
        // kept so a future model can answer it again offline. Recording may
        // never change or fail a call.
        const at = new Date(now()).toISOString();
        const durationMs = Date.now() - started;
        try {
          recordSample({
            at,
            task,
            stage,
            attempt,
            text,
            systemAppend: '',
            model: reply?.model ?? null,
            requestedModel: profile.model ?? null,
            effort: profile.effort ?? null,
            tools: attemptTools || null,
            costUsd: reply?.costUsd ?? null,
            usage: reply?.usage ?? null,
            durationMs,
            answer: String(reply?.text ?? ''),
            outcome: failure ? 'rejected' : 'accepted',
            validationCode: failure ? (failure.code || 'invalid') : null,
          });
        } catch { /* recording cannot change or fail the call */ }
        try {
          recordUsage({
            at,
            task,
            stage,
            model: reply?.model ?? null,
            effort: profile.effort ?? null,
            usage: reply?.usage ?? null,
            costUsd: reply?.costUsd ?? null,
            provider: 'claude',
          });
        } catch { /* usage reporting cannot change or fail the call */ }
      }
      if (attempt === 0 && provider === 'claude' && shadow.enabled && SHADOW_STAGES.includes(stage)) {
        try {
          shadow.measure({
            kind: 'qa', id: stage, messages: handoffMessages({ text: originalText }),
            validate: (shadowText) => {
              try {
                const shadowValue = json ? firstJsonObject(shadowText) : String(shadowText ?? '');
                if (typeof responseValidator === 'function') responseValidator(shadowValue);
                return { valid: true, code: null };
              } catch (error) { return { valid: false, code: error?.code || 'invalid' }; }
            },
            claude: { model: reply?.model ?? null, effort: profile.effort, costUsd: reply?.costUsd ?? null, durationMs: Date.now() - started,
              outcome: failure ? 'rejected' : 'accepted', validationCode: failure ? (failure.code || 'invalid') : null },
            texts: { claude: String(reply?.text ?? '') },
          });
        } catch { /* shadow measurement never affects the real call */ }
      }
      if (!failure) return value;
      if (signal?.aborted) throw failure;
      lastError = failure;
      lastRejection = rejectionPrompt(failure);
      if (provider === 'offload') {
        // The CLI is stateless: the next turn replays the conversation.
        messages.push({ role: 'assistant', content: String(reply.text ?? '') }, { role: 'user', content: lastRejection });
      } else if (research) {
        // A Parallel session is never persisted, so the next Parallel call cannot
        // resume it: it carries the original prompt plus the rejection text.
        text = `${originalText}\n\n${lastRejection}`;
        if (attempt + 1 < maxAttempts) {
          limitedPaths.clear();
          searchRoute = await parallelRoute(signal);
          if (!searchRoute) throw parallelExhaustedError();
        }
      } else text = lastRejection;
    }
    // Every attempt was a reply rejection (unparseable or invalid), not a
    // transport failure: callers treat it like any exhausted validation.
    const exhausted = lastError || new Error('Claude did not return an acceptable reply.');
    if (exhausted && typeof exhausted === 'object' && !exhausted.code) exhausted.code = 'VALIDATION_FAILED';
    throw exhausted;
  }

  return Object.freeze({
    callText: (prompt, opts) => call(prompt, opts, { json: true }),
    callRaw: (prompt, opts) => call(prompt, opts, { json: !!opts?.responseSchema }),
    // The same calls, reporting their live steps under one panel's key.
    // stepNotes false: the caller reports its own stages (standaloneClaudeActivity.stage).
    withActivity: (key, nodeId = null, { stepNotes = true } = {}) => ({
      callText: (prompt, opts) => call(prompt, opts, { json: true, scope: { key, nodeId, stepNotes } }),
      callRaw: (prompt, opts) => call(prompt, opts, { json: !!opts?.responseSchema, scope: { key, nodeId, stepNotes } }),
    }),
  });
}
