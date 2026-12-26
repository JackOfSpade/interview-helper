import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { X } from 'lucide-react';
import { InterviewApplicationPicker } from '../components/InterviewApplicationPicker';
import { usePublishJobRunStatus } from '../hooks/usePublishJobRunStatus';
import { getClaudeTaskActivity, subscribeClaudeTaskActivity } from '../utils/claudeTaskActivityStore';
import { generateId } from '../utils/idGenerator';
import { canonicalInterviewJobUrl } from '../utils/interviewHelper';
import ListingSummary from './ListingSummary';
import { useListingSummary } from './useListingSummary';
import { boundedText, bundleDisplayChanged, clearPreparationState, clearTypedJobResult, projectBundle, sendAndForget, typedJobKind, typedJobNotes, LISTING_SOURCE_TAG, LISTING_SOURCE_TEXT, TYPED_JOB_MAX } from './panelState';

const quietButton = 'rounded-md border border-violet-300/30 px-2 py-0.5 text-[11px] text-violet-100 hover:bg-violet-400/10 disabled:opacity-40';
const iconButton = 'rounded-md p-1 text-white/55 hover:bg-white/10 hover:text-white disabled:opacity-40';

/**
 * The job step: the chosen job's summary line, and the chooser for an application or a typed job. It stays mounted while
 * the step is not drawn, so what was typed and a search in flight are kept.
 */
