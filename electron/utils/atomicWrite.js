import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

/**
 * Write `data` to `filePath` through a same-directory temp file and a rename,
 * so a reader never observes a partial file. One helper replaces several
 * hand-rolled copies whose on-disk behaviour differed; each difference is an
 * option so every caller keeps exactly what it did before.
 *
 * options:
 *  - fs: promises-style fs (default: fs.promises at call time). Injected fakes work.
 *  - encoding: write encoding ('utf8' default; pass null for Buffer data).
 *  - mode: temp file mode (default 0o600).
 *  - flag: writeFile flag ('wx' default; pass null for the fs default 'w').
 *  - tempPath: string or (filePath) => string. Default is an unguessable hidden
 *    sibling name.
 *  - mkdir: create the parent directory (recursive) first.
 *  - cleanup: 'unlink' (default), 'rm' (fs.rm force) or false (leave the temp).
 */
export async function atomicWriteFile(filePath, data, options = {}) {
  const {
    fs: fsApi = fs.promises,
    encoding = 'utf8',
    mode = 0o600,
    flag = 'wx',
    tempPath,
    mkdir = false,
    cleanup = 'unlink',
  } = options;

  if (mkdir) await fsApi.mkdir(path.dirname(filePath), { recursive: true });
  const temp = typeof tempPath === 'function'
    ? tempPath(filePath)
    : tempPath || path.join(path.dirname(filePath), `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`);
  try {
    const writeOptions = { mode };
    if (encoding) writeOptions.encoding = encoding;
    if (flag) writeOptions.flag = flag;
    await fsApi.writeFile(temp, data, writeOptions);
    await fsApi.rename(temp, filePath);
  } finally {
    if (cleanup === 'unlink') await fsApi.unlink(temp).catch(() => {});
    else if (cleanup === 'rm') await fsApi.rm(temp, { force: true }).catch(() => {});
  }
}
