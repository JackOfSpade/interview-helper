import { claudeInterviewPauseKey, resumeClaude } from '../utils/claudePauseFlow';
import { usePublishJobRunStatus } from '../hooks/usePublishJobRunStatus';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BriefcaseBusiness, X } from 'lucide-react';

import { InterviewQaPanel } from '../components/InterviewQaPanel';
import { InterviewPracticePanel } from '../components/InterviewPracticePanel';
import { CareerConversionList } from './CareerConversionList';
import { generateId } from '../utils/idGenerator';
import { INTERVIEW_RUN_ID_RE } from '../utils/interviewRunIdGrammar';
import { SHA_256_HEX_RE } from '../utils/sha256Hex';
import { PREPARATION_FAILURE_CODE_RE } from '../utils/preparationFailureMessages';
import { canonicalInterviewJobUrl, interviewPreparationInputDigest, validInterviewPreparationBrief } from '../utils/interviewHelper';
import { snapshotId, boundedText, safeFilename, sendAndForget, clearPreparationState, projectBundle, bundleDisplayChanged, safeReceiptError, preparationFailureMessage, preparationFor, briefItemText } from './panelState';
import { JobStep } from './JobStep';
import { useCareerImport } from './useCareerImport';

/**
 * One interview's setup, preparation, Q&A and practice. `data` holds the
 * `interviewHelper*` fields and `onPatch` merges a change into them; the
 * standalone app saves every patch to disk.
 */
