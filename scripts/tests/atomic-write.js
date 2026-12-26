import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile } from '../../electron/utils/atomicWrite.js';

function scratch() { return fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-write-')); }
const leftovers = dir => fs.readdirSync(dir).filter(name => name.endsWith('.tmp') || name.includes('.tmp-'));

export default [{
  name: 'atomic write replaces the file, uses mode 0600 and leaves no temp file',
  async run() {
    const dir = scratch();
    try {
      const target = path.join(dir, 'a.json');
      fs.writeFileSync(target, 'old');
      await atomicWriteFile(target, 'new');
      assert.equal(fs.readFileSync(target, 'utf8'), 'new');
      assert.equal(fs.statSync(target).mode & 0o777, 0o600);
      assert.deepEqual(leftovers(dir), []);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  },
}, {
  name: 'atomic write creates the parent directory only when asked',
  async run() {
    const dir = scratch();
    try {
      const target = path.join(dir, 'x', 'y', 'a.txt');
      await assert.rejects(atomicWriteFile(target, 'v'), { code: 'ENOENT' });
      await atomicWriteFile(target, 'v', { mkdir: true });
      assert.equal(fs.readFileSync(target, 'utf8'), 'v');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  },
}, {
  name: 'atomic write refuses a pre-existing temp path (wx) and never publishes it',
  async run() {
    const dir = scratch();
    try {
      const target = path.join(dir, 'a.json');
      const temp = path.join(dir, 'a.json.tmp');
      fs.writeFileSync(target, 'keep');
      fs.writeFileSync(temp, 'planted');
      await assert.rejects(atomicWriteFile(target, 'new', { tempPath: temp }), { code: 'EEXIST' });
      assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  },
}, {
  name: 'atomic write removes its temp file and keeps the old content when the rename fails',
  async run() {
    const dir = scratch();
    try {
      const target = path.join(dir, 'target');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'inside'), 'x');
      for (const cleanup of ['unlink', 'rm']) {
        await assert.rejects(atomicWriteFile(target, 'new', { cleanup }));
        assert.deepEqual(leftovers(dir), [], cleanup);
      }
      assert.equal(fs.statSync(target).isDirectory(), true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  },
}, {
  name: 'atomic write with cleanup off leaves a failed temp file, and an injected fs is the only fs used',
  async run() {
    const calls = [];
    const fake = {
      mkdir: async () => calls.push('mkdir'),
      writeFile: async (file, data, options) => calls.push(['writeFile', file, data, options]),
      rename: async () => { calls.push('rename'); throw new Error('rename failed'); },
    };
    await assert.rejects(atomicWriteFile('/virtual/state.json', 'data', {
      fs: fake, mkdir: true, encoding: null, flag: null, tempPath: '/virtual/state.json.tmp', cleanup: false,
    }), /rename failed/);
    assert.deepEqual(calls, ['mkdir', ['writeFile', '/virtual/state.json.tmp', 'data', { mode: 0o600 }], 'rename']);
  },
}];
