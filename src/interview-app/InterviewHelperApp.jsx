import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Bug, Library, Mic, Plus, Settings, Trash2 } from 'lucide-react';
import './interviewApp.css';
import { InterviewHelperPanel } from './InterviewHelperPanel';
import { BugReportDialog } from './BugReportDialog';
import { TextSizeControl } from './TextSizeControl';
import { SettingsDialog } from './SettingsDialog';
import { AiModelNotices } from './AiModelNotices';
import { installEventCapture, logEvent } from '../utils/eventLog';
import { ClaudePauseNotice } from '../components/ClaudePauseNotice';
import { JobRunStatusSection } from '../components/ClaudeRunStatus';
import { generateId } from '../utils/idGenerator';
import { GeneralQaView } from './GeneralQaView';
import { RehearsalPanel } from './RehearsalPanel';
import { GENERAL_QA_VIEW, addInterview, addRehearsal, interviewTitle, isRehearsal, patchInterview, removeInterview, renameInterview } from './sessions';

const EMPTY_STATE = Object.freeze({ version: 1, sessions: [], selectedId: null, appliedJobsFolder: null, generalCareer: null });
// Every interview stays mounted (hidden when not selected) so one that is still
// preparing keeps its running state while another is on screen.
function InterviewHost({ session, sessions, visible, commit, appliedJobsFolder, onChooseAppliedJobsFolder, onOpenGeneral }) {
  const { id } = session;
  const onPatch = useCallback((patch) => { commit(current => patchInterview(current, id, patch)); return true; }, [commit, id]);
  const rehearsal = isRehearsal(session);
  return <div hidden={!visible} className={visible ? 'lg:flex lg:h-full lg:min-h-0 lg:flex-col' : ''}>
    <div className="shrink-0 px-4 pt-4">
      <input id={`interview-name-${id}`} aria-label={rehearsal ? 'Rehearsal name' : 'Interview name'} className="w-full max-w-2xl rounded-md border border-transparent bg-transparent px-1 py-0.5 text-xl font-semibold text-white placeholder:text-white/40 hover:border-white/10 focus:border-violet-300/50 focus:bg-white/[0.04] focus:outline-none" value={session.title} placeholder={interviewTitle({ ...session, title: '' }, sessions)} onChange={event => commit(current => renameInterview(current, id, event.target.value))} /></div>
    <div className="lg:min-h-0 lg:flex-1">{rehearsal
      ? <RehearsalPanel id={id} data={session.data} sessions={sessions} visible={visible} onPatch={onPatch} onOpenGeneral={onOpenGeneral} />
      : <InterviewHelperPanel id={id} data={session.data} onPatch={onPatch} appliedJobsFolder={appliedJobsFolder} onChooseAppliedJobsFolder={onChooseAppliedJobsFolder} onOpenGeneral={onOpenGeneral} />}</div>
  </div>;
}