export const InterviewHelperPanel = React.memo(function InterviewHelperPanel({ id, data, onPatch, appliedJobsFolder = null, onChooseAppliedJobsFolder = null, onOpenGeneral = null }) {
  // A note from the last Prepare (e.g. an optional step was skipped, or a saved preparation was reused).
  const [prepareNotice, setPrepareNotice] = useState(null);
  const [loaded, setLoaded] = useState({ key: null, status: 'idle', snapshot: null });
  const [bundleLoadStatus, setBundleLoadStatus] = useState('idle');
  const [verifiedPreparation, setVerifiedPreparation] = useState({ key: null, status: 'idle', brief: null, recordId: null });
  const [runBusy, setRunBusy] = useState(false);
  const loadSequenceRef = useRef(0);
  const preparationOperationRef = useRef(0);
  const localPreparationRunRef = useRef(null);
  // What the node held before the Prepare in flight began; Cancel puts it back.
  const preparationBeforeRef = useRef(null);
  const operationRef = useRef(null);
  const persistedBundle = useMemo(() => projectBundle(data.interviewHelperApplicationBundle), [data.interviewHelperApplicationBundle]);
  const displayedCareerFilenames = useMemo(() => (Array.isArray(data.interviewHelperCareerFilenames) ? data.interviewHelperCareerFilenames : [])
    .map(filename => safeFilename(filename)).filter(Boolean), [data.interviewHelperCareerFilenames]);
  const importReceipt = data.interviewHelperCareerCompilation;
  const importSnapshotId = snapshotId(data.interviewHelperCareerSnapshotId);
  const importReady = data.interviewHelperCareerMode === 'import' && importReceipt?.version === 1 && importReceipt.status === 'approved' && importReceipt.careerSnapshotId === importSnapshotId && importReceipt.generation === data.interviewHelperCareerGeneration;
  const careerKind = importReady ? 'import' : null;
  const activeSnapshotId = careerKind === 'import' ? importSnapshotId : null;
  const sourceKey = activeSnapshotId ? `${careerKind}:${activeSnapshotId}` : null;
  const preparationKey = `${activeSnapshotId || ''}\u0000${canonicalInterviewJobUrl(data.interviewHelperJobUrl) || ''}\u0000${persistedBundle?.artifactId || ''}\u0000${persistedBundle?.digest || ''}`;
  const preparationKeyRef = useRef(preparationKey);
  // Update during render rather than waiting for an effect: an async prepare
  // completion can otherwise win between a parent update and effect flush.
  preparationKeyRef.current = preparationKey;
  const invalidatePreparation = useCallback(() => { preparationOperationRef.current += 1; setPrepareNotice(null); }, []);
  const { dropActive, setDropActive, careerConverting, careerConvertingRef, careerConversion, careerInputError, careerRecoveryDiscard, localCareerRunRef,
    clearImportedCareerSource, discardCareerRecovery, chooseCareerFiles, openConvertedText, nativeDragOver, nativeDrop } = useCareerImport({ id, data, onPatch, runBusy, setRunBusy, operationRef, invalidatePreparation });
  const preparationLive = runId => (operationRef.current?.kind === 'preparation' && operationRef.current.runId === runId) || localPreparationRunRef.current === runId;
  const recoverablePreparationRunId = ['preparing', 'failed'].includes(data.interviewHelperPreparation?.status) && INTERVIEW_RUN_ID_RE.test(data.interviewHelperPreparationRunId || '') && !preparationLive(data.interviewHelperPreparationRunId)
    ? data.interviewHelperPreparationRunId : null;
  // The bundle reload effect reads this without re-running its IPC per change.
  const recoverablePreparationRunIdRef = useRef(null);
  recoverablePreparationRunIdRef.current = recoverablePreparationRunId;
  useEffect(() => {
    const sequence = ++loadSequenceRef.current;
    if (!activeSnapshotId || !window.electronAPI?.loadInterviewHelperCareerSnapshot) { setLoaded({ key: sourceKey, status: activeSnapshotId ? 'error' : 'idle', snapshot: null }); return undefined; }
    let disposed = false;
    setLoaded({ key: sourceKey, status: 'loading', snapshot: null });
    void window.electronAPI.loadInterviewHelperCareerSnapshot({ snapshotId: activeSnapshotId, nodeId: id }).then(reply => {
      const snapshot = reply?.snapshot;
      if (!disposed && sequence === loadSequenceRef.current) setLoaded(snapshot?.snapshotId === activeSnapshotId && snapshot.profile ? { key: sourceKey, status: 'ready', snapshot } : { key: sourceKey, status: 'error', snapshot: null });
    }).catch(() => { if (!disposed && sequence === loadSequenceRef.current) setLoaded({ key: sourceKey, status: 'error', snapshot: null }); });
    return () => { disposed = true; };
  }, [activeSnapshotId, id, sourceKey]);
  const candidatePrepBrief = preparationFor({ ...data, interviewHelperApplicationBundle: persistedBundle }, activeSnapshotId);
  const candidatePreparationRecordId = typeof data.interviewHelperPreparationRecordId === 'string' && SHA_256_HEX_RE.test(data.interviewHelperPreparationRecordId)
    ? data.interviewHelperPreparationRecordId : null;
  const preparationVerificationKey = candidatePrepBrief && candidatePreparationRecordId && persistedBundle?.digest
    ? `${id}:${candidatePreparationRecordId}:${activeSnapshotId}:${canonicalInterviewJobUrl(data.interviewHelperJobUrl) || ''}:${persistedBundle.artifactId}:${persistedBundle.digest}` : null;
  useEffect(() => {
    if (!preparationVerificationKey || !candidatePrepBrief || !candidatePreparationRecordId || !persistedBundle?.digest || !window.electronAPI?.loadInterviewPreparedBrief) {
      setVerifiedPreparation({ key: preparationVerificationKey, status: preparationVerificationKey ? 'error' : 'idle', brief: null, recordId: null });
      return undefined;
    }
    let disposed = false;
    setVerifiedPreparation({ key: preparationVerificationKey, status: 'loading', brief: null, recordId: null });
    const jobUrl = canonicalInterviewJobUrl(data.interviewHelperJobUrl);
    void window.electronAPI.loadInterviewPreparedBrief({ nodeId: id, briefRecordId: candidatePreparationRecordId, snapshotId: activeSnapshotId, jobUrl, bundleArtifactId: persistedBundle.artifactId, bundleArtifactDigest: persistedBundle.digest }).then(reply => {
      const brief = reply?.brief;
      if (disposed) return;
      if (validInterviewPreparationBrief(brief, { snapshotId: activeSnapshotId, bundleArtifactId: persistedBundle.artifactId, bundleDigest: persistedBundle.digest })) {
        const answerCardCount = reply.answerBankAvailable === true && Number.isInteger(reply.answerCardCount) && reply.answerCardCount > 0 && reply.answerCardCount <= 20 ? reply.answerCardCount : 0;
        setVerifiedPreparation({ key: preparationVerificationKey, status: 'ready', brief, recordId: candidatePreparationRecordId, answerCardCount });
      } else {
        setVerifiedPreparation({ key: preparationVerificationKey, status: 'error', brief: null, recordId: null });
      }
    }).catch(() => { if (!disposed) setVerifiedPreparation({ key: preparationVerificationKey, status: 'error', brief: null, recordId: null }); });
    return () => { disposed = true; };
  }, [activeSnapshotId, candidatePrepBrief, candidatePreparationRecordId, data.interviewHelperJobUrl, id, persistedBundle, preparationVerificationKey]);
  const prepBrief = verifiedPreparation.key === preparationVerificationKey && verifiedPreparation.status === 'ready' ? verifiedPreparation.brief : null;
  const answerCardCount = prepBrief ? verifiedPreparation.answerCardCount || 0 : 0;
  const preparationVerificationStatus = candidatePrepBrief
    ? (preparationVerificationKey && verifiedPreparation.key === preparationVerificationKey ? verifiedPreparation.status : 'error')
    : 'idle';
  useEffect(() => {
    // A durable recovery is not a malformed completed brief. Retain its exact
    // binding/run id across reload so the user can explicitly resume it.
    const recovery = ['preparing', 'failed'].includes(data.interviewHelperPreparation?.status);
    if (data.interviewHelperPreparation && !recovery && !candidatePrepBrief && activeSnapshotId) {
      onPatch(clearPreparationState());
    }
  }, [activeSnapshotId, candidatePrepBrief, data.interviewHelperPreparation, onPatch]);
  useEffect(() => {
    const saved = persistedBundle;
    if (!saved?.artifactId) { setBundleLoadStatus(data.interviewHelperApplicationBundle ? 'error' : 'idle'); return undefined; }
    if (!window.electronAPI?.loadInterviewApplicationBundle) { setBundleLoadStatus('error'); return undefined; }
    let disposed = false;
    setBundleLoadStatus('loading');
    void window.electronAPI.loadInterviewApplicationBundle({ nodeId: id, artifactId: saved.artifactId }).then(reply => {
      const refreshed = projectBundle(reply);
      if (disposed) return;
      // A preparation waiting to be resumed is dropped only through Replace/Remove
      // bundle, not by a failed reload.
      if (!refreshed || refreshed.artifactId !== saved.artifactId || refreshed.digest !== saved.digest) { invalidatePreparation(); setBundleLoadStatus('error'); if (!recoverablePreparationRunIdRef.current) onPatch(clearPreparationState()); return; }
      setBundleLoadStatus('ready');
      if (bundleDisplayChanged(refreshed, saved)) onPatch({ interviewHelperApplicationBundle: refreshed });
    }).catch(() => { if (!disposed) { invalidatePreparation(); setBundleLoadStatus('error'); if (!recoverablePreparationRunIdRef.current) onPatch(clearPreparationState()); } });
    return () => { disposed = true; };
  }, [data.interviewHelperApplicationBundle, id, invalidatePreparation, onPatch, persistedBundle]);

  const prepare = useCallback(async () => {
    const jobUrl = canonicalInterviewJobUrl(data.interviewHelperJobUrl); const bundle = persistedBundle;
    const binding = interviewPreparationInputDigest({ snapshotId: activeSnapshotId, jobUrl, bundleArtifactId: bundle?.artifactId });
    if (runBusy || operationRef.current || careerConvertingRef.current || !binding || !bundle?.digest || loaded.status !== 'ready' || !window.electronAPI?.prepareInterviewBrief) return;
    const token = ++preparationOperationRef.current;
    const resumableRunId = data.interviewHelperPreparationInputBinding === binding && INTERVIEW_RUN_ID_RE.test(data.interviewHelperPreparationRunId || '')
      ? data.interviewHelperPreparationRunId : null;
    const manualAiRunId = resumableRunId || `interview-helper:prepare:${generateId()}`; const operationKey = preparationKey;
    operationRef.current = { kind: 'preparation', runId: manualAiRunId };
    setRunBusy(true);
    localPreparationRunRef.current = manualAiRunId;
    preparationBeforeRef.current = prepBrief && verifiedPreparation.recordId
      ? { runId: manualAiRunId, preparation: data.interviewHelperPreparation, recordId: data.interviewHelperPreparationRecordId, binding: data.interviewHelperPreparationInputBinding }
      : { runId: manualAiRunId, preparation: null, recordId: null, binding: null };
    onPatch({ interviewHelperPreparation: { status: 'preparing' }, interviewHelperPreparationRecordId: null, interviewHelperPreparationRunId: manualAiRunId, interviewHelperPreparationInputBinding: binding });
    setPrepareNotice(null);
    let failureCode = null;
    try {
      // Resuming a run that web search stopped asks again now, so both Parallel limits are forgotten first.
      if (resumableRunId && data.interviewHelperPreparation?.code === 'PARALLEL_SEARCH_EXHAUSTED') await window.electronAPI.resumeClaudeUsageNow?.()?.catch?.(() => {});
      // A first Prepare may reuse what another interview for the same posting already prepared. "Prepare again" runs,
      // unless both Q&A tabs hold cards and the same inputs were already prepared: then there is nothing to write.
      const reply = await window.electronAPI.prepareInterviewBrief({ nodeId: id, snapshotId: activeSnapshotId, jobUrl, bundleArtifactId: bundle.artifactId, manualAiRunId, reuseExisting: !prepBrief });
      const brief = reply?.brief;
      if (typeof reply?.errorCode === 'string' && PREPARATION_FAILURE_CODE_RE.test(reply.errorCode)) failureCode = reply.errorCode;
      if (token !== preparationOperationRef.current || operationKey !== preparationKeyRef.current) return;
      const briefRecordId = typeof reply?.briefRecordId === 'string' && SHA_256_HEX_RE.test(reply.briefRecordId) ? reply.briefRecordId : null;
      if (!briefRecordId || !validInterviewPreparationBrief(brief, { snapshotId: activeSnapshotId, bundleArtifactId: bundle.artifactId, bundleDigest: bundle.digest })) throw new Error(reply?.error || 'Preparation response was invalid.');
      onPatch({ interviewHelperPreparation: brief, interviewHelperPreparationRecordId: briefRecordId, interviewHelperPreparationInputBinding: binding, interviewHelperPreparationInputDigest: boundedText(reply?.inputDigest, 256) || null, interviewHelperPreparationRunId: null });
      setPrepareNotice(boundedText(reply?.qaWarning, 300) || (reply?.reused === true && reply?.qaKept === true
        ? "This job's Q&A tab already has cards, so nothing was generated. To have Prepare write it again, delete every card in it first."
        : reply?.reused === true ? 'Used the preparation already saved for this posting. Choose Prepare again to redo the research.'
          : reply?.qaKept === true ? "Research was prepared again. This job's Q&A tab already has cards, so no answers were written and the tab was left as it is." : null));
    } catch {
      if (token === preparationOperationRef.current && operationKey === preparationKeyRef.current) onPatch({ interviewHelperPreparation: { status: 'failed', error: preparationFailureMessage(failureCode), ...(failureCode ? { code: failureCode } : {}) }, interviewHelperPreparationInputBinding: binding, interviewHelperPreparationRunId: manualAiRunId });
    }
    finally {
      if (localPreparationRunRef.current === manualAiRunId) localPreparationRunRef.current = null;
      if (operationRef.current?.runId === manualAiRunId) { operationRef.current = null; setRunBusy(false); }
    }
  }, [activeSnapshotId, data.interviewHelperJobUrl, data.interviewHelperPreparation, data.interviewHelperPreparationInputBinding, data.interviewHelperPreparationRecordId, data.interviewHelperPreparationRunId, id, loaded.status, runBusy, onPatch, persistedBundle, prepBrief, careerConvertingRef, preparationKey, verifiedPreparation.recordId]);
  // End the Prepare in flight. The node goes back to what it held before; the reply that still arrives is stale,
  // and is ignored. Steps that already finished keep what they saved.
  const cancelPrepare = useCallback(() => {
    const runId = localPreparationRunRef.current;
    if (!runId) return;
    const before = preparationBeforeRef.current?.runId === runId ? preparationBeforeRef.current : null;
    preparationOperationRef.current += 1;
    onPatch({ interviewHelperPreparation: before?.preparation ?? null, interviewHelperPreparationRecordId: before?.recordId ?? null, interviewHelperPreparationInputBinding: before?.binding ?? null, interviewHelperPreparationRunId: null });
    setPrepareNotice('Preparation cancelled. Anything already written was kept.');
    sendAndForget(() => window.interviewAppAPI?.cancelInterviewBrief?.({ nodeId: id, runId }));
    // A cancelled run may be paused: its hold has nothing left to resume, so it ends with the run.
    void resumeClaude([claudeInterviewPauseKey(runId)]);
  }, [id, onPatch]);
  const canPrepare = !runBusy && !careerConverting && loaded.status === 'ready' && bundleLoadStatus === 'ready' && preparationVerificationStatus !== 'loading' && !!canonicalInterviewJobUrl(data.interviewHelperJobUrl) && !!persistedBundle?.artifactId && !!persistedBundle?.digest;
  const preparationStatus = data.interviewHelperPreparation?.status;
  const preparationError = preparationFailureMessage(data.interviewHelperPreparation?.code);
  const locallyPreparing = preparationStatus === 'preparing' && localPreparationRunRef.current === data.interviewHelperPreparationRunId;
  // The status card owns this run's live activity and its Pause and Cancel buttons; the panel
  // only shows that it is preparing.
  usePublishJobRunStatus(id, locallyPreparing ? { label: 'Interview Helper', headline: 'Preparing interview brief', claudeRequestId: claudeInterviewPauseKey(data.interviewHelperPreparationRunId), pauseKeys: [claudeInterviewPauseKey(data.interviewHelperPreparationRunId)], onCancel: cancelPrepare } : null);
  usePublishJobRunStatus(`${id}:convert`, careerConverting ? { label: 'Interview Helper', headline: 'Converting career files', lines: ['Converting each file to text.'] } : null);
  const hasJob = !!data.interviewHelperApplicationBundle;
  const careerSummaryShown = importReady && !careerConverting;
  const careerNames = displayedCareerFilenames.join(', ');
  // A drop that would be ignored is not invited.
  const dropInvited = dropActive && !runBusy && !careerConverting;
  // Steps appear in order, and any step that already holds something stays on screen.
  const showPrepareStep = (importReady && hasJob) || !!data.interviewHelperPreparation || !!candidatePrepBrief || !!prepareNotice;
  const resumable = preparationStatus === 'preparing' || (preparationStatus === 'failed' && !!data.interviewHelperPreparationRunId);
  const verifyingSavedBrief = !!candidatePrepBrief && !prepBrief && preparationVerificationStatus === 'loading';
  const savedBriefUnverified = !!candidatePrepBrief && !prepBrief && preparationVerificationStatus === 'error';
  // A button is drawn only when it can run; while it cannot, the reason is text.
  const showPrepareButton = !locallyPreparing && canPrepare && !verifyingSavedBrief;
  const showPrepareSection = showPrepareStep && (!!prepBrief || locallyPreparing || showPrepareButton || verifyingSavedBrief || savedBriefUnverified || preparationStatus === 'failed' || !!prepareNotice);
  const prepareLabel = resumable ? 'Resume preparation' : prepBrief ? 'Prepare again' : 'Prepare interview';
  const qaPrepared = hasJob && (preparationStatus === 'preparing' || !!candidatePrepBrief);
  const roleLine = prepBrief?.role?.title ? `${prepBrief.role.title}${prepBrief.role.company ? ` at ${prepBrief.role.company}` : ''}` : '';
  const quietButton = 'rounded-md border border-violet-300/30 px-2 py-0.5 text-[11px] text-violet-100 hover:bg-violet-400/10 disabled:opacity-40';
  const iconButton = 'rounded-md p-1 text-white/55 hover:bg-white/10 hover:text-white disabled:opacity-40';
  return <div className="relative text-white lg:flex lg:h-full lg:min-h-0" data-testid="interview-helper-panel">
    {/* Setup and practice on the left, one step after another; the saved Q&A sits in the side panel once there is something to show. */}
    <div className="min-w-0 lg:flex-1 lg:overflow-y-auto"><div className="max-w-2xl space-y-4 p-4">
      <section className="space-y-2" aria-label="Career data">{careerSummaryShown
        ? <div data-career-drop className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${dropInvited ? 'border-emerald-300/80 bg-emerald-500/15' : 'border-emerald-400/30 bg-emerald-500/10'}`} onDragOver={nativeDragOver} onDragLeave={() => setDropActive(false)} onDrop={nativeDrop}>
          <p className="min-w-0 flex-1 truncate text-emerald-200" title={careerNames || undefined}><span aria-hidden="true">✓ </span>Career data{careerNames ? ` · ${careerNames}` : ''}</p>
          {dropInvited && <p role="status" className="shrink-0 font-semibold text-emerald-50">Drop to replace</p>}
          <button type="button" className={`${quietButton} shrink-0`} onClick={chooseCareerFiles} disabled={runBusy}>Replace…</button>
          <button type="button" className={`${iconButton} shrink-0`} onClick={clearImportedCareerSource} aria-label="Clear imported career source" title="Remove career data"><X size={14} aria-hidden="true" /></button>
        </div>
        : <div data-career-drop className={`rounded-lg border-2 border-dashed p-4 text-sm ${dropInvited ? 'border-emerald-300/80 bg-emerald-500/15 text-emerald-50' : 'border-violet-400/60 bg-violet-500/10 text-violet-100'}`} onDragOver={nativeDragOver} onDragLeave={() => setDropActive(false)} onDrop={nativeDrop}>
          <p className="font-semibold">Drop your career files</p>
          {dropInvited && <p role="status" className="mt-1 text-xs font-semibold">Drop to use these career files</p>}
          {!careerConverting && importReceipt?.status !== 'compiling' && <p className="mt-1 text-xs text-white/60">Any format; use your original career notes, not application documents.</p>}
          <button type="button" className="mt-2 rounded-md border border-violet-300/40 px-2 py-1 text-xs hover:bg-violet-400/10 disabled:opacity-40" onClick={chooseCareerFiles} disabled={runBusy || careerConverting}>Choose files…</button>
        </div>}
        {careerConverting && <p role="status" className="text-xs text-amber-100">Converting files to text…</p>}<CareerConversionList rows={careerConversion} onOpen={openConvertedText} />{data.interviewHelperCareerMode === 'import' && !careerSummaryShown && <button type="button" className="text-xs text-violet-200 underline disabled:opacity-50" onClick={clearImportedCareerSource} aria-label="Clear imported career source">Clear imported career source</button>}{careerInputError && <p role="alert" className="text-xs text-amber-100">{careerInputError}</p>}{careerRecoveryDiscard && <button type="button" className="text-xs text-violet-200 underline" onClick={discardCareerRecovery} disabled={runBusy}>Discard previous career recovery</button>}{importReceipt?.status === 'compiling' && <p role="status" className="text-xs text-amber-100">{localCareerRunRef.current === importReceipt.manualAiRunId ? 'Reading career files…' : 'Reading the career files was interrupted. Choose the same files again.'}</p>}{importReceipt?.status === 'failed' && <p role="alert" className="text-xs text-red-200">{safeReceiptError()} <button type="button" className="underline" onClick={chooseCareerFiles} disabled={runBusy}>Retry</button></p>}</section>
      {activeSnapshotId && loaded.status === 'loading' && <p role="status" className="text-xs text-white/50">Loading your career data…</p>}{activeSnapshotId && loaded.status === 'error' && <p role="alert" className="text-xs text-red-200">Your career data could not be read. Choose the files again.</p>}
      <JobStep id={id} data={data} onPatch={onPatch} importReady={importReady} persistedBundle={persistedBundle} bundleLoadStatus={bundleLoadStatus} prepBrief={prepBrief} invalidatePreparation={invalidatePreparation} appliedJobsFolder={appliedJobsFolder} onChooseAppliedJobsFolder={onChooseAppliedJobsFolder} />
      {showPrepareSection && <section className="space-y-2" aria-label="Prepare">
        {verifyingSavedBrief && <p role="status" className="text-[11px] text-white/55">Checking saved brief…</p>}{savedBriefUnverified && <p role="alert" className="text-[11px] text-amber-100">Saved brief could not be verified; prepare again.</p>}
        {prepBrief
          ? <div aria-label="Interview preparation ready" role="group" className="flex items-center gap-2 rounded-lg border border-emerald-400/30 bg-emerald-500/10 px-3 py-2 text-xs">
            <p className="min-w-0 flex-1 truncate text-emerald-200" title={`${answerCardCount ? `${answerCardCount} answers` : 'Research ready'}${roleLine ? ` · ${roleLine}` : ''}`}><BriefcaseBusiness size={13} className="mr-1 inline" aria-hidden="true" /><span aria-hidden="true">✓ </span>Prepared · {answerCardCount ? `${answerCardCount} answers` : 'Research ready'}{roleLine ? ` · ${roleLine}` : ''}</p>
            {showPrepareButton && <button type="button" className={`${quietButton} shrink-0`} onClick={prepare}>{prepareLabel}</button>}
          </div>
          : locallyPreparing
            ? <p role="status" className="text-xs text-violet-100">Preparing…</p>
            : showPrepareButton && <div className="space-y-1">
              <button type="button" className="rounded-md bg-violet-500/40 px-3 py-2 text-xs font-semibold text-violet-50 hover:bg-violet-500/50 disabled:opacity-50" onClick={prepare}>{prepareLabel}</button>
              {!resumable && <p className="text-[11px] text-white/60">Researches the job and writes this job's Q&A from your career data. Takes a few minutes.</p>}
            </div>}
        {preparationStatus === 'failed' && <p role="alert" className="text-[11px] text-red-200">{preparationError}</p>}{prepareNotice && preparationStatus !== 'failed' && <p role="status" className="text-[11px] text-amber-100">{prepareNotice}</p>}
        {prepBrief && prepBrief.warnings?.length > 0 && <p className="text-[11px] text-amber-100">Source warnings: {prepBrief.warnings.slice(0, 3).map(briefItemText).filter(Boolean).join(' · ')}</p>}
        {prepBrief && <details className="text-[11px] text-white/70"><summary className="cursor-pointer text-white/60">What the research found</summary>
          <div className="mt-1 space-y-1.5">{[['Researched themes', prepBrief.roleThemes], ['Likely questions', prepBrief.likelyQuestions], ['Submitted wording — reference, not career evidence', prepBrief.applicationPositioning]].map(([label, items]) => <div key={label}><p className="text-[10px] font-semibold uppercase text-white/45">{label}</p><p>{items.slice(0, 3).map(briefItemText).filter(Boolean).join(' · ') || 'None'}</p></div>)}
            <p className="text-amber-100">Confirm this career source matches the application you submitted. This bundle is a captured copy; replace it after editing the documents.</p></div></details>}
      </section>}
      <InterviewPracticePanel nodeId={id} briefRecordId={verifiedPreparation.recordId || null} snapshotId={activeSnapshotId || null} canonicalJobUrl={canonicalInterviewJobUrl(data.interviewHelperJobUrl) || null} bundleArtifactId={persistedBundle?.artifactId || null} bundleArtifactDigest={persistedBundle?.digest || null} ready={!!prepBrief && !!verifiedPreparation.recordId && bundleLoadStatus === 'ready' && !!activeSnapshotId && !!canonicalInterviewJobUrl(data.interviewHelperJobUrl)} disabled={runBusy || careerConverting || locallyPreparing} steering={typeof data.practiceSteering === 'string' ? data.practiceSteering : ''} onSteeringChange={text => onPatch({ practiceSteering: text })} />
    </div></div>
    <InterviewQaPanel onOpenGeneral={onOpenGeneral} nodeId={id} prepared={qaPrepared} snapshotId={activeSnapshotId} jobUrl={canonicalInterviewJobUrl(data.interviewHelperJobUrl) || null} bundleArtifactId={persistedBundle?.artifactId || null} refreshKey={`${preparationStatus}:${data.interviewHelperPreparationRecordId || ''}:${locallyPreparing}`} disabled={runBusy || locallyPreparing} />
  </div>;
});
