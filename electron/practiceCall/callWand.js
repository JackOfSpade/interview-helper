// Suggest a reply (the wand, a testing aid): waits out the interviewer's turn, then writes what the candidate could say.
import { draftRecallAnswer } from '../recall/interviewer.js';
import { loadDraftSources, draftContext, poolForDraft } from './draftAnswer.js';
import { draftTimingOf, promptBrief } from './planFacts.js';

// The longest the wand waits for an interviewer line already on its way to end before it writes the reply anyway.
const INTERVIEWER_TURN_WAIT_MAX_MS = 60000;

export function createCallWand({ deps, resolve, getState, getCall, clock, dbg, warn, userDataPath, noteMutedHint, sharedScreenForDraft }) {
  /**
   * Resolves, with the ms waited, once no interviewer turn is on its way: the engine is back to listening (or the call
   * ended, or `signal` aborted). At once when the engine is not making or saying a line.
   */
  function interviewerTurnOver(self, signal) {
    let phase = null;
    try { phase = self.engine?.state?.()?.phase ?? null; } catch { /* engine already ended */ }
    if (!['speculating', 'committed', 'playing'].includes(phase) || signal?.aborted) return Promise.resolve(0);
    const started = clock.now();
    return new Promise(resolveWait => {
      let timer = null;
      const done = () => {
        if (timer !== null) { try { clock.clearTimeout?.(timer); } catch { /* already fired */ } timer = null; }
        signal?.removeEventListener?.('abort', done);
        const at = self.turnWaiters?.indexOf(done) ?? -1;
        if (at >= 0) self.turnWaiters.splice(at, 1);
        resolveWait(Math.round(clock.now() - started));
      };
      (self.turnWaiters ||= []).push(done);
      signal?.addEventListener?.('abort', done, { once: true });
      timer = clock.setTimeout(done, INTERVIEWER_TURN_WAIT_MAX_MS); // a line that never reports its end does not hold the wand for ever
    });
  }

  /**
   * Testing aid: the candidate's reply to the latest question, written from the career text,
   * the listing and the conversation, for the chat box. Nothing is sent: the window puts the
   * text in the box. Off unless the app passes `draftText` in, so a unit suite never calls an AI.
   */
  async function draftAnswer() {
    const self = getCall();
    if (!self || self.finished || !self.inCall || self.interviewerEnded || getState().interviewerLeft) return { error: 'No one is waiting for an answer.' };
    if (typeof (self.recall ? deps.recall?.draftText : deps.draftText) !== 'function') return { error: 'Suggestions are not available.' };
    if (self.drafting) return { error: 'A suggestion is already being written.' };
    // Muted, nothing would be heard: nothing is written (and nothing spent) until the candidate unmutes and asks again.
    if (getState().muted) { noteMutedHint('wand'); return { muted: true }; }
    self.drafting = true;
    const abort = new AbortController();
    self.draftAbort = abort;
    const started = clock.now();
    // The reply is on its way, as if they were typing it: no silence check or carry-on comes in over it.
    try { self.engine?.typing?.(true); } catch { /* engine already ended */ }
    dbg('user', { action: 'draft-answer' });
    // The call stands still, with nothing shown, until the reply is ready: the AI's time is not the candidate's silence.
    const wand = step => { try { self.engine?.wand?.(step); } catch { /* engine already ended */ } };
    let written = false;
    wand('writing');
    try {
      // The career text and the listing are read once per call, on the first suggestion.
      if (!self.recall) self.draftSources ??= loadDraftSources({ resolve, userDataPath, warn, application: self.application, args: self.args, brief: self.brief });
      const sources = await self.draftSources;
      // An interviewer line already on its way (a check-in being made, or being said) is heard before the reply is
      // written, as a person would wait for it: the reply answers it, and is never said over it. The wand's quiet pause
      // begins once they finish (call-mwx0uj25: pressed as the "does that answer it?" check-in was being made, the
      // reply was written without it and began before it ended).
      const waitedMs = await interviewerTurnOver(self, abort.signal);
      if (waitedMs > 0) dbg('draft-answer', { waitedForInterviewerMs: waitedMs });
      if (getCall() !== self || self.finished) return { error: 'The call has ended.' };
      if (self.interviewerEnded || getState().interviewerLeft) return { error: 'No one is waiting for an answer.' }; // the line they waited for was the goodbye
      if (getState().muted) return { muted: true };
      // With the coding pad open the wand works the exercise (steps of a line and the pad after it), when the app passes
      // that call in; otherwise it only talks, as before.
      const working = !self.recall && !!getState().pad?.open && typeof deps.draftWorkText === 'function';
      const sheetNo = self.padSheetNo || 0;
      const draft = self.recall ? null : await resolve(working ? 'draftWork' : 'draftAnswer');
      const engineState = self.engine?.state?.() || { transcript: [] };
      // What they have said of the answer so far and the interviewer is still waiting on: the reply goes on from it.
      const transcript = engineState.pending ? [...engineState.transcript, { speaker: 'candidate', text: engineState.pending }] : engineState.transcript;
      // The context is put together by the same function the replay's example answer uses (draftContext).
      const participants = (getState().participants || []).map(item => ({ id: item.id, name: item.name }));
      // In a recall interview the wand says what the person's own saved answer says, never a new answer.
      const result = self.recall ? await draftRecallAnswer({
        callText: deps.recall.draftText, signal: abort.signal, items: self.recall.items, transcript, participants, candidateName: self.candidateName,
      }) : await draft({
        callText: working ? deps.draftWorkText : deps.draftText, signal: abort.signal,
        ...draftContext({
          brief: self.promptBrief || promptBrief(self.brief), sources, application: self.application,
          candidateName: self.candidateName, transcript, pad: getState().pad,
          participants,
          // What is on the shared screen now; when nothing is, the last screen shown (the question may still be about it).
          screen: sharedScreenForDraft(self),
          timing: draftTimingOf(self, engineState),
          pool: poolForDraft(self.plan),
        }),
      });
      if (working) {
        dbg('draft-answer', { ms: Math.round(clock.now() - started), work: true, steps: result.length, chars: result.reduce((sum, step) => sum + step.say.length + (step.code?.length ?? 0), 0), plan: result.map((step, at) => ({ step: at + 1, order: step.order || (step.together === true ? 'during' : 'before'), say: step.say, code: step.code === null ? null : (step.code.match(/[\s\S]{1,1900}/gu) ?? ['']) })) }); // the debug log caps a string at 2000 characters, so a step's code goes in pieces to be joined
        if (getCall() !== self || self.finished) return { error: 'The call has ended.' };
        if (getState().muted) return { muted: true };
        if ((self.padSheetNo || 0) !== sheetNo) return { error: 'Could not suggest a reply. Try again.' }; // written for the exercise before
        // The window says the steps one after another: their delivery tags are written now, so no line waits for its own.
        // The first is asked for on its own: it is said at once, and waiting for the tags of every line cost it its own.
        try { const lines = result.map(step => step.say).filter(Boolean); if (lines.length) { self.candidateVoice?.prepare?.(lines.slice(0, 1)); if (lines.length > 1) self.candidateVoice?.prepare?.(lines.slice(1)); } } catch { /* tagging ahead is best effort */ }
        written = result.length > 0;
        return { steps: result.map(step => ({ say: step.say, code: step.code, order: ['before', 'during', 'after'].includes(step.order) ? step.order : step.together === true ? 'during' : 'before', together: step.order ? step.order === 'during' : step.together === true })) };
      }
      const text = result;
      dbg('draft-answer', { ms: Math.round(clock.now() - started), chars: text.length });
      if (getCall() !== self || self.finished) return { error: 'The call has ended.' };
      if (getState().muted) return { muted: true }; // muted while it was written: dropped, never spoken
      written = !!text;
      return { text };
    } catch (error) {
      dbg('draft-answer', { ms: Math.round(clock.now() - started), error: error?.code || error?.message || 'error' });
      if (getCall() !== self || self.finished) return { error: 'The call has ended.' };
      if (getState().muted) return { muted: true }; // cancelled by the mute
      warn(`[PracticeCall] suggestion failed: ${error?.code || error?.name || 'error'}`);
      return { error: 'Could not suggest a reply. Try again.' };
    } finally {
      self.drafting = false;
      if (self.draftAbort === abort) self.draftAbort = null;
      wand(written ? 'written' : 'dropped');
      if (getCall() === self && !self.finished) { try { self.engine?.typing?.(!!getState().typing); } catch { /* engine already ended */ } }
    }
  }

  return { draftAnswer };
}
