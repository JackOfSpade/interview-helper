// What the call service loads when nothing is passed in.
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);
export const MODELS = Object.freeze(['smartTurn', 'tone']);

// Each loader is `() => import('<literal path>')`: the bundler only follows a literal
// specifier, so a path held in a variable is left as a runtime import of a source file
// the packaged app does not contain, and every default below would fail to load there.
async function moduleExport(load, names) {
  const module = await load();
  for (const name of names) if (typeof module[name] === 'function') return module[name];
  if (typeof module.default === 'function') return module.default;
  throw new Error(`practice call service: ${names[0]} is unavailable`);
}
const lazily = factory => { let value; return () => (value ??= factory()); };
const DEFAULTS = Object.freeze({
  validateArgs: lazily(() => moduleExport(() => import('../ipc/interviewPreparation.js'), ['validateInterviewPreparedBriefLoadArgs'])),
  loadBrief: lazily(() => moduleExport(() => import('../ipc/interviewPreparation.js'), ['loadInterviewPreparedBrief'])),
  loadApplication: lazily(() => moduleExport(() => import('../ipc/interviewPreparation.js'), ['loadInterviewApplicationText'])),
  loadCards: lazily(() => moduleExport(() => import('../ipc/interviewQaStore.js'), ['loadInterviewQaLiveCards'])),
  loadTopics: lazily(() => moduleExport(() => import('../ipc/interviewQaStore.js'), ['loadInterviewQaTopics'])),
  storeKey: lazily(() => moduleExport(() => import('../ipc/interviewQaStore.js'), ['interviewQaStoreKey'])),
  loadCareerDocuments: lazily(() => moduleExport(() => import('./careerDocumentText.js'), ['loadCareerDocumentText'])),
  loadCandidateName: lazily(() => moduleExport(() => import('./candidateName.js'), ['loadCandidateName'])),
  loadListing: lazily(() => moduleExport(() => import('../ipc/interviewPreparation.js'), ['loadInterviewListingText'])),
  draftAnswer: lazily(() => moduleExport(() => import('./draftAnswer.js'), ['draftCandidateAnswer'])),
  draftWork: lazily(() => moduleExport(() => import('./draftAnswer.js'), ['draftCandidateWork'])),
  orderCards: lazily(() => moduleExport(() => import('../ipc/interviewQaPractice.js'), ['orderPracticeQuestions'])),
  engineFactory: lazily(() => moduleExport(() => import('../interviewPracticeCallEngine.js'), ['createPracticeCallEngine'])),
  helperFactory: lazily(() => moduleExport(() => import('../interviewPracticeAudio.js'), ['createPracticeAudioHelper'])),
  sessionsFactory: lazily(() => moduleExport(() => import('../interviewPracticeTransport.js'), ['createInterviewerSession'])),
  inference: lazily(() => moduleExport(() => import('./models/inferenceWorker.js'), ['createPracticeInference'])),
  analyze: lazily(() => moduleExport(() => import('./analysis/analyzeCall.js'), ['analyzeCall', 'analyze', 'createAnalyzeCall'])),
  callSound: lazily(() => moduleExport(() => import('./audio/callSound.js'), ['createCallSound'])),
  callRoom: lazily(() => moduleExport(() => import('./audio/callSound.js'), ['roomFor'])),
  callCodec: lazily(() => moduleExport(() => import('./audio/callCodec.js'), ['createCallCodec'])),
  mixdown: lazily(() => moduleExport(() => import('./audio/mixdown.js'), ['mixTracks'])),
  trackFactory: lazily(() => moduleExport(() => import('./audio/trackWriter.js'), ['createInterviewerTrack'])),
  trimStart: lazily(() => moduleExport(() => import('./audio/trimWav.js'), ['trimWavStart'])),
  trimEnd: lazily(() => moduleExport(() => import('./audio/trimWav.js'), ['trimWavEnd'])),
  planCall: lazily(() => moduleExport(() => import('./callPlanner.js'), ['planCall'])),
  earFactory: lazily(() => moduleExport(() => import('./ear.js'), ['createPracticeEar'])),
  usageLimit: lazily(() => moduleExport(() => import('../ipc/claudePause.js'), ['claudeUsageLimit'])),
  readKey: lazily(() => moduleExport(() => import('./eleven/elevenKey.js'), ['readElevenLabsKey'])),
  subscriptionTier: lazily(() => moduleExport(() => import('./eleven/dialogueVoice.js'), ['fetchSubscriptionTier'])),
  rateForTier: lazily(() => moduleExport(() => import('./eleven/dialogueVoice.js'), ['rateForTier'])),
  voiceFactory: lazily(() => moduleExport(() => import('./eleven/dialogueVoice.js'), ['createDialogueVoiceFactory'])),
  panelVoiceFactory: lazily(() => moduleExport(() => import('./eleven/panelVoice.js'), ['createPanelVoiceFactory'])),
  candidateVoice: lazily(() => moduleExport(() => import('./candidateVoice.js'), ['createCandidateVoice'])),
  visuals: lazily(() => moduleExport(() => import('./visuals.js'), ['makeVisuals'])),
  transcribeVerbatim: lazily(() => moduleExport(() => import('./eleven/scribe.js'), ['transcribeVerbatim'])),
  modelStore: lazily(() => moduleExport(() => import('./models/modelStore.js'), ['createModelStore'])),
  questionHistory: lazily(() => moduleExport(() => import('./questionHistory.js'), ['createQuestionHistory'])),
  afconvert: lazily(async () => args => execFile('/usr/bin/afconvert', args)),
});
/** Download sizes by model name from the store's specs, for a store whose status() carries none. */
async function defaultModelSizes() {
  try {
    const { MODEL_SPECS } = await import('./models/modelStore.js');
    return Object.fromEntries(MODELS.map(name => [name, MODEL_SPECS[name]?.bytes]));
  } catch { return null; }
}
/** Whole modules, kept apart so every DEFAULTS entry resolves to a function. */
const MODULES = Object.freeze({
  prompts: lazily(() => import('../interviewPracticeCallPrompt.js')),
  catalog: lazily(() => import('./eleven/voiceCatalog.js')),
  voiceLibrary: lazily(() => import('./eleven/voiceLibrary.js')),
  dialogueVoice: lazily(() => import('./eleven/dialogueVoice.js')),
});

export { DEFAULTS, MODULES, defaultModelSizes };
