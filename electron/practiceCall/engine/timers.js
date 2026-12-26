/** The call clock and timers: the helper timeline against the clock, elapsed call time, and every scheduled handle. */
import { attempt } from './shared.js';

const OFFSET_WINDOW_MS = 2000;

export function createTimers(call) {
  const { clock, named } = call;
  const handles = new Set();
  let offsetSince = null;
  const now = () => clock.now();
  const currentPauseMs = () => call.pausedTotalMs + (call.paused && call.pausedAt !== null ? now() - call.pausedAt : 0);
  // Conversational elapsed time (shown to the interviewer) excludes paused time. The helper timeline
  // (offset, transcript and audio times) is a clock-minus-offset mapping and is deliberately never shifted
  // by a pause: the helper keeps recording real audio while paused, so shifting it would misalign entries.
  const elapsed = () => (call.startedAt === null ? 0 : now() - call.startedAt - currentPauseMs());
  const rawElapsed = () => (call.startedAt === null ? 0 : now() - call.startedAt);
  const toClock = ms => (call.offset === null || ms === null || ms === undefined ? null : ms + call.offset);
  /** Clock ms since a helper-timeline moment; 0 when it cannot be placed on the clock. */
  const msSince = helperMs => Math.max(0, now() - (toClock(helperMs) ?? now()));
  // Only vad, level and playback events latch the offset: delivery delay only adds, so keep the max, then freeze.
  const noteHelperTime = atMs => {
    if (!Number.isFinite(atMs)) return;
    const candidate = now() - atMs;
    if (call.offset === null) { call.offset = candidate; offsetSince = now(); return; }
    if (now() - offsetSince <= OFFSET_WINDOW_MS && candidate > call.offset) call.offset = candidate;
  };

  function schedule(ms, fn) {
    const handle = clock.setTimeout(() => { handles.delete(handle); if (call.phase !== 'ended') fn(); }, Math.max(0, ms));
    handles.add(handle);
    return handle;
  }
  function unschedule(handle) {
    if (handle !== null && handle !== undefined && handles.delete(handle)) clock.clearTimeout(handle);
  }
  /** The call is over: nothing still scheduled may fire. */
  function clearTimers() {
    for (const handle of [...handles]) { handles.delete(handle); attempt(() => clock.clearTimeout(handle)); }
  }
  function arm(name, ms, fn) {
    unschedule(named[name]);
    named[name] = schedule(ms, () => { named[name] = null; fn(); });
  }
  function disarm(name) { unschedule(named[name]); named[name] = null; }
  // Helper-timeline ms for transcript entries: helper ms = clock ms - offset, else the elapsed call time.
  const helperTimelineMs = () => Math.round(call.offset === null ? rawElapsed() : now() - call.offset);

  return { now, currentPauseMs, elapsed, toClock, msSince, noteHelperTime, schedule, unschedule, clearTimers, arm, disarm, helperTimelineMs };
}
