/**
 * Application bundle intake: reads the fixed files of an application folder,
 * redacts identity, and stores the content-addressed private artifact that
 * Prepare, practice calls and regeneration read. Typed jobs are stored in the
 * same shape.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { JSDOM } from 'jsdom';
import { INTERVIEW_ANSWER_BINDING_STORE_DIR, INTERVIEW_ARTIFACT_STORE_DIR, INTERVIEW_PREPARED_BRIEF_STORE_DIR } from '../utils/pathSafety.js';
import {
  ID_RE,
  sha256,
  throwIfAborted,
  plainObject,
  isInside,
  hasControl,
  safeString,
  stable,
  noFollowFlag,
  normalizeInterviewPreparationJobUrlOrNull,
  privateStoreRoot,
} from './interviewPreparationCommon.js';

const ARTIFACT_DIR = INTERVIEW_ARTIFACT_STORE_DIR;
const ARTIFACT_SCHEMA_VERSION = 1;
// Briefs are separately content-addressed because the compact renderer copy is
// useful cache/UI state, not an authority.  Only this main-process store may
// authorize a brief for the live helper window.
export const PREPARED_BRIEF_DIR = INTERVIEW_PREPARED_BRIEF_STORE_DIR;
export const PREPARED_BRIEF_SCHEMA_VERSION = 1;
export const ANSWER_BINDING_DIR = INTERVIEW_ANSWER_BINDING_STORE_DIR;
const AUDIT_SCHEMA = 'infinite-canvas-generation-audit';
const AUDIT_VERSION = 1;
const MAX_HTML_BYTES = 4 * 1024 * 1024;
const MAX_LISTING_BYTES = 2 * 1024 * 1024;
const MAX_AUDIT_BYTES = 1024 * 1024;
const MAX_PDF_BYTES = 40 * 1024 * 1024;
const MAX_PROJECTION_CHARS = 24_000;
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
export const MAX_PREPARED_BRIEF_BYTES = 512 * 1024;
const EXPECTED_FILES = Object.freeze({
  html: 'Application.html',
  listing: 'Original Job Listing.md',
  audit: 'Generation Audit.json',
  resumePdf: 'Resume.pdf',
  coverPdf: 'Cover Letter.pdf',
});

function sameIdentity(a, b) { return a?.dev === b?.dev && a?.ino === b?.ino; }
/** Reminders are generic coaching: on a card that has an answer they only lengthen its key points. */
export const unansweredUnits = units => units.filter(unit => !unit.lines.length);

function directoryName(value) {
  const name = path.basename(value || '');
  return safeString(name, 180) || 'Selected application bundle';
}

export async function checkedDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('unsafe directory');
  const input = path.resolve(directory);
  const stat = await fs.promises.lstat(input);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe directory');
  const real = await fs.promises.realpath(input);
  // lstat rejects a selected-directory symlink. Do not reject a platform's
  // own ancestor alias (for example /var -> /private/var on macOS); every
  // child is separately realpath-checked against this canonical directory.
  return { input, real, identity: stat };
}

export async function ensureDirectoryStill(directory) {
  const current = await checkedDirectory(directory.input);
  if (current.real !== directory.real || !sameIdentity(current.identity, directory.identity)) throw new Error('directory replaced');
}

