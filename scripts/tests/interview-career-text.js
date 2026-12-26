import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assert, bestCpuMs } from './testHelpers.js';
import {
  careerDataFromCareerSnapshot, careerSnapshotStorageRoot, careerTextCandidateName, careerTextEvidence,
  careerTextSnapshotId, importCareerTextFiles, latestJobSnapshot, readPinnedCareerSnapshot, storeCareerText,
} from '../../electron/ipc/careerText.js';
import { loadInterviewHelperCareerSnapshot } from '../../electron/ipc/interviewHelper.js';

const P = 'interview career text: ';
async function rejects(promise, pattern) {
  let error = null;
  try { await promise; } catch (caught) { error = caught; }
  assert(error && pattern.test(error.message), `expected a rejection matching ${pattern}, got ${error?.message}`);
}
const one = text => [{ name: 'career.md', text }];
async function temp(fn) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-career-text-'));
  try { return await fn(await fs.promises.realpath(directory)); } finally { await fs.promises.rm(directory, { recursive: true, force: true }); }
}
const SAMPLE = [
  { name: 'resume.md', text: '# Sample Person\n\n## Experience\n\n### Platform Engineer, Acme Widgets (2020-2023)\n\n- Built the release tooling for internal teams.\n- Wrote the migration guide.\n\n**Projects**\n\nRan the weekly planning review.\n' },
  { name: 'notes.txt', text: 'I like small teams.' },
];

