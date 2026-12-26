import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileApplication } from './build-macos.mjs';

test('the compile step starts from an empty Electron output folder, so no removed module is packaged', t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'build-macos-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const output = path.join(project, 'dist-electron-interview');
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(output, 'removedModule.cjs'), '');
  const runs = [];
  compileApplication(project, { run: (command, args) => runs.push({ args, stale: fs.existsSync(output) }) });
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].args.slice(-2), ['run', 'build:compile']);
  assert.equal(runs[0].stale, false);
});
