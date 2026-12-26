// What the interview setup panel reads from and writes to a saved interview: pure checks and patches, no React.
import { preparationFailureMessageFor } from '../utils/preparationFailureMessages';
import { SHA_256_HEX_RE } from '../utils/sha256Hex';
import { canonicalInterviewJobUrl, interviewPreparationInputDigest, validInterviewPreparationBrief } from '../utils/interviewHelper';

export const snapshotId = value => typeof value === 'string' && SHA_256_HEX_RE.test(value) ? value : null;
// File names and labels are retained in the saved interview. Do not
// silently remove invisible characters: doing so can make the displayed value
// differ from the file/value that the user selected.
const hasUnsafeDisplayCharacters = value => /[\p{Cc}\p{Cf}]/u.test(value);
export const boundedText = (value, limit = 512) => typeof value === 'string'
  && !hasUnsafeDisplayCharacters(value) && value.trim() && value.trim().length <= limit ? value.trim() : null;
export const safeFilename = value => boundedText(value, 180);
export const sameSafeFilenames = (left, right) => Array.isArray(left) && Array.isArray(right)
  && left.length === right.length && left.every((value, index) => value === right[index]);

// The usable file paths of a drop or choice. A macOS app bundle is a folder, not a document.
export const careerFilePaths = files => (Array.isArray(files) ? files : []).map(file => file?.filePath || file?.path).filter(path => typeof path === 'string' && path.trim() && !/\.app[\\/]*$/iu.test(path));
// Fire a cancel request whose reply nobody waits for.
export const sendAndForget = request => { try { Promise.resolve(request()).catch(() => {}); } catch { /* the reply is ignored either way */ } };

export const TYPED_JOB_MAX = 2000;
const TYPED_KINDS = ['link', 'found', 'generated'];
export const typedJobKind = value => TYPED_KINDS.includes(value) ? value : null;
export const typedJobNotes = value => (Array.isArray(value) ? value : []).map(note => boundedText(note, 400)).filter(Boolean).slice(0, 6);
export const clearTypedJobResult = () => ({ interviewHelperTypedJobKind: null, interviewHelperTypedJobNotes: null });
export const clearPreparationState = () => ({ interviewHelperPreparation: null, interviewHelperPreparationRecordId: null, interviewHelperPreparationInputBinding: null, interviewHelperPreparationInputDigest: null, interviewHelperPreparationRunId: null });
export const clearCareerImportState = () => ({ interviewHelperCareerGeneration: null, interviewHelperCareerCompilation: null, interviewHelperCareerSnapshotId: null, interviewHelperCareerFingerprint: null, interviewHelperCareerFilenames: [] });
export function projectBundle(reply) {
  const value = reply?.bundle || reply?.artifact || reply;
  const artifactId = boundedText(value?.artifactId, 256);
  const label = safeFilename(value?.label || value?.displayName || value?.filename || value?.name);
  const candidateDigest = value?.digest || value?.applicationArtifactDigest;
  const digest = typeof candidateDigest === 'string' && SHA_256_HEX_RE.test(candidateDigest) ? candidateDigest : null;
  const integritySummary = boundedText(value?.integritySummary || value?.integrity || value?.verification?.status, 500);
  const listingSource = LISTING_SOURCES.includes(value?.listingSource) ? value.listingSource : null;
  return artifactId && SHA_256_HEX_RE.test(artifactId) && label && digest ? { artifactId, label, digest, ...(integritySummary ? { integritySummary } : {}), ...(listingSource ? { listingSource } : {}) } : null;
}
export const bundleDisplayChanged = (a, b) => a.label !== b.label || a.integritySummary !== b.integritySummary || a.listingSource !== b.listingSource;
// Where the job listing Prepare used came from, as the bundle reports it.
const LISTING_SOURCES = ['given', 'found', 'generated'];
export const LISTING_SOURCE_TEXT = Object.freeze({
  given: 'Job listing: given · the posting from your application or the link you typed',
  found: 'Job listing: found · a real, open posting found online for this role',
  generated: "Job listing: generated · written by AI as a stand-in, not the employer's text",
  none: 'Job listing: none yet · choose an application or type a job above',
});
export const LISTING_SOURCE_TAG = Object.freeze({ given: 'given', found: 'found online', generated: 'AI-written listing' });
export const safeReceiptError = () => 'The career files could not be read. Choose them again.';
const safePreparationRecoveryError = () => 'Preparation did not complete. Resume or change setup to try again.';
export const preparationFailureMessage = code => preparationFailureMessageFor(code, safePreparationRecoveryError());
export function preparationFor(data, activeSnapshotId) {
  const bundle = data.interviewHelperApplicationBundle;
  const url = canonicalInterviewJobUrl(data.interviewHelperJobUrl);
  const binding = interviewPreparationInputDigest({ snapshotId: activeSnapshotId, jobUrl: url, bundleArtifactId: bundle?.artifactId });
  return binding && data.interviewHelperPreparationInputBinding === binding && validInterviewPreparationBrief(data.interviewHelperPreparation, { snapshotId: activeSnapshotId, bundleArtifactId: bundle?.artifactId, bundleDigest: bundle?.digest }) ? data.interviewHelperPreparation : null;
}
export function briefItemText(item) {
  if (typeof item === 'string') return item;
  return boundedText(item?.fact, 1200) || boundedText(item?.point, 1200) || '';
}
