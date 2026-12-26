import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPracticeCallController } from '../../electron/practiceCall/callWindow.js';

const cases = [];
const test = (name, run) => cases.push({ name: `practice call window: ${name}`, run });

async function harness({ phase = 'ringing', deps = {} } = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'practice-call-window-'));
  const windows = [];
  class FakeWindow {
    constructor(options) {
      this.options = options; this.destroyed = false; this.handlers = {}; this.focused = 0;
      this.webContents = { send() {}, mainFrame: {} };
      windows.push(this);
    }
    once(name, fn) { this.handlers[name] = fn; }
    on(name, fn) { this.handlers[name] = fn; }
    isDestroyed() { return this.destroyed; }
    show() {} focus() { this.focused += 1; } loadURL(url) { this.url = url; }
    loadFile(file, options) { this.file = file; this.search = options.search; }
    close() { if (this.destroyed) return; this.destroyed = true; this.handlers.closed?.(); }
  }
  const ipc = new Map();
  const ipcMain = { handle: (channel, fn) => ipc.set(channel, fn), removeHandler: channel => ipc.delete(channel) };
  const invoke = (channel, ...args) => ipc.get(channel)({}, ...args);
  const calls = { start: 0, abandon: 0, showReplay: [], hangUp: [] };
  const service = {
    phase,
    padCalls: [],
    updatePad(text) { this.padCalls.push(['update', text]); return { phase: this.phase }; },
    pauseCalls: [],
    setPaused(value) { this.pauseCalls.push(value); return { phase: this.phase }; },
    onState() {}, onEvent() {}, onReplayUpdated() {},
    getState() { return { phase: this.phase, callId: 'call-1' }; },
    async start() { calls.start += 1; return { phase: this.phase = 'ringing', callId: 'call-1' }; },
    async abandon() { calls.abandon += 1; return { phase: 'replay' }; },
    showReplay(callId) { calls.showReplay.push(callId); this.phase = 'replay'; return { phase: 'replay', callId }; },
    async hangUp(options) { calls.hangUp.push(options); return { phase: 'replay' }; },
    forwarded: [],
    decline() { this.forwarded.push('decline'); return { phase: this.phase = 'missed' }; },
    callBack() { this.forwarded.push('callBack'); return { phase: this.phase = 'calling' }; },
    cancelCallBack() { this.forwarded.push('cancelCallBack'); return { phase: this.phase = 'missed' }; },
    async chooseFeedback(wants) { this.forwarded.push(`feedback:${wants}`); return { phase: 'replay' }; },
  };
  const controller = createPracticeCallController({
    BrowserWindow: FakeWindow, ipcMain, isAuthorizedOwner: () => true, userDataPath: tmp,
    store: { readRecord: async callId => ({ callId, nodeId: 'n1' }) }, service, ...deps,
  });
  return { windows, invoke, calls, service, controller, channels: () => [...ipc.keys()] };
}

test('a replay opens on the service replay phase for that call in a fresh window', async () => {
  const { windows, invoke, calls, service } = await harness({ phase: 'replay' });
  const result = await invoke('practice-call:open-replay', { nodeId: 'n1', callId: 'call-7' });
  assert.deepEqual(result, { callId: 'call-7' });
  assert.deepEqual(calls.showReplay, ['call-7'], 'the service enters its replay phase for the chosen call');
  assert.equal(windows.length, 1);
  assert.equal(windows[0].search, 'view=practice-call&replay=1&callId=call-7');
  await invoke('practice-call:open-replay', { nodeId: 'n1', callId: 'call-8' });
  assert.equal(windows[0].destroyed, true, 'an open replay window is closed first');
  assert.equal(windows.length, 2);
  assert.equal(windows[1].search, 'view=practice-call&replay=1&callId=call-8');
  assert.equal(service.phase, 'replay');
  assert.equal(calls.abandon, 0, 'replacing a replay window never abandons a call');
});