export async function openBoundFile(directory, filename, limit, required = true) {
  const filePath = path.resolve(directory.input, filename);
  if (!isInside(directory.input, filePath)) throw new Error('unsafe file');
  let before;
  try { before = await fs.promises.lstat(filePath); } catch (error) {
    if (!required && error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('unsafe file');
  const realFile = await fs.promises.realpath(filePath);
  if (realFile !== path.join(directory.real, filename)) throw new Error('unsafe file');
  const nofollow = noFollowFlag();
  let handle;
  try {
    handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | nofollow);
  } catch (error) {
    if (!nofollow || !['EINVAL', 'ENOTSUP', 'EOPNOTSUPP'].includes(error?.code)) throw error;
    before = await fs.promises.lstat(filePath);
    if (!before.isFile() || before.isSymbolicLink()) throw new Error('unsafe file');
    handle = await fs.promises.open(filePath, fs.constants.O_RDONLY);
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > limit || !sameIdentity(before, opened)) throw new Error('unsafe file');
    await ensureDirectoryStill(directory);
    const current = await fs.promises.lstat(filePath);
    if (!current.isFile() || current.isSymbolicLink() || !sameIdentity(current, opened)) throw new Error('file replaced');
    return { handle, opened, filePath, limit };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readOpened(file, encoding = null) {
  try {
    const chunks = []; let offset = 0;
    while (offset <= file.limit) {
      const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, file.limit + 1 - offset));
      const { bytesRead } = await file.handle.read(buffer, 0, buffer.length, offset);
      if (!bytesRead) break;
      chunks.push(buffer.subarray(0, bytesRead)); offset += bytesRead;
    }
    if (offset > file.limit) throw new Error('file too large');
    const final = await file.handle.stat();
    if (!sameIdentity(final, file.opened) || final.size !== file.opened.size || final.mtimeMs !== file.opened.mtimeMs || final.ctimeMs !== file.opened.ctimeMs) throw new Error('file changed');
    const current = await fs.promises.lstat(file.filePath);
    if (!current.isFile() || current.isSymbolicLink() || !sameIdentity(current, file.opened)) throw new Error('file replaced');
    const data = Buffer.concat(chunks, offset);
    return { data, text: encoding ? data.toString(encoding) : null, digest: sha256(data) };
  } finally { await file.handle.close(); }
}

// Infinite Canvas names a bundle's PDFs after the candidate ("Jack Wu
// Resume.pdf", "Jack Wu Cover Letter.pdf"); bundles saved before that use the
// fixed EXPECTED_FILES names. Read the single candidate-named file when there
// is exactly one, else the legacy name.
async function bundlePdfFilename(directory, legacyName) {
  const suffix = ` ${legacyName}`;
  let entries = [];
  try { entries = await fs.promises.readdir(directory.input, { withFileTypes: true }); } catch { return legacyName; }
  const named = entries.filter(entry => entry.isFile() && !entry.name.startsWith('.')
    && entry.name.length > suffix.length && entry.name.endsWith(suffix));
  return named.length === 1 ? named[0].name : legacyName;
}

async function readBundleFile(directory, filename, limit, required = true, encoding = 'utf8') {
  const opened = await openBoundFile(directory, filename, limit, required);
  return opened ? readOpened(opened, encoding) : null;
}

function requireNonBlankBundleText(file, filename) {
  // A zero-byte or whitespace-only required member can pass filesystem/hash
  // checks while contributing no application/listing evidence. Fail it at
  // intake rather than minting a deceptively complete opaque artifact.
  if (!file || typeof file.text !== 'string' || /^\s*$/u.test(file.text)) {
    throw new Error(`required bundle file ${filename} is empty`);
  }
}

// Digit runs that look phone-length but are plainly something else. Only these
// exact shapes are kept; every other long digit run is still redacted.
const NON_PHONE_NUMBER_SHAPES = [
  /^\d{4}-\d{2}-\d{2}$/u,
  /^(?:19|20)\d{2}\s*[-\u2013]\s*(?:19|20)\d{2}$/u,
  /^\d{1,6}\.\d{2}\s*-\s*\d{1,6}\.\d{2}$/u,
];

