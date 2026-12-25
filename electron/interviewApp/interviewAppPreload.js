// CommonJS preload for the main window of the standalone Interview Helper app.
//
// It exposes `window.electronAPI` for career data, preparation, Q&A, practice calls
// and Claude's progress, and `window.interviewAppAPI` for the app itself (saved
// state, file and folder choosers, settings, bug reports).
const { contextBridge, ipcRenderer, webUtils } = require('electron');

function createListener(channel) {
  return (callback) => {
    const fn = (_event, data) => callback(data);
    ipcRenderer.on(channel, fn);
    return () => ipcRenderer.removeListener(channel, fn);
  };
}

contextBridge.exposeInMainWorld('electronAPI', {
  getPathForFile: file => webUtils.getPathForFile(file),

  // Career data
  parseCareerData: args => ipcRenderer.invoke('parse-career-data', args),
  loadInterviewHelperCareerSnapshot: args => ipcRenderer.invoke('load-interview-helper-career-snapshot', args),

  // Applications and preparation
  listInterviewApplicationFolders: (args) => {
    const { nodeId } = args || {};
    return ipcRenderer.invoke('list-interview-application-folders', { nodeId });
  },
  selectInterviewApplicationFolder: (args) => {
    const { nodeId, token } = args || {};
    return ipcRenderer.invoke('select-interview-application-folder', { nodeId, token });
  },
  loadInterviewApplicationBundle: args => ipcRenderer.invoke('load-interview-preparation-bundle', args),
  loadInterviewPreparedBrief: (args) => {
    const { nodeId, briefRecordId, snapshotId, jobUrl, bundleArtifactId, bundleArtifactDigest } = args || {};
    return ipcRenderer.invoke('load-interview-prepared-brief', {
      nodeId, briefRecordId, snapshotId, canonicalJobUrl: jobUrl, bundleArtifactId, bundleArtifactDigest,
    });
  },
  prepareInterviewBrief: (args) => {
    const { nodeId, snapshotId, jobUrl, bundleArtifactId, manualAiRunId, reuseExisting = false } = args || {};
    return ipcRenderer.invoke('build-interview-brief', {
      nodeId, snapshotId, canonicalJobUrl: jobUrl, bundleArtifactId, manualAiRunId, reuseExisting: reuseExisting === true,
    });
  },

  // Q&A
  loadInterviewQa: (args) => {
    const { nodeId, snapshotId = null, jobUrl = null, bundleArtifactId = null } = args || {};
    return ipcRenderer.invoke('load-interview-qa', { nodeId, snapshotId, canonicalJobUrl: jobUrl || null, bundleArtifactId: bundleArtifactId || null });
  },
  addInterviewQaTopic: (args) => {
    const { nodeId, text } = args || {};
    return ipcRenderer.invoke('add-interview-qa-topic', { nodeId, text });
  },
  deleteInterviewQaTopic: (args) => {
    const { nodeId, topicId } = args || {};
    return ipcRenderer.invoke('delete-interview-qa-topic', { nodeId, topicId });
  },
  saveInterviewQaCard: (args) => {
    const { nodeId, scope, card } = args || {};
    return ipcRenderer.invoke('save-interview-qa-card', { nodeId, scope, card });
  },
  addInterviewQaCard: (args) => {
    const { nodeId, scope, card } = args || {};
    return ipcRenderer.invoke('add-interview-qa-card', { nodeId, scope, card });
  },
  deleteInterviewQaCard: (args) => {
    const { nodeId, scope, cardId } = args || {};
    return ipcRenderer.invoke('delete-interview-qa-card', { nodeId, scope, cardId });
  },
  makeInterviewQaKeyPoints: (args) => {
    const { nodeId, scope, cardId } = args || {};
    return ipcRenderer.invoke('make-interview-qa-key-points', { nodeId, scope, cardId });
  },
  rewriteInterviewQaAnswer: (args) => {
    const { nodeId, scope, cardId, snapshotId, bundleArtifactId = null } = args || {};
    return ipcRenderer.invoke('rewrite-interview-qa-answer', { nodeId, scope, cardId, snapshotId, bundleArtifactId });
  },
  clearInterviewQaCards: (args) => {
    const { nodeId, scope } = args || {};
    return ipcRenderer.invoke('clear-interview-qa-cards', { nodeId, scope });
  },
  clearInterviewQaTopics: (args) => {
    const { nodeId } = args || {};
    return ipcRenderer.invoke('clear-interview-qa-topics', { nodeId });
  },
  undoClearInterviewQaCards: (args) => {
    const { nodeId, scope } = args || {};
    return ipcRenderer.invoke('undo-clear-interview-qa-cards', { nodeId, scope });
  },
  undoClearInterviewQaTopics: (args) => {
    const { nodeId } = args || {};
    return ipcRenderer.invoke('undo-clear-interview-qa-topics', { nodeId });
  },
  undoInterviewQa: (args) => {
    const { nodeId, scope } = args || {};
    return ipcRenderer.invoke('undo-interview-qa', { nodeId, scope });
  },
  redoInterviewQa: (args) => {
    const { nodeId, scope } = args || {};
    return ipcRenderer.invoke('redo-interview-qa', { nodeId, scope });
  },

  // General Q&A: one set for every interview, written from career data alone
  loadGeneralQa: () => ipcRenderer.invoke('load-general-qa', {}),
  saveGeneralQaCard: (args) => {
    const { card } = args || {};
    return ipcRenderer.invoke('save-general-qa-card', { card });
  },
  addGeneralQaCard: (args) => {
    const { card } = args || {};
    return ipcRenderer.invoke('add-general-qa-card', { card });
  },
  moveGeneralQaCard: (args) => {
    const { cardId, targetId, after } = args || {};
    return ipcRenderer.invoke('move-general-qa-card', { cardId, targetId, after: after === true });
  },
  deleteGeneralQaCard: (args) => {
    const { cardId } = args || {};
    return ipcRenderer.invoke('delete-general-qa-card', { cardId });
  },
  makeGeneralQaKeyPoints: (args) => {
    const { cardId } = args || {};
    return ipcRenderer.invoke('make-general-qa-key-points', { cardId });
  },
  rewriteGeneralQaAnswer: (args) => {
    const { cardId, snapshotId } = args || {};
    return ipcRenderer.invoke('rewrite-general-qa-answer', { cardId, snapshotId });
  },
  clearGeneralQaCards: () => ipcRenderer.invoke('clear-general-qa-cards', {}),
  undoClearGeneralQaCards: () => ipcRenderer.invoke('undo-clear-general-qa-cards', {}),
  undoGeneralQa: () => ipcRenderer.invoke('undo-general-qa', {}),
  redoGeneralQa: () => ipcRenderer.invoke('redo-general-qa', {}),
  generateGeneralQa: (args) => {
    const { snapshotId, runId, replace = false } = args || {};
    return ipcRenderer.invoke('generate-general-qa', { snapshotId, runId, replace: replace === true });
  },
  cancelGeneralQa: (args) => {
    const { runId } = args || {};
    return ipcRenderer.invoke('cancel-general-qa', { runId });
  },

  // Practice call
  startPracticeCall: ({ nodeId, briefRecordId, snapshotId, canonicalJobUrl, bundleArtifactId, bundleArtifactDigest, steering, repeatInterviewId }) => ipcRenderer.invoke('practice-call:start', {
    nodeId, briefRecordId, snapshotId, canonicalJobUrl, bundleArtifactId, bundleArtifactDigest,
    ...(typeof steering === 'string' ? { steering } : {}),
    ...(typeof repeatInterviewId === 'string' ? { repeatInterviewId } : {}),
  }),
  // Rehearsals: every saved question that has an answer, the picked ones in the order they are asked, one as it will be asked, and the interview itself.
  recallQuestions: () => ipcRenderer.invoke('recall-questions', {}),
  recallTurns: ({ cardIds }) => ipcRenderer.invoke('recall-turns', { cardIds }),
  recallItem: ({ cardId }) => ipcRenderer.invoke('recall-item', { cardId }),
  startRecallCall: ({ nodeId, cardIds }) => ipcRenderer.invoke('practice-call:start', { nodeId, recall: { cardIds } }),
  interviewCallRunning: ({ nodeId }) => ipcRenderer.invoke('practice-call:interview-running', { nodeId }),
  listSavedPracticeInterviews: ({ nodeId }) => ipcRenderer.invoke('practice-call:list-saved', { nodeId }),
  removeSavedPracticeInterview: ({ nodeId, id }) => ipcRenderer.invoke('practice-call:remove-saved', { nodeId, id }),
  openPracticeReplay: ({ nodeId, callId }) => ipcRenderer.invoke('practice-call:open-replay', { nodeId, callId }),
  listPracticeCalls: ({ nodeId }) => ipcRenderer.invoke('practice-call:list', { nodeId }),

  // Claude: progress, pause and accounts
  getClaudeTaskStatus: () => ipcRenderer.invoke('get-claude-task-status'),
  getClaudeTaskActivity: () => ipcRenderer.invoke('get-claude-task-activity'),
  onClaudeTaskActivity: createListener('claude-task:activity'),
  holdClaude: key => ipcRenderer.invoke('claude-pause:hold', { key }),
  releaseClaude: key => ipcRenderer.invoke('claude-pause:release', { key }),
  drainClaude: key => ipcRenderer.invoke('claude-pause:drain', { key }),
  resumeClaudeUsageNow: () => ipcRenderer.invoke('claude-usage:resume-now'),
  addClaudeAccount: () => ipcRenderer.invoke('claude-accounts:add'),
  cancelClaudeAccountLogin: () => ipcRenderer.invoke('claude-accounts:cancel-login'),

  cancelNodeTask: (nodeId, cause = null) => ipcRenderer.send('cancel-node-task', nodeId, cause),
  cancelNodeTaskAndWait: (nodeId, cause = null) => ipcRenderer.invoke('cancel-node-task-and-wait', { nodeId, cause }),
});

