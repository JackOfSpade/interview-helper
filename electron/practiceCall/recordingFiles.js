// The call's recording on disk: encoding it, and tidying what earlier calls left behind.
import path from 'node:path';
import { PARTIAL_RECORDING_FILE, RECORDINGS_KEPT } from './callStore.js';
import { logNote, logWarn } from './logNote.js';

/** `currentCall` gives the call the service holds now, or null: its files are never touched. */
export function createRecordingFiles({ store, fs, audioFs, resolve, logger, currentCall }) {
  /**
   * Raw audio (the two tracks recorded during a call and their uncompressed mix, about 60 to 150 MB each for a
   * 30-minute call) is left behind when a review failed or the app quit during a call or its review. Nothing reads it
   * again, so it would pile up for ever. For every call but `protect` and the live one: with a finished recording,
   * or with no call record (nothing in the app can open that call), the raw files are deleted; with a record but no
   * recording, call.m4a is made from them first, and they are deleted only once it exists. Records, reviews,
   * recordings and debug logs are never touched here.
   */
  async function tidyLeftoverAudio(protect) {
    let found;
    let recent;
    try {
      found = await store.leftoverAudio?.({ protect });
      // A call outside the newest RECORDINGS_KEPT will not keep a recording, so there is nothing to rescue for it.
      recent = new Set(((await store.recordedCallsNewestFirst?.()) ?? []).slice(0, RECORDINGS_KEPT));
    } catch { return { tidied: [], pruned: [] }; }
    const tidied = [];
    for (const item of found || []) {
      if (currentCall()?.callId === item.callId) continue; // a call that started meanwhile is recording into it
      const names = item.raw.map(entry => entry.name);
      const rescue = !item.hasRecording && item.hasRecord && recent.has(item.callId);
      // The raw tracks of a recent call whose review failed are kept for a retry (retryAnalysis deletes them once it succeeds).
      if (!rescue && item.hasRecord && recent.has(item.callId) && (await store.readAnalysis?.(item.callId).catch(() => null))?.status === 'failed') continue;
      try {
        if (rescue) {
          const mixedPath = path.join(item.dir, 'call.wav');
          // With both tracks there the mix is made again: one left by a quit or a full disk may be half written.
          if (names.includes('candidate.wav') && names.includes('interviewer.wav')) {
            const mixdown = await resolve('mixdown');
            await mixdown({ candidatePath: path.join(item.dir, 'candidate.wav'), interviewerPath: path.join(item.dir, 'interviewer.wav'), outPath: mixedPath, fs: audioFs });
          } else if (!names.includes('call.wav')) continue; // half a call: left alone
          await encodeRecording(mixedPath, item.dir);
          if (!(await store.hasAudio(item.callId))) continue;
        }
        if (currentCall()?.callId === item.callId) continue;
        // The mix a rescue just made is raw audio too.
        const { deleted } = await store.deleteRawAudio(item.callId, [...new Set([...names, 'call.wav'])]);
        if (deleted.length) {
          tidied.push({ callId: item.callId, deleted, rescued: rescue });
          logNote(logger, `leftover audio of ${item.callId}: ${rescue ? 'recording made, ' : ''}deleted ${deleted.join(', ')}`);
        }
      } catch (error) {
        logWarn(logger, `[PracticeCall] leftover audio of ${item.callId} kept: ${error?.message || error}`);
      }
    }
    // Then only the newest RECORDINGS_KEPT calls keep their recording (never the one just finished or a live one).
    let pruned = [];
    try {
      const live = currentCall();
      if (!(live && !live.finished)) ({ pruned } = (await store.pruneRecordings?.({ keep: RECORDINGS_KEPT, protect })) ?? { pruned: [] });
      for (const item of pruned) logNote(logger, `recording of ${item.callId} removed: only the newest ${RECORDINGS_KEPT} calls keep theirs`);
    } catch (error) {
      logWarn(logger, `[PracticeCall] old recordings not pruned: ${error?.message || error}`);
    }
    return { tidied, pruned };
  }

  /**
   * call.m4a from the mix, encoded under another name and renamed into place: a quit or a full disk never leaves a
   * half-written file that reads as the recording (and lets the raw tracks be deleted). Resolves to the finished
   * file's entry, or null when the encoder made none.
   */
  async function encodeRecording(mixedPath, dir) {
    const partial = path.join(dir, PARTIAL_RECORDING_FILE);
    try {
      const afconvert = await resolve('afconvert');
      await afconvert(['-f', 'm4af', '-d', 'aac', '-b', '64000', mixedPath, partial]);
      const produced = await fs.lstat(partial).catch(() => null);
      if (!produced?.isFile() || produced.isSymbolicLink()) return null;
      await fs.rename(partial, path.join(dir, 'call.m4a'));
      return produced;
    } catch (error) {
      await fs.unlink(partial).catch(() => {});
      throw error;
    }
  }

  return { tidyLeftoverAudio, encodeRecording };
}
