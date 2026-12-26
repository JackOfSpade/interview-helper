import React, { useEffect, useRef, useState } from 'react';
import { Clipboard, Save } from 'lucide-react';
import { clampDialogOffset } from './dialogOffset';
import { eventLogSnapshot, logEvent, screenMessages } from '../utils/eventLog';

// Kept until the app restarts (a new run id), even across closing and reopening the main window.
const DRAFT_KEY = 'interview-helper-bug-report-draft';
const DESCRIPTION_MAX = 20_000;
const currentRun = () => new URLSearchParams(window.location.search).get('run') || '';
const readDraft = () => {
  try {
    const stored = JSON.parse(window.localStorage.getItem(DRAFT_KEY) || 'null');
    return stored && stored.run === currentRun() && typeof stored.text === 'string' ? stored.text : '';
  } catch { return ''; }
};

/** What the window itself knows; the main process adds versions, states and logs. */
function rendererDetails(selectedIndex, dialogElement) {
  return {
    ...eventLogSnapshot(),
    screenMessages: screenMessages(document, dialogElement),
    windowWidth: window.innerWidth,
    windowHeight: window.innerHeight,
    selectedIndex: selectedIndex >= 0 ? selectedIndex : null,
    online: navigator.onLine,
  };
}

/** Mounted only while open, so each opening starts without the last result. */
export function BugReportDialog({ onClose, selectedIndex = -1 }) {
  const [description, setDescription] = useState(readDraft);
  const [busy, setBusy] = useState(null); // 'copy' | 'save'
  const [result, setResult] = useState(null); // { tone, text }
  const dialogRef = useRef(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const offsetRef = useRef(offset);
  useEffect(() => { offsetRef.current = offset; }, [offset]);
  const dragRef = useRef(null);

  const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });
  useEffect(() => {
    const onResize = () => {
      const element = dialogRef.current;
      if (!element) return;
      const { x, y } = offsetRef.current;
      const next = clampDialogOffset({ offsetX: x, offsetY: y, rect: element.getBoundingClientRect(), viewport: viewport() });
      if (next.x !== x || next.y !== y) setOffset(next);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const startDrag = (event) => {
    if (event.button !== 0 || event.isPrimary === false) return;
    if (event.target.closest?.('input, button, textarea, select, a')) return;
    const element = dialogRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, origin: offsetRef.current, rect };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* pointer already gone */ }
    event.preventDefault();
  };
  const moveDrag = (event) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    const { rect } = drag;
    const moved = { left: rect.left + dx, top: rect.top + dy, width: rect.width, height: rect.height };
    setOffset(clampDialogOffset({ offsetX: drag.origin.x + dx, offsetY: drag.origin.y + dy, rect: moved, viewport: viewport() }));
  };
  const endDrag = (event) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* already released */ }
  };

  useEffect(() => { try { window.localStorage.setItem(DRAFT_KEY, JSON.stringify({ run: currentRun(), text: description })); } catch { /* storage unavailable */ } }, [description]);
  useEffect(() => {
    const onKey = (event) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const tooLong = description.length > DESCRIPTION_MAX;

  const submit = async (mode) => {
    if (busy || tooLong) return;
    setBusy(mode);
    setResult(null);
    try {
      const api = window.interviewAppAPI;
      const args = { description, renderer: rendererDetails(selectedIndex, dialogRef.current) };
      const response = await (mode === 'copy' ? api.copyBugReport(args) : api.saveBugReport(args));
      if (!response?.success) {
        setResult({ tone: 'error', text: response?.error || 'The report could not be made.' });
      } else if (mode === 'save') {
        if (!response.canceled) setResult({ tone: 'ok', text: `Saved to ${response.savedPath}.` });
      } else if (response.delivery === 'file-pointer') {
        setResult({ tone: 'ok', text: `Saved to ${response.savedPath}. Its path and your description are on the clipboard: paste them to your AI assistant, which reads the file from there.` });
      } else {
        setResult({ tone: 'warn', text: `The report file could not be saved (${response.saveError}), so the whole report was copied to the clipboard instead.` });
      }
    } catch (error) {
      logEvent('ERROR bug report:', error);
      setResult({ tone: 'error', text: error?.message || 'The report could not be made.' });
    } finally { setBusy(null); }
  };

  const tone = { ok: 'border-emerald-400/30 bg-emerald-500/10 text-emerald-100', warn: 'border-amber-400/30 bg-amber-500/10 text-amber-100', error: 'border-red-400/30 bg-red-500/10 text-red-100' };
  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <form ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="bug-report-title" className="flex max-h-[calc(100vh-2rem)] w-full max-w-md flex-col gap-3 overflow-y-auto rounded-lg border border-white/15 bg-[#1b1924] p-4 shadow-2xl" style={{ transform: `translate(${offset.x}px, ${offset.y}px)` }} onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag} onSubmit={(event) => { event.preventDefault(); void submit('copy'); }}>
      <h2 id="bug-report-title" className="cursor-grab select-none text-sm font-semibold text-white active:cursor-grabbing" style={{ touchAction: 'none' }}>Report a bug</h2>
      <div>
        <label htmlFor="bug-report-description" className="block text-[10px] font-semibold uppercase text-white/45">What went wrong? <span className="font-normal normal-case text-white/35">(optional)</span></label>
        <textarea id="bug-report-description" autoFocus className="mt-1 h-28 w-full resize-none rounded-md border border-white/15 bg-[#0f0e14] p-2 text-sm text-white placeholder:text-white/40 focus:border-violet-400/60 focus:outline-none" placeholder="What you did, what you expected, and what happened instead…" value={description} onChange={event => setDescription(event.target.value)} />
        {tooLong && <p className="mt-1 text-xs text-amber-300">The description is too long ({description.length.toLocaleString()} characters; the limit is {DESCRIPTION_MAX.toLocaleString()}).</p>}
      </div>
      <p className="text-[11px] leading-snug text-white/45">The report holds app versions and logs, your interviews (names, job links, career file names, folder paths), practice call transcripts and debug logs, which can quote your career data, questions and answers, messages on screen and buttons pressed. Keys, passwords and tokens are masked. Recordings are not included.</p>
      {result && <p role={result.tone === 'error' ? 'alert' : 'status'} className={`break-words rounded-md border px-2 py-1.5 text-xs ${tone[result.tone]}`}>{result.text}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="px-3 py-1.5 text-xs text-white/60 hover:text-white" onClick={onClose}>{result?.tone === 'ok' ? 'Done' : 'Cancel'}</button>
        <button type="button" disabled={Boolean(busy) || tooLong} className="flex items-center gap-1.5 rounded-md border border-white/15 px-3 py-1.5 text-xs text-white/80 hover:bg-white/5 disabled:opacity-50" onClick={() => submit('save')}><Save size={13} />{busy === 'save' ? 'Saving…' : 'Save to file…'}</button>
        <button type="submit" disabled={Boolean(busy) || tooLong} title="Saves the full report to a file and copies its path, not the report text, to the clipboard." className="flex items-center gap-1.5 rounded-md bg-violet-500/30 px-3 py-1.5 text-xs text-violet-50 hover:bg-violet-500/40 disabled:opacity-50"><Clipboard size={13} />{busy === 'copy' ? 'Copying…' : 'Copy to clipboard'}</button>
      </div>
    </form>
  </div>;
}
