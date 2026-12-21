import { INTERVIEW_PRACTICE_FEEDBACK_SCHEMA, PRACTICE_FEEDBACK_LIMITS as LIMITS } from '../../ipc/interviewQaPractice.js';
import { prosodyByEntry } from '../audio/callMetrics.js';
import { activeClock } from './activeTime.js';

/** Limits of the chapters and moments lists, shared by the schema, the prompt and the trimming in analyzeCall. */
export const REVIEW_LIMITS = Object.freeze({ chapters: 40, moments: 40, chapterTitle: 120, momentLabel: 200 });

/** Kinds the reviewer may flag; `filler` marks a counted filler moment. */
export const REVIEW_MOMENT_KINDS = Object.freeze(['moment', 'filler']);

// Feedback without `session`: the call record already says which session this
// was, and the call service re-attaches it when the feedback is stored.
const reviewFeedbackSchema = Object.freeze({
  ...INTERVIEW_PRACTICE_FEEDBACK_SCHEMA,
  required: ['overall', 'planned', 'priorities'],
});

/** The single review response: practice feedback, chapters and flagged moments. */
export const REVIEW_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['feedback', 'chapters', 'moments'],
  properties: {
    feedback: reviewFeedbackSchema,
    chapters: {
      type: 'array', maxItems: REVIEW_LIMITS.chapters,
      items: {
        type: 'object', additionalProperties: false, required: ['questionTurnIndex', 'title'],
        properties: {
          questionTurnIndex: { type: 'integer', minimum: 0, description: 'Index of the interviewer turn that asked the question.' },
          title: { type: 'string', maxLength: REVIEW_LIMITS.chapterTitle, description: 'Short chapter title for that question, in the candidate\'s own domain words.' },
        },
      },
    },
    moments: {
      type: 'array', maxItems: REVIEW_LIMITS.moments,
      items: {
        type: 'object', additionalProperties: false, required: ['turnIndex', 'label', 'kind'],
        properties: {
          turnIndex: { type: 'integer', minimum: 0, description: 'Index of the transcript turn where the moment happened.' },
          label: { type: 'string', maxLength: REVIEW_LIMITS.momentLabel },
          quote: { type: 'string', maxLength: REVIEW_LIMITS.momentLabel, description: 'A few consecutive words of that turn, copied from it, at the point the moment happened.' },
          kind: { type: 'string', enum: REVIEW_MOMENT_KINDS },
        },
      },
    },
  },
});

