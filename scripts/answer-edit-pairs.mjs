#!/usr/bin/env node
// Prints the generated/saved answer pairs the app keeps when a person edits a generated Q&A answer.
// Usage: node scripts/answer-edit-pairs.mjs [--data-dir <interview-data dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Interview Helper', 'interview-data');

export function parseArgs(argv) {
  const index = argv.indexOf('--data-dir');
  if (index >= 0 && !argv[index + 1]) throw new Error('--data-dir needs a directory.');
  return { dataDir: index >= 0 ? path.resolve(argv[index + 1]) : DEFAULT_DIR };
}

export function readPairs(dataDir) {
  const file = path.join(dataDir, 'interview-helper-qa', 'answer-edits.json');
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw new Error(`Could not read ${file}: ${error.message}`);
  }
  return (Array.isArray(parsed?.entries) ? parsed.entries : []).filter(item => item && typeof item.generated === 'string' && typeof item.saved === 'string');
}

export function formatPairs(entries) {
  if (!entries.length) return 'No edited answers recorded yet.';
  return entries.map((item, index) => [
    `#${index + 1} [${item.scope}] ${item.question}`, `edited ${item.at}`, '--- generated ---', item.generated, '--- saved ---', item.saved,
  ].join('\n')).join('\n\n====\n\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  try { console.log(formatPairs(readPairs(parseArgs(process.argv.slice(2)).dataDir))); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
