/**
 * The Claude model and effort of every stage. Aliases resolve to the newest
 * release. Results: docs/ai-model-selection.md.
 */

export const CLAUDE_SONNET_MODEL = 'sonnet';
export const CLAUDE_OPUS_MODEL = 'opus';
const CLAUDE_HAIKU_MODEL = 'haiku';
export const CAREER_WRITING_DEFAULT_PROFILE = Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'high' });

// Interview Q&A. qa-research, 2026-12-21 (Opus 5.6): on five real postings, blind-judged, Opus medium
// scored 7.90 on both runs against Opus high 7.40 and 7.88 at 24% less cost, with no serious
// fault; Opus low and Sonnet high or medium scored lower (docs/ai-model-selection.md).
export const INTERVIEW_QA_STAGE_PROFILES = Object.freeze({
  // Since 2026-11-20 the stages below marked [routed] run on DeepSeek with no Claude fallback (aiCallProviders.js, `qa:` keys); their profile here is what they ran on before.
  'qa-research': Object.freeze({ model: CLAUDE_OPUS_MODEL, effort: 'medium' }),
  // qa-brief, 2026-11-10: Opus low scored within the noise of an Opus medium rerun in blind judging of 4 real Prepare briefs (7.5 vs 8.0; two production runs differ by 0.75) at 39% less cost; Sonnet medium and Haiku medium scored 7.0 (docs/ai-model-selection.md).
  'qa-brief': Object.freeze({ model: CLAUDE_OPUS_MODEL, effort: 'low' }), // [routed]
  // qa-disclosures, 2026-11-12: Sonnet low matched Opus low's extraction and mapping answers on 2 real prompts x 2 runs at about 43% less; Haiku dropped extracted questions. 2026-12-21 (5.6, 24 prompts): 9.00 against 7.56 for Haiku low (docs/ai-model-selection.md).
  'qa-disclosures': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'low' }),
  // qa-practice-order, 2026-11-12: Blind judge gave Opus low reruns 10 and 10, production 9; every Sonnet and Haiku setting scored 2-8, and one Haiku answer repeated a question (docs/ai-model-selection.md).
  'qa-practice-order': Object.freeze({ model: CLAUDE_OPUS_MODEL, effort: 'low' }),
  // qa-card-repair, 2026-12-21 (Sonnet 5.6, Opus 5.6): on 4 real repairs x 3 rounds, blind-judged twice, Sonnet low scored 7.44 over its two rounds against Opus low 6.70 over three, with no serious fault (Opus low 5), and all 8 replies passed the app's checks first time, at about half the cost (docs/ai-model-selection.md).
  'qa-card-repair': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'low' }),
  // qa-write, 2026-12-21 (5.6): on 4 real banks x 2 rounds, blind-judged twice, Opus low scored 7.88 and 8.00 against Sonnet medium 7.00 and 6.25 and Sonnet high 7.63 and 6.88, with fuller, more specific stories; all 8 banks written through the app passed, with 5 cards sent to repair against 8. It costs about twice as much, $0.77 against $0.35 a bank (docs/ai-model-selection.md).
  'qa-write': Object.freeze({ model: CLAUDE_OPUS_MODEL, effort: 'low' }),
  // Post-call review of an in-app practice call (judgement and writing, one call per practice). 2026-12-21 (5.6): on 7 real calls, blind-judged twice, Sonnet medium scored 7.14 over three rounds against Opus medium 7.20 over four, with the same share of flagged faults, at about half the cost, rejected replies included; Sonnet low saved nothing more and was rejected more often, and DeepSeek Flash high scored 4.93 (docs/ai-model-selection.md).
  'qa-practice-review': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'medium' }),
  // Recall practice (electron/recall/; docs/ai-model-selection.md has the first tests). qa-recall-plan: one saved answer split into the parts a rehearsal checks, with a cue, a question and whether it is essential for each, and other wordings of the question.
  'qa-recall-plan': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'low' }),
  // qa-recall-review: which parts of each saved answer the person said themselves on a recall interview, and how they spoke; one call per interview.
  'qa-recall-review': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'medium' }),
  // qa-recall-wand: the reply the wand says on a recall interview, from the saved answer only. The call stands still while it is written.
  'qa-recall-wand': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'low' }),
  // Planning of an in-app practice call (cast, questions, time, probes and prepared problems, one call per practice): Opus high, not yet tested (docs/ai-model-selection.md).
  'practice-call-plan': Object.freeze({ model: CLAUDE_OPUS_MODEL, effort: 'high' }), // [routed]
  // practice-call-draft-answer (testing aid: the candidate's chat reply to the latest question, put in the chat box and never sent on its own; electron/practiceCall/draftAnswer.js): Opus low. 2026-12-21 (Opus 5.6, Sonnet 5.6): on 13 real prompts, blind-judged twice, Opus low scored 8.38 against Sonnet low 7.75, no serious fault on either, and was quicker (26 runs each, side by side: p95 3.0 s against 4.4 s) at twice the cost, about $0.065 a call; Haiku low broke character or format (docs/ai-model-selection.md). The person waits on it mid-call.
  'practice-call-draft-answer': Object.freeze({ model: CLAUDE_OPUS_MODEL, effort: 'low' }),
  // practice-call-draft-work (testing aid: the wand working a coding-pad exercise as a strong candidate would, as steps of a spoken line and the pad after it; electron/practiceCall/draftAnswer.js): Sonnet low. 2026-12-21 (5.6, 15 real prompts): blind-judged 7.90 against Opus low 8.10, all code right, and side by side its slowest answer took 21.8 s against 52.8 s (docs/ai-model-selection.md). The code is shown as what a great answer looks like, so it must be right; the person waits on it once per exercise.
  'practice-call-draft-work': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'low' }),
  // practice-call-candidate-voice (delivery tags for the candidate's sent chat message, spoken on the call in the candidate's voice; electron/practiceCall/candidateVoice.js): Sonnet low. First test 2026-12-21 (Sonnet 5.6, 24 real lines): no serious fault, p95 1.1 s (docs/ai-model-selection.md). The interviewer waits on it, the words are checked unchanged, and a wrong tag costs little.
  'practice-call-candidate-voice': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'low' }),
  // practice-call-visual-pick (during setup: whether one of the Commons pictures found for a shared screen really makes the question clearer, and which; it reads the images; electron/practiceCall/visuals.js): Sonnet medium. 2026-12-21 (5.6): right on all 24 choices and all 9 near misses; Sonnet low did as well at the same cost, Haiku medium took 3 of 9 near misses (docs/ai-model-selection.md).
  'practice-call-visual-pick': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'medium' }),
  // practice-call-diagram (during setup: a diagram or chart for a shared screen, drawn as SVG from the screen's own content, every value checked against it): Opus low. First test 2026-12-21 (Opus 5.6, 6 real screens x 2 runs): every value matched its screen (docs/ai-model-selection.md).
  'practice-call-diagram': Object.freeze({ model: CLAUDE_OPUS_MODEL, effort: 'low' }),
  // qa-approach-reminders (general good-practice reminders for how-do-you-work questions, one call per Prepare): Opus medium, not yet tested. The advice itself is the output, so it gets more thought than a short reminder (docs/ai-model-selection.md).
  'qa-approach-reminders': Object.freeze({ model: CLAUDE_OPUS_MODEL, effort: 'medium' }), // [routed]
  // qa-gap-answers (which unanswered questions the career text cannot answer, and the honest admission, closest experience and reminders for those; one call per Prepare that has unanswered cards). 2026-11-20: on 3 real prompts x 2 runs, blind-judged, Opus low tied Opus medium (7.50 vs 7.50, reruns 7.33 and 7.67) with no false gaps, at about 15% less; every Sonnet, Haiku and DeepSeek setting scored lower or called real experience a gap. 2026-12-21 (5.6): Sonnet low scored the same at half the cost, but the app's wording check dropped more of its lines, so Opus low stays (docs/ai-model-selection.md).
  'qa-gap-answers': Object.freeze({ model: CLAUDE_OPUS_MODEL, effort: 'low' }),
  // qa-technical-topics (the list of technical subjects a posting's interview would test, one call per posting): Sonnet low, not yet tested. Chosen by analogy with qa-disclosures, another extraction from supplied text where Sonnet low kept everything and Haiku dropped items.
  // qa-key-points (recall cues made from one answer the person reviewed; electron/ipc/interviewKeyPoints.js): ran on Sonnet low until 2026-12-21 (docs/ai-model-selection.md).
  'qa-key-points': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'low' }), // [routed]
  // qa-answer-rewrite (one saved answer written again on request; electron/ipc/interviewAnswerRewrite.js): Sonnet medium. 2026-12-21 (5.6): on 8 saved answers, blind-judged, 7.75 against Opus low 7.44 and Sonnet low 7.25, which costs the same as medium (docs/ai-model-selection.md).
  'qa-answer-rewrite': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'medium' }),
  'qa-technical-topics': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'low' }), // [routed]
  // Typed-job stages (a typed link, or a company and role, turned into a job for Prepare; electron/ipc/interviewTypedJob.js). All are tested (docs/ai-model-selection.md).
  // typed-job-intake: short-text understanding into JSON, like job-preference-interpretation, where Haiku medium was judged best.
  'typed-job-intake': Object.freeze({ model: CLAUDE_HAIKU_MODEL, effort: 'medium' }), // [routed]
  // typed-job-posting: reads a whole fetched page and copies the posting text out. 2026-11-20: on 3 real pages plus 3 planted ones (closed notice, job list) x 2 runs, blind-judged, Haiku medium copied the most complete posting (9.19 against 6.54 for Sonnet low, which cut benefits and closing sections, as production did) at a tenth of the cost; every setting classified closed and non-posting pages correctly (docs/ai-model-selection.md).
  'typed-job-posting': Object.freeze({ model: CLAUDE_HAIKU_MODEL, effort: 'medium' }),
  // typed-job-research: Parallel web research about one company. 2026-11-20: on 10 distinct targets, blind-judged twice, Sonnet high scored 7.87 against Opus high 8.02 (same-case reruns 7.50 and 7.60) at about 45% of the cost, all first-try valid; Haiku high scored 7.42, thinner, and one answer was rejected by the app (docs/ai-model-selection.md).
  'typed-job-research': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'high' }),
  // typed-job-listing: realistic stand-in posting written from research alone. 2026-12-21: on 8 prompts built from real research x 2 rounds, blind-judged twice, Sonnet low scored 8.28 against Opus low 8.53 at less than half the cost, neither with a serious fault; DeepSeek Flash with reasoning off, its setting since 2026-11-20, scored 5.75, invented a pay range and made an asked-for language optional (docs/ai-model-selection.md).
  'typed-job-listing': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'low' }),
  // listing-summary: a two-or-three-sentence summary and up to five key points of a job listing, shown before a practice call (one call per listing, saved; electron/ipc/interviewListingSummary.js). Sonnet low. 2026-12-21 (5.6): on 15 real listings, blind-judged, 8.40 and 8.47 against at most 7.13 for any DeepSeek setting and 5.17 for Haiku low, which left out requirements or broke the length limit (docs/ai-model-selection.md).
  'listing-summary': Object.freeze({ model: CLAUDE_SONNET_MODEL, effort: 'low' }),
  // career-file-to-text: Claude reads one dropped image (or document) and copies its text out verbatim, in reading order, with [unreadable] for a part it cannot read (electron/ipc/interviewCareerFileConversion.js). 2026-11-20: on 3 rendered résumé images (one column, two columns, rotated and blurred) x 2 runs, Haiku high copied every word exactly, as Sonnet low and medium did, at about a fifteenth of the cost; Haiku medium dropped a word once. Synthetic images only; re-check on a real photo or scan (docs/ai-model-selection.md).
  'career-file-to-text': Object.freeze({ model: CLAUDE_HAIKU_MODEL, effort: 'high' }),
});

export function careerWritingStageProfile(stage) {
  return INTERVIEW_QA_STAGE_PROFILES[stage] || CAREER_WRITING_DEFAULT_PROFILE;
}
