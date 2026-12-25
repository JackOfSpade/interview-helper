/** Pure helpers of the rehearsal page: what a set and a question are called, and where each answer stands. */
export const GENERAL_SET = 'general';
const DEFAULT_TITLE = 'New interview';

/** A set's name: General Q&A, or the interview it belongs to as the sidebar names it. */
export function setTitle(set, sessions, titleOf) {
  if (set.id === GENERAL_SET) return 'General Q&A';
  const names = sessions.filter(session => set.nodeIds.includes(session.id)).map(session => titleOf(session)).filter(name => name !== DEFAULT_TITLE);
  return names[0] || set.company || 'Interview';
}

/** The sets the picked questions are in, as a rehearsal keeps them to be named by. */
export const sourcesOf = (picks, sets) => sets.filter(set => set.questions.some(question => picks.includes(question.id))).map(({ id, nodeIds, company }) => ({ id, nodeIds, company }));

/** The name a rehearsal gets from what it asks, with each interview called what it is called now. A deleted one is left out. */
export function sourcesLabel(sources, sessions, titleOf) {
  const there = (Array.isArray(sources) ? sources : []).filter(source => source.id === GENERAL_SET || source.nodeIds?.some(id => sessions.some(session => session.id === id)));
  return [...new Set(there.map(source => setTitle(source, sessions, titleOf)))].join(' + ');
}

/** A picked question as it is kept: with what it asked and which answer it had, to tell when another card has come under its id. */
export const pickOf = ({ id, question, answerKey }) => ({ id, question, answerKey });

/** The kept picks that are still there. One of question and answer may have been edited; when both changed it is another card. */
export const livePicks = (picks, known) => (Array.isArray(picks) ? picks : []).filter((pick) => {
  const now = known.get(pick?.id);
  return !!now && (now.question === pick.question || (!!pick.answerKey && now.answerKey === pick.answerKey));
}).map(pick => pick.id);

/** Where one answer stands, in a word or two. */
export function standing({ level, due, ready, dueNow }) {
  if (dueNow) return 'Due';
  if (ready) return 'Ready';
  if (!level || !due) return 'To learn';
  const [year, month, day] = due.split('-').map(Number);
  return `Back ${new Date(year, month - 1, day).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

/** What a set's heading says beside its name. */
export function setLine(set, picks) {
  const { questions } = set;
  const picked = questions.filter(question => picks.includes(question.id)).length;
  const due = questions.filter(question => question.dueNow).length;
  const ready = questions.filter(question => question.ready).length;
  return [picked ? `${picked} picked` : '', `${questions.length} question${questions.length === 1 ? '' : 's'}`, due ? `${due} due` : '', ready ? `${ready} ready` : ''].filter(Boolean).join(' · ');
}