export default [
  { name: `${P}answer writing leaves out every job before the most recent one`, run() {
    const items = careerTextEvidence(one([
      '## Education', '*2014 – 2018*', 'Computer science degree.',
      '## Work', '### Engineer', '**Old Co**', '*May 2019 – April 2021*', '- Old work.',
      '### Engineer', '**New Co**', '*May 2021 – June 2026*', '- New work.',
      '## Skills', '- Python',
    ].join('\n')));
    const kept = latestJobSnapshot({ profile: { roles: [], otherEvidence: items } }).profile.otherEvidence.map(item => item.text).join('\n');
    assert(kept.includes('New work.') && kept.includes('degree') && kept.includes('Python'), kept);
    assert(!kept.includes('Old'), kept);
    assert(items.some(item => item.text.includes('Old work.')), 'the full career data keeps every job');
  } },
  { name: `${P}the snapshot the writers load still says which pieces are from an earlier job`, async run() {
    await temp(async dir => {
      const stored = await storeCareerText({ userDataPath: dir, sources: one([
        '## Work', '### Engineer', '**Old Co**', '*May 2019 – April 2021*', '- Old work.',
        '### Engineer', '**New Co**', '*May 2021 – June 2026*', '- New work.',
      ].join('\n')) });
      const loaded = await loadInterviewHelperCareerSnapshot({ snapshotId: stored.snapshotId, userDataPath: dir });
      const kept = latestJobSnapshot(loaded).profile.otherEvidence.map(item => item.text).join('\n');
      assert(kept.includes('New work.') && !kept.includes('Old work.'), kept);
    });
  } },
  { name: `${P}markdown headings become context and list items split into pieces`, run() {
    const items = careerTextEvidence(SAMPLE);
    const texts = items.map(item => item.text);
    assert(texts.includes('Experience\nPlatform Engineer, Acme Widgets (2020-2023)\nBuilt the release tooling for internal teams.'), 'a list item carries the two nearest headings above it, not the title');
    assert(!texts.some(text => text.includes('Sample Person\n')), 'only the two nearest headings are kept');
    assert(texts.some(text => text.endsWith('Wrote the migration guide.')), 'each list item is its own piece');
    assert(!texts.some(text => text.includes('Built the release tooling') && text.includes('Wrote the migration guide')), 'list items are not merged');
    assert(items.every((item, index) => item.id === `career-text-${String(index + 1).padStart(4, '0')}` && item.kind === 'career-text' && Array.isArray(item.evidenceSegmentIds)), 'ids are sequential');
    assert(items.find(item => item.text.endsWith('Built the release tooling for internal teams.')).label.startsWith('Platform Engineer'), 'the label is the nearest heading');
    assert(texts.includes('I like small teams.'), 'plain text without headings is one piece');
  } },
  { name: `${P}contact lines with an email, phone or URL are skipped and bold-only lines act as headings`, run() {
    const items = careerTextEvidence(one('Reach me at sample.person@example.test\n\n+1 (555) 010-0199\n\nhttps://example.test/sample\n\nLinkedIn: https://example.test/in/sample\n\n**Highlights**\n\nLed the quarterly audit.\n'));
    const texts = items.map(item => item.text);
    assert(texts.length === 1, `only the real sentence remains: ${JSON.stringify(texts)}`);
    assert(texts[0] === 'Highlights\nLed the quarterly audit.', 'a bold-only line is a heading of the paragraph after it');
  } },
  { name: `${P}very long input is packed under the 400-item cap`, run() {
    const lines = Array.from({ length: 900 }, (_, index) => `- Item number ${index + 1} describes a distinct task.`).join('\n');
    const items = careerTextEvidence(one(`## Long List\n\n${lines}\n`));
    assert(items.length <= 400 && items.length > 0, `got ${items.length}`);
    const joined = items.map(item => item.text).join('\n');
    assert(joined.includes('Item number 1 ') && joined.includes('Item number 900 '), 'packing keeps the first and last items');
    assert(items.every(item => item.text.length <= 300 + 2000 + 2), 'a packed piece stays within the item length bound');
  } },
  { name: `${P}candidate name: labelled, first line, and a role title yields nothing`, run() {
    assert(careerTextCandidateName(one('**Name:** Sample Person\n\nSenior Software Engineer')) === 'Sample Person', 'bold label');
    assert(careerTextCandidateName(one('Name: Sample Person\nOther')) === 'Sample Person', 'plain label');
    assert(careerTextCandidateName(one('# Sample Q. Person\n\nBuilder of things.')) === 'Sample Q. Person', 'first line heading');
    assert(careerTextCandidateName(one('Sample Person\nsample@example.test')) === 'Sample Person', 'first line');
    assert(careerTextCandidateName(one('Senior Software Engineer\n\nBuilt things.')) === '', 'a job title is not a name');
    assert(careerTextCandidateName(one('I like small teams.')) === '', 'a sentence is not a name');
    assert(careerTextCandidateName([]) === '' && careerTextCandidateName(undefined) === '', 'no sources give no name');
  } },
  { name: `${P}store and read round trip: same files give the same id and an edited file is refused`, async run() {
    await temp(async dir => {
      const first = await storeCareerText({ userDataPath: dir, sources: SAMPLE });
      const second = await storeCareerText({ userDataPath: dir, sources: structuredClone(SAMPLE) });
      assert(first.snapshotId === second.snapshotId && first.snapshotId === careerTextSnapshotId(SAMPLE), 'same files, same id');
      assert(first.snapshotId !== careerTextSnapshotId([SAMPLE[0]]), 'different files, different id');
      const root = careerSnapshotStorageRoot(dir);
      const loaded = await readPinnedCareerSnapshot(root, first.snapshotId);
      assert(loaded?.snapshotId === first.snapshotId && loaded.status === 'approved' && loaded.profile.identity.name === 'Sample Person', 'round trip');
      assert(JSON.stringify(loaded.profile.otherEvidence) === JSON.stringify(first.profile.otherEvidence), 'evidence is rebuilt identically');
      assert(JSON.stringify(loaded.sources) === JSON.stringify(SAMPLE), 'raw text is kept');
      const file = path.join(root, `${first.snapshotId}.json`);
      assert(((await fs.promises.stat(file)).mode & 0o077) === 0, 'private file');
      const saved = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      saved.sources[1].text = 'Edited after saving.';
      await fs.promises.writeFile(file, JSON.stringify(saved));
      assert(await readPinnedCareerSnapshot(root, first.snapshotId) === null, 'an edited stored file is not a snapshot');
      assert(await readPinnedCareerSnapshot(root, 'b'.repeat(64)) === null && await readPinnedCareerSnapshot(root, 'nope') === null, 'unknown or malformed ids read as null');
      assert(await readPinnedCareerSnapshot('relative/path', first.snapshotId) === null, 'a relative root reads as null');
    });
  } },
  { name: `${P}a compiled snapshot from before the split is still readable`, async run() {
    await temp(async dir => {
      const id = 'c'.repeat(64);
      const legacyDir = path.join(dir, 'career-snapshot-store', 'career-snapshots');
      await fs.promises.mkdir(legacyDir, { recursive: true });
      const profile = { identity: { name: 'Legacy Person' }, roles: [], achievements: [], projects: [], skills: [{ name: 'Welding' }], otherEvidence: [] };
      await fs.promises.writeFile(path.join(legacyDir, `${id}.json`), JSON.stringify({ snapshotId: id, status: 'approved', profile, sources: [{ name: 'old.md', text: 'Old career text.' }] }));
      const loaded = await readPinnedCareerSnapshot(careerSnapshotStorageRoot(dir), id);
      assert(loaded?.snapshotId === id && loaded.profile.identity.name === 'Legacy Person' && loaded.sources[0].text === 'Old career text.', 'the legacy file is returned');
      await fs.promises.writeFile(path.join(legacyDir, `${id}.json`), JSON.stringify({ snapshotId: id, status: 'draft', profile, sources: [] }));
      assert(await readPinnedCareerSnapshot(careerSnapshotStorageRoot(dir), id) === null, 'an unapproved legacy file is refused');
    });
  } },
  { name: `${P}career data text uses the FILE header per source`, run() {
    const text = careerDataFromCareerSnapshot({ sources: SAMPLE });
    assert(text.startsWith('===== FILE: resume.md =====\n# Sample Person') && text.includes('\n\n===== FILE: notes.txt =====\nI like small teams.'), text);
    let thrown = false; try { careerDataFromCareerSnapshot({}); } catch { thrown = true; }
    assert(thrown, 'a snapshot without sources is refused');
  } },
  { name: `${P}import accepts text files, refuses other types, symlinks, empty and non-UTF-8 files`, async run() {
    await temp(async dir => {
      const files = path.join(dir, 'files'); await fs.promises.mkdir(files);
      const write = (name, content) => { const file = path.join(files, name); return fs.promises.writeFile(file, content).then(() => file); };
      const md = await write('resume.md', '# Sample Person\n\n- Built the release tooling.\n');
      const txt = await write('notes.TXT', 'I like small teams.');
      const result = await importCareerTextFiles({ filePaths: [md, txt], userDataPath: dir });
      assert(result.fileCount === 2 && result.careerSnapshotId === result.fingerprint && result.pieceCount >= 2, JSON.stringify(result));
      const loaded = await readPinnedCareerSnapshot(careerSnapshotStorageRoot(dir), result.careerSnapshotId);
      assert(loaded.sources.map(source => source.name).join() === 'resume.md,notes.TXT', 'file names are kept');
      const pdf = await write('resume.pdf', 'text');
      await rejects(importCareerTextFiles({ filePaths: [pdf], userDataPath: dir }), /not a text file/u);
      const link = path.join(files, 'link.md'); await fs.promises.symlink(md, link);
      await rejects(importCareerTextFiles({ filePaths: [link], userDataPath: dir }), /plain file/u);
      await rejects(importCareerTextFiles({ filePaths: [await write('empty.md', '  \n')], userDataPath: dir }), /empty/u);
      await rejects(importCareerTextFiles({ filePaths: [await write('binary.md', Buffer.from([0xff, 0xfe, 0x41, 0xc3, 0x28]))], userDataPath: dir }), /not readable text/u);
      await rejects(importCareerTextFiles({ filePaths: [path.join(files, 'missing.md')], userDataPath: dir }), /could not be found/u);
      await rejects(importCareerTextFiles({ filePaths: ['relative.md'], userDataPath: dir }), /absolute path/u);
      await rejects(importCareerTextFiles({ filePaths: [], userDataPath: dir }), /Choose between/u);
      await rejects(importCareerTextFiles({ filePaths: [md], userDataPath: dir, isSensitivePath: () => true }), /cannot be used/u);
    });
  } },
  { name: `${P}import takes any extension inside an allowed private root and strips the converted .txt suffix`, async run() {
    await temp(async dir => {
      const converted = path.join(dir, 'conversions'); await fs.promises.mkdir(converted);
      const file = path.join(converted, 'resume.pdf.txt');
      await fs.promises.writeFile(file, 'Converted text from a document.');
      const other = path.join(converted, 'scan.docx');
      await fs.promises.writeFile(other, 'Allowed because it is inside the private root.');
      const result = await importCareerTextFiles({ filePaths: [file, other], userDataPath: dir, allowedPrivateRoots: [converted], isSensitivePath: () => true });
      const loaded = await readPinnedCareerSnapshot(careerSnapshotStorageRoot(dir), result.careerSnapshotId);
      assert(loaded.sources.map(source => source.name).join() === 'resume.pdf,scan.docx', JSON.stringify(loaded.sources.map(source => source.name)));
      await rejects(importCareerTextFiles({ filePaths: [file], userDataPath: dir, allowedPrivateRoots: [path.join(dir, 'elsewhere')], isSensitivePath: () => true }), /cannot be used/u);
    });
  } },
  { name: `${P}a resume without blank lines keeps every line, split at line ends`, run() {
    const lines = Array.from({ length: 60 }, (_, index) => `Led project number ${index + 1} for the platform group and wrote its notes`);
    const items = careerTextEvidence(one([...lines, 'Education', 'Computer science degree, 2010 - 2014'].join('\n')));
    const joined = items.map(item => item.text).join(' ');
    assert(lines.every(line => joined.includes(line)) && joined.includes('Computer science degree, 2010 - 2014'), 'no line is lost or cut');
    assert(items.length > 1 && items.every(item => item.text.length <= 2000), `pieces: ${items.map(item => item.text.length)}`);
    const single = careerTextEvidence(one(Array.from({ length: 200 }, (_, index) => `Sentence ${index + 1} describes a task.`).join(' ')));
    assert(single.every(item => item.text.length <= 2000 && item.text.endsWith('.')), 'one long line splits at sentence ends');
    assert(single.map(item => item.text).join(' ').includes('Sentence 200 describes'), 'the end of a long line is kept');
  } },
  { name: `${P}splitting keeps the ids of the pieces after it, and an address removes only its own line`, run() {
    const long = Array.from({ length: 60 }, (_, index) => `Ran weekly review number ${index + 1} with the group`).join('\n');
    const items = careerTextEvidence(one(`${long}\n\n- Wrote the migration guide.`));
    assert(items.at(-1).id === 'career-text-0002', `the later piece keeps its id: ${items.map(item => item.id)}`);
    assert(new Set(items.map(item => item.id)).size === items.length, 'ids stay unique');
    const merged = careerTextEvidence(one('Sample Person\nsample@example.test\n2019 - 2021\nBuilt the release tooling.'));
    const text = merged.map(item => item.text).join(' ');
    assert(text.includes('release tooling') && text.includes('2019 - 2021') && !text.includes('sample@'), text);
  } },
  { name: `${P}more headings than the item cap still keeps the last one`, run() {
    const source = Array.from({ length: 500 }, (_, index) => `## Area ${index + 1}\n\nOwned service ${index + 1}.`).join('\n\n');
    const items = careerTextEvidence(one(source));
    const joined = items.map(item => item.text).join('\n');
    assert(items.length <= 400 && joined.includes('Owned service 500.') && joined.includes('Area 500'), `${items.length}`);
  } },
  { name: `${P}heading and bold-only lines with nothing under them are kept, numbered after every other piece`, run() {
    const items = careerTextEvidence(one([
      '# Sample Person', '## Experience', '**Engineer, New Co (2021 - 2024)**', '**Engineer, Old Co (2018 - 2021)**', '**Intern, First Co (2016 - 2017)**',
      '## Skills', '- Python', '## Projects', '## Education', 'Computer science degree.',
    ].join('\n')));
    const byText = new Map(items.map(item => [item.text.split('\n').at(-1), item]));
    assert(['Engineer, New Co (2021 - 2024)', 'Engineer, Old Co (2018 - 2021)', 'Intern, First Co (2016 - 2017)'].every(job => byText.get(job)?.text === `Sample Person\nExperience\n${job}`), JSON.stringify(items.map(item => item.text)));
    assert(items.length === 5 && !byText.has('Projects'), `a bare section title is no piece: ${JSON.stringify(items.map(item => item.text))}`);
    assert(byText.get('Python').id === 'career-text-0001' && byText.get('Computer science degree.').id === 'career-text-0002', 'the other pieces keep their ids');
    assert(!byText.get('Engineer, New Co (2021 - 2024)').earlierJob && byText.get('Engineer, Old Co (2018 - 2021)').earlierJob && byText.get('Intern, First Co (2016 - 2017)').earlierJob, 'each job line knows its own dates');
  } },
  { name: `${P}a title line above an employer and its dates is left out with that earlier job`, run() {
    const items = careerTextEvidence(one([
      '## Work', '**Lead**', '**New Co**', '*May 2021 - June 2024*', '- New work.',
      '**Analyst**', '**Old Co**', '*May 2018 - April 2021*', '- Old work.',
    ].join('\n')));
    const kept = latestJobSnapshot({ profile: { otherEvidence: items } }).profile.otherEvidence.map(item => item.text).join('\n');
    assert(kept.includes('Lead') && kept.includes('New work.') && !kept.includes('Analyst') && !kept.includes('Old'), kept);
    assert(items.some(item => item.text === 'Work\nAnalyst'), 'the full career data keeps the title');
  } },
  { name: `${P}the person's name alone on a bold line is no piece`, run() {
    const items = careerTextEvidence(one('**Sample Person**\n**Engineer, Acme (2021 - 2024)**'));
    assert(items.length === 1 && items[0].text === 'Engineer, Acme (2021 - 2024)', JSON.stringify(items));
  } },
  { name: P + 'a long unbroken line is read at once and an address is still left out', run: async () => {
    const ms = await bestCpuMs(() => careerTextEvidence(one(`## Experience\n\n- ${'QUJD'.repeat(100_000)}\n`)), { limitMs: 10_000 });
    assert(ms < 10_000, `${ms} ms`);
    const evidence = JSON.stringify(careerTextEvidence(one('## Experience\n\n- Reach me at sample.person@mail.example.co.uk any time\n- Built the release tooling.\n')));
    assert(!/sample\.person/u.test(evidence) && /release tooling/u.test(evidence), evidence);
  } },
  { name: `${P}a line that gives a phone number or profile link beside other words stays out, where an address is near or it is only a title`, run() {
    const header = 'San Francisco, California | (415) 555-0199 | linkedin.com/in/sample';
    const pasted = careerTextEvidence(one(['Sample Person', header, 'LinkedIn: linkedin.com/in/sample', 'sample@example.test', 'sample@example.test 2019 - 2021',
      'github.com/sample and gitlab.com/sample', 'Software Engineer at Acme Corporation 2019-03 - 2021-05', 'Built the billing system.'].join('\n')));
    const titles = careerTextEvidence(one(`# Sample Person\n**Product Manager | ${header}**\n## Experience\n- Built billing.`));
    const text = [...pasted, ...titles].map(item => item.text).join('\n');
    assert(!/0199|\.com|@/u.test(text), text);
    assert(text.includes('2019-03 - 2021-05') && text.includes('billing system') && text.includes('Built billing.'), text);
  } },
  { name: `${P}pieces added to a nearly full file never change how the others are joined`, run() {
    const bullets = Array.from({ length: 399 }, (_, index) => `- Shipped item ${index + 1} for the team`).join('\n');
    const long = 'This is a sentence about the work. '.repeat(70).trim();
    const plain = careerTextEvidence(one(`## Work\n${bullets}\n\nShort closing note.`));
    const added = careerTextEvidence(one(`## Work\n${bullets}\n\n${long}\n\n**Engineer, Acme Widgets**`));
    const texts = new Map(added.map(item => [item.id, item.text]));
    assert(plain.length === 400 && plain.slice(0, 399).every(item => texts.get(item.id) === item.text), 'pieces keep their ids and text');
    const joined = added.map(item => item.text).join(' ');
    assert(added.length < 410 && joined.split('This is a sentence').length === 71 && joined.includes('Engineer, Acme Widgets'), `${added.length}`);
  } },
  { name: `${P}a job heading dated by year and month is kept and dates its job`, run() {
    const items = careerTextEvidence(one([
      '## Work', '### Acme Widgets Ltd 2021.06 - 2024.02', '- New work.', '### Acme Tools Ltd 2018-03 - 2021-05', '- Old work.',
    ].join('\n')));
    const texts = items.map(item => `${item.earlierJob ? 'earlier ' : ''}${item.text}`);
    assert(JSON.stringify(texts) === JSON.stringify(['Work\nAcme Widgets Ltd 2021.06 - 2024.02\nNew work.', 'earlier Work\nAcme Tools Ltd 2018-03 - 2021-05\nOld work.']), JSON.stringify(texts));
  } },
];