test('a replay is refused while a call is in progress and the call window is only focused', async () => {
  const { windows, invoke, calls } = await harness({ phase: 'ringing' });
  await invoke('practice-call:start', { nodeId: 'n1' });
  assert.equal(windows.length, 1);
  const before = windows[0].focused;
  const refused = await invoke('practice-call:open-replay', { nodeId: 'n1', callId: 'call-7' });
  assert.deepEqual(refused, { success: false, error: 'Finish the call in progress before opening a replay.' });
  assert.equal(windows.length, 1, 'no second window opens');
  assert.equal(windows[0].destroyed, false);
  assert.ok(windows[0].focused > before, 'the call window is brought forward');
  assert.deepEqual(calls.showReplay, [], 'the service state is untouched');
  windows[0].close();
  assert.equal(calls.abandon, 1, 'the live call window still abandons its call when closed');
});

test('start refuses only while the call is running; a finished or failed window is replaced', async () => {
  for (const running of ['consent', 'downloading', 'precheck', 'ringing', 'connecting', 'in-call', 'ended', 'analyzing']) {
    const { windows, invoke, calls, service } = await harness({ phase: 'ringing' });
    await invoke('practice-call:start', { nodeId: 'n1' });
    service.phase = running;
    const blocked = await invoke('practice-call:start', { nodeId: 'n1' });
    assert.equal(blocked.error?.code, 'already-running', `${running} is still running`);
    assert.equal(calls.start, 1);
    assert.equal(windows.length, 1);
  }
  for (const finished of ['error', 'replay']) {
    const { windows, invoke, calls, service } = await harness({ phase: 'ringing' });
    await invoke('practice-call:start', { nodeId: 'n1' });
    service.phase = finished;
    const state = await invoke('practice-call:start', { nodeId: 'n1' });
    assert.equal(state.phase, 'ringing', `a new call starts after ${finished}`);
    assert.equal(calls.start, 2);
    assert.equal(windows.length, 2);
    assert.equal(windows[0].destroyed, true, 'the old window is closed');
    assert.equal(calls.abandon, 0, 'closing the old finished window does not abandon anything');
  }
});

// The setup before the call rings takes many seconds in a real call. The window used to open only
// after it, so the audio check screen was never seen and nothing showed while the hub waited.
test('the window opens when setup begins, not when the call finally rings', async () => {
  const { windows, invoke, service } = await harness({ phase: 'ringing' });
  const listeners = new Set();
  service.onState = listener => { listeners.add(listener); return () => listeners.delete(listener); };
  let release;
  service.start = async () => {
    for (const listener of listeners) listener({ phase: 'precheck', callId: 'call-7' });
    await new Promise(resolve => { release = resolve; });
    service.phase = 'ringing';
    return { phase: 'ringing', callId: 'call-7' };
  };
  const pending = invoke('practice-call:start', { nodeId: 'n1' });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(windows.length, 1, 'the window is open while setup is still running');
  assert.match(windows[0].search, /callId=call-7/u);
  release();
  await pending;
  assert.equal(windows.length, 1, 'the ringing state reuses that window');
  assert.equal(listeners.size, 0, 'the setup watcher is removed');

  const refused = await harness({ phase: 'ringing' });
  refused.service.start = async () => ({ phase: 'error', error: { code: 'start-failed', message: 'Prepare this interview before practicing.' } });
  const state = await refused.invoke('practice-call:start', { nodeId: 'n1' });
  assert.equal(state.phase, 'error');
  assert.equal(refused.windows.length, 0, 'a start refused outright opens no window');
});