const clock = ms => {
  const total = Math.max(0, Math.round(Number(ms) || 0) / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = Math.floor(total % 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
};

const line = value => (typeof value === 'string' ? value.trim() : '');

/** The persona is stored as an object (name, role, team, temperament); an older record may hold a string. */
function personaText(persona) {
  if (typeof persona === 'string') return line(persona);
  if (!persona || typeof persona !== 'object') return '';
  const head = [line(persona.name), line(persona.role), line(persona.team)].filter(Boolean).join(', ');
  const temperament = line(persona.temperament);
  return temperament ? `${head}${head ? ' ' : ''}(${temperament})` : head;
}

/** The start time is stored as epoch milliseconds; an older record may hold an ISO string. */
function startedText(value) {
  if (typeof value === 'string') return line(value);
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

/**
 * How the candidate answered: spoken answers, typed answers, or both. Acknowledgements are neither.
 * A chat line the call voiced in the candidate's voice (`voiced`) is spoken, exactly like live speech;
 * `live` counts only what the microphone heard, which is what the recording can be transcribed for.
 * A voiced entry may carry no `channel` (it came from the recogniser), so `voiced` alone keeps it out of `live`.
 */
export function candidateAnswerKinds(transcript) {
  const turns = Array.isArray(transcript) ? transcript : [];
  const own = turns.filter(turn => turn?.speaker === 'candidate' && !turn.acknowledgement && !turn.picture);
  const typed = own.filter(turn => turn.channel === 'chat' && turn.voiced !== true).length;
  const spoken = own.length - typed;
  const live = own.filter(turn => turn.channel !== 'chat' && turn.voiced !== true).length;
  return { spoken, live, typed, typedOnly: spoken === 0 && typed > 0 };
}

/** Whose voice spoke these candidate turns: 'AI voice', 'own voice' or both; null when none was spoken. */
export function answerVoice(turns) {
  const spoken = (Array.isArray(turns) ? turns : []).filter(turn => turn?.speaker === 'candidate' && !turn.acknowledgement && (turn.channel !== 'chat' || turn.voiced === true));
  if (!spoken.length) return null;
  const ai = spoken.some(turn => turn.voiced === true);
  const own = spoken.some(turn => turn.voiced !== true);
  return ai && own ? 'AI voice and own voice' : ai ? 'AI voice' : 'own voice';
}

/** Prepared cards may be `question`/`headline`/`bullets`/`example` or a single `answer`. */
function planEntries(plan) {
  const cards = Array.isArray(plan) ? plan : plan?.cards ?? plan?.preparedCards ?? plan?.questions ?? [];
  return Array.isArray(cards) ? cards.filter(card => card && typeof card === 'object') : [];
}

function formatCard(card, head, extra = []) {
  const parts = [head];
  if (line(card.scope)) parts.push(`   scope: ${line(card.scope)}`);
  if (line(card.headline)) parts.push(`   headline: ${line(card.headline)}`);
  if (Array.isArray(card.bullets) && card.bullets.length) parts.push(`   points: ${card.bullets.map(line).filter(Boolean).join(' | ')}`);
  if (line(card.example)) parts.push(`   example: ${line(card.example)}`);
  if (line(card.answer) || line(card.preparedAnswer)) parts.push(`   prepared answer: ${line(card.answer) || line(card.preparedAnswer)}`);
  return [...parts, ...extra].join('\n');
}

const questionOf = card => line(card?.question) || line(card?.prompt);

function formatPlan(plan) {
  const entries = planEntries(plan);
  if (!entries.length) return '(no prepared answers were part of this call)';
  return entries.map((card, index) => formatCard(card, `${index + 1}. ${questionOf(card) || '(question)'}`)).join('\n');
}

/**
 * A technical topic's pool text is an instruction to the planner, so the review and the candidate see the topic and, when
 * the plan prepared one, the exercise it became.
 */
function shownQuestion(question, callRecord, number) {
  const topic = /^\[Technical topic, not a fixed question\]\s*(.+?)\.?\s+If you pick this, make up your own/u.exec(question)?.[1];
  if (!topic) return question;
  const problem = (callRecord?.setup?.plan?.problems ?? []).find(item => item?.question === number);
  const titles = (problem?.parts ?? []).map(part => line(part?.title)).filter(Boolean).join(' / ');
  return titles ? `${topic}: ${titles}` : topic;
}

const numbers = value => (Array.isArray(value) ? value.filter(Number.isInteger) : []);

/**
 * The cards this call picked, in the plan's order, with what the engine says happened to each.
 * `number` is the 1-based index into the prepared pool (the same number `pickedQuestions` and
 * `askedQuestions` use); number 0 is the one unprepared question. Null when the record has no
 * picked list (an older call): the review then falls back to the whole plan.
 */
export function pickedCards(callRecord, plan) {
  const picked = numbers(callRecord?.pickedQuestions);
  if (!picked.length) return null;
  const pool = planEntries(plan);
  const planned = Array.isArray(callRecord?.setup?.plan?.questions) ? callRecord.setup.plan.questions.filter(entry => entry && typeof entry === 'object') : [];
  const unprepared = unpreparedText(callRecord);
  const order = planned.length ? planned.map(entry => entry.number).filter(Number.isInteger).filter(number => number === 0 || picked.includes(number)) : [];
  for (const number of picked) if (!order.includes(number)) order.push(number);
  if (unprepared && !order.includes(0)) order.push(0);
  const askedList = Array.isArray(callRecord?.askedQuestions) ? numbers(callRecord.askedQuestions) : null;
  const answeredList = numbers(callRecord?.answeredQuestions);
  const cards = [];
  for (const number of order) {
    const probes = (planned.find(entry => entry.number === number)?.probes ?? []).map(line).filter(Boolean);
    if (number === 0) {
      if (unprepared) cards.push({ number: 0, question: unprepared, probes, card: null, unprepared: true, asked: null, answered: null });
      continue;
    }
    const card = pool[number - 1];
    const question = shownQuestion(questionOf(card), callRecord, number);
    if (!question) continue;
    cards.push({ number, question, probes, card, unprepared: false, asked: askedList ? askedList.includes(number) : null, answered: answeredList.includes(number) });
  }
  return cards;
}

const yesNo = value => (value === null ? 'unknown' : value ? 'yes' : 'no');

const PROBES_LABEL = 'possible probes the planner wrote (the transcript shows which were actually asked; an unasked one is not a question the candidate faced)';

function formatPicked(cards) {
  return cards.map(entry => {
    if (entry.unprepared) {
      return [`card 0 (a question from outside the prepared answers, so there is nothing to compare it with): ${entry.question}`, ...(entry.probes.length ? [`   ${PROBES_LABEL}: ${entry.probes.join(' | ')}`] : [])].join('\n');
    }
    const status = `   engine: asked ${yesNo(entry.asked)}, answered ${entry.asked === false ? 'no' : yesNo(entry.answered)}`;
    return formatCard(entry.card, `card ${entry.number}: ${entry.question}`, [status, ...(entry.probes.length ? [`   ${PROBES_LABEL}: ${entry.probes.join(' | ')}`] : [])]);
  }).join('\n');
}

function wordsOf(entry) {
  const words = Array.isArray(entry) ? entry : entry?.words ?? [];
  return words.map(word => line(typeof word === 'string' ? word : word?.text)).filter(Boolean).join(' ');
}

const LEAD_ID = 'A';

/**
 * Every interviewer of a panel call, lead first. The record keeps the lead in `persona` and may
 * or may not repeat them in `panel`; a solo call (empty panel) gives an empty list.
 */
function panelInterviewers(callRecord) {
  const panel = Array.isArray(callRecord?.panel) ? callRecord.panel.filter(member => member && typeof member === 'object') : [];
  if (!panel.length) return [];
  const persona = callRecord.persona && typeof callRecord.persona === 'object' ? callRecord.persona : {};
  const lead = panel.find(member => member.id === LEAD_ID) ?? { id: LEAD_ID, name: persona.name, role: persona.role };
  return [lead, ...panel.filter(member => member !== lead)];
}

function interviewerText(member, onClock = clock) {
  const parts = [line(member.name) || `interviewer ${line(member.id)}`.trim()];
  if (line(member.role)) parts.push(line(member.role));
  const focus = line(member.focus);
  const late = member.joins === 'late';
  const when = typeof member.joinedAtMs === 'number' && Number.isFinite(member.joinedAtMs) ? ` at ${onClock(member.joinedAtMs)}` : '';
  const tail = [
    focus ? `focus: ${focus}` : '',
    late ? (when ? `joined late${when}` : 'joined late, but never joined the call') : '',
  ].filter(Boolean);
  return `${parts.join(', ')}${tail.length ? ` (${tail.join('; ')})` : ''}`;
}

const sentOf = turn => (turn?.speaker === 'candidate' && typeof turn.sentText === 'string' ? line(turn.sentText) : '');

function formatTranscript(transcript, wordsByTurn, interviewers = [], onClock = clock) {
  // Only a call that used the AI voice names the voices.
  const twoVoices = transcript.some(turn => turn?.speaker === 'candidate' && turn.voiced === true);
  const names = new Map(interviewers.map(member => [member.id, line(member.name)]).filter(([, name]) => name));
  return transcript.map((turn, index) => {
    const named = turn.speaker !== 'candidate' ? names.get(turn.speakerId) : '';
    const who = turn.speaker === 'candidate' ? 'candidate' : (named || 'interviewer');
    const segments = turn.speaker !== 'candidate' && interviewers.length && Array.isArray(turn.segments)
      ? turn.segments.filter(segment => line(segment?.text)) : [];
    // A hand-over inside one turn: each segment gets its own line so the reviewer sees who said what.
    const overlap = turn.overlay && turn.speaker !== 'candidate' ? ' (overlapping remark, said over the speaker)' : '';
    // A line that asked the candidate nothing: a silence after it, and the interviewer picking it up again, are not the candidate's doing.
    const statement = turn.statement === true && turn.speaker !== 'candidate' ? ' (asked nothing; left room for a reaction)' : '';
    // A voiced chat line was spoken on the call: it carries no (chat) mark, so it reads as the speech it was.
    const channelMark = turn.channel && turn.channel !== 'audio' && !(turn.voiced === true && turn.speaker === 'candidate') ? ` (${turn.channel})` : '';
    const voice = twoVoices ? answerVoice([turn]) : null;
    const voiceMark = voice ? ` (${voice})` : '';
    const head = `[${index}] ${who}${overlap}${statement} ${onClock(turn.startMs)}-${onClock(turn.endMs)}${channelMark}${voiceMark}:${segments.length ? '' : ` ${line(sentOf(turn) || turn.text)}`}`;
    const extras = segments.map(segment => `    ${names.get(segment.speakerId) || 'interviewer'}: ${line(segment.text)}`);
    // The recogniser's text can carry mis-hearings; for a line the AI voice spoke the known words lead and the recogniser's version follows.
    if (sentOf(turn) && line(turn.text) && line(turn.text) !== line(sentOf(turn))) extras.push(`    recogniser heard it as: ${line(turn.text)}`);
    else if (!sentOf(turn) && line(turn.heardText)) extras.push(`    heard as: ${line(turn.heardText)}`);
    const verbatim = wordsOf(wordsByTurn?.[index]);
    if (verbatim) extras.push(`    scribe verbatim: ${verbatim}`);
    if (turn.speaker === 'candidate' && turn.interrupted === true && turn.cutOffBy === 'interviewer') {
      // cutWhileSpeaking and cutInReason come from the engine; calls recorded before they existed carry neither.
      const reason = line(turn.cutInReason);
      if (turn.cutWhileSpeaking === false) extras.push('    (the interviewer came in after the candidate had essentially finished: this is not a cut-in and says nothing about the answer running long)');
      else extras.push(`    (this answer was cut off by the interviewer, and only the words above were heard${reason ? `; the interviewer's reason: ${reason}` : '; the reason is not recorded'})`);
    }
    else if (turn.interrupted) extras.push('    (the interviewer was still speaking when this turn started)');
    return [head, ...extras].join('\n');
  }).join('\n');
}

function formatToneTimeline(samples, onClock = clock) {
  if (!Array.isArray(samples) || !samples.length) return '(no tone samples)';
  return samples.map(sample => `${onClock(sample?.atMs)} arousal ${sample?.arousal} dominance ${sample?.dominance} valence ${sample?.valence}`).join('\n');
}

/** The metrics block for the prompt: every recording time in its lists (answers, cut-ins, interruptions) as active-clock mm:ss, not raw recording milliseconds. */
const METRIC_TIMES = Object.freeze({ atMs: 'at', startMs: 'start', endMs: 'end', interviewerEndMs: 'interviewerEnd' });
function metricsOnClock(metrics, onClock, transcript = []) {
  if (!metrics || typeof metrics !== 'object') return metrics;
  // Whose voice each answer was in, so the review can say so. Both are judged alike (the owner's call, 2026-11-23).
  const voiceOf = entry => answerVoice((Array.isArray(entry?.turnIndexes) ? entry.turnIndexes : []).map(index => transcript[index]).filter(Boolean));
  const timed = (items, key) => (Array.isArray(items) ? items.map(entry => {
    if (!entry || typeof entry !== 'object') return entry;
    const voice = key === 'answers' ? voiceOf(entry) : null;
    const copy = voice ? { voice } : {};
    for (const [key, value] of Object.entries(entry)) {
      if (METRIC_TIMES[key] && Number.isFinite(value)) copy[METRIC_TIMES[key]] = onClock(value);
      else copy[key] = value;
    }
    return copy;
  }) : items);
  const copy = { ...metrics };
  for (const key of ['answers', 'typedAnswers', 'interviewerCutIns', 'candidateInterruptions']) if (key in copy) copy[key] = timed(copy[key], key);
  return copy;
}

// Pad changes closer together than this are one stretch of typing. The record holds the pad only when it was sent
// (every second or so while keys come, but 6 to 9 s apart across a thinking beat in call-mwttebvu), so a shorter gap
// split one stretch of typing into points.
const TYPING_GAP_MS = 10000;

const spanText = (span, onClock) => (span.endMs - span.startMs < 1000 ? onClock(span.startMs) : `${onClock(span.startMs)}-${onClock(span.endMs)}`);

const SILENT_TYPING_MIN_MS = 2000;

/**
 * Parts of the recorded typing stretches when the candidate was not speaking, at least SILENT_TYPING_MIN_MS long. A
 * spoken turn's speech is its lineSpans when it has them (the wand's lines, with the silent typing between them), else the
 * whole turn: call-mwx4sj3o's review read 15 s of silent typing between two lines as talking while typing.
 */
export function silentTypingSpans(typing, transcript, onClock = clock) {
  const recorded = (Array.isArray(typing) ? typing : []).filter(span => Number.isFinite(span?.startMs) && Number.isFinite(span?.endMs) && span.endMs > span.startMs);
  if (!recorded.length) return [];
  const speech = [];
  for (const turn of Array.isArray(transcript) ? transcript : []) {
    if (turn?.speaker !== 'candidate' || turn.channel === 'chat') continue;
    const spans = Array.isArray(turn.lineSpans) && turn.lineSpans.length ? turn.lineSpans : [turn];
    for (const span of spans) if (Number.isFinite(span?.startMs) && Number.isFinite(span?.endMs)) speech.push([span.startMs, span.endMs]);
  }
  speech.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const span of recorded) {
    let from = span.startMs;
    for (const [start, end] of speech) {
      if (end <= from || start >= span.endMs) continue;
      if (start - from >= SILENT_TYPING_MIN_MS) out.push({ startMs: from, endMs: start });
      from = Math.max(from, end);
    }
    if (span.endMs - from >= SILENT_TYPING_MIN_MS) out.push({ startMs: from, endMs: span.endMs });
  }
  return out.map(item => `${onClock(item.startMs)}-${onClock(item.endMs)}`);
}

/**
 * The stretches the candidate was typing in the pad, on the active clock: as the call recorded them (`typing`), else
 * from when the snapshots' text changed (a record from before it did).
 */
export function typingSpans(snapshots, onClock = clock, typing = null) {
  const recorded = (Array.isArray(typing) ? typing : []).filter(span => Number.isFinite(span?.startMs) && Number.isFinite(span?.endMs));
  if (recorded.length) return recorded.map(span => spanText(span, onClock));
  const times = [];
  let last = '';
  for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
    const at = Number(snapshot?.atMs);
    if (!Number.isFinite(at)) continue;
    const text = String(snapshot?.text ?? '');
    if (text !== last && snapshot.starter !== true && !snapshot.sheet) times.push(at);
    last = text;
  }
  const spans = [];
  for (const at of times.sort((a, b) => a - b)) {
    const tail = spans.at(-1);
    if (tail && at - tail.endMs <= TYPING_GAP_MS) tail.endMs = at;
    else spans.push({ startMs: at, endMs: at });
  }
  return spans.map(span => spanText(span, onClock));
}

function formatMetrics(metrics) {
  try {
    return JSON.stringify(metrics ?? {}, null, 2);
  } catch {
    return '(metrics were not serializable)';
  }
}

/** The length and count limits as one rule, generated from the constants the validator and the schema use. */
export function lengthLimits() {
  return `Length limits are hard, and text over a limit is cut off where it stands: overall.summary and delivery.summary at most ${LIMITS.long} characters; each planned question's covered, adapted, improve and extension, and each moment's note, at most ${LIMITS.text} characters (about ${Math.round(LIMITS.text / 6.5)} words, so aim for ${Math.round(LIMITS.text * 0.65 / 50) * 50} to ${Math.round(LIMITS.text * 0.85 / 50) * 50}); chapter titles at most ${REVIEW_LIMITS.chapterTitle} and moment labels at most ${REVIEW_LIMITS.momentLabel}; every other text field, such as askedAs, a moment's prompt, a communication note, a priority and a delivery note, at most ${LIMITS.short}. At most ${LIMITS.priorities} priorities, ${LIMITS.moments} moments in the feedback, ${REVIEW_LIMITS.chapters} chapters and ${REVIEW_LIMITS.moments} flagged moments. Pick the points that matter most rather than listing everything.`;
}

const RULES = [
  'You are reviewing one recorded mock interview the candidate just finished. This feedback is read, never spoken back during a call.',
  // The schema's maxLength is not enforced on the model's side, so the limits are stated here, from the numbers the validator enforces.
  `- ${lengthLimits()}`,
  'Use only what the transcript, the metrics and the plan below support. Never invent a number that is not in the metrics; when you cite pace, pauses, talk time or words per minute, copy the measured value. Pace is wordsPerMinute and fastest20sWindowWpm (words over the answer\'s time, pauses included). fastest20sWindowWpm is estimated from words spread evenly over the answer, and for an answer of 20 seconds or less it is simply that answer\'s pace: never present it as a separately measured stretch of the call, and do not quote it beside a pace it equals; articulationWpm counts only voiced time and is never quoted as pace. Before saying the candidate used a term, look for it in their lines (a word only on a screen or said by an interviewer is not theirs); before saying they left something out, check every line of that answer for it in any wording. A difference in pace between answers is never a reason to praise or fault how dense an explanation was.',
  '- Fillers: count only non-lexical filler uses in the candidate\'s own words (the sounds people make while thinking). A word that carries meaning in that sentence is not a filler, and quoting a word from the plan is not a filler. Do not use any list of filler words; judge each use in context.',
  '- Write every duration the way a person would say it, in seconds or in minutes and seconds ("about a minute and a half", "01:32"). Never print a raw millisecond count, even though the metrics are in milliseconds.',
  '- Aim for fewer fillers, not zero: fluent speech keeps some. Say what got in the way, not that any filler is a failure.',
  '- Chapters: one chapter per interviewer question turn, in the order they were asked. Use the turn index shown in brackets, and give each a short, specific title. When the candidate is asking the interviewers questions, each of their questions is a chapter too, under the interviewer turn right before it (the one that invited it, even when that turn begins with the answer to an earlier question).',
  '- Moments: flag only moments worth replaying, with the turn index where they happened, a short label, a quote (a few consecutive words copied from that turn where the moment happens, so the replay can jump there), and kind "filler" only for a counted filler moment.',
  '- Delivery: fill the delivery section from the measured numbers and the observed behaviour; it is a summary of pace, pauses, fillers, confidence, interruptions and any typed answers.',
  '- Interviewer cut-ins: a turn marked as cut off by the interviewer means the candidate was still speaking when the interviewer came in. Why they came in is a separate question, and the turn says it when recorded: an interviewer can cut in to probe a detail, to move on once they have enough, or because an answer really ran long, and a persona that interrupts readily does so on short answers too. Judge each cut by its recorded reason and by how long the answer had run, and call an answer long only when the reason or its length shows that. A turn that says the interviewer came in after the candidate had essentially finished is not a cut-in. When the reason is not recorded, say so rather than guessing at length. Mention cut-ins in delivery when they happened, and count them from the metrics (interviewerCutInCount), never from memory.',
  '- Never print transcript turn numbers (the bracketed indices) in any feedback text: refer to the question, or to a time as mm:ss. The indices are only for the chapter and moment index fields.',
  '- Words: for a candidate line that has a "recogniser heard it as" note, the words on the main line are what was actually said; the note is speech recognition and may be wrong. Never criticise a word that appears only in the recogniser version.',
  '- Fit for the role: this interview was held whether or not the candidate\'s background matches the job. Judge every answer against what this role really needs, as its interviewers would, never against an easier bar because of the candidate\'s background. Saying honestly that they have not done something is not a bad answer in itself: name it as a gap for this role, and judge what they did with it (the closest experience they offered, the approach they described, or nothing). In that planned entry\'s improve, say in one sentence what the role needs, that this is a gap, and whether they offered any real, closest experience; the score is the answer\'s own quality, not lifted for the honesty. Never fault the interviewer for asking about something the candidate has not done.',
  '- Typed turns: a transcript turn marked (chat) was typed, not spoken. Every turn without that mark was spoken, and all spoken answers are judged the same way. A typed line from the candidate is one of their answers and is judged for content, structure and relevance like any spoken answer. Never make a claim about pace, pauses, fillers, confidence or tone for a typed turn: typing has no voice to measure. Never critique typos, spelling, stray characters or missing punctuation in typed text as if they were speech; typed text is judged for content only.',
].join('\n');

const SCOPE_RULES = [
  '- Scope: judge each answer against the question that was actually asked and the follow-ups the interviewer put to it. A prepared point the candidate was not asked about may appear only in the optional extension of that entry, never in improve and never as a gap or something they missed.',
  '- Priorities, improve, communication and delivery notes rest only on what the transcript shows. A prepared point or probe that was never put to the candidate, and a check the interviewer cut short, moved on from or ended, is never a priority, a gap or an improvement; it may only appear in extension.',
  '- Hedges: report a hedged statement as hedged. Quote the hedge ("perhaps", "maybe", "I might") and never upgrade it into a decision, a commitment or a fact the candidate did not state.',
  '- Agree with yourself: a moment whose note says what the candidate did was fine, or that the candidate\'s focus note made it unnecessary, is not scored as a weak moment and is not a priority; if something small would still have helped, say it in that note as an optional tip.',
  '- Count before you generalise: "each", "every", "all" or "both" about the candidate\'s answers holds only when it is true of every answer it covers (a greeting and a short follow-up are answers too); otherwise name which answers, or say how many.',
].join('\n');

const PICKED_RULE = [
  '- Planned questions: this call picked only the cards listed under PICKED QUESTIONS, and the card number is a card\'s identity. The planned list has exactly one entry per listed card, in the listed order, with the question copied exactly as written there. Take "asked" from the engine line of that card, never from a similar-sounding interviewer line; when it was asked, askedAs is the interviewer\'s own line that asked that card\'s question and the score and notes judge the answer to it. Follow-ups and every other interviewer line (small talk, a different topic, the closing) go into moments, never into another card\'s entry. Pool cards that were not picked are not part of this call: do not list or judge them. The question from outside the prepared answers (card 0), when listed, is its own entry at the position listed.',
].join('\n');

// Only on a call that has such a turn: a line that ended on a statement rather than a question.
const STATEMENT_RULE = '- An interviewer turn marked (asked nothing; left room for a reaction) ended on a statement, not a question. The candidate was not required to answer it: never fault them for a silence after it or for the interviewer picking the conversation up again, and never count that silence as slow responding. A reaction to it, when they gave one, is judged like any other answer.';
const PANEL_RULE = '- Panel: more than one interviewer was on this call. Praise or fault for how the candidate dealt with a joiner, a hand-over or the panel is given only when a candidate line shows it, and then you name what they said (a greeting, a name used, a question put to one interviewer). A colleague who joined or a hand-over that the candidate said nothing about is not praised ("welcomed", "handled smoothly") and not faulted: say nothing about it. Do not fault the candidate for how the interviewers dealt with each other.';

// How the candidate talked while writing is only known from when the pad changed; without those spans it is not commented on.
const PAD_TALK_RULE = '- Talking while typing: how the candidate talked while writing is judged only from the typing spans listed with the pad, set against the times of their speech in the transcript and the stretches of typing while they said nothing, when those are listed. When no typing spans are listed, say nothing about whether they narrated while typing. Never advise narrating while typing, or talking only after finishing, from the final pad text alone.';
const HEDGED_POINT_RULE = '- A point you can only state conditionally ("if the pad was quiet", "if they had...") is never a priority and not worth a line: leave it out, or state it only when the data settles it.';
const VOICED_RULE = '- Two voices: each answer in the metrics and each spoken candidate turn says whose voice it was in: "AI voice" (the candidate had it spoken by a generated voice), "own voice" (their own, on the microphone), or both. Judge both the same way and to the same standard, for content and for delivery alike: pace, pauses, fillers, pitch, loudness and tone, in scores, notes and priorities. The voice is never a reason to score higher or lower, to leave a measurement out or to excuse it, and a difference between the two voices is not itself praise or fault. Identify it: in delivery.summary say which answers were in which voice, and whenever you cite a delivery measurement for one answer, say which voice it was. A gap or wait the metrics leave out stays left out.';

const TYPED_ONLY_NOTE = [
  'The candidate answered only by typing in the chat; every candidate turn below is typed text, and no spoken answer was recorded. This is how the call went, not a technical failure.',
  'Judge the typed answers as the candidate\'s answers, for content, structure and relevance.',
  'Delivery was not measured because every answer was typed. In the delivery section write one summary line saying exactly that, and leave pace, pauses, fillers, confidence, interruptions, typedAnswers, fillerCount and wordsPerMinute out (empty strings for the text ones). In communication, leave pace, confidence and filler as empty strings; clarity and structure describe the content of the answers only. Make no claim about pace, pauses, fillers, confidence, tone, talk time or typos anywhere in the review.',
].join('\n');

 const REVIEW_SCREEN_CAP = 6000;
 const REVIEW_PAD_CAP = 12000;

const cut = (text, cap) => (text.length > cap ? `${text.slice(0, cap)}\n(cut: the first ${cap} characters of ${text.length} are shown)` : text);

// A fence longer than any backtick run inside keeps the data from closing its own block.
function fenced(text) {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map(run => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

/** Where a time falls against the transcript: the last turn that had started by then. */
function turnAt(transcript, atMs) {
  if (typeof atMs !== 'number' || !Number.isFinite(atMs)) return 'at an unknown time';
  let index = -1;
  transcript.forEach((turn, i) => { if (typeof turn?.startMs === 'number' && turn.startMs <= atMs) index = i; });
  return index < 0 ? 'before the first transcript turn' : `during or after transcript turn [${index}]`;
}

function formatScreens(screens, transcript, onClock = clock) {
  return screens.map((screen, index) => {
    const ended = typeof screen.endMs === 'number' && Number.isFinite(screen.endMs) ? `, until ${onClock(screen.endMs)}` : ', until the end of the call';
    const head = `screen ${index + 1}: "${line(screen.title) || '(untitled)'}" shown at ${onClock(screen.atMs)} (${turnAt(transcript, screen.atMs)})${ended}`;
    // What a picture or diagram above the text showed: a stale diagram can contradict the text, and the candidate saw both.
    const visual = screen.visual && typeof screen.visual === 'object' && line(screen.visual.description)
      ? `\n(${screen.visual.kind === 'picture' ? 'picture' : 'diagram'} above the text, showing: ${cut(line(screen.visual.description), 600)})` : '';
    return `${head}${visual}\n${fenced(cut(String(screen.content ?? '').trim(), REVIEW_SCREEN_CAP))}`;
  }).join('\n\n');
}

/** The one question the candidate had not prepared: { text, askedBy } on the call record, or the number-0 plan entry. */
function unpreparedText(callRecord) {
  const direct = line(callRecord?.unpreparedQuestion?.text);
  if (direct) return direct;
  const entries = callRecord?.setup?.plan?.questions;
  const zero = Array.isArray(entries) ? entries.find(entry => entry && entry.number === 0) : null;
  return line(zero?.text);
}

const UNPREPARED_NOTE = (text) => [
  `One question on this call was not among the prepared answers: "${text}"`,
  'There is no prepared answer for it. Judge it only if the transcript shows the interviewer actually reached it: then judge the candidate\'s answer on its own, on its structure, relevance and composure, and never fault it for departing from prepared material. Never say or imply that the candidate was unprepared or that the question was unprepared: that only describes the answer bank. If the transcript never shows it being asked, say nothing about it and give it no score.',
].join('\n');

const SCREEN_PAD_RULE = '- Shared screen and coding pad: when the data below shows screens the interviewer shared or code the candidate wrote, judge the written code for correctness, edge cases and how the candidate talked through it, and say whether they addressed each part shown. Never claim anything about code that is not in the pad text below; if the pad is empty or missing, say no code was written. Before marking an answer down for misreading a screen, check that screen as shown (its text and the picture or diagram above it): when the screen contradicted itself or was wrong, for example an earlier traffic list or a diagram of starting positions left on screen beside an update, an answer that followed one of its versions is not a misreading, so do not count it against the candidate; say the screen was unclear, and credit a candidate who noticed the contradiction or asked which was current. What the screen states (input ranges, types, start state) is a given: restating it is not the candidate\'s assumption, and advice to defend against a case the screen excludes is not made. When an interviewer asked whether the candidate would change something, or the candidate said a fix aloud, the spoken answer is the answer: code left unedited is never a priority, an improve line or a criticism in the summary unless the interviewer asked for the edit and gave them the chance to make it (it may be mentioned as an extension). Say when the interviewer ended or moved on from an exercise and which parts the candidate had not reached; do not count them as missed or as a priority.';

/** Active length: the call's length minus the time it was paused (the candidate typing). */
function lengthLine(callRecord) {
  const total = Number(callRecord.durationMs);
  const paused = Number(callRecord.pausedMs);
  if (!(paused > 0) || !Number.isFinite(total)) return `length: ${clock(callRecord.durationMs)}`;
  return `length: ${clock(Math.max(0, total - paused))} active. The call was also paused for ${clock(paused)}; that paused time is excluded from the length and from every rate. Every clock time in this prompt is on that active clock, with the pauses left out, the same clock the replay shows.`;
}

/** The one review prompt: timed transcript, plan, metrics, tone, Scribe words. */
export function buildReviewPrompt({ callRecord = {}, plan, brief, metrics, wordsByTurn = {}, transcriptionError = null, correction = null } = {}) {
  const transcript = Array.isArray(callRecord.transcript) ? callRecord.transcript : [];
  const role = [line(brief?.role?.title) || line(brief?.title), line(brief?.role?.company) || line(brief?.company)].filter(Boolean).join(' at ');
  const focus = line(callRecord.steering);
  const reason = line(callRecord.reason);
  // The candidate hung up or closed the window while the interviewer was still in the call.
  const candidateEnded = reason === 'candidate' || reason === 'window-closed';
  // Anything else but the interviewer's own wrap-up (audio helper, session or other failure) cut the call short.
  const technicalEnd = Boolean(reason) && !candidateEnded && reason !== 'interviewer';
  // Every time the reviewer sees is on the active clock (pauses removed), the clock the replay shows.
  const toActive = activeClock(callRecord.pauseSpans);
  const at = ms => clock(toActive(ms));
  const { typedOnly } = candidateAnswerKinds(transcript);
  const interviewers = panelInterviewers(callRecord);
  const header = [
    `call id: ${line(callRecord.callId) || '(unknown)'}`,
    `interviewer persona: ${personaText(callRecord.persona) || '(unknown)'}`,
    interviewers.length ? `interviewers on this call (a panel): ${interviewers.map(member => interviewerText(member, at)).join('; ')}` : '',
    focus ? `interview focus requested by the candidate: ${focus}` : '',
    focus ? 'judge the call against that requested focus: a stage, depth or topic the focus asked to skip or lighten is not a gap, so do not penalise the interviewer for leaving it out' : '',
    `started: ${startedText(callRecord.startedAt) || '(unknown)'}`,
    role ? `role: ${role}` : '',
    lengthLine(callRecord),
    candidateEnded ? 'how the call ended: the candidate hung up before the interviewer did. Read the end of the transcript to see what that was: when the interviewer had already thanked them or taken their leave, the call was complete and is never described as ended early; otherwise the candidate ended the call early' : '',
    technicalEnd ? `how the call ended: a technical failure cut the call short (${reason}); the candidate did not end it and must not be faulted for it` : '',
    candidateEnded || technicalEnd ? `review only the part of the call that took place. Planned questions that were never reached are not asked: do not score them or count them against the candidate, and do not treat the missing wrap-up or the closing questions of the candidate as a gap. ${candidateEnded ? 'When it did end early, say' : 'Say'} once in the overall summary that the call ended early${technicalEnd ? ' because of a technical problem' : ''} and the review covers the call up to that point` : '',
    callRecord.reason === 'interviewer' ? 'how the call ended: the interviewer wrapped up and ended the call' : '',
  ].filter(Boolean).join('\n');
  // Which voice spoke is given once, on the transcript turn and its answer.
  const measuredProsody = Object.fromEntries(Object.entries(prosodyByEntry(transcript, callRecord.candidateProsody))
    .map(([index, turns]) => [index, turns.map(turn => { const copy = { ...turn }; delete copy.voiced; return copy; })]));
  const screens = Array.isArray(callRecord.screens)
    ? callRecord.screens.filter(screen => screen && typeof screen === 'object' && line(screen.content)) : [];
  const snapshots = Array.isArray(callRecord.pad?.snapshots) ? callRecord.pad.snapshots : [];
  // Each exercise had its own pad (a snapshot with `sheet` is where the pad was turned over): the last text of each.
  const sheetTexts = new Map();
  const sheetLangs = new Map(); // each sheet's own label, where the record keeps one per sheet
  let sheet = 1;
  for (const snapshot of snapshots) {
    if (Number.isInteger(snapshot?.sheet)) sheet = snapshot.sheet;
    sheetTexts.set(sheet, String(snapshot?.text ?? '').trim());
    if (typeof snapshot?.lang === 'string') sheetLangs.set(sheet, line(snapshot.lang)); // the latest, as the replay shows it
  }
  const padSheets = [...sheetTexts.entries()].filter(([, text]) => text);
  const padTexts = padSheets.map(([, text]) => text);
  const perSheetLang = sheetLangs.size > 0;
  const padLangNote = !perSheetLang && line(callRecord.pad?.lang) ? `, language: ${line(callRecord.pad.lang)}` : '';
  const padBlocks = padSheets.flatMap(([number, text]) => [
    ...(perSheetLang && padSheets.length > 1 ? [`Pad ${number}${sheetLangs.get(number) ? ` (language: ${sheetLangs.get(number)})` : ' (no language set)'}:`] : []),
    ...(perSheetLang && padSheets.length === 1 && sheetLangs.get(number) ? [`Language: ${sheetLangs.get(number)}`] : []),
    fenced(cut(text, REVIEW_PAD_CAP)),
  ]);
  const starters = snapshots.filter(snapshot => snapshot?.starter === true).map(snapshot => String(snapshot.text ?? '')).filter(text => text.trim());
  const hasPad = padTexts.length > 0;
  const silentTyping = hasPad ? silentTypingSpans(callRecord.pad?.typing, transcript, at) : [];
  const unprepared = unpreparedText(callRecord);
  const picked = pickedCards(callRecord, plan);
  const sections = [
    [RULES, SCOPE_RULES, picked ? PICKED_RULE : '', interviewers.length ? PANEL_RULE : '', transcript.some(turn => turn?.statement === true && turn.speaker !== 'candidate') ? STATEMENT_RULE : '', screens.length || hasPad ? SCREEN_PAD_RULE : '', hasPad ? PAD_TALK_RULE : '', HEDGED_POINT_RULE, transcript.some(turn => turn?.speaker === 'candidate' && turn.voiced === true) ? VOICED_RULE : ''].filter(Boolean).join('\n'),
    '--- CALL ---', header,
    ...(typedOnly ? ['--- HOW THE CANDIDATE ANSWERED ---', TYPED_ONLY_NOTE] : []),
    ...(picked
      ? ['--- PICKED QUESTIONS (the planned questions of this call; the interviewers did not see the prepared answers) ---', formatPicked(picked)]
      : ['--- PLAN (prepared answers the candidate could draw on; the interviewers did not see them) ---', formatPlan(plan)]),
    ...(unprepared ? ['--- THE QUESTION FROM OUTSIDE THE PREPARED ANSWERS ---', UNPREPARED_NOTE(unprepared)] : []),
    '--- TIMED TRANSCRIPT (turn indices are what chapters and moments must cite) ---', formatTranscript(transcript, wordsByTurn, interviewers, at),
    ...(typedOnly ? [] : ['--- DETERMINISTIC METRICS (the only source of numbers) ---', formatMetrics(metricsOnClock(metrics, at, transcript))]),
    ...(screens.length ? ['--- SHARED SCREENS (what the interviewer showed, in order; the interviewer did not read this aloud) ---', formatScreens(screens, transcript, at)] : []),
    ...(hasPad ? [`--- CANDIDATE CODING PAD (final text${padLangNote}) ---`, ...(padTexts.length > 1 ? ['Each exercise had its own pad; the final text of each, in the order they came up:'] : []), ...padBlocks,
      ...(starters.length ? ['The pad opened with this code already in it. It was given with the exercise: the candidate did not write it, and is neither credited nor faulted for it.', ...starters.map(text => fenced(cut(text, REVIEW_PAD_CAP)))] : []),
      `When the candidate was typing in the pad (active clock, stretches of changes): ${typingSpans(snapshots, at, callRecord.pad?.typing).join(', ') || '(no typing times were recorded)'}`,
      ...(silentTyping.length ? [`Of that, typing while the candidate said nothing (active clock; a turn's time in the transcript can span silent typing between its lines): ${silentTyping.join(', ')}`] : [])] : []),
    ...(typedOnly ? [] : [
      '--- CANDIDATE PROSODY BY TURN (measured per spoken answer, keyed by transcript turn index: pace, pauses with helper-timeline ms, pitch, loudness; typed turns have none) ---', formatMetrics(measuredProsody),
      '--- TONE TIMELINE (0-1 arousal, dominance, valence; spoken answers only) ---', formatToneTimeline(callRecord.toneSamples, at),
    ]),
  ];
  if (transcriptionError) sections.push(`--- TRANSCRIPTION NOTE ---\nThe verbatim Scribe pass failed (${line(transcriptionError) || 'unknown error'}), so no word-level transcript is available. Judge fillers only from the readable transcript, and do not claim a filler count you cannot support.`);
  if (correction) sections.push(`--- CORRECTION REQUIRED ---\nThe previous reply was rejected: ${line(correction) || 'it did not match the schema'}\nReturn the full JSON object again, corrected.`);
  return sections.join('\n\n');
}
