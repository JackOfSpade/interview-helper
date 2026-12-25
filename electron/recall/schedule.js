/**
 * The rules of recall practice: what one attempt counts as, how an answer moves up and
 * down, and what a session asks. Pure; the reasons are in docs/recall-practice.md.
 */
/** How one part of an answer came out: unprompted, unprompted but incomplete, after the interviewer asked, said by the wand, or not at all. */
export const PART_RESULTS = Object.freeze(['self', 'partly', 'reminded', 'wand', 'missed']);
export const READY_LEVEL = 3;
export const MAX_LEVEL = 4;
const INTERVAL_DAYS = Object.freeze([1, 1, 2, 4, 7]);
/** Questions the app picks for one interview: short enough that the feedback comes while the answers are still in mind. */
export const SESSION_QUESTIONS = 4;
/** The most a person can pick for one: what one review can mark (RECALL_REVIEW_SCHEMA). */
export const MAX_QUESTIONS = 8;
const FEWEST_QUESTIONS = 3;

const pad = value => String(value).padStart(2, '0');
/** The local calendar day of a time, as YYYY-MM-DD: "a later day" is a later date on the person's own clock. */
export const dayOf = time => { const at = new Date(time); return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`; };
export const addDays = (day, count) => { const [year, month, date] = day.split('-').map(Number); return dayOf(new Date(year, month - 1, date + count, 12)); };

export const emptyRecord = () => ({ level: 0, levelDay: null, due: null });

/** The parts an answer is judged on. A side detail may be left out; a call held before parts were told apart counts them all. */
export const essentialParts = parts => parts.filter(part => part.essential !== false);

/** What an attempt counts as: 'pass', 'close' or 'miss'. `parts`: `{ result, essential }` for every part; `wrong`: how many exact details were wrong. */
export function judgeAttempt({ parts: all, wrong = 0 }) {
  const parts = essentialParts(all);
  const count = result => parts.filter(part => part.result === result).length;
  const said = count('self') + count('partly');
  if (!parts.length || said * 2 < parts.length) return 'miss';
  return said === parts.length && count('partly') * 3 <= parts.length && !wrong ? 'pass' : 'close';
}

/**
 * The answer's level and next day after an attempt. `whole`: no essential part was only half said. An answer practised before it
 * is due can fall but not rise, so practising daily never replaces the longer gaps.
 */
export function advance(record, { outcome, spoken = true, reworded = false, whole = true, today }) {
  const now = { ...emptyRecord(), ...record };
  const firstToday = now.levelDay !== today;
  if (outcome !== 'pass') {
    // Ready means without help, so an attempt that needed some takes that away.
    const level = Math.min(READY_LEVEL - 1, outcome === 'miss' && firstToday && now.level > 1 ? now.level - 1 : now.level);
    // A new answer that was never got stays new, so its later attempts today can still teach it.
    return { level, levelDay: now.level ? today : now.levelDay, due: now.level ? addDays(today, 1) : null };
  }
  if (!now.level) return { level: 1, levelDay: today, due: addDays(today, INTERVAL_DAYS[1]) };
  if (!firstToday || (now.due && now.due > today)) return now;
  const next = Math.min(MAX_LEVEL, now.level + 1);
  // Ready means the whole answer said out loud, to a question that was not the one it was learned with.
  if (next >= READY_LEVEL && !(spoken && reworded && whole)) return { level: Math.min(now.level, READY_LEVEL - 1), levelDay: today, due: addDays(today, 1) };
  return { level: next, levelDay: today, due: addDays(today, INTERVAL_DAYS[next]) };
}

const COMMON = new Set('about after again also because been before being could does each even every from have into just like made make more most much only other over really said same should some something still such than that their them then there these they thing things this those through time want wanted were what when where which while will with work worked would your'.split(' '));
/** The words that tell one text from another. */
export const tellingWords = text => new Set((String(text).toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []).filter(word => !COMMON.has(word)));
function likeness(left, right) {
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / Math.min(left.size, right.size);
}
const numbersIn = text => [...new Set(String(text).match(/\d[\d.,]*/gu) || [])].map(value => value.replace(/[.,]+$/u, '')).sort().join(' ');
/** True when an answer now says something else than `before`: other numbers, or over a tenth of its telling words. A fixed typo is not that. */
export function saysSomethingElse(before, after) {
  if (numbersIn(before) !== numbersIn(after)) return true;
  const [old, now] = [tellingWords(before), tellingWords(after)];
  const changed = [...old].filter(word => !now.has(word)).length + [...now].filter(word => !old.has(word)).length;
  return changed > 2 && changed > (old.size + now.size) / 10;
}
/** Keeps the first card first, then always takes the one least like the card before it (ties keep the given order). */
export function spreadSimilar(cards) {
  const rest = cards.map(card => ({ card, words: tellingWords(`${card.question} ${card.answer}`) }));
  const out = rest.splice(0, 1);
  while (rest.length) {
    const last = out[out.length - 1].words;
    let best = 0;
    for (let index = 1; index < rest.length; index += 1) if (likeness(last, rest[index].words) < likeness(last, rest[best].words) - 1e-9) best = index;
    out.push(...rest.splice(best, 1));
  }
  return out.map(item => item.card);
}

/**
 * What the next interview asks: what is due, then new answers, up to SESSION_QUESTIONS; when that is too few for an
 * interview, the weakest other answers join early. `cards`: the answered cards in the person's order; `records` by card id.
 * `prepare` says what to do before the call: 'read' a new answer once and then replay it, or only 'replay' one that mostly went missing.
 */
export function buildSession({ cards, records = {}, today }) {
  const recordOf = card => records[card.id] || emptyRecord();
  const levelOf = card => recordOf(card).level;
  const dueOf = card => recordOf(card).due || today;
  const byNeed = (left, right) => dueOf(left).localeCompare(dueOf(right)) || levelOf(left) - levelOf(right);
  const learned = cards.filter(card => levelOf(card) > 0);
  const due = learned.filter(card => dueOf(card) <= today).sort(byNeed);
  const fresh = cards.filter(card => levelOf(card) === 0);
  const picked = [...due, ...fresh].slice(0, SESSION_QUESTIONS);
  const early = learned.filter(card => !picked.includes(card)).sort((left, right) => levelOf(left) - levelOf(right) || byNeed(left, right));
  picked.push(...early.slice(0, Math.max(0, FEWEST_QUESTIONS - picked.length)));
  return {
    turns: spreadSimilar(picked).map(card => ({ cardId: card.id, prepare: prepareFor(recordOf(card)) })),
    due: due.length, fresh: fresh.length,
  };
}

/** What to do with an answer before it is asked. */
export function prepareFor(record) {
  if (record?.rewritten) return 'read';
  const last = record?.attempts?.at(-1);
  if (last?.outcome === 'miss') return 'replay';
  return !last && !record?.level ? 'read' : null;
}
