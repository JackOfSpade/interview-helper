import React, { useEffect, useRef, useState } from 'react';
import { Send, X } from 'lucide-react';
import { BOX_AUTO_MAX_HEIGHT, BOX_MIN_HEIGHT, clampBoxHeight, readBoxHeight, saveBoxHeight, startDrag } from './panelSize.js';
import { CHAT_MAX_IMAGES, pastedImageFiles, prepareChatImage } from './chatImages.js';

export const CHAT_MAX_LENGTH = 2000;
// The counter only appears when the end of the limit is near.
export const CHAT_COUNTER_FROM = 1800;

// The engine lets the typing flag lapse 6 s after the last report, so a long pause mid-message re-reports sooner.
export const TYPING_REFRESH_MS = 3000;

// The draft lives in the parent so closing the panel does not throw away an unsent answer.
export default function ChatPanel({ chat, draft = '', onDraftChange, images = [], onImagesChange, disabled = false, paused = false, interviewerName = '', onSend, onTyping, onClose }) {
  const setDraft = value => { if (typeof onDraftChange === 'function') onDraftChange(value); };
  const setImages = value => { if (typeof onImagesChange === 'function') onImagesChange(value); };
  const [imageError, setImageError] = useState('');
  const paste = async event => {
    const files = pastedImageFiles(event.clipboardData);
    if (!files.length || typeof onImagesChange !== 'function') return; // text pastes as usual
    event.preventDefault();
    setImageError(images.length + files.length > CHAT_MAX_IMAGES ? `Up to ${CHAT_MAX_IMAGES} pictures in a message.` : '');
    try {
      const added = await Promise.all(files.slice(0, CHAT_MAX_IMAGES).map(prepareChatImage));
      setImages(current => [...current, ...added].slice(0, CHAT_MAX_IMAGES));
    } catch {
      setImageError("That picture couldn't be read.");
    }
  };
  const [focused, setFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const listRef = useRef(null);
  const draftRef = useRef(null);
  const sectionRef = useRef(null);
  // A height dragged from the grip above the box (null: the box sizes itself), kept for later calls.
  const [boxHeight, setBoxHeight] = useState(readBoxHeight);
  const boxHeightRef = useRef(boxHeight);
  useEffect(() => { boxHeightRef.current = boxHeight; }, [boxHeight]);
  // The box grows with a long answer so the candidate can read what they typed: up to its usual
  // max height, or from the dragged height up to whichever of the two is taller.
  const boxMax = Math.max(BOX_AUTO_MAX_HEIGHT, boxHeight ?? 0);
  useEffect(() => {
    const box = draftRef.current;
    if (!box?.style) return;
    box.style.height = 'auto';
    box.style.height = `${Math.min(Math.max(box.scrollHeight, boxHeight ?? BOX_MIN_HEIGHT), boxMax)}px`;
  }, [draft, boxHeight, boxMax]);
  const panelHeight = () => sectionRef.current?.getBoundingClientRect?.().height;
  const dragBox = event => {
    const from = draftRef.current?.getBoundingClientRect?.().height || boxHeightRef.current || BOX_MIN_HEIGHT;
    let last = boxHeightRef.current;
    startDrag(event, { axis: 'y', onMove: dy => { last = clampBoxHeight(from - dy, panelHeight()); setBoxHeight(last); }, onEnd: () => saveBoxHeight(last) });
  };
  const boxKey = event => {
    const current = boxHeightRef.current ?? draftRef.current?.getBoundingClientRect?.().height ?? BOX_MIN_HEIGHT;
    const step = event.shiftKey ? 48 : 16;
    if (event.key === 'Home') { event.preventDefault(); setBoxHeight(null); saveBoxHeight(null); return; }
    const next = event.key === 'ArrowUp' ? current + step : event.key === 'ArrowDown' ? current - step : null;
    if (next == null) return;
    event.preventDefault();
    const height = clampBoxHeight(next, panelHeight());
    setBoxHeight(height);
    saveBoxHeight(height);
  };
  const resetBox = () => { setBoxHeight(null); saveBoxHeight(null); };
  const typingRef = useRef(onTyping);
  useEffect(() => { typingRef.current = onTyping; });
  const notifyTyping = value => { if (typeof typingRef.current === 'function') typingRef.current(!!value); };
  const notifyTypingRef = useRef(notifyTyping);
  useEffect(() => { notifyTypingRef.current = notifyTyping; });
  // Closing the panel unmounts a focused box without a blur, so the end of typing is reported here.
  useEffect(() => () => { if (typeof typingRef.current === 'function') typingRef.current(false); }, []);
  const hasDraft = draft.length > 0;
  useEffect(() => {
    // A box that is disabled while focused gets no blur, so the disabled state ends the refresh itself.
    if (!(focused && hasDraft) || disabled) return undefined;
    const timer = setInterval(() => notifyTypingRef.current(true), TYPING_REFRESH_MS);
    return () => clearInterval(timer);
  }, [focused, hasDraft, disabled]);
  // Once the interviewer has left nobody is waiting on the message, so typing is reported as over.
  useEffect(() => { if (disabled) notifyTypingRef.current(false); }, [disabled]);
  const messages = Array.isArray(chat) ? chat : [];
  // The newest message stays in view, as in any chat.
  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [messages.length]);
  const submit = () => {
    const text = draft.trim();
    // While paused the draft stays in the box: only the shortcut resumes, then the candidate sends it.
    const pictures = images;
    if ((!text && !pictures.length) || disabled || paused) return;
    // The window hears about a pause a moment after the shortcut is pressed. A message sent in
    // that moment is refused by the call, so it is put back in the box instead of being lost.
    if (typeof onSend === 'function') {
      Promise.resolve(pictures.length ? onSend(text, pictures) : onSend(text)).then(result => {
        // A picture on its own says nothing, so muting does not refuse it.
        if (!result?.paused && !(result?.muted && text)) return;
        setDraft(current => current || text);
        if (pictures.length) setImages(current => (current.length ? current : pictures));
      }, () => {});
    }
    setDraft('');
    if (pictures.length) setImages([]);
    setImageError('');
    notifyTyping(false);
  };
  return <section ref={sectionRef} className="flex h-full min-h-0 flex-col rounded-2xl bg-white text-[#202124]" aria-label="Call chat">
    <header className="flex items-center justify-between px-5 pb-2 pt-4">
      <h2 className="text-lg font-normal">In-call messages</h2>
      {typeof onClose === 'function' && <button type="button" aria-label="Close chat" onClick={onClose} className="grid h-9 w-9 place-items-center rounded-full text-[#5f6368] hover:bg-black/5"><X size={18} aria-hidden="true" /></button>}
    </header>
    <p className="mx-4 rounded-lg bg-[#f1f3f4] px-3 py-2 text-center text-xs text-[#5f6368]">{disabled ? 'No one else is in the call.' : 'Chat messages can only be seen by you.'}</p>
    {/* The call window turns text selection off; the messages are the one place it is wanted, to copy from. */}
    <ol ref={listRef} data-chat-messages="true" className="min-h-0 flex-1 cursor-text select-text space-y-3 overflow-y-auto px-5 py-3" aria-live="polite">
      {messages.map((message, index) => <li key={`${message.atMs ?? index}-${index}`} className="pc-fade">
        <span className="block text-[13px] font-medium">{message.from === 'candidate' ? 'You' : interviewerName || 'Interviewer'}</span>
        {/* A line the voice never reached was not said: it stays, dimmed, so the candidate sees what went unheard. */}
        <span className={`block whitespace-pre-wrap break-words text-[13px] leading-snug ${message.unsaid ? 'text-[#9aa0a6]' : 'text-[#3c4043]'}`}>{message.text}</span>
        {Array.isArray(message.images) && message.images.map((src, at) => <img key={at} src={src} alt="Pasted picture" className="mt-1 max-h-48 max-w-full rounded-lg border border-[#dadce0]" />)}
        {message.unsaid && <span className="block text-[11px] text-[#9aa0a6]">Not said</span>}
        {/* A line cut off part-way shows what was heard; the whole message is kept here, to copy and keep. */}
        {message.cutOff && typeof message.sent === 'string' && message.sent.trim() && <details data-chat-full="true" className="mt-0.5 text-[11px] text-[#5f6368]">
          <summary className="cursor-pointer select-none hover:text-[#202124]">Show full message</summary>
          <span className="mt-1 block whitespace-pre-wrap break-words text-[13px] leading-snug text-[#3c4043]">{message.sent}</span>
        </details>}
      </li>)}
    </ol>
    {/* Dragging this grip up makes the message box taller; a double click goes back to automatic. */}
    <div role="separator" aria-orientation="horizontal" aria-label="Resize message box" aria-valuenow={boxHeight ?? undefined} tabIndex={0} title="Drag to resize"
      onPointerDown={dragBox} onKeyDown={boxKey} onDoubleClick={resetBox}
      className="group mx-4 flex h-3 shrink-0 cursor-row-resize touch-none items-center justify-center outline-none">
      <span aria-hidden="true" className="h-1 w-10 rounded-full bg-[#dadce0] transition-colors group-hover:bg-[#1a73e8] group-focus-visible:bg-[#1a73e8] group-active:bg-[#1a73e8]" />
    </div>
    {(images.length > 0 || imageError) && <div className="mx-4 mb-2 flex flex-wrap items-center gap-2" data-chat-pictures="true">
      {images.map((image, at) => <span key={at} className="relative">
        <img src={image.thumb} alt={`Picture ${at + 1} to send`} className="h-14 w-14 rounded-lg border border-[#dadce0] object-cover" />
        <button type="button" aria-label={`Remove picture ${at + 1}`} onClick={() => { setImages(current => current.filter((_, index) => index !== at)); setImageError(''); }} className="absolute -right-1.5 -top-1.5 grid h-5 w-5 place-items-center rounded-full bg-[#3c4043] text-white"><X size={12} aria-hidden="true" /></button>
      </span>)}
      {imageError && <span role="alert" className="text-[11px] text-[#b3261e]">{imageError}</span>}
    </div>}
    <form className="m-4 mt-0 flex items-end gap-1 rounded-3xl bg-[#f1f3f4] py-1 pl-4 pr-1" aria-label="Send a chat message" onSubmit={event => { event.preventDefault(); submit(); }}>
      <textarea
        ref={draftRef}
        aria-label="Chat message"
        rows={1}
        maxLength={CHAT_MAX_LENGTH}
        disabled={disabled}
        style={{ maxHeight: `min(${boxMax}px, 60vh)` }}
        className="min-h-9 min-w-0 flex-1 resize-none bg-transparent py-2 text-[13px] text-[#202124] outline-none placeholder:text-[#5f6368] disabled:cursor-not-allowed"
        value={draft}
        onChange={event => { setDraft(event.target.value); notifyTyping(event.target.value.length > 0); }}
        onFocus={() => { setFocused(true); if (draft) notifyTyping(true); }}
        onBlur={() => { setFocused(false); notifyTyping(false); }}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onPaste={paste}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.shiftKey || composing || event.nativeEvent?.isComposing) return;
          event.preventDefault();
          submit();
        }}
        placeholder={disabled ? 'No one else is here' : 'Send a message'}
      />
      {draft.length >= CHAT_COUNTER_FROM && <span data-testid="chat-counter" className="self-center text-[11px] tabular-nums text-[#5f6368]">{draft.length}/{CHAT_MAX_LENGTH}</span>}
      <button type="submit" aria-label="Send chat message" className="grid h-9 w-9 place-items-center rounded-full text-[#1a73e8] hover:bg-black/5 disabled:text-[#9aa0a6] disabled:hover:bg-transparent" disabled={disabled || paused || (!draft.trim() && !images.length)}><Send size={18} aria-hidden="true" /></button>
    </form>
  </section>;
}
