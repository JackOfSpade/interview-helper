import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { assert } from './testHelpers.js';
import { recallSetPrefix } from '../../electron/recall/sets.js';
import { createCallDebugLog } from '../../electron/practiceCall/callDebugLog.js';
import { deleteInterviewData } from '../../electron/interviewApp/deleteInterviewData.js';

const id = letter => letter.repeat(64);
const write = async (file, value) => {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.promises.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
};
const exists = file => fs.existsSync(file);
const data = (artifactId, snapshotId) => ({ interviewHelperApplicationBundle: { artifactId }, interviewHelperCareerSnapshotId: snapshotId });
const companyFile = key => `interview-helper-qa/company/${createHash('sha256').update(key).digest('hex')}.json`;

export default [
  { name: 'interview delete: removes what only that interview used and keeps the rest', async run() {
    const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-delete-')));
    const at = name => path.join(root, name);
    try {
      // a: deleted (artifact 1, career 3). b: listed (artifact 2, career 4).
      const gone = ['practice-calls/call-a/call.json', 'practice-interviews/iv-a/interview.json', companyFile('a'),
        `interview-helper-artifacts/${id('1')}.json`, `interview-listing-summaries/${id('1')}.json`,
        'interview-helper-prepared-briefs/r1.json', 'interview-helper-answer-bindings/x1.json', `interview-helper-answer-banks/${id('5')}.json`,
        'interview-helper-prepared-index/i1.json', `career-text/${id('3')}.json`, 'interview-helper-career-conversions/c3/cv.txt'];
      const kept = ['practice-calls/call-b/call.json', 'practice-interviews/iv-b/interview.json', companyFile('b'),
        `interview-helper-artifacts/${id('2')}.json`, `career-text/${id('4')}.json`, 'interview-helper-career-conversions/c4/cv.txt', 'interview-helper-qa/foundation.json'];
      for (const node of ['a', 'b']) {
        await write(at(`practice-calls/call-${node}/call.json`), { nodeId: node, startArgs: {} });
        await write(at(`practice-interviews/iv-${node}/interview.json`), { key: node });
        await write(at(companyFile(node)), { cards: [{ id: `card-${node}` }] });
      }
      await write(at(`interview-helper-artifacts/${id('1')}.json`), {});
      await write(at(`interview-helper-artifacts/${id('2')}.json`), {});
      await write(at(`interview-listing-summaries/${id('1')}.json`), {});
      await write(at('interview-helper-prepared-briefs/r1.json'), { recordId: 'r1', brief: { briefId: 'b1', inputs: { applicationArtifactId: id('1') } } });
      await write(at('interview-helper-answer-bindings/x1.json'), { briefId: 'b1', answerBankRecordId: id('5') });
      await write(at(`interview-helper-answer-banks/${id('5')}.json`), {});
      await write(at('interview-helper-prepared-index/i1.json'), { briefRecordId: 'r1' });
      await write(at(`career-text/${id('3')}.json`), { sources: [{ text: 'old career' }] });
      await write(at(`career-text/${id('4')}.json`), { sources: [{ text: 'kept career' }] });
      await write(at('interview-helper-career-conversions/c3/cv.txt'), 'old career');
      await write(at('interview-helper-career-conversions/c4/cv.txt'), 'kept career');
      await write(at('interview-helper-qa/foundation.json'), {});
      await write(at('practice-question-history.json'), { version: 1, jobs: { a: { counts: { q: 1 } }, b: { counts: { q: 2 } } } });
      await write(at('interview-helper-qa/answer-edits.json'), { version: 1, entries: [{ scope: 'company', cardId: 'card-a' }, { scope: 'company', cardId: 'card-b' }] });

      const [goneCard, keptCard] = ['a', 'b'].map(node => `${recallSetPrefix(node)}card-${node}`);
      await write(at('interview-helper-qa/recall.json'), { version: 1, cards: { [goneCard]: { level: 1 }, [keptCard]: { level: 1 }, 'g-1': { level: 1 } } });

      await deleteInterviewData({ userDataPath: root, session: { id: 'a', data: data(id('1'), id('3')) },
        state: { sessions: [{ id: 'b', data: data(id('2'), id('4')) }] } });

      for (const name of gone) assert(!exists(at(name)), `${name} should be gone`);
      for (const name of kept) assert(exists(at(name)), `${name} should be kept`);
      const history = JSON.parse(await fs.promises.readFile(at('practice-question-history.json'), 'utf8'));
      assert(Object.keys(history.jobs).join() === 'b', JSON.stringify(history));
      const edits = JSON.parse(await fs.promises.readFile(at('interview-helper-qa/answer-edits.json'), 'utf8'));
      assert(edits.entries.map(entry => entry.cardId).join() === 'card-b', JSON.stringify(edits));
      const recall = JSON.parse(await fs.promises.readFile(at('interview-helper-qa/recall.json'), 'utf8'));
      assert(Object.keys(recall.cards).join() === `${keptCard},g-1`, 'its rehearsal progress goes, that of others stays');
    } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
  } },
  { name: 'interview delete: a call that only left its debug log goes with its interview', async run() {
    const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-delete-')));
    try {
      const logged = async (callId, nodeId) => {
        const dir = path.join(root, 'practice-calls', callId);
        await fs.promises.mkdir(dir, { recursive: true });
        const log = createCallDebugLog({ fs: fs.promises, dir });
        log.log('start', { callId, args: { nodeId }, steering: '' });
        await log.close();
        return dir;
      };
      const own = await logged('call-a', 'a');
      const other = await logged('call-b', 'b');
      // A line cut off by a crash must not hide the start line after it.
      const file = path.join(own, 'debug.jsonl');
      await fs.promises.writeFile(file, `{"event":"start",\n${await fs.promises.readFile(file, 'utf8')}`);
      await deleteInterviewData({ userDataPath: root, session: { id: 'a' }, state: { sessions: [{ id: 'b' }] } });
      assert(!exists(own), 'the deleted interview keeps no log');
      assert(exists(other), 'another interview keeps its log');
    } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
  } },
  { name: 'interview delete: career data General Q&A uses stays, and a listed interview is refused', async run() {
    const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-delete-')));
    try {
      const career = path.join(root, `career-text/${id('3')}.json`);
      await write(career, { sources: [{ text: 'career' }] });
      await deleteInterviewData({ userDataPath: root, session: { id: 'a', data: data(null, id('3')) }, state: { sessions: [], generalCareer: { snapshotId: id('3') } } });
      assert(exists(career), 'General Q&A still uses it');
      let refused = false;
      try { await deleteInterviewData({ userDataPath: root, session: { id: 'a' }, state: { sessions: [{ id: 'a' }] } }); } catch { refused = true; }
      assert(refused, 'a listed interview keeps its data');
    } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
  } },
];