// service.start awaits several things before its first setup phase; a replay opened in that gap
// used to take the window and hide the starting call.
test('a replay is refused while a call is starting and a replay window never survives into the call', async () => {
  const { windows, invoke, calls, service } = await harness({ phase: 'replay' });
  const listeners = new Set();
  service.onState = listener => { listeners.add(listener); return () => listeners.delete(listener); };
  let release;
  service.start = async () => {
    await new Promise(resolve => { release = resolve; });
    for (const listener of listeners) listener({ phase: 'precheck', callId: 'call-9' });
    service.phase = 'ringing';
    return { phase: 'ringing', callId: 'call-9' };
  };
  const pending = invoke('practice-call:start', { nodeId: 'n1' });
  await new Promise(resolve => setTimeout(resolve, 0));
  const refused = await invoke('practice-call:open-replay', { nodeId: 'n1', callId: 'call-7' });
  assert.deepEqual(refused, { success: false, error: 'Finish the call in progress before opening a replay.' });
  assert.equal(windows.length, 0);
  assert.deepEqual(calls.showReplay, []);
  release();
  await pending;
  assert.equal(windows.length, 1);
  assert.match(windows[0].search, /^view=practice-call&callId=call-9$/u, 'the call window is not a replay window');
  const after = await invoke('practice-call:open-replay', { nodeId: 'n1', callId: 'call-7' });
  assert.equal(after.success, false, 'the refusal ends with the start');
});

test('a refused start brings the running call window forward', async () => {
  const { windows, invoke } = await harness({ phase: 'ringing' });
  await invoke('practice-call:start', { nodeId: 'n1' });
  const before = windows[0].focused;
  const blocked = await invoke('practice-call:start', { nodeId: 'n1' });
  assert.equal(blocked.error?.code, 'already-running');
  assert.ok(windows[0].focused > before, 'the call window is focused');
});

test('declining without feedback closes the window with the call', async () => {
  const { windows, invoke, calls } = await harness({ phase: 'ringing' });
  await invoke('practice-call:start', { nodeId: 'n1' });
  await invoke('practice-call-window:leave');
  await invoke('practice-call-window:choose-feedback', false);
  assert.deepEqual(calls.hangUp, [{ feedback: 'ask' }]);
  assert.equal(windows[0].destroyed, true);
});

test('dispose takes every registered channel away again', async () => {
  const { controller, channels } = await harness();
  assert(channels().includes('practice-call:interview-running'));
  controller.dispose();
  assert.deepEqual(channels(), []);
});

test('declining keeps the window on the missed call, which can be returned or cancelled', async () => {
  const { windows, invoke, calls, service } = await harness({ phase: 'ringing' });
  await invoke('practice-call:start', { nodeId: 'n1' });
  assert.equal((await invoke('practice-call-window:decline')).phase, 'missed');
  assert.equal(windows[0].destroyed, false, 'the window stays');
  assert.deepEqual(calls.hangUp, []);
  // A missed call still holds the call: a second start is refused and only brings the window forward.
  assert.equal((await invoke('practice-call:start', { nodeId: 'n1' })).error.code, 'already-running');
  assert.equal((await invoke('practice-call-window:call-back')).phase, 'calling');
  assert.equal((await invoke('practice-call:start', { nodeId: 'n1' })).error.code, 'already-running');
  assert.equal((await invoke('practice-call-window:cancel-call-back')).phase, 'missed');
  assert.deepEqual(service.forwarded, ['decline', 'callBack', 'cancelCallBack']);
  // Once the caller has stopped waiting nothing is running, so a new call replaces the window.
  service.getState = function getState() { return { phase: this.phase, missed: 'expired', callId: 'call-1' }; };
  await invoke('practice-call:start', { nodeId: 'n1' });
  assert.equal(windows.length, 2);
  assert.equal(calls.start, 2);
});

test('leaving asks nothing in the call; the answer given afterwards decides whether the window stays', async () => {
  const { windows, invoke, calls, service } = await harness({ phase: 'in-call' });
  await invoke('practice-call:start', { nodeId: 'n1' });
  await invoke('practice-call-window:leave');
  assert.deepEqual(calls.hangUp, [{ feedback: 'ask' }]);
  assert.equal(windows[0].destroyed, false);
  await invoke('practice-call-window:choose-feedback', true);
  assert.equal(windows[0].destroyed, false, 'the feedback opens in the same window');
  await invoke('practice-call-window:choose-feedback', false);
  assert.equal(windows[0].destroyed, true, 'without feedback there is nothing more to show');
  assert.deepEqual(service.forwarded, ['feedback:true', 'feedback:false']);
});