export function JobStep({ id, data, onPatch, importReady, persistedBundle, bundleLoadStatus, prepBrief, invalidatePreparation, appliedJobsFolder, onChooseAppliedJobsFolder }) {
  const [bundlePickerError, setBundlePickerError] = useState(null);
  const [typedText, setTypedText] = useState(() => (typeof data.interviewHelperTypedJob === 'string' ? data.interviewHelperTypedJob.slice(0, TYPED_JOB_MAX) : ''));
  const [typedBusy, setTypedBusy] = useState(false);
  // The run in flight: names its live activity and is what Cancel ends.
  const [typedRunId, setTypedRunId] = useState(null);
  const typedRunRef = useRef(null);
  const [typedError, setTypedError] = useState(null);
  // The job chooser is open again over a chosen job (Change).
  const [jobChoosing, setJobChoosing] = useState(false);
  const bundleOperationRef = useRef(0);
  const listingSummary = useListingSummary(id, bundleLoadStatus === 'ready' ? persistedBundle?.artifactId || null : null);
  // The bundle picker awaits a native dialog; it must judge the node as it is
  // when the dialog returns, not as it was when the button was clicked.
  const persistedBundleRef = useRef(null);
  const bundleLoadStatusRef = useRef('idle');
  useLayoutEffect(() => { persistedBundleRef.current = persistedBundle; bundleLoadStatusRef.current = bundleLoadStatus; });
  // Shared by the folder picker and the typed job: validate the reply, then
  // adopt it exactly the same way. Returns false when a newer operation won.
  const adoptBundleReply = useCallback((reply, extraPatch = null) => {
    const bundle = projectBundle(reply);
    if (!bundle) throw new Error('The selected application bundle could not be verified.');
    // The chosen bundle is the only source of the job URL: its official
    // posting URL always replaces whatever was saved before (or clears it).
    const returnedUrl = canonicalInterviewJobUrl(reply?.jobUrl);
    const urlUnchanged = canonicalInterviewJobUrl(data.interviewHelperJobUrl) === returnedUrl;
    const current = persistedBundleRef.current;
    // Re-picking the same content-addressed bundle with the same URL must not
    // discard a finished brief.
    if (current?.artifactId === bundle.artifactId && current?.digest === bundle.digest && urlUnchanged && bundleLoadStatusRef.current === 'ready') {
      if (bundleDisplayChanged(current, bundle) || extraPatch) onPatch({ ...(bundleDisplayChanged(current, bundle) ? { interviewHelperApplicationBundle: bundle } : {}), ...(extraPatch || {}) });
      return true;
    }
    invalidatePreparation();
    onPatch({ interviewHelperApplicationBundle: bundle, interviewHelperJobUrl: returnedUrl, ...clearPreparationState(), ...(extraPatch || clearTypedJobResult()) });
    return true;
  }, [data.interviewHelperJobUrl, invalidatePreparation, onPatch]);
  const chooseBundle = useCallback(async (folderToken) => {
    if (typedBusy || typeof folderToken !== 'string' || !window.electronAPI?.selectInterviewApplicationFolder) return false;
    const token = ++bundleOperationRef.current;
    setBundlePickerError(null);
    try {
      const reply = await window.electronAPI.selectInterviewApplicationFolder({ nodeId: id, token: folderToken });
      if (token !== bundleOperationRef.current || reply?.cancelled) return false;
      if (reply?.success === false) throw new Error(reply.error || 'The selected application could not be read. Try again.');
      return adoptBundleReply(reply);
    } catch (failure) {
      if (token === bundleOperationRef.current) setBundlePickerError(failure?.message || 'The selected application could not be read. Try again.');
      return false;
    }
  }, [adoptBundleReply, id, typedBusy]);
  // Always write a made-up stand-in listing for a company and role, never a real posting (a link is still read).
  const generateListing = data.interviewHelperTypedJobGenerate === true;
  const resolveTypedJob = useCallback(async () => {
    const text = typedText.trim();
    if (typedBusy || !text || text.length > TYPED_JOB_MAX || typeof window.interviewAppAPI?.resolveInterviewTypedJob !== 'function') return false;
    const token = ++bundleOperationRef.current;
    const runId = `typed-${generateId()}`.replace(/[^A-Za-z0-9_-]/gu, '-').slice(0, 64);
    typedRunRef.current = runId; setTypedRunId(runId);
    setTypedBusy(true); setTypedError(null); setBundlePickerError(null);
    try {
      const reply = await window.interviewAppAPI.resolveInterviewTypedJob({ nodeId: id, text, runId, ...(generateListing ? { generate: true } : {}) });
      if (token !== bundleOperationRef.current) return false;
      // Cancelled by the person: back to the box as it was, with no error.
      if (reply?.cancelled && reply?.success !== false) return false;
      if (reply?.success === false || reply?.cancelled) throw new Error(reply?.error || reply?.userMessage || 'The job could not be found. Try again.');
      const kind = typedJobKind(reply?.kind);
      if (!kind) throw new Error('The job could not be verified. Try again.');
      return adoptBundleReply(reply, { interviewHelperTypedJob: text, interviewHelperTypedJobKind: kind, interviewHelperTypedJobNotes: typedJobNotes(reply.notes) });
    } catch (failure) {
      if (token === bundleOperationRef.current) setTypedError(boundedText(failure?.userMessage, 500) || boundedText(failure?.message, 500) || 'The job could not be found. Try again.');
      return false;
    } finally {
      if (typedRunRef.current === runId) { typedRunRef.current = null; setTypedRunId(null); }
      if (token === bundleOperationRef.current) setTypedBusy(false);
    }
  }, [adoptBundleReply, generateListing, id, typedBusy, typedText]);
  // End the run in flight. The box unlocks at once; a reply that still arrives is stale and ignored.
  const cancelTypedJob = useCallback(() => {
    const runId = typedRunRef.current;
    if (!runId) return;
    typedRunRef.current = null; setTypedRunId(null);
    bundleOperationRef.current += 1;
    setTypedBusy(false); setTypedError(null);
    sendAndForget(() => window.interviewAppAPI?.cancelInterviewTypedJob?.({ nodeId: id, runId }));
  }, [id]);
  // Reached through the dropdown's "None" option; nothing on disk is touched.
  const clearBundle = useCallback(() => {
    if (!data.interviewHelperApplicationBundle) return false;
    // Fence an open picker so it cannot restore the cleared bundle afterwards.
    bundleOperationRef.current += 1;
    // A typed-job resolve still in flight is now stale and its finally will not clear the busy state.
    setTypedBusy(false);
    setBundlePickerError(null);
    invalidatePreparation();
    onPatch({ interviewHelperApplicationBundle: null, interviewHelperJobUrl: null, ...clearPreparationState(), ...clearTypedJobResult() });
    return true;
  }, [data.interviewHelperApplicationBundle, invalidatePreparation, onPatch]);
  // The status card draws this run's live stages from the activity feed; the box shows the current one.
  const typedActivityKey = typedRunId ? `interview-typed:${typedRunId}` : null;
  const claudeActivity = useSyncExternalStore(subscribeClaudeTaskActivity, getClaudeTaskActivity, getClaudeTaskActivity);
  const typedStage = (typedActivityKey && claudeActivity.tasks?.[typedActivityKey]?.stage) || 'Starting';
  usePublishJobRunStatus(`${id}:typed`, typedBusy ? { label: 'Interview Helper · Finding the job', headline: 'Finding the job', claudeRequestId: typedActivityKey, onCancel: typedActivityKey ? cancelTypedJob : null } : null);
  const typedKind = persistedBundle ? typedJobKind(data.interviewHelperTypedJobKind) : null;
  const listingSourceShown = persistedBundle?.listingSource || null;
  const shownTypedNotes = typedKind ? typedJobNotes(data.interviewHelperTypedJobNotes) : [];
  const hasJob = !!data.interviewHelperApplicationBundle;
  // A job that was removed or replaced by any route closes a chooser that was open over the old one.
  const jobKey = persistedBundle?.artifactId || null;
  const [seenJobKey, setSeenJobKey] = useState(jobKey);
  if (seenJobKey !== jobKey) { setSeenJobKey(jobKey); if (jobChoosing) setJobChoosing(false); }
  const jobChooserOpen = !hasJob || jobChoosing;
  const typedIsLink = /^(https?:\/\/|www\.)\S+$/iu.test(typedText.trim());
  const folderName = appliedJobsFolder ? String(appliedJobsFolder).split(/[\\/]/u).filter(Boolean).pop() || appliedJobsFolder : '';
  // Where focus goes once the job step has redrawn, so a keyboard user is not dropped at the top of the page.
  const jobFocusRef = useRef(null);
  const chooserRef = useRef(null);
  const changeJobRef = useRef(null);
  const typedBoxRef = useRef(null);
  useEffect(() => {
    const target = jobFocusRef.current;
    if (!target) return;
    const node = target === 'chooser' ? chooserRef.current?.querySelector('select, button, input, textarea') : target === 'change' ? changeJobRef.current : typedBoxRef.current;
    if (node) { node.focus(); jobFocusRef.current = null; }
  }, [jobChoosing, hasJob]);
  const closeChooser = () => { jobFocusRef.current = 'change'; setTypedText(''); setJobChoosing(false); };
  const openChooser = () => { jobFocusRef.current = 'chooser'; setTypedText(''); setJobChoosing(true); };
  const chooseBundleAndClose = async token => { const accepted = await chooseBundle(token); if (accepted !== false) closeChooser(); return accepted; };
  const removeJob = async () => { const removed = await clearBundle(); if (removed) { jobFocusRef.current = 'textarea'; setTypedText(''); setJobChoosing(false); } return removed; };
  const submitTypedJob = async () => { if (await resolveTypedJob()) closeChooser(); };
  const listingTag = listingSourceShown || (typedKind === 'generated' ? 'generated' : null);
  // Steps appear in order, and a step that already holds something stays on screen.
  if (!(importReady || hasJob || typedBusy || typedError)) return null;
  return <section className="space-y-2" aria-label="The job">
    {hasJob && <>
      <div data-testid="job-summary" className="flex items-center gap-2 rounded-lg border border-emerald-400/30 bg-emerald-500/10 px-3 py-2 text-xs" title={persistedBundle?.integritySummary || undefined}>
        <p className="min-w-0 flex-1 truncate text-emerald-200" title={persistedBundle?.label || undefined}><span aria-hidden="true">✓ </span>Job · {persistedBundle?.label || 'Selected application bundle'}{bundleLoadStatus === 'loading' ? ' · checking…' : ''}</p>
        {listingTag && <span role="status" aria-label="Job listing source" data-listing-source={listingTag} data-testid={listingTag === 'generated' ? 'typed-job-generated' : undefined} title={LISTING_SOURCE_TEXT[listingTag]} className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] ${listingTag === 'generated' ? 'border-amber-400/30 bg-amber-500/10 text-amber-100' : 'border-emerald-400/20 text-emerald-100/80'}`}>{LISTING_SOURCE_TAG[listingTag]}</span>}
        {!jobChoosing && <button ref={changeJobRef} type="button" className={`${quietButton} shrink-0`} onClick={openChooser} disabled={typedBusy}>Change</button>}
        <button type="button" className={`${iconButton} shrink-0`} onClick={removeJob} disabled={typedBusy} aria-label="Remove job" title="Remove job"><X size={14} aria-hidden="true" /></button>
      </div>
      {shownTypedNotes.map((note, index) => <p key={index} role="status" className="text-[11px] text-white/60">{note}</p>)}
      {persistedBundle && !canonicalInterviewJobUrl(data.interviewHelperJobUrl) && <p role="status" className="text-[11px] text-amber-100">This application has no job posting link, so preparation cannot research it. Regenerate the application, then choose it again.</p>}
      {bundleLoadStatus === 'error' && <p role="alert" className="text-[11px] text-red-200">The selected application bundle is unavailable, changed, or cannot be checked in this app version. Replace it to prepare.</p>}
      {!jobChooserOpen && <ListingSummary listing={listingSummary} folded={!!prepBrief} />}
    </>}
    {jobChooserOpen && <div ref={chooserRef} className="space-y-2">
      {appliedJobsFolder
        ? <>
          <InterviewApplicationPicker key={appliedJobsFolder} nodeId={id} selectedLabel={persistedBundle?.label} disabled={typedBusy} hasSelection={hasJob} onSelect={chooseBundleAndClose} onClear={removeJob} />
          <p className="truncate text-[11px] text-white/50" title={appliedJobsFolder}>from {folderName}{onChooseAppliedJobsFolder && <> · <button type="button" className="text-violet-200 underline disabled:opacity-50" onClick={onChooseAppliedJobsFolder}>Change folder</button></>}</p>
        </>
        : onChooseAppliedJobsFolder && <div><button type="button" className={quietButton} title="Choose the folder that holds your generated applications" onClick={onChooseAppliedJobsFolder}>Choose Applied Jobs folder…</button></div>}
      {(appliedJobsFolder || onChooseAppliedJobsFolder) && <p className="text-[11px] text-white/40" aria-hidden="true">or</p>}
      <textarea ref={typedBoxRef} className="block w-full max-w-md resize-none rounded-md border border-white/10 bg-black/30 px-2 py-1.5 text-xs text-white placeholder:text-white/40 disabled:opacity-50" style={{ fieldSizing: 'content' }} rows={1} maxLength={TYPED_JOB_MAX} value={typedText} disabled={typedBusy} placeholder="Paste a job link, or type company and role" aria-label="Job link, or company and role"
        onChange={event => { const next = event.target.value.slice(0, TYPED_JOB_MAX); setTypedText(next); setTypedError(null); onPatch({ interviewHelperTypedJob: next }); }} />
      {typedText.trim() && !typedIsLink && !typedBusy && <label className="flex items-center gap-1.5 text-[11px] text-white/70"><input type="checkbox" checked={generateListing} aria-label="Make up a listing instead of using a real posting" onChange={event => onPatch({ interviewHelperTypedJobGenerate: event.target.checked })} /><span>Make up a listing, don't use a real posting</span></label>}
      {typedText.trim() && !typedBusy && <button type="button" className="rounded-md bg-violet-500/30 px-3 py-1.5 text-xs font-medium text-violet-50 hover:bg-violet-500/40 disabled:opacity-50" onClick={submitTypedJob} disabled={!window.interviewAppAPI?.resolveInterviewTypedJob}>Use this job</button>}
      {typedBusy && <div className="flex items-center gap-2"><p role="status" className="min-w-0 flex-1 text-[11px] text-white/60">{typedStage}…</p>{typedRunId && <button type="button" className="rounded-md border border-white/15 px-2 py-1 text-xs text-white/70 hover:bg-white/10" onClick={cancelTypedJob}>Cancel</button>}</div>}
      {typedError && <div role="alert" data-testid="typed-job-error" className="rounded-md border border-amber-400/40 bg-amber-500/10 p-2 text-[11px] text-amber-100"><p className="font-semibold">This job was not used.</p><p>{typedError}</p>{persistedBundle?.label && <p className="mt-1 text-amber-100/70">Still selected: {persistedBundle.label}</p>}</div>}
      {hasJob && jobChoosing && !typedBusy && <button type="button" className="text-[11px] text-violet-200 underline" onClick={closeChooser}>Keep current job</button>}
    </div>}
    {bundlePickerError && <p role="alert" className="text-[11px] text-red-200">{bundlePickerError}</p>}
  </section>;
}
