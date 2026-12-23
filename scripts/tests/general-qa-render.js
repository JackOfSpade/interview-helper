import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assert } from './testHelpers.js';
import { bundleComponent, withDom } from './fixtures/practice-connector/mountComponent.js';
import { BUNDLE_TIMEOUT_MS, withTimeout } from './fixtures/practice-connector/harness.js';

// General Q&A page and the app shell around it, rendered in jsdom like interview-helper-render.js.
const SNAP_OLD = '1'.repeat(64);
const SNAP_NEW = '2'.repeat(64);
const SNAP_OWN = '3'.repeat(64);
const SNAP_FILES = '4'.repeat(64);

const VIEW_PROBE = `
  import React, { useState } from 'react';
  import { GeneralQaView } from ${JSON.stringify(path.resolve('src/interview-app/GeneralQaView.jsx'))};
  import { JobRunStatusSection } from ${JSON.stringify(path.resolve('src/components/ClaudeRunStatus.jsx'))};
  export { getJobRunStatus } from ${JSON.stringify(path.resolve('src/utils/jobRunStatusStore.js'))};
  export function GeneralProbe({ sessions, initialCareer = null, onCareerChange, visible = true }) {
    const [career, setCareer] = useState(initialCareer);
    return <><GeneralQaView sessions={sessions} generalCareer={career} visible={visible} titleOf={session => session.title || 'New interview'} onGeneralCareerChange={next => { onCareerChange?.(next); setCareer(next); }} /><JobRunStatusSection /></>;
  }
`;
const APP_PROBE = `export { default as App } from ${JSON.stringify(path.resolve('src/interview-app/InterviewHelperApp.jsx'))};\nexport { getJobRunStatus } from ${JSON.stringify(path.resolve('src/utils/jobRunStatusStore.js'))};\n`;

async function withBundle(source, fn) {
  return withDom(async window => {
    const directory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'ic-general-qa-render-'));
    const entry = path.join(directory, 'Probe.jsx');
    const controller = new AbortController();
    let bundle;
    try {
      await fsPromises.writeFile(entry, source);
      bundle = await withTimeout(bundleComponent(entry, { signal: controller.signal }), BUNDLE_TIMEOUT_MS);
      return await fn(bundle, window);
    } finally {
      controller.abort();
      await bundle?.dispose();
      await fsPromises.rm(directory, { recursive: true, force: true });
    }
  });
}

