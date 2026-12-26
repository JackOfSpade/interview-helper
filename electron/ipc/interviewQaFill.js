/**
 * What a Prepare writes into the sets: the answers of empty tabs, approach
 * reminders and honest-gap answers; and the cards a live call reads.
 */
import crypto from 'node:crypto';
import {
  MAX_CARDS,
  MAX_QUESTION,
  MAX_LINE,
  normalizeQuestion,
  interviewQaSetOf,
  text,
  approachOf,
  isAnsweredCard,
  companyKey,
} from './interviewQaCardText.js';
import { MAX_LINKS, readStore, writeStore, recordUndo, recordPrepared, locked } from './interviewQaStorage.js';
import { section, storedKeyPointsOf, SNAPSHOT_ID, generalMeta, loadInterviewQa, topicsOf } from './interviewQaProjection.js';

// The tab a card is stored in says its set, so the writer's `set` is not kept; its kind is.
function generatedCard(card, { origin = 'catalog', source = null } = {}) {
  const { set: _set, ...rest } = structuredClone(card);
  return { ...rest, origin, source, author: 'generated', updatedAt: new Date().toISOString() };
}

// The writer numbers its cards from one again with every set it writes. General practice counts are kept by card id,
// so a General card written by Prepare takes an id from its own question: the same wording keeps its counts after the
// tab is cleared and written again, and a different question never inherits another's.
const generalCardId = question => `g-${crypto.createHash('sha256').update(normalizeQuestion(question)).digest('hex').slice(0, 12)}`;

const isCompanyPlaceholder = value => /^unknown(?: company)?$/iu.test(String(value || '').trim());
/** A posting set re-pointed at another company. A placeholder or a legal-suffix spelling ("Acme" vs "Acme, Inc.") is the same company. */
function isRepointed(store, company) {
  const incoming = String(company || '').trim().slice(0, 200);
  const prior = String(store.company || '').trim();
  return !!incoming && !!prior && !isCompanyPlaceholder(incoming) && !isCompanyPlaceholder(prior) && companyKey(incoming) !== companyKey(prior);
}
const QA_SCOPES = Object.freeze(['foundation', 'company']);
const scopesOf = scopes => QA_SCOPES.filter(scope => (Array.isArray(scopes) ? scopes : []).includes(scope));

/**
 * The Q&A tabs with no cards, in the order General then posting: the only ones
 * a Prepare writes. A posting set re-pointed at `company` counts as empty:
 * the old company's generated cards are dropped and the set is written for
 * the new company, beside any card the person wrote.
 */
export async function emptyInterviewQaScopes({ userDataPath, nodeId, company = '' }) {
  const [foundation, posting] = await Promise.all([readStore(userDataPath, 'foundation', nodeId), readStore(userDataPath, 'company', nodeId)]);
  const empty = [];
  if (!foundation.cards.length) empty.push('foundation');
  if (!posting.cards.length || isRepointed(posting, company)) empty.push('company');
  return empty;
}

