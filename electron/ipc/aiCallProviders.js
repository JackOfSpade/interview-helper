// The single place naming every AI call routed off Claude. Keys are `qa:<interview stage>`.
// No routed call falls back to Claude (the owner's rule, 2026-11-15): a DeepSeek failure fails the call
// with its OFFLOAD_* code and a retry goes to DeepSeek again. The `claude` field records the setting a call
// ran on before it was routed (and what runs when INFINITE_CANVAS_OFFLOAD_STAGES=off).
import { CAREER_WRITING_DEFAULT_PROFILE, INTERVIEW_QA_STAGE_PROFILES } from './careerWritingCore.js';

export const OFFLOAD_REASONING_LEVELS = Object.freeze(['off', 'low', 'medium', 'high', 'max']);

const OFFLOAD_ROUTE_NAMES = Object.freeze(['deepseek-flash', 'deepseek-pro']);

/** The offload CLI's reasoning request for a level; an unknown level throws. */
export function offloadReasoning(level) {
  if (level === 'off') return { enabled: false };
  if (typeof level === 'string' && OFFLOAD_REASONING_LEVELS.includes(level)) return { enabled: true, effort: level };
  throw new Error(`Unknown offload reasoning level: ${String(level)}`);
}

const DECIDED = '2026-11-07';
const WHY = 'Unmeasured entry: name the measurement behind every routing choice.';

/** A `qa:<interview stage>` entry. `claude` is the stage's own interview profile, kept for the record: a routed interview call never falls back to it. */
const qaEntry = (stage, route = 'deepseek-flash', reasoning = 'high', why = WHY, options = {}) => Object.freeze({
  provider: 'offload',
  route,
  reasoning,
  claude: INTERVIEW_QA_STAGE_PROFILES[stage] || CAREER_WRITING_DEFAULT_PROFILE,
  decided: options?.decided || DECIDED,
  why,
});

// Model, reasoning and rationale of each routed stage; docs/ai-model-selection.md has the measurements.
export const AI_CALL_PROVIDERS = Object.freeze({
  'qa:qa-practice-order': qaEntry('qa-practice-order', 'deepseek-flash', 'low',
    'The one real 26-question prompt x 2 runs, blind-judged against its ordering rules: 9 and 9 (production Opus low 8; Flash high 9 and 8; Pro low and high 8 and 9); reasoning off repeated a question once; $0.001 vs $0.014 per call.',
    { decided: '2026-11-15' }),
  // Measured 2026-11-20 on Interview Helper's own recorded prompts (docs/ai-model-selection.md), Claude and DeepSeek
  // arms side by side, blind-judged. Each `claude` field keeps the setting the stage ran on before.
  'qa:qa-brief': qaEntry('qa-brief', 'deepseek-pro', 'low',
    '5 real Prepare prompts x 2 runs, blind-judged: 6.56 against Opus low reruns 6.35 and 6.45 and production 6.55; first-try valid 9/10 (Opus low 10/10); Flash failed exact copy on half its answers; $0.021 vs $0.123 per call.',
    { decided: '2026-11-20' }),
  'qa:qa-approach-reminders': qaEntry('qa-approach-reminders', 'deepseek-flash', 'medium',
    '3 real prompts x 2 runs, blind-judged: 7.67 against Opus medium 6.33 (reruns 6.8 and 5.8) and production 6.00, 6/6 valid; Flash off and low scored lower; $0.0023 vs $0.051 per call.',
    { decided: '2026-11-20' }),
  'qa:qa-technical-topics': qaEntry('qa-technical-topics', 'deepseek-flash', 'low',
    '2 real postings x 2 runs, blind-judged: 6.75 against the best 7.5 (Opus low, Flash high) and Sonnet low 5.75, which skipped database and architecture topics; all valid; Flash off marked a non-technical question technical; $0.0006 vs $0.019 per call.',
    { decided: '2026-11-20' }),
  'qa:typed-job-intake': qaEntry('typed-job-intake', 'deepseek-flash', 'low',
    '16 typed inputs (3 real, 13 written: links, company and role forms, same-name companies, unclear text) x 2 runs: 32/32 exactly right, the same as Haiku medium; Flash off 31/32, Sonnet low 28/32; $0.00011 vs $0.00041 per call.',
    { decided: '2026-11-20' }),
  // qa:typed-job-listing was routed here (Flash, reasoning off) from 2026-11-20 to 2026-12-21, when real research inputs showed invented pay and watered-down requirements; it is back on Claude (careerWritingCore.js).
  'qa:qa-key-points': qaEntry('qa-key-points', 'deepseek-flash', 'medium',
    '8 real answers x 2 runs, blind-judged twice: 7.38 against Sonnet low 7.17 over three rounds, 16/16 accepted by the app; Flash low swung between 6.63 and 7.63 and Flash off dropped main beats; $0.0006 vs $0.0094 per call, about 4 s against 1.3 s.',
    { decided: '2026-12-21' }),
  'qa:practice-call-plan': qaEntry('practice-call-plan', 'deepseek-flash', 'high',
    '7 real plan prompts, blind-judged: 8.12 against Opus high 8.50 (reruns differ 0.5-1.5 per case) and production 8.35, first-try valid 7/10 (Opus high 6/7), outputs well under the 32k cap; about $0.013 vs $0.24 per accepted plan. Not live: it runs before the ring.',
    { decided: '2026-11-20' }),
});

/** True when INFINITE_CANVAS_OFFLOAD_STAGES=off turns every routed call back to Claude. */
export function offloadStagesDisabled(env = process.env) {
  return env?.INFINITE_CANVAS_OFFLOAD_STAGES === 'off';
}

/** The routed call for a key, with env overrides applied; null when it stays on Claude. */
export function routedCall(key, { env = process.env, table = AI_CALL_PROVIDERS } = {}) {
  if (offloadStagesDisabled(env)) return null;
  const entry = table?.[key];
  if (!entry || entry.provider !== 'offload') return null;
  const routeEnv = env?.INFINITE_CANVAS_OFFLOAD_ROUTE;
  const reasoningEnv = env?.INFINITE_CANVAS_OFFLOAD_REASONING;
  return {
    ...entry,
    route: OFFLOAD_ROUTE_NAMES.includes(routeEnv) ? routeEnv : entry.route,
    reasoning: OFFLOAD_REASONING_LEVELS.includes(reasoningEnv) ? reasoningEnv : entry.reasoning,
  };
}