const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
async function settle(bundle, times = 4) { for (let index = 0; index < times; index += 1) await bundle.module.act(async () => { await flush(); await new Promise(resolve => setTimeout(resolve, 0)); }); }
const act = (bundle, fn) => bundle.module.act(async () => { await fn(); await flush(); });
const deferred = () => { let resolve; const promise = new Promise(next => { resolve = next; }); return { promise, resolve }; };
const button = (root, label) => [...root.querySelectorAll('button')].find(item => item.textContent.trim() === label);
const body = window => window.document.body.textContent;
const options = window => [...window.document.querySelectorAll('[role="listbox"][aria-label="General questions"] [role="option"]')];
const detail = window => window.document.querySelector('[aria-label="Selected question"]');
function setValue(window, element, value) {
  const proto = element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : element.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
  element.dispatchEvent(new window.Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}

const card = (id, question, extra = {}) => ({ id, scope: 'foundation', question, answer: `${question} answer\n\n- ${id} first\n- ${id} second`, origin: 'catalog', source: null, author: 'generated', status: 'ready', practiced: 0, ...extra });
const CARDS = () => [
  // A card object that still carries variants (the store no longer sends them): the page must neither show nor search them.
  card('g1', 'Tell me about yourself.', { practiced: 3, variants: ['Walk me through your résumé.'] }),
  card('g2', 'What is your biggest weakness?', { answer: '', status: 'needs-prep' }),
  card('g3', 'Describe a project you led.', { gap: true, author: 'user' }),
  card('g4', 'Why are you leaving?', { practiced: 1 }),
];
const FILLERS = () => ['Where do you see yourself in five years?', 'How do you handle conflict?', 'What are you most proud of?', 'Why this company?'].map((question, index) => card(`g${5 + index}`, question, { practiced: 1 }));
const BIG = () => [...CARDS(), ...FILLERS()];
const moreTrigger = window => [...window.document.querySelectorAll('button')].find(item => item.getAttribute('aria-label') === 'More General Q&A actions') || null;
const openMore = async (bundle, window) => { await act(bundle, async () => { moreTrigger(window).click(); }); };
const loaded = (cards = CARDS(), extra = {}) => ({ status: 'partial', cards, generatedAt: '2026-11-30T10:00:00.000Z', careerSnapshotId: SNAP_NEW, ...extra });
const session = (id, title, createdAt, snapshotId, filenames, extra = {}) => ({ id, title, createdAt, data: {
  interviewHelperCareerMode: 'import', interviewHelperCareerSnapshotId: snapshotId, interviewHelperCareerFilenames: filenames,
  interviewHelperCareerCompilation: { version: 1, status: 'approved', careerSnapshotId: snapshotId }, ...extra } });
const SESSIONS = () => [session('s-old', 'Acme call', 1000, SNAP_OLD, ['old-cv.pdf']), session('s-new', 'Discord loop', 2000, SNAP_NEW, ['cv.txt', 'notes.md'])];

async function mountView(bundle, window, props = {}) {
  const root = bundle.module.createRoot(window.document.getElementById('root'));
  await act(bundle, async () => { root.render(bundle.module.React.createElement(bundle.module.GeneralProbe, { sessions: SESSIONS(), ...props })); });
  await settle(bundle);
  return root;
}
const unmount = (bundle, root) => bundle.module.act(async () => root.unmount());

export default [
  {
    name: 'general qa render: the page lists the saved questions with stats, shows the selected card in full and reads the General channel only',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const loads = [];
        window.electronAPI = { loadGeneralQa: async () => { loads.push(1); return loaded(); }, loadInterviewQa: async () => { throw new Error('must not be used'); } };
        const root = await mountView(bundle, window);
        try {
          assert(window.document.querySelector('h2').textContent === 'General Q&A', 'the page is titled General Q&A');
          assert(!body(window).includes('Answers to the questions almost every interview asks') && !window.document.querySelector('input[aria-label="Search questions"]') && !window.document.querySelector('select'), 'with cards the header is a stats line, and four cards need no search box or career select');
          assert(window.document.querySelector('[data-testid="general-qa-stats"]').textContent === '4 questions · 2 practised · 1 without an answer', `stats, got ${window.document.querySelector('[data-testid="general-qa-stats"]').textContent}`);
          assert(options(window).length === 4 && options(window)[0].getAttribute('aria-selected') === 'true', 'every card is a row and the first is selected');
          assert(options(window)[0].textContent.includes('Tell me about yourself.') && options(window)[0].querySelector('[data-practised]').getAttribute('data-practised') === '3', 'a row shows the question and its practised badge');
          assert(options(window)[1].textContent.includes('no answer') && options(window)[2].textContent.includes('honest gap') && options(window)[2].textContent.includes('edited by you'), 'rows carry the small markers');
          const open = detail(window);
          assert(open.querySelector('h3').textContent === 'Tell me about yourself.' && open.textContent.includes('Tell me about yourself. answer') && !open.textContent.includes('Question variants') && !open.textContent.includes('Walk me through your résumé.') && !open.querySelector('details'), 'the detail shows the selected card in full and no question variants');
          const answerBox = open.querySelector('textarea');
          assert(answerBox && answerBox.value.includes('g1 first') && answerBox.value.includes('g1 second') && open.querySelector('[role="toolbar"][aria-label="Answer formatting"]'), 'the answer is always editable with a formatting toolbar');
          assert(open.querySelectorAll('[aria-label^="Hide"]').length === 1 && !button(open, 'Hide all') && !button(open, 'Show all'), 'a written answer starts revealed with a single Hide button');
          await act(bundle, async () => { open.querySelector('[aria-label="Hide answer"]').click(); });
          assert(!open.querySelector('textarea') && open.textContent.includes('Hidden'), 'Hide conceals the whole answer');
          assert(!body(window).includes('Thin evidence') && !open.textContent.includes('Example') && !open.textContent.includes('Approach reminders'), 'the old thin-evidence, Example and approach parts are gone');
          assert(!button(open, 'Edit') && !button(open, 'Save') && button(open, 'Delete'), 'the detail has no Edit or Save buttons and offers Delete');
          await act(bundle, async () => { options(window)[1].click(); });
          assert(detail(window).querySelector('h3').textContent === 'What is your biggest weakness?' && detail(window).textContent.includes('No prepared answer yet. Write your own answer here.'), 'clicking a row selects it');
          await act(bundle, async () => { options(window)[0].click(); });
          assert(!detail(window).querySelector('textarea') && detail(window).textContent.includes('Hidden'), 'a question stays hidden when the user selects another question and returns');
          await act(bundle, async () => { detail(window).querySelector('[aria-label="Show answer"]').click(); });
          assert(detail(window).querySelector('textarea')?.value.includes('g1 first') && detail(window).querySelector('textarea')?.value.includes('g1 second'), 'Show reveals the whole answer');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: a card without key points offers Make key points; making them shows both sections, then a stale card offers Update key points',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const wait = deferred();
        const calls = [];
        const plain = card('g1', 'Tell me about yourself.', { answer: 'I build integrations.' });
        window.electronAPI = {
          loadGeneralQa: async () => loaded([plain]),
          makeGeneralQaKeyPoints: async args => {
            calls.push(args); await wait.promise;
            return calls.length === 1 ? loaded([{ ...plain, cues: '- build integrations' }]) : loaded([{ ...plain, cues: '- build integrations', keyPointsStale: false }]);
          },
        };
        const root = await mountView(bundle, window);
        try {
          const open = () => detail(window);
          assert([...open().querySelectorAll('h4')].length === 0 && button(open(), 'Make key points'), 'one answer section and a Make key points button');
          assert(!open().textContent.includes('The answer changed after these key points were made.'), 'no stale note without key points');
          await act(bundle, async () => { button(open(), 'Make key points').click(); });
          const running = button(open(), 'Making key points…');
          assert(running && running.disabled, 'the button is disabled and says it is working');
          await act(bundle, async () => { wait.resolve(); });
          await settle(bundle);
          assert(calls.length === 1 && calls[0].cardId === 'g1' && Object.keys(calls[0]).length === 1, `one request for this card, got ${JSON.stringify(calls)}`);
          assert([...open().querySelectorAll('h4')].map(item => item.textContent).join('|') === 'Key points|Full answer', 'both sections show after making');
          assert(!button(open(), 'Make key points') && !button(open(), 'Update key points'), 'fresh key points offer neither button');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: stale key points stay visible with a note and Update key points, and a failure shows in the alert',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const stale = card('g1', 'Tell me about yourself.', { answer: 'I build integrations, edited.', cues: '- build integrations', keyPointsStale: true, author: 'user' });
        window.electronAPI = { loadGeneralQa: async () => loaded([stale]), makeGeneralQaKeyPoints: async () => ({ success: false, error: 'Could not make key points. Try again.' }) };
        const root = await mountView(bundle, window);
        try {
          const open = () => detail(window);
          assert([...open().querySelectorAll('h4')].map(item => item.textContent).join('|') === 'Key points|Full answer', 'an edited card keeps its key points visible');
          assert(open().textContent.includes('The answer changed after these key points were made.') && button(open(), 'Update key points') && !button(open(), 'Make key points'), 'the stale note and Update key points show');
          await act(bundle, async () => { button(open(), 'Update key points').click(); });
          await settle(bundle);
          assert(open().querySelector('[role="alert"]')?.textContent.includes('Could not make key points'), 'the failure shows in the card alert');
          assert(button(open(), 'Update key points') && !button(open(), 'Update key points').disabled, 'the button is usable again');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: a generated card with cues shows Key points as a list and the Full answer as prose, sharing one recall state',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const cards = [card('g1', 'Tell me about yourself.', { answer: 'I build integrations. I also run ETL.\n\nAt Acme I fixed imports.', cues: '- build integrations\n- run ETL\n- Acme fixed imports' })];
        window.electronAPI = { loadGeneralQa: async () => loaded(cards) };
        const root = await mountView(bundle, window);
        try {
          const open = detail(window);
          const headings = [...open.querySelectorAll('h4')].map(item => item.textContent);
          assert(headings.join('|') === 'Key points|Full answer', `two sections, got ${headings}`);
          const [keys, full] = [...open.querySelectorAll('section')];
          const points = () => keys.querySelector('textarea[aria-label="Key points"]');
          assert(points()?.value === '• build integrations\n• run ETL\n• Acme fixed imports', 'Key points is an editable bulleted box of the cues');
          assert(full.querySelector('textarea')?.value === 'I build integrations. I also run ETL.\n\nAt Acme I fixed imports.', 'Full answer is editable with the full text');
          assert(open.querySelectorAll('[aria-label^="Hide"]').length === 2, 'one Hide button per section');
          await act(bundle, async () => { keys.querySelector('[aria-label="Hide key points"]').click(); });
          assert(!points() && !keys.textContent.includes('run ETL'), 'hiding key points hides all of them');
          assert(full.querySelector('textarea')?.value.includes('I build integrations. I also run ETL.') && full.querySelector('textarea')?.value.includes('At Acme I fixed imports.'), 'the full answer stays visible');
          await act(bundle, async () => { full.querySelector('[aria-label="Hide full answer"]').click(); });
          assert(!full.querySelector('textarea'), 'hiding the full answer hides all of it');
          await act(bundle, async () => { keys.querySelector('[aria-label="Show key points"]').click(); });
          assert(points().value.includes('run ETL') && !full.querySelector('textarea'), 'each section is shown and hidden on its own');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: edited key points save by themselves, typing is not undone by the save, and emptying them keeps the box',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const original = card('g1', 'Tell me about yourself.', { answer: 'I build integrations.', cues: '- build integrations' });
        const saves = [];
        window.electronAPI = {
          loadGeneralQa: async () => loaded([original]),
          saveGeneralQaCard: async ({ card: sent }) => {
            saves.push(sent);
            // The store drops empty lines and bullet marks.
            const cues = sent.keyPoints.split('\n').map(line => line.replace(/^\s*[-•*]\s*/u, '').trim()).filter(Boolean).map(line => `- ${line}`).join('\n');
            return { status: 'ready', cards: [{ ...original, cues }] };
          },
        };
        const root = await mountView(bundle, window);
        try {
          const points = () => detail(window).querySelector('textarea[aria-label="Key points"]');
          const type = async value => {
            await act(bundle, async () => { setValue(window, points(), value); });
            assert(detail(window).querySelector('[role="status"]')?.textContent === 'Saving…', 'typing shows Saving…');
            await act(bundle, async () => { points().dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })); });
            await settle(bundle);
          };
          await type('• build integrations\n• run ETL\n• ');
          assert(saves.length === 1 && saves[0].keyPoints.includes('run ETL'), `the key points are saved, got ${JSON.stringify(saves)}`);
          assert(points().value === '• build integrations\n• run ETL\n• ', 'the new empty point being typed stays');
          assert(detail(window).querySelector('[role="status"]')?.textContent.includes('Saved'), 'the save is shown');
          await type('');
          assert(saves.length === 2 && points()?.value === '', 'emptied key points keep their box');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: search and filter chips narrow the list, and the arrow keys move the selection',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        window.electronAPI = { loadGeneralQa: async () => loaded(BIG()) };
        const root = await mountView(bundle, window);
        try {
          const search = window.document.querySelector('input[aria-label="Search questions"]');
          await act(bundle, async () => { setValue(window, search, 'WEAK'); });
          assert(options(window).length === 1 && options(window)[0].textContent.includes('biggest weakness'), 'search is case-insensitive over the question');
          await act(bundle, async () => { setValue(window, search, 'résumé'); });
          assert(options(window).length === 0, 'search no longer reads variants');
          await act(bundle, async () => { setValue(window, search, 'g7 SECOND'); });
          assert(options(window).length === 1 && options(window)[0].textContent.includes('What are you most proud of?'), 'search also reads the answer text');
          await act(bundle, async () => { setValue(window, search, 'zzz'); });
          assert(options(window).length === 0 && body(window).includes('No question matches.'), 'no match is explained');
          await act(bundle, async () => { setValue(window, search, ''); });
          const chip = label => [...window.document.querySelectorAll('[aria-label="Filter questions"] button')].find(item => item.textContent.startsWith(label));
          await act(bundle, async () => { chip('No answer yet').click(); });
          assert(chip('No answer yet').getAttribute('aria-pressed') === 'true' && options(window).map(item => item.textContent).join('|').includes('weakness') && options(window).length === 1, 'No answer yet keeps the unanswered cards');
          await act(bundle, async () => { chip('Honest gap').click(); });
          assert(options(window).length === 1 && options(window)[0].textContent.includes('Describe a project'), 'Honest gap keeps the gap cards');
          await act(bundle, async () => { chip('Not practised').click(); });
          assert(options(window).length === 2, 'Not practised keeps the cards no call asked');
          assert(chip('No answer yet').textContent === 'No answer yet 1' && chip('All').textContent === 'All 8', 'each chip carries its count');
          await act(bundle, async () => { chip('All').click(); });
          const list = window.document.querySelector('[role="listbox"]');
          const press = key => act(bundle, async () => { list.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
          const selectedQuestion = () => options(window).find(item => item.getAttribute('aria-selected') === 'true').textContent;
          await press('ArrowDown'); await press('ArrowDown');
          assert(selectedQuestion().includes('Describe a project') && detail(window).querySelector('h3').textContent === 'Describe a project you led.', 'ArrowDown moves the selection and the detail follows');
          assert(list.getAttribute('aria-activedescendant') === 'general-qa-option-g3' && list.tabIndex === 0, 'the list is focusable and names its active row');
          await press('ArrowUp');
          assert(selectedQuestion().includes('biggest weakness'), 'ArrowUp moves back');
          await press('End'); assert(selectedQuestion().includes('Why this company'), 'End goes to the last row');
          await press('ArrowDown'); assert(selectedQuestion().includes('Why this company'), 'the selection stops at the end');
          await press('Home'); assert(selectedQuestion().includes('Tell me about yourself'), 'Home goes to the first row');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: edit, add, delete and clear all use the General channels and keep practised counts',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const calls = []; let failSave = true;
        window.electronAPI = {
          loadGeneralQa: async () => loaded(BIG()),
          saveGeneralQaCard: async args => { calls.push(['save', args]); if (failSave) { failSave = false; return { success: false, error: 'Disk full.' }; } return { status: 'partial', cards: BIG().map(item => item.id === args.card.id ? { ...args.card, practiced: undefined } : item) }; },
          addGeneralQaCard: async args => { calls.push(['add', args]); return { status: 'partial', cards: [...BIG(), { ...args.card, id: 'g9', origin: 'user' }] }; },
          deleteGeneralQaCard: async args => { calls.push(['delete', args]); return { status: 'partial', cards: BIG().filter(item => item.id !== args.cardId) }; },
          clearGeneralQaCards: async args => { calls.push(['clear', args]); return { status: 'missing', cards: [], undoCount: 7 }; },
          rewriteGeneralQaAnswer: async args => { calls.push(['rewrite', args]); return { status: 'partial', cards: BIG().map(item => item.id === args.cardId ? { ...item, answer: 'Regenerated text' } : item) }; },
          undoClearGeneralQaCards: async args => { calls.push(['undo', args]); return { status: 'partial', cards: BIG() }; },
          generateGeneralQa: async () => ({ cancelled: true }),
        };
        const events = []; window.addEventListener('general-qa-changed', () => events.push(1));
        const root = await mountView(bundle, window);
        try {
          assert(!button(detail(window), 'Edit') && !button(detail(window), 'Save'), 'the card has no Edit or Save buttons');
          const answer = detail(window).querySelector('textarea');
          assert(detail(window).querySelector('[role="toolbar"][aria-label="Answer formatting"]') && answer.value.includes('g1 first'), 'the Answer textarea starts with the saved answer and has a formatting toolbar');
          await act(bundle, async () => { setValue(window, answer, 'New answer'); answer.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })); });
          await settle(bundle);
          assert(calls.length === 1 && calls[0][0] === 'save' && JSON.stringify(Object.keys(calls[0][1])) === '["card"]' && calls[0][1].card.id === 'g1' && calls[0][1].card.answer === 'New answer' && calls[0][1].card.scope === 'foundation', `save carries only the card, got ${JSON.stringify(calls[0])}`);
          assert(detail(window).querySelector('[role="alert"]').textContent === 'Disk full. Your text has been kept.' && answer.value === 'New answer', 'a failed save shows the reason and keeps the text');
          await act(bundle, async () => { answer.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })); });
          await settle(bundle);
          assert(detail(window).querySelector('textarea')?.value === 'New answer' && detail(window).querySelector('[data-practised]').getAttribute('data-practised') === '3' && detail(window).textContent.includes('Saved'), 'a saved edit shows and keeps the practised count');
          assert(events.length === 1, 'a change tells the interview panels through general-qa-changed');


          await act(bundle, async () => { button(detail(window), 'Regenerate answer').click(); });
          await settle(bundle);
          assert(calls[2][0] === 'rewrite' && calls[2][1].cardId === 'g1' && typeof calls[2][1].snapshotId === 'string' && detail(window).querySelector('textarea')?.value === 'Regenerated text', `Regenerate rewrites the selected card only, got ${JSON.stringify(calls[2])}`);
          assert(JSON.stringify(Object.keys(calls[2][1]).sort()) === '["cardId","snapshotId"]', `Regenerate sends only the card and snapshot, got ${JSON.stringify(calls[2][1])}`);
          assert(!detail(window).querySelector('input[placeholder="Prompt"]') && !detail(window).querySelector('input[aria-label^="Steer"]'), 'the card has no prompt input');
          assert(![...detail(window).querySelectorAll('button')].some(item => item.textContent.includes('Restore previous answer')), 'there is no Restore button');
          calls.splice(2, 1); events.length = 1;

          // A search that the new card will not match is active when it is added.
          await act(bundle, async () => { setValue(window, window.document.querySelector('input[aria-label="Search questions"]'), 'weakness'); });
          await act(bundle, async () => { button(window.document, 'Add card').click(); });
          const addForm = window.document.querySelector('form[aria-label="Add foundation card"]');
          assert(addForm && options(window).every(item => item.getAttribute('aria-selected') !== 'true'), 'Add card opens the form in the detail pane');
          await act(bundle, async () => { setValue(window, addForm.querySelector('input'), 'What motivates you?'); });
          await act(bundle, async () => { button(addForm, 'Save').click(); });
          await settle(bundle);
          assert(calls[2][0] === 'add' && calls[2][1].card.question === 'What motivates you?' && !calls[2][1].card.id && calls[2][1].card.answer === '' && !('headline' in calls[2][1].card) && !('bullets' in calls[2][1].card), 'Add sends the card without an id, with an empty answer and no structured fields');
          assert(detail(window).querySelector('h3').textContent === 'What motivates you?' && options(window).length === 9, 'the new card is listed and selected');
          assert(window.document.querySelector('input[aria-label="Search questions"]').value === '', 'adding a card clears the search so the new card is not hidden');

          await act(bundle, async () => { options(window)[1].click(); });
          await act(bundle, async () => { button(detail(window), 'Delete').click(); });
          assert(calls.length === 3, 'Delete asks first');
          await act(bundle, async () => { button(detail(window), 'Confirm delete').click(); });
          await settle(bundle);
          assert(calls[3][0] === 'delete' && JSON.stringify(calls[3][1]) === '{"cardId":"g2"}', 'delete carries only the card id');
          assert(options(window).length === 7 && !body(window).includes('biggest weakness') && detail(window).querySelector('h3'), 'the deleted card is gone and another is selected');

          assert(!window.document.querySelector('input[aria-label="Search questions"]'), 'the search box goes when fewer than eight cards remain');
          assert(![...window.document.querySelectorAll('button')].some(item => item.textContent === 'Clear all'), 'Clear all is not drawn until the menu is opened');
          await openMore(bundle, window);
          const clear = [...window.document.querySelectorAll('[role="menu"] button')].find(item => item.textContent === 'Clear all');
          await act(bundle, async () => { clear.click(); });
          const popup = window.document.querySelector('[role="alertdialog"]');
          assert(popup.getAttribute('aria-label') === 'Clear all General Q&A' && popup.textContent.includes('General Q&A is shared, so the cards go from every interview. Generate writes it again.') && calls.length === 4, 'Clear all asks and names the consequence');
          await act(bundle, async () => { button(popup, 'Clear all').click(); });
          await settle(bundle);
          assert(calls[4][0] === 'clear' && JSON.stringify(calls[4][1]) === '{}' && options(window).length === 0, 'clear sends no arguments and empties the list');
          assert(button(window.document, 'Generate General Q&A') && !moreTrigger(window) && !button(window.document, 'Add card') && !body(window).includes('Your General Q&A starts here'), 'the emptied set goes back to the one next step: Generate, with no list or menu');
          assert(body(window).includes('Cleared 7 cards.'), 'the emptied set says what was cleared');
          await act(bundle, async () => { button(window.document, 'Undo clear').click(); });
          await settle(bundle);
          assert(calls[5][0] === 'undo' && JSON.stringify(calls[5][1]) === '{}' && options(window).length === 8 && !body(window).includes('Cleared 7 cards.'), 'Undo clear brings the cards back');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: Generate on an empty set uses the newest interview career data, shows progress and Cancel, and reports the result',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const pending = deferred(); const generates = []; const cancels = []; let current = loaded([]);
        window.electronAPI = {
          loadGeneralQa: async () => current,
          generateGeneralQa: async args => { generates.push(args); return pending.promise; },
          clearGeneralQaCards: async () => { current = loaded([]); return current; },
          cancelGeneralQa: async args => { cancels.push(args); return { cancelled: true }; },
        };
        const events = []; window.addEventListener('general-qa-changed', () => events.push(1));
        const root = await mountView(bundle, window);
        try {
          const chip = () => window.document.querySelector('[data-testid="general-qa-career-chip"]');
          assert(!window.document.querySelector('select') && chip().textContent === 'cv.txt, notes.md' && chip().title === 'cv.txt, notes.md · from Discord loop', 'the newest interview career data is a chip with its full label as the tooltip');
          assert(chip().className.includes('max-w-[22rem]') && !chip().className.includes('w-full'), 'the chip sizes to its content');
          assert(!moreTrigger(window) && !body(window).includes('0 questions') && !window.document.querySelector('[role="listbox"]') && !button(window.document, 'Add card') && !window.document.querySelector('input[aria-label="Search questions"]'), 'an empty set shows no stats, list, search, Add card or menu');
          assert(body(window).includes('Writes answers to the questions almost every interview asks, from this career data. Takes a few minutes.'), 'one line says what Generate does');
          assert(button(window.document, 'or write your own cards'), 'writing own cards stays reachable');
          await act(bundle, async () => { button(window.document, 'Change').click(); });
          const menu = window.document.querySelector('[role="menu"]');
          assert([...menu.querySelectorAll('button')].map(item => item.textContent).join('|') === 'old-cv.pdf · from Acme call|Choose other files…', 'Change lists only the other career data and a new choice of files');
          await act(bundle, async () => { menu.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
          assert(!window.document.querySelector('[role="menu"]'), 'Escape closes the menu');
          await act(bundle, async () => { button(window.document, 'Generate General Q&A').click(); });
          assert(generates.length === 1 && JSON.stringify(Object.keys(generates[0]).sort()) === '["replace","runId","snapshotId"]' && generates[0].snapshotId === SNAP_NEW && generates[0].replace === false, `Generate sends the snapshot and replace:false, got ${JSON.stringify(generates[0])}`);
          assert(/^interview-general-[A-Za-z0-9_-]{1,46}$/u.test(generates[0].runId) && generates[0].runId.length <= 64, 'the run id follows the grammar');
          const runId = generates[0].runId;
          assert(!button(window.document, 'Generate General Q&A') && body(window).includes('Writing your General Q&A… this takes a few minutes.'), 'the button becomes a status line while it runs');
          assert(button(window.document, 'Change').disabled && !button(window.document, 'or write your own cards'), 'the career choice is off and nothing else is offered while it runs');
          const status = bundle.module.getJobRunStatus('general-qa');
          assert(status && status.headline === 'Writing General Q&A' && status.label === 'Interview Helper' && status.claudeRequestId === `interview-general:${runId}`, 'the side panel run status is published');
          await act(bundle, async () => { [...window.document.querySelectorAll('button')].find(item => item.textContent === 'Cancel' && !item.closest('[data-run-status]'))?.click(); });
          assert(cancels.length === 1 && cancels[0].runId === runId && JSON.stringify(Object.keys(cancels[0])) === '["runId"]', 'Cancel calls cancelGeneralQa with the run id');
          current = loaded(CARDS());
          await act(bundle, async () => { pending.resolve({ written: 4, cards: CARDS(), status: 'ready', generatedAt: '2026-12-01T00:00:00.000Z', careerSnapshotId: SNAP_NEW, qaWarning: 'Approach reminders could not be written.' }); });
          await settle(bundle);
          assert(bundle.module.getJobRunStatus('general-qa') === null, 'the run status is cleared when the run ends');
          assert(options(window).length === 4 && body(window).includes('Wrote 4 questions.') && body(window).includes('Approach reminders could not be written.'), 'the written cards, the count and the warning are shown');
          assert(events.length === 1 && moreTrigger(window) && !button(window.document, 'Generate General Q&A') && window.document.querySelector('[data-testid="general-qa-stats"]').textContent === '4 questions · 2 practised · 1 without an answer', 'general-qa-changed is dispatched and the header becomes the stats line with the menu');
          await openMore(bundle, window);
          await act(bundle, async () => { button(window.document.querySelector('[role="menu"]'), 'Clear all').click(); });
          await act(bundle, async () => { button(window.document.querySelector('[role="alertdialog"]'), 'Clear all').click(); });
          await settle(bundle);
          assert(options(window).length === 0 && !body(window).includes('Wrote 4 questions.') && button(window.document, 'Generate General Q&A'), 'clearing removes the old generation result as well as the cards');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: a cancelled run, a kept reply and failure codes each say the right thing',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        let reply; const generates = [];
        window.electronAPI = { loadGeneralQa: async () => loaded([]), generateGeneralQa: async args => { generates.push(args); return typeof reply === 'function' ? reply() : reply; }, cancelGeneralQa: async () => ({ cancelled: true }) };
        const root = await mountView(bundle, window);
        try {
          const run = async next => { reply = next; await act(bundle, async () => { (button(window.document, 'Generate General Q&A')).click(); }); await settle(bundle); };
          await run({ cancelled: true });
          assert(body(window).includes('Cancelled. Your cards were kept.') && button(window.document, 'Generate General Q&A') && !body(window).includes('Writing your General Q&A'), 'a cancelled run says the cards were kept and can start again');
          await run({ kept: true, written: 0, status: 'ready', cards: CARDS() });
          assert(body(window).includes('General Q&A already has cards, so nothing was written.') && options(window).length === 4, 'a kept reply is explained and shows the cards');
        } finally { await unmount(bundle, root); }
      });
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        let reply;
        window.electronAPI = { loadGeneralQa: async () => loaded([]), generateGeneralQa: async () => reply };
        const root = await mountView(bundle, window);
        try {
          const run = async next => { reply = next; await act(bundle, async () => { button(window.document, 'Generate General Q&A').click(); }); await settle(bundle); return window.document.querySelector('[role="alert"]')?.textContent; };
          assert(await run({ success: false, error: 'internal detail', errorCode: 'CLAUDE_USAGE_LIMIT' }) === 'Claude usage limit reached. Resume after it resets.', 'a usage limit code gets its shared message');
          assert(await run({ success: false, error: 'x', errorCode: 'CLAUDE_TIMEOUT' }) === 'Claude took too long on one step. Resume to try again.', 'a timeout code gets its shared message');
          const unknown = await run({ success: false, error: 'secret path /tmp/x', errorCode: 'SOMETHING_ELSE' });
          assert(unknown === 'General Q&A could not be written. Your cards were kept; try again.' && !body(window).includes('/tmp/x'), 'an unknown code gets the generic line without the raw error');
          reply = () => { throw new Error('boom'); };
          assert(await run(() => { throw new Error('boom'); }) === 'General Q&A could not be written. Your cards were kept; try again.', 'a rejected call gets the generic line');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: a run that ends without cards reads the store again, and a late cancel shows the saved set',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        let stored = []; let loads = 0; let reply;
        window.electronAPI = { loadGeneralQa: async () => { loads += 1; return loaded(stored); }, generateGeneralQa: async () => reply };
        const root = await mountView(bundle, window);
        try {
          const click = async label => { await act(bundle, async () => { button(window.document, label).click(); }); await settle(bundle); };
          // The store changed during the run (another window wrote it); the reply carries no cards.
          stored = CARDS(); reply = { kept: true, written: 0 };
          const before = loads;
          await click('Generate General Q&A');
          assert(loads > before && options(window).length === 4 && body(window).includes('General Q&A already has cards, so nothing was written.'), 'a kept reply without cards is followed by a fresh read');
        } finally { await unmount(bundle, root); }
      });
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        window.electronAPI = { loadGeneralQa: async () => loaded([]), generateGeneralQa: async () => ({ cancelled: true, written: 4, status: 'ready', cards: CARDS() }) };
        const root = await mountView(bundle, window);
        try {
          await act(bundle, async () => { button(window.document, 'Generate General Q&A').click(); }); await settle(bundle);
          assert(body(window).includes('Stopped after 4 new questions were saved.') && !body(window).includes('Your cards were kept') && options(window).length === 4, 'a cancel after the write says the new cards were saved and shows them');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: Write again, offered only for different career data, asks first, then replaces with replace:true; the old cards stay meanwhile',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const pending = deferred(); const generates = [];
        window.electronAPI = { loadGeneralQa: async () => loaded(CARDS(), { careerSnapshotId: SNAP_OLD }), generateGeneralQa: async args => { generates.push(args); return pending.promise; } };
        const root = await mountView(bundle, window);
        try {
          assert(!button(window.document, 'Generate General Q&A') && !button(window.document, 'Write again…') && !button(window.document, 'Clear all'), 'a set with cards has no standing Generate');
          await openMore(bundle, window);
          assert(!button(window.document, 'Write again…') && button(window.document.querySelector('[role="menu"]'), 'Clear all'), 'the menu has Clear all and no Write again');
          await act(bundle, async () => { window.document.querySelector('[role="menu"]').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
          await act(bundle, async () => { button(window.document, 'Write again').click(); });
          const popup = () => window.document.querySelector('[role="alertdialog"]');
          assert(popup().getAttribute('aria-label') === 'Write General Q&A again'.replace('Write', 'Write') && popup().textContent.includes('Write General Q&A again?') && popup().textContent.includes('All 4 questions are replaced, including ones you edited or added.') && popup().textContent.includes('Practice counts stay with questions that come back with the same wording. Your current cards stay until the new set is ready.'), 'the popup states what is replaced');
          await act(bundle, async () => { popup().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
          assert(!popup() && generates.length === 0, 'Escape closes the popup and writes nothing');
          await act(bundle, async () => { button(window.document, 'Write again').click(); });
          await act(bundle, async () => { button(popup(), 'Cancel').click(); });
          assert(!popup() && generates.length === 0, 'Cancel writes nothing');
          await act(bundle, async () => { button(window.document, 'Write again').click(); });
          await act(bundle, async () => { button(popup(), 'Write again').click(); });
          assert(generates.length === 1 && generates[0].replace === true && generates[0].snapshotId === SNAP_NEW, 'confirming sends replace:true');
          assert(options(window).length === 4 && body(window).includes('Writing your General Q&A') && moreTrigger(window).disabled && button(window.document, 'Add card').disabled, 'the current cards stay on screen while the new set is written, with a status line and the actions off');
          await act(bundle, async () => { pending.resolve({ written: 2, cards: CARDS().slice(0, 2), status: 'ready', generatedAt: '2026-12-01T00:00:00.000Z', careerSnapshotId: SNAP_NEW }); });
          await settle(bundle);
          assert(options(window).length === 2 && body(window).includes('Wrote 2 questions.'), 'the new set replaces the old');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: the career choices cover interview data and the section files, and a different snapshot is noted',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const bad = [
          session('s-pending', 'Pending', 3000, SNAP_OWN, ['x.txt'], { interviewHelperCareerCompilation: { status: 'compiling', careerSnapshotId: SNAP_OWN } }),
          session('s-mismatch', 'Mismatch', 4000, SNAP_OWN, ['y.txt'], { interviewHelperCareerCompilation: { status: 'approved', careerSnapshotId: SNAP_OLD } }),
          session('s-typed', 'Typed', 5000, SNAP_OWN, ['z.txt'], { interviewHelperCareerMode: 'node' }),
        ];
        const generates = [];
        window.electronAPI = { loadGeneralQa: async () => loaded(CARDS(), { careerSnapshotId: SNAP_OLD }), generateGeneralQa: async args => { generates.push(args); return { cancelled: true }; } };
        const root = await mountView(bundle, window, { sessions: [...SESSIONS(), ...bad], initialCareer: { snapshotId: SNAP_OWN, filenames: ['my-career.pdf'] } });
        try {
          assert(body(window).includes('written from different career data than the one selected'), 'cards written from another snapshot get a quiet note with its own Write again');
          await openMore(bundle, window);
          await act(bundle, async () => { button(window.document, 'Use other career data…').click(); });
          const labels = [...window.document.querySelectorAll('[role="menu"] button')].map(item => item.textContent);
          assert(labels.join('|') === 'cv.txt, notes.md · from Discord loop|old-cv.pdf · from Acme call|Choose other files…', `only approved, matching import data is offered besides the section files in use, got ${labels.join('|')}`);
          await act(bundle, async () => { button(window.document.querySelector('[role="menu"]'), 'old-cv.pdf · from Acme call').click(); });
          assert(!window.document.querySelector('[role="menu"]') && !body(window).includes('written from different career data'), 'choosing the matching data closes the menu and the note goes');
          await openMore(bundle, window);
          await act(bundle, async () => { button(window.document, 'Use other career data…').click(); });
          await act(bundle, async () => { button(window.document.querySelector('[role="menu"]'), 'cv.txt, notes.md · from Discord loop').click(); });
          await act(bundle, async () => { button(window.document, 'Write again').click(); });
          await act(bundle, async () => { button(window.document.querySelector('[role="alertdialog"]'), 'Write again').click(); });
          assert(generates[0].snapshotId === SNAP_NEW, 'Generate uses the selected snapshot');
        } finally { await unmount(bundle, root); }
      });
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        window.electronAPI = { loadGeneralQa: async () => loaded([]), generateGeneralQa: async () => ({ cancelled: true }) };
        const root = await mountView(bundle, window, { sessions: [] });
        try {
          assert(body(window).includes('Drop your career files') && body(window).includes('Any format; use your original career notes, not application documents.') && button(window.document, 'Choose files…') && button(window.document, 'or write your own cards'), 'with no career data there is one drop zone and a quiet way to write cards');
          assert(!button(window.document, 'Generate General Q&A') && !moreTrigger(window) && !button(window.document, 'Add card') && !window.document.querySelector('[role="listbox"], input[type="search"], [data-testid="general-qa-stats"], select'), 'no Generate, stats, search, list, menu or select before there is career data');
          await act(bundle, async () => { button(window.document, 'or write your own cards').click(); });
          assert(window.document.querySelector('form[aria-label="Add foundation card"]') && !button(window.document, 'or write your own cards'), 'the link opens the Add card form');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: Choose files converts, reads the files for the general-qa node and stores the result as the section career data',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const converts = []; const parses = []; const changes = [];
        window.interviewAppAPI = {
          chooseCareerFiles: async () => ['/docs/cv.pdf', '/docs/notes.md'],
          convertCareerFiles: async args => { converts.push(args); return { success: true, files: [{ name: 'cv.pdf', convertedName: 'cv.txt', filePath: '/tmp/cv.txt', status: 'converted', method: 'document' }, { name: 'notes.md', filePath: '/docs/notes.md', status: 'passthrough' }] }; },
        };
        window.electronAPI = {
          loadGeneralQa: async () => loaded([]), generateGeneralQa: async () => ({ cancelled: true }),
          parseCareerData: async args => { parses.push(args); return { success: true, careerSnapshotId: SNAP_FILES, fingerprint: 'f'.repeat(64) }; },
        };
        const root = await mountView(bundle, window, { sessions: [], onCareerChange: value => changes.push(value) });
        try {
          await act(bundle, async () => { button(window.document, 'Choose files…').click(); });
          await settle(bundle, 6);
          assert(converts.length === 1 && converts[0].nodeId === 'general-qa' && converts[0].filePaths.join() === '/docs/cv.pdf,/docs/notes.md', 'files other than text are converted for the general-qa node');
          assert(parses.length === 1 && parses[0].nodeId === 'general-qa' && parses[0].filePaths.join() === '/tmp/cv.txt,/docs/notes.md' && /^interview-helper:compile:/u.test(parses[0].manualAiRunId), `the converted files are compiled, got ${JSON.stringify(parses[0])}`);
          assert(changes.length === 1 && changes[0].snapshotId === SNAP_FILES && changes[0].filenames.join() === 'cv.pdf,notes.md', 'onGeneralCareerChange gets the snapshot and the file names');
          const chip = window.document.querySelector('[data-testid="general-qa-career-chip"]');
          assert(chip.textContent === 'cv.pdf, notes.md' && chip.title === 'cv.pdf, notes.md · chosen here' && !body(window).includes('Drop your career files') && !button(window.document, 'Choose files…'), 'the new files become the career chip and the drop zone goes');
          assert(button(window.document, 'Generate General Q&A') && !window.document.querySelector('[aria-label="Career file conversion"]'), 'Generate appears right under the chip, and a clean conversion shows no per-file rows');
        } finally { await unmount(bundle, root); }
      });
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const changes = [];
        window.interviewAppAPI = { chooseCareerFiles: async () => ['/docs/cv.txt'] };
        window.electronAPI = { loadGeneralQa: async () => loaded([]), parseCareerData: async () => ({ success: false, error: 'detail' }) };
        const root = await mountView(bundle, window, { sessions: [], onCareerChange: value => changes.push(value) });
        try {
          await act(bundle, async () => { button(window.document, 'Choose files…').click(); });
          await settle(bundle, 6);
          assert(changes.length === 0 && window.document.querySelector('[role="alert"]').textContent === 'The career files could not be read. Choose them again.', 'a failed read stores nothing and says so without the raw error');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: filters and search appear only when they would help, and the Change menu holds just the other choices',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        // Every card unanswered: no filter would narrow anything, so there is no filter row; two cards: no search.
        const unanswered = [card('u1', 'First question?', { status: 'needs-prep', practiced: 0 }), card('u2', 'Second question?', { status: 'needs-prep', practiced: 0 })];
        window.electronAPI = { loadGeneralQa: async () => loaded(unanswered) };
        const root = await mountView(bundle, window, { sessions: [SESSIONS()[1]] });
        try {
          assert(options(window).length === 2 && !window.document.querySelector('[aria-label="Filter questions"]') && !window.document.querySelector('input[aria-label="Search questions"]'), 'a filter that would not narrow the list is not drawn, nor is search for a short list');
          assert(window.document.querySelector('[data-testid="general-qa-stats"]').textContent === '2 questions · 2 without an answer', 'the stats line leaves out zero parts');
          await openMore(bundle, window);
          await act(bundle, async () => { button(window.document, 'Use other career data…').click(); });
          assert([...window.document.querySelectorAll('[role="menu"] button')].map(item => item.textContent).join('|') === 'Choose other files…', 'with one choice the menu holds just Choose other files…');
        } finally { await unmount(bundle, root); }
      });
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        window.electronAPI = { loadGeneralQa: async () => loaded(BIG()) };
        const root = await mountView(bundle, window);
        try {
          assert(window.document.querySelector('input[aria-label="Search questions"]') && button(window.document, 'Add card'), 'eight cards earn a search box, and Add card sits beside it');
          assert([...window.document.querySelectorAll('[aria-label="Filter questions"] button')].map(item => item.textContent).join('|') === 'All 8|No answer yet 1|Honest gap 1|Not practised 2', 'chips carry counts');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: dropping files works on the whole page once career data exists, and only failed or machine-read files get a conversion row',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const converts = []; const parses = [];
        window.interviewAppAPI = { convertCareerFiles: async args => { converts.push(args); return { success: true, files: [{ name: 'scan.pdf', convertedName: 'scan.txt', filePath: '/tmp/scan.txt', status: 'converted', method: 'machine_extracted', token: 't'.repeat(32) }, { name: 'bad.xyz', status: 'refused', reason: 'unsupported type' }] }; } };
        window.electronAPI = { loadGeneralQa: async () => loaded(), getPathForFile: file => `/orig/${file.name}`, parseCareerData: async args => { parses.push(args); return { success: true, careerSnapshotId: SNAP_FILES, fingerprint: 'f'.repeat(64) }; }, completeNonApiAiRun: async () => ({}) };
        const root = await mountView(bundle, window);
        try {
          const target = window.document.querySelector('[data-testid="general-qa-view"]');
          assert(!body(window).includes('Drop your career files') && !body(window).includes('or drop files here'), 'no standing drop invitation once career data exists');
          const over = new window.Event('dragover', { bubbles: true, cancelable: true });
          Object.defineProperty(over, 'dataTransfer', { value: { types: ['Files'] } });
          await act(bundle, async () => { target.dispatchEvent(over); });
          assert(body(window).includes('Drop to use these career files'), 'dragging files over the page shows the overlay');
          const drop = new window.Event('drop', { bubbles: true, cancelable: true });
          Object.defineProperty(drop, 'dataTransfer', { value: { files: [{ name: 'scan.pdf' }, { name: 'bad.xyz' }] } });
          await act(bundle, async () => { target.dispatchEvent(drop); });
          await settle(bundle, 6);
          assert(!body(window).includes('Drop to use these career files'), 'the overlay goes after the drop');
          assert(converts.length === 1 && converts[0].filePaths.join() === '/orig/scan.pdf,/orig/bad.xyz' && parses.length === 1 && parses[0].filePaths.join() === '/tmp/scan.txt', 'the drop converts and imports like Choose files');
          const rows = [...window.document.querySelectorAll('[aria-label="Career file conversion"] li')];
          assert(rows.length === 2 && rows[0].textContent.includes('scan.pdf') && rows[0].textContent.includes('machine-extracted') && rows[1].textContent.includes('not converted: unsupported type'), 'a machine-read file and a failed file each get a row');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: the page reloads when an interview changes General Q&A and stays mounted but hidden when not shown',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        let current = loaded(); let loads = 0; let notify;
        window.interviewAppAPI = { onInterviewQaChanged: callback => { notify = callback; return () => { notify = null; }; } };
        window.electronAPI = { loadGeneralQa: async () => { loads += 1; return current; } };
        const root = await mountView(bundle, window, { visible: false });
        try {
          const section = window.document.querySelector('[data-testid="general-qa-view"]');
          assert(section.hidden && loads >= 1 && options(window).length === 4, 'a hidden page is still mounted and loaded');
          current = loaded(CARDS().slice(0, 1));
          await act(bundle, async () => { notify({ scope: 'foundation' }); });
          await settle(bundle);
          assert(options(window).length === 1, 'interview-app:qa-changed reloads the set');
          current = loaded(CARDS().slice(0, 2));
          await act(bundle, async () => { window.dispatchEvent(new window.Event('focus')); });
          await settle(bundle);
          assert(options(window).length === 2, 'focus reloads the set');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: the app shell pins General Q&A above the interviews, selects it on a first launch and keeps it mounted',
    async run() {
      await withBundle(APP_PROBE, async (bundle, window) => {
        const saved = [];
        let state = { version: 1, sessions: [], selectedId: null, appliedJobsFolder: null, generalCareer: null };
        window.interviewAppAPI = { loadState: async () => state, saveState: async next => { saved.push(next); return true; } };
        window.electronAPI = { loadGeneralQa: async () => loaded([]) };
        const root = bundle.module.createRoot(window.document.getElementById('root'));
        try {
          await act(bundle, async () => { root.render(bundle.module.React.createElement(bundle.module.App)); });
          await settle(bundle, 6);
          const general = () => [...window.document.querySelectorAll('aside button')].find(item => item.textContent === 'General Q&A');
          assert(general() && general().getAttribute('aria-current') === 'page', 'with no interviews General Q&A is selected');
          assert(!body(window).includes('Create an interview to get started'), 'the empty-state hint is not shown while General is selected');
          assert(!window.document.querySelector('[data-testid="general-qa-view"]').hidden, 'the General page is visible');
          assert(window.document.querySelector('aside').textContent.includes('Interviews') && general().compareDocumentPosition(window.document.querySelector('[role="listbox"][aria-label="Interviews"]')) & 4, 'General Q&A sits above the interview list');
          await act(bundle, async () => { button(window.document, 'New interview').click(); });
          await settle(bundle);
          assert(general().getAttribute('aria-current') === null && window.document.querySelector('[data-testid="general-qa-view"]').hidden, 'a new interview takes the selection, and General stays mounted but hidden');
          assert(window.document.querySelector('[role="option"][aria-selected="true"]'), 'the interview row is selected');
          await act(bundle, async () => { general().click(); });
          assert(general().getAttribute('aria-current') === 'page' && !window.document.querySelector('[role="option"][aria-selected="true"]') && saved.at(-1).selectedId === 'general-qa', 'clicking General Q&A selects it and saves the choice');
          assert(saved.at(-1).generalCareer === null, 'generalCareer is part of the saved state');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: the interview panel Open button selects General Q&A in the app shell and a saved general selection is kept',
    async run() {
      await withBundle(APP_PROBE, async (bundle, window) => {
        const saved = [];
        const state = { version: 1, sessions: SESSIONS(), selectedId: 's-new', appliedJobsFolder: null, generalCareer: { snapshotId: SNAP_OWN, filenames: ['my-career.pdf'] } };
        window.interviewAppAPI = { loadState: async () => state, saveState: async next => { saved.push(next); return true; } };
        window.electronAPI = {
          loadGeneralQa: async () => loaded(), loadInterviewQa: async () => ({ company: { status: 'missing', company: '', cards: [], topics: [], foundationLinks: [] } }),
          loadInterviewHelperCareerSnapshot: async () => ({ snapshot: null }),
        };
        const root = bundle.module.createRoot(window.document.getElementById('root'));
        try {
          await act(bundle, async () => { root.render(bundle.module.React.createElement(bundle.module.App)); });
          await settle(bundle, 8);
          const general = [...window.document.querySelectorAll('aside button')].find(item => item.textContent === 'General Q&A');
          // The interview panel only draws its General line once the interview has a job to prepare for.
          const line = window.document.querySelector('[data-testid="general-qa-line"]');
          assert(!line || line.textContent.startsWith('General Q&A · 4 questions'), 'a General line, when the panel shows one, counts the questions');
          assert(general.getAttribute('aria-current') === null && window.document.querySelector('[data-testid="general-qa-view"]').hidden, 'the interview is on screen, General is mounted but hidden');
          await act(bundle, async () => { if (line) button(line, 'Open').click(); else general.click(); });
          assert(general.getAttribute('aria-current') === 'page' && !window.document.querySelector('[data-testid="general-qa-view"]').hidden, 'General Q&A is shown');
          assert(body(window).includes('written from different career data than the one selected'), 'the saved section career data is the selected choice, so cards written from the interview data are flagged');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: a hand-added card reads "added by you", while an edited generated card still reads "edited by you"',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const cards = [card('a1', 'Mine?', { origin: 'user', author: 'user' }), card('a2', 'Edited one?', { author: 'user' }), card('a3', 'Plain?')];
        window.electronAPI = { loadGeneralQa: async () => loaded(cards) };
        const root = await mountView(bundle, window);
        try {
          const text = options(window).map(item => item.textContent);
          assert(text[0].includes('added by you') && !text[0].includes('edited by you'), `a hand-added row says added, got ${text[0]}`);
          assert(text[1].includes('edited by you') && !text[1].includes('added by you'), `an edited row says edited, got ${text[1]}`);
          assert(!text[2].includes('by you'), 'a generated, untouched row has neither');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: a card with no answer offers Write answer and one with an answer offers Regenerate answer',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        window.electronAPI = { loadGeneralQa: async () => loaded(BIG()) };
        const root = await mountView(bundle, window);
        try {
          assert(button(detail(window), 'Regenerate answer') && !button(detail(window), 'Write answer'), 'a card with an answer regenerates');
          await act(bundle, async () => { options(window)[1].click(); });
          const write = button(detail(window), 'Write answer');
          assert(write && write.title === 'Writes an answer for this question only.' && !button(detail(window), 'Regenerate answer'), 'a card without an answer offers Write answer');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: a rewrite that hides the shown card clears the filter and keeps it shown; otherwise the view is left alone',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        let current = [...BIG(), card('g9', 'Another empty one?', { answer: '', status: 'needs-prep' })];
        let gate = null;
        window.electronAPI = {
          loadGeneralQa: async () => loaded(current),
          rewriteGeneralQaAnswer: async args => {
            if (gate) await gate.promise;
            current = current.map(item => item.id === args.cardId ? { ...item, answer: 'Fresh answer.', status: 'ready' } : item);
            return loaded(current);
          },
        };
        const root = await mountView(bundle, window);
        const pressed = label => [...window.document.querySelectorAll('[aria-label="Filter questions"] button')].find(item => item.textContent.startsWith(label))?.getAttribute('aria-pressed');
        try {
          await act(bundle, async () => { button(window.document, 'No answer yet 2').click(); });
          assert(options(window).length === 2 && pressed('No answer yet') === 'true', 'the filter shows the two empty cards');
          // The person moves to another row while the rewrite runs: their view is left alone.
          gate = deferred();
          await act(bundle, async () => { button(detail(window), 'Write answer').click(); });
          await act(bundle, async () => { options(window)[1].click(); });
          await act(bundle, async () => { gate.resolve(); });
          await settle(bundle);
          assert(pressed('No answer yet') === 'true' && options(window).length === 1 && detail(window).querySelector('h3').textContent === 'Another empty one?', 'a different selection keeps the filter and the person\'s card');
          // Now the shown card is the one rewritten, and it no longer passes the filter.
          current = [...BIG(), card('g9', 'Another empty one?', { answer: '', status: 'needs-prep' })];
          current[1] = { ...current[1], answer: '', status: 'needs-prep' };
          await act(bundle, async () => { window.dispatchEvent(new window.CustomEvent('general-qa-changed')); });
          await settle(bundle);
          gate = null;
          assert(detail(window).querySelector('h3').textContent === 'Another empty one?', 'the shown card is still g9');
          await act(bundle, async () => { button(detail(window), 'Write answer').click(); });
          await settle(bundle);
          assert(pressed('All') === 'true' && options(window).length === 9, `the filter is cleared, got ${options(window).length}`);
          assert(detail(window).querySelector('h3').textContent === 'Another empty one?' && detail(window).textContent.includes('Fresh answer.'), 'the rewritten card stays shown');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: a rewrite that leaves the card visible keeps the filter and the search',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        let current = BIG();
        window.electronAPI = {
          loadGeneralQa: async () => loaded(current),
          rewriteGeneralQaAnswer: async args => { current = current.map(item => item.id === args.cardId ? { ...item, answer: 'Project text.', status: 'ready' } : item); return loaded(current); },
        };
        const root = await mountView(bundle, window);
        try {
          await act(bundle, async () => { button(window.document, 'Not practised 2').click(); });
          await act(bundle, async () => { setValue(window, window.document.querySelector('input[aria-label="Search questions"]'), 'project'); });
          assert(options(window).length === 1 && detail(window).querySelector('h3').textContent === 'Describe a project you led.', 'the filter and search leave g3');
          await act(bundle, async () => { button(detail(window), 'Regenerate answer').click(); });
          await settle(bundle);
          assert(window.document.querySelector('input[aria-label="Search questions"]').value === 'project' && options(window).length === 1 && detail(window).textContent.includes('Project text.'), 'the search and the shown card are unchanged');
          assert([...window.document.querySelectorAll('[aria-label="Filter questions"] button')].find(item => item.textContent.startsWith('Not practised')).getAttribute('aria-pressed') === 'true', 'the filter is unchanged');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: dragging a row or Alt with an arrow moves the question and keeps the shown card',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        let current = CARDS();
        const moves = [];
        window.electronAPI = {
          loadGeneralQa: async () => loaded(current),
          moveGeneralQaCard: async args => {
            moves.push(args);
            const moved = current.find(item => item.id === args.cardId);
            const rest = current.filter(item => item !== moved);
            rest.splice(rest.findIndex(item => item.id === args.targetId) + (args.after ? 1 : 0), 0, moved);
            current = rest;
            return loaded(current);
          },
        };
        const root = await mountView(bundle, window);
        const ids = () => options(window).map(item => item.id.replace('general-qa-option-', ''));
        const data = new Map();
        const dataTransfer = { get types() { return [...data.keys()]; }, setData: (type, value) => data.set(type, value), getData: type => data.get(type) || '' };
        const drag = async (element, type, clientY = 0) => {
          const event = new window.Event(type, { bubbles: true, cancelable: true });
          Object.defineProperties(event, { dataTransfer: { value: dataTransfer }, clientY: { value: clientY } });
          await act(bundle, async () => { element.dispatchEvent(event); });
        };
        try {
          await drag(options(window)[0], 'dragstart');
          // jsdom rows have no size, so any point below the top counts as the lower half.
          await drag(options(window)[2], 'dragover', 5);
          await drag(options(window)[2], 'drop', 5);
          await settle(bundle);
          assert(JSON.stringify(moves[0]) === JSON.stringify({ cardId: 'g1', targetId: 'g3', after: true }), `the drop asks for the move, got ${JSON.stringify(moves[0])}`);
          assert(ids().join() === 'g2,g3,g1,g4', `the list shows the new order, got ${ids()}`);
          assert(detail(window).querySelector('h3').textContent === 'Tell me about yourself.', 'the shown card is unchanged');
          const list = window.document.querySelector('[role="listbox"]');
          await act(bundle, async () => { list.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true })); });
          await settle(bundle);
          assert(ids().join() === 'g2,g1,g3,g4', `Alt+Up moves the shown card, got ${ids()}`);
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: an autosave never loses text typed around it: switching cards mid-save, or editing during a Regenerate',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const [first, second] = CARDS().filter(item => item.answer);
        let cards = [first, second];
        const saves = []; const gates = [];
        const rewrite = deferred();
        const reply = () => ({ status: 'ready', cards });
        window.electronAPI = {
          loadGeneralQa: async () => loaded(cards),
          saveGeneralQaCard: async ({ card: sent }) => {
            saves.push([sent.id, sent.answer]);
            const gate = deferred(); gates.push(gate); await gate.promise;
            cards = cards.map(item => item.id === sent.id ? { ...item, answer: sent.answer } : item);
            return reply();
          },
          rewriteGeneralQaAnswer: async ({ cardId }) => { await rewrite.promise; cards = cards.map(item => item.id === cardId ? { ...item, answer: 'Regenerated.' } : item); return reply(); },
        };
        const root = await mountView(bundle, window);
        try {
          const box = () => detail(window).querySelector('textarea');
          const type = value => act(bundle, async () => { setValue(window, box(), value); });
          const blur = () => act(bundle, async () => { box().dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })); });
          await type('one'); await blur();
          await type('one two');
          // Switching cards while the first save is under way.
          await act(bundle, async () => { options(window)[1].click(); });
          await act(bundle, async () => { gates[0].resolve(); });
          await settle(bundle);
          assert(saves.length === 2 && saves[1][1] === 'one two', `the newer text is saved after the save under way, got ${JSON.stringify(saves)}`);
          await act(bundle, async () => { gates[1].resolve(); });
          await settle(bundle);
          // Editing another card while this one is regenerated.
          await act(bundle, async () => { button(detail(window), 'Regenerate answer').click(); });
          await settle(bundle);
          await act(bundle, async () => { options(window)[0].click(); });
          await type('typed during the rewrite'); await blur();
          await settle(bundle);
          assert(saves.length === 2 && !detail(window).querySelector('[role="alert"]'), 'the save waits for the rewrite instead of failing');
          await act(bundle, async () => { rewrite.resolve(); });
          await settle(bundle);
          assert(saves.length === 3 && saves[2][0] === first.id && saves[2][1] === 'typed during the rewrite', `the waiting edit is saved, got ${JSON.stringify(saves)}`);
          await act(bundle, async () => { gates[2].resolve(); });
          await settle(bundle);
          assert(box().value === 'typed during the rewrite' && detail(window).textContent.includes('Saved'), 'the edit is shown as saved');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: Regenerate does not replace text that could not be saved',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const rewrites = [];
        window.electronAPI = {
          loadGeneralQa: async () => loaded(),
          saveGeneralQaCard: async () => ({ success: false, error: 'This answer is too long.' }),
          rewriteGeneralQaAnswer: async args => { rewrites.push(args); return loaded(CARDS().map(item => ({ ...item, answer: 'Regenerated.' }))); },
        };
        const root = await mountView(bundle, window);
        try {
          await act(bundle, async () => { setValue(window, detail(window).querySelector('textarea'), 'my own words'); });
          await act(bundle, async () => { button(detail(window), 'Regenerate answer').click(); });
          await settle(bundle);
          assert(!rewrites.length && detail(window).querySelector('textarea').value === 'my own words' && !detail(window).querySelector('textarea').disabled, 'the text stays and no new answer is asked for');
          assert(detail(window).querySelector('[role="alert"]').textContent.includes('This answer is too long.'), 'the reason is shown');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: after key points come back unchanged, a later save still keeps the line being typed',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const original = card('g1', 'Tell me about yourself.', { answer: 'I build integrations.', cues: '- build integrations' });
        window.electronAPI = {
          loadGeneralQa: async () => loaded([original]),
          makeGeneralQaKeyPoints: async () => loaded([original]),
          saveGeneralQaCard: async ({ card: sent }) => loaded([{ ...original, cues: sent.keyPoints.split('\n').map(line => line.replace(/^\s*[-•*]\s*/u, '').trim()).filter(Boolean).map(line => `- ${line}`).join('\n') }]),
        };
        const root = await mountView(bundle, window);
        try {
          await act(bundle, async () => { button(detail(window), 'Regenerate key points').click(); });
          await settle(bundle);
          const points = () => detail(window).querySelector('textarea[aria-label="Key points"]');
          await act(bundle, async () => { setValue(window, points(), '• build integrations\n• '); });
          await act(bundle, async () => { setValue(window, points(), '• build integrations\n• run ETL\n• '); });
          await act(bundle, async () => { points().dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })); });
          await settle(bundle);
          assert(points().value === '• build integrations\n• run ETL\n• ', `the empty point being typed stays, got ${JSON.stringify(points().value)}`);
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: text typed just before career files are read is saved once editing is back',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const saves = []; const convert = deferred();
        window.interviewAppAPI = { convertCareerFiles: () => convert.promise };
        window.electronAPI = {
          loadGeneralQa: async () => loaded(),
          saveGeneralQaCard: async ({ card: sent }) => { saves.push(sent.answer); return loaded(CARDS().map(item => item.id === sent.id ? { ...item, answer: sent.answer } : item)); },
        };
        const root = await mountView(bundle, window);
        try {
          await act(bundle, async () => { setValue(window, detail(window).querySelector('textarea'), 'typed then dropped'); });
          const drop = new window.Event('drop', { bubbles: true, cancelable: true });
          Object.defineProperty(drop, 'dataTransfer', { value: { files: [{ name: 'scan.pdf', path: '/tmp/scan.pdf' }], types: ['Files'] } });
          await act(bundle, async () => { window.document.querySelector('[data-testid="general-qa-view"]').dispatchEvent(drop); });
          assert(detail(window).querySelector('textarea').disabled, 'the card is read only while the files are read');
          await act(bundle, () => new Promise(resolve => setTimeout(resolve, 700)));
          assert(!saves.length, 'nothing is saved while read only');
          await act(bundle, async () => { convert.resolve({ success: false }); });
          await settle(bundle);
          assert(JSON.stringify(saves) === '["typed then dropped"]', `the edit is saved afterwards, got ${JSON.stringify(saves)}`);
        } finally { delete window.interviewAppAPI; await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: a change announced while a Regenerate runs is read once it ends, not dropped',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        let loads = 0; let announce = null; const rewrite = deferred();
        window.interviewAppAPI = { onInterviewQaChanged: listener => { announce = listener; return () => {}; } };
        window.electronAPI = {
          loadGeneralQa: async () => { loads += 1; return loaded(); },
          rewriteGeneralQaAnswer: async () => { await rewrite.promise; return loaded(); },
        };
        const root = await mountView(bundle, window);
        try {
          await act(bundle, async () => { button(detail(window), 'Regenerate answer').click(); });
          await settle(bundle);
          const before = loads;
          await act(bundle, async () => { announce(); });
          assert(loads === before, 'nothing is read while the change is under way');
          await act(bundle, async () => { rewrite.resolve(); });
          await settle(bundle);
          assert(loads === before + 1, `the list is read once afterwards, got ${loads - before}`);
        } finally { delete window.interviewAppAPI; await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: Practise from memory goes over new answers first, then opens the interview; its errors stay on screen',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const plan = id => ({ cardId: id, question: `Question ${id}`, answer: `Answer ${id}`, parts: [{ text: 'a', cue: `cue ${id}` }] });
        const started = [];
        const opened = [];
        const asked = [];
        let reply = { phase: 'error', error: { message: 'The microphone is not available.' } };
        let turns = [{ cardId: 'g1', prepare: 'read' }, { cardId: 'g3', prepare: null }, { cardId: 'g4', prepare: 'cues' }];
        window.electronAPI = {
          loadGeneralQa: async () => loaded(), recallSession: async () => ({ turns, due: 1, fresh: 2, ready: 1, total: 3, lastCallId: 'call-9' }),
          recallItem: async ({ cardId }) => { asked.push(cardId); return plan(cardId); },
          startRecallCall: async args => { started.push(args); return reply; }, openPracticeReplay: async args => { opened.push(args); return { callId: args.callId }; },
        };
        const root = await mountView(bundle, window);
        const dialog = () => window.document.querySelector('[role="alertdialog"][aria-label="Practise from memory"]');
        try {
          assert(window.document.querySelector('[data-testid="recall-line"]').textContent === '1 to review · 2 to learn · 1 of 3 ready for a mock interview', 'the line says what is next');
          await act(bundle, async () => { button(window.document, 'Last feedback').click(); });
          assert(JSON.stringify(opened) === '[{"nodeId":"general-qa-recall","callId":"call-9"}]', `last feedback opens that call, got ${JSON.stringify(opened)}`);
          await act(bundle, async () => { button(window.document, 'Practise from memory').click(); });
          await settle(bundle);
          assert(asked.join() === 'g1,g3,g4', 'every answer is made ready at once');
          assert(dialog().textContent.includes('1 of 2') && dialog().textContent.includes('Answer g1') && started.length === 0, 'the new answer is shown first');
          await act(bundle, async () => { button(dialog(), 'Next').click(); });
          assert(dialog().textContent.includes('cue g4') && !dialog().textContent.includes('Answer g4'), 'a mostly missed answer shows its cues only');
          await act(bundle, async () => { button(dialog(), 'Show the answer').click(); });
          assert(dialog().textContent.includes('Answer g4'), 'the answer can be shown');
          await act(bundle, async () => { button(dialog(), 'Start interview').click(); });
          await settle(bundle);
          assert(JSON.stringify(started) === '[{"cardIds":["g1","g3","g4"]}]', 'the interview asks all three');
          assert(dialog().querySelector('[role="alert"]').textContent === 'The microphone is not available.', 'a failed start says why');
          await act(bundle, async () => { button(dialog(), 'Close').click(); });
          turns = [{ cardId: 'g3', prepare: null }];
          reply = { phase: 'ringing' };
          await act(bundle, async () => { button(window.document, 'Practise from memory').click(); });
          await settle(bundle);
          assert(started.length === 2 && started[1].cardIds.join() === 'g3' && !dialog(), 'with nothing to go over the interview opens straight away');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: Practise from memory is not offered without a written answer',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        window.electronAPI = { loadGeneralQa: async () => loaded(), recallSession: async () => ({ turns: [], due: 0, fresh: 0, ready: 0, total: 0, lastCallId: null }) };
        const root = await mountView(bundle, window);
        try {
          assert(!button(window.document, 'Practise from memory') && !window.document.querySelector('[data-testid="recall-line"]'), 'nothing is offered');
          await unmount(bundle, root);
          window.electronAPI.recallSession = async () => ({ success: false, error: 'Your recall practice progress file is damaged.' });
          const again = await mountView(bundle, window);
          assert([...window.document.querySelectorAll('[role="alert"]')].some(item => item.textContent.includes('progress file is damaged')), 'progress that cannot be read is reported');
          await unmount(bundle, again);
        } finally { delete window.electronAPI; }
      });
    },
  },
];
