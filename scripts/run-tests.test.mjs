import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/** Runs a copy of the unit runner over stand-in suites. */
function runSuites(t, suites, env = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-tests-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.join(import.meta.dirname, 'test-stubs'), path.join(root, 'test-stubs'), { recursive: true });
  fs.copyFileSync(path.join(import.meta.dirname, 'run-tests.mjs'), path.join(root, 'run-tests.mjs'));
  fs.mkdirSync(path.join(root, 'tests'));
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  for (const [name, body] of Object.entries(suites)) fs.writeFileSync(path.join(root, 'tests', `${name}.js`), body);
  const childEnv = { ...process.env, ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  for (const key of ['TEST_SUITES', 'TEST_WORKERS', 'TEST_VERBOSE', 'TEST_TIMEOUT_MS']) if (!(key in env)) delete childEnv[key];
  const result = spawnSync(process.execPath, [path.join(root, 'run-tests.mjs')], { env: childEnv, encoding: 'utf8', timeout: 60_000 });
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
