import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/** A copy of the unit runner over stand-in suites, and the environment to run it in. */
function copyRunner(t, suites, env = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-tests-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.join(import.meta.dirname, 'test-stubs'), path.join(root, 'test-stubs'), { recursive: true });
  fs.copyFileSync(path.join(import.meta.dirname, 'run-tests.mjs'), path.join(root, 'run-tests.mjs'));
  fs.mkdirSync(path.join(root, 'tests'));
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  for (const [name, body] of Object.entries(suites)) fs.writeFileSync(path.join(root, 'tests', `${name}.js`), body);
  const childEnv = { ...process.env, ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  for (const key of ['TEST_SUITES', 'TEST_WORKERS', 'TEST_VERBOSE', 'TEST_TIMEOUT_MS', 'TEST_KEEP_TMP']) if (!(key in env)) delete childEnv[key];
  return { script: path.join(root, 'run-tests.mjs'), childEnv };
}

function runSuites(t, suites, env) {
  const { script, childEnv } = copyRunner(t, suites, env);
  const result = spawnSync(process.execPath, [script], { env: childEnv, encoding: 'utf8', timeout: 60_000 });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const suite = (...names) => `export default [${names.map(name => `{ name: '${name}', run() {} }`).join(',')}];`;

for (const workers of ['1', '3']) {
  test(`unit runner with TEST_WORKERS=${workers} passes, and fails a name used by two suites`, t => {
    const clean = runSuites(t, { alpha: suite('one', 'two'), beta: suite('three') }, { TEST_WORKERS: workers });
    assert.equal(clean.status, 0, clean.output);
    assert.match(clean.output, /PASS alpha\.js \(2\/2 tests\)/);
    assert.match(clean.output, /\[TESTS\] 3 passed, 0 failed across 2 suites/);

    const repeated = runSuites(t, { alpha: suite('same'), beta: suite('same') }, { TEST_WORKERS: workers });
    assert.equal(repeated.status, 1, repeated.output);
    assert.match(repeated.output, /Duplicate test name: same/);
    assert.match(repeated.output, /\[TESTS\] 1 passed, 1 failed across 2 suites/);
  });
}

test('a suite whose worker dies fails the run and the other suites still report', t => {
  const result = runSuites(t, {
    alpha: suite('fine'),
    beta: "export default [{ name: 'dies', run() { process.exit(0); } }];",
    gamma: "export default [{ name: 'late', run() { setTimeout(() => { throw new Error('after the tests'); }, 10); } }];",
  }, { TEST_WORKERS: '3' });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /FAIL beta\.js \(worker exited with code \d+ before its tests finished\)/);
  assert.match(result.output, /FAIL gamma\.js \(worker exited with code 1 after its tests\)/);
  assert.match(result.output, /\[TESTS\] 2 passed, 2 failed across 3 suites/);
});

test('the runner keeps TEST_SUITES, the watchdog and the network guard in its workers', t => {
  const result = runSuites(t, {
    alpha: "export default [{ name: 'slow', run: () => new Promise(resolve => setTimeout(resolve, 2000)) }];",
    beta: "export default [{ name: 'online', run: () => fetch('https://example.com') }];",
    gamma: "export default [{ name: 'left out', run() { throw new Error('not chosen'); } }];",
  }, { TEST_WORKERS: '2', TEST_SUITES: 'alpha,beta', TEST_TIMEOUT_MS: '200' });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /alpha\.js :: slow: Error: timed out after 200ms/);
  assert.match(result.output, /FAIL beta\.js :: online/);
  assert.match(result.output, /\[TESTS\] 0 passed, 2 failed across 2 suites/);
});

test('a TEST_SUITES name with no suite fails the run instead of being skipped', t => {
  const result = runSuites(t, { alpha: suite('one') }, { TEST_SUITES: 'alpha,alhpa,beta.js' });
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /No suite matches TEST_SUITES name\(s\): alhpa, beta\./);
  assert.doesNotMatch(result.output, /passed, 0 failed/);
});

// A suite that leaves a temp folder behind and prints where it made it.
const leaking = [
  "import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';",
  "export default [{ name: 'leaves a folder', run() { console.log(`LEFT ${fs.mkdtempSync(path.join(os.tmpdir(), 'left-'))}`); } }];",
].join('\n');
const leftBehind = output => /LEFT (.+)/.exec(output)[1];

for (const workers of ['1', '2']) {
  test(`unit runner with TEST_WORKERS=${workers} removes what its suites leave in the temp folder`, t => {
    const suites = { alpha: leaking, beta: suite('other') };
    const removed = runSuites(t, suites, { TEST_WORKERS: workers });
    assert.equal(removed.status, 0, removed.output);
    const folder = leftBehind(removed.output);
    assert.equal(fs.existsSync(folder), false, folder);
    assert.equal(fs.existsSync(path.dirname(folder)), false, 'the run\'s own temp root goes too');
    // Unix socket paths are short, so the run's root may add only a little to the system temp folder's.
    assert.ok(path.dirname(folder).length - os.tmpdir().length <= 12, folder);

    const kept = runSuites(t, suites, { TEST_WORKERS: workers, TEST_KEEP_TMP: '1' });
    const keptFolder = leftBehind(kept.output);
    t.after(() => fs.rmSync(path.dirname(keptFolder), { recursive: true, force: true }));
    assert.equal(fs.existsSync(keptFolder), true, kept.output);
  });
}

test('a run stopped by a signal still removes its temp folder', async t => {
  const note = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'run-tests-note-')), 'folder');
  t.after(() => fs.rmSync(path.dirname(note), { recursive: true, force: true }));
  const { script, childEnv } = copyRunner(t, {
    alpha: `import fs from 'node:fs'; import os from 'node:os';
export default [{ name: 'waits', run() { fs.writeFileSync(${JSON.stringify(note)}, os.tmpdir()); return new Promise(() => {}); } }];`,
  }, { TEST_WORKERS: '1' });
  const child = spawn(process.execPath, [script], { env: childEnv, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  while (!fs.existsSync(note) || !fs.readFileSync(note, 'utf8')) await new Promise(resolve => setTimeout(resolve, 20));
  const folder = fs.readFileSync(note, 'utf8');
  child.kill('SIGHUP');
  await new Promise(resolve => child.once('exit', resolve));
  assert.equal(fs.existsSync(folder), false, folder);
});

test('a signal stops a run whose suite never yields, also with one worker', async t => {
  const note = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'run-tests-note-')), 'folder');
  t.after(() => fs.rmSync(path.dirname(note), { recursive: true, force: true }));
  // Spins for a bounded time, so a runner that cannot be stopped fails the test instead of hanging it.
  const { script, childEnv } = copyRunner(t, {
    alpha: `import fs from 'node:fs'; import os from 'node:os';
export default [{ name: 'spins', run() { fs.writeFileSync(${JSON.stringify(note)}, os.tmpdir()); const end = Date.now() + 15_000; while (Date.now() < end); } }];`,
  }, { TEST_WORKERS: '1' });
  const child = spawn(process.execPath, [script], { env: childEnv, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  while (!fs.existsSync(note) || !fs.readFileSync(note, 'utf8')) await new Promise(resolve => setTimeout(resolve, 20));
  const folder = fs.readFileSync(note, 'utf8');
  const signalled = Date.now();
  child.kill('SIGINT');
  const code = await new Promise(resolve => child.once('exit', resolve));
  assert.ok(Date.now() - signalled < 10_000, `${Date.now() - signalled} ms`);
  assert.notEqual(code, 0);
  assert.equal(fs.existsSync(folder), false, folder);
});