function uniqueCardId(store, id, key) {
  const taken = new Set(store.cards.map(item => item.id));
  if (!taken.has(id)) return id;
  for (let n = 1; ; n += 1) {
    const candidate = `g-${crypto.createHash('sha256').update(n === 1 ? key : `${key}#${n}`).digest('hex').slice(0, 12)}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function fillCards(store, incoming) {
  const tombstoned = new Set(store.tombstones);
  for (const { variants: _variants, ...card } of incoming) {
    const key = normalizeQuestion(card.question);
    if (tombstoned.has(key)) continue;
    const index = store.cards.findIndex(item => normalizeQuestion(item.question) === key);
    if (index < 0) {
      // Worker ids are only unique within one bank; another helper's fill may
      // already hold the same id for a different question.
      if (store.cards.length < MAX_CARDS) store.cards.push({ ...card, id: uniqueCardId(store, card.id, key) });
      continue;
    }
    const existing = store.cards[index];
    // Two incoming cards for one question: the first answer is kept.
    if (isAnsweredCard(existing)) continue;
    store.cards[index] = { ...card, ...storedKeyPointsOf(existing), ...(Array.isArray(existing.approach) ? { approach: existing.approach } : {}), id: existing.id,
      origin: existing.origin || card.origin, source: existing.source || card.source };
  }
}

/**
 * Merge a freshly sealed answer bank and mapped disclosures into the stores.
 * `disclosureMapping` items: { question, sourceUrl, sourceDate, evidenceQuote,
 * target: 'foundation' | 'company' | 'none', cardQuestion }.
 *
 * Only a set that is listed in `scopes` and holds no cards (or is re-pointed
 * at another company) is written. Its
 * deletions are forgotten first, so every question can return, and the
 * posting's role gap questions are owed again. A set that has cards is left
 * exactly as it is: no new card, no added wording, no filled answer.
 */
export async function fillInterviewQaFromPreparation({ userDataPath, nodeId, bank, company = '', disclosureMapping = [], scopes = QA_SCOPES }) {
  const wanted = new Set(scopesOf(scopes));
  const generated = (bank?.cards || []).filter(isAnsweredCard);
  const foundationIncoming = generated.filter(card => interviewQaSetOf(card) === 'foundation').map(card => generatedCard({ ...card, id: generalCardId(card.question) }));
  const companyIncoming = generated.filter(card => interviewQaSetOf(card) === 'company').map(card => generatedCard(card));
  const links = [];
  for (const item of disclosureMapping) {
    const source = { url: item.sourceUrl, date: item.sourceDate || 'unknown', quote: item.evidenceQuote || '' };
    // A company mapping whose card did not survive (e.g. emptied by the fact
    // check) falls through to a needs-prep disclosed card.
    const mapped = item.target === 'company' && item.cardQuestion
      ? companyIncoming.find(entry => normalizeQuestion(entry.question) === normalizeQuestion(item.cardQuestion))
      : null;
    if (item.target === 'foundation' && item.cardQuestion) {
      links.push({ foundationQuestion: item.cardQuestion, question: item.question, sourceUrl: item.sourceUrl });
    } else if (mapped) {
      if (!mapped.source) { mapped.origin = 'disclosed'; mapped.source = source; }
    } else if (!companyIncoming.some(entry => normalizeQuestion(entry.question) === normalizeQuestion(item.question))) {
      companyIncoming.push({ id: `disclosed-${crypto.createHash('sha256').update(normalizeQuestion(item.question)).digest('hex').slice(0, 12)}`,
        question: item.question, headline: { text: '', evidenceIds: [], quotes: [] }, bullets: [],
        example: { text: '', evidenceIds: [], quotes: [] }, extensions: [], consistency: { consistentWithResume: false, resumeQuote: '' },
        thinEvidence: false, origin: 'disclosed', source, author: 'generated', updatedAt: new Date().toISOString() });
    }
  }
  // The shared General file is touched only when there is something to put in it.
  if (wanted.has('foundation') && foundationIncoming.length) {
    await locked(userDataPath, 'foundation', nodeId, async (historyKey) => {
      const store = await readStore(userDataPath, 'foundation', nodeId);
      // Checked inside the lock: a card added meanwhile keeps the tab as it is.
      if (store.cards.length) return;
      recordPrepared(historyKey, store);
      store.tombstones = [];
      fillCards(store, foundationIncoming);
      await writeStore(userDataPath, 'foundation', nodeId, store);
    });
  }
  await locked(userDataPath, 'company', nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const incomingCompany = String(company || '').trim().slice(0, 200);
    const priorCompany = String(store.company || '').trim();
    const repointed = isRepointed(store, incomingCompany);
    if ((repointed || wanted.has('company') && !store.cards.length) && companyIncoming.length) recordPrepared(historyKey, store);
    if (repointed) {
      // Re-pointed at another company: the old company's generated answers,
      // links and deletions do not apply. The person's own cards stay, and
      // the set is written for the new company beside them.
      store.cards = store.cards.filter(card => card.author === 'user');
      store.foundationLinks = [];
      store.tombstones = [];
    }
    // Checked inside the lock: a card added meanwhile keeps the tab as it is.
    if (wanted.has('company') && (repointed || !store.cards.length)) {
      store.tombstones = [];
      delete store.gapQuestionsGeneratedAt;
      fillCards(store, companyIncoming);
      const seen = new Set(store.foundationLinks.map(link => `${normalizeQuestion(link.foundationQuestion)}|${normalizeQuestion(link.question)}`));
      for (const link of links) {
        const key = `${normalizeQuestion(link.foundationQuestion)}|${normalizeQuestion(link.question)}`;
        if (!seen.has(key)) { seen.add(key); store.foundationLinks.push(link); }
      }
      store.foundationLinks = store.foundationLinks.slice(-MAX_LINKS);
    }
    if (incomingCompany && !(isCompanyPlaceholder(incomingCompany) && priorCompany)) store.company = incomingCompany;
    await writeStore(userDataPath, 'company', nodeId, store);
  });
  return loadInterviewQa({ userDataPath, nodeId });
}

