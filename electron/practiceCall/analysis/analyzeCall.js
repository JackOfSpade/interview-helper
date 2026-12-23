import { promises as nodeFs } from 'node:fs';
import path from 'node:path';
import { INTERVIEW_QA_STAGE_PROFILES } from '../../ipc/careerWritingCore.js';
import { trimPracticeFeedback, trimPracticeText, validatePracticeFeedback } from '../../ipc/interviewQaPractice.js';
import { buildReviewPrompt, candidateAnswerKinds, pickedCards, REVIEW_LIMITS, REVIEW_MOMENT_KINDS, REVIEW_SCHEMA } from './reviewPrompt.js';
import { prosodyByEntry } from '../audio/callMetrics.js';
import { buildChapters } from './chapters.js';

// For the call log only; the call itself takes its setting from the same stage.
const REVIEW_PROFILE = INTERVIEW_QA_STAGE_PROFILES['qa-practice-review'];
const MAX_FEEDBACK_RETRIES = 1;
const list = value => (Array.isArray(value) ? value : []);
const clockMs = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const reason = error => (typeof error?.message === 'string' && error.message.trim() ? error.message.trim() : String(error));

/** The clients not passed in; each module is loaded only when it is needed. */
async function resolveClients(deps) {
  // `audioAvailable: false` (a re-run after the recording's raw tracks were deleted) has nothing to transcribe, so nothing is loaded for it.
  const transcribe = deps.transcribe ?? (deps.audioAvailable === false ? null : await (async () => {
    const [{ transcribeVerbatim }, { readElevenLabsKey }] = await Promise.all([import('../eleven/scribe.js'), import('../eleven/elevenKey.js')]);
    return async request => transcribeVerbatim({ ...request, key: await readElevenLabsKey({ execFile: deps.execFile }) });
  })());
  const metrics = deps.metrics ?? (await import('../audio/callMetrics.js')).callMetrics;
  const callText = deps.callText ?? await (async () => {
    const { createInterviewClaudeTransport } = await import('../../ipc/interviewClaudeTransport.js');
    const transport = createInterviewClaudeTransport();
    return request => transport.callText(request.prompt, { task: 'practice-review', claudeStage: 'qa-practice-review', responseSchema: request.schema });
  })();
  return { transcribe, metrics, callText };
}

/** Scribe's verbatim words, bucketed into the candidate answer whose span holds them. */
export function wordsByAnswer(transcript, words) {
  const answers = transcript.map((turn, index) => ({ turn, index }))
    .filter(({ turn }) => turn?.speaker === 'candidate' && clockMs(turn.startMs) !== null);
  const buckets = {};
  for (const word of list(words)) {
    const at = clockMs(word?.startMs) ?? clockMs(word?.start);
    if (at === null) continue;
    const hit = answers.find(({ turn }) => at >= turn.startMs && at <= (clockMs(turn.endMs) ?? Infinity));
    if (!hit) continue;
    (buckets[hit.index] ??= []).push(word);
  }
  return buckets;
}

