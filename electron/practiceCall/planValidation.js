// The limits a call plan is held to, and the check of a planner's answer against them. Pure.

import { SCREEN_CONTENT_MAX } from './replyStream.js';
import { padLanguageNames } from '../../src/practice-call/padLanguages.js';

// A problem that leaves the pick among several languages lists at most this many.
export const MAX_PROBLEM_LANGUAGES = 6;

const VOICE_KEY = /^V[1-9]$/u;
const REF = /^[A-Za-z0-9_-]{1,20}$/u;
export const STABILITY_MIN = 0.15;
export const STABILITY_MAX = 0.75;
export const MINUTES_MIN = 0.5;
const MINUTES_SLACK = 1.25;
// The bounds on the call length the planner chooses: the only limits on it, never a suggestion.
export const CALL_MINUTES_MIN = 5;
export const CALL_MINUTES_MAX = 60;
// A wrap-up starts at least this long before the end, and at most half the call before it.
export const WRAP_UP_MIN = 1;
// A colleague who joins late is there at least this long into the call (a plan that says 0 meant "from the start").
const JOIN_MINUTES_MIN = 0.5;
export const TEXT_MIN = 10;
/** The longest name kept for a person on the call. */
const PERSON_NAME_MAX = 60;
// Small words inside surnames: two unrelated people share them, so they are not compared.
const NAME_PARTICLES = new Set(['de', 'da', 'di', 'do', 'du', 'la', 'le', 'el', 'al', 'van', 'von', 'der', 'den', 'ten', 'ter', 'del', 'della', 'dos', 'das', 'bin', 'ibn', 'abu', 'bint', 'mac', 'mc', 'st', 'san', 'y', 'e']);
/** The words of a name, lower case, for comparing names: "Ana-Maria O'Neil" gives ana-maria, o'neil. */
const nameParts = value => clean(value).toLowerCase().split(/\s+/u).filter(Boolean);

// Starter code keeps its own layout: columns and indentation matter in some languages.
const cleanCode = value => (typeof value === 'string' ? value.replace(/\r\n?/gu, '\n').replace(/^(?:[ \t]*\n)+/u, '').replace(/\s+$/u, '') : '');

export const clean = value => (typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '');
// At most this many pictures and diagrams in one plan: each takes setup time, and most screens need none.
export const MAX_PLAN_VISUALS = 4;

/** A part's visual request, normalised; problems go to `bad`. */
function planVisual(value, path, bad) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) { bad(`${path} must be an object or left out`); return null; }
  const kind = value.kind;
  if (kind !== 'picture' && kind !== 'diagram') { bad(`${path}.kind must be "picture" or "diagram"`); return null; }
  const shows = clean(value.shows);
  if (!shows) { bad(`${path}.shows must say what it shows and why it helps`); return null; }
  const search = clean(value.search);
  if (kind === 'picture' && !search) { bad(`${path}.search must give search words for a picture`); return null; }
  return { kind, shows, ...(kind === 'picture' ? { search } : {}) };
}
/** Multi-line text keeps its line breaks (screen content is laid out with them). */
export const cleanBlock = value => (typeof value === 'string' ? value.replace(/\r\n?/gu, '\n').trim() : '');

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/**
 * Checks a raw plan against the shape, the ranges and the cross rules. Returns { plan, problems }:
 * plan is the normalised object only when problems is empty.
 */