/**
 * Write the General set from a career-only answer bank, under the General lock. A set that holds any card is
 * left as it is unless `replace` is set (the person confirmed it): then the whole set is replaced, and since the
 * new cards are already written when this runs, a failed write leaves the old cards untouched. Card ids stay
 * `g-<hash(question)>`, so practice counts follow a question that comes back with the same wording.
 */
export async function fillInterviewQaGeneral({ userDataPath, bank, replace = false, careerSnapshotId }) {
  const incoming = (bank?.cards || []).filter(card => isAnsweredCard(card) && interviewQaSetOf(card) === 'foundation')
    .map(card => generatedCard({ ...card, id: generalCardId(card.question) }));
  return locked(userDataPath, 'foundation', null, async (historyKey) => {
    const store = await readStore(userDataPath, 'foundation', null);
    if (!replace && store.cards.length) return { written: 0, kept: true, ...section(store, 'foundation', historyKey), ...generalMeta(store) };
    if (store.cards.length) recordUndo(historyKey, store, 'Write General Q&A again');
    store.cards = []; store.tombstones = [];
    fillCards(store, incoming);
    store.generatedAt = new Date().toISOString();
    if (typeof careerSnapshotId === 'string' && SNAPSHOT_ID.test(careerSnapshotId)) store.careerSnapshotId = careerSnapshotId; else delete store.careerSnapshotId;
    await writeStore(userDataPath, 'foundation', null, store);
    return { written: store.cards.length, ...section(store, 'foundation', historyKey), ...generalMeta(store) };
  });
}

// ------------------------------------------------------------ answer lines --

/** Every stored answer line as `{ field, index, statement }` (object statements only). */
function cardStatements(card) {
  const lines = [];
  const add = (field, index, statement) => { if (statement && typeof statement === 'object' && typeof statement.text === 'string' && statement.text.trim()) lines.push({ field, index, statement }); };
  add('headline', 0, card.headline);
  (Array.isArray(card.bullets) ? card.bullets : []).forEach((item, index) => add('bullets', index, item));
  add('example', 0, card.example);
  (Array.isArray(card.extensions) ? card.extensions : []).forEach((item, index) => add('extensions', index, item));
  return lines;
}

// ------------------------------------------------------ approach reminders --

/**
 * Add approach reminders to stored cards that have never been considered for
 * them (no `approach` field). `generate(units)` receives
 * `[{ id, question, lines:[{ id, text }] }]` and resolves to a Map of id to
 * `[{ text, example }]`; an empty list is saved too, so a question that is not
 * a "how do you work" question is asked about only once. A card edited while
 * the request ran is left for the next Prepare.
 */
