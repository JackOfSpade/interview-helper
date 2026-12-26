// The stage of a running call: the shared screen, the coding pad, and the record of both.
import { padLanguageNames, padLanguageKey } from '../../src/practice-call/padLanguages.js';

const SAME_REPLY_MS = 1500; // a pad opened this recently came from the same reply as the share that follows

// Pad changes this close together are one stretch of typing: a thinking beat between keys (6 to 9 s in call-mwttebvu) does not split it.
const PAD_TYPING_GAP_MS = 10000;

const PAD_MAX = 20000;

export function createCallStage({ getState, getCall, clock, dbg, emitEvent, publish, presenterNameOf }) {
  // Record times sit on the recording's clock like the transcript, which begins before the answer.
  const callMs = self => Math.max(0, Math.round(clock.now() - (self?.startedAt || clock.now()) + (self?.recordingLeadMs || 0)));
  /** Ends the screen entry still open (replaced, stopped, or the call ended). */
  function closeScreenEntry(self, atMs) {
    const open = self?.screens?.at(-1);
    if (open && open.endMs === undefined) open.endMs = Math.max(open.atMs, Math.round(Number.isFinite(atMs) ? atMs : callMs(self)));
  }
  /** The candidate changed the pad just now: one stretch of typing per run of changes, each at most PAD_TYPING_GAP_MS after the last. */
  function noteTyping(self) {
    if (!self?.padRecord) return;
    const atMs = callMs(self);
    const spans = (self.padRecord.typing ||= []);
    const tail = spans.at(-1);
    if (tail && atMs - tail.endMs <= PAD_TYPING_GAP_MS) tail.endMs = atMs;
    else spans.push({ startMs: atMs, endMs: atMs });
  }
  /** One pad snapshot each time the text reached the interviewer, only when it changed since the last. */
  function snapshotPad(self, text, atMs) {
    if (!self?.padRecord) return;
    const value = typeof text === 'string' ? text : getState().pad.text;
    if (value === self.padRecord.lastText) return;
    self.padRecord.lastText = value;
    self.padRecord.snapshots.push({ atMs: Math.round(Number.isFinite(atMs) ? atMs : callMs(self)), text: value });
  }
  /**
   * The label the pad shows: a language only when the exercise requires one. With prepared problems, an interviewer's
   * label stands only for a language one of them requires, by the same name as the plan's apart from letter case,
   * spaces and dots (the app keeps no table of nicknames); it then shows the problem's own name for it. A label naming
   * no required language shows the one required language when there is exactly one, else nothing. A call without
   * prepared problems keeps the label as written.
   */
  function padLabel(self, lang) {
    const label = String(lang ?? '').trim();
    const problems = self?.settledPlan?.problems;
    if (!label || !Array.isArray(problems) || !problems.length) return label;
    const required = [...new Set(problems.map(problem => String(problem?.language ?? '').trim()).filter(Boolean))];
    if (!required.length) return '';
    const said = padLanguageKey(label);
    // A language the candidate may pick (a problem that allows several) is never a label: the pad offers it instead.
    if (problems.some(problem => !String(problem?.language ?? '').trim() && (problem?.languages || []).some(name => padLanguageKey(name) === said))) return '';
    return required.find(name => padLanguageKey(name) === said) ?? (required.length === 1 ? required[0] : '');
  }
  /** The prepared problem whose part is on screen, else null. */
  function shownProblem(self) {
    const problems = self?.settledPlan?.problems;
    if (!getState().screen || !Array.isArray(problems)) return null;
    // The screen shows a part as it was prepared (a picture's lead line above the text, the title cut to the screen's
    // limit), which can differ from the plan's own wording, so both are tried.
    const isShown = part => !!part && String(part.title ?? '').slice(0, 120) === getState().screen.title && part.content === getState().screen.content;
    return problems.find(problem => [...(self.prepared?.[problem?.ref]?.parts || []), ...(problem?.parts || [])].some(isShown)) ?? null;
  }
  /**
   * The languages the pad offers the candidate: those of the prepared problem on screen when it allows several (the
   * role is hired for more than one), by the names the planner wrote; else none, and the pad shows no language at
   * all (any language is fine, and nothing here keeps a list of its own). The problem is the one whose part
   * is shown now. While the pad stays open it keeps that problem through a stopped share or a screen the interviewer
   * wrote (a follow-up or a corrected screen of the same exercise). Closing the pad ends the exercise, and a screen
   * of the interviewer's own shown with the pad closed starts another: a pad opened for that offers none.
   * So does opening the open pad again with such a screen, and so does moving on to another planned question.
   * With nothing on screen and nothing remembered, a plan with one problem means that problem.
   */
  function padOptions(self) {
    const problems = self?.settledPlan?.problems;
    if (!Array.isArray(problems) || !problems.length) return [];
    const onScreen = shownProblem(self);
    const shown = onScreen && self.padSheet?.over === onScreen.ref ? null : onScreen; // the pad was opened fresh for another exercise over it
    if (shown) { self.padProblemRef = shown.ref; self.padMovedOn = false; }
    // A screen of the interviewer's own starts another exercise when the pad is closed, or when they opened the pad
    // again for it in the same reply (the tag may come just before or just after the screen).
    else if (getState().screen && (!getState().pad.open || clock.now() - (self.padReopenedAt ?? -Infinity) < SAME_REPLY_MS)) self.padProblemRef = null;
    const problem = shown ?? problems.find(item => item?.ref === self.padProblemRef) ?? (!getState().screen && !self.padMovedOn && problems.length === 1 ? problems[0] : null);
    if (!problem || String(problem.language ?? '').trim() || !Array.isArray(problem.languages)) return [];
    const names = padLanguageNames(problem.languages);
    return names.length > 1 ? names : [];
  }
  /**
   * Keeps the pad's offered languages with the exercise. The pick is always one of them: the candidate's last own
   * pick when it is offered, else the first. With none offered there is no pick.
   */
  function syncPadOptions(self) {
    const options = padOptions(self);
    const choice = [self?.padPicked, getState().pad.choice].find(name => name && options.includes(name)) ?? options[0] ?? '';
    const before = Array.isArray(getState().pad.options) ? getState().pad.options : [];
    if (choice === getState().pad.choice && before.length === options.length && before.every((name, index) => name === options[index])) return;
    getState().pad = { ...getState().pad, options, choice };
    // The record keeps the pick of the exercise the pad is on now: none once that exercise offers no language.
    if (self?.padRecord && !getState().pad.lang) self.padRecord.chosen = choice;
  }
  /**
   * The exercise's starter code goes in the pad the first time its pad is up (the pad and the screen may come in either
   * order). What an earlier exercise left is recorded first. The seed's id tells the window to take the text over.
   */
  function seedPad(self, atMs) {
    const starter = getState().pad.open && self?.padProblemRef ? takeStarter(self, self.padProblemRef) : '';
    if (!starter) return;
    if (self.padRecord?.snapshots.length) snapshotPad(self, undefined, atMs);
    replacePadText(self, starter);
    if (!self.padRecord) return;
    snapshotPad(self, starter, atMs);
    const mark = self.padRecord.snapshots.at(-1);
    if (mark?.text === starter) mark.starter = true;
  }
  /** The given code of a prepared problem, once: '' when it has none or it was already put in a pad. */
  function takeStarter(self, ref) {
    const problem = (self.settledPlan?.problems || []).find(item => item?.ref === ref);
    const starter = typeof problem?.starter === 'string' ? problem.starter.slice(0, PAD_MAX) : '';
    if (!starter.trim()) return '';
    const seeded = (self.seededPads ||= new Set());
    if (seeded.has(ref)) return '';
    seeded.add(ref);
    return starter;
  }
  /** Text the candidate did not type takes the pad over. `sheet` numbers it, so an edit the window sent before it knew is told apart. */
  function replacePadText(self, text) {
    self.padSheetNo = (self.padSheetNo || 0) + 1;
    getState().pad = { ...getState().pad, text, sheet: self.padSheetNo, seed: { id: self.padSheetNo, text } };
    try { self.engine?.seedPadText?.(text); } catch { /* engine already ended */ }
  }
  /**
   * Another exercise gets its own pad, as in a real coding interview: empty, or with its given code; going back to a
   * prepared problem brings back what was written for it (call-mwvfxv2u: the second problem came up beside the first
   * one's finished code). What counts as another exercise: a different prepared problem on screen; a screen of the
   * interviewer's own that came with a pad open; or a pad opened with nothing shown after another planned question was
   * asked. A part, follow-up or corrected screen of the same exercise, and a pad opened again for it, keep the work.
   * A pad opened `fresh` is always another exercise, one said out loud with no screen of its own: only the interviewer
   * knows that it is new. A problem still on screen then stays the one before (`over`) until it is shown again.
   * `opening` is a pad event ({ wasOpen, fresh }); without it a screen has just been shown.
   */
  function turnPad(self, opening, atMs) {
    if (!self || !getState().pad.open) return;
    const now = clock.now();
    const shown = shownProblem(self);
    const screenId = getState().screen ? `${getState().screen.title}\n${getState().screen.content}` : '';
    const asked = self.padAsked || 0;
    const sheet = self.padSheet;
    // Written along with a prepared problem just put up, fresh adds nothing: that problem's own pad is already there.
    const fresh = !!opening?.fresh && !(shown && now - (self.padScreenAt ?? -Infinity) < SAME_REPLY_MS);
    const next = fresh ? null : shown; // the prepared problem the pad is for now
    const over = fresh && shown ? shown.ref : null;
    if (!sheet) {
      self.padSheetCount = 1;
      self.padSheet = { number: 1, key: next?.ref ?? null, over, screens: new Set(screenId ? [screenId] : []), asked, fresh };
      if (fresh) { self.padProblemRef = null; self.padMovedOn = true; syncPadOptions(self); }
      return;
    }
    let turn = false;
    if (fresh) {
      turn = true;
    } else if (shown) {
      turn = shown.ref !== sheet.key && !(opening && sheet.over === shown.ref);
      // A pad opened a moment ahead of its own problem, with nothing shown until now: the same exercise.
      if (turn && sheet.key === null && !sheet.fresh && !sheet.screens.size && sheet.asked === asked) { sheet.key = shown.ref; turn = false; }
    } else if (getState().screen) {
      const cameTogether = opening ? now - (self.padScreenAt ?? -Infinity) < SAME_REPLY_MS : now - (self.padOpenedAt ?? -Infinity) < SAME_REPLY_MS;
      turn = opening && !opening.wasOpen ? !sheet.screens.has(screenId) : cameTogether;
    } else turn = !!opening && sheet.asked !== asked;
    if (!turn) { if (screenId) sheet.screens.add(screenId); return; }
    const sheets = (self.padSheets ||= new Map());
    if (sheet.key) sheets.set(sheet.key, { number: sheet.number, text: getState().pad.text });
    // The label is the new exercise's own, never the one before's.
    // A screen of the interviewer's own comes here only just after a pad opening, which brought its own.
    if (opening || next) getState().pad = { ...getState().pad, lang: opening?.label || String(next?.language ?? '').trim() };
    if (self.padRecord && !opening) self.padRecord.lang = getState().pad.lang;
    if (fresh) { self.padProblemRef = null; self.padMovedOn = true; }
    const kept = next ? sheets.get(next.ref) : null;
    const number = kept?.number ?? (self.padSheetCount += 1);
    const starter = kept || !next ? '' : takeStarter(self, next.ref);
    const text = kept?.text ?? starter;
    // Nothing was written and nothing is given: the empty pad simply belongs to the new exercise.
    if (!getState().pad.text && !text) {
      if (sheet.key) sheets.delete(sheet.key);
      // No new sheet is marked, so the empty pad's own mark takes the new exercise's label.
      const lastMark = self.padRecord?.snapshots?.at(-1);
      if (lastMark && lastMark.closed !== true && !String(lastMark.text ?? '')) lastMark.lang = getState().pad.lang ?? '';
      self.padSheet = { ...sheet, key: next?.ref ?? null, over, screens: new Set(screenId ? [screenId] : []), asked, fresh };
      if (fresh) syncPadOptions(self);
      return;
    }
    self.padSheet = { number, key: next?.ref ?? null, over, screens: new Set(screenId ? [screenId] : []), asked, fresh };
    if (fresh) syncPadOptions(self);
    const marks = self.padRecord?.snapshots;
    const open = !!marks?.length && marks.at(-1).closed !== true;
    if (open) snapshotPad(self, undefined, atMs); // what the last exercise left is recorded first
    replacePadText(self, text);
    dbg('pad-sheet', { number, problem: next?.ref ?? null, ...(fresh ? { fresh: true } : {}), chars: text.length, restored: !!kept, starter: !!starter });
    if (!marks) return;
    const mark = { sheet: number, ...(starter ? { starter: true } : {}) };
    if (!open) { self.padTurned = mark; return; } // goes on the mark of the pad coming up
    // Each exercise's label goes on the mark where its sheet begins: the record's one `lang` is only the last exercise's
    // (call-mwx4sj3o: the regex exercise's empty label replaced the Go one, so the replay and review lost it).
    marks.push({ atMs: Math.round(Number.isFinite(atMs) ? atMs : callMs(self)), text, ...mark, lang: getState().pad.lang ?? '' });
    self.padRecord.lastText = text;
  }
  /** Applies a pad event to the state and the record; used at once, or when a pending share has appeared. */
  function applyPadEvent(self, rawEvent) {
    // A label the engine only carried on (none was given) is the one the pad shows now: turning it over may have changed it.
    const event = rawEvent?.open ? { ...rawEvent, lang: rawEvent.labelKept && getState().pad.open ? getState().pad.lang : padLabel(self, rawEvent.lang) } : rawEvent;
    // Opening a pad that is already open is how an interviewer starts an exercise of their own in it.
    const wasOpen = getState().pad.open;
    if (event?.open && wasOpen) self.padReopenedAt = clock.now();
    getState().pad = { ...getState().pad, open: !!event.open, lang: event.open ? String(event.lang ?? getState().pad.lang ?? '') : getState().pad.lang };
    if (event.open) { self.padOpened = true; self.padOpenedAt = clock.now(); syncPadOptions(self); turnPad(self, { wasOpen, fresh: event.fresh === true, label: rawEvent.labelKept ? '' : event.lang }, event.atMs); }
    else { self.padProblemRef = null; getState().pad = { ...getState().pad, seed: null }; } // the next exercise starts without this one's given code
    if (event.open && self.padRecord) self.padRecord.lang = getState().pad.lang;
    // The record marks when the pad came up and went away, so the replay shows it from its opening (empty at first)
    // and takes it down again; before, it appeared at the first text that reached an interviewer and never closed.
    if (self.padRecord) {
      const marks = self.padRecord.snapshots;
      const markAt = Math.round(Number.isFinite(event.atMs) ? event.atMs : callMs(self));
      const closed = marks.at(-1)?.closed === true;
      if (event.open && (!marks.length || closed)) { self.padRecord.lastText = getState().pad.text; marks.push({ atMs: markAt, text: getState().pad.text, ...(self.padTurned || {}), lang: getState().pad.lang ?? '' }); self.padTurned = null; self.padOpenMark = marks.at(-1); }
      else if (!event.open && marks.length && !closed) {
        // What was typed since the pad last reached an interviewer is recorded first, so the close holds the final text.
        snapshotPad(self, getState().pad.text, markAt);
        marks.push({ atMs: markAt, text: self.padRecord.lastText, closed: true });
      }
    }
    if (event.open) seedPad(self, event.atMs);
    emitEvent(event);
  }
  /** Drops a share that is still coming up. A pad open held back for it is released, so it is not lost. */
  function cancelPendingShare(self) {
    if (!self) return;
    if (self.shareTimer != null) { try { clock.clearTimeout(self.shareTimer); } catch { /* already cleared */ } self.shareTimer = null; }
    getState().sharing = null;
    const held = self.pendingPad;
    self.pendingPad = null;
    if (held && !self.finished) applyPadEvent(self, { ...held, atMs: undefined }); // marked when it comes up, not when it was asked for
  }
  /** Puts the content on the stage, closing the entry it replaces; the record's atMs is when it appeared. */
  function showScreen(self, { title, content, speakerId, visualId }, atMs) {
    closeScreenEntry(self, atMs);
    const visual = visualView(self, visualId);
    // The record names the visual's file so the replay can show it again.
    const file = visual ? self.visuals.get(visualId)?.file : null;
    self.screens.push({ atMs: Math.max(0, Math.round(atMs)), title, content, speakerId, ...(visual ? { visual: { ...visual, ...(file ? { file } : {}) } } : {}) });
    getState().screen = { title, content, speakerId, presenterName: presenterNameOf(self, speakerId), ...(visual ? { visual } : {}) };
    self.padScreenAt = clock.now();
    if (self.padSheet) self.padSheet.over = null;
    syncPadOptions(self);
    turnPad(self, null, atMs);
    seedPad(self, atMs);
  }
  /** The screen a suggested reply should see: the one shown now, else the last one shown in this call. */
  function sharedScreenForDraft(self) {
    if (getState().screen?.content) return { title: getState().screen.title || '', content: getState().screen.content, current: true, ...visualForDraft(self, getState().screen.visual?.id) };
    const last = (self.screens || []).at(-1);
    return last?.content ? { title: last.title || '', content: last.content, current: false, ...visualForDraft(self, last.visual?.id) } : null;
  }
  /** The screen's visual for a suggestion: what it shows, the diagram's own SVG, and a picture itself (Claude reads images). */
  function visualForDraft(self, id) {
    const visual = id ? self.visuals?.get(id) : null;
    if (!visual) return {};
    return {
      visual: { kind: visual.kind, description: visual.description || '', ...(visual.kind === 'diagram' && visual.svg ? { svg: visual.svg } : {}) },
      ...(visual.kind === 'picture' ? { image: { label: 'Picture on the shared screen', mimeType: visual.mime, data: Buffer.from(visual.data).toString('base64') } } : {}),
    };
  }
  /** A visual as a screen carries it: what it is, what it shows and its credit; the picture itself is read separately. */
  function visualView(self, id) {
    const visual = id ? self?.visuals?.get(id) : null;
    if (!visual) return null;
    return {
      id, kind: visual.kind, description: visual.description || '', ...(visual.credit ? { credit: visual.credit } : {}),
      // Served by the practice-call:// protocol from the call's own folder (replayProtocol.js).
      ...(visual.file && self.callId ? { url: `practice-call://${self.callId}/visuals/${visual.file}` } : {}),
    };
  }

  /** The engine events that change the screen or the pad. True when the event is dealt with. */
  function onStageEvent(call, event) {
    // The interviewers moved on to another planned question: the exercise the pad was limited for is over, so a
    // screen of their own after this is a new exercise and not a follow-up (a prepared part still on screen keeps it).
    if (event.type === 'question-asked' && call && !call.finished) call.padAsked = (call.padAsked || 0) + 1;
    if (event.type === 'question-asked' && call && !call.finished && call.padProblemRef) {
      const limited = (call.settledPlan?.problems || []).find(problem => problem?.ref === call.padProblemRef);
      if (limited && limited.question !== event.number) { call.padProblemRef = null; call.padMovedOn = true; syncPadOptions(call); publish(); }
    }
    if (event.type === 'screen' && call && !call.finished) {
      const atMs = Number.isFinite(event.atMs) ? event.atMs : callMs(call);
      const speakerId = typeof event.speakerId === 'string' && event.speakerId ? event.speakerId : 'A';
      const title = String(event.title ?? '');
      const content = String(event.content ?? '');
      const delayMs = Number.isFinite(event.delayMs) ? Math.max(0, event.delayMs) : 0;
      const visualId = typeof event.visualId === 'string' && call.visuals?.has(event.visualId) ? event.visualId : null;
      const item = { title, content, speakerId, ...(visualId ? { visualId } : {}) };
      // A newer screen event replaces one still coming up, and starts its own delay.
      // A pad open held back for the replaced share keeps waiting for this one.
      const heldPad = delayMs > 0 && call.shareTimer != null ? call.pendingPad : null;
      if (heldPad) call.pendingPad = null;
      cancelPendingShare(call);
      if (delayMs > 0) {
        const self = call;
        self.pendingPad = heldPad;
        // The pad may have been opened a moment earlier in the same reply. It belongs with the
        // question, so it is taken back until the share is up (only when nothing was on screen).
        if (!self.pendingPad && !getState().screen && getState().pad.open && clock.now() - (self.padOpenedAt ?? 0) < SAME_REPLY_MS) {
          self.pendingPad = { type: 'pad', open: true, lang: getState().pad.lang };
          getState().pad = { ...getState().pad, open: false };
          // Its record mark goes with it: the pad is marked when it really comes up, with the share (the replay showed
          // an empty pad for the 5 s before the problem it belonged to).
          const marks = self.padRecord?.snapshots;
          if (marks?.length && marks.at(-1) === self.padOpenMark) { const taken = marks.pop(); if (taken.sheet) self.padTurned = { sheet: taken.sheet, ...(taken.starter ? { starter: true } : {}) }; self.padRecord.lastText = marks.at(-1)?.text ?? ''; }
        }
        getState().sharing = { speakerId, presenterName: presenterNameOf(self, speakerId), title: null };
        self.shareTimer = clock.setTimeout(() => {
          self.shareTimer = null;
          if (getCall() !== self || self.finished) return;
          getState().sharing = null;
          showScreen(self, item, callMs(self));
          const held = self.pendingPad;
          self.pendingPad = null;
          if (held) applyPadEvent(self, { ...held, atMs: undefined });
          publish();
        }, delayMs);
        publish();
        emitEvent(event);
        return true;
      }
      showScreen(call, item, atMs);
      publish();
      emitEvent(event);
      return true;
    }
    if (event.type === 'screen-stop' && call && !call.finished) {
      cancelPendingShare(call);
      closeScreenEntry(call, event.atMs);
      getState().screen = null;
      publish();
      emitEvent(event);
      return true;
    }
    if (event.type === 'pad' && call && !call.finished) {
      // An open that comes with a share still coming up waits for it, so the pad does not appear ahead of the question.
      if (event.open && call.shareTimer != null) { call.pendingPad = event; return true; }
      call.pendingPad = null;
      applyPadEvent(call, event);
      publish();
      return true;
    }
    // Assumed engine event: the pad text went to the interviewer with a candidate turn.
    if (event.type === 'pad-sent' && call && !call.finished) {
      // The event's own text can be older than the pad by now, and would show the replay going backwards.
      snapshotPad(call, undefined, event.atMs);
      return true;
    }
    return false;
  }

  // The window owns the pad text while the candidate types: it is stored and forwarded but never
  // published, so the text is not echoed back on every keystroke and cannot fight the cursor. The
  // stored text reaches a window only through a later state, which a reopened window reads.
  // The candidate's pick among the languages the exercise offers (only one of those, by its offered name). It is
  // what the wand writes in; the interviewers hear of it only as the candidate says it.
  function setPadLanguage(name) {
    const call = getCall();
    if (!call || call.finished || !call.inCall || getState().interviewerLeft) return;
    const asked = typeof name === 'string' ? name.trim().toLowerCase() : '';
    const choice = asked ? (getState().pad.options || []).find(option => option.toLowerCase() === asked) : '';
    if (!choice || choice === getState().pad.choice) return;
    getState().pad = { ...getState().pad, choice };
    call.padPicked = choice;
    if (call.padRecord && !getState().pad.lang) call.padRecord.chosen = choice;
    dbg('pad-language', { choice });
    publish();
  }
  function updatePad(text, sheet) {
    const call = getCall();
    // A pad that has just closed still takes text: the window sends its last keystrokes as it closes.
    // One that was never opened in this call takes nothing.
    if (!call || call.finished || !call.inCall || call.interviewerEnded || getState().interviewerLeft || (!getState().pad.open && !call.padOpened)) return;
    // Keys sent before the window knew the pad was turned over to another exercise belong to the one before.
    if (Number.isInteger(sheet) && sheet !== (call.padSheetNo || 0)) return;
    const value = typeof text === 'string' ? text.slice(0, PAD_MAX) : '';
    if (value !== getState().pad.text) noteTyping(call);
    getState().pad.text = value;
    try { call.engine?.setPadText?.(value); } catch { /* engine already ended */ }
  }

  return {
    callMs, closeScreenEntry, snapshotPad, cancelPendingShare, sharedScreenForDraft, visualView,
    onStageEvent, setPadLanguage, updatePad,
  };
}
