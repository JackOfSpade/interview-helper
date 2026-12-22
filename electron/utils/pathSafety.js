/**
 * Filesystem path helpers shared across main-process modules: containment checks,
 * symlink-free folder creation, and which paths are never read for a renderer.
 */
import fs from 'fs';
import path from 'path';

/**
 * True when `candidatePath` resolves to `rootDir` itself or a descendant of it.
 * Rejects `..` escapes and absolute paths that land outside the root.
 */
export function isWithinDirectory(rootDir, candidatePath) {
  if (!rootDir || !candidatePath) return false;
  const relative = path.relative(path.resolve(rootDir), path.resolve(candidatePath));
  return relative === ''
    || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

// These are macOS-owned root aliases, not a general `/private` equivalence.
// `lstat` still rejects every symlink component below these prefixes; this
// normalization only accounts for the spelling that macOS `realpath` returns.
const MACOS_SYSTEM_PATH_ALIASES = [
  ['/etc', '/private/etc'],
  ['/tmp', '/private/tmp'],
  ['/var', '/private/var'],
];

function normalizeMacOSSystemPathAlias(value) {
  if (process.platform !== 'darwin') return value;
  const lowerCaseValue = value.toLowerCase();
  for (const [lexicalPrefix, canonicalPrefix] of MACOS_SYSTEM_PATH_ALIASES) {
    if (lowerCaseValue === lexicalPrefix || lowerCaseValue.startsWith(`${lexicalPrefix}/`)) {
      return `${canonicalPrefix}${value.slice(lexicalPrefix.length)}`;
    }
  }
  return value;
}

// Flush a directory entry to disk after a rename or unlink. A directory that
// cannot be opened is skipped; a failed sync is thrown to the caller.
export async function fsyncDirectory(directoryPath) {
  const handle = await fs.promises.open(directoryPath, 'r').catch(() => null);
  if (!handle) return;
  try { await handle.sync(); } finally { await handle.close(); }
}

// Sensitive system/config roots and credential-store files. The renderer names
// files by path (a drop, a picker, a saved interview), and a legitimate one can
// live anywhere on the disk, so this is a blocklist rather than an allowlist. It
// cannot be exhaustive; it covers the highest-value credential and config targets.
const SENSITIVE_PATH_PATTERNS = [
  '/.ssh/', '/.aws/', '/.config/',
  '/.netrc', '/.npmrc', '/.docker/', '/.bash_history', '/.zsh_history',
  '/.gnupg/', '/keychains/', '/library/keychains/',
  'ntuser.dat', 'system32', 'windows/debug',
];

// Unix system roots are sensitive only at the start of a path: `/etc/passwd`
// is a system file, `~/Documents/etc/receipt.pdf` and `~/dev/shot.png` are
// ordinary attachments a substring match used to reject.
const SENSITIVE_ROOT_PATTERNS = ['/etc/', '/var/', '/proc/', '/sys/', '/dev/'];

// Callers pass realpath output, and macOS firmlinks resolve /etc → /private/etc
// and /var → /private/var, so the anchor tolerates a leading `/private`. The
// optional drive segment keeps `C:\var` anchored too.
const SENSITIVE_ROOT_PREFIX_RE = /^(?:\/[a-z]:)?(?:\/private(?=\/))?/u;

// `.env`/`.env.local` are credential stores; `.environment-shots/` is not, so
// match the whole path component rather than a bare prefix.
const SENSITIVE_DOTENV_PATTERNS = ['/.env/', '/.env.'];

// These collection roots are dangerous mutation targets themselves, but their
// descendants are legitimate user storage (shared attachments and mounted
// external drives). Credential patterns above still apply within them.
const SENSITIVE_EXACT_PATHS = new Set(['/users/shared', '/volumes']);

// Interview Helper keeps verified application material and main-process-issued
// prepared briefs under these app-private directory components. The workspace
// writer also keeps its crash-recovery payloads in a host-only store. A
// renderer can otherwise name an arbitrary path through file IPC, so treating each *component* (rather than one installation-specific
// absolute path) as sensitive keeps those authority records private across
// user-data roots and test installations. `verificationPath` below is padded
// with separators, which deliberately matches the directory itself and
// descendants but not an ordinary filename such as
// `my-interview-helper-artifacts.json`.
// The one list of host-private store directory names. Interview and career
// modules import the named constants below.
export const INTERVIEW_ARTIFACT_STORE_DIR = 'interview-helper-artifacts';
export const INTERVIEW_PREPARED_BRIEF_STORE_DIR = 'interview-helper-prepared-briefs';
export const INTERVIEW_ANSWER_BANK_STORE_DIR = 'interview-helper-answer-banks';
export const INTERVIEW_ANSWER_BINDING_STORE_DIR = 'interview-helper-answer-bindings';
const APP_PRIVATE_STORE_COMPONENTS = Object.freeze([
  INTERVIEW_ARTIFACT_STORE_DIR,
  INTERVIEW_PREPARED_BRIEF_STORE_DIR,
  INTERVIEW_ANSWER_BANK_STORE_DIR,
  INTERVIEW_ANSWER_BINDING_STORE_DIR,
  // Host-owned career inputs/snapshots contain the same source material that
  // Interview Helper consumes. They must not become renderer-readable merely
  // because the renderer supplies a userData-looking absolute pathname.
  'career-input-staging',
  'career-snapshot-store',
  'renderer-workspace-write-journal',
  // Pathname-only image decoders receive copies only in this host workspace;
  // renderer filesystem IPC must not enumerate or reuse those transient bytes.
  'local-file-protocol-transcodes',
]);

// Component names protect portable test stores and known private namespaces.
// The actual Electron userData root is installation-specific, though, and can
// also hold browser profiles, encrypted settings, or a newly-added host store
// whose component name is not in the list above. Register it at main-process
// boot so renderer-facing generic file routes deny the entire host namespace,
// while trusted host modules continue to use isSensitivePath/system policy as
// appropriate for their own storage maintenance.
const RENDERER_PRIVATE_APP_ROOTS = new Set();

function normalizeRendererPrivatePath(value) {
  let normalized = normalizeMacOSSystemPathAlias(path.resolve(String(value || '')).normalize('NFC'));
  // Full Unicode case folding: APFS/NTFS resolve 'ſ' (U+017F) as 's', which
  // toLowerCase() leaves unchanged, so a lowercase-only fold could be bypassed.
  if (process.platform === 'win32' || process.platform === 'darwin') normalized = normalized.toUpperCase().toLowerCase();
  return normalized;
}

function isWithinRegisteredPrivateRoot(resolvedPath) {
  if (RENDERER_PRIVATE_APP_ROOTS.size === 0) return false;
  const candidate = normalizeRendererPrivatePath(resolvedPath);
  for (const root of RENDERER_PRIVATE_APP_ROOTS) {
    if (isWithinDirectory(root, candidate)) return true;
  }
  return false;
}

/**
 * Register the app-owned userData root as a renderer-denied namespace.
 * Both its lexical and currently canonical spellings are remembered so a
 * public-looking symlink cannot make a generic renderer path enumerate the
 * app profile. This is intentionally process-local state set by main code,
 * not a global filesystem allow/deny heuristic for ordinary user folders.
 */
export function registerRendererPrivateAppRoot(rootPath) {
  if (typeof rootPath !== 'string' || !rootPath.trim() || !path.isAbsolute(rootPath)) return;
  const lexical = path.resolve(rootPath).normalize('NFC');
  RENDERER_PRIVATE_APP_ROOTS.add(normalizeRendererPrivatePath(lexical));
  try {
    RENDERER_PRIVATE_APP_ROOTS.add(normalizeRendererPrivatePath(fs.realpathSync.native(lexical)));
  } catch {
    // First run can legitimately precede creation of userData. The lexical
    // root still blocks renderer-created descendants; later registration can
    // add the canonical spelling once Electron has created it.
  }
}

// A path with its separators unified, outer separators dropped and its case fully folded.
// Fold through upper case so spellings a case-insensitive volume resolves identically
// (for example U+017F for 's') cannot evade the component checks.
function foldedPathBody(rawPath) {
  return String(rawPath).replace(/[\\/]+/g, '/').replace(/^\/+|\/+$/g, '').toUpperCase().toLowerCase();
}

// Whether this path names an app-private store directory, with a full case fold.
function matchesAppPrivateStoreComponent(rawPath) {
  const verificationPath = `/${foldedPathBody(rawPath)}/`;
  return APP_PRIVATE_STORE_COMPONENTS.some(component => verificationPath.includes(`/${component}/`));
}

/**
 * True when `resolvedPath` matches a sensitive system/config/credential path
 * and, by default, one of the renderer-denied app-private stores above.
 * Host-owned flows reading their own store pass `includeAppPrivate: false`.
 */
export function isSensitivePath(resolvedPath, { includeAppPrivate = true } = {}) {
  if (!resolvedPath) return false;
  const rawPath = String(resolvedPath);
  // Pad both ends with a separator so directory patterns also match the exact
  // directory itself (`/Users/x/.ssh`, `/etc`, `C:\Users\x\.aws`), not only a
  // child path with a trailing slash after the sensitive component.
  const normalizedPath = foldedPathBody(rawPath);
  const verificationPath = `/${normalizedPath}/`;
  const exactPath = `/${normalizedPath}`;
  const isUnixRoot = /^\/+$/u.test(rawPath);
  const isWindowsRoot = /^[a-zA-Z]:[\\/]?$/u.test(rawPath);
  if (isUnixRoot || isWindowsRoot) return true;
  if (SENSITIVE_EXACT_PATHS.has(exactPath)) return true;
  const rootAnchoredPath = verificationPath.replace(SENSITIVE_ROOT_PREFIX_RE, '');
  if (SENSITIVE_ROOT_PATTERNS.some(p => rootAnchoredPath.startsWith(p))) return true;
  if (SENSITIVE_DOTENV_PATTERNS.some(p => verificationPath.includes(p))) return true;
  if (includeAppPrivate && matchesAppPrivateStoreComponent(rawPath)) return true;
  return SENSITIVE_PATH_PATTERNS.some(p => verificationPath.includes(p));
}

/** Renderer policy: generic filesystem IPC must never enter app userData. */
export function isRendererSensitivePath(resolvedPath) {
  if (isSensitivePath(resolvedPath)) return true;
  return !!resolvedPath && isWithinRegisteredPrivateRoot(resolvedPath);
}
