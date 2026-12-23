// CommonJS preload for the sandboxed practice-call window.
const { contextBridge, ipcRenderer } = require('electron');

const PREFIX = 'practice-call-window:';
const MAX_CHAT = 2000;
const MAX_PAD = 20000;
const MAX_EVENT_LINE = 600;

function fail(message) { throw new TypeError(`practiceCallAPI: ${message}`); }
function booleanArg(value, name) { if (typeof value !== 'boolean') fail(`${name} expects a boolean`); return value; }
function chatText(value, pictures) {
  if (typeof value !== 'string' || (!value.trim() && !pictures) || value.length > MAX_CHAT) fail(`sendChat expects 1-${MAX_CHAT} characters`);
  return value;
}
function padText(value) {
  if (typeof value !== 'string') fail('updatePad expects a string');
  return value.slice(0, MAX_PAD);
}
function subscribe(channel, cb) {
  if (typeof cb !== 'function') fail('subscription expects a function');
  const listener = (_event, payload) => { try { cb(payload); } catch { /* renderer callback errors stay in the renderer */ } };
  ipcRenderer.on(channel, listener);
  let active = true;
  return () => { if (!active) return; active = false; ipcRenderer.removeListener(channel, listener); };
}
const invoke = (name, ...args) => ipcRenderer.invoke(`${PREFIX}${name}`, ...args);

const practiceCallAPI = Object.freeze({
  getState: () => invoke('get-state'),
  onState: cb => subscribe(`${PREFIX}state`, cb),
  onEvent: cb => subscribe(`${PREFIX}event`, cb),
  agreeModelDownload: () => invoke('agree-model-download'),
  ready: () => invoke('ready'),
  answer: () => invoke('answer'),
  decline: () => invoke('decline'),
  callBack: () => invoke('call-back'),
  cancelCallBack: () => invoke('cancel-call-back'),
  leave: () => invoke('leave'),
  chooseFeedback: wants => invoke('choose-feedback', booleanArg(wants, 'chooseFeedback')),
  setMuted: muted => invoke('set-muted', booleanArg(muted, 'setMuted')),
  // generated: the text came from Suggest a reply (it does not count as practising a question).
  sendChat: (text, options) => {
    // Pasted pictures: at most four; the main process checks each one.
    const images = Array.isArray(options?.images) ? options.images.slice(0, 4) : [];
    return invoke('send-chat', chatText(text, images.length), { generated: options?.generated === true, ...(images.length ? { images } : {}) });
  },
  setTyping: typing => invoke('set-typing', booleanArg(typing, 'setTyping')),
  setPaused: paused => invoke('set-paused', booleanArg(paused, 'setPaused')),
  updatePad: (text, sheet) => invoke('update-pad', padText(text), Number.isInteger(sheet) ? sheet : undefined),
  // The language the candidate picked for the pad when the exercise leaves it open; the main process checks the name.
  setPadLanguage: name => invoke('set-pad-language', typeof name === 'string' ? name.slice(0, 40) : ''),
  draftAnswer: () => invoke('draft-answer'),
  getPreparedCards: () => invoke('get-prepared-cards'),
  // The replay's "Hear a good answer": the answer a strong candidate would give to the question asked at this transcript index.
  exampleAnswer: (questionTurnIndex, options) => invoke('example-answer', Number.isInteger(questionTurnIndex) ? questionTurnIndex : fail('exampleAnswer expects a transcript index'), { fresh: options?.fresh === true }),
  getReplay: () => invoke('get-replay'),
  // Runs a failed feedback review again for the replay's call.
  retryAnalysis: () => invoke('retry-analysis'),
  // A recall interview's feedback: take one marking back (or restore it), and ask again what was missed.
  overruleRecall: ({ question, part, wrong } = {}) => invoke('overrule-recall', { question, part, wrong }),
  retryMissed: () => invoke('retry-missed'),
  onReplayUpdated: cb => subscribe(`${PREFIX}replay-updated`, cb),
  deleteRecording: () => invoke('delete-recording'),
  openMicrophoneSettings: () => invoke('open-microphone-settings'),
  reconnectMicrophone: () => invoke('reconnect-microphone'),
  getVoice: () => invoke('get-voice'),
  setVoice: gender => invoke('set-voice', gender === 'female' || gender === 'male' ? gender : fail('setVoice expects female or male')),
  close: () => invoke('close'),
  // One line of the window's own event log (clicks, errors, console warnings) for the call's debug log.
  logEvent: line => invoke('log-event', typeof line === 'string' ? line.slice(0, MAX_EVENT_LINE) : ''),
});

contextBridge.exposeInMainWorld('practiceCallAPI', practiceCallAPI);