// Preserve semantic item boundaries without introducing control characters.
// Inline spans (including PDF-style wrapped text) stay in the same item; role
// headings, paragraphs and bullets must not become part of one sentence.
function separatedText(root) {
  const blocks = []; let parts = [];
  const boundary = () => {
    const value = redactIdentity(parts.join(' '));
    if (value) blocks.push(value);
    parts = [];
  };
  const blockTags = new Set(['P', 'LI', 'H2', 'H3', 'H4', 'H5', 'H6', 'SECTION', 'DIV', 'MAIN', 'UL', 'OL', 'DL', 'DT', 'DD', 'BLOCKQUOTE', 'TABLE', 'TR', 'BR']);
  const visit = node => {
    if (node.nodeType === 3) { parts.push(node.data); return; }
    const block = node.nodeType === 1 && blockTags.has(node.tagName);
    if (block) boundary();
    for (const child of node.childNodes) visit(child);
    if (block) boundary();
  };
  visit(root); boundary();
  // Redact each block before joining: safeString deliberately collapses all
  // whitespace and would otherwise erase this U+2029 paragraph separator.
  return blocks.join('\u2029');
}

function redactIdentity(text) {
  return safeString(String(text || '')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, '[redacted email]')
    .replace(/(?:\+?\d[\d .()-]{7,}\d)/gu, match => (NON_PHONE_NUMBER_SHAPES.some(shape => shape.test(match)) ? match : '[redacted phone]')), MAX_PROJECTION_CHARS);
}

function extractApplicationPositioning(html) {
  const dom = new JSDOM(html); // no script execution or resource loading by default
  try {
    const positions = { resume: '', coverLetter: '' };
    const panels = [...dom.window.document.querySelectorAll('[data-ic-document-panel]')].slice(0, 4);
    for (const panel of panels) {
      const kind = panel.getAttribute('data-ic-document-panel') === 'cover' ? 'coverLetter' : 'resume';
      const content = panel.querySelector('main')?.cloneNode(true) || panel.cloneNode(true);
      // Names/contact blocks are visual document chrome, not positioning.
      // Remove the common semantic markers before deriving this narrow text
      // projection; regex redaction below catches residual email/phone text.
      content.querySelectorAll('header, address, h1, [data-ic-contact], .contact, .identity, script, style, template, noscript').forEach(node => node.remove());
      positions[kind] = [positions[kind], separatedText(content)].filter(Boolean).join('\u2029').slice(0, MAX_PROJECTION_CHARS / 2);
    }
    // Older exported bundles predate panel markers. Their text remains useful
    // application positioning, but is deliberately labeled resume rather than
    // guessed as a career claim.
    if (!positions.resume && !positions.coverLetter) {
      const content = dom.window.document.querySelector('main')?.cloneNode(true);
      content?.querySelectorAll?.('script, style, template, noscript, header, address, h1, [data-ic-contact], .contact, .identity').forEach(node => node.remove());
      positions.resume = (content ? separatedText(content) : '').slice(0, MAX_PROJECTION_CHARS / 2);
    }
    return positions;
  } finally { dom.window.close(); }
}