// A question named in an error is set in «» so a bug report can drop it whole, whatever quotes it holds.
const quoteQuestion = question => `«${String(question ?? '').replace(/[«»]/gu, '')}»`;
const sameText = (left, right) => String(left ?? '').replace(/\s+/g, ' ').trim().toLowerCase() === String(right ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Hold feedback.planned to the cards the call picked: one entry per picked card in plan order, the
 * question copied exactly, `asked` as the engine counted it. Entries that match no picked card (or
 * repeat one) are dropped; a missing card the engine did not ask is added as unasked; a missing card
 * that was asked is an error so the reviewer is told to redo it. The unprepared question is kept when
 * the reviewer reported it and not invented when it did not.
 */
export function repairPlanned(planned, picked) {
  const entries = list(planned);
  const out = [];
  for (const card of picked) {
    const hit = entries.find(entry => sameText(entry.question, card.question));
    if (!hit) {
      if (card.unprepared) continue;
      if (card.asked !== false) return { error: `feedback.planned has no entry for card ${card.number} (${quoteQuestion(card.question)}), which the call asked; list one entry per picked card` };
      out.push({ question: card.question, asked: false, askedAs: '', score: null, covered: '', adapted: '', improve: '', extension: '' });
      continue;
    }
    const asked = card.unprepared || card.asked === null ? hit.asked : card.asked;
    if (asked && !hit.asked) return { error: `feedback.planned marks card ${card.number} (${quoteQuestion(card.question)}) as not asked, but the call asked it; judge the answer to it` };
    out.push(asked ? { ...hit, question: card.question, asked } : { question: card.question, asked: false, askedAs: '', score: null, covered: '', adapted: '', improve: '', extension: '' });
  }
  return { planned: out };
}

const plainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * The host fills in what it already knows: every planned entry's question is the picked card's own text, so a
 * model's copy of it can never fail validation. An entry that names a card exactly keeps that card; one that
 * does not (a mangled copy) takes the card at its position when the counts agree and that card is not claimed.
 */
export function fillPlannedFromPicked(planned, picked) {
  if (!Array.isArray(planned) || !Array.isArray(picked) || !picked.length) return planned;
  const assigned = planned.map(entry => (plainObject(entry) ? picked.find(card => sameText(entry.question, card.question)) ?? null : null));
  if (planned.length === picked.length) {
    // A mangled copy takes the card at its own position, but only when that is unambiguous: every exact match sits at
    // its own position (nothing was reordered) and that card is free. Anything else stays unmatched, so the reply is
    // rejected and corrected, never filed under another card.
    const inOrder = assigned.every((card, index) => !card || card === picked[index]);
    if (inOrder) planned.forEach((entry, index) => { if (plainObject(entry) && !assigned[index]) assigned[index] = picked[index]; });
  }
  return planned.map((entry, index) => (assigned[index] ? { ...entry, question: assigned[index].question } : entry));
}

/** Chapters and moments: over-long titles and labels and over-long lists are cut, anything else is left to the checks. */
function trimLists(raw, trimmed) {
  const out = {};
  for (const [key, max, field, textMax] of [['chapters', REVIEW_LIMITS.chapters, 'title', REVIEW_LIMITS.chapterTitle], ['moments', REVIEW_LIMITS.moments, 'label', REVIEW_LIMITS.momentLabel]]) {
    if (!Array.isArray(raw[key])) continue;
    if (raw[key].length > max) trimmed.push({ path: key, length: raw[key].length, limit: max });
    out[key] = raw[key].slice(0, max).map((entry, index) => {
      if (!plainObject(entry) || typeof entry[field] !== 'string' || entry[field].length <= textMax) return entry;
      trimmed.push({ path: `${key}[${index}].${field}`, length: entry[field].length, limit: textMax });
      return { ...entry, [field]: trimPracticeText(entry[field], textMax) };
    });
  }
  return out;
}

/**
 * Validate the review reply: feedback plus turn-index anchors inside the transcript; `picked` (see pickedCards)
 * holds planned to the picked cards. Over-length model text is trimmed rather than rejected (`trimmed` lists what
 * was cut, as are chapters repeating an interviewer turn that already has one); every remaining violation is collected into the one error, so the correction can name them all.
 */
export function checkReview(raw, transcript, picked = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'the review reply was not a JSON object', trimmed: [] };
  const trimmed = [];
  const cut = trimPracticeFeedback(raw.feedback);
  trimmed.push(...cut.trimmed);
  const hasPicked = Array.isArray(picked) && picked.length;
  // Filled after the trimming: the plan's own question is host text and is never cut.
  const given = hasPicked && plainObject(cut.feedback) ? { ...cut.feedback, planned: fillPlannedFromPicked(cut.feedback.planned, picked) } : cut.feedback;
  const problems = [];
  let feedback = null;
  try {
    feedback = validatePracticeFeedback(given, { all: true });
  } catch (error) {
    const issues = Array.isArray(error?.issues) && error.issues.length ? error.issues : [reason(error)];
    for (const issue of issues) problems.push(`feedback: ${issue}`);
  }
  if (feedback && hasPicked) {
    const repaired = repairPlanned(feedback.planned, picked);
    if (repaired.error) problems.push(repaired.error);
    else feedback = { ...feedback, planned: repaired.planned };
  }
  const lists = trimLists(raw, trimmed);
  const chapters = [];
  if (!Array.isArray(lists.chapters)) problems.push('chapters must be an array');
  const seen = new Set();
  for (const [position, entry] of (lists.chapters ?? []).entries()) {
    const index = entry?.questionTurnIndex;
    if (!Number.isInteger(index) || index < 0 || index >= transcript.length) { problems.push(`chapters: ${JSON.stringify(index)} is not a transcript turn index`); continue; }
    if (transcript[index]?.speaker !== 'interviewer') { problems.push(`chapters: turn ${index} is not an interviewer turn`); continue; }
    const title = typeof entry.title === 'string' ? entry.title.trim() : '';
    if (!title) { problems.push(`chapters: turn ${index} needs a title`); continue; }
    // A reviewer may split one interviewer turn into several chapters; the first valid one stands, the rest are cut, not rejected (a rejection costs a whole second review call).
    if (seen.has(index)) { trimmed.push({ path: `chapters[${position}]`, dropped: 'repeated turn', turn: index }); continue; }
    seen.add(index);
    chapters.push({ questionTurnIndex: index, title });
  }
  const moments = [];
  if (!Array.isArray(lists.moments)) problems.push('moments must be an array');
  for (const entry of lists.moments ?? []) {
    const index = entry?.turnIndex;
    if (!Number.isInteger(index) || index < 0 || index >= transcript.length) { problems.push(`moments: ${JSON.stringify(index)} is not a transcript turn index`); continue; }
    if (!REVIEW_MOMENT_KINDS.includes(entry.kind)) { problems.push(`moments: kind must be one of ${REVIEW_MOMENT_KINDS.join(', ')}`); continue; }
    const label = typeof entry.label === 'string' ? entry.label.trim() : '';
    if (!label) { problems.push(`moments: turn ${index} needs a label`); continue; }
    const quote = typeof entry.quote === 'string' ? entry.quote.trim() : '';
    moments.push({ turnIndex: index, label, kind: entry.kind, ...(quote ? { quote } : {}) });
  }
  if (problems.length) return { error: problems.join('; '), trimmed };
  return { review: { feedback, chapters, moments }, trimmed };
}