export async function fillInterviewQaApproaches({ userDataPath, nodeId, generate, scopes: only = QA_SCOPES }) {
  const scopes = scopesOf(only);
  const linesOf = card => cardStatements(card).filter(line => line.field !== 'extensions').map(line => ({ id: `${line.field}[${line.index}]`, text: line.statement.text }));
  const units = [];
  for (const scope of scopes) {
    const store = await readStore(userDataPath, scope, nodeId);
    for (const card of store.cards) {
      if (!Array.isArray(card.approach)) units.push({ id: `${scope}:${card.id}`, scope, cardId: card.id, question: card.question, lines: linesOf(card) });
    }
  }
  if (!units.length) return { requested: 0, saved: 0 };
  const approaches = await generate(units.map(({ id, question, lines }) => ({ id, question, lines })));
  let saved = 0;
  for (const scope of scopes) {
    const mine = units.filter(unit => unit.scope === scope && Array.isArray(approaches?.get?.(unit.id)));
    if (!mine.length) continue;
    await locked(userDataPath, scope, nodeId, async () => {
      const store = await readStore(userDataPath, scope, nodeId);
      let changed = 0;
      for (const unit of mine) {
        const card = store.cards.find(item => item.id === unit.cardId);
        if (!card || Array.isArray(card.approach) || card.question !== unit.question) continue;
        const current = new Set(linesOf(card).map(line => line.text));
        card.approach = approachOf({ approach: approaches.get(unit.id) }).map(item => ({ text: item.text, example: current.has(item.example) ? item.example : '' }));
        changed += 1;
      }
      if (changed) await writeStore(userDataPath, scope, nodeId, store);
      saved += changed;
    });
  }
  return { requested: units.length, saved };
}

// ------------------------------------------------------- honest-gap answers --

/**
 * Write honest-gap answers: for cards that still have no answer after the
 * answer writer ran (questions about something the career text does not show),
 * and, once per posting, for the role's own experience questions that the
 * career text cannot answer, which are added as cards of the posting.
 *
 * `generate(units, { needRole, existing })` receives `[{ id, question }]` and
 * resolves to `{ gaps, added, asked }` (electron/ipc/interviewAnswerGap.js):
 * `gaps` is a Map of id to `{ admission, closest, approach }` for the units
 * that are gaps, and `added` is `[{ question, admission, closest, approach }]`,
 * wanted only when `needRole` is true. `existing` is every question and topic
 * already kept, so an added question never repeats one. A bare Map is read as
 * `gaps` alone.
 *
 * Only an empty generated card with no approach reminders is offered: a card
 * the person wrote is theirs, and a card with reminders is a "how do you work"
 * question, not one about past experience. A written gap answer is an answer
 * like any other, so it is never rewritten; an edit by the person makes it an
 * ordinary card. The role's questions are written once each time the posting's
 * set is written: a deleted one stays away until that set is emptied and
 * written again. Only the tabs listed in `scopes` are offered or written.
 */