// The application writer (Infinite Canvas) backslash-escapes exactly
// \ ` * _ { } < > ( ) # + . ! | - [ ] and nothing else.
const MARKDOWN_ESCAPED_RE = /\\([\\`*_{}<>()#+.!|[\]-])/gu;
// Read the job identity out of the header that formatOriginalJobListingMarkdown
// writes above the first `---` line ("# title", "**Company:** x",
// "**Location:** y"). Returns null when the file is not that shape, so a body
// line can never be read as identity; values are same-line only ([ \t], never
// \s), so an empty "**Company:**" line cannot swallow the next line. The
// writer's placeholders for a missing title/company are mapped back to empty.
function listingHeaderIdentity(markdown) {
  const text = String(markdown || '');
  const separator = /\r?\n---\r?\n/u.exec(text);
  if (!separator) return null;
  const head = text.slice(0, separator.index);
  const pick = re => safeString(re.exec(head)?.[1]?.replace(MARKDOWN_ESCAPED_RE, '$1'), 300);
  // Company and location are shown on the job card like the redacted listing
  // text, so they get the same email/phone redaction. The title keeps the
  // established heading behaviour.
  const pickRedacted = re => safeString(redactIdentity(pick(re)), 300);
  const unlessPlaceholder = (value, placeholder) => (value === placeholder ? '' : value);
  return {
    // A BOM or up to a few leading spaces before the heading are still a heading.
    title: unlessPlaceholder(pick(/^[\uFEFF \t]*#[ \t]+(.+)$/mu), 'Untitled role'),
    company: unlessPlaceholder(pickRedacted(/^\*\*Company:\*\*[ \t]+(.+)$/mu), 'Unknown company'),
    location: pickRedacted(/^\*\*Location:\*\*[ \t]+(.+)$/mu),
  };
}
function parseAudit(text) {
  if (!text) return { state: 'absent', audit: null };
  try {
    const audit = JSON.parse(text);
    if (!plainObject(audit) || audit.version !== AUDIT_VERSION || audit.schema !== AUDIT_SCHEMA) return { state: 'invalid', audit: null };
    return { state: 'valid', audit };
  } catch { return { state: 'invalid', audit: null }; }
}
function hashValue(value) { return typeof value === 'string' && ID_RE.test(value) ? value.toLowerCase() : ''; }
// Reason prefix for a receipt that binds a PDF the folder no longer holds; the
// absent PDFs follow the colon (see auditVerification and integrityText).
const DECLARED_ABSENT_REASON = 'saved-artifacts-hashes-match-declared-absent';
function auditVerification(auditState, audit, files) {
  if (auditState === 'absent') return { status: 'legacy-unverified', reason: 'no-generation-audit' };
  if (auditState !== 'valid') return { status: 'unverified-invalid-audit', reason: 'invalid-generation-audit' };
  const saved = audit?.savedArtifacts;
  if (!plainObject(saved)) return { status: 'legacy-unverified', reason: 'no-durable-saved-artifacts' };
  const expected = {
    applicationHtmlSha256: files.html.digest,
    originalJobListingSha256: files.listing.digest,
    ...(files.resumePdf ? { resumePdfSha256: files.resumePdf.digest } : {}),
    ...(files.coverPdf ? { coverLetterPdfSha256: files.coverPdf.digest } : {}),
  };
  for (const [key, digest] of Object.entries(expected)) if (hashValue(saved[key]) !== digest) return { status: 'hash-mismatch', reason: 'durable-artifact-hash-mismatch' };
  // A receipt may bind a PDF that the folder does not hold. Every file that IS
  // present matches the receipt, so nothing differs from it, and the helper
  // reads only Application.html, the listing and the receipt's job identity,
  // none of which a missing derived PDF can change. A bundle whose receipt
  // never bound that PDF, and has none, verifies the same way. The absence is
  // recorded as an observation in the reason (and shown to the user by
  // integrityText) rather than reported as a hash mismatch. A bound hash that
  // is not a well-formed digest is still invalid, and a present PDF that
  // differs from (or is unbound by) the receipt already returned above.
  const absent = [];
  for (const [key, label, file] of [['resumePdfSha256', 'resume-pdf', files.resumePdf], ['coverLetterPdfSha256', 'cover-letter-pdf', files.coverPdf]]) {
    if (saved[key] == null) continue;
    if (!hashValue(saved[key])) return { status: 'hash-mismatch', reason: 'invalid-durable-artifact-hash' };
    if (!file) absent.push(label);
  }
  if (absent.length) return { status: 'verified', reason: `${DECLARED_ABSENT_REASON}:${absent.join(',')}` };
  return { status: 'verified', reason: 'saved-artifacts-hashes-match' };
}

// What the folder row shows. Only status and reason select the text, and the
// reason is never echoed; it states what was observed, not who or what caused
// it.
const JOB_FROM_LISTING = 'job details read from the saved listing';
// A typed source has no application bundle: only a listing, read from a live
// posting page ('typed-posting') or written by the AI as a stand-in
// ('typed-generated'). These statuses say so plainly everywhere they show.
export const TYPED_POSTING_STATUS = 'typed-posting';
export const TYPED_GENERATED_STATUS = 'typed-generated';
const TYPED_STATUSES = Object.freeze([TYPED_POSTING_STATUS, TYPED_GENERATED_STATUS]);
function isTypedStatus(status) { return TYPED_STATUSES.includes(status); }
const ABSENT_PDF_NAMES = new Map([['resume-pdf', EXPECTED_FILES.resumePdf], ['cover-letter-pdf', EXPECTED_FILES.coverPdf]]);
function integrityText({ status, reason } = {}) {
  let text;
  if (status === 'verified') {
    text = 'Matches its saved generation receipt';
    if (typeof reason === 'string' && reason.startsWith(DECLARED_ABSENT_REASON)) {
      const names = [...new Set(reason.slice(DECLARED_ABSENT_REASON.length).replace(/^:/u, '').split(',').map(token => ABSENT_PDF_NAMES.get(token)).filter(Boolean))];
      if (names.length > 1) text += `; PDFs it lists are no longer in the folder (${names.join(', ')})`;
      else text += `; a PDF it lists is no longer in the folder${names.length ? ` (${names[0]})` : ''}`;
    }
  } else if (status === TYPED_POSTING_STATUS) text = 'Job listing read from the posting page; no application documents were submitted';
  else if (status === TYPED_GENERATED_STATUS) text = "AI-generated stand-in listing, not the employer's own text; no application documents exist";
  else if (status === 'legacy-unverified' && reason === 'no-durable-saved-artifacts') text = `Generation receipt lists no saved-file hashes; ${JOB_FROM_LISTING}`;
  else if (status === 'legacy-unverified') text = `No generation receipt; ${JOB_FROM_LISTING}`;
  else if (status === 'unverified-invalid-audit') text = `Generation receipt unreadable; ${JOB_FROM_LISTING}`;
  // 'invalid-durable-artifact-hash' is also what artifacts stored before the
  // declared-absent change carry for a PDF the receipt lists but the folder lacked.
  else if (reason === 'invalid-durable-artifact-hash') text = `A PDF listed in the receipt is missing or unreadable; ${JOB_FROM_LISTING}`;
  else text = `Files differ from the saved generation receipt; ${JOB_FROM_LISTING}`;
  return safeString(text, 500);
}

// Where the job listing came from: 'given' (a submitted application or a typed
// posting link), 'found' (research found the open posting) or 'generated' (an
// AI-written stand-in).
function listingSourceOf({ status, reason } = {}) {
  if (status === TYPED_GENERATED_STATUS) return 'generated';
  if (status === TYPED_POSTING_STATUS && reason === 'listing-read-from-found-posting') return 'found';
  return 'given';
}

function safeBundleProjection(payload) {
  return {
    artifactId: payload.artifactId,
    displayName: payload.displayName,
    verification: payload.verification,
    integritySummary: integrityText(payload.verification),
    listingSource: listingSourceOf(payload.verification),
    applicationArtifactDigest: sha256(stable(payload.digests)),
    job: payload.job,
  };
}

function privateBundle(payload) {
  return { ...safeBundleProjection(payload), digests: payload.digests, listingText: payload.listingText, applicationPositioning: payload.applicationPositioning };
}

function isHashMap(value, typed = false) {
  if (!plainObject(value)) return false;
  // A typed source has a listing and nothing else: no application file exists,
  // so none is claimed, and its one digest is the listing text's own hash.
  if (typed) { const only = Object.keys(value); return only.length === 1 && only[0] === 'originalJobListing' && hashValue(value.originalJobListing); }
  const allowed = new Set(['applicationHtml', 'originalJobListing', 'generationAudit', 'resumePdf', 'coverLetterPdf']);
  const keys = Object.keys(value);
  return keys.includes('applicationHtml') && keys.includes('originalJobListing') && keys.every(key => allowed.has(key) && hashValue(value[key]));
}
function isVerification(value) {
  return plainObject(value)
    && ['verified', 'legacy-unverified', 'hash-mismatch', 'unverified-invalid-audit', ...TYPED_STATUSES].includes(value.status)
    && typeof value.reason === 'string' && value.reason.length > 0 && value.reason.length <= 120;
}
function isSafeField(value, max) { return typeof value === 'string' && value.length <= max && !hasControl(value); }
function validStoredPayload(payload) {
  if (!plainObject(payload) || Object.getPrototypeOf(payload) !== Object.prototype) return false;
  const keys = ['schemaVersion', 'displayName', 'verification', 'digests', 'job', 'listingText', 'applicationPositioning'];
  if (Object.keys(payload).length !== keys.length || keys.some(key => !Object.hasOwn(payload, key))) return false;
  if (payload.schemaVersion !== ARTIFACT_SCHEMA_VERSION || !isSafeField(payload.displayName, 180) || !isVerification(payload.verification) || !isHashMap(payload.digests, isTypedStatus(payload.verification.status))) return false;
  if (!plainObject(payload.job) || Object.keys(payload.job).length !== 3 || !['title', 'company', 'location'].every(key => isSafeField(payload.job[key], 300))) return false;
  if (!isSafeField(payload.listingText, MAX_PROJECTION_CHARS)) return false;
  if (!plainObject(payload.applicationPositioning) || Object.keys(payload.applicationPositioning).length !== 2
    || !isSafeField(payload.applicationPositioning.resume, MAX_PROJECTION_CHARS / 2)
    || !isSafeField(payload.applicationPositioning.coverLetter, MAX_PROJECTION_CHARS / 2)) return false;
  return true;
}

function artifactStoreRoot(userDataPath) {
  // `userData` is app-owned, but a pre-existing symlink must not make the first
  // mkdir create artifacts outside it: privateStoreRoot resolves the verified
  // parent first and creates precisely one child component.
  return privateStoreRoot(userDataPath, ARTIFACT_DIR, 'artifact store');
}

/** Capture an allowed fixed-file bundle, never returning its selected path. */
export async function captureInterviewPreparationBundle({ directory, userDataPath, signal } = {}) {
  throwIfAborted(signal);
  const selected = await checkedDirectory(directory);
  const [html, listing, auditText, resumePdf, coverPdf] = await Promise.all([
    readBundleFile(selected, EXPECTED_FILES.html, MAX_HTML_BYTES),
    readBundleFile(selected, EXPECTED_FILES.listing, MAX_LISTING_BYTES),
    readBundleFile(selected, EXPECTED_FILES.audit, MAX_AUDIT_BYTES, false),
    bundlePdfFilename(selected, EXPECTED_FILES.resumePdf).then(name => readBundleFile(selected, name, MAX_PDF_BYTES, false, null)),
    bundlePdfFilename(selected, EXPECTED_FILES.coverPdf).then(name => readBundleFile(selected, name, MAX_PDF_BYTES, false, null)),
  ]);
  throwIfAborted(signal);
  await ensureDirectoryStill(selected);
  requireNonBlankBundleText(html, EXPECTED_FILES.html);
  requireNonBlankBundleText(listing, EXPECTED_FILES.listing);
  const { state: auditState, audit } = parseAudit(auditText?.text);
  // Read a Markdown heading before the privacy projection removes line breaks.
  const listingTitle = safeString(listing.text.split(/\r?\n/u).find(line => /^\s*#+\s+/u.test(line))?.replace(/^\s*#+\s*/u, ''), 300);
  const listingText = redactIdentity(listing.text);
  const files = { html, listing, resumePdf, coverPdf };
  const verification = auditVerification(auditState, audit, files);
  const header = listingHeaderIdentity(listing.text);
  const verified = verification.status === 'verified';
  const job = {
    // The receipt's identity is accepted only from an intact, current receipt.
    // A bad, legacy, or mismatched receipt cannot inject job identity into the
    // brief; identity then comes from the listing's own header, which the app's
    // writer produces from the same job (a listing that is not that shape
    // yields no company/location and keeps the raw heading as the title).
    title: (verified && safeString(audit?.job?.title, 300)) || (header ? header.title : listingTitle),
    company: (verified && safeString(audit?.job?.company, 300)) || header?.company || '',
    location: (verified && safeString(audit?.job?.location, 300)) || header?.location || '',
  };
  const payload = {
    schemaVersion: ARTIFACT_SCHEMA_VERSION,
    displayName: directoryName(selected.input),
    verification,
    digests: {
      applicationHtml: html.digest, originalJobListing: listing.digest, ...(auditText ? { generationAudit: auditText.digest } : {}),
      ...(resumePdf ? { resumePdf: resumePdf.digest } : {}), ...(coverPdf ? { coverLetterPdf: coverPdf.digest } : {}),
    },
    job,
    listingText,
    // This is application messaging, not career evidence. It must never be
    // merged into the approved career snapshot or used to create career claims.
    applicationPositioning: extractApplicationPositioning(html.text),
  };
  return storeArtifactPayload({ payload, userDataPath, signal });
}

/** Publish a validated payload as a content-addressed private artifact; returns its public projection. */
async function storeArtifactPayload({ payload, userDataPath, signal }) {
  const artifactId = sha256(stable(payload));
  const stored = { ...payload, artifactId };
  if (!validStoredPayload(payload)) throw new Error('invalid artifact');
  const root = await artifactStoreRoot(userDataPath);
  throwIfAborted(signal);
  const target = path.join(root, `${artifactId}.json`);
  if (!isInside(root, target)) throw new Error('unsafe artifact store');
  const tmp = path.join(root, `.${artifactId}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  try {
    throwIfAborted(signal);
    await fs.promises.writeFile(tmp, JSON.stringify(stored), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    throwIfAborted(signal);
    try { await fs.promises.link(tmp, target); } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      // A collision is only safe when it is the exact independently validated
      // content-addressed artifact — never trust an existing path by name.
      const existing = await loadPrivateInterviewPreparationBundle({ artifactId, userDataPath });
      if (!existing) throw new Error('unsafe existing artifact');
      throwIfAborted(signal);
      return safeBundleProjection(existing);
    }
    // `link` publishes atomically, but an untrusted same-user filesystem race
    // can still replace the directory entry immediately afterwards. Reopen
    // through the bounded, hash-verifying reader before returning success so
    // this invocation never reports a newly published artifact it cannot read
    // back as the exact content-addressed record.
    const published = await loadPrivateInterviewPreparationBundle({ artifactId, userDataPath });
    if (!published || published.artifactId !== artifactId) throw new Error('published artifact could not be verified');
    throwIfAborted(signal);
    return safeBundleProjection(published);
  } finally {
    await fs.promises.unlink(tmp).catch(() => undefined);
  }
}

const TYPED_GENERATED_NAME_SUFFIX = ' (generated listing)';
/**
 * Store a typed job (a link, or a company and role) as a private artifact in the
 * same store and shape as a captured bundle. It has a listing and no application
 * documents: applicationPositioning is empty and the only digest is the
 * listing's own. Returns the public projection and the canonical job URL (the
 * query string of a typed link is for reading the page only and is dropped).
 */
export async function publishTypedJobBundle({ result, userDataPath, signal } = {}) {
  if (!plainObject(result) || !['link', 'found', 'generated'].includes(result.kind)) throw new TypeError('A typed job result is required.');
  const generated = result.kind === 'generated';
  const jobUrl = normalizeInterviewPreparationJobUrlOrNull(result.jobUrl);
  if (!jobUrl) throw new Error('A typed job needs a public job link.');
  const listingText = redactIdentity(typeof result.listingText === 'string' ? result.listingText : '');
  if (!listingText) throw new Error('A typed job needs listing text.');
  const job = {
    title: safeString(result.job?.title, 300),
    company: safeString(result.job?.company, 300) || safeString(result.organization, 300),
    location: safeString(result.job?.location, 300),
  };
  if (!job.title || !job.company) throw new Error('A typed job needs a role and a company.');
  const base = safeString(`${job.company} \u00B7 ${job.title}`, generated ? 180 - TYPED_GENERATED_NAME_SUFFIX.length : 180);
  const payload = {
    schemaVersion: ARTIFACT_SCHEMA_VERSION,
    displayName: generated ? `${base}${TYPED_GENERATED_NAME_SUFFIX}` : base,
    verification: { status: generated ? TYPED_GENERATED_STATUS : TYPED_POSTING_STATUS, reason: generated ? 'ai-generated-stand-in-listing' : result.kind === 'found' ? 'listing-read-from-found-posting' : 'listing-read-from-typed-link' },
    digests: { originalJobListing: sha256(listingText) },
    job,
    listingText,
    applicationPositioning: { resume: '', coverLetter: '' },
  };
  if (!validStoredPayload(payload)) throw new Error('invalid artifact');
  const bundle = await storeArtifactPayload({ payload, userDataPath, signal });
  return { bundle, jobUrl };
}

/** Parsed JSON of one private store file, or null when it is not a plain file within `limit`. */
export async function readBoundedStoreJson(file, limit) {
  const before = await fs.promises.lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > limit) return null;
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | noFollowFlag());
  let boundedReadStarted = false;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || !sameIdentity(before, opened) || opened.size > limit) return null;
    // Do not use FileHandle.readFile after a size stat: an in-place writer
    // can grow the same inode before or during that read. readOpened reads
    // at most limit + 1 bytes and re-stats both descriptor and pathname.
    boundedReadStarted = true;
    const { text } = await readOpened({ handle, opened, filePath: file, limit }, 'utf8');
    return JSON.parse(text);
  } finally {
    // readOpened owns and closes the handle once a bounded read begins. Its
    // early descriptor validation leaves this finally to close it instead.
    if (!boundedReadStarted) await handle.close().catch(() => {});
  }
}