/**
 * Word times for an answer said in the AI voice, which is not transcribed word by word: its sent words are spread over
 * its recorded lines, each at the same rate. Empty when the record has no lines.
 */
function linedWords(turn) {
  const spans = list(turn?.lineSpans).filter(span => clockMs(span?.startMs) !== null && clockMs(span?.endMs) !== null && span.endMs > span.startMs);
  const words = typeof turn?.sentText === 'string' ? turn.sentText.split(/\s+/u).filter(Boolean) : [];
  if (turn?.voiced !== true || !spans.length || !words.length) return [];
  const size = words.reduce((sum, word) => sum + word.length + 1, 0);
  const total = spans.reduce((sum, span) => sum + span.endMs - span.startMs, 0);
  let before = 0;
  return words.map(text => {
    let left = (before / size) * total;
    before += text.length + 1;
    const span = spans.find(item => { const length = item.endMs - item.startMs; if (left < length) return true; left -= length; return false; }) ?? spans.at(-1);
    return { text, startMs: Math.round(Math.min(span.endMs, span.startMs + left)) };
  });
}

const momentWords = text => String(text ?? '').toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
/**
 * When a flagged moment's quote was said: the start of the stretch of the turn's timed words that shares most words with
 * it, when that is at least half of the quote (the recogniser and the sent words differ a little). Null otherwise.
 */
export function momentAtMs(moment, wordsByTurn = {}, transcript = []) {
  const quote = momentWords(moment?.quote);
  const turn = transcript?.[moment?.turnIndex];
  const given = list(wordsByTurn?.[moment?.turnIndex]);
  const words = (given.length ? given : linedWords(turn)).flatMap(word => {
    const at = clockMs(word?.startMs) ?? clockMs(word?.start);
    return at === null ? [] : momentWords(word.text ?? word.word).map(text => ({ at, text }));
  });
  let best = null;
  let bestScore = 0;
  for (let from = 0; quote.length && from < words.length; from += 1) {
    // Counted in order, so the window starts where the quote does.
    let next = 0;
    let score = words[from].text === quote[0] ? 0.5 : 0;
    for (const word of words.slice(from, from + quote.length + 2)) {
      const hit = quote.indexOf(word.text, next);
      if (hit >= 0 && hit - next <= 2) { score += 1; next = hit + 1; }
    }
    if (score > bestScore) { best = words[from].at; bestScore = score; }
  }
  return bestScore >= quote.length / 2 ? best : null;
}