export async function fillInterviewQaGaps({ userDataPath, nodeId, generate, scopes: only = QA_SCOPES }) {
  const scopes = scopesOf(only);
  const open = card => !isAnsweredCard(card) && card.author !== 'user' && !approachOf(card).length;
  const statement = value => ({ text: value, evidenceIds: [], quotes: [] });
  /** The stored fields of one gap answer, or null when it cannot be stored. */
  const gapFields = (gap) => {
    const admission = typeof gap?.admission === 'string' ? gap.admission.trim() : '';
    if (!admission || !text(admission, MAX_LINE)) return null;
    const closest = gap.closest && typeof gap.closest.text === 'string' && gap.closest.text.trim() && text(gap.closest.text, MAX_LINE)
      && typeof gap.closest.evidenceId === 'string' && typeof gap.closest.quote === 'string' ? gap.closest : null;
    return {
      headline: statement(admission),
      bullets: closest ? [{ stage: 'point', text: closest.text.trim(), evidenceIds: [closest.evidenceId], quotes: [{ evidenceId: closest.evidenceId, quote: closest.quote }] }] : [],
      example: statement(''), extensions: [], approach: approachOf({ approach: gap.approach }),
      consistency: { consistentWithResume: false, resumeQuote: '' }, thinEvidence: false, gap: true,
      author: 'generated', updatedAt: new Date().toISOString(),
    };
  };
  const units = [];
  const existing = [];
  let needRole = false;
  // Every kept question and topic is read, so an added question never repeats one; only the listed tabs are written.
  // A General-only run has no interview: the posting's store is neither read nor written.
  for (const scope of QA_SCOPES.filter(item => item === 'foundation' || nodeId)) {
    const store = await readStore(userDataPath, scope, nodeId);
    for (const card of store.cards) {
      existing.push(card.question);
      if (scopes.includes(scope) && open(card)) units.push({ id: `${scope}:${card.id}`, scope, cardId: card.id, question: card.question });
    }
    if (scope === 'company') { needRole = scopes.includes('company') && !store.gapQuestionsGeneratedAt; existing.push(...topicsOf(store).map(topic => topic.text)); }
  }
  if (!units.length && !needRole) return { requested: 0, saved: 0, added: 0 };
  const reply = await generate(units.map(({ id, question }) => ({ id, question })), { needRole, existing });
  const gaps = reply instanceof Map ? reply : reply?.gaps;
  const proposed = !(reply instanceof Map) && Array.isArray(reply?.added) ? reply.added : [];
  // Nothing was asked (no career text to judge against): the role's questions are still owed.
  const roleAnswered = needRole && !(reply instanceof Map) && reply?.asked !== false;
  let saved = 0;
  let added = 0;
  for (const scope of scopes) {
    const mine = units.filter(unit => unit.scope === scope && gaps?.get?.(unit.id));
    const addHere = scope === 'company' && roleAnswered;
    if (!mine.length && !addHere) continue;
    await locked(userDataPath, scope, nodeId, async () => {
      const store = await readStore(userDataPath, scope, nodeId);
      let changed = 0;
      for (const unit of mine) {
        const card = store.cards.find(item => item.id === unit.cardId);
        // Checked again inside the lock: an answer written meanwhile is kept.
        if (!card || !open(card) || card.question !== unit.question) continue;
        const fields = gapFields(gaps.get(unit.id));
        if (!fields) continue;
        Object.assign(card, fields);
        changed += 1;
      }
      saved += changed;
      if (addHere && !store.gapQuestionsGeneratedAt) {
        const tombstoned = new Set(store.tombstones);
        const taken = new Set([...store.cards.map(card => normalizeQuestion(card.question)), ...topicsOf(store).map(topic => normalizeQuestion(topic.text))]);
        for (const item of proposed) {
          const question = typeof item?.question === 'string' ? item.question.trim() : '';
          const key = normalizeQuestion(question);
          const fields = gapFields(item);
          if (!key || !text(question, MAX_QUESTION) || tombstoned.has(key) || taken.has(key) || !fields || store.cards.length >= MAX_CARDS) continue;
          taken.add(key);
          store.cards.push({ id: uniqueCardId(store, `gap-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)}`, key), question, ...fields, origin: 'posting', source: null });
          added += 1;
        }
        // Written once per posting, like the topic list, even when the role holds no gap.
        store.gapQuestionsGeneratedAt = new Date().toISOString();
        changed += 1;
      }
      if (changed) await writeStore(userDataPath, scope, nodeId, store);
    });
  }
  return { requested: units.length, saved, added };
}

/** Every saved card, Foundation then Company, each tagged with its scope; the practice call draws its questions from these. */
export async function loadInterviewQaLiveCards({ userDataPath, nodeId }) {
  const [foundation, company] = await Promise.all([readStore(userDataPath, 'foundation', nodeId), readStore(userDataPath, 'company', nodeId)]);
  return [
    ...foundation.cards.map(card => ({ ...card, scope: 'foundation' })),
    ...company.cards.map(card => ({ ...card, scope: 'company' })),
  ];
}