/** Load and re-validate a private artifact. Source folders are never reopened. */
export async function loadPrivateInterviewPreparationBundle({ artifactId, userDataPath } = {}) {
  if (typeof artifactId !== 'string' || !ID_RE.test(artifactId) || typeof userDataPath !== 'string' || !path.isAbsolute(userDataPath)) return null;
  let root;
  try { root = await artifactStoreRoot(userDataPath); } catch { return null; }
  const file = path.join(root, `${artifactId}.json`);
  if (!isInside(root, file)) return null;
  try {
    const data = await readBoundedStoreJson(file, MAX_ARTIFACT_BYTES);
    if (!plainObject(data) || data.artifactId !== artifactId) return null;
    const { artifactId: ARTIFACT_ID, ...payload } = data;
    if (!validStoredPayload(payload) || sha256(stable(payload)) !== artifactId) return null;
    return privateBundle(data);
  } catch { return null; }
}

/** What the candidate submitted for this job, as { resume, coverLetter } text, or null when the bundle cannot be read. */
export async function loadInterviewApplicationText({ artifactId, userDataPath } = {}) {
  const payload = await loadPrivateInterviewPreparationBundle({ artifactId, userDataPath });
  const positioning = payload?.applicationPositioning;
  if (!positioning || typeof positioning !== 'object') return null;
  return { resume: typeof positioning.resume === 'string' ? positioning.resume : '', coverLetter: typeof positioning.coverLetter === 'string' ? positioning.coverLetter : '' };
}

/** The job listing text of a prepared application, or '' when it has none. */
export async function loadInterviewListingText({ artifactId, userDataPath } = {}) {
  const payload = await loadPrivateInterviewPreparationBundle({ artifactId, userDataPath });
  return typeof payload?.listingText === 'string' ? payload.listingText : '';
}

/** Public artifact projection: deliberately excludes all bundle prose. */
export async function loadInterviewPreparationBundle(args = {}) {
  const payload = await loadPrivateInterviewPreparationBundle(args);
  return payload ? safeBundleProjection(payload) : null;
}