contextBridge.exposeInMainWorld('interviewAppAPI', Object.freeze({
  loadState: () => ipcRenderer.invoke('interview-app:load-state'),
  saveState: state => ipcRenderer.invoke('interview-app:save-state', state),
  // The window is closing or the app is quitting: the main process asks for the newest state and waits for the answer.
  onSaveStateNow: createListener('interview-app:save-state-now'),
  stateSavedNow: () => ipcRenderer.send('interview-app:state-saved-now'),
  // The interview list as a file the person keeps, and back from one.
  // File > Save Interviews… and Load Interviews…: 'save' or 'load'.
  onFileCommand: createListener('interview-app:file-command'),
  saveStateToFile: () => ipcRenderer.invoke('interview-app:save-state-to-file'),
  loadStateFromFile: () => ipcRenderer.invoke('interview-app:load-state-from-file'),
  chooseCareerFiles: () => ipcRenderer.invoke('interview-app:choose-career-files'),
  deleteInterviewData: session => ipcRenderer.invoke('interview-app:delete-interview-data', session),
  chooseAppliedJobsFolder: () => ipcRenderer.invoke('interview-app:choose-applied-jobs-folder'),
  resolveInterviewTypedJob: (args) => {
    const { nodeId, text, runId, generate } = args || {};
    return ipcRenderer.invoke('resolve-interview-typed-job', { nodeId, text, ...(typeof runId === 'string' ? { runId } : {}), ...(generate === true ? { generate: true } : {}) });
  },
  summarizeInterviewListing: (args) => {
    const { nodeId, artifactId } = args || {};
    return ipcRenderer.invoke('summarize-interview-listing', { nodeId, artifactId });
  },
  cancelInterviewBrief: (args) => {
    const { nodeId, runId } = args || {};
    return ipcRenderer.invoke('cancel-interview-brief', { nodeId, runId });
  },
  cancelInterviewTypedJob: (args) => {
    const { nodeId, runId } = args || {};
    return ipcRenderer.invoke('cancel-interview-typed-job', { nodeId, runId });
  },
  // Career files of any type are converted to text before the text-only compile reads them.
  convertCareerFiles: (args) => {
    const { nodeId, filePaths } = args || {};
    return ipcRenderer.invoke('convert-interview-career-files', { nodeId, filePaths });
  },
  // Shows one converted text file in the file manager; the renderer names it only by an opaque token.
  revealConvertedCareerFile: (args) => {
    const { token } = args || {};
    return ipcRenderer.invoke('interview-app:reveal-converted-career-file', { token });
  },
  // Text size of every window of this app, in percent. The View menu changes it too.
  getTextSize: () => ipcRenderer.invoke('interview-app:get-text-size'),
  setTextSize: (args) => {
    const { percent } = args || {};
    return ipcRenderer.invoke('interview-app:set-text-size', { percent });
  },
  onTextSizeChanged: createListener('interview-app:text-size-changed'),
  // The candidate's voice in practice calls: 'female' or 'male'.
  getPracticeVoice: () => ipcRenderer.invoke('interview-app:get-practice-voice'),
  setPracticeVoice: (args) => {
    const { gender } = args || {};
    return ipcRenderer.invoke('interview-app:set-practice-voice', { gender });
  },
  // What the daily check for newer AI models found.
  getAiModelNotices: () => ipcRenderer.invoke('interview-app:get-ai-model-notices'),
  dismissAiModelNotice: (args) => {
    const { id } = args || {};
    return ipcRenderer.invoke('interview-app:dismiss-ai-model-notice', { id });
  },
  onAiModelNoticesChanged: createListener('interview-app:ai-model-notices-changed'),
  // The App menu's Settings… (⌘,).
  onOpenSettings: createListener('interview-app:open-settings'),
  // Q&A was written (a Prepare for a job, or General Q&A, payload { scope: 'foundation' }): whichever window shows it reloads.
  onInterviewQaChanged: createListener('interview-app:qa-changed'),
  // Bug report: the typed description and what the window saw. The main process adds the rest.
  copyBugReport: (args) => {
    const { description, renderer } = args || {};
    return ipcRenderer.invoke('interview-app:copy-bug-report', { description, renderer });
  },
  saveBugReport: (args) => {
    const { description, renderer } = args || {};
    return ipcRenderer.invoke('interview-app:save-bug-report', { description, renderer });
  },
}));
