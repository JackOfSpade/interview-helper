// Pure state helpers for the standalone Interview Helper's list of interviews.
// One interview carries the same fields an Interview Helper node carried.

import { INTERVIEW_RUN_ID_RE } from '../utils/interviewRunIdGrammar.js';
import { sourcesLabel } from './rehearsalModel.js';

/** `selectedId` value that shows the General Q&A page instead of an interview. */
export const GENERAL_QA_VIEW = 'general-qa';

export function emptyInterviewData() {
  return {
    interviewHelperSourceNodeId: null,
    interviewHelperSourceSnapshotId: null,
    interviewHelperCareerMode: null,
    interviewHelperCareerGeneration: null,
    interviewHelperCareerCompilation: null,
    interviewHelperCareerSnapshotId: null,
    interviewHelperCareerFingerprint: null,
    interviewHelperCareerFilenames: [],
    interviewHelperJobUrl: null,
    interviewHelperApplicationBundle: null,
    interviewHelperTypedJob: null,
    interviewHelperTypedJobKind: null,
    interviewHelperTypedJobNotes: null,
    interviewHelperTypedJobGenerate: false,
    interviewHelperPreparation: null,
    interviewHelperPreparationRecordId: null,
    interviewHelperPreparationInputBinding: null,
    interviewHelperPreparationInputDigest: null,
    interviewHelperPreparationRunId: null,
  };
}

export const REHEARSAL_KIND = 'rehearsal';
/** True for an entry that is a rehearsal of saved answers, not an interview. */
export const isRehearsal = session => session?.kind === REHEARSAL_KIND;

/** What the list shows: a name the user typed, else the chosen application or the sets a rehearsal asks from, else a placeholder. `sessions`: the whole list, which names a rehearsal's sets. */
export function interviewTitle(session, sessions = []) {
  const typed = typeof session?.title === 'string' ? session.title.trim() : '';
  if (typed) return typed;
  if (isRehearsal(session)) return sourcesLabel(session.data?.rehearsalSources, sessions, interviewTitle) || 'New rehearsal';
  const label = session?.data?.interviewHelperApplicationBundle?.label;
  return typeof label === 'string' && label.trim() ? label.trim() : 'New interview';
}

export function addInterview(state, { id, now = Date.now(), data = null, title = '' }) {
  if (state.sessions.some(session => session.id === id)) return state;
  const session = { id, title, createdAt: now, data: { ...emptyInterviewData(), ...(data || {}) } };
  return { ...state, sessions: [...state.sessions, session], selectedId: id };
}

export function addRehearsal(state, { id, now = Date.now() }) {
  if (state.sessions.some(session => session.id === id)) return state;
  const session = { id, kind: REHEARSAL_KIND, title: '', createdAt: now, data: { rehearsalPicks: [], rehearsalSources: [] } };
  return { ...state, sessions: [...state.sessions, session], selectedId: id };
}

export function patchInterview(state, id, patch) {
  let changed = false;
  const sessions = state.sessions.map((session) => {
    if (session.id !== id) return session;
    changed = true;
    return { ...session, data: { ...session.data, ...patch } };
  });
  return changed ? { ...state, sessions } : state;
}

export function renameInterview(state, id, title) {
  return { ...state, sessions: state.sessions.map(session => (session.id === id ? { ...session, title: String(title || '').slice(0, 200) } : session)) };
}

export function removeInterview(state, id) {
  const sessions = state.sessions.filter(session => session.id !== id);
  if (sessions.length === state.sessions.length) return state;
  return { ...state, sessions, selectedId: state.selectedId === id ? (sessions[0]?.id || null) : state.selectedId };
}

export const RUN_ID_RE = INTERVIEW_RUN_ID_RE;

const SHA_256_HEX_RE = /^[a-f0-9]{64}$/u;

/** The approved career data of one interview, or null when it has none the General set may use. */
function usableCareer(session) {
  const data = session?.data;
  const compilation = data?.interviewHelperCareerCompilation;
  const id = data?.interviewHelperCareerSnapshotId;
  if (data?.interviewHelperCareerMode !== 'import' || compilation?.status !== 'approved') return null;
  if (typeof id !== 'string' || !SHA_256_HEX_RE.test(id) || compilation.careerSnapshotId !== id) return null;
  return { snapshotId: id, filenames: Array.isArray(data.interviewHelperCareerFilenames) ? data.interviewHelperCareerFilenames.filter(name => typeof name === 'string') : [] };
}

/** Choices for Generate: the section's own files first, then each interview's usable data, newest interview first. */
export function careerChoices(sessions, generalCareer, titleOf) {
  const choices = []; const seen = new Set();
  const add = (snapshotId, filenames, origin) => {
    if (seen.has(snapshotId)) return;
    seen.add(snapshotId);
    choices.push({ snapshotId, label: `${filenames.length ? filenames.join(', ') : 'Career data'} · ${origin}` });
  };
  if (generalCareer && SHA_256_HEX_RE.test(generalCareer.snapshotId || '')) add(generalCareer.snapshotId, generalCareer.filenames || [], 'chosen here');
  const newestFirst = [...(Array.isArray(sessions) ? sessions : [])].map((session, index) => ({ session, index }))
    .sort((left, right) => (Number(right.session.createdAt) || 0) - (Number(left.session.createdAt) || 0) || right.index - left.index);
  for (const { session } of newestFirst) {
    const career = usableCareer(session);
    if (career) add(career.snapshotId, career.filenames, `from ${titleOf(session)}`);
  }
  return choices;
}