test('the menu bar shows the call menu only while the call window is in front, and never unless the app passes one in', async () => {
  const menu = [];
  const callMenu = { enter: () => menu.push('call'), leave: () => menu.push('app') };
  const live = await harness({ phase: 'ringing', deps: { callMenu } });
  await live.invoke('practice-call:start', { nodeId: 'n1' });
  const win = live.windows[0];
  win.handlers.focus();
  win.handlers.focus();
  assert.deepEqual(menu, ['call'], 'focusing twice sets the menu once');
  win.handlers.blur();
  assert.deepEqual(menu, ['call', 'app']);
  win.handlers.focus();
  win.close();
  assert.deepEqual(menu, ['call', 'app', 'call', 'app'], 'closing the window gives the app its menu back');
  // A replay window is not a call: it keeps the app's menu.
  await live.invoke('practice-call:open-replay', { callId: 'call-1', nodeId: 'n1' });
  live.windows[1].handlers.focus();
  assert.equal(menu.length, 4);
  // Off by default, and a menu that throws never breaks the window.
  const bare = await harness({ phase: 'ringing' });
  await bare.invoke('practice-call:start', { nodeId: 'n1' });
  bare.windows[0].handlers.focus();
  bare.windows[0].handlers.blur();
  const broken = await harness({ phase: 'ringing', deps: { callMenu: { enter: () => { throw new Error('no menu'); } } } });
  await broken.invoke('practice-call:start', { nodeId: 'n1' });
  broken.windows[0].handlers.focus();
  broken.windows[0].close();
});

test('the pad handlers forward to the service', async () => {
  const { invoke, service } = await harness({ phase: 'ringing' });
  await invoke('practice-call:start', { nodeId: 'n1' });
  await invoke('practice-call-window:update-pad', 'print(1)');
  assert.deepEqual(service.padCalls, [['update', 'print(1)']]);
});

test('the draft-answer handler is a window channel and answers with an error when the service has no drafter', async () => {
  const { invoke } = await harness({ phase: 'ringing' });
  await invoke('practice-call:start', { nodeId: 'n1' });
  assert.deepEqual(await invoke('practice-call-window:draft-answer'), { error: 'Suggestions are not available.' });
});

test('the call window\'s event lines reach the call\'s debug log and are kept whole for bug reports', async () => {
  const { invoke, service, controller } = await harness({ phase: 'ringing' });
  const logged = [];
  service.logWindowEvent = line => logged.push(line);
  await invoke('practice-call:start', { nodeId: 'n1' });
  await invoke('practice-call-window:log-event', '[t] click "Hang up"');
  await invoke('practice-call-window:log-event', 42);
  await invoke('practice-call-window:log-event', 'x'.repeat(900));
  assert.deepEqual(logged.map(line => line.length), [19, 900], 'only text is kept, whole');
  for (let index = 0; index < 305; index += 1) await invoke('practice-call-window:log-event', `line ${index}`);
  const { events, eventsDropped } = controller.windowEvents();
  assert.equal(events.length, 307, 'a whole run is kept');
  assert.equal(eventsDropped, 0);
  assert.equal(events.at(-1), 'line 304');
});

test('the set-paused handler forwards to the service', async () => {
  const { invoke, service } = await harness({ phase: 'ringing' });
  await invoke('practice-call:start', { nodeId: 'n1' });
  await invoke('practice-call-window:set-paused', true);
  await invoke('practice-call-window:set-paused', false);
  assert.deepEqual(service.pauseCalls, [true, false]);
});

test('open microphone settings stays off unless the app passes it in', async () => {
  const h = await harness({ phase: 'ringing' });
  await h.invoke('practice-call:start', { nodeId: 'n1' });
  assert.equal(await h.invoke('practice-call-window:open-microphone-settings'), false);
});

