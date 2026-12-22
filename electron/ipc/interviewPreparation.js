/**
 * The Prepare and Q&A IPC handlers.
 *
 * A bundle is captured once into a content-addressed local artifact
 * (interviewPreparationBundle.js). Research and the brief never receive a
 * career profile (interviewBriefResearch.js). A separate third step receives
 * only approved evidence, and seals candidate answers outside the brief
 * (interviewPreparedAnswers.js). Neither artifact can amend career data.
 */
import fs from 'node:fs';
import path from 'node:path';
import electronPkg from 'electron';
import { handleSafe } from './ipcUtils.js';
import { loadInterviewHelperCareerSnapshot } from './interviewHelper.js';
import { INTERVIEW_ANSWER_MIN_CARDS } from './interviewAnswerBank.js';
import { cardKind } from './interviewCardKinds.js';
import { applicationFolderJobUrl, createApplicationFolderRegistry, listApplicationFolders } from './interviewApplicationFolders.js';
import { standaloneClaudeActivity } from './claudeTaskActivity.js';
import { createInterviewClaudeTransport } from './interviewClaudeTransport.js';
import { mapInterviewDisclosures } from './interviewQaDisclosures.js';
import { readSavedListingSummary, saveListingSummary, summarizeListing } from './interviewListingSummary.js';
import { planInterviewPracticeOrder } from './interviewQaPractice.js';
import { configureInterviewPracticeRegistry, getInterviewPracticeRegistry } from './interviewPracticeRegistry.js';
import { generateInterviewApproaches } from './interviewAnswerApproach.js';
import { generateInterviewGapAnswers } from './interviewAnswerGap.js';
import {
  addInterviewQaCard,
  addInterviewQaTopic,
  bindInterviewQaPosting,
  clearInterviewQaCards,
  clearInterviewQaTopics,
  deleteInterviewQaTopic,
  fillInterviewQaTopics,
  interviewQaPostingKey,
  interviewQaStoreKey,
  deleteInterviewQaCard,
  emptyInterviewQaScopes,
  fillInterviewQaApproaches,
  fillInterviewQaFromPreparation,
  fillInterviewQaGaps,
  fillInterviewQaGeneral,
  interviewQaSetOf,
  loadInterviewGeneralQa,
  loadInterviewQa,
  saveInterviewPractice,
  saveInterviewQaCard,
  makeInterviewQaKeyPoints,
  moveInterviewQaCard,
  undoClearInterviewQaCards,
  undoClearInterviewQaTopics,
  rewriteInterviewQaAnswer,
  undoInterviewQa,
  redoInterviewQa,
} from './interviewQaStore.js';
import { generateInterviewAnswerRewrite } from './interviewAnswerRewrite.js';
import { generateInterviewKeyPoints } from './interviewKeyPoints.js';
import { generateInterviewTopics } from './interviewQaTopics.js';
import { createQuestionHistory, GENERAL_COUNTS_KEY } from '../practiceCall/questionHistory.js';
import { ID_RE, sha256, throwIfAborted, stable, normalizeInterviewPreparationJobUrlOrNull, privateStoreRoot } from './interviewPreparationCommon.js';
import {
  unansweredUnits,
  captureInterviewPreparationBundle,
  publishTypedJobBundle,
  loadPrivateInterviewPreparationBundle,
  loadInterviewPreparationBundle,
} from './interviewPreparationBundle.js';
import {
  isPublishedInterviewBrief,
  interviewPreparedBriefRecordId,
  loadInterviewPreparedBrief,
  publishInterviewPreparedBrief,
} from './interviewPreparedBrief.js';
import {
  validateFolderListArgs,
  validateFolderSelectArgs,
  validateTypedJobArgs,
  validateInterviewPrepareCancelArgs,
  validateTypedJobCancelArgs,
  validateQaLoadArgs,
  validateQaTopicAddArgs,
  validateQaTopicDeleteArgs,
  validateQaCardArgs,
  validateQaDeleteArgs,
  validateQaKeyPointsArgs,
  validateQaClearCardsArgs,
  validateGeneralQaEmptyArgs,
  validateGeneralQaCardArgs,
  validateGeneralQaDeleteArgs,
  validateGeneralQaMoveArgs,
  validateQaRewriteArgs,
  validateGeneralQaRewriteArgs,
  validateGeneralQaGenerateArgs,
  validateGeneralQaCancelArgs,
  validateQaClearTopicsArgs,
  validateInterviewPreparationLoadArgs,
  validateInterviewPreparedBriefLoadArgs,
  validateInterviewPrepareArgs,
} from './interviewPreparationArgs.js';
import { buildInterviewBrief } from './interviewBriefResearch.js';
import {
  buildInterviewPreparedAnswers,
  buildInterviewGeneralAnswers,
  loadInterviewPreparedAnswerBank,
  publishInterviewPreparedAnswers,
} from './interviewPreparedAnswers.js';

export { normalizeInterviewPreparationJobUrl } from './interviewPreparationCommon.js';
export {
  captureInterviewPreparationBundle,
  publishTypedJobBundle,
  loadInterviewApplicationText,
  loadInterviewListingText,
  loadInterviewPreparationBundle,
} from './interviewPreparationBundle.js';
export {
  isPublishedInterviewBrief,
  interviewPreparedBriefRecordId,
  loadInterviewPreparedBrief,
  publishInterviewPreparedBrief,
} from './interviewPreparedBrief.js';
export {
  validateTypedJobArgs,
  validateInterviewPrepareCancelArgs,
  validateTypedJobCancelArgs,
  validateGeneralQaGenerateArgs,
  validateGeneralQaCancelArgs,
  validateInterviewPreparationLoadArgs,
  validateInterviewPreparedBriefLoadArgs,
  validateInterviewBriefRequestArgs,
  validateInterviewPrepareArgs,
} from './interviewPreparationArgs.js';
export { INTERVIEW_EXACT_COPY_SUFFIX, validateInterviewBriefAssessment, buildInterviewBrief, validateGroundedResearchText } from './interviewBriefResearch.js';
export {
  buildInterviewPreparedAnswers,
  buildInterviewGeneralAnswers,
  loadInterviewPreparedAnswerBank,
  publishInterviewPreparedAnswers,
} from './interviewPreparedAnswers.js';


