#!/usr/bin/env node

// Every suite in scripts/tests. This never starts Electron or imports the app
// entry. Usage from the repository root (or `npm run test:unit`):
// node --import ./scripts/test-stubs/register.mjs scripts/run-tests.mjs
// TEST_SUITES=a,b (suite names without .js) runs only those suites.
// Each suite runs in its own child process; TEST_WORKERS sets how many run at
// once. TEST_WORKERS=1 runs them one after another, printing as they go.
// Suites get a temp folder of the run's own, removed when it ends; TEST_KEEP_TMP=1 keeps it.
import './test-stubs/register.mjs';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { blockUnexpectedNetworkRequest } from './test-stubs/networkGuard.mjs';

// Match the unit runner's no-provider-network boundary. Browser e2e tests use
// their own isolated loopback transport rather than this global fetch.
globalThis.fetch = async input => blockUnexpectedNetworkRequest(input);

let summaryPrinted = false;
process.exitCode = 1;
process.on('exit', () => {
  if (summaryPrinted) return;
  process.exitCode = 1;
  process.stderr.write('[TESTS] Exited before the summary; the run failed.\n');
});

// The render and service suites wait more than they compute, but more workers
// than this push their timing tests toward the watchdog on a busy machine.
const MAX_WORKERS = 6;
const testDirectory = new URL('./tests/', import.meta.url);

