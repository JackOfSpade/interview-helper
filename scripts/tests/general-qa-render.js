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

const card = (id, question, extra = {}) => ({ id, scope: 'foundation', question, variants: [], headline: `${question} headline`, bullets: [{ text: `${id} bullet` }], example: `${id} example`, extensions: [], approach: [], origin: 'catalog', source: null, author: 'generated', status: 'ready', thinEvidence: false, practiced: 0, ...extra });
const CARDS = () => [
  card('g1', 'Tell me about yourself.', { practiced: 3, variants: ['Walk me through your résumé.'] }),
  card('g2', 'What is your biggest weakness?', { headline: '', bullets: [], example: '', status: 'needs-prep' }),
  card('g3', 'Describe a project you led.', { gap: true, author: 'user' }),
  card('g4', 'Why are you leaving?', { practiced: 1 }),
];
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
          assert(body(window).includes('Questions asked at nearly every interview, written from your career data. One set, used by every interview and practice call.'), 'the one-line description is shown');
          assert(window.document.querySelector('[data-testid="general-qa-stats"]').textContent === '4 questions2 practised1 without an answer', `stats, got ${window.document.querySelector('[data-testid="general-qa-stats"]').textContent}`);
          assert(options(window).length === 4 && options(window)[0].getAttribute('aria-selected') === 'true', 'every card is a row and the first is selected');
          assert(options(window)[0].textContent.includes('Tell me about yourself.') && options(window)[0].querySelector('[data-practised]').getAttribute('data-practised') === '3', 'a row shows the question and its practised badge');
          assert(options(window)[1].textContent.includes('no answer') && options(window)[2].textContent.includes('honest gap') && options(window)[2].textContent.includes('edited by you'), 'rows carry the small markers');
          const open = detail(window);
          assert(open.querySelector('h3').textContent === 'Tell me about yourself.' && open.textContent.includes('Tell me about yourself. headline') && open.textContent.includes('g1 example') && open.textContent.includes('Question variants (1)'), 'the detail shows the selected card in full');
          assert(button(open, 'Edit') && button(open, 'Delete'), 'the detail offers Edit and Delete');
          await act(bundle, async () => { options(window)[1].click(); });
          assert(detail(window).querySelector('h3').textContent === 'What is your biggest weakness?' && detail(window).textContent.includes('No prepared answer yet. Write your own answer here.'), 'clicking a row selects it');
        } finally { await unmount(bundle, root); }
      });
    },
  },
  {
    name: 'general qa render: search and filter chips narrow the list, and the arrow keys move the selection',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        window.electronAPI = { loadGeneralQa: async () => loaded() };
        const root = await mountView(bundle, window);
        try {
          const search = window.document.querySelector('input[aria-label="Search questions"]');
          await act(bundle, async () => { setValue(window, search, 'WEAK'); });
          assert(options(window).length === 1 && options(window)[0].textContent.includes('biggest weakness'), 'search is case-insensitive over the question');
          await act(bundle, async () => { setValue(window, search, 'résumé'); });
          assert(options(window).length === 1 && options(window)[0].textContent.includes('Tell me about yourself'), 'search also reads variants');
          await act(bundle, async () => { setValue(window, search, 'zzz'); });
          assert(options(window).length === 0 && body(window).includes('No question matches.'), 'no match is explained');
          await act(bundle, async () => { setValue(window, search, ''); });
          const chip = label => button(window.document, label);
          await act(bundle, async () => { chip('No answer yet').click(); });
          assert(chip('No answer yet').getAttribute('aria-pressed') === 'true' && options(window).map(item => item.textContent).join('|').includes('weakness') && options(window).length === 1, 'No answer yet keeps the unanswered cards');
          await act(bundle, async () => { chip('Honest gap').click(); });
          assert(options(window).length === 1 && options(window)[0].textContent.includes('Describe a project'), 'Honest gap keeps the gap cards');
          await act(bundle, async () => { chip('Not practised').click(); });
          assert(options(window).length === 2, 'Not practised keeps the cards no call asked');
          await act(bundle, async () => { chip('All').click(); });
          const list = window.document.querySelector('[role="listbox"]');
          const press = key => act(bundle, async () => { list.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
          const selectedQuestion = () => options(window).find(item => item.getAttribute('aria-selected') === 'true').textContent;
          await press('ArrowDown'); await press('ArrowDown');
          assert(selectedQuestion().includes('Describe a project') && detail(window).querySelector('h3').textContent === 'Describe a project you led.', 'ArrowDown moves the selection and the detail follows');
          assert(list.getAttribute('aria-activedescendant') === 'general-qa-option-g3' && list.tabIndex === 0, 'the list is focusable and names its active row');
          await press('ArrowUp');
          assert(selectedQuestion().includes('biggest weakness'), 'ArrowUp moves back');
          await press('End'); assert(selectedQuestion().includes('Why are you leaving'), 'End goes to the last row');
          await press('ArrowDown'); assert(selectedQuestion().includes('Why are you leaving'), 'the selection stops at the end');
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
          loadGeneralQa: async () => loaded(),
          saveGeneralQaCard: async args => { calls.push(['save', args]); if (failSave) { failSave = false; return { success: false, error: 'Disk full.' }; } return { status: 'partial', cards: CARDS().map(item => item.id === args.card.id ? { ...args.card, practiced: undefined } : item) }; },
          addGeneralQaCard: async args => { calls.push(['add', args]); return { status: 'partial', cards: [...CARDS(), { ...args.card, id: 'g9', origin: 'user' }] }; },
          deleteGeneralQaCard: async args => { calls.push(['delete', args]); return { status: 'partial', cards: CARDS().filter(item => item.id !== args.cardId) }; },
          clearGeneralQaCards: async args => { calls.push(['clear', args]); return { status: 'missing', cards: [] }; },
        };
        const events = []; window.addEventListener('general-qa-changed', () => events.push(1));
        const root = await mountView(bundle, window);
        try {
          await act(bundle, async () => { button(detail(window), 'Edit').click(); });
          const form = detail(window).querySelector('form');
          assert(form.textContent.includes('General edits apply to every interview.'), 'the edit form warns the set is shared');
          const headline = [...form.querySelectorAll('label')].find(item => item.textContent.startsWith('Headline')).querySelector('textarea');
          await act(bundle, async () => { setValue(window, headline, 'New headline'); });
          await act(bundle, async () => { button(form, 'Save').click(); });
          await settle(bundle);
          assert(calls.length === 1 && calls[0][0] === 'save' && JSON.stringify(Object.keys(calls[0][1])) === '["card"]' && calls[0][1].card.id === 'g1' && calls[0][1].card.headline === 'New headline' && calls[0][1].card.scope === 'foundation', `save carries only the card, got ${JSON.stringify(calls[0])}`);
          assert(detail(window).querySelector('form [role="alert"]').textContent === 'Disk full. Your text has been kept.' && headline.value === 'New headline', 'a failed save shows the reason and keeps the text');
          await act(bundle, async () => { button(form, 'Save').click(); });
          await settle(bundle);
          assert(!detail(window).querySelector('form') && detail(window).textContent.includes('New headline') && detail(window).querySelector('[data-practised]').getAttribute('data-practised') === '3', 'a saved edit shows and keeps the practised count');
          assert(events.length === 1, 'a change tells the interview panels through general-qa-changed');

          // A search that the new card will not match is active when it is added.
          await act(bundle, async () => { setValue(window, window.document.querySelector('input[aria-label="Search questions"]'), 'weakness'); });
          await act(bundle, async () => { button(window.document, 'Add card').click(); });
          const addForm = window.document.querySelector('form[aria-label="Add foundation card"]');
          assert(addForm && options(window).every(item => item.getAttribute('aria-selected') !== 'true'), 'Add card opens the form in the detail pane');
          await act(bundle, async () => { setValue(window, addForm.querySelector('input'), 'What motivates you?'); });
          await act(bundle, async () => { button(addForm, 'Save').click(); });
          await settle(bundle);
          assert(calls[2][0] === 'add' && calls[2][1].card.question === 'What motivates you?' && !calls[2][1].card.id, 'Add sends the card without an id');
          assert(detail(window).querySelector('h3').textContent === 'What motivates you?' && options(window).length === 5, 'the new card is listed and selected');
          assert(window.document.querySelector('input[aria-label="Search questions"]').value === '', 'adding a card clears the search so the new card is not hidden');

          await act(bundle, async () => { options(window)[1].click(); });
          await act(bundle, async () => { button(detail(window), 'Delete').click(); });
          assert(calls.length === 3, 'Delete asks first');
          await act(bundle, async () => { button(detail(window), 'Confirm delete').click(); });
          await settle(bundle);
          assert(calls[3][0] === 'delete' && JSON.stringify(calls[3][1]) === '{"cardId":"g2"}', 'delete carries only the card id');
          assert(options(window).length === 3 && !body(window).includes('biggest weakness') && detail(window).querySelector('h3'), 'the deleted card is gone and another is selected');

          const clear = [...window.document.querySelectorAll('button')].find(item => item.textContent === 'Clear all');
          await act(bundle, async () => { clear.click(); });
          const popup = window.document.querySelector('[role="alertdialog"]');
          assert(popup.getAttribute('aria-label') === 'Clear all General Q&A' && popup.textContent.includes('General Q&A is shared, so the cards go from every interview. Generate writes it again.') && calls.length === 4, 'Clear all asks and names the consequence');
          await act(bundle, async () => { button(popup, 'Clear all').click(); });
          await settle(bundle);
          assert(calls[4][0] === 'clear' && JSON.stringify(calls[4][1]) === '{}' && options(window).length === 0, 'clear sends no arguments and empties the list');
          assert(body(window).includes('Your General Q&A starts here') && body(window).includes('Add a card'), 'the empty set shows a friendly empty state');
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
          cancelGeneralQa: async args => { cancels.push(args); return { cancelled: true }; },
        };
        const events = []; window.addEventListener('general-qa-changed', () => events.push(1));
        const root = await mountView(bundle, window);
        try {
          const select = window.document.querySelector('select[aria-label], #general-qa-career');
          assert(select && window.document.querySelector('label[for="general-qa-career"]').textContent.startsWith('Career data'), 'the career data select is labelled');
          assert([...select.options].map(item => item.textContent).join('|') === 'cv.txt, notes.md · from Discord loop|old-cv.pdf · from Acme call' && select.value === SNAP_NEW, `choices are labelled and default to the newest interview, got ${[...select.options].map(item => item.textContent).join('|')}`);
          assert(!button(window.document, 'Write again…') && body(window).includes('0 questions'), 'an empty set offers Generate, not Write again');
          await act(bundle, async () => { button(window.document, 'Generate General Q&A').click(); });
          assert(generates.length === 1 && JSON.stringify(Object.keys(generates[0]).sort()) === '["replace","runId","snapshotId"]' && generates[0].snapshotId === SNAP_NEW && generates[0].replace === false, `Generate sends the snapshot and replace:false, got ${JSON.stringify(generates[0])}`);
          assert(/^interview-general-[A-Za-z0-9_-]{1,46}$/u.test(generates[0].runId) && generates[0].runId.length <= 64, 'the run id follows the grammar');
          const runId = generates[0].runId;
          assert(button(window.document, 'Generating…').disabled && body(window).includes('Writing your General Q&A. This takes a few minutes.'), 'the button and a status line show the run');
          assert(window.document.querySelector('select').disabled && button(window.document, 'Add card').disabled, 'editing and the career choice are off while it runs');
          const status = bundle.module.getJobRunStatus('general-qa');
          assert(status && status.headline === 'Writing General Q&A' && status.label === 'Interview Helper' && status.claudeRequestId === `interview-general:${runId}`, 'the side panel run status is published');
          await act(bundle, async () => { [...window.document.querySelectorAll('button')].find(item => item.textContent === 'Cancel' && !item.closest('[data-run-status]'))?.click(); });
          assert(cancels.length === 1 && cancels[0].runId === runId && JSON.stringify(Object.keys(cancels[0])) === '["runId"]', 'Cancel calls cancelGeneralQa with the run id');
          current = loaded(CARDS());
          await act(bundle, async () => { pending.resolve({ written: 4, cards: CARDS(), status: 'ready', generatedAt: '2026-12-01T00:00:00.000Z', careerSnapshotId: SNAP_NEW, qaWarning: 'Approach reminders could not be written.' }); });
          await settle(bundle);
          assert(bundle.module.getJobRunStatus('general-qa') === null, 'the run status is cleared when the run ends');
          assert(options(window).length === 4 && body(window).includes('Wrote 4 questions.') && body(window).includes('Approach reminders could not be written.'), 'the written cards, the count and the warning are shown');
          assert(events.length === 1 && button(window.document, 'Write again…'), 'general-qa-changed is dispatched and the button becomes Write again');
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
          assert(body(window).includes('Cancelled. Your cards were kept.') && button(window.document, 'Generate General Q&A') && !button(window.document, 'Generating…'), 'a cancelled run says the cards were kept and can start again');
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
    name: 'general qa render: Write again asks first, then replaces with replace:true; the old cards stay meanwhile',
    async run() {
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        const pending = deferred(); const generates = [];
        window.electronAPI = { loadGeneralQa: async () => loaded(), generateGeneralQa: async args => { generates.push(args); return pending.promise; } };
        const root = await mountView(bundle, window);
        try {
          assert(!button(window.document, 'Generate General Q&A'), 'a set with cards offers Write again only');
          await act(bundle, async () => { button(window.document, 'Write again…').click(); });
          const popup = () => window.document.querySelector('[role="alertdialog"]');
          assert(popup().getAttribute('aria-label') === 'Write General Q&A again'.replace('Write', 'Write') && popup().textContent.includes('Write General Q&A again?') && popup().textContent.includes('All 4 questions are replaced, including ones you edited or added.') && popup().textContent.includes('Practice counts stay with questions that come back with the same wording. Your current cards stay until the new set is ready.'), 'the popup states what is replaced');
          await act(bundle, async () => { popup().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
          assert(!popup() && generates.length === 0, 'Escape closes the popup and writes nothing');
          await act(bundle, async () => { button(window.document, 'Write again…').click(); });
          await act(bundle, async () => { button(popup(), 'Cancel').click(); });
          assert(!popup() && generates.length === 0, 'Cancel writes nothing');
          await act(bundle, async () => { button(window.document, 'Write again…').click(); });
          await act(bundle, async () => { button(popup(), 'Write again').click(); });
          assert(generates.length === 1 && generates[0].replace === true && generates[0].snapshotId === SNAP_NEW, 'confirming sends replace:true');
          assert(options(window).length === 4 && button(window.document, 'Generating…').disabled, 'the current cards stay on screen while the new set is written');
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
          const select = window.document.querySelector('#general-qa-career');
          assert([...select.options].map(item => item.value).join('|') === [SNAP_OWN, SNAP_NEW, SNAP_OLD].join('|'), 'only approved, matching import data is offered, with the section files first');
          assert(select.value === SNAP_OWN && select.options[0].textContent === 'my-career.pdf · chosen here', 'the section files are the default once set');
          assert(body(window).includes('written from different career data than the one selected'), 'cards written from another snapshot get a quiet note');
          await act(bundle, async () => { setValue(window, select, SNAP_OLD); });
          assert(!body(window).includes('written from different career data'), 'the note goes when the selected data matches');
          await act(bundle, async () => { button(window.document, 'Write again…').click(); });
          await act(bundle, async () => { button(window.document.querySelector('[role="alertdialog"]'), 'Write again').click(); });
          assert(generates[0].snapshotId === SNAP_OLD, 'Generate uses the selected snapshot');
        } finally { await unmount(bundle, root); }
      });
      await withBundle(VIEW_PROBE, async (bundle, window) => {
        window.electronAPI = { loadGeneralQa: async () => loaded([]), generateGeneralQa: async () => ({ cancelled: true }) };
        const root = await mountView(bundle, window, { sessions: [] });
        try {
          assert(button(window.document, 'Generate General Q&A').disabled && window.document.querySelector('[data-testid="general-qa-reason"]').textContent.includes('Choose career files'), 'with no career data Generate is off and says why');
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
          completeNonApiAiRun: async () => ({ cleared: true }),
        };
        const root = await mountView(bundle, window, { sessions: [], onCareerChange: value => changes.push(value) });
        try {
          await act(bundle, async () => { button(window.document, 'Choose files…').click(); });
          await settle(bundle, 6);
          assert(converts.length === 1 && converts[0].nodeId === 'general-qa' && converts[0].filePaths.join() === '/docs/cv.pdf,/docs/notes.md', 'files other than text are converted for the general-qa node');
          assert(parses.length === 1 && parses[0].nodeId === 'general-qa' && parses[0].filePaths.join() === '/tmp/cv.txt,/docs/notes.md' && /^interview-helper:compile:/u.test(parses[0].manualAiRunId), `the converted files are compiled, got ${JSON.stringify(parses[0])}`);
          assert(changes.length === 1 && changes[0].snapshotId === SNAP_FILES && changes[0].filenames.join() === 'cv.pdf,notes.md', 'onGeneralCareerChange gets the snapshot and the file names');
          const select = window.document.querySelector('#general-qa-career');
          assert(select.value === SNAP_FILES && select.options[0].textContent === 'cv.pdf, notes.md · chosen here' && !button(window.document, 'Generate General Q&A').disabled, 'the new files become the selected career data');
          assert(window.document.querySelector('[aria-label="Career file conversion"]'), 'the per-file conversion list is shown');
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
          const line = window.document.querySelector('[data-testid="general-qa-line"]');
          assert(line && line.textContent.startsWith('General Q&A · 4 questions'), 'the interview panel shows the General line');
          await act(bundle, async () => { button(line, 'Open').click(); });
          const general = [...window.document.querySelectorAll('aside button')].find(item => item.textContent === 'General Q&A');
          assert(general.getAttribute('aria-current') === 'page' && !window.document.querySelector('[data-testid="general-qa-view"]').hidden, 'Open shows the General Q&A page');
          assert(window.document.querySelector('#general-qa-career').value === SNAP_OWN, 'the saved section career data is the default choice');
        } finally { await unmount(bundle, root); }
      });
    },
  },
];
