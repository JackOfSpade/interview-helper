// The bug report dialog can be dragged from any non-interactive part, not only its title.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tests = [
  {
    name: 'bug report dialog: dragging a non-title area moves it, pressing the textarea or a button does not',
    async run() {
      const { bundleComponent, withDom } = await import('./fixtures/practice-connector/mountComponent.js');
      const entryDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ic-bug-drag-entry-'));
      const entry = path.join(entryDirectory, 'entry.mjs');
      await fs.promises.writeFile(entry, `export { BugReportDialog } from ${JSON.stringify(path.resolve('src/interview-app/BugReportDialog.jsx'))};\n`);
      let bundle = null;
      const hadLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
      try {
        await withDom(async window => {
          bundle = await bundleComponent(entry, {});
          Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: window.localStorage });
          window.history.pushState({}, '', '?view=interview-helper&run=drag-1');
          window.interviewAppAPI = {};
          const root = bundle.module.createRoot(window.document.getElementById('root'));
          const { act, React, BugReportDialog } = bundle.module;
          const form = () => window.document.querySelector('form[role="dialog"]');
          const transform = () => form().style.transform;
          const fire = (target, type, x, y) => {
            const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
            Object.defineProperty(event, 'pointerId', { value: 1 });
            Object.defineProperty(event, 'isPrimary', { value: true });
            return act(async () => { target.dispatchEvent(event); });
          };
          const drag = async target => {
            await fire(target, 'pointerdown', 100, 100);
            await fire(target, 'pointermove', 130, 120);
            await fire(target, 'pointerup', 130, 120);
          };
          try {
            await act(async () => { root.render(React.createElement(BugReportDialog, { onClose: () => {} })); });
            const element = form();
            element.getBoundingClientRect = () => ({ left: 300, top: 200, right: 700, bottom: 500, width: 400, height: 300, x: 300, y: 200 });
            element.setPointerCapture = () => {};
            element.releasePointerCapture = () => {};
            assert.equal(transform(), 'translate(0px, 0px)', 'starts unshifted');

            await drag(window.document.querySelector('#bug-report-description'));
            assert.equal(transform(), 'translate(0px, 0px)', 'dragging from the textarea does not move the dialog');
            await drag(window.document.querySelector('button'));
            assert.equal(transform(), 'translate(0px, 0px)', 'dragging from a button does not move the dialog');

            const paragraph = [...window.document.querySelectorAll('form p')].find(p => p.textContent.includes('The report holds'));
            assert.ok(paragraph, 'the explanatory paragraph exists');
            // The notice must name the content the report really carries, so nobody shares it believing otherwise.
            for (const held of [/job links/u, /career file names/u, /transcripts/u, /career data, questions and answers/u, /secrets|passwords/iu, /Recordings are not included/u]) assert.match(paragraph.textContent, held);
            assert.doesNotMatch(paragraph.textContent, /no names|does not hold your career/u);
            await drag(paragraph);
            assert.equal(transform(), 'translate(30px, 20px)', 'dragging the paragraph shifts the dialog by the pointer movement');
          } finally { await act(async () => root.unmount()); }
        });
      } finally {
        if (hadLocalStorage) Object.defineProperty(globalThis, 'localStorage', hadLocalStorage);
        else delete globalThis.localStorage;
        if (bundle) await bundle.dispose();
        await fs.promises.rm(entryDirectory, { recursive: true, force: true });
      }
    },
  },
];

export default tests;