test('the call window reads and sets the candidate voice only through what the app passes in', async () => {
  const off = await harness({ phase: 'ringing' });
  await off.invoke('practice-call:start', { nodeId: 'n1' });
  assert.equal(await off.invoke('practice-call-window:get-voice'), null);
  assert.equal(await off.invoke('practice-call-window:set-voice', 'female'), null);
  let gender = 'male';
  const on = await harness({ phase: 'ringing', deps: {
    getCandidateVoice: () => ({ gender, choices: ['female', 'male'] }),
    setCandidateVoice: async next => { gender = next; return { gender, choices: ['female', 'male'] }; },
  } });
  await on.invoke('practice-call:start', { nodeId: 'n1' });
  assert.equal((await on.invoke('practice-call-window:get-voice')).gender, 'male');
  assert.equal((await on.invoke('practice-call-window:set-voice', 'female')).gender, 'female');
  assert.equal(gender, 'female');
});

test('a second start that is refused does not let a replay take over the call still being set up', async () => {
  const { invoke, calls, service } = await harness({ phase: 'replay' });
  let release;
  let starts = 0;
  service.start = async () => {
    starts += 1;
    if (starts > 1) return { phase: 'error', error: { code: 'already-running' } };
    await new Promise(resolve => { release = resolve; });
    return { phase: 'ringing', callId: 'call-1' };
  };
  const first = invoke('practice-call:start', { nodeId: 'n1' });
  await invoke('practice-call:start', { nodeId: 'n1' });
  const refused = await invoke('practice-call:open-replay', { nodeId: 'n1', callId: 'call-7' });
  assert.equal(refused.success, false);
  assert.deepEqual(calls.showReplay, []);
  release();
  await first;
});

test('a recall interview\u2019s feedback can be marked, and retried in a fresh window', async () => {
  const { windows, invoke, calls, service } = await harness({ phase: 'replay' });
  const marked = [];
  service.overruleRecall = async (callId, change) => { marked.push([callId, change]); return {}; };
  service.recallRetryArgs = async callId => (callId === 'call-7' ? { nodeId: 'rehearsal-1', recall: { cardIds: ['g1'] } } : null);
  await invoke('practice-call:open-replay', { nodeId: 'n1', callId: 'call-7' });
  const mark = 'practice-call-window:overrule-recall';
  assert.deepEqual(await invoke(mark, { question: 1, part: 2, wrong: 'x', extra: 1 }), {});
  assert.deepEqual(marked, [['call-7', { question: 1, part: 2, wrong: undefined }]]);
  assert.deepEqual(await invoke('practice-call-window:retry-missed'), {});
  assert.equal(calls.start, 1);
  assert.deepEqual([windows.length, windows[0].destroyed, windows[1].destroyed], [2, true, false]);
  service.phase = 'replay';
  service.recallRetryArgs = async () => { throw new Error('That answer could not be read.'); };
  assert.deepEqual(await invoke('practice-call-window:retry-missed'), { error: 'That answer could not be read.' });
  assert.equal(windows[1].destroyed, false, 'the feedback stays open to say so');
  service.recallRetryArgs = async () => null;
  assert.match((await invoke('practice-call-window:retry-missed')).error, /nothing left/u);
  assert.equal(calls.start, 1);
  // While the review of another call is being run again a start is refused: the feedback stays open and says why.
  service.recallRetryArgs = async () => ({ nodeId: 'rehearsal-1', recall: { cardIds: ['g1'] } });
  service.busy = () => true;
  assert.match((await invoke('practice-call-window:retry-missed')).error, /still being written/u);
  assert.deepEqual([calls.start, windows[1].destroyed], [1, false]);
});

export default cases;

// Seen in the built app: quitting during a call left only a half-written recording and no record.
test('quitting the app during a call ends it without a review first, and does nothing when no call is running', async () => {
  const live = await harness({ phase: 'ringing' });
  await live.invoke('practice-call:start', { nodeId: 'n1' });
  live.service.phase = 'in-call';
  await live.controller.shutdown();
  assert.deepEqual(live.calls.hangUp, [{ feedback: false }]);

  const idle = await harness({ phase: 'replay' });
  await idle.controller.shutdown();
  assert.deepEqual(idle.calls.hangUp, []);

  // A call that never finishes hanging up cannot hold the quit.
  const stuck = await harness({ phase: 'in-call' });
  stuck.service.hangUp = () => new Promise(() => {});
  await stuck.controller.shutdown({ timeoutMs: 20 });
});
