// What a call is planned from: the interview's brief, cards, topics and question history, or a recall interview's answers.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DEFAULTS } from './callDefaults.js';
import { preparedAnswerText, technicalTopicQuestion } from './planFacts.js';
import { GENERAL_COUNTS_KEY } from './questionHistory.js';
import { recallCompany } from '../recall/interviewer.js';

export const RECALL_UNAVAILABLE = 'Recall practice is not available.';
export function sha256(value) { return createHash('sha256').update(String(value)).digest('hex'); }

export function createPlanLoad({ deps, resolve, userDataPath, fs, warn }) {
  // deps.questionHistory is a ready store ({ counts, record }); otherwise the default one is built once.
  let defaultHistory = null;
  async function questionHistory() {
    if (deps.questionHistory) return deps.questionHistory;
    if (!defaultHistory) {
      const create = await DEFAULTS.questionHistory();
      defaultHistory = create({ filePath: path.join(userDataPath, 'practice-question-history.json'), fs });
    }
    return defaultHistory;
  }

  /** Where this interview's posting counts are filed: its posting when it has one, else the interview. */
  async function postingCountsKey(nodeId) {
    try {
      const storeKey = await resolve('storeKey');
      const key = await storeKey({ userDataPath, nodeId });
      return typeof key === 'string' && key ? key : nodeId;
    } catch { return nodeId; }
  }

  /** The brief (checked against the request), the candidate's name, the application and the ordered cards: what a call and its replay's example answers both start from. */
  async function loadPlanParts(args) {
    const validate = await resolve('validateArgs');
    validate(args);
    const loadBrief = await resolve('loadBrief');
    const brief = await loadBrief({ briefRecordId: args.briefRecordId, userDataPath });
    if (!brief || brief.inputs?.careerSnapshotId !== args.snapshotId
      || brief.inputs?.jobUrlSha256 !== sha256(args.canonicalJobUrl)
      || brief.inputs?.applicationArtifactId !== args.bundleArtifactId
      || brief.inputs?.applicationArtifactDigest !== args.bundleArtifactDigest) throw new Error('Prepare this interview before practicing.');
    const loadCards = await resolve('loadCards');
    const orderCards = await resolve('orderCards');
    // The interviewer has the application in front of them, so they know the candidate's name.
    // A name that cannot be read never stops a call: the interviewer then speaks without one.
    const candidateName = (async () => {
      try {
        const loadName = await resolve('loadCandidateName');
        const name = await loadName({ snapshotId: args.snapshotId, userDataPath });
        return typeof name === 'string' ? name.trim() : '';
      } catch (error) {
        warn(`[PracticeCall] candidate name unavailable: ${error?.code || error?.name || 'error'}`);
        return '';
      }
    })();
    // What the candidate submitted for this job. The interviewers and the planner read it; a
    // failure never stops a call and is logged without any of its contents.
    const application = (async () => {
      let loaded = { resume: '', coverLetter: '' };
      try {
        const loadApplication = await resolve('loadApplication');
        const read = await loadApplication({ artifactId: brief.inputs.applicationArtifactId, userDataPath });
        if (!read || typeof read !== 'object') throw new Error('no application text');
        loaded = { resume: typeof read.resume === 'string' ? read.resume : '', coverLetter: typeof read.coverLetter === 'string' ? read.coverLetter : '' };
      } catch (error) {
        warn(`[PracticeCall] application text unavailable: ${error?.code || error?.name || 'error'}`);
      }
      if (loaded.resume.trim() || loaded.coverLetter.trim()) return loaded;
      // No application (a typed job): the interviewers get the career documents this session
      // imported instead, in the resume slot and flagged so the prompts word it truthfully. A
      // failure to read them reads as no documents.
      try {
        const loadCareer = await resolve('loadCareerDocuments');
        const text = await loadCareer({ snapshotId: args.snapshotId, userDataPath });
        if (typeof text === 'string' && text.trim()) return { resume: text, coverLetter: '', source: 'career-documents' };
      } catch (error) {
        warn(`[PracticeCall] career documents unavailable: ${error?.code || error?.name || 'error'}`);
      }
      return loaded;
    })();
    const cards = await loadCards({ userDataPath, nodeId: args.nodeId });
    return { brief, candidateName: await candidateName, application: await application, cards: orderCards(cards) };
  }

  /**
   * A recall interview (electron/recall/): the person's own saved answers, with no job or prepared brief.
   * `deps.recall` ({ load, finish, overrule, reviewText, draftText }) is off unless the app passes it in.
   */
  async function loadRecallPlan(recall) {
    if (typeof deps.recall?.load !== 'function') throw new Error(RECALL_UNAVAILABLE);
    const items = await deps.recall.load(recall);
    const company = recallCompany(items, deps.random);
    return {
      recall: { items, company }, brief: { role: { title: '', company: company.name } }, countsKey: null, candidateName: '',
      plan: items.map(item => ({ id: item.cardId, question: item.asked, answer: item.answer, timesAsked: 0, scope: 'foundation' })),
    };
  }

  async function loadPlan(args) {
    if (args.recall !== undefined) return loadRecallPlan(args.recall);
    const { brief, candidateName, application, cards: ordered } = await loadPlanParts(args);
    if (!ordered.length) throw new Error('No prepared questions yet. Run Prepare on this interview first.');
    // Technical topics of this posting: subjects, not questions. The interviewer makes up its own
    // question on a topic each call, so a topic joins the pool as an entry with no prepared answer.
    let topics = [];
    try {
      const loadTopics = await resolve('loadTopics');
      const read = await loadTopics({ userDataPath, nodeId: args.nodeId });
      if (Array.isArray(read)) topics = read.filter(topic => topic && typeof topic.id === 'string' && typeof topic.text === 'string' && topic.text.trim());
    } catch (error) {
      warn(`[PracticeCall] technical topics unavailable: ${error?.message || error}`);
    }
    // How often each pool entry was asked on earlier calls; a failure reads as none. General
    // questions are counted across every job, the rest per posting.
    const countsKey = await postingCountsKey(args.nodeId);
    let counts = {}; let generalCounts = {};
    // What those calls asked under a topic and the planner's own questions; a history without them reads as none.
    let askedNotes = {}; let earlierOwnQuestions = [];
    try {
      const history = await questionHistory();
      const [own, general] = await Promise.all([history.counts(countsKey), history.counts(GENERAL_COUNTS_KEY)]);
      if (own && typeof own === 'object') counts = own;
      if (general && typeof general === 'object') generalCounts = general;
      if (typeof history.notes === 'function') {
        const notes = await history.notes(countsKey);
        if (notes?.asked && typeof notes.asked === 'object') askedNotes = notes.asked;
        if (Array.isArray(notes?.own)) earlierOwnQuestions = notes.own.filter(item => typeof item === 'string' && item.trim());
      }
    } catch (error) {
      warn(`[PracticeCall] question history unavailable: ${error?.message || error}`);
    }
    const notesOf = id => (Array.isArray(askedNotes[id]) ? askedNotes[id].filter(item => typeof item === 'string' && item.trim()) : []);
    const timesAskedOf = (id, scope) => { const n = Number((scope === 'foundation' ? generalCounts : counts)[id]); return Number.isInteger(n) && n > 0 ? n : 0; };
    return {
      brief,
      plan: [
        ...ordered.map(card => ({ id: card.id, question: card.question, answer: preparedAnswerText(card), timesAsked: timesAskedOf(card.id, card.scope), scope: card.scope === 'foundation' ? 'foundation' : 'company' })),
        ...topics.map(topic => ({ id: topic.id, question: technicalTopicQuestion(topic.text), answer: '', timesAsked: timesAskedOf(topic.id, 'company'), scope: 'company', topic: true, notes: notesOf(topic.id) })),
      ],
      countsKey,
      earlierOwnQuestions,
      candidateName,
      application,
    };
  }

  return { questionHistory, postingCountsKey, loadPlanParts, loadPlan };
}