export default function InterviewHelperApp() {
  const [state, setState] = useState(EMPTY_STATE);
  const [status, setStatus] = useState(() => (typeof window.interviewAppAPI?.loadState === 'function' ? 'loading' : 'error'));
  const [notice, setNotice] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [reportingBug, setReportingBug] = useState(false);
  const closeBugReport = useCallback(() => setReportingBug(false), []);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  // Settings… on the App menu (⌘,) opens the same dialog.
  useEffect(() => window.interviewAppAPI?.onOpenSettings?.(() => setSettingsOpen(true)), []);
  const stateRef = useRef(EMPTY_STATE);
  const writeQueue = useRef(Promise.resolve());
  // A write is waiting to start: it will read the newest state, so another one is not needed.
  const writePending = useRef(false);
  // True once the saved list has been read: until then the state is a placeholder that must never be written over it.
  const loadedRef = useRef(false);

  // Bug reports include what happened in this window; see utils/eventLog.js.
  useEffect(() => installEventCapture(window), []);
  useEffect(() => { if (notice) logEvent('notice shown:', notice); }, [notice]);

  useEffect(() => {
    let disposed = false;
    const api = window.interviewAppAPI;
    if (typeof api?.loadState !== 'function') return undefined;
    api.loadState().then((loaded) => {
      if (disposed) return;
      stateRef.current = { ...EMPTY_STATE, ...loaded };
      loadedRef.current = true;
      setState(stateRef.current);
      setStatus('ready');
    }).catch((error) => { if (!disposed) { setNotice(error?.message || 'Your saved interviews could not be read.'); setStatus('error'); } });
    return () => { disposed = true; };
  }, []);

  // Every change is written in order; there is no separate Save. One write at most waits behind the
  // one that is out, and it sends the newest state, so a burst of keystrokes costs one more write.
  const commit = useCallback((update) => {
    const next = update(stateRef.current);
    if (next === stateRef.current) return;
    stateRef.current = next;
    setState(next);
    if (writePending.current) return;
    writePending.current = true;
    writeQueue.current = writeQueue.current.then(() => {
      writePending.current = false;
      return window.interviewAppAPI.saveState(stateRef.current);
    }).catch(() => {
      setNotice('The last change could not be saved to disk. It is kept in this window; change something again to retry.');
    });
  }, []);

  // Closing the window or quitting the app: the main process asks for the newest state and waits.
  // A field that saves when it loses focus is given the chance first, and the write skips the queue,
  // which may still be waiting on an earlier one. Nothing is written before the saved list was read.
  useEffect(() => {
    const api = window.interviewAppAPI;
    if (typeof api?.onSaveStateNow !== 'function') return undefined;
    return api.onSaveStateNow(async () => {
      try {
        window.document.activeElement?.blur?.();
        await new Promise(resolve => setTimeout(resolve, 0));
        if (loadedRef.current) await api.saveState(stateRef.current);
      } catch { /* the main process still writes what it already has */ }
      finally { api.stateSavedNow?.(); }
    });
  }, []);

  // The interview list as a file the person keeps, and back from one.
  const saveToFile = async () => {
    setNotice(null);
    try {
      await writeQueue.current;
      const result = await window.interviewAppAPI.saveStateToFile();
      if (result?.saved) setNotice(`Saved your interviews to "${result.fileName}". Q&A, career data and recordings stay in the app.`);
    } catch (error) { setNotice(error?.message || 'Your interviews could not be saved to that file.'); }
  };
  const loadFromFile = async () => {
    setNotice(null);
    try {
      await writeQueue.current;
      const result = await window.interviewAppAPI.loadStateFromFile();
      if (!result?.state) return;
      stateRef.current = { ...EMPTY_STATE, ...result.state };
      setState(stateRef.current);
      setNotice(`Loaded ${result.loaded} from the file. The list from before is kept as a backup in the app's data folder.`);
    } catch (error) { setNotice(error?.message || 'That file could not be loaded.'); }
  };

  // Save and Load live in the File menu. The newest handlers are reached through a ref, so the
  // menu listener is attached once.
  const fileCommands = useRef({});
  useEffect(() => { fileCommands.current = { save: saveToFile, load: loadFromFile }; });
  useEffect(() => window.interviewAppAPI?.onFileCommand?.((command) => { if (status === 'ready') void fileCommands.current[command]?.(); }), [status]);

  const selected = state.sessions.find(session => session.id === state.selectedId) || null;
  const selectedId = selected?.id || null;
  // With no interview to show (a first launch, or the last one deleted) the General Q&A page is what is on screen.
  const generalSelected = state.selectedId === GENERAL_QA_VIEW || (!selected && !state.sessions.length);
  const openGeneral = useCallback(() => commit(current => (current.selectedId === GENERAL_QA_VIEW ? current : { ...current, selectedId: GENERAL_QA_VIEW })), [commit]);
  const changeGeneralCareer = useCallback(generalCareer => commit(current => ({ ...current, generalCareer })), [commit]);

  const newInterview = () => commit(current => addInterview(current, { id: generateId() }));
  const newRehearsal = () => commit(current => addRehearsal(current, { id: generateId() }));
  const chooseFolder = useCallback(async () => {
    try {
      const folder = await window.interviewAppAPI.chooseAppliedJobsFolder();
      if (folder) commit(current => ({ ...current, appliedJobsFolder: folder }));
    } catch (error) { setNotice(error?.message || 'The Applied Jobs folder could not be chosen.'); }
  }, [commit]);
  // Only once the shorter list is on disk: an interview that would come back keeps its files.
  const deleteInterviewFiles = async (session) => {
    try {
      await writeQueue.current;
      await window.interviewAppAPI.saveState(stateRef.current);
      await window.interviewAppAPI.deleteInterviewData?.({ id: session.id, data: session.data });
    } catch { setNotice(`The ${isRehearsal(session) ? 'rehearsal' : 'interview'} was removed, but its saved data could not all be deleted.`); }
    // A rehearsal on screen may still list the questions that went with it.
    window.dispatchEvent(new window.CustomEvent('interview-qa-changed', { detail: { nodeId: session.id } }));
  };
  const deleteInterview = async (session) => {
    if (deleting) return;
    if (!window.confirm(isRehearsal(session)
      ? `Delete "${interviewTitle(session, state.sessions)}" from this list? Its recordings and feedback are permanently deleted. Your saved answers, and how well you know each one, are kept.`
      : `Delete "${interviewTitle(session, state.sessions)}" from this list? Its practice calls and feedback, saved Q&A, research, job listing and career data are permanently deleted. Anything another interview or General Q&A uses is kept.`)) return;
    setDeleting(session.id);
    try {
      if ((await window.electronAPI?.interviewCallRunning?.({ nodeId: session.id }))?.busy) {
        setNotice(`End the call for this ${isRehearsal(session) ? 'rehearsal' : 'interview'} before deleting it.`);
        return;
      }
      // Stop anything still running for it before it leaves the list.
      await window.electronAPI?.cancelNodeTaskAndWait?.(session.id, 'node-deleted');
      window.electronAPI?.cancelNodeTask?.(session.id, 'node-deleted');
      commit(current => removeInterview(current, session.id));
      await deleteInterviewFiles(session);
    } catch { setNotice(`That ${isRehearsal(session) ? 'rehearsal' : 'interview'} is still finishing a task. Try deleting it again in a moment.`); }
    finally { setDeleting(null); }
  };

  if (status === 'loading') return <main role="status" className="min-h-screen bg-[#111018] p-4 text-sm text-violet-100">Loading your interviews…</main>;
  if (status === 'error') return <main role="alert" className="min-h-screen bg-[#111018] p-4 text-sm text-red-200">{notice || 'Interview Helper could not start in this window.'}</main>;

  const interviews = state.sessions.filter(session => !isRehearsal(session));
  const rehearsals = state.sessions.filter(isRehearsal);
  const sessionRow = session => {
    const current = !generalSelected && session.id === selectedId;
    return <li key={session.id} className={`group flex items-center gap-1 rounded-md px-2 py-1.5 text-xs ${current ? 'bg-violet-500/20 text-white' : 'text-white/70 hover:bg-white/5'}`}>
      <button type="button" aria-current={current ? 'page' : undefined} className="min-w-0 flex-1 truncate text-left" onClick={() => commit(previous => ({ ...previous, selectedId: session.id }))}>{interviewTitle(session, state.sessions)}</button>
      <button type="button" aria-label={`Delete ${interviewTitle(session, state.sessions)}`} className="shrink-0 text-white/30 hover:text-red-300 disabled:opacity-40" onClick={() => deleteInterview(session)} disabled={deleting === session.id}><Trash2 size={13} /></button>
    </li>;
  };

  return <div className="flex h-full bg-[#111018] text-white">
    <aside className="flex w-60 shrink-0 flex-col border-r border-white/10 bg-[#16141c]" aria-label="Interviews">
      {/* The window's title bar already names the app, so the heading is for screen readers only. */}<h1 className="sr-only">Interview Helper</h1>
      <div className="shrink-0 p-2 pb-0">
        <button type="button" aria-current={generalSelected ? 'page' : undefined} className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-xs ${generalSelected ? 'bg-violet-500/20 text-white' : 'text-white/70 hover:bg-white/5'}`} onClick={openGeneral}><Library size={13} aria-hidden="true" />General Q&A</button>
        <p className="px-2 pb-0 pt-3 text-[10px] font-semibold uppercase text-white/45">Interviews</p>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
      <ul className="p-2" aria-label="Interviews">
        {interviews.map(sessionRow)}
        {!interviews.length && <li className="p-2 text-xs text-white/50">No interviews yet.</li>}
      </ul>
      {rehearsals.length > 0 && <>
        <p className="px-4 pt-1 text-[10px] font-semibold uppercase text-white/45">Rehearsals</p>
        <ul className="p-2" aria-label="Rehearsals">{rehearsals.map(sessionRow)}</ul>
      </>}
      </div>
      <div className="space-y-1 border-t border-white/10 p-2">
        <button type="button" className="flex w-full items-center gap-1.5 rounded-md bg-violet-500/20 px-2 py-1.5 text-xs text-violet-100 hover:bg-violet-500/30" onClick={newInterview}><Plus size={13} />New interview</button>
        <button type="button" className="flex w-full items-center gap-1.5 rounded-md bg-violet-500/20 px-2 py-1.5 text-xs text-violet-100 hover:bg-violet-500/30" title="Practise saying your saved answers from memory" onClick={newRehearsal}><Mic size={13} />New rehearsal</button>
        <button type="button" className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-white/60 hover:bg-white/5" onClick={() => setReportingBug(true)}><Bug size={13} />Report a bug…</button>
        <button type="button" className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-white/60 hover:bg-white/5" onClick={() => setSettingsOpen(true)}><Settings size={13} />Settings…</button>
        <TextSizeControl onError={setNotice} />
      </div>
    </aside>
    <main className="flex min-w-0 flex-1 flex-col">
      {notice && <p role="status" className="flex items-start gap-2 border-b border-amber-400/20 bg-amber-500/10 px-4 py-2 text-xs text-amber-100"><span className="flex-1">{notice}</span><button type="button" className="underline" onClick={() => setNotice(null)}>Dismiss</button></p>}
      <div className="space-y-2 px-4 pt-3 empty:hidden"><ClaudePauseNotice /><AiModelNotices onError={setNotice} /><JobRunStatusSection /></div>
      <div className="min-h-0 flex-1 overflow-y-auto lg:overflow-hidden">
        <GeneralQaView sessions={state.sessions} generalCareer={state.generalCareer} onGeneralCareerChange={changeGeneralCareer} visible={generalSelected} titleOf={interviewTitle} />
        {state.sessions.map(session => <InterviewHost key={session.id} session={session} sessions={state.sessions} visible={!generalSelected && session.id === selectedId} commit={commit} appliedJobsFolder={state.appliedJobsFolder} onChooseAppliedJobsFolder={chooseFolder} onOpenGeneral={openGeneral} />)}
        {!selected && !generalSelected && <div className="p-6 text-sm text-white/60"><p>Create an interview to get started, or import one you set up in Infinite Canvas.</p></div>}
      </div>
    </main>
    {settingsOpen && <SettingsDialog onClose={closeSettings} onError={setNotice} />}
    {reportingBug && <BugReportDialog onClose={closeBugReport} selectedIndex={generalSelected ? -1 : state.sessions.findIndex(session => session.id === selectedId)} />}
  </div>;
}
