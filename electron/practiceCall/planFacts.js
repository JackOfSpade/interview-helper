// What the service reads off the brief, the prepared cards and the settled plan. No state, no I/O.
import { NOTE_CHARS } from './questionHistory.js';

/**
 * The range [low, high] of minutes the interviewer prompts are given for a call, from the length the planner chose:
 * the high end is the planned length and the low end a sixth shorter (the range the app measured with, 25 to 30). A
 * plan without a length (a stand-in, or one kept from before) is as long as its questions' budgets add up to.
 * Null when there is nothing to go on, and the call then passes the prompts no range (see targetOption).
 */
export function targetMinutesOf(plan) {
  const high = Math.round(plannedMinutesOf(plan));
  return high > 0 ? [Math.max(1, Math.round(high * 5 / 6)), high] : null;
}

/**
 * How long the plan says the call is, in minutes: the length the planner chose when it is a positive number, else what
 * its questions' budgets add up to (a stand-in or an older plan has no length). The interviewer, the watcher and the
 * wrap-up read the chosen length, and the budgets may add up to anything from far less to 1.25 times it, so everything
 * that needs "how long is this call" asks here and none of them adds the budgets up itself. 0 when there is nothing to go on.
 */
export function plannedMinutesOf(plan) {
  const chosen = Number(plan?.callMinutes);
  if (chosen > 0) return chosen;
  return (Array.isArray(plan?.questions) ? plan.questions : []).reduce((sum, question) => sum + (Number(question?.minutes) > 0 ? Number(question.minutes) : 0), 0);
}

/** The targetMinutes option for the prompt builders: the range when there is one, and nothing when there is not (a null would print as 0:00). */
export function targetOption(targetMinutes) {
  return Array.isArray(targetMinutes) && targetMinutes.every(value => Number(value) > 0) ? { targetMinutes } : {};
}

export function technicalTopicQuestion(topic) {
  return `[Technical topic, not a fixed question] ${String(topic || '').trim()}. If you pick this, make up your own question or hands-on exercise on this topic, different from one you would have asked on an earlier call.`;
}

/** The topic inside a technicalTopicQuestion text, or null for any other question: the instruction around it is not for the candidate. */
export function topicOfQuestion(text) {
  return /^\[Technical topic, not a fixed question\]\s*(.+?)\.?\s+If you pick this, make up your own/u.exec(text)?.[1] ?? null;
}

/**
 * The question pool as the planner and the interviewers see it: questions only, numbered from 1.
 * The prepared answers stay on the saved plan for the review after the call and go no further.
 */
// `notes` are what earlier calls asked under a technical topic (oldest first), so a planner or interviewer making up
// a question on it can choose a different one; only a topic carries them.
export function poolOf(plan) {
  return (Array.isArray(plan) ? plan : []).map((card, at) => ({
    number: at + 1, id: card.id, question: card.question, timesAsked: card.timesAsked,
    ...(Array.isArray(card.notes) && card.notes.length ? { notes: card.notes } : {}),
  }));
}

/**
 * The pool as the interviewer sessions see it. What earlier calls asked under a topic is only for a question the
 * interviewer still has to make up: a picked topic with no prepared problem. A topic whose exercise the planner already
 * wrote must be asked as written (shown its earlier exercises, the interviewer is told to differ from the very problem
 * it was handed, above all on an interview held again), and an unpicked topic is not asked at all.
 */
export function interviewerPoolOf(self) {
  const picked = new Set(Array.isArray(self?.picked) ? self.picked : []);
  const prepared = new Set((self?.settledPlan?.problems || []).map(problem => problem?.question));
  return poolOf(self?.plan).map(item => {
    if (!item.notes || (!self?.repeat && picked.has(item.number) && !prepared.has(item.number))) return item;
    const { notes: _notes, ...rest } = item;
    return rest;
  });
}

/** The sentences of a spoken reply that ask something (the reaction and small talk around them dropped); the whole reply when none does. */
function spokenQuestion(said) {
  const text = String(said ?? '').replace(/\s+/gu, ' ').trim();
  const asking = text.split(/(?<=[.!?])\s+/u).filter(sentence => sentence.includes('?'));
  return asking.length ? asking.join(' ') : text;
}