const { app } = electronPkg;

// The page reader a typed link or found posting is read with: a plain HTTPS
// fetch, then a rendered page, then the Parallel page reader. Loaded on first
// use so the browser and fetch modules stay out of every other code path.
async function defaultTypedReadPage(typed) {
  // A plain fetch first, then the Parallel reader for a page that needs a browser to render.
  const [{ fetchOfficialPosting }, { parallelExtract, readParallelKey }] = await Promise.all([
    import('./officialPostingFetch.js'), import('./parallelSearch.js'),
  ]);
  return typed.composeReadPage({
    fetchPage: (url, { signal } = {}) => fetchOfficialPosting(url, { signal }),
    readerPage: async (url, { signal } = {}) => ({ text: await parallelExtract({ url, key: await readParallelKey(), signal }) }),
  });
}
async function defaultPreparePractice({ userDataPath, nodeId, questions, opening, company, callText, signal }) {
  const ordered = await planInterviewPracticeOrder({ questions, opening, company, callText, signal });
  throwIfAborted(signal);
  if (!ordered.length) return null;
  return saveInterviewPractice({ userDataPath, nodeId, practice: { order: ordered } });
}
const interviewActivityKey = runId => `interview:${runId}`;
// A failure code is a fixed upper-case identifier (CLAUDE_SAFEGUARD_BLOCKED, PARALLEL_SEARCH_EXHAUSTED, ...), never text.
const PREPARE_FAILURE_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/u;
/** Register intake, sealed research and separately sealed prepared answers. */
export function registerInterviewPreparationHandlers({ appInstance = app, registerHandler = handleSafe, captureBundle = captureInterviewPreparationBundle, loadBundle = loadInterviewPreparationBundle, buildBrief = buildInterviewBrief, publishBrief = publishInterviewPreparedBrief,
  buildAnswers = buildInterviewPreparedAnswers, publishAnswers = publishInterviewPreparedAnswers, loadAnswers = loadInterviewPreparedAnswerBank,
  aiTransport = createInterviewClaudeTransport(), mapDisclosures = mapInterviewDisclosures, fillQa = fillInterviewQaFromPreparation,
  preparePractice = defaultPreparePractice,
  // Reads the saved General and posting cards (files only).
  loadStoredQa = loadInterviewQa,
  fillApproaches = fillInterviewQaApproaches,
  fillGaps = fillInterviewQaGaps,
  // Regenerate one answer: the career data, and the listing of a job's card (files only).
  loadCareer = loadInterviewHelperCareerSnapshot,
  loadListing = loadPrivateInterviewPreparationBundle,
  // General Q&A (career data only): the writer, the store write and the read of its set. Unit suites pass fakes.
  buildGeneralAnswers = buildInterviewGeneralAnswers,
  fillGeneral = fillInterviewQaGeneral,
  loadGeneral = loadInterviewGeneralQa,
  // Which Q&A tabs hold no cards: the only ones a Prepare writes. It reads files only.
  emptyQaScopes = emptyInterviewQaScopes,
  // Told after a Prepare wrote Q&A, so a window showing another interview reloads the shared sets.
  onQaChanged = null,
  practiceRegistry = null,
  resolveAppliedJobsRoot = null,
  typedJob = null,
  readTypedPage = null,
  fillTopics = fillInterviewQaTopics,
  writeTopics = generateInterviewTopics,
  questionCounts = null,
  publishTypedBundle = publishTypedJobBundle,
  summarizeJobListing = summarizeListing,
  logWarning = message => console.warn(message) } = {}) {
  if (!appInstance || typeof appInstance.getPath !== 'function' || typeof registerHandler !== 'function') throw new TypeError('Interview preparation IPC registration is unavailable.');
  // Searchable Applied Jobs list: tokens only; a selection resolves inside main
  // to a folder this process enumerated, then captures that bundle.
  const folderRegistry = createApplicationFolderRegistry();
  registerHandler('list-interview-application-folders', async (_event, args) => {
    validateFolderListArgs(args);
    return listApplicationFolders({ nodeId: args.nodeId, registry: folderRegistry, appliedJobsFolder: await resolveAppliedJobsRoot?.() });
  }, { validateArgs: validateFolderListArgs });
  registerHandler('select-interview-application-folder', async (_event, args, signal) => {
    validateFolderSelectArgs(args); throwIfAborted(signal);
    const directory = folderRegistry.resolve(args.nodeId, args.token);
    if (!directory) throw new Error('That application is no longer listed. Reopen the list and choose it again.');
    try {
      const bundle = await captureBundle({ directory, userDataPath: appInstance.getPath('userData'), signal });
      throwIfAborted(signal);
      const jobUrl = normalizeInterviewPreparationJobUrlOrNull(await applicationFolderJobUrl(directory));
      return { bundle, jobUrl };
    } catch (error) { if (signal?.aborted) throw error; throw new Error('The selected application could not be read safely.'); }
  }, { validateArgs: validateFolderSelectArgs });
  const typedJobRuns = new Map();
  // A typed job (a link, or a company and role): resolved by AI in this process
  // with the Interview Helper's Claude transport, then stored as a private
  // artifact of the same shape as a captured bundle.
  registerHandler('resolve-interview-typed-job', async (_event, args, outer) => {
    validateTypedJobArgs(args); throwIfAborted(outer);
    const typedRunKey = `${args.nodeId}:${args.runId || ''}`;
    const typedActivityKey = `interview-typed:${args.runId || args.nodeId}`;
    // The person's own Cancel. It is separate from the handler's signal, which
    // ends every task of this session (a preparation included).
    const cancel = new AbortController();
    typedJobRuns.get(typedRunKey)?.abort();
    typedJobRuns.set(typedRunKey, cancel);
    const signal = outer ? AbortSignal.any([outer, cancel.signal]) : cancel.signal;
    const onStatus = message => standaloneClaudeActivity.stage(typedActivityKey, message, { nodeId: args.nodeId });
    try {
      const userDataPath = appInstance.getPath('userData');
      const typed = typedJob || await import('./interviewTypedJob.js');
      const raw = aiTransport.withActivity?.(typedActivityKey, args.nodeId, { stepNotes: false }) || aiTransport;
      // The resolver passes one object; the transport takes (prompt, options).
      // Stages that return JSON go through callText, research returns prose.
      const callText = ({ prompt, claudeStage, task, schema, signal: callSignal } = {}) => {
        const options = { signal: callSignal || signal, task: task || claudeStage, claudeStage, ...(schema ? { responseSchema: schema } : {}) };
        return claudeStage === 'typed-job-research' || (claudeStage === 'typed-job-listing' && !schema) ? raw.callRaw(prompt, options) : raw.callText(prompt, options);
      };
      const readPage = readTypedPage || await defaultTypedReadPage(typed);
      const result = await typed.resolveTypedJob({ text: args.text, callText, readPage, signal, onStatus, logger: { warn: logWarning }, generate: args.generate === true });
      throwIfAborted(signal);
      onStatus('Saving the job');
      const { bundle, jobUrl } = await publishTypedBundle({ result, userDataPath, signal });
      // Cancelled as the last step finished: the job was not asked for any more.
      if (cancel.signal.aborted && !outer?.aborted) return { cancelled: true };
      return { bundle, jobUrl, kind: result.kind, notes: Array.isArray(result.notes) ? result.notes.filter(note => typeof note === 'string').slice(0, 8) : [] };
    } catch (error) {
      if (outer?.aborted) throw error;
      // Cancel is an answer, not a failure: nothing is stored and nothing is reported.
      if (cancel.signal.aborted) return { cancelled: true };
      // The resolver's own failures carry a message for the person; anything
      // else is reported generically and never echoes internals.
      if (typeof error?.code === 'string' && error.code.startsWith('typed-job-') && typeof error.userMessage === 'string' && error.userMessage) throw new Error(error.userMessage);
      throw new Error('That job could not be set up. Check the link, or the company and role, and try again.');
    } finally {
      // A newer run for the same key owns the activity entry now; only the
      // current run may clear it, or it would wipe the newer run's status.
      const current = typedJobRuns.get(typedRunKey);
      if (current === cancel) typedJobRuns.delete(typedRunKey);
      // No newer run left means no one else will clear a late status this run set.
      if (!current || current === cancel) standaloneClaudeActivity.remove(typedActivityKey);
    }
  }, { validateArgs: validateTypedJobArgs });
  // Cancel one typed-job run. A run that already ended is simply not there.
  registerHandler('cancel-interview-typed-job', async (_event, args) => {
    validateTypedJobCancelArgs(args);
    const run = typedJobRuns.get(`${args.nodeId}:${args.runId}`);
    run?.abort();
    return { cancelled: Boolean(run) };
  }, { validateArgs: validateTypedJobCancelArgs });
  // A short summary of the selected job's listing, written once per listing and then read from disk.
  // Two windows asking for the same listing at once share one AI call.
  const listingSummaryRuns = new Map();
  registerHandler('summarize-interview-listing', async (_event, args, signal) => {
    validateInterviewPreparationLoadArgs(args); throwIfAborted(signal);
    const userDataPath = appInstance.getPath('userData');
    const bundle = await loadPrivateInterviewPreparationBundle({ artifactId: args.artifactId, userDataPath });
    const listingText = typeof bundle?.listingText === 'string' ? bundle.listingText : '';
    if (!listingText.trim()) return { summary: null };
    const saved = await readSavedListingSummary({ userDataPath, artifactId: args.artifactId, listingText });
    if (saved) return { summary: saved };
    let run = listingSummaryRuns.get(args.artifactId);
    // A run stops with the window that began it, so one already stopping is no use to a later caller.
    if (!run || run.signal?.aborted) {
      const started = { signal, promise: null };
      started.promise = (async () => {
        const summary = await summarizeJobListing({ job: bundle.job, listingText, callText: (prompt, options) => aiTransport.callText(prompt, options), signal });
        try { await saveListingSummary({ userDataPath, artifactId: args.artifactId, listingText, summary }); } catch (error) { logWarning(`[Interview] listing summary not saved: ${String(error?.message || error).slice(0, 200)}`); }
        return summary;
      })().finally(() => { if (listingSummaryRuns.get(args.artifactId) === started) listingSummaryRuns.delete(args.artifactId); });
      run = started;
      listingSummaryRuns.set(args.artifactId, run);
    }
    try { return { summary: await run.promise }; } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error('The listing summary could not be written. Try again.');
    }
  }, { validateArgs: validateInterviewPreparationLoadArgs });
  registerHandler('load-interview-preparation-bundle', async (_event, args) => {
    validateInterviewPreparationLoadArgs(args); const bundle = await loadBundle({ artifactId: args.artifactId, userDataPath: appInstance.getPath('userData') });
    return { bundle };
  }, { validateArgs: validateInterviewPreparationLoadArgs });
  registerHandler('load-interview-prepared-brief', async (_event, args) => {
    validateInterviewPreparedBriefLoadArgs(args);
    const brief = await loadInterviewPreparedBrief({ briefRecordId: args.briefRecordId, userDataPath: appInstance.getPath('userData') });
    if (!brief || brief.inputs.careerSnapshotId !== args.snapshotId
      || brief.inputs.jobUrlSha256 !== sha256(args.canonicalJobUrl)
      || brief.inputs.applicationArtifactId !== args.bundleArtifactId
      || brief.inputs.applicationArtifactDigest !== args.bundleArtifactDigest) return { brief: null };
    const bank = await loadAnswers({ brief, briefRecordId: args.briefRecordId, userDataPath: appInstance.getPath('userData') });
    return { brief, answerBankAvailable: !!bank, answerCardCount: bank?.cards.length || 0 };
  }, { validateArgs: validateInterviewPreparedBriefLoadArgs });
  let countsStore = null;
  const practiceCounts = () => (countsStore ||= questionCounts || createQuestionHistory({ filePath: path.join(appInstance.getPath('userData'), 'practice-question-history.json') }));
  // An interview shares its posting's Q&A: the company, the posting link and the role title name the set.
  const bindPosting = async ({ nodeId, canonicalJobUrl, bundleArtifactId }) => {
    if (!canonicalJobUrl || !bundleArtifactId) return;
    try {
      const bundle = await loadBundle({ artifactId: bundleArtifactId, userDataPath: appInstance.getPath('userData') });
      // No readable application: binding now would file the set under a key the loaded application would not produce.
      if (!bundle?.job) return;
      const postingKey = interviewQaPostingKey({ company: bundle?.job?.company, title: bundle?.job?.title, jobUrl: canonicalJobUrl });
      const bound = postingKey ? await bindInterviewQaPosting({ userDataPath: appInstance.getPath('userData'), nodeId, postingKey }) : false;
      if (bound?.adopted) await practiceCounts().adopt?.(nodeId, bound.storeKey);
    } catch (error) { logWarning(`[Interview Q&A] posting could not be bound: ${String(error?.message || error).slice(0, 200)}`); }
  };
  // How many practice calls asked each question or topic. General questions are counted across every job.
  const withPracticeCounts = async (nodeId, qa) => {
    let general = {}; let own = {};
    try {
      const userDataPath = appInstance.getPath('userData');
      const store = practiceCounts();
      [general, own] = await Promise.all([store.counts(GENERAL_COUNTS_KEY), store.counts(await interviewQaStoreKey({ userDataPath, nodeId }))]);
    } catch { /* counts are a convenience: an unreadable file reads as never practised */ }
    const count = (counts, id) => { const n = Number(counts?.[id]); return Number.isInteger(n) && n > 0 ? n : 0; };
    return {
      foundation: { ...qa.foundation, cards: qa.foundation.cards.map(card => ({ ...card, practiced: count(general, card.id) })) },
      company: { ...qa.company, cards: qa.company.cards.map(card => ({ ...card, practiced: count(own, card.id) })),
        topics: (qa.company.topics || []).map(topic => ({ ...topic, practiced: count(own, topic.id) })) },
    };
  };
  registerHandler('load-interview-qa', async (_event, args) => {
    validateQaLoadArgs(args);
    await bindPosting(args);
    return withPracticeCounts(args.nodeId, await loadInterviewQa({ userDataPath: appInstance.getPath('userData'), nodeId: args.nodeId }));
  }, { validateArgs: validateQaLoadArgs });
  const topicsReply = async (nodeId, section) => ({ ...section, topics: (await withPracticeCounts(nodeId, { foundation: { cards: [] }, company: { ...section, cards: [] } })).company.topics });
  registerHandler('add-interview-qa-topic', async (_event, args) => {
    validateQaTopicAddArgs(args);
    return topicsReply(args.nodeId, await addInterviewQaTopic({ userDataPath: appInstance.getPath('userData'), nodeId: args.nodeId, text: args.text }));
  }, { validateArgs: validateQaTopicAddArgs });
  registerHandler('delete-interview-qa-topic', async (_event, args) => {
    validateQaTopicDeleteArgs(args);
    return topicsReply(args.nodeId, await deleteInterviewQaTopic({ userDataPath: appInstance.getPath('userData'), nodeId: args.nodeId, topicId: args.topicId }));
  }, { validateArgs: validateQaTopicDeleteArgs });
  registerHandler('save-interview-qa-card', async (_event, args) => {
    validateQaCardArgs(args, true);
    return saveInterviewQaCard({ userDataPath: appInstance.getPath('userData'), nodeId: args.nodeId, scope: args.scope, card: args.card });
  }, { validateArgs: args => validateQaCardArgs(args, true) });
  // Key points: one AI call on the card's current answer; the activity entry is removed when it ends.
  let keyPointsRuns = 0;
  const keyPointsFor = async ({ nodeId, scope, cardId }) => {
    const activityKey = `interview-key-points:${Date.now().toString(36)}-${(keyPointsRuns += 1)}`;
    try {
      const { callText } = aiTransport.withActivity?.(activityKey, nodeId) || aiTransport;
      return await makeInterviewQaKeyPoints({ userDataPath: appInstance.getPath('userData'), nodeId, scope, cardId,
        generate: ({ question, answer }) => generateInterviewKeyPoints({ question, answer, callText }) });
    } finally { standaloneClaudeActivity.remove(activityKey); }
  };
  registerHandler('make-interview-qa-key-points', async (_event, args) => {
    validateQaKeyPointsArgs(args);
    return keyPointsFor(args);
  }, { validateArgs: validateQaKeyPointsArgs });
  // One answer written again: one AI call, from the career data and, for a job's card, its listing.
  let rewriteRuns = 0;
  const rewriteAnswer = async ({ nodeId, scope, cardId, snapshotId, bundleArtifactId = null }) => {
    const userDataPath = appInstance.getPath('userData');
    const activityKey = `interview-answer-rewrite:${Date.now().toString(36)}-${(rewriteRuns += 1)}`;
    const snapshot = await loadCareer({ snapshotId, userDataPath });
    if (!snapshot) throw new Error('The career data for this answer is unavailable.');
    const bundle = bundleArtifactId ? await loadListing({ artifactId: bundleArtifactId, userDataPath }).catch(() => null) : null;
    try {
      const { callText } = aiTransport.withActivity?.(activityKey, nodeId) || aiTransport;
      return await rewriteInterviewQaAnswer({ userDataPath, nodeId, scope, cardId,
        generate: ({ question, answer, company, passedOn, siblings }) => generateInterviewAnswerRewrite({ question, answer, snapshot, callText, passedOn, siblings,
          company: scope === 'company' ? company : '', listingText: scope === 'company' ? bundle?.listingText || '' : '' }) });
    } finally { standaloneClaudeActivity.remove(activityKey); }
  };
  registerHandler('rewrite-interview-qa-answer', async (_event, args) => {
    validateQaRewriteArgs(args);
    return rewriteAnswer(args);
  }, { validateArgs: validateQaRewriteArgs });
  registerHandler('add-interview-qa-card', async (_event, args) => {
    validateQaCardArgs(args, false);
    return addInterviewQaCard({ userDataPath: appInstance.getPath('userData'), nodeId: args.nodeId, scope: args.scope, card: args.card });
  }, { validateArgs: args => validateQaCardArgs(args, false) });
  // ---------------------------------------------------------- practice --
  // The registry backs the in-app practice call (electron/practiceCall/**).
  // electron/interviewApp/main.js reads it back through
  // getInterviewPracticeRegistry().
  if (!practiceRegistry && !getInterviewPracticeRegistry()) configureInterviewPracticeRegistry({ userDataPath: appInstance.getPath('userData') });
  registerHandler('delete-interview-qa-card', async (_event, args) => {
    validateQaDeleteArgs(args);
    return deleteInterviewQaCard({ userDataPath: appInstance.getPath('userData'), nodeId: args.nodeId, scope: args.scope, cardId: args.cardId });
  }, { validateArgs: validateQaDeleteArgs });
  registerHandler('clear-interview-qa-cards', async (_event, args) => {
    validateQaClearCardsArgs(args);
    return clearInterviewQaCards({ userDataPath: appInstance.getPath('userData'), nodeId: args.nodeId, scope: args.scope });
  }, { validateArgs: validateQaClearCardsArgs });
  registerHandler('clear-interview-qa-topics', async (_event, args) => {
    validateQaClearTopicsArgs(args);
    return topicsReply(args.nodeId, await clearInterviewQaTopics({ userDataPath: appInstance.getPath('userData'), nodeId: args.nodeId }));
  }, { validateArgs: validateQaClearTopicsArgs });
  registerHandler('undo-clear-interview-qa-cards', async (_event, args) => {
    validateQaClearCardsArgs(args);
    return undoClearInterviewQaCards({ userDataPath: appInstance.getPath('userData'), nodeId: args.nodeId, scope: args.scope });
  }, { validateArgs: validateQaClearCardsArgs });
  registerHandler('undo-interview-qa', async (_event, args) => {
    validateQaClearCardsArgs(args);
    return undoInterviewQa({ userDataPath: appInstance.getPath('userData'), nodeId: args.nodeId, scope: args.scope });
  }, { validateArgs: validateQaClearCardsArgs });
  registerHandler('redo-interview-qa', async (_event, args) => {
    validateQaClearCardsArgs(args);
    return redoInterviewQa({ userDataPath: appInstance.getPath('userData'), nodeId: args.nodeId, scope: args.scope });
  }, { validateArgs: validateQaClearCardsArgs });
  registerHandler('undo-clear-interview-qa-topics', async (_event, args) => {
    validateQaClearTopicsArgs(args);
    return topicsReply(args.nodeId, await undoClearInterviewQaTopics({ userDataPath: appInstance.getPath('userData'), nodeId: args.nodeId }));
  }, { validateArgs: validateQaClearTopicsArgs });
  // ------------------------------------------------------- General Q&A --
  // One set shared by every interview, written from career data alone (no listing, no research).
  const countedGeneral = async section => {
    let counts = {};
    try { counts = await practiceCounts().counts(GENERAL_COUNTS_KEY); } catch { /* counts are a convenience */ }
    const count = id => { const n = Number(counts?.[id]); return Number.isInteger(n) && n > 0 ? n : 0; };
    return { ...section, cards: section.cards.map(card => ({ ...card, practiced: count(card.id) })) };
  };
  registerHandler('load-general-qa', async (_event, args) => {
    validateGeneralQaEmptyArgs(args);
    return countedGeneral(await loadGeneral({ userDataPath: appInstance.getPath('userData') }));
  }, { validateArgs: validateGeneralQaEmptyArgs });
  registerHandler('save-general-qa-card', async (_event, args) => {
    validateGeneralQaCardArgs(args, true);
    return countedGeneral(await saveInterviewQaCard({ userDataPath: appInstance.getPath('userData'), nodeId: null, scope: 'foundation', card: args.card }));
  }, { validateArgs: args => validateGeneralQaCardArgs(args, true) });
  registerHandler('make-general-qa-key-points', async (_event, args) => {
    validateGeneralQaDeleteArgs(args);
    return countedGeneral(await keyPointsFor({ nodeId: null, scope: 'foundation', cardId: args.cardId }));
  }, { validateArgs: validateGeneralQaDeleteArgs });
  registerHandler('add-general-qa-card', async (_event, args) => {
    validateGeneralQaCardArgs(args, false);
    return countedGeneral(await addInterviewQaCard({ userDataPath: appInstance.getPath('userData'), nodeId: null, scope: 'foundation', card: args.card }));
  }, { validateArgs: args => validateGeneralQaCardArgs(args, false) });
  registerHandler('move-general-qa-card', async (_event, args) => {
    validateGeneralQaMoveArgs(args);
    return countedGeneral(await moveInterviewQaCard({ userDataPath: appInstance.getPath('userData'), nodeId: null, scope: 'foundation', cardId: args.cardId, targetId: args.targetId, after: args.after }));
  }, { validateArgs: validateGeneralQaMoveArgs });
  registerHandler('delete-general-qa-card', async (_event, args) => {
    validateGeneralQaDeleteArgs(args);
    return countedGeneral(await deleteInterviewQaCard({ userDataPath: appInstance.getPath('userData'), nodeId: null, scope: 'foundation', cardId: args.cardId }));
  }, { validateArgs: validateGeneralQaDeleteArgs });
  registerHandler('clear-general-qa-cards', async (_event, args) => {
    validateGeneralQaEmptyArgs(args);
    return countedGeneral(await clearInterviewQaCards({ userDataPath: appInstance.getPath('userData'), nodeId: null, scope: 'foundation' }));
  }, { validateArgs: validateGeneralQaEmptyArgs });
  registerHandler('undo-clear-general-qa-cards', async (_event, args) => {
    validateGeneralQaEmptyArgs(args);
    return countedGeneral(await undoClearInterviewQaCards({ userDataPath: appInstance.getPath('userData'), nodeId: null, scope: 'foundation' }));
  }, { validateArgs: validateGeneralQaEmptyArgs });
  registerHandler('undo-general-qa', async (_event, args) => {
    validateGeneralQaEmptyArgs(args);
    return countedGeneral(await undoInterviewQa({ userDataPath: appInstance.getPath('userData'), nodeId: null, scope: 'foundation' }));
  }, { validateArgs: validateGeneralQaEmptyArgs });
  registerHandler('redo-general-qa', async (_event, args) => {
    validateGeneralQaEmptyArgs(args);
    return countedGeneral(await redoInterviewQa({ userDataPath: appInstance.getPath('userData'), nodeId: null, scope: 'foundation' }));
  }, { validateArgs: validateGeneralQaEmptyArgs });
  registerHandler('rewrite-general-qa-answer', async (_event, args) => {
    validateGeneralQaRewriteArgs(args);
    return countedGeneral(await rewriteAnswer({ nodeId: null, scope: 'foundation', cardId: args.cardId, snapshotId: args.snapshotId }));
  }, { validateArgs: validateGeneralQaRewriteArgs });
  const generalRuns = new Map();
  registerHandler('generate-general-qa', async (_event, args, outer) => {
    validateGeneralQaGenerateArgs(args);
    // The person's own Cancel, separate from the handler's signal (which ends every task of this session).
    const cancel = new AbortController();
    generalRuns.get(args.runId)?.abort();
    generalRuns.set(args.runId, cancel);
    const signal = outer ? AbortSignal.any([outer, cancel.signal]) : cancel.signal;
    // Set once the new set is saved: a cancel after that point stops only the optional steps.
    const progress = { written: 0 };
    try { return await runGeneralQa(args, signal, progress); } catch (error) {
      if (cancel.signal.aborted && !outer?.aborted) {
        if (!progress.written) return { cancelled: true };
        // The new questions are already saved, so the reply says so and carries them.
        const section = await countedGeneral(await loadGeneral({ userDataPath: appInstance.getPath('userData') })).catch(() => null);
        return { cancelled: true, written: progress.written, ...(section || {}) };
      }
      throw error;
    } finally { if (generalRuns.get(args.runId) === cancel) generalRuns.delete(args.runId); }
  }, { validateArgs: validateGeneralQaGenerateArgs });
  registerHandler('cancel-general-qa', async (_event, args) => {
    validateGeneralQaCancelArgs(args);
    const run = generalRuns.get(args.runId);
    run?.abort();
    return { cancelled: Boolean(run) };
  }, { validateArgs: validateGeneralQaCancelArgs });
  async function runGeneralQa({ snapshotId, runId, replace }, signal, progress = {}) {
    const userDataPath = appInstance.getPath('userData');
    const activityKey = `interview-general:${runId}`;
    const current = await loadGeneral({ userDataPath });
    // Without the person's confirmation a set that holds cards is never touched, and no AI is called.
    if (!replace && current.cards.length) return { kept: true, written: 0, ...await countedGeneral(current) };
    let wrote = false;
    try {
      const { callText } = aiTransport.withActivity?.(activityKey, null) || aiTransport;
      let answers;
      try { answers = await buildGeneralAnswers({ snapshotId, userDataPath, signal, callText }); } catch (error) {
        if (signal?.aborted) throw error;
        logWarning(`[Interview] General Q&A failed: ${String(error?.code || 'no code')} ${String(error?.message || error).slice(0, 300)}`);
        // The message stays generic; a fixed code tells the window why.
        const code = typeof error?.code === 'string' && PREPARE_FAILURE_CODE_RE.test(error.code) ? error.code : undefined;
        throw Object.assign(new Error('General Q&A could not be written safely.'), code ? { code } : {});
      }
      throwIfAborted(signal);
      const filled = await fillGeneral({ userDataPath, bank: answers?.bank, replace, careerSnapshotId: snapshotId });
      if (filled?.kept) return { kept: true, written: 0, ...await countedGeneral(await loadGeneral({ userDataPath })) };
      wrote = true;
      progress.written = filled?.written || 1;
      throwIfAborted(signal);
      let qaWarning = null;
      // Every step after the write is optional: a failure leaves a warning, only a cancellation ends the run.
      const optionalStep = async (name, warning, run) => {
        try { await run(); } catch (error) {
          if (signal?.aborted) throw error;
          qaWarning = qaWarning || warning;
          logWarning(`[Interview Q&A] General ${name} skipped: ${String(error?.message || error).slice(0, 300)}`);
        }
        throwIfAborted(signal);
      };
      await optionalStep('approach reminders', 'Approach reminders could not be written this time; those cards show their prepared lines.', () => fillApproaches({
        userDataPath, nodeId: null, scopes: ['foundation'],
        generate: units => generateInterviewApproaches({ units: unansweredUnits(units), callText, signal, logWarning }) }));
      await optionalStep('honest-gap answers', 'Answers for questions outside your experience could not be written this time; those cards stay empty.', () => fillGaps({
        userDataPath, nodeId: null, scopes: ['foundation'],
        generate: units => generateInterviewGapAnswers({ units, evidence: answers?.bank?.evidence, callText, signal, logWarning, role: null }) }));
      const section = await countedGeneral(await loadGeneral({ userDataPath }));
      return { written: filled?.written ?? 0, ...section, ...(qaWarning ? { qaWarning } : {}) };
    } finally {
      standaloneClaudeActivity.remove(activityKey);
      // Cards were written, even if a later step was cancelled: any window showing General reloads.
      if (wrote) { try { onQaChanged?.({ scope: 'foundation' }); } catch { /* a listener cannot fail a finished run */ } }
    }
  }
  // The finished preparation of each set of inputs (career data, posting, application), so a
  // second interview for the same posting reuses it instead of paying for it again.
  const PREPARED_INDEX_DIR = 'interview-helper-prepared-index';
  const preparedIndexFile = async ({ snapshotId, canonicalJobUrl, bundleArtifactId }) => path.join(
    await privateStoreRoot(appInstance.getPath('userData'), PREPARED_INDEX_DIR, 'prepared index'),
    `${sha256(stable(['interview-prepared', snapshotId, canonicalJobUrl, bundleArtifactId]))}.json`);
  const rememberPrepared = async (args, briefRecordId) => {
    try { await fs.promises.writeFile(await preparedIndexFile(args), JSON.stringify({ version: 1, briefRecordId }), { encoding: 'utf8', mode: 0o600 }); }
    catch (error) { logWarning(`[Interview] prepared index not saved: ${String(error?.message || error).slice(0, 200)}`); }
  };
  // A preparation saved while both Q&A tabs held cards is research only: it has no answer set,
  // so it is reused only while no tab is empty (an empty tab needs answers to be written).
  const citesEarlierJob = async (bank, snapshotId, userDataPath) => {
    const snapshot = await loadCareer({ snapshotId, userDataPath }).catch(() => null);
    const pieces = snapshot?.profile?.otherEvidence || [];
    const earlier = new Set(pieces.filter(item => item.earlierJob).map(item => item.id));
    return (bank?.evidence || []).some(item => earlier.has(item.entityId));
  };
  const reusePrepared = async (args, { needsAnswers = false, scopes = [] } = {}) => {
    try {
      const saved = JSON.parse(await fs.promises.readFile(await preparedIndexFile(args), 'utf8'));
      if (saved?.version !== 1 || !ID_RE.test(saved.briefRecordId || '')) return null;
      const userDataPath = appInstance.getPath('userData');
      const brief = await loadInterviewPreparedBrief({ briefRecordId: saved.briefRecordId, userDataPath });
      if (!brief || brief.inputs.careerSnapshotId !== args.snapshotId || brief.inputs.jobUrlSha256 !== sha256(args.canonicalJobUrl)
        || brief.inputs.applicationArtifactId !== args.bundleArtifactId) return null;
      const bank = await loadAnswers({ brief, briefRecordId: saved.briefRecordId, userDataPath });
      // An answer set written for one tab holds nothing for the other: a tab that is empty now needs its own.
      // A set written from an earlier job is not reused to fill a tab: it is written again.
      if (needsAnswers && await citesEarlierJob(bank, args.snapshotId, userDataPath)) return null;
      if (bank?.cards?.length && scopes.every(scope => bank.cards.some(card => interviewQaSetOf(card) === scope))) {
        return { brief, briefRecordId: saved.briefRecordId, answerBankAvailable: true, answerCardCount: bank.cards.length, reused: true, bank };
      }
      if (bank?.cards?.length) return null;
      if (needsAnswers) return null;
      return { brief, briefRecordId: saved.briefRecordId, answerBankAvailable: false, answerCardCount: 0, reused: true };
    } catch { return null; }
  };
  const prepareRuns = new Map();
  registerHandler('build-interview-brief', async (_event, request, outer) => {
    validateInterviewPrepareArgs(request);
    const { reuseExisting = false, ...args } = request;
    // The person's own Cancel, separate from the handler's signal (which ends every task of this session).
    // Every Claude call of this Prepare takes the joined signal, so Cancel stops the one in flight.
    const cancel = new AbortController();
    const prepareRunKey = `${args.nodeId}:${args.manualAiRunId}`;
    prepareRuns.set(prepareRunKey, cancel);
    const signal = outer ? AbortSignal.any([outer, cancel.signal]) : cancel.signal;
    try { return await runPrepare(args, reuseExisting, signal); } catch (error) {
      // Cancel is an answer, not a failure. What earlier steps already saved stays saved.
      if (cancel.signal.aborted && !outer?.aborted) return { cancelled: true };
      throw error;
    } finally { if (prepareRuns.get(prepareRunKey) === cancel) prepareRuns.delete(prepareRunKey); }
  }, { validateArgs: validateInterviewPrepareArgs });
  // Cancel one Prepare. A run that already ended is simply not there.
  registerHandler('cancel-interview-brief', async (_event, args) => {
    validateInterviewPrepareCancelArgs(args);
    const run = prepareRuns.get(`${args.nodeId}:${args.runId}`);
    run?.abort();
    return { cancelled: Boolean(run) };
  }, { validateArgs: validateInterviewPrepareCancelArgs });
  async function runPrepare(args, reuseExisting, signal) {
    // Prepare writes only the job's own Q&A, and only while its tab has no cards. With cards there is nothing
    // to write, so "Prepare again" uses the saved preparation of the same inputs, like a first Prepare.
    // General Q&A has its own Generate and is never written here.
    await bindPosting(args);
    const emptyAtStart = (await emptyQaScopes({ userDataPath: appInstance.getPath('userData'), nodeId: args.nodeId })).filter(scope => scope === 'company');
    throwIfAborted(signal);
    // A saved answer set that covers an empty tab is the source that tab is written from: it is
    // reused for the research and the answers, and the steps after the seal run for the empty tabs.
    let saved = null;
    if (reuseExisting || !emptyAtStart.length) {
      const existing = await reusePrepared(args, { needsAnswers: emptyAtStart.length > 0, scopes: emptyAtStart });
      throwIfAborted(signal);
      if (existing && emptyAtStart.length) saved = existing;
      else if (existing) { const { bank: _bank, ...summary } = existing; return { ...summary, qaKept: true }; }
    }
    try {
      // Claude CLI with the application stage profiles (careerWritingCore).
      const { callText, callRaw } = aiTransport.withActivity?.(interviewActivityKey(args.manualAiRunId), args.nodeId) || aiTransport;
      let result = null;
      let published;
      if (saved) published = { brief: saved.brief, briefRecordId: saved.briefRecordId };
      else {
        result = await buildBrief({ ...args, callText, callRaw, signal, userDataPath: appInstance.getPath('userData') });
        throwIfAborted(signal);
        published = await publishBrief({ brief: result?.brief, signal, userDataPath: appInstance.getPath('userData') });
        throwIfAborted(signal);
        if (!published || !isPublishedInterviewBrief(published.brief) || !ID_RE.test(published.briefRecordId)
          || interviewPreparedBriefRecordId(published.brief) !== published.briefRecordId) throw new Error('The interview brief could not be prepared safely.');
      }
      // The posting's Q&A is written from the sealed bank, and only while its
      // tab holds no cards: a tab with cards is left exactly as it is.
      let qaWarning = null;
      let disclosureMapping = [];
      const userDataPath = appInstance.getPath('userData');
      const company = published.brief.role?.company || '';
      const postingScopes = async () => (await emptyQaScopes({ userDataPath, nodeId: args.nodeId, company })).filter(scope => scope === 'company');
      let scopes = await postingScopes();
      throwIfAborted(signal);
      // The answer set is only the source the empty tab are written from. With no empty tab it
      // would be thrown away, so this Prepare is research only and writes no answers.
      let answers = null;
      let answerSummary = saved ? { answerBankAvailable: true, answerCardCount: saved.answerCardCount } : { answerBankAvailable: false, answerCardCount: 0 };
      let usedSaved = Boolean(saved);
      if (scopes.length && saved?.bank && scopes.every(scope => saved.bank.cards.some(card => interviewQaSetOf(card) === scope))) {
        answers = { bank: saved.bank };
      } else if (scopes.length) {
        usedSaved = false;
        // Only the posting's set is written. It is told the General questions already saved, so it does not repeat them.
        const savedGeneral = await loadStoredQa({ userDataPath, nodeId: args.nodeId })
          .then(stored => stored.foundation.cards.map(card => card.question)).catch(() => []);
        answers = await buildAnswers({ ...args, callText, brief: published.brief, signal, userDataPath, savedGeneral, sets: ['posting'] });
        throwIfAborted(signal);
        answerSummary = await publishAnswers({ bank: answers?.bank, brief: published.brief, signal, userDataPath });
        throwIfAborted(signal);
        if (answerSummary?.answerBankAvailable !== true || !Number.isInteger(answerSummary.answerCardCount)
          || answerSummary.answerCardCount < INTERVIEW_ANSWER_MIN_CARDS || answerSummary.answerCardCount > 20) throw new Error('The interview answers could not be prepared safely.');
        // The answer set takes minutes: a card added to a tab meanwhile keeps that tab as it is.
        scopes = await postingScopes();
        throwIfAborted(signal);
      }
      const writesPosting = scopes.includes('company');
      // Every step after the seal is optional: a failure leaves a warning and the
      // prepared answers stay usable; only a cancellation ends the run.
      const optionalStep = async (name, warning, run) => {
        try { await run(); } catch (error) {
          if (signal?.aborted) throw error;
          qaWarning = qaWarning || warning;
          logWarning(`[Interview Q&A] ${name} skipped: ${String(error?.message || error).slice(0, 300)}`);
        }
        throwIfAborted(signal);
      };
      // Reported past questions become cards and links of the posting's set only.
      // A reused preparation has no research text to read reported questions from.
      if (writesPosting && result) await optionalStep('disclosure mapping', 'Past interview questions could not be checked this time; prepared answers are ready.', async () => {
        // A reported question is matched with the saved General questions (the person may have edited them).
        const bankCards = answers?.bank?.cards || [];
        const foundationQuestions = (await loadStoredQa({ userDataPath, nodeId: args.nodeId })).foundation.cards.map(card => card.question);
        disclosureMapping = await mapDisclosures({ rawResearch: result?.rawResearch, signal, callText, foundationQuestions,
          companyQuestions: bankCards.filter(card => interviewQaSetOf(card) === 'company').map(card => card.question) });
      });
      const checkedBank = answers?.bank || null;
      // With no empty tab this writes nothing (there is no bank) and only returns the saved Q&A for the practice step.
      const qa = await fillQa({ userDataPath, nodeId: args.nodeId, bank: checkedBank, company, disclosureMapping, scopes });
      throwIfAborted(signal);
      if (qa && scopes.length) {
        // Approach reminders: for "how do you work" questions the Q&A card
        // shows general good practice to illustrate, not a past-work claim.
        await optionalStep('approach reminders', 'Approach reminders could not be written this time; those cards show their prepared lines.', () => fillApproaches({
          userDataPath, nodeId: args.nodeId, scopes,
          generate: units => generateInterviewApproaches({ units: unansweredUnits(units), callText, signal, logWarning }) }));
        // Technical topics: the list is written once per posting and then left to the person to edit;
        // an unanswered technical question reported from past interviews becomes a topic, not a card.
        if (writesPosting) await optionalStep('technical topics', 'Technical topics could not be listed this time; add your own in the Q&A panel.', async () => {
          const bundle = await loadPrivateInterviewPreparationBundle({ artifactId: args.bundleArtifactId, userDataPath });
          await fillTopics({ userDataPath, nodeId: args.nodeId, generate: ({ needList, questions }) => writeTopics({ brief: published.brief, listingText: bundle?.listingText || '', needList, questions, callText, signal }) });
        });
        // Honest-gap answers: the job is never fitted to the person, so a question may ask about
        // something the career text does not show. Such a card gets an honest "I have not done
        // this" answer instead of staying empty. It runs after the topics step, which first
        // turns unanswered technical questions into topics.
        await optionalStep('honest-gap answers', 'Answers for questions outside your experience could not be written this time; those cards stay empty.', async () => {
          await fillGaps({ userDataPath, nodeId: args.nodeId, scopes,
            generate: async (units, { needRole, existing } = {}) => {
              // Once per posting the same request also names the role's own experience questions the
              // career text cannot answer; that needs the listing.
              const bundle = needRole ? await loadPrivateInterviewPreparationBundle({ artifactId: args.bundleArtifactId, userDataPath }) : null;
              return generateInterviewGapAnswers({ units, evidence: checkedBank?.evidence, callText, signal, logWarning,
                role: needRole ? { themes: published.brief.roleThemes, listingText: bundle?.listingText || '', existing } : null });
            } });
        });
      }
      if (qa) {
        // Practice mode: an AI-planned interview order over every Foundation and
        // company question, each recorded once with an on-device voice.
        await optionalStep('practice preparation', 'Practice recordings could not be prepared this time.', () => preparePractice({
          userDataPath, nodeId: args.nodeId, signal, callText, company,
          questions: [...qa.foundation.cards, ...qa.company.cards].map(card => card.question),
          // The questions the writer marked as the introduction (an earlier one is read by its wording).
          opening: [...qa.foundation.cards, ...qa.company.cards].filter(card => cardKind(card) === 'intro').map(card => card.question) }));
      }
      // A posting's set is shared by its interviews: whichever one is on screen must show what this Prepare wrote.
      if (qa && writesPosting) { try { onQaChanged?.({ nodeId: args.nodeId }); } catch { /* a listener cannot fail a finished Prepare */ } }
      await rememberPrepared(args, published.briefRecordId);
      return { brief: published.brief, briefRecordId: published.briefRecordId, ...answerSummary, ...(usedSaved ? { reused: true } : {}), ...(qaWarning ? { qaWarning } : {}), ...(scopes.length ? {} : { qaKept: true }) };
    }
    catch (error) {
      if (signal?.aborted) throw error;
      logWarning(`[Interview] brief preparation failed: ${String(error?.code || 'no code')} ${String(error?.message || error).slice(0, 300)}`);
      // The message stays generic; a fixed code tells the window why (a safeguard stop, Parallel out of usage, ...).
      const code = typeof error?.code === 'string' && PREPARE_FAILURE_CODE_RE.test(error.code) ? error.code : undefined;
      throw Object.assign(new Error('The interview brief could not be prepared safely.'), code ? { code } : {});
    }
    finally { standaloneClaudeActivity.remove(interviewActivityKey(args.manualAiRunId)); }
  }
}
