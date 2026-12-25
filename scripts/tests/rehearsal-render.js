import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { bundleComponent, withDom } from './fixtures/practice-connector/mountComponent.js';
import { BUNDLE_TIMEOUT_MS, withTimeout } from './fixtures/practice-connector/harness.js';

// The rehearsal page inside the app shell, from the sidebar's button to the call it starts.
const APP_PROBE = `export { default as App } from ${JSON.stringify(path.resolve('src/interview-app/InterviewHelperApp.jsx'))};\n`;
const button = (root, label) => [...root.querySelectorAll('button')].find(item => item.textContent.trim() === label);
const question = (id, text, extra = {}) => ({ id, question: text, answerKey: `key-${id}`, level: 0, due: null, ready: false, dueNow: false, ...extra });
const SETS = () => [
  { id: 'general', nodeIds: [], company: '', unanswered: 2, questions: [question('g1', 'Tell me about yourself.', { level: 1, due: '2026-12-01', dueNow: true }), question('g2', 'Describe a hard project.')] },
  { id: 'c-acme', nodeIds: ['s1'], company: 'Acme', unanswered: 0, questions: [question('a1', 'Why Acme?', { level: 3, due: '2099-01-05', ready: true }), question('a2', 'What would you change here?')] },
];

async function withApp({ state = { version: 1, sessions: [{ id: 's1', title: 'Acme loop', createdAt: 1, data: {} }], selectedId: 's1' }, electronAPI }, fn) {
  await withDom(async (window) => {
    const directory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'rehearsal-render-'));
    const controller = new AbortController();
    let bundle;
    try {
      const entry = path.join(directory, 'Probe.jsx');
      await fsPromises.writeFile(entry, APP_PROBE);
      bundle = await withTimeout(bundleComponent(entry, { signal: controller.signal }), BUNDLE_TIMEOUT_MS);
      const saved = [];
      window.interviewAppAPI = { loadState: async () => state, saveState: async (next) => { saved.push(next); return true; } };
      window.electronAPI = { loadGeneralQa: async () => ({ status: 'missing', cards: [] }), ...electronAPI };
      const settle = async () => { for (let index = 0; index < 5; index += 1) await bundle.module.act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
      const click = async (element) => { assert.ok(element, 'there is something to click'); await bundle.module.act(async () => { element.click(); }); await settle(); };
      const root = bundle.module.createRoot(window.document.getElementById('root'));
      await bundle.module.act(async () => { root.render(bundle.module.React.createElement(bundle.module.App)); });
      await settle();
      try { await fn({ window, document: window.document, saved, click, settle, act: bundle.module.act }); } finally { await bundle.module.act(async () => root.unmount()); }
    } finally {
      controller.abort();
      await bundle?.dispose();
      await fsPromises.rm(directory, { recursive: true, force: true });
    }
  });
}
const page = document => [...document.querySelectorAll('main > div > div')].find(item => !item.hidden && item.querySelector('[aria-label="Rehearsal name"]'));
const box = (document, text) => [...page(document).querySelectorAll('label')].find(item => item.textContent.includes(text))?.querySelector('input[type="checkbox"]');
const pickFor = (id, text) => ({ id, question: text, answerKey: `key-${id}` });
const heading = (document, text) => [...page(document).querySelectorAll('button[aria-expanded]')].find(item => item.textContent.includes(text));
const rehearsalName = document => document.querySelector('[aria-label="Rehearsals"] [role="option"]').textContent;
const typeIn = async ({ window, act, settle }, input, value) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await settle();
};
const picked = document => [...page(document).querySelectorAll('[aria-label="Picked questions"] li')].map(item => item.textContent);