/** Filler totals: the review's counted total, with filler moments split per answer. */
export function fillerTotals({ feedback, moments = [], transcript = [], durationMs = 0 }) {
  const answers = transcript.map((turn, index) => ({ turn, index })).filter(({ turn }) => turn?.speaker === 'candidate');
  const starts = answers.map(({ turn }) => clockMs(turn.startMs) ?? 0);
  const byAnswer = answers.map(() => 0);
  for (const moment of list(moments)) {
    if (moment?.kind !== 'filler') continue;
    const at = clockMs(transcript[moment.turnIndex]?.startMs) ?? 0;
    let slot = -1;
    starts.forEach((start, position) => { if (start <= at) slot = position; });
    if (slot >= 0) byAnswer[slot] += 1;
  }
  const reported = feedback?.delivery?.fillerCount;
  const total = Number.isInteger(reported) && reported >= 0 ? reported : byAnswer.reduce((sum, count) => sum + count, 0);
  const perMinute = durationMs > 0 ? Math.round((total / (durationMs / 60_000)) * 10) / 10 : 0;
  return { total, perMinute, byAnswer };
}

/** Write analysis.json atomically (temp file, 0600, then rename). */
async function writeAnalysis(callDir, analysis, io = {}) {
  const mkdir = io.mkdir ?? nodeFs.mkdir;
  const writeFile = io.writeFile ?? nodeFs.writeFile;
  const rename = io.rename ?? nodeFs.rename;
  const unlink = io.unlink ?? nodeFs.unlink;
  const target = path.join(callDir, 'analysis.json');
  const temp = path.join(callDir, `.analysis.json.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  await mkdir(callDir, { recursive: true });
  try {
    await writeFile(temp, `${JSON.stringify(analysis, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  return target;
}

// The debug log caps a string at 2000 characters and a line at about 16000, so a reply goes in pieces to be joined.
const LOG_PIECE = 1900;
const LOG_PIECES_PER_LINE = 4;
/** The reply as text, split for the debug log: the first lines' worth for the reply event, the rest for follow-up events. */
function replyForLog(raw) {
  let text;
  try { text = typeof raw === 'string' ? raw : JSON.stringify(raw) ?? String(raw); } catch { text = String(raw); }
  const pieces = text.match(new RegExp(`[\\s\\S]{1,${LOG_PIECE}}`, 'gu')) ?? [''];
  const groups = [];
  for (let at = 0; at < pieces.length; at += LOG_PIECES_PER_LINE) groups.push(pieces.slice(at, at + LOG_PIECES_PER_LINE));
  return { first: { replyChars: text.length, replyText: groups[0] }, more: groups.slice(1) };
}
/** Path and length of every string over 200 characters in the reply, to see which field ran long. */
function longFields(value, at = '', out = {}, depth = 0) {
  if (typeof value === 'string') { if (value.length > 200) out[at || '(root)'] = value.length; } else if (value && typeof value === 'object' && depth < 6) {
    for (const [key, item] of Object.entries(value)) longFields(item, Array.isArray(value) ? `${at}[${key}]` : at ? `${at}.${key}` : key, out, depth + 1);
  }
  return out;
}

/**
 * What a re-run of a failed review needs beyond the call record: the role and company, and the picked pool cards
 * (by their pool number) the prompt describes. Kept in the failed analysis, since the plan lives only in memory.
 */
export function retryContext(picked, brief) {
  const pool = {};
  for (const entry of list(picked)) if (entry && !entry.unprepared && entry.card && typeof entry.card === 'object') pool[entry.number] = entry.card;
  const title = brief?.role?.title ?? brief?.title;
  const company = brief?.role?.company ?? brief?.company;
  return { role: { ...(typeof title === 'string' ? { title } : {}), ...(typeof company === 'string' ? { company } : {}) }, pool };
}
/** The plan array pickedCards reads, rebuilt from a retry context: the picked cards at their pool positions. */
export function planFromRetryContext(context) {
  const pool = plainObject(context?.pool) ? context.pool : {};
  const plan = [];
  for (const [number, card] of Object.entries(pool)) if (Number.isInteger(Number(number)) && Number(number) >= 1 && plainObject(card)) plan[Number(number) - 1] = card;
  // A hole would shift the cards when the prompt filters the list, so every unpicked position holds an empty card.
  return Array.from(plan, card => card ?? {});
}

export async function analyzeCall({ callDir, callRecord = {}, plan: givenPlan, brief: givenBrief, retry = null, review = null, deps = {} } = {}) {
  if (typeof callDir !== 'string' || !callDir) throw new Error('analyzeCall needs the call directory.');
  // A re-run has no live plan or brief: the retry context (see retryContext) stands in for them.
  const plan = givenPlan ?? (retry ? planFromRetryContext(retry) : undefined);
  const brief = givenBrief ?? (retry ? { role: retry.role ?? {} } : undefined);
  if (!callRecord || typeof callRecord !== 'object') throw new Error('analyzeCall needs the call record.');
  const transcript = list(callRecord.transcript);
  const durationMs = clockMs(callRecord.durationMs) ?? transcript.reduce((max, turn) => Math.max(max, clockMs(turn?.endMs) ?? 0), 0);
  const createdAt = (deps.now ?? (() => new Date().toISOString()))();
  const clients = await resolveClients(deps);

  // Progress for the call window; a listener that throws never stops the analysis.
  const stage = name => { try { deps.onStage?.(name); } catch { /* display only */ } };
  // Diagnostics for the call's debug log (and so bug reports): states, sizes, durations and error
  // text, and the review's reply in full (the log keeps full content). A listener that throws never stops the analysis.
  const now = typeof deps.clock === 'function' ? deps.clock : () => Date.now();
  const begun = now();
  const elapsed = (from = begun) => Math.round(now() - from);
  const event = (name, fields) => { try { deps.onEvent?.(name, fields); } catch { /* diagnostics only */ } };
  event('begin', {
    transcriptEntries: transcript.length, durationMs, planCards: list(plan).length,
    hasBrief: !!brief, toneSamples: list(callRecord.toneSamples).length, prosodySamples: list(callRecord.candidateProsody).length,
    clients: { transcribe: !!clients.transcribe, metrics: !!clients.metrics, callText: !!clients.callText }, audioAvailable: deps.audioAvailable !== false,
  });

  let words = [];
  let transcriptionError = null;
  // A call with no live speech has a silent candidate track: there is nothing to transcribe,
  // and the review is not told that transcription failed.
  const answerKinds = candidateAnswerKinds(transcript);
  // Only the microphone is worth transcribing: a voiced line's words are known, and a call of voiced lines only has no live speech.
  const nothingSpoken = answerKinds.live === 0;
  event('answers', { ...answerKinds });
  if (!nothingSpoken && !clients.transcribe) {
    // The raw tracks are gone (a re-run of a failed review): the review goes without the word-level view and is told so.
    transcriptionError = 'the recording of the spoken answers is no longer kept';
    event('transcription', { skipped: 'no-audio' });
  } else if (!nothingSpoken) {
    stage('transcribing');
    const started = now();
    try {
      const scribed = await clients.transcribe({ path: path.join(callDir, 'candidate.wav') });
      words = list(scribed?.words);
      event('transcription', { ms: elapsed(started), words: words.length });
    } catch (error) {
      // Scribe failing only costs the word-level view; the call still gets metrics and a review.
      transcriptionError = reason(error);
      event('transcription', { ms: elapsed(started), failed: true, error: transcriptionError, code: error?.code ?? null, status: error?.status ?? null });
    }
  } else {
    event('transcription', { skipped: 'nothing-spoken' });
  }
  let metrics = null;
  let metricsError = null;
  stage('metrics');
  const metricsStarted = now();
  try {
    metrics = await clients.metrics({
      transcript,
      candidateProsody: list(callRecord.candidateProsody),
      baselineSnapshot: callRecord.voiceBaseline ?? null,
      pauseSpans: list(callRecord.pauseSpans),
      ...(callRecord.voicedBaseline ? { voicedBaselineSnapshot: callRecord.voicedBaseline } : {}),
    });
    event('metrics', { ms: elapsed(metricsStarted), keys: metrics && typeof metrics === 'object' ? Object.keys(metrics).slice(0, 30) : [] });
  } catch (error) {
    metricsError = reason(error);
    event('metrics', { ms: elapsed(metricsStarted), failed: true, error: metricsError });
  }
  const wordsByTurn = wordsByAnswer(transcript, words);
  event('words-by-answer', { answersWithWords: Object.keys(wordsByTurn).length, wordsPlaced: Object.values(wordsByTurn).reduce((sum, bucket) => sum + bucket.length, 0), wordsTotal: words.length });
  // analysis.json key order follows the build doc.
  const compose = ({ status, chapters, fillers, error: failure, retry }) => ({
    callId: callRecord.callId, status, createdAt, metrics, chapters,
    toneTimeline: list(callRecord.toneSamples), fillers,
    ...(failure ? { error: failure } : {}),
    ...(retry ? { retry } : {}),
    ...(metricsError ? { metricsError } : {}),
  });

  // `review` ({ schema, profile, prompt, check }) stands in for the mock interview's review; everything around it is shared.
  const picked = review ? null : pickedCards(callRecord, plan);
  const profile = review?.profile ?? REVIEW_PROFILE;
  event('picked', {
    cards: list(picked).length, asked: list(picked).filter(card => card?.asked === true).length,
    unasked: list(picked).filter(card => card?.asked === false).length, unprepared: list(picked).some(card => card?.unprepared),
    wholePlanPrompt: !(Array.isArray(picked) && picked.length),
  });
  let checked = null;
  let error = null;
  stage('review');
  for (let attempt = 0; attempt <= MAX_FEEDBACK_RETRIES && !checked; attempt += 1) {
    const request = review
      ? { prompt: review.prompt({ callRecord, wordsByTurn, transcriptionError, correction: error }), schema: review.schema, profile }
      : { prompt: buildReviewPrompt({ callRecord, plan, brief, metrics, wordsByTurn, transcriptionError, correction: error }), schema: REVIEW_SCHEMA, profile };
    const started = now();
    event('review-request', { attempt: attempt + 1, promptChars: request.prompt.length, correction: !!error, model: profile?.model, effort: profile?.effort });
    let raw;
    try {
      raw = await clients.callText(request);
    } catch (thrown) {
      error = `the review call failed: ${reason(thrown)}`;
      event('review-reply', { attempt: attempt + 1, ms: elapsed(started), outcome: 'call-failed', error, code: thrown?.code ?? null, status: thrown?.status ?? null });
      continue;
    }
    const replyShape = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? { keys: Object.keys(raw).slice(0, 20), chapters: Array.isArray(raw.chapters) ? raw.chapters.length : null, moments: Array.isArray(raw.moments) ? raw.moments.length : null, planned: Array.isArray(raw.feedback?.planned) ? raw.feedback.planned.length : null }
      : { type: Array.isArray(raw) ? 'array' : typeof raw };
    const checkedAttempt = review ? review.check(raw, callRecord) : checkReview(raw, transcript, picked);
    const fullReply = replyForLog(raw);
    const trimmed = checkedAttempt.trimmed ?? [];
    if (checkedAttempt.review) {
      checked = checkedAttempt.review;
      event('review-reply', { attempt: attempt + 1, ms: elapsed(started), outcome: 'accepted', ...replyShape, ...fullReply.first, fieldLengths: longFields(raw), ...(trimmed.length ? { trimmed } : {}), keptChapters: checked.chapters.length, keptMoments: checked.moments.length, keptPlanned: list(checked.feedback?.planned).length });
    } else {
      error = checkedAttempt.error;
      event('review-reply', { attempt: attempt + 1, ms: elapsed(started), outcome: 'rejected', error, ...replyShape, ...fullReply.first, fieldLengths: longFields(raw), ...(trimmed.length ? { trimmed } : {}) });
    }
    fullReply.more.forEach((group, at) => event('review-reply-text', { attempt: attempt + 1, group: at + 2, groups: fullReply.more.length + 1, replyText: group }));
  }
  if (!checked) {
    const analysis = compose({ status: 'failed', chapters: [], fillers: { total: 0, perMinute: 0, byAnswer: [] }, error, ...(review ? {} : { retry: retryContext(picked, brief) }) });
    await writeAnalysis(callDir, analysis, deps);
    event('done', { status: 'failed', ms: elapsed(), error });
    return { analysis, feedback: null };
  }

  // The call clock starts at the answer but every transcript time is on the recording's
  // timeline, which began earlier; the chapters live on the recording's timeline.
  const timelineMs = Math.max(durationMs + (clockMs(callRecord.recordingLeadMs) ?? 0), transcript.reduce((max, turn) => Math.max(max, clockMs(turn?.endMs) ?? 0), 0));
  const chapters = buildChapters({
    transcript, reviewChapters: checked.chapters, moments: checked.moments.map(moment => ({ ...moment, atMs: momentAtMs(moment, wordsByTurn, transcript) })), metrics,
    candidateProsodyByTurn: prosodyByEntry(transcript, callRecord.candidateProsody), durationMs: timelineMs,
  });
  const analysis = compose({ status: 'ready', chapters, fillers: fillerTotals({ feedback: checked.feedback, moments: checked.moments, transcript, durationMs }) });
  await writeAnalysis(callDir, analysis, deps);
  event('done', { status: 'ready', ms: elapsed(), chapters: chapters.length, fillers: analysis.fillers?.total ?? null, timelineMs, metricsError });
  return { analysis, feedback: { ...checked.feedback, callId: callRecord.callId } };
}
