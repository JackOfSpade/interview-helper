// A call's written review: reading what the analysis returned, saving it, running a failed one again, and recall markings.
import path from 'node:path';
import { createCallDebugLog } from './callDebugLog.js';
import { logNote, logWarn } from './logNote.js';
import { RECALL_UNAVAILABLE } from './callPlanLoad.js';
import { recallReviewer } from '../recall/review.js';
import { INTERVIEW_QA_STAGE_PROFILES } from '../ipc/careerWritingCore.js';

export const recallReviewOf = items => recallReviewer(items, INTERVIEW_QA_STAGE_PROFILES['qa-recall-review']);

/** `host` is the service's one-at-a-time lock and debug log, which a re-run borrows. */
export function createCallReview({ deps, store, fs, resolve, clock, dbg, warn, savedInterviews, postingCountsKey, getReplay, emitReplay, emitEvent, getState, host }) {
  // The call whose failed review is being run again, and the step it is on (retryAnalysis).
  let retrying = null;
  const currentRetry = () => retrying;

  /**
   * What analyzeCall returned, as { report, feedback, analysis }: the report (the result itself or its `analysis`), the
   * feedback it carries (the result's own, and with `feedbackInReport` the report's), and the analysis to store, whose
   * status is 'failed' only when the report says so (a result that is no object is a failed one).
   */
  function readAnalysis(produced, callId, { feedbackInReport = false } = {}) {
    const report = produced?.analysis && typeof produced.analysis === 'object' ? produced.analysis : produced;
    const isObject = !!report && typeof report === 'object';
    const raw = produced?.feedback ?? (feedbackInReport && isObject ? report.feedback : null);
    const feedback = raw && typeof raw === 'object' ? { ...raw, callId: raw.callId || callId } : null;
    const analysis = isObject
      ? { ...report, ...(feedback ? { feedback } : {}), status: report.status === 'failed' ? 'failed' : 'ready' }
      : { status: 'failed', error: 'The call review could not be written.' };
    return { report, feedback, analysis };
  }

  const reviewTextOf = source => (source.recall ? deps.recall?.reviewText : deps.callText);

  /** A recall interview's feedback moves its answers on. When that cannot be saved the feedback is still shown, and says so. */
  async function recordRecall(callId, read) {
    if (!read.feedback) return read;
    let feedback;
    try { feedback = await deps.recall.finish({ callId, feedback: read.feedback, callAt: (await store.readRecord(callId))?.startedAt }); } catch (error) {
      warn(`[PracticeCall] recall progress not saved: ${error?.message || error}`);
      feedback = { ...read.feedback, progressError: 'Your progress could not be saved.' };
    }
    return { ...read, feedback, analysis: { ...read.analysis, feedback } };
  }

  // One change at a time, so two quick presses never write over each other.
  let overruling = Promise.resolve();
  /** The person takes back, or restores, one marking of a recall interview's feedback. Returns `{}` or `{ error }`. */
  function overruleRecall(callId, change) {
    const run = overruling.then(async () => {
      if (typeof deps.recall?.overrule !== 'function') return { error: RECALL_UNAVAILABLE };
      const analysis = typeof callId === 'string' && callId ? await store.readAnalysis(callId) : null;
      if (analysis?.feedback?.kind !== 'recall') return { error: 'This feedback cannot be changed.' };
      try {
        const feedback = await deps.recall.overrule({ callId, feedback: analysis.feedback, ...change });
        await store.writeAnalysis(callId, { ...analysis, feedback });
      } catch (error) {
        warn(`[PracticeCall] recall marking not changed: ${error?.message || error}`);
        return { error: 'That could not be saved. Try again.' };
      }
      emitReplay(await getReplay(callId).catch(() => null));
      return {};
    });
    overruling = run.catch(() => {});
    return run;
  }

  /** The start request for another go at what a recall interview's feedback says was missed; null when nothing is left. Throws when it cannot be made ready. */
  async function recallRetryArgs(callId) {
    const analysis = typeof callId === 'string' && callId ? await store.readAnalysis(callId) : null;
    const recall = analysis?.feedback?.kind === 'recall' ? await deps.recall?.retry?.(analysis.feedback) : null;
    // Filed with the rehearsal it came from.
    const nodeId = recall ? (await store.readRecord(callId))?.nodeId : null;
    return nodeId ? { nodeId, recall } : null;
  }

  /** Each analysis step lands in debug.jsonl; failures and rejected reviews also go to the app log. */
  function analysisEvent(name, fields) {
    dbg(`analysis-${name}`, fields);
    if (fields?.failed || fields?.outcome === 'rejected' || fields?.outcome === 'call-failed') {
      logWarn(deps.logger, `[PracticeCall] analysis ${name}${fields.attempt ? ` attempt ${fields.attempt}` : ''}: ${fields.outcome || 'failed'} after ${fields.ms ?? '?'} ms: ${fields.error || 'no detail'}`);
    } else if (name === 'done' || name === 'review-reply') {
      logNote(deps.logger, `analysis ${name}: ${fields?.status || fields?.outcome || 'ok'} in ${fields?.ms ?? '?'} ms`);
    }
  }

  /**
   * What a re-run of a failed review needs that the call record lacks: the role and company and the picked pool
   * cards, as { role, pool } (see retryContext in analyzeCall). From the failed analysis when it kept them, else
   * from the interview saved from this call; with neither the review runs on the transcript alone.
   */
  async function reviewContextFor(record, prior) {
    if (prior?.retry && typeof prior.retry === 'object') return { source: 'analysis', retry: prior.retry };
    try {
      for (const item of await savedInterviews.list(await postingCountsKey(record.nodeId))) {
        const saved = await savedInterviews.read(item.id);
        if (saved?.fromCallId !== record.callId) continue;
        const pool = {};
        for (const card of Array.isArray(saved.questions) ? saved.questions : []) if (Number.isInteger(card?.number) && card.number >= 1) pool[card.number] = card;
        return { source: 'saved-interview', retry: { role: { title: String(saved.role || ''), company: String(saved.company || '') }, pool } };
      }
    } catch { /* the review then runs without the plan */ }
    return { source: 'none', retry: null };
  }

  /** The review's speech-to-text over the recorded tracks, with the ElevenLabs key it runs on. */
  function transcriberFor(key) {
    return async request => {
      const extra = request && typeof request === 'object' ? request : {};
      const options = { ...extra, path: typeof request === 'string' ? request : extra.path, key };
      if (typeof deps.transcribe === 'function') return deps.transcribe(options);
      return (await resolve('transcribeVerbatim'))(options);
    };
  }

  /** Writes a call's review. A failed write is logged, never thrown: the caller says what that means. */
  async function storeAnalysis(callId, analysis) {
    const stored = { callId, createdAt: Date.now(), ...analysis };
    let written = false;
    try { await store.writeAnalysis(callId, stored); written = true; } catch (error) {
      dbg('analysis-write-failed', { error: error?.message ?? String(error), code: error?.code ?? null });
      warn(`[PracticeCall] analysis-write-failed: ${error?.message || error}`);
    }
    dbg('analysis-saved', { status: stored.status, written });
    return { stored, written };
  }

  /**
   * Runs a failed review again from the saved call record. The raw tracks are used when they are still there (a failed
   * review keeps them); without them the review goes without the word-level transcript. Returns { status, error? } or { error }.
   */
  async function retryAnalysis(callId) {
    const target = typeof callId === 'string' && callId ? callId : getState().callId;
    if (!target) return { error: 'There is no call to review.' };
    // Off unless the app passes the review's AI in: a unit suite must never call it.
    if (typeof deps.callText !== 'function' && typeof deps.recall?.reviewText !== 'function') return { error: 'The feedback review is not available.' };
    // A call being held or wrapped up, or another review, owns the service: it is the same guard as a new call's.
    if (host.isBusy()) return { error: 'Another call is in progress.' };
    host.lock();
    // From here an interview cannot be deleted under the review. Which one is known once the record is read.
    retrying = { callId: target, nodeId: null, stage: null };
    let restoreDebug = () => {};
    let rerunLog = null;
    try {
      const record = await store.readRecord(target);
      const prior = await store.readAnalysis(target);
      if (!record) return { error: 'This call can no longer be reviewed.' };
      retrying.nodeId = record.nodeId;
      if (prior?.status !== 'failed') return { error: 'Only a failed review can be run again.' };
      if (typeof reviewTextOf(record) !== 'function') return { error: 'The feedback review is not available.' };
      const dir = await store.callDir(target);
      if (!dir) return { error: 'This call can no longer be reviewed.' };
      rerunLog = createCallDebugLog({ fs: deps.debugFs ?? fs, dir, now: () => clock.now() });
      restoreDebug = host.swapDebug(rerunLog);
      const startedAt = clock.now();
      retrying.stage = 'starting';
      const showProgress = () => { getReplay(target).then(emitReplay).catch(() => {}); };
      showProgress();
      const context = record.recall ? { source: 'recall', retry: null } : await reviewContextFor(record, prior);
      const candidateWav = await fs.lstat(path.join(dir, 'candidate.wav')).catch(() => null);
      let audioAvailable = !!candidateWav && candidateWav.isFile() && !candidateWav.isSymbolicLink();
      let key = null;
      if (audioAvailable) {
        try { key = await (await resolve('readKey'))(); } catch (error) { dbg('analysis-retry-key', { error: error?.message ?? String(error) }); }
        if (typeof key !== 'string' || !key) audioAvailable = false;
      }
      dbg('analysis-retry', { priorError: prior.error ?? null, audioAvailable, contextFrom: context.source, poolCards: Object.keys(context.retry?.pool ?? {}).length });
      const setStage = stage => { dbg('analysis-stage', { stage, ms: Math.round(clock.now() - startedAt) }); retrying.stage = stage; showProgress(); };
      let analysis;
      let feedback = null;
      try {
        const analyze = await resolve('analyze');
        const produced = await analyze({
          callDir: dir, callRecord: record, retry: context.retry, ...(record.recall ? { review: recallReviewOf(record.recall.items) } : {}),
          deps: { callText: reviewTextOf(record), ...(audioAvailable ? { transcribe: transcriberFor(key) } : { audioAvailable: false }), onStage: setStage, clock: () => clock.now(), onEvent: analysisEvent },
        });
        const read = readAnalysis(produced, target);
        ({ feedback, analysis } = record.recall ? await recordRecall(target, read) : read);
      } catch (error) {
        warn(`[PracticeCall] analysis-retry-failed: ${error?.message || error}`);
        analysis = { ...prior, status: 'failed', error: 'The call review could not be written.' };
      }
      setStage('saving');
      const { stored, written } = await storeAnalysis(target, analysis);
      if (written && stored.status === 'ready' && feedback) {
        if (!record.recall) await recordHistory({ nodeId: record.nodeId ?? null, company: context.retry?.role?.company ?? '', role: context.retry?.role?.title ?? '' }, feedback);
        // The review is stored: the raw tracks are not needed again once the recording exists. A run that could not use
        // them (no transcription key just now) leaves them for another try.
        if (audioAvailable && await store.hasAudio(target)) await store.deleteRawAudio(target, ['candidate.wav', 'interviewer.wav', 'call.wav']).catch(() => {});
      }
      dbg('analysis-retry-done', { status: stored.status, written, ms: Math.round(clock.now() - startedAt), error: stored.error ?? null });
      return written ? { status: stored.status, ...(stored.error ? { error: stored.error } : {}) } : { error: 'The review could not be saved.' };
    } catch (error) {
      dbg('analysis-retry-failed', { error: error?.message ?? String(error), code: error?.code ?? null });
      warn(`[PracticeCall] analysis retry failed: ${error?.message || error}`);
      return { error: 'The review could not be run again.' };
    } finally {
      retrying = null;
      host.unlock();
      try { await rerunLog?.close(); } catch { /* logging is best effort */ }
      restoreDebug();
      getReplay(target).then(emitReplay).catch(() => {});
    }
  }

  /**
   * Files a stored review in the practice history. `source` is { nodeId, company, role }.
   * `deps.recordPracticeFeedback` is off unless the app passes it in. A failure is logged and
   * shown as a notice, never thrown.
   */
  async function recordHistory(source, feedback) {
    try {
      if (typeof deps.recordPracticeFeedback !== 'function') { dbg('history-save', { status: 'skipped' }); return; }
      await deps.recordPracticeFeedback({ nodeId: source.nodeId ?? null, company: source.company, role: source.role, feedback });
      dbg('history-save', { status: 'saved' });
    } catch (error) {
      warn(`[PracticeCall] practice history not updated: ${error?.message || error}`);
      emitEvent({ type: 'feedback-error', message: 'Your call history could not be updated.' });
    }
  }

  return {
    readAnalysis, reviewTextOf, recordRecall, overruleRecall, recallRetryArgs, analysisEvent,
    transcriberFor, storeAnalysis, retryAnalysis, recordHistory, currentRetry,
  };
}