export default [
  {
    name: 'rehearsal render: New rehearsal adds one of its own, and questions of General Q&A and an interview can be mixed and started',
    async run() {
      const started = []; const turnsAsked = []; const opened = [];
      let reply = { phase: 'error', error: { message: 'The microphone is not available.' } };
      const electronAPI = {
        recallQuestions: async () => ({ max: 8, suggested: ['g1', 'g2'], sets: SETS() }),
        recallTurns: async ({ cardIds }) => { turnsAsked.push(cardIds); return { turns: [...cardIds].reverse().map((cardId, index) => ({ cardId, prepare: [null, 'read'][index] ?? null })) }; },
        recallItem: async ({ cardId }) => ({ cardId, question: `Question ${cardId}`, answer: `Answer ${cardId}`, event: true, parts: [{ cue: 'cue', text: 'x', facts: ['2023'] }] }),
        startRecallCall: async (args) => { started.push(args); return reply; },
        listPracticeCalls: async () => (started.length ? [{ callId: 'call-1', startedAt: Date.UTC(2026, 11, 24, 12), durationMs: 300000, recall: { questions: 2, parts: 7, own: 5 } }] : []),
        openPracticeReplay: async (args) => { opened.push(args); return {}; },
      };
      await withApp({ electronAPI }, async ({ document, saved, click }) => {
        await click(button(document, 'New rehearsal'));
        const session = saved.at(-1).sessions.at(-1);
        assert.deepEqual([session.kind, saved.at(-1).selectedId], ['rehearsal', session.id]);
        assert.equal(document.querySelectorAll('[aria-label="Interviews"][role="listbox"] [role="option"]').length, 1, 'it is not listed with the interviews');
        assert.equal(document.querySelector('[aria-label="Rehearsals"] [role="option"]').textContent, 'New rehearsal');
        assert.ok(!button(document, 'Start rehearsal'), 'nothing to start before a question is picked');
        assert.ok(page(document).textContent.includes('2 more have no answer to learn yet'));
        assert.ok(!box(document, 'Why Acme?'), 'an interview is closed until opened');
        await click(box(document, 'Describe a hard project.'));
        await click([...page(document).querySelectorAll('button[aria-expanded="false"]')].find(item => item.textContent.includes('Acme loop')));
        await click(box(document, 'Why Acme?'));
        assert.deepEqual(picked(document), ['Describe a hard project.', 'Why Acme?']);
        assert.deepEqual(saved.at(-1).sessions.at(-1).data, {
          rehearsalPicks: [pickFor('g2', 'Describe a hard project.'), pickFor('a1', 'Why Acme?')],
          rehearsalSources: [{ id: 'general', nodeIds: [], company: '' }, { id: 'c-acme', nodeIds: ['s1'], company: 'Acme' }],
        });
        assert.equal(document.querySelector('[aria-label="Rehearsals"] [role="option"]').textContent, 'General Q&A + Acme loop');
        await click(button(document, 'Start rehearsal'));
        const dialog = () => document.querySelector('[role="alertdialog"][aria-label="Start rehearsal"]');
        assert.ok(dialog().textContent.includes('Answer g2') && dialog().textContent.includes('2023') && !button(dialog(), 'Start interview'), 'a new answer is read first');
        await click(button(dialog(), 'Put it away'));
        assert.ok(dialog().querySelector('[data-recall-replay]') && !dialog().textContent.includes('Answer g2') && !dialog().textContent.includes('cue'), 'then replayed with no text of it in view');
        await click(button(dialog(), 'Read the answer'));
        assert.ok(dialog().textContent.includes('Answer g2'));
        await click(button(dialog(), 'Put it away'));
        await click(button(dialog(), 'Start interview'));
        assert.deepEqual([turnsAsked, started], [[['g2', 'a1']], [{ nodeId: session.id, cardIds: ['a1', 'g2'] }]], 'asked in the order the app gives');
        assert.equal(dialog().querySelector('[role="alert"]').textContent, 'The microphone is not available.');
        await click(button(dialog(), 'Close'));
        reply = { phase: 'ringing' };
        await click(button(document, 'Start rehearsal'));
        await click(button(dialog(), 'Skip to the interview'));
        assert.ok(!dialog() && started.length === 2);
        const past = document.querySelector('[aria-label="Past rehearsals"]');
        assert.match(past.textContent, /5 min · 2 questions · 5 of 7 parts remembered/u);
        await click(button(past, 'Open'));
        assert.deepEqual(opened, [{ nodeId: session.id, callId: 'call-1' }]);
      });
    },
  },
  {
    name: 'rehearsal render: picking stops at the most one rehearsal can ask, the app can pick, and a question that is gone is dropped',
    async run() {
      const state = { version: 1, selectedId: 'r1', sessions: [{ id: 'r1', kind: 'rehearsal', title: 'Mine', createdAt: 1, data: { rehearsalPicks: [pickFor('gone', 'Gone?'), pickFor('g2', 'Describe a hard project.')], rehearsalSources: [] } }] };
      await withApp({ state, electronAPI: { recallQuestions: async () => ({ max: 2, suggested: ['g1', 'g2'], sets: SETS() }) } }, async ({ document, saved, click }) => {
        assert.deepEqual(picked(document), ['Describe a hard project.']);
        assert.ok(button(page(document), 'Pick all'), 'General fits');
        assert.ok(!page(document).querySelector('[aria-label="Pick all of Acme"]'), 'two more would be too many');
        await click(button(page(document), 'Pick for me'));
        assert.deepEqual(saved.at(-1).sessions[0].data.rehearsalPicks.map(item => item.id), ['g1', 'g2']);
        assert.ok(!button(page(document), 'Pick for me') && page(document).textContent.includes('That is 2, the most for one rehearsal.'));
        await click([...page(document).querySelectorAll('button[aria-expanded="false"]')][0]);
        assert.ok(box(document, 'Why Acme?').disabled && !box(document, 'Tell me about yourself.').disabled);
        await click(button(page(document), 'Clear'));
        assert.ok(!button(document, 'Start rehearsal') && !box(document, 'Why Acme?').disabled);
      });
    },
  },
  {
    name: 'rehearsal render: an edited question stays picked, and another one that got its id does not',
    async run() {
      const picks = [{ id: 'g1', question: 'Tell me about yourslef.', answerKey: 'key-g1' }, { id: 'g2', question: 'Describe a hard project.', answerKey: 'before' }, { id: 'a1', question: 'Why this role?', answerKey: 'before' }];
      const state = { version: 1, selectedId: 'r1', sessions: [{ id: 's1', title: 'Acme loop', createdAt: 1, data: {} }, { id: 'r1', kind: 'rehearsal', title: '', createdAt: 2, data: { rehearsalPicks: picks, rehearsalSources: [] } }] };
      await withApp({ state, electronAPI: { recallQuestions: async () => ({ max: 8, suggested: [], sets: SETS() }) } }, async ({ document, saved }) => {
        assert.deepEqual(picked(document), ['Tell me about yourself.', 'Describe a hard project.']);
        assert.equal(rehearsalName(document), 'General Q&A');
        assert.deepEqual(saved.at(-1).sessions[1].data.rehearsalPicks, [pickFor('g1', 'Tell me about yourself.'), pickFor('g2', 'Describe a hard project.'), picks[2]], 'the edits are kept, so a later edit is followed too');
      });
    },
  },
  {
    name: 'rehearsal render: its name follows its interviews when they are renamed or deleted',
    async run() {
      const source = { id: 'c-acme', nodeIds: ['s1'], company: 'Acme' };
      const state = { version: 1, selectedId: 's1', sessions: [{ id: 's1', title: 'Acme loop', createdAt: 1, data: {} }, { id: 'r1', kind: 'rehearsal', title: '', createdAt: 2, data: { rehearsalPicks: [pickFor('a1', 'Why Acme?')], rehearsalSources: [source] } }] };
      await withApp({ state, electronAPI: { recallQuestions: async () => ({ max: 8, suggested: [], sets: SETS() }) } }, async ({ window, document, click, act, settle }) => {
        assert.equal(rehearsalName(document), 'Acme loop');
        await typeIn({ window, act, settle }, document.getElementById('interview-name-s1'), 'Acme final');
        assert.equal(rehearsalName(document), 'Acme final');
        window.confirm = () => true;
        await click(document.querySelector('[aria-label="Delete Acme final"]'));
        assert.equal(rehearsalName(document), 'New rehearsal');
      });
    },
  },
  {
    name: 'rehearsal render: deleting an interview takes its questions off the rehearsal on screen',
    async run() {
      let sets = SETS();
      const state = { version: 1, selectedId: 'r1', sessions: [{ id: 's1', title: 'Acme loop', createdAt: 1, data: {} }, { id: 'r1', kind: 'rehearsal', title: '', createdAt: 2, data: { rehearsalPicks: [pickFor('a1', 'Why Acme?')], rehearsalSources: [] } }] };
      await withApp({ state, electronAPI: { recallQuestions: async () => ({ max: 8, suggested: [], sets }) } }, async ({ window, document, click }) => {
        assert.deepEqual(picked(document), ['Why Acme?']);
        window.confirm = () => true;
        window.interviewAppAPI.deleteInterviewData = async () => { sets = sets.slice(0, 1); };
        await click(document.querySelector('[aria-label="Delete Acme loop"]'));
        assert.deepEqual([picked(document), heading(document, 'Acme')], [[], undefined]);
      });
    },
  },
  {
    name: 'rehearsal render: a set stays open when its last pick is taken away, and as it was after a search',
    async run() {
      const more = Array.from({ length: 5 }, (_, index) => question(`g${index + 3}`, `Extra question ${index}`));
      const sets = () => { const [general, acme] = SETS(); return [{ ...general, questions: [...general.questions, ...more] }, acme]; };
      const state = { version: 1, selectedId: 'r1', sessions: [{ id: 's1', title: 'Acme loop', createdAt: 1, data: {} }, { id: 'r1', kind: 'rehearsal', title: '', createdAt: 2, data: { rehearsalPicks: [pickFor('a1', 'Why Acme?')], rehearsalSources: [] } }] };
      await withApp({ state, electronAPI: { recallQuestions: async () => ({ max: 8, suggested: [], sets: sets() }) } }, async ({ window, document, click, act, settle }) => {
        await click(box(document, 'Why Acme?'));
        assert.deepEqual(picked(document), []);
        assert.ok(box(document, 'What would you change here?'), 'still open, to pick another one');
        const search = page(document).querySelector('input[type="search"]');
        await typeIn({ window, act, settle }, search, 'yourself');
        await click(heading(document, 'General Q&A'));
        await typeIn({ window, act, settle }, search, '');
        assert.equal(heading(document, 'General Q&A').getAttribute('aria-expanded'), 'true');
      });
    },
  },
  {
    name: 'rehearsal render: with nothing saved it points to General Q&A, and a failed load says why',
    async run() {
      const state = { version: 1, selectedId: 'r1', sessions: [{ id: 'r1', kind: 'rehearsal', title: '', createdAt: 1, data: {} }] };
      let reply = { success: false, error: 'Your recall practice progress file is damaged.' };
      await withApp({ state, electronAPI: { recallQuestions: async () => reply } }, async ({ document, saved, click }) => {
        assert.match(page(document).querySelector('[role="alert"]').textContent, /progress file is damaged/u);
        reply = { max: 8, suggested: [], sets: [] };
        await click(button(page(document), 'Try again'));
        await click(button(page(document), 'Open General Q&A'));
        assert.equal(saved.at(-1).selectedId, 'general-qa');
      });
    },
  },
];