export function validatePlan(raw, { pool, voices, candidateName, candidateVoices } = {}) {
  const problems = [];
  const bad = message => { problems.push(message); };
  if (!isObject(raw)) return { plan: null, problems: ['the plan is not a JSON object'] };

  const poolNumbers = new Set((Array.isArray(pool) ? pool : []).map(item => item?.number));
  const voiceKeys = new Set((Array.isArray(voices) ? voices : []).map(voice => voice?.key));

  const text = (value, path, min) => {
    if (typeof value !== 'string') { bad(`${path} must be a string`); return ''; }
    const out = clean(value);
    if (out.length < min) bad(`${path} must be at least ${min} character${min === 1 ? '' : 's'}${min > 0 ? ' and is empty' : ''}`);
    return out;
  };
  const block = (value, path, min, max = Infinity) => {
    if (typeof value !== 'string') { bad(`${path} must be a string`); return ''; }
    const out = cleanBlock(value);
    if (out.length < min) bad(`${path} must not be empty`);
    else if (out.length > max) bad(`${path} is ${out.length} characters long and the limit is ${max}`);
    return out;
  };
  const number = (value, path, lo, hi = Infinity, { clampIt = false } = {}) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) { bad(`${path} must be a number`); return lo; }
    if (clampIt) return clamp(value, lo, hi);
    if (value < lo || value > hi) bad(hi === Infinity ? `${path} is ${value} and must be at least ${lo}` : `${path} is ${value} and must be between ${lo} and ${hi}`);
    return value;
  };
  const strings = (value, path) => {
    if (!Array.isArray(value)) { bad(`${path} must be an array`); return []; }
    return value.map((item, index) => text(item, `${path}[${index}]`, 1));
  };
  const voiceKey = (value, path, quietIfIn) => {
    if (typeof value !== 'string' || !VOICE_KEY.test(value.trim())) { bad(`${path} must be a voice key such as V1 (got ${JSON.stringify(value)})`); return ''; }
    const key = value.trim();
    if (!voiceKeys.has(key) && !quietIfIn?.has(key)) bad(`${path} is ${key}, which is not one of the drawn voices (${[...voiceKeys].join(', ') || 'none'})`);
    return key;
  };

  const interviewKind = text(raw.interviewKind, 'interviewKind', 1);

  // The length the planner chose, kept inside the bounds: a call of 4 or 90 minutes is clamped rather than planned again.
  const callMinutes = Math.round(number(raw.callMinutes, 'callMinutes', CALL_MINUTES_MIN, CALL_MINUTES_MAX, { clampIt: true }));
  const wrapUpMinutes = Math.round(number(raw.wrapUpMinutes, 'wrapUpMinutes', WRAP_UP_MIN, Math.max(WRAP_UP_MIN, Math.floor(callMinutes / 2)), { clampIt: true }));

  const person = (value, path, extra) => {
    if (!isObject(value)) { bad(`${path} must be an object`); return null; }
    const out = { voice: voiceKey(value.voice, `${path}.voice`), name: text(value.name, `${path}.name`, 1), role: text(value.role, `${path}.role`, 1) };
    if (out.name) {
      if (out.name.length > PERSON_NAME_MAX) bad(`${path}.name is ${out.name.length} characters long and the limit is ${PERSON_NAME_MAX}`);
      else if (nameParts(out.name).length < 2) bad(`${path}.name must be a first name and a surname (got ${JSON.stringify(out.name)})`);
      else if (/[\d[\]<>{}"]/u.test(out.name)) bad(`${path}.name must be a plain name (got ${JSON.stringify(out.name)})`);
    }
    extra(value, out);
    out.stability = number(value.stability, `${path}.stability`, STABILITY_MIN, STABILITY_MAX, { clampIt: true });
    out.room = number(value.room, `${path}.room`, 0, 1, { clampIt: true });
    out.manner = text(value.manner === undefined ? '' : value.manner, `${path}.manner`, 0);
    out.interrupting = text(value.interrupting, `${path}.interrupting`, 1);
    return out;
  };

  const lead = person(raw.lead, 'lead', (value, out) => {
    out.temperament = text(value.temperament, 'lead.temperament', 1);
    // A plan kept from before this field existed has none: the interviewer then judges a quiet line from its temperament alone.
    out.quiet = text(value.quiet === undefined ? '' : value.quiet, 'lead.quiet', 0);
  });

  const panel = [];
  if (!Array.isArray(raw.panel)) bad('panel must be an array (an empty array for a solo call)');
  else {
    if (raw.panel.length > 4) bad(`panel has ${raw.panel.length} members and the limit is 4`);
    raw.panel.forEach((value, index) => {
      const member = person(value, `panel[${index}]`, (v, out) => {
        out.focus = text(v.focus, `panel[${index}].focus`, 1);
        // Whether this colleague is there from the start or joins later, and about how many minutes in: the planner's call.
        // A missing or odd value is read as "from the start" rather than planned again; a late one is kept at least JOIN_MINUTES_MIN in.
        // The service applies the rest (the first asker is never late, nobody arrives after a quarter of the plan).
        const late = v.joins === 'late';
        const at = Number(v.joinMinutes);
        out.joins = late ? 'late' : 'start';
        out.joinMinutes = late ? clamp(Number.isFinite(at) ? at : JOIN_MINUTES_MIN, JOIN_MINUTES_MIN, CALL_MINUTES_MAX) : 0;
      });
      if (member) panel.push(member);
    });
  }

  // No two people share a first name or a surname (two interviewers called Cohen read as relatives), and nobody shares
  // one with the candidate. The people of earlier calls are only advice in the prompt: a whole plan is not thrown away
  // and written again (most of a minute) over a name that was used last week.
  const compared = name => nameParts(name).map(part => part.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '')).filter(part => part && !NAME_PARTICLES.has(part));
  const taken = new Map();
  for (const part of compared(candidateName)) taken.set(part, 'the candidate');
  [lead, ...panel].forEach((member, index) => {
    if (!member?.name) return;
    const label = index === 0 ? 'lead' : `panel[${index - 1}]`;
    const parts = compared(member.name);
    const clash = parts.find(part => taken.has(part));
    if (clash) bad(`${label}.name ${JSON.stringify(member.name)} shares "${clash}" with ${taken.get(clash)}; write a different name`);
    for (const part of parts) if (!taken.has(part)) taken.set(part, `${label} (${member.name})`);
  });

  // Each voice carries one person.
  const seen = new Map();
  [lead, ...panel].forEach((member, index) => {
    if (!member || !member.voice) return;
    const label = index === 0 ? 'lead' : `panel[${index - 1}]`;
    if (seen.has(member.voice)) bad(`voice ${member.voice} is used by both ${seen.get(member.voice)} and ${label}; each voice may be used once`);
    else seen.set(member.voice, label);
  });
  const owners = new Set([lead?.voice, ...panel.map(member => member.voice)].filter(Boolean));
  // A person that could not be read at all (not an object, or no usable voice key) makes the owner
  // list unknowable, so the askedBy and panel-asks checks are skipped rather than guessed.
  const peopleKnown = Boolean(lead && lead.voice) && Array.isArray(raw.panel) && panel.length === raw.panel.length && panel.every(member => member.voice);

  const questions = [];
  let ownCount = 0;
  const questionsUsable = Array.isArray(raw.questions) && raw.questions.length >= 1;
  if (!questionsUsable) bad('questions must list at least one pool question and the one question of your own (number 0)');
  else {
    const numbers = new Set();
    raw.questions.forEach((value, index) => {
      const path = `questions[${index}]`;
      if (!isObject(value)) { bad(`${path} must be an object`); return; }
      const questionNumber = value.number;
      const own = questionNumber === 0;
      if (own) ownCount += 1;
      if (own) {
        if (numbers.has(0)) bad(`${path}.number 0 appears twice; there is exactly one question of your own`);
      } else if (!Number.isInteger(questionNumber) || !poolNumbers.has(questionNumber)) bad(`${path}.number is ${JSON.stringify(questionNumber)}, which is not a question number in the pool (use 0 only for your own question)`);
      else if (numbers.has(questionNumber)) bad(`${path}.number ${questionNumber} appears twice; each question may be picked once`);
      numbers.add(questionNumber);
      let ownText;
      if (own) ownText = text(value.text, `${path}.text (the question you wrote)`, TEXT_MIN);
      else if (value.text !== undefined) bad(`${path} is pool question ${JSON.stringify(questionNumber)} and must not carry a text field; only the entry with number 0 has one`);
      // A voice already reported on its person is not reported again on each question it asks.
      const askedBy = voiceKey(value.askedBy, `${path}.askedBy`, owners);
      if (peopleKnown && askedBy && voiceKeys.has(askedBy) && !owners.has(askedBy)) bad(`${path}.askedBy is ${askedBy}, who is neither the lead nor a panel member`);
      const minutes = number(value.minutes, `${path}.minutes`, MINUTES_MIN);
      const probes = value.probes === undefined ? [] : strings(value.probes, `${path}.probes`);
      questions.push(own ? { number: 0, text: ownText, askedBy, minutes, probes } : { number: questionNumber, askedBy, minutes, probes });
    });
    if (ownCount === 0) bad('questions must include exactly one question of your own: an entry with number 0 and a text field, on ground no pool question covers');
  }

  if (peopleKnown && questions.length > 0) {
    panel.forEach((member, index) => {
      if (!questions.some(question => question.askedBy === member.voice)) bad(`panel[${index}] (${member.voice}, ${member.role}) asks no question; every panel member must ask at least one, or be removed from the panel`);
    });
  }

  const totalMinutes = questions.reduce((sum, question) => sum + (Number.isFinite(question.minutes) ? question.minutes : 0), 0);
  if (totalMinutes > MINUTES_SLACK * callMinutes) bad(`the question minutes add up to ${Number(totalMinutes.toFixed(2))}, more than ${MINUTES_SLACK} times the call length of ${callMinutes} minutes (${Number((MINUTES_SLACK * callMinutes).toFixed(2))}); shorten the budgets or ask fewer questions, or make callMinutes longer`);

  const problemsOut = [];
  if (!Array.isArray(raw.problems)) bad('problems must be an array (empty when no question needs the shared screen)');
  else {
    const refs = new Set();
    const pickedNumbers = new Set(questions.map(question => question.number));
    raw.problems.forEach((value, index) => {
      const path = `problems[${index}]`;
      if (!isObject(value)) { bad(`${path} must be an object`); return; }
      const ref = typeof value.ref === 'string' ? value.ref.trim() : '';
      if (!REF.test(ref)) bad(`${path}.ref must be 1 to 20 letters, digits, dashes or underscores, such as p1 (got ${JSON.stringify(value.ref)})`);
      else if (refs.has(ref)) bad(`${path}.ref ${ref} is used twice; refs must be distinct`);
      refs.add(ref);
      if (questions.length > 0 && (!Number.isInteger(value.question) || !pickedNumbers.has(value.question))) bad(`${path}.question is ${JSON.stringify(value.question)}, which is not one of the picked questions (${[...pickedNumbers].join(', ')}; 0 is your own question)`);
      let language = text(value.language === undefined ? '' : value.language, `${path}.language`, 0);
      // The languages the candidate may pick among (the role is hired for several): the names as the model wrote
      // them, each once. A required language leaves no pick, and one language alone is simply the required one.
      let languages = padLanguageNames(value.languages, MAX_PROBLEM_LANGUAGES);
      if (language) languages = [];
      else if (languages.length === 1) { [language] = languages; languages = []; }
      const parts = [];
      // A setup (the givens later parts build on) stays on screen above every part: it is written into each part's
      // screen here, and its visual is made once, on the first part with none of its own, and shared by the rest.
      let setup = null;
      if (value.setup !== undefined && value.setup !== null) {
        if (!isObject(value.setup)) bad(`${path}.setup must be an object or left out`);
        else {
          const content = block(value.setup.content, `${path}.setup.content`, 1, SCREEN_CONTENT_MAX);
          const visual = value.setup.visual === undefined || value.setup.visual === null ? null : planVisual(value.setup.visual, `${path}.setup.visual`, bad);
          setup = { content, ...(visual ? { visual } : {}) };
        }
      }
      if (!Array.isArray(value.parts) || value.parts.length < 1) bad(`${path}.parts must list at least one part`);
      else {
        let setupVisualAt = 0; // 1-based number of the part that makes the setup's visual
        value.parts.forEach((part, partIndex) => {
          const partPath = `${path}.parts[${partIndex}]`;
          if (!isObject(part)) { bad(`${partPath} must be an object`); return; }
          let visual = part.visual === undefined || part.visual === null ? null : planVisual(part.visual, `${partPath}.visual`, bad);
          let visualFrom = 0;
          if (!visual && setup?.visual) {
            if (!setupVisualAt) { visual = setup.visual; setupVisualAt = partIndex + 1; } else visualFrom = setupVisualAt;
          }
          const own = block(part.content, `${partPath}.content`, 1, SCREEN_CONTENT_MAX);
          const content = setup?.content && own ? `${setup.content}\n\n${own}` : own;
          if (setup?.content && own && content.length > SCREEN_CONTENT_MAX) bad(`${partPath}.content with the setup above it is ${content.length} characters; together they must stay under ${SCREEN_CONTENT_MAX}`);
          parts.push({ title: text(part.title, `${partPath}.title`, 1), content, ...(visual ? { visual } : {}), ...(visualFrom ? { visualFrom } : {}) });
        });
      }
      const solution = block(value.solution, `${path}.solution`, 1);
      const starter = cleanCode(value.starter);
      const task = typeof value.task === 'string' ? value.task.replace(/\s+/gu, ' ').trim().slice(0, 300) : '';
      const edgeCases = value.edgeCases === undefined ? [] : strings(value.edgeCases, `${path}.edgeCases`);
      const hints = value.hints === undefined ? [] : strings(value.hints, `${path}.hints`);
      problemsOut.push({ ref, question: value.question, language, ...(languages.length ? { languages } : {}), parts, ...(task ? { task } : {}), ...(starter ? { starter } : {}), solution, edgeCases, hints });
    });
    const visuals = problemsOut.reduce((sum, problem) => sum + problem.parts.filter(part => part.visual).length, 0);
    if (visuals > MAX_PLAN_VISUALS) bad(`the problems ask for ${visuals} visuals and the limit is ${MAX_PLAN_VISUALS}: keep only those that help most`);
  }

  if (problems.length) return { plan: null, problems };
  // The candidate's own voice on the call: a pick that names no offered voice is ignored, never a reason to plan again.
  const candidateVoice = {};
  for (const gender of ['female', 'male']) {
    const key = clean(raw.candidateVoice?.[gender]);
    if ((Array.isArray(candidateVoices) ? candidateVoices : []).some(voice => voice?.key === key && voice.gender === gender)) candidateVoice[gender] = key;
  }
  return { plan: { ...(Object.keys(candidateVoice).length ? { candidateVoice } : {}), interviewKind, callMinutes, wrapUpMinutes, lead, panel, questions, problems: problemsOut }, problems: [] };
}
