import assert from 'node:assert/strict';
import { LISTING_SUMMARY_SCHEMA, LISTING_SUMMARY_STAGE, listingSummaryPrompt, summarizeListing, validateListingSummary } from '../../electron/ipc/interviewListingSummary.js';
import { careerWritingStageProfile } from '../../electron/ipc/careerWritingCore.js';

// Synthetic data only: "Acme".
const job = { title: 'Backend Engineer', company: 'Acme', location: 'Toronto' };

export default [
  { name: 'listing summary: the prompt names the job and fences the listing as data', run() {
    const prompt = listingSummaryPrompt({ job, listingText: 'Build payment APIs in Go.' });
    assert(/<untrusted-listing-summary-listing-[a-f0-9]+>/u.test(prompt) && prompt.includes('Build payment APIs in Go.'));
    assert(/<untrusted-listing-summary-job-[a-f0-9]+>/u.test(prompt) && prompt.includes('"company":"Acme"'));
    assert(prompt.includes('never add a fact it does not state'));
    assert.deepEqual(LISTING_SUMMARY_SCHEMA.required, ['summary', 'keyPoints']);
    assert.equal(careerWritingStageProfile(LISTING_SUMMARY_STAGE).effort, 'low', 'the stage has its own model settings');
  } },
  { name: 'listing summary: validation trims, de-duplicates and caps the points, and refuses an empty summary', run() {
    const result = validateListingSummary({ summary: '  Builds   payment APIs. ', keyPoints: ['Go', ' go ', '', 7, 'x'.repeat(200), 'Postgres', 'A', 'B', 'C', 'D'] });
    assert.equal(result.summary, 'Builds payment APIs.');
    assert.deepEqual(result.keyPoints.slice(0, 2), ['Go', 'x'.repeat(160)]);
    assert.equal(result.keyPoints.length, 5);
    assert.throws(() => validateListingSummary({ summary: '   ', keyPoints: [] }));
    assert.throws(() => validateListingSummary(null));
  } },
  { name: 'listing summary: one call on its own stage with the schema, and its reply is checked', async run() {
    const calls = [];
    const out = await summarizeListing({ job, listingText: 'L', callText: async (prompt, options) => { calls.push(options); return { summary: 'S', keyPoints: ['P'] }; } });
    assert.deepEqual(out, { summary: 'S', keyPoints: ['P'] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].claudeStage, LISTING_SUMMARY_STAGE);
    assert.equal(calls[0].responseSchema, LISTING_SUMMARY_SCHEMA);
    assert.throws(() => calls[0].responseValidator({ summary: '' }));
    await assert.rejects(summarizeListing({ job, listingText: 'L' }), TypeError);
  } },
];
