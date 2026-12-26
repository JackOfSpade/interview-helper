import { useEffect, useRef, useState } from 'react';
import { CHAT_MAX_LENGTH, TYPING_REFRESH_MS } from './ChatPanel.jsx';
import { TOAST_MS } from './callModel.js';
import { logEvent } from './callEventLog.js';
import { padEdit, padTypingMs, typingPace } from './padTyping.js';

// The longest the wand waits for its line to start playing (the voice gives up on a line long before this).
const VOICE_WAIT_MAX_MS = 60000;
// The wand working an exercise: how often it looks at the call, and the longest it waits on one line (paused time not counted).
const WORK_POLL_MS = 150;
const WORK_STEP_MAX_MS = 120000;
const AFTER_TYPING_SETTLE_MS = 1500; // between the last key of a piece typed in silence and the line that explains it

/**
 * The wand on the call screen. `typerRef` goes to the coding pad, which types for it; `suggestReply` is the button;
 * `spinning` and `wandBusy` are how the button looks.
 */
export function useWandReply(state, api) {
  const muted = !!state?.muted;
  const paused = !!state?.paused;
  const interviewerLeft = !!state?.interviewerLeft;
  // The wand (testing aid): a reply to the latest question is written and spoken in the candidate's
  // voice at once, without going through the chat box. It is sent marked generated, so it is heard
  // but never counts as practice. While it is written the candidate counts as typing, so the
  // interviewer waits; a reply that is ready while the call is paused is spoken on resume.
  // The spinner runs until the reply is ready to be heard: through the writing and the making of its voice (its chat
  // entry's `voice` leaves 'waiting' once the voice has it). During a pause the line is made and held, so the spinner
  // stops while still paused and the line plays the moment the call resumes.
  const canSuggest = typeof api?.draftAnswer === 'function' && typeof api?.sendChat === 'function';
  const [suggesting, setSuggesting] = useState(false);
  const [suggestError, setSuggestError] = useState('');
  // The sent reply the wand still waits to hear: null (none), { id: null } (held for a pause or being sent) or { id }.
  const [voiceWait, setVoiceWait] = useState(null);
  const heldReplyRef = useRef('');
  // The chat as last seen, so a reply can tell its own new entry from those already there.
  const chatRef = useRef(state?.chat);
  useEffect(() => { chatRef.current = state?.chat; });
  const apiRef = useRef(api);
  useEffect(() => { apiRef.current = api; });
  const reportTyping = value => { try { apiRef.current?.setTyping?.(!!value); } catch { /* bridge gone */ } };
  useEffect(() => {
    if (!suggesting) return undefined;
    reportTyping(true);
    const timer = setInterval(() => reportTyping(true), TYPING_REFRESH_MS);
    return () => clearInterval(timer);
  }, [suggesting]);
  useEffect(() => {
    if (!suggestError) return undefined;
    const timer = setTimeout(() => setSuggestError(''), TOAST_MS);
    return () => clearTimeout(timer);
  }, [suggestError]);
  const deliverReply = async text => {
    setVoiceWait({ id: null });
    const known = new Set((Array.isArray(chatRef.current) ? chatRef.current : []).map(item => item?.id).filter(Boolean));
    let result;
    try { result = await apiRef.current.sendChat(text, { generated: true }); } catch { result = null; }
    if (!mountedRef.current) return;
    // The entry this reply made (a new one); without a voice (or once it failed) there is nothing to wait for.
    const chat = Array.isArray(result?.chat) ? result.chat : [];
    const entry = [...chat].reverse().find(item => item?.from === 'candidate' && typeof item.id === 'string' && !known.has(item.id));
    // Refused for a pause (a call whose voice cannot hold a line): the reply waits for the resume.
    if (result?.paused && !entry) { heldReplyRef.current = text; return null; }
    if (result?.muted && !entry) { setVoiceWait(null); return null; } // muted: refused, nothing is said
    setVoiceWait(entry && entry.voice === 'waiting' ? { id: entry.id } : null);
    return entry ? entry.id : null;
  };
  // The wand working an exercise in the pad: each step's line is said and its code typed into the pad at a person's
  // pace, through the pad's own edits, so the interviewers see it exactly as typing. Each step chose when its line is
  // said (`order`): before the typing, during it (the two start together and the keys are paced to the line), or
  // after it (typed in silence, then explained). A step never starts before the last one's line and typing both
  // ended, so the words are always about the piece being typed, just typed or about to be. When an
  // interviewer starts speaking it gives way exactly as a spoken answer does: a voice line is cut by the engine, and
  // typing stops after the same reaction time (the service's `floor`, from the engine), at the end of the word being
  // typed. Whatever is in the pad stays; the wand pressed again answers and carries on from there. Pressing it while a
  // line is being said does nothing; while it types silently, it ends this run and starts a fresh one from there.
  const typerRef = useRef(null);
  const workRef = useRef(null);
  const [working, setWorking] = useState(false);
  const liveRef = useRef(state);
  useEffect(() => { liveRef.current = state; });
  const floorCount = () => Number(liveRef.current?.floor?.n) || 0;
  // An interviewer started speaking since this run began: noted once, with the moment the candidate gives way.
  const floorTaken = run => {
    if (run.yieldAt === null && floorCount() > run.floorN) run.yieldAt = Date.now() + (Number(liveRef.current?.floor?.yieldMs) || 600);
    return run.yieldAt !== null;
  };
  const gaveWay = run => floorTaken(run) && Date.now() >= run.yieldAt;
  const waitUntil = (check, run, limitMs = WORK_STEP_MAX_MS) => new Promise(resolve => {
    let waited = 0;
    const tick = () => {
      if (!mountedRef.current || run.stop || gaveWay(run)) { resolve(false); return; }
      if (check()) { resolve(true); return; }
      if (!liveRef.current?.paused) waited += WORK_POLL_MS; // a pause holds the clock
      if (waited >= limitMs) { resolve(false); return; }
      setTimeout(tick, WORK_POLL_MS);
    };
    tick();
  });
  const runWork = async steps => {
    const run = { stop: false, floorN: floorCount(), yieldAt: null };
    let finished;
    run.done = new Promise(resolve => { finished = resolve; });
    workRef.current = run;
    setWorking(true);
    const entryOf = id => (liveRef.current?.chat || []).find(item => item?.id === id);
    // The run is written to the call's debug log (full content stays in the draft-answer event), so a step's words and
    // its typing can be compared by their timings: the lines are short, well under the bridge's per-line cap.
    const total = steps.length;
    let index = 0;
    let why = 'all steps done';
    // The pad as the earlier steps left it (the service's copy can lag a second behind the keys).
    let padNow = liveRef.current?.pad?.text ?? '';
    const note = (...parts) => logEvent('work', ...parts);
    const typeStep = (code, cutLine = () => false, pace = 1) => {
      if (!liveRef.current?.pad?.open || !typerRef.current) return Promise.resolve(false);
      const began = Date.now();
      note(`step ${index + 1}/${total} type start`);
      // An interviewer who starts speaking is given way to mid-piece, at the end of the word being typed; a line cut
      // off under it stops the hands with it (talking and typing give way together).
      return typerRef.current.typeTo(code, {
        stopped: () => run.stop || !mountedRef.current || !liveRef.current?.pad?.open || cutLine(),
        paused: () => !!liveRef.current?.paused,
        yielding: () => gaveWay(run),
        pace,
      }).then(done => { if (done) padNow = code; note(`step ${index + 1}/${total} type end after ${Date.now() - began}ms`, done ? 'completed' : 'not completed'); return done; });
    };
    note(`run begin ${total} steps`);
    try {
      for (; index < total; index += 1) {
        const step = steps[index];
        const label = `step ${index + 1}/${total}`;
        if (run.stop || !mountedRef.current || floorTaken(run)) { why = `${label} not started: ${run.stop ? 'run replaced or stopped' : !mountedRef.current ? 'call screen closed' : 'an interviewer took the floor'}`; break; }
        const hasCode = step.code !== null && step.code !== undefined;
        const edit = hasCode ? padEdit(padNow, step.code) : null;
        // When the line is said against the typing; it only means something with both a line and code.
        const order = hasCode && step.say ? (['before', 'during', 'after'].includes(step.order) ? step.order : step.together ? 'during' : 'before') : 'before';
        const typeEstimate = hasCode ? padTypingMs(padNow, step.code) : 0;
        const pace = order === 'during' ? typingPace(step.say, typeEstimate) : 1;
        note(`${label} begin`, `explain=${order}`, `say ${step.say.length} chars`, hasCode ? `code +${edit.insert.length}/-${edit.remove} chars, estimated typing ${typeEstimate}ms${order === 'during' ? `, paced x${pace.toFixed(2)} to the line` : ''}` : 'no code');
        let typing = null;
        let typedFirst = false;
        if (order === 'after') {
          // Written in silence first; the line that looks back at it is said only once the piece is in the pad.
          // As before a line, an interviewer already speaking is left to finish.
          await waitUntil(() => liveRef.current?.speaking !== 'interviewer', run, 30000);
          if (run.stop || floorTaken(run)) { why = `${label} typing not started: ${run.stop ? 'run replaced or stopped' : 'an interviewer took the floor'}`; break; }
          if (!(await typeStep(step.code))) { why = `${label} typing stopped before it finished`; break; }
          typedFirst = true;
          // A beat to look the piece over, as a person does before speaking about it. It also lets the pad settle: a
          // line that starts the instant the last key lands reads to the interviewers as said while still typing.
          const settledAt = Date.now() + AFTER_TYPING_SETTLE_MS;
          await waitUntil(() => Date.now() >= settledAt, run, AFTER_TYPING_SETTLE_MS * 4);
          if (run.stop || floorTaken(run)) { why = `${label} line not sent: ${run.stop ? 'run replaced or stopped' : 'an interviewer took the floor'}`; break; }
        }
        if (step.say) {
          // A person lets the interviewer finish before going on (one already speaking as the run began).
          await waitUntil(() => liveRef.current?.speaking !== 'interviewer', run, 30000);
          if (run.stop || floorTaken(run)) { why = `${label} line not sent: ${run.stop ? 'run replaced or stopped' : 'an interviewer took the floor'}`; break; }
          const lineAt = Date.now();
          const id = await deliverReply(step.say);
          if (!id) { why = `${label} line not sent: ${!mountedRef.current ? 'call screen closed' : 'refused (paused, muted or no chat entry)'}`; break; }
          const cutLine = () => { const entry = entryOf(id); return !!entry && (entry.cutOff || entry.unsaid || entry.voice === 'failed'); };
          let typingAt = 0;
          let typeMs = 0;
          if (order === 'during') {
            // Typing while talking: the hands start once the voice does (or at once, on a call without a voice).
            const started = await waitUntil(() => { const entry = entryOf(id); return !!entry && (!entry.voice || ['playing', 'heard'].includes(entry.voice) || cutLine()); }, run);
            if (!started || cutLine()) { why = `${label} voice did not start: ${cutLine() ? `line cut or failed (voice ${entryOf(id)?.voice ?? '?'})` : 'gave way, stopped or timed out'}`; break; }
            typingAt = Date.now();
            typing = typeStep(step.code, cutLine, pace).then(done => { typeMs = Date.now() - typingAt; return done; });
          }
          const heard = await waitUntil(() => { const entry = entryOf(id); return !!entry && (!entry.voice || entry.voice === 'heard' || cutLine()); }, run);
          const heardAt = Date.now();
          const entry = entryOf(id);
          // Cut off or lost: the interviewer has the floor. A call without a voice has the line as typed, at once.
          const lineOk = heard && entry && !cutLine() && (!entry.voice || entry.voice === 'heard');
          note(`${label} line heard after ${heardAt - lineAt}ms`, lineOk ? 'completed' : `not completed (voice ${entry?.voice ?? '?'}${entry?.cutOff ? ', cut off' : ''}${entry?.unsaid ? ', unsaid' : ''})`);
          if (typing) {
            const typed = await typing;
            // How far apart the two ended, both measured from when the hands and the voice started together.
            const lineMs = heardAt - typingAt;
            if (typed && lineOk && Math.abs(typeMs - lineMs) > 3000) note(`${label} ${typeMs > lineMs ? 'typing outlasted the line' : 'line outlasted the typing'} by ${Math.abs(typeMs - lineMs)}ms`, `(typing ${typeMs}ms, line ${lineMs}ms)`);
            if (!typed) { why = `${label} typing stopped before it finished`; break; }
          }
          if (!lineOk) { why = `${label} line not completed: ${!heard ? 'gave way, stopped or timed out' : `voice ${entry?.voice ?? 'lost'}${entry?.cutOff ? ', cut off' : ''}${entry?.unsaid ? ', unsaid' : ''}`}`; break; }
        }
        if (hasCode && !typing && !typedFirst) {
          if (gaveWay(run)) { why = `${label} typing not started: an interviewer took the floor`; break; }
          if (!(await typeStep(step.code))) { why = `${label} typing stopped before it finished`; break; }
        }
      }
    } catch (error) {
      why = `failed: ${error?.message || error}`;
      logEvent('ERROR wand run:', error?.message || error);
    } finally {
      note(`run end: ${why}`);
      if (workRef.current === run) workRef.current = null;
      if (mountedRef.current) setWorking(false);
      finished();
    }
  };
  const stopWork = () => { if (workRef.current) workRef.current.stop = true; };
  useEffect(() => () => stopWork(), []);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  // Muting stops a wand working the pad as well: nothing more is said or typed until it is pressed again.
  // A wand line held for a pause is dropped too: after unmuting the wand is pressed again.
  useEffect(() => {
    if (!muted) return;
    if (workRef.current) workRef.current.stop = true;
    heldReplyRef.current = '';
  }, [muted]);
  useEffect(() => {
    if (paused || !heldReplyRef.current) return;
    const text = heldReplyRef.current;
    heldReplyRef.current = '';
    deliverReply(text);
  }, [paused]);
  const wandBusy = suggesting || voiceWait !== null || working;
  // The spinner shows only while something is being made (the answer, or a line's voice); while the wand types or
  // waits for a line to finish it is the wand, lit (suggestReply says what a press does then).
  const spinning = suggesting || voiceWait !== null;
  // The wand's line is ready (its voice is made), was given up on, or nobody is left to hear it: the spinner stops.
  const waitingId = voiceWait?.id ?? null;
  const waitingEntry = waitingId ? (Array.isArray(state?.chat) ? state.chat : []).find(item => item?.id === waitingId) : null;
  const voiceSettled = voiceWait !== null && (interviewerLeft || state?.phase !== 'in-call' || (waitingEntry && waitingEntry.voice !== 'waiting'));
  // Adjusted while rendering, as the leaving tiles are below: the next render already shows the wand back.
  if (voiceSettled) setVoiceWait(null);
  // A safety net: a line that never reports back does not leave the wand spinning (a pause holds the clock).
  useEffect(() => {
    if (voiceWait === null || paused) return undefined;
    const timer = setTimeout(() => setVoiceWait(null), VOICE_WAIT_MAX_MS);
    return () => clearTimeout(timer);
  }, [voiceWait, paused]);
  // Held from a press until its draft is back: the spinner is not up yet while the run before it winds down.
  const pressingRef = useRef(false);
  const suggestReply = async () => {
    if (!canSuggest || spinning || interviewerLeft || pressingRef.current) return;
    // Muted: nothing is written or spoken; the call answers with "You're muted" and the wand is pressed again after unmuting.
    if (muted) { try { await api.draftAnswer(); } catch { /* bridge gone */ } return; }
    // Their AI voice is speaking: an accidental press does nothing, and the line (and the run it belongs to) goes on.
    if (liveRef.current?.candidateVoicing) { logEvent('wand', 'pressed while the line is being said: ignored'); return; }
    // Pressed while it types silently: this run ends where it is (the pad keeps what was typed) and a fresh one starts from there.
    const previous = workRef.current;
    let result;
    pressingRef.current = true;
    try {
      if (previous) { previous.stop = true; await previous.done; }
      if (!mountedRef.current) return;
      setSuggesting(true);
      setSuggestError('');
      try { result = await api.draftAnswer(); } catch { result = null; }
    } finally { pressingRef.current = false; }
    const text = typeof result?.text === 'string' ? result.text.trim().slice(0, CHAT_MAX_LENGTH) : '';
    if (!mountedRef.current) return;
    setSuggesting(false);
    reportTyping(false);
    if (result?.muted) return; // muted while it was being written: dropped, never spoken
    const steps = Array.isArray(result?.steps) ? result.steps.filter(step => step && (typeof step.say === 'string' || typeof step.code === 'string')) : [];
    if (steps.length) { await runWork(steps.map(step => ({ say: String(step.say || '').trim().slice(0, CHAT_MAX_LENGTH), code: typeof step.code === 'string' ? step.code : null, order: step.order, together: step.together === true }))); return; }
    if (!text) { setSuggestError(typeof result?.error === 'string' && result.error ? result.error : 'Could not suggest a reply. Try again.'); return; }
    // Sent even while paused: the voice makes the line now and holds it for the resume (a call that cannot hold it
    // refuses, and the window keeps the text until the resume instead).
    await deliverReply(text);
  };
  return { canSuggest, suggestError, typerRef, wandBusy, spinning, suggestReply };
}
