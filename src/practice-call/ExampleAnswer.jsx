import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, WandSparkles } from 'lucide-react';

const RING = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-300';
const COPIED_MS = 2000;

const validExample = value => (value && typeof value === 'object' && typeof value.text === 'string' && value.text.trim() ? value : null);

// "Hear a good answer" for one part of the replay: fetches an example answer on click (never on render),
// shows its transcript with a Copy button, and plays it in the candidate's voice when there is audio.
// `example` is the stored or fetched result for this question (the Replay keeps it per question),
// `onExample` hands a new result up, `mainPlaying` is whether the call recording plays, and
// `onPauseMain` pauses the call recording.
export default function ExampleAnswer({ questionTurnIndex, api, example = null, onExample, mainPlaying = false, onPauseMain }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [copied, setCopied] = useState(false);
  // "Hear" means hear: an answer fetched by a click plays as soon as it arrives; a stored one waits for play.
  const [playOnArrival, setPlayOnArrival] = useState(false);
  const audioRef = useRef(null);
  const aliveRef = useRef(true);
  const copyTimer = useRef(null);
  const shown = validExample(example);
  const audioUrl = shown && typeof shown.audioUrl === 'string' && shown.audioUrl ? shown.audioUrl : null;

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; clearTimeout(copyTimer.current); };
  }, []);
  // Starting the call recording pauses the example.
  useEffect(() => {
    if (!mainPlaying) return;
    const audio = audioRef.current;
    if (audio && !audio.paused) { try { audio.pause(); } catch { /* detached */ } }
  }, [mainPlaying]);
  // Another part's example is another request: the Replay keys this component by question, so its error, copied note
  // and play-on-arrival never carry over.

  if (!Number.isInteger(questionTurnIndex) || typeof api?.exampleAnswer !== 'function') return null;

  const request = async fresh => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.exampleAnswer(questionTurnIndex, { fresh });
      if (result?.error) { if (aliveRef.current) setError(String(result.error)); }
      else if (validExample(result?.example)) { if (aliveRef.current) setPlayOnArrival(true); onExample?.(questionTurnIndex, result.example); }
      else if (aliveRef.current) setError('No example answer came back. Try again.');
    } catch (failure) {
      if (aliveRef.current) setError(failure?.message || 'The example answer could not be written.');
    }
    if (aliveRef.current) setBusy(false);
  };

  const copy = async () => {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null;
    if (!shown || typeof clipboard?.writeText !== 'function') return;
    try {
      await clipboard.writeText(shown.text);
    } catch { return; }
    if (!aliveRef.current) return;
    setCopied(true);
    clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => { if (aliveRef.current) setCopied(false); }, COPIED_MS);
  };

  const buttonClass = `inline-flex items-center gap-1.5 rounded-lg border border-white/15 px-3 py-1.5 text-sm text-violet-100 hover:bg-white/5 disabled:opacity-50 ${RING}`;
  return <section aria-label="Hear a good answer" data-example-answer="true" className="space-y-3">
    {!shown && <button type="button" onClick={() => request(false)} disabled={busy} aria-busy={busy ? 'true' : undefined}
      aria-label={busy ? 'Writing an example answer' : 'Hear a good answer to this question'} data-example-button="true" className={buttonClass}>
      <WandSparkles size={16} aria-hidden="true" />{busy ? 'Writing an answer…' : 'Hear a good answer'}
    </button>}
    {shown && <div data-example-result="true" className="space-y-2 rounded-xl border border-white/10 bg-white/5 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-white/55">Example answer</h3>
        <button type="button" onClick={copy} aria-label="Copy the example answer" data-example-copy="true"
          className={`ml-auto inline-flex items-center gap-1 rounded-md border border-white/15 px-2.5 py-1 text-xs text-violet-100 hover:bg-white/5 ${RING}`}>
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}<span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <p aria-label="Example answer transcript" data-example-text="true" style={{ userSelect: 'text' }}
        className="select-text whitespace-pre-line text-base leading-relaxed text-white/90">{shown.text}</p>
      {audioUrl && <audio ref={audioRef} src={audioUrl} controls preload={playOnArrival ? 'auto' : 'none'} autoPlay={playOnArrival} aria-label="Example answer audio" data-example-audio="true"
        onPlay={() => onPauseMain?.()} className="w-full" />}
      {typeof shown.voiceNote === 'string' && shown.voiceNote && <p data-example-voice-note-fallback="true" className="text-sm text-white/55">{shown.voiceNote}</p>}
      {shown.voiceError && <p data-example-voice-note="true" className="text-sm text-white/55">{shown.voiceError}</p>}
      <button type="button" onClick={() => request(true)} disabled={busy} aria-busy={busy ? 'true' : undefined} data-example-fresh="true"
        aria-label={busy ? 'Writing a new example answer' : 'Write a new example answer'} className={buttonClass}>
        <WandSparkles size={14} aria-hidden="true" />{busy ? 'Writing an answer…' : 'Write a new one'}
      </button>
    </div>}
    {error && <p role="alert" data-example-error="true" className="rounded-lg border border-red-400/30 bg-red-500/15 px-3 py-2 text-sm text-red-100">{error}</p>}
  </section>;
}
