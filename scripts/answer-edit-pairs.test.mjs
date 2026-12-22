import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('the pairs script runs from a folder whose path has a space', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'answer pairs '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.join(import.meta.dirname, 'lib'), path.join(root, 'lib'), { recursive: true });
  fs.copyFileSync(path.join(import.meta.dirname, 'answer-edit-pairs.mjs'), path.join(root, 'answer-edit-pairs.mjs'));
  const result = spawnSync(process.execPath, [path.join(root, 'answer-edit-pairs.mjs'), '--data-dir', root], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'No edited answers recorded yet.');
});