/** What a prepared problem is, for the notes: its part titles, then the planner's one line on the task, else the start of the first part (a kept interview from before the planner wrote one), which is often only the data. */
function problemNote(problem, { withContent = true } = {}) {
  const parts = Array.isArray(problem?.parts) ? problem.parts : [];
  const titles = parts.map(part => String(part?.title ?? '').trim()).filter(Boolean).join(' / ');
  const first = String(parts[0]?.content ?? '').replace(/\*\*(?=\S)(.+?\S|\S)\*\*(?=\s|[.,:;!?)]|$)/gu, '$1').replace(/\s+/gu, ' ').trim();
  if (!withContent) return titles;
  const task = typeof problem?.task === 'string' ? problem.task.trim() : '';
  if (titles && task) return `${titles}: ${task}`;
  if (!(titles && first)) return titles;
  const note = `${titles}: ${first}`;
  if (note.length <= NOTE_CHARS) return note;
  // The history cuts a long note at its limit; end it at a sentence end instead when one falls past half of it.
  // A sentence end is a mark followed by a space and a capital, bracket or quote: not "e.g. numbers" or "3.14".
  const ends = [...note.slice(0, NOTE_CHARS + 2).matchAll(/[.!?](?=\s+[\p{Lu}("'`])/gu)].filter(match => match.index < NOTE_CHARS);
  const end = ends.length ? ends[ends.length - 1].index + 1 : 0;
  return end > NOTE_CHARS / 2 ? note.slice(0, end) : note;
}

/** The prepared brief flattened into the prompt module's brief shape. */
export function promptBrief(brief) {
  const facts = value => (Array.isArray(value) ? value : []).map(item => (typeof item === 'string' ? item : item?.fact)).filter(text => typeof text === 'string' && text.trim());
  return {
    company: String(brief?.role?.company || ''), role: String(brief?.role?.title || ''),
    location: String(brief?.role?.location || '').trim().toLowerCase() === 'unknown' ? '' : String(brief?.role?.location || ''),
    roleSummary: String(brief?.role?.summary || ''), roleThemes: facts(brief?.roleThemes),
    companyFacts: facts(brief?.companyFacts), recentContext: facts(brief?.recentContext),
  };
}

/**
 * A prepared card's answer as plain text. A card the person edited holds a free-text `answer`, used as written.
 * A generated card holds a headline, points and an example, each `{ text }`; a card with neither falls back to nothing.
 */
export function preparedAnswerText(card) {
  const textOf = part => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '').trim();
  const written = textOf(card?.answer);
  if (written) return written;
  const parts = [textOf(card?.headline), ...(Array.isArray(card?.bullets) ? card.bullets.map(textOf) : []), textOf(card?.example)];
  const seen = new Set();
  const lines = parts.filter(part => part && !seen.has(part) && seen.add(part));
  return lines.join('\n');
}

/**
 * What the call knows about its clock, for the suggestion prompts: active time so far, the planned length (plannedMinutesOf,
 * as the late-join draw reads it) and the minutes planned for the question in progress. A fact the call does not have is
 * left out. The engine's state lists the plan questions asked (never the planner's own question, number 0) and keeps the
 * text of the planner's own question once it has been said, but not which of them came last. So the question in progress
 * is the own question only when nothing from the plan has been asked yet; once both have been asked the state cannot say
 * which is the latest, and the minutes are left out rather than taken from the wrong question. Seen 2026-11-23: a "last quick one" at 4:56 of five minutes got a 49 s answer
 * because nothing told the reply how little time was left.
 */
export function draftTimingOf(self, engineState) {
  const questions = Array.isArray(self?.settledPlan?.questions) ? self.settledPlan.questions : [];
  const minutes = question => (Number(question?.minutes) > 0 ? Number(question.minutes) : 0);
  const plannedMs = plannedMinutesOf(self?.settledPlan) * 60000;
  const asked = Array.isArray(engineState?.askedQuestions) ? engineState.askedQuestions : [];
  const own = questions.find(question => question.number === 0);
  const ownAsked = !!own && typeof engineState?.askedTexts?.[0] === 'string' && engineState.askedTexts[0] !== '';
  let current = null;
  if (ownAsked) current = asked.length ? null : own;
  else if (asked.length) current = questions.find(question => question.number === asked[asked.length - 1]) ?? null;
  return {
    ...(Number.isFinite(engineState?.elapsedMs) ? { elapsedMs: engineState.elapsedMs } : {}),
    ...(plannedMs > 0 ? { plannedMs } : {}),
    ...(current && minutes(current) > 0 ? { questionMinutes: minutes(current) } : {}),
  };
}

/**
 * What this call asked, for the next call's choice: `{ asked: { [topic id]: text }, own }`, or null when there is nothing.
 * A topic asked and answered is noted by its prepared problem when it had one, else by the interviewer's own words
 * (engine `askedTexts`); with neither it gets nothing, never a placeholder. The planner's own question is noted when asked
 * at all (answered or not), with its problem's part titles. Fixed questions need none: their wording never changes.
 */
export function askedNotesOf(self, engineState, answered, unprepared) {
  const problems = self.settledPlan?.problems || [];
  const spoken = engineState.askedTexts && typeof engineState.askedTexts === 'object' ? engineState.askedTexts : {};
  const asked = {};
  for (const n of answered) {
    const entry = self.plan?.[n - 1];
    if (!entry?.topic || typeof entry.id !== 'string' || !entry.id || entry.scope === 'foundation') continue;
    const problem = problems.find(item => item?.question === n);
    const text = (problem && problemNote(problem)) || spokenQuestion(spoken[n]);
    if (text) asked[entry.id] = text;
  }
  let own = '';
  if (unprepared?.text && Object.hasOwn(spoken, 0)) {
    const titles = problemNote(problems.find(item => item?.question === 0), { withContent: false });
    own = titles ? `${unprepared.text} (${titles})` : unprepared.text;
  }
  return Object.keys(asked).length || own ? { asked, own } : null;
}