function positiveInteger(name, fallback) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${name} must be a positive integer.`);
  return number;
}

async function runWithWatchdog(test, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    // Keep the event loop alive until an unsettled test is reported as failed.
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => test.run()), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs one suite in this process. `names` holds the test names already taken; `onTest` hears each result. */
async function runSuite(file, { timeoutMs, names, onTest = () => {} }) {
  let tests;
  try {
    tests = (await import(new URL(file, testDirectory))).default;
    if (!Array.isArray(tests) || !tests.length) throw new Error('Suite must default-export a nonempty test array.');
  } catch (error) {
    console.error(`FAIL ${file} (suite load):`, error.stack || error.message);
    onTest(null, false);
    return { passed: 0, failed: 1 };
  }
  let passed = 0;
  for (const test of tests) {
    try {
      if (!test || typeof test.name !== 'string' || !test.name || typeof test.run !== 'function') throw new Error('Invalid test declaration.');
      if (names.has(test.name)) throw new Error(`Duplicate test name: ${test.name}`);
      names.add(test.name);
      const details = await runWithWatchdog(test, /e2e/u.test(file) ? Math.max(timeoutMs, 180_000) : timeoutMs);
      passed += 1;
      onTest(test.name, true);
      if (process.env.TEST_VERBOSE === '1') console.log(`PASS ${test.name}`, details ? JSON.stringify(details) : '');
    } catch (error) {
      onTest(test?.name || null, false);
      console.error(`FAIL ${file} :: ${test?.name || '(unnamed test)'}:`, error.stack || error.message);
    }
  }
  console.log(`${passed === tests.length ? 'PASS' : 'FAIL'} ${file} (${passed}/${tests.length} tests)`);
  return { passed, failed: tests.length - passed };
}

/**
 * Runs one suite in its own process, so this one stays free to act on signals
 * while a suite spins. A live suite prints as it goes, others in one block when
 * they end. A process that dies, or exits badly after its last test, is a failure.
 */
function runSuiteInChild(file, names, children, { live }) {
  return new Promise(resolve => {
    const stream = live ? 'inherit' : 'pipe';
    const child = fork(fileURLToPath(import.meta.url), ['--suite', file], { stdio: ['ignore', stream, stream, 'ipc'] });
    children.add(child);
    const output = [];
    child.stdout?.on('data', chunk => output.push([process.stdout, chunk]));
    child.stderr?.on('data', chunk => output.push([process.stderr, chunk]));
    let passed = 0;
    let failed = 0;
    let done = false;
    const duplicates = [];
    child.on('message', message => {
      if (message.done) { done = true; return; }
      const duplicate = message.name !== null && names.has(message.name);
      if (duplicate) duplicates.push(message.name);
      else if (message.name !== null) names.add(message.name);
      if (message.ok && !duplicate) passed += 1;
      else failed += 1;
    });
    let finished = false;
    const finish = crash => {
      if (finished) return;
      finished = true;
      children.delete(child);
      for (const [stream, chunk] of output) stream.write(chunk);
      for (const name of duplicates) console.error(`FAIL ${file} :: ${name}: Duplicate test name: ${name}`);
      if (crash) {
        failed += 1;
        console.error(`FAIL ${file} (worker ${crash}${done ? ' after its tests' : ' before its tests finished'})`);
      }
      resolve({ passed, failed });
    };
    child.on('error', error => finish(`could not run: ${error.message}`));
    child.on('close', (code, signal) => {
      if (signal) finish(`killed by ${signal}`);
      else finish(done && (code === 0 || failed > 0) ? null : `exited with code ${code}`);
    });
  });
}

// TEST_SUITES=practice-call-audio,practice-call-service runs only those suites (names without .js).
async function suiteFiles() {
  const only = process.env.TEST_SUITES
    ? new Set(process.env.TEST_SUITES.split(',').map(name => name.trim().replace(/\.js$/u, '')).filter(Boolean))
    : null;
  const files = (await fs.readdir(testDirectory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^[a-z].*\.js$/u.test(entry.name) && entry.name !== 'testHelpers.js')
    .map(entry => entry.name).sort()
    .filter(name => !only || only.has(name.replace(/\.js$/u, '')));
  // A misspelled name must not pass by running the other suites only.
  const unknown = [...only ?? []].filter(name => !files.includes(`${name}.js`));
  if (unknown.length) throw new Error(`No suite matches TEST_SUITES name(s): ${unknown.join(', ')}.`);
  if (!files.length) throw new Error('No test suites were discovered.');
  return files;
}

// Largest first: the big suites are mostly the slow ones, and starting them late leaves workers idle at the end.
async function largestFirst(files) {
  const sized = await Promise.all(files.map(async file => ({ file, size: (await fs.stat(new URL(file, testDirectory))).size })));
  return sized.sort((a, b) => b.size - a.size).map(entry => entry.file);
}

/**
 * Points TMPDIR at a new folder for this run, which forked suites inherit, and
 * removes it on exit, so suites that leave temp folders behind do not pile up.
 * The short name keeps room for unix socket paths.
 */
function setRunTempRoot() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ih-'));
  process.env.TMPDIR = root;
  if (process.env.TEST_KEEP_TMP === '1') {
    console.log(`[TESTS] Keeping temp files in ${root}`);
    return;
  }
  process.once('exit', () => {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { console.error(`[TESTS] Could not remove ${root}: ${error.message}`); }
  });
}

async function runAll() {
  const files = await suiteFiles();
  positiveInteger('TEST_TIMEOUT_MS', 30_000); // a bad value fails here once, not in every child
  const workers = Math.min(files.length,
    positiveInteger('TEST_WORKERS', Math.max(1, Math.min(MAX_WORKERS, Math.floor(os.availableParallelism() / 2)))));
  const names = new Set();
  let passed = 0;
  let failed = 0;
  const add = result => { passed += result.passed; failed += result.failed; };
  console.log(`[TESTS] ${files.length} suites${workers > 1 ? `, ${workers} at a time` : ''}`);
  setRunTempRoot();
  const children = new Set();
  const killChildren = () => { for (const child of children) child.kill('SIGKILL'); };
  // Ahead of the temp folder's removal, so no suite is still writing into it.
  process.prependOnceListener('exit', killChildren);
  // Exiting on a signal runs the exit handlers; dying from it would not.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => process.exit(1));
  const live = workers === 1;
  const queue = live ? [...files] : await largestFirst(files);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (queue.length) add(await runSuiteInChild(queue.shift(), names, children, { live }));
  }));
  console.log(`[TESTS] ${passed} passed, ${failed} failed across ${files.length} suites`);
  summaryPrinted = true;
  process.exitCode = failed ? 1 : 0;
}

/** The child side of runSuiteInChild: one suite, each result sent to the parent. */
async function runChild(file) {
  const { failed } = await runSuite(file, {
    timeoutMs: positiveInteger('TEST_TIMEOUT_MS', 30_000),
    names: new Set(),
    onTest: (name, ok) => process.send({ name, ok }),
  });
  summaryPrinted = true;
  process.exitCode = failed ? 1 : 0;
  // The open channel would keep the process alive.
  process.send({ done: true }, () => process.disconnect());
}

const childSuite = process.argv[2] === '--suite' && process.send ? process.argv[3] : null;
(childSuite ? runChild(childSuite) : runAll()).catch(error => {
  console.error('[TESTS] Fatal error:', error.stack || error.message);
  process.exit(1);
});
