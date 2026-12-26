import { useCallback, useRef, useState } from 'react';
import { filesToDropPayloads } from '../utils/fileDropUtils';
import { generateId } from '../utils/idGenerator';
import { INTERVIEW_RUN_ID_RE } from '../utils/interviewRunIdGrammar';
import { approveCareerImportCompilation, beginCareerImportCompilation, failCareerImportCompilation } from '../utils/jobCareerCompilationReceipt';
import { convertCareerDrop, needsCareerConversion, UNSAFE_CAREER_NAME } from './careerConversionText';
import { careerFilePaths, clearCareerImportState, clearPreparationState, safeFilename, safeReceiptError, sameSafeFilenames } from './panelState';

/**
 * An interview's career files: dropping or choosing them, converting and reading them, and recovering an interrupted
 * read. `operationRef` and `setRunBusy` are shared with Prepare, so only one of the two runs at a time.
 */
export function useCareerImport({ id, data, onPatch, runBusy, setRunBusy, operationRef, invalidatePreparation }) {
  // True while files are dragged over the drop area.
  const [dropActive, setDropActive] = useState(false);
  const [careerInputError, setCareerInputError] = useState(null);
  const [careerRecoveryDiscard, setCareerRecoveryDiscard] = useState(false);
  const [careerConverting, setCareerConverting] = useState(false);
  const [careerConversion, setCareerConversion] = useState(null);
  const careerConvertingRef = useRef(false);
  const careerOperationRef = useRef(0);
  const localCareerRunRef = useRef(null);
  const importReceipt = data.interviewHelperCareerCompilation;
  const clearImportedCareerSource = useCallback(() => {
    if (data.interviewHelperCareerMode !== 'import') return;
    careerOperationRef.current += 1; invalidatePreparation();
    onPatch({ interviewHelperCareerMode: 'none', interviewHelperSourceNodeId: null, interviewHelperSourceSnapshotId: null, ...clearCareerImportState(), ...clearPreparationState() });
  }, [data.interviewHelperCareerMode, invalidatePreparation, onPatch]);
  const compileCareerFiles = useCallback(async files => {
    let filePaths = careerFilePaths(files);
    let filenames = filePaths.map(path => safeFilename(path.split(/[\\/]/u).pop())).filter(Boolean);
    if (runBusy || operationRef.current || localCareerRunRef.current || !filePaths.length || !window.electronAPI?.parseCareerData) return;
    if (filenames.length !== filePaths.length) {
      setCareerRecoveryDiscard(false);
      setCareerInputError(UNSAFE_CAREER_NAME);
      return;
    }
    const resumableCandidate = ['compiling', 'failed'].includes(importReceipt?.status) && typeof importReceipt?.generation === 'string' && INTERVIEW_RUN_ID_RE.test(importReceipt?.manualAiRunId || '')
      ? importReceipt : null;
    const savedFilenames = data.interviewHelperCareerFilenames;
    if (resumableCandidate && Array.isArray(savedFilenames) && !sameSafeFilenames(savedFilenames, filenames)
      && sameSafeFilenames([...savedFilenames].sort(), [...filenames].sort())) {
      // The same files in a different drag order are the same documents, but the
      // snapshot fingerprint is order-sensitive: resume in the recorded order.
      const remaining = filePaths.map((path, index) => ({ path, name: filenames[index] }));
      const ordered = savedFilenames.map(name => remaining.splice(remaining.findIndex(item => item.name === name), 1)[0]);
      filePaths = ordered.map(item => item.path); filenames = ordered.map(item => item.name);
    }
    if (resumableCandidate && !sameSafeFilenames(data.interviewHelperCareerFilenames, filenames)) {
      // A durable run is bound to its original documents. Do not let a new
      // selection reuse that identity; its existing recovery must be resolved
      // or resumed with the same safe filename list first. No run is live here: that returned above.
      setCareerInputError('Career compilation is awaiting recovery for its original files. Reselect those same files to resume safely, or discard that settled recovery before importing different files.');
      setCareerRecoveryDiscard(true);
      return;
    }
    setCareerInputError(null); setCareerRecoveryDiscard(false);
    const token = ++careerOperationRef.current;
    const resumable = resumableCandidate;
    const generation = resumable?.generation || `interview-helper:career:${generateId()}`;
    const manualAiRunId = resumable?.manualAiRunId || `interview-helper:compile:${generateId()}`;
    const receipt = beginCareerImportCompilation({ generation, manualAiRunId });
    if (!receipt) return;
    operationRef.current = { kind: 'career', runId: manualAiRunId };
    setRunBusy(true);
    localCareerRunRef.current = manualAiRunId;
    invalidatePreparation();
    onPatch({ interviewHelperCareerMode: 'import', interviewHelperSourceNodeId: null, interviewHelperSourceSnapshotId: null, interviewHelperCareerGeneration: generation, interviewHelperCareerCompilation: receipt, interviewHelperCareerSnapshotId: null, interviewHelperCareerFingerprint: null, interviewHelperCareerFilenames: filenames, ...clearPreparationState() });
    try {
      const reply = await window.electronAPI.parseCareerData({ filePaths, nodeId: id, manualAiRunId });
      const approved = reply?.success && approveCareerImportCompilation(receipt, { generation, attemptId: receipt.attemptId, careerSnapshotId: reply.careerSnapshotId, profileFingerprint: reply.fingerprint });
      if (!approved) throw new Error(reply?.error || 'Career compilation did not return an approved snapshot.');
      if (token !== careerOperationRef.current) return;
      onPatch({ interviewHelperCareerMode: 'import', interviewHelperCareerGeneration: generation, interviewHelperCareerCompilation: approved, interviewHelperCareerSnapshotId: approved.careerSnapshotId, interviewHelperCareerFingerprint: approved.profileFingerprint || null });
    } catch {
      if (token === careerOperationRef.current) onPatch({ interviewHelperCareerCompilation: failCareerImportCompilation(receipt, { generation, attemptId: receipt.attemptId, error: safeReceiptError() }) });
    }
    finally {
      if (localCareerRunRef.current === manualAiRunId) localCareerRunRef.current = null;
      if (operationRef.current?.runId === manualAiRunId) { operationRef.current = null; setRunBusy(false); }
    }
  }, [data.interviewHelperCareerFilenames, id, importReceipt, invalidatePreparation, runBusy, onPatch, operationRef, setRunBusy]);
  const discardCareerRecovery = useCallback(() => {
    if (!careerRecoveryDiscard) return;
    onPatch(clearCareerImportState());
    setCareerInputError('Previous career recovery was discarded. Choose or drop the new career files to start a new compilation.'); setCareerRecoveryDiscard(false);
  }, [careerRecoveryDiscard, onPatch]);
  // Any file type may be dropped: each is converted to plain text first, then
  // the converted (or pass-through .txt/.md) files go through the unchanged compile.
  const startCareerFiles = useCallback(async files => {
    const dropped = careerFilePaths(files);
    if (!dropped.length || runBusy || operationRef.current || localCareerRunRef.current || careerConvertingRef.current) return;
    if (!needsCareerConversion(dropped)) { setCareerConversion(null); await compileCareerFiles(files); return; }
    if (dropped.some(path => !safeFilename(path.split(/[\\/]/u).pop()))) { await compileCareerFiles(files); return; }
    careerConvertingRef.current = true; setCareerConverting(true); setCareerInputError(null);
    const converted = await convertCareerDrop(id, dropped);
    careerConvertingRef.current = false; setCareerConverting(false);
    setCareerConversion(converted.rows);
    if (converted.error) { setCareerInputError(converted.error); return; }
    if (converted.warning) setCareerInputError(converted.warning);
    await compileCareerFiles(converted.good.map(filePath => ({ filePath })));
  }, [compileCareerFiles, id, operationRef, runBusy]);
  const openConvertedText = useCallback(async token => {
    if (typeof window.interviewAppAPI?.revealConvertedCareerFile !== 'function') { setCareerInputError('The converted text could not be opened.'); return; }
    try { await window.interviewAppAPI?.revealConvertedCareerFile?.({ token }); } catch { setCareerInputError('The converted text could not be opened.'); }
  }, []);
  const nativeDragOver = useCallback(event => {
    event.preventDefault();
    event.stopPropagation();
    setDropActive(true);
  }, []);
  const nativeDrop = useCallback(event => {
    event.preventDefault();
    event.stopPropagation();
    setDropActive(false);
    const files = filesToDropPayloads(event.dataTransfer?.files).map(file => ({ filePath: file.path, filename: file.name }));
    void startCareerFiles(files);
  }, [startCareerFiles]);
  // Files can be dropped on the area above or picked in the native chooser.
  const chooseCareerFiles = useCallback(async () => {
    if (typeof window.interviewAppAPI?.chooseCareerFiles !== 'function') return;
    let paths = [];
    try { paths = await window.interviewAppAPI.chooseCareerFiles(); } catch { setCareerInputError('The file chooser could not be opened. Drop the files here instead.'); return; }
    const files = (Array.isArray(paths) ? paths : []).filter(filePath => typeof filePath === 'string' && filePath.trim()).map(filePath => ({ filePath }));
    if (files.length) void startCareerFiles(files);
  }, [startCareerFiles]);
  return { dropActive, setDropActive, careerConverting, careerConvertingRef, careerConversion, careerInputError, careerRecoveryDiscard, localCareerRunRef,
    clearImportedCareerSource, discardCareerRecovery, chooseCareerFiles, openConvertedText, nativeDragOver, nativeDrop };
}
