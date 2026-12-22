// The model check's notices in the main window: a new model is in use, was not taken, or has to be
// tested by hand (electron/practiceCall/modelUpgrades.js decides; this only shows and dismisses them).
export const AI_MODEL_NOTICES_GET_CHANNEL = 'interview-app:get-ai-model-notices';
export const AI_MODEL_NOTICE_DISMISS_CHANNEL = 'interview-app:dismiss-ai-model-notice';
export const AI_MODEL_NOTICES_CHANGED_CHANNEL = 'interview-app:ai-model-notices-changed';

export function registerAiModelNoticeHandlers({ ipcMain, guarded, upgrades }) {
  ipcMain.handle(AI_MODEL_NOTICES_GET_CHANNEL, guarded(() => upgrades.notices()));
  ipcMain.handle(AI_MODEL_NOTICE_DISMISS_CHANNEL, guarded(async (args) => {
    const keys = args && typeof args === 'object' && !Array.isArray(args) ? Object.keys(args) : null;
    if (!keys || keys.length !== 1 || keys[0] !== 'id') throw new TypeError('That notice is not known.');
    await upgrades.dismiss(args.id);
    return upgrades.notices();
  }));
}
