import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeCall, checkReview, fillerTotals, fillPlannedFromPicked, momentAtMs, planFromRetryContext, retryContext, wordsByAnswer } from '../../electron/practiceCall/analysis/analyzeCall.js';
import { buildChapters } from '../../electron/practiceCall/analysis/chapters.js';
import { PRACTICE_FEEDBACK_LIMITS } from '../../electron/ipc/interviewQaPractice.js';
import { REVIEW_LIMITS, REVIEW_SCHEMA, buildReviewPrompt, candidateAnswerKinds, lengthLimits, pickedCards, silentTypingSpans, typingSpans } from '../../electron/practiceCall/analysis/reviewPrompt.js';

// Synthetic call: small talk, two questions, a typed answer, then the farewell.
const transcript = [
  { speaker: 'interviewer', text: 'Hi, thanks for joining. How are you today?', startMs: 0, endMs: 4000 },
  { speaker: 'candidate', text: 'Good, thanks. Glad to be here.', startMs: 4200, endMs: 7000 },
  { speaker: 'interviewer', text: 'Tell me about yourself.', startMs: 7500, endMs: 9500 },
  { speaker: 'candidate', text: 'I build checkout systems for busy stores.', startMs: 12000, endMs: 20000 },
  { speaker: 'interviewer', text: 'Why this team in particular?', startMs: 20500, endMs: 22500 },
  { speaker: 'candidate', text: 'Because you ship voice, and I have shipped audio.', startMs: 23000, endMs: 30000 },
  { speaker: 'candidate', text: 'One number: 42% fewer drop-offs.', startMs: 31000, endMs: 32000, channel: 'chat' },
  { speaker: 'interviewer', text: 'That is all from me. Thanks for your time.', startMs: 33000, endMs: 38000 },
];
const callRecord = {
  callId: 'call-3_A', nodeId: 'node-1', startedAt: '2026-11-08T10:00:00.000Z', endedAt: '2026-11-08T10:00:40.000Z', durationMs: 40000,
  persona: 'Warm hiring manager', transcript,
  toneSamples: [{ atMs: 5000, arousal: 0.4, dominance: 0.5, valence: 0.6 }, { atMs: 25000, arousal: 0.5, dominance: 0.6, valence: 0.4 }],
  candidateProsody: [{ startMs: 12000, endMs: 20000, speechMs: 6000, wordsPerMinute: 130, pauses: [{ startMs: 16000, endMs: 19000 }] }], voiceBaseline: { wordsPerMinute: 120 },
};
const plan = [{ id: 'intro', question: 'Tell me about yourself.', headline: 'Checkout engineer.', bullets: ['Shipped the redesign'], example: 'At Acme I led the migration.' }];
const brief = { role: { title: 'Product engineer', company: 'Discord' } };
const words = [{ text: 'I', startMs: 13000, endMs: 13100 }, { text: 'um', startMs: 13200, endMs: 13300 }, { text: 'Because', startMs: 23100, endMs: 23200 }];
const metrics = {
  answers: [{ turnIndex: 3, pauses: [{ startMs: 17000, endMs: 18000 }] }, { turnIndex: 5, pauses: [] }],
  candidateInterruptions: [{ atMs: 24000, beforeQuestionFinished: false }],
};
const reviewFeedback = {
  overall: { score: 7, summary: 'Calm and specific; the examples carried it.' },
  planned: [{ question: 'Tell me about yourself.', asked: true, askedAs: 'Tell me about yourself.', score: 7, covered: 'Headline and example.' }],
  moments: [], communication: { pace: 'steady', clarity: 'clear', structure: 'two-part', confidence: 'even', filler: 'a few' },
  priorities: ['Name the outcome first.'], transcript: [],
  delivery: { summary: 'Steady pace with two long pauses.', pace: 'about 130 words per minute', pauses: 'Two over one second', fillers: 'Fewer than before', confidence: 'even', interruptions: 'One, after the question finished', typedAnswers: 'One typed number', fillerCount: 4, wordsPerMinute: 130 },
};
const review = {
  feedback: reviewFeedback,
  chapters: [{ questionTurnIndex: 4, title: 'Motivation' }, { questionTurnIndex: 2, title: 'Background' }],
  moments: [{ turnIndex: 3, label: 'Paused before the number', kind: 'moment' }, { turnIndex: 5, label: 'Filler while thinking', kind: 'filler' }],
};
const tempDir = async () => fs.promises.mkdtemp(path.join(os.tmpdir(), 'ic-call-analysis-'));
const readAnalysis = async dir => JSON.parse(await fs.promises.readFile(path.join(dir, 'analysis.json'), 'utf8'));

export default [
  { name: 'practice call analysis: one review, chapters from question anchors, analysis.json written atomically', async run() {
    const dir = await tempDir();
    try {
      await fs.promises.writeFile(path.join(dir, 'candidate.wav'), 'fake wav');
      const calls = { scribe: [], metrics: [], review: [] };
      const deps = {
        transcribe: request => { calls.scribe.push(request); return { words }; },
        metrics: request => { calls.metrics.push(request); return metrics; },
        callText: request => { calls.review.push(request); return review; },
        now: () => '2026-11-08T10:05:00.000Z',
      };
      const result = await analyzeCall({ callDir: dir, callRecord, plan, brief, deps });
      assert.equal(calls.scribe.length, 1);
      assert.equal(calls.scribe[0].path, path.join(dir, 'candidate.wav'), 'Scribe reads the candidate track');
      assert.deepEqual(calls.metrics[0], { transcript, candidateProsody: callRecord.candidateProsody, baselineSnapshot: callRecord.voiceBaseline, pauseSpans: [] });
      assert.equal(calls.review.length, 1, 'exactly one review call');
      assert.deepEqual(calls.review[0].profile, { model: 'sonnet', effort: 'medium' });
      assert.equal(calls.review[0].schema, REVIEW_SCHEMA);
      const prompt = calls.review[0].prompt;
      for (const needle of [
        '[2] interviewer 00:07-00:09: Tell me about yourself.',
        'headline: Checkout engineer.',
        'example: At Acme I led the migration.',
        'scribe verbatim: I um',
        'arousal 0.4 dominance 0.5 valence 0.6',
        '"endMs": 19000',
        'Never invent a number that is not in the metrics',
        'Aim for fewer fillers, not zero',
        'count only non-lexical filler uses',
        'one chapter per interviewer question turn',
      ]) assert.ok(prompt.includes(needle), `review prompt carries ${needle}`);
      assert.ok(prompt.includes('Why this team in particular?'), 'every turn is in the timed transcript');
      const { analysis, feedback } = result;
      assert.equal(analysis.callId, 'call-3_A');
      assert.equal(analysis.status, 'ready');
      assert.equal(analysis.createdAt, '2026-11-08T10:05:00.000Z');
      assert.equal(analysis.metrics, metrics, 'the deterministic metrics are kept as computed');
      assert.deepEqual(analysis.toneTimeline, callRecord.toneSamples);
      assert.deepEqual(analysis.chapters.map(chapter => [chapter.title, chapter.startMs, chapter.endMs, chapter.questionTurnIndex]), [
        ['Opening', 0, 7500, null], ['Background', 7500, 20500, 2], ['Motivation', 20500, 33000, 4], ['Closing', 33000, 40000, null],
      ]);
      assert.deepEqual(analysis.chapters.map(chapter => chapter.markers.map(marker => `${marker.kind}:${marker.atMs}`)), [
        [],
        ['moment:12000', 'pause:16000'],
        ['filler:23000', 'interruption:24000'],
        [],
      ]);
      const markers = analysis.chapters.flatMap(chapter => chapter.markers);
      assert.ok(markers.some(marker => marker.kind === 'pause' && marker.atMs === 16000), 'long pause marker');
      assert.ok(markers.some(marker => marker.kind === 'interruption' && marker.atMs === 24000), 'interruption marker');
      assert.ok(markers.some(marker => marker.kind === 'interruption' && marker.label === 'Talked over the interviewer'), 'interruption label follows beforeQuestionFinished');
      assert.ok(markers.every(marker => marker.kind !== 'tone'), 'no tone markers: nothing records live tone notes');
      assert.ok(markers.some(marker => marker.kind === 'moment' && marker.atMs === 12000), 'flagged moment marker');
      assert.ok(markers.some(marker => marker.kind === 'filler' && marker.atMs === 23000), 'filler moment marker');
      assert.ok(!markers.some(marker => marker.kind === 'chat'), 'the candidate\'s own typed line is not a marker');
      assert.deepEqual(analysis.fillers, { total: 4, perMinute: 6, byAnswer: [0, 0, 1, 0] });
      assert.equal(feedback.callId, 'call-3_A');
      assert.equal(feedback.delivery.fillerCount, 4);
      assert.equal(feedback.overall.score, 7);
      const written = await readAnalysis(dir);
      assert.deepEqual(written, analysis, 'analysis.json holds exactly the returned analysis');
      const stat = await fs.promises.stat(path.join(dir, 'analysis.json'));
      assert.equal(stat.mode & 0o777, 0o600, 'analysis.json is private');
      const leftovers = (await fs.promises.readdir(dir)).filter(name => name.endsWith('.tmp'));
      assert.deepEqual(leftovers, [], 'no temp file is left behind');
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  } },
  { name: 'practice call analysis: every step is reported to onEvent with sizes, durations and errors, never content', async run() {
    const dir = await tempDir();
    try {
      let tick = 0;
      const events = [];
      let replies = 0;
      const result = await analyzeCall({ callDir: dir, callRecord, plan, brief, deps: {
        clock: () => (tick += 100),
        onEvent: (name, fields) => events.push([name, fields]),
        transcribe: () => ({ words }),
        metrics: () => metrics,
        // The first reply anchors a chapter nowhere; the retry is accepted.
        callText: () => ((replies += 1) === 1 ? { ...review, chapters: [{ questionTurnIndex: 99, title: 'Nowhere' }] } : review),
      } });
      assert.equal(result.analysis.status, 'ready');
      assert.deepEqual(events.map(([name]) => name), ['begin', 'answers', 'transcription', 'metrics', 'words-by-answer', 'picked', 'review-request', 'review-reply', 'review-request', 'review-reply', 'done']);
      const byName = name => events.filter(([event]) => event === name).map(([, fields]) => fields);
      assert.deepEqual(byName('transcription')[0], { ms: 100, words: 3 });
      assert.equal(byName('review-request')[0].attempt, 1);
      assert.equal(byName('review-request')[1].correction, true, 'the retry carries the correction');
      assert.ok(byName('review-request')[0].promptChars > 1000);
      const [rejected, accepted] = byName('review-reply');
      assert.equal(rejected.outcome, 'rejected');
      assert.match(rejected.error, /chapters: 99 is not a transcript turn index/u);
      assert.equal(accepted.outcome, 'accepted');
      assert.equal(accepted.keptChapters, 2);
      assert.equal(byName('done')[0].status, 'ready');
      const text = JSON.stringify(events.filter(([name]) => name !== 'review-reply'));
      assert.doesNotMatch(text, /checkout systems|Calm and specific|Motivation|Discord/u, 'no transcript, feedback, chapter or brief text');
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  } },
  { name: 'practice call analysis: a failing transcription, metrics and review call are each reported, and a throwing listener changes nothing', async run() {
    const dir = await tempDir();
    try {
      const events = [];
      const result = await analyzeCall({ callDir: dir, callRecord, plan, brief, deps: {
        onEvent: (name, fields) => { events.push([name, fields]); throw new Error('listener broke'); },
        transcribe: () => { throw Object.assign(new Error('scribe down'), { status: 503 }); },
        metrics: () => { throw new Error('metrics broke'); },
        callText: () => { throw new Error('claude down'); },
      } });
      assert.equal(result.analysis.status, 'failed');
      const fields = name => events.find(([event]) => event === name)?.[1];
      assert.deepEqual([fields('transcription').failed, fields('transcription').error, fields('transcription').status], [true, 'scribe down', 503]);
      assert.equal(fields('metrics').error, 'metrics broke');
      assert.deepEqual(events.filter(([name]) => name === 'review-reply').map(([, value]) => value.outcome), ['call-failed', 'call-failed']);
      assert.equal(fields('done').status, 'failed');
      assert.match(fields('done').error, /claude down/u);
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  } },
  { name: 'practice call analysis: Scribe failure still reviews, and the prompt says the words are missing', async run() {
    const dir = await tempDir();
    try {
      let prompt = '';
      const result = await analyzeCall({ callDir: dir, callRecord, plan, brief, deps: {
        transcribe: () => { throw new Error('scribe down'); },
        metrics: () => metrics,
        callText: request => { prompt = request.prompt; return { ...review, feedback: { ...reviewFeedback, delivery: { summary: 'Steady pace.', pace: 'steady', fillerCount: 0 } } }; },
      } });
      assert.match(prompt, /The verbatim Scribe pass failed \(scribe down\)/u);
      assert.doesNotMatch(prompt, /scribe verbatim:/u, 'no word-level transcript is claimed');
      assert.equal(result.analysis.status, 'ready');
      assert.deepEqual(result.analysis.metrics, metrics);
      assert.equal(result.analysis.fillers.total, 0);
      assert.equal(result.analysis.fillers.perMinute, 0);
      assert.deepEqual(result.analysis.fillers.byAnswer, [0, 0, 1, 0], 'filler moments still split per answer');
      assert.equal((await readAnalysis(dir)).status, 'ready');
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  } },
  { name: 'practice call analysis: a review with a bad anchor is retried once with the error, then fails with the metrics kept', async run() {
    const dir = await tempDir();
    try {
      const prompts = [];
      const result = await analyzeCall({ callDir: dir, callRecord, plan, brief, deps: {
        transcribe: () => ({ words }),
        metrics: () => metrics,
        callText: request => { prompts.push(request.prompt); return { ...review, chapters: [{ questionTurnIndex: 99, title: 'Nowhere' }] }; },
      } });
      assert.equal(prompts.length, 2, 'exactly one correction retry');
      assert.doesNotMatch(prompts[0], /CORRECTION REQUIRED/u);
      assert.match(prompts[1], /CORRECTION REQUIRED/u);
      assert.match(prompts[1], /99 is not a transcript turn index/u, 'the validation error is handed back');
      assert.equal(result.feedback, null);
      assert.equal(result.analysis.status, 'failed');
      assert.equal(result.analysis.metrics, metrics, 'deterministic metrics survive a failed review');
      assert.deepEqual(result.analysis.chapters, []);
      assert.deepEqual(result.analysis.fillers, { total: 0, perMinute: 0, byAnswer: [] });
      assert.match(result.analysis.error, /chapters: 99 is not a transcript turn index/u);
      assert.deepEqual(await readAnalysis(dir), result.analysis, 'the failed analysis is written too');
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  } },
  { name: 'practice call analysis: a review call that keeps throwing is a failed analysis, not a thrown exception', async run() {
    const dir = await tempDir();
    try {
      let calls = 0;
      const result = await analyzeCall({ callDir: dir, callRecord, plan, brief, deps: {
        transcribe: () => { throw new Error('no audio'); }, metrics: () => metrics, callText: () => { calls += 1; throw new Error('model offline'); },
      } });
      assert.equal(calls, 2);
      assert.equal(result.analysis.status, 'failed');
      assert.match(result.analysis.error, /model offline/u);
      assert.equal(result.analysis.metrics, metrics);
      assert.equal((await readAnalysis(dir)).status, 'failed');
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  } },
  { name: 'practice call analysis: chapters are pure and ignore anchors that are not interviewer turns', async run() {
    const snapshot = structuredClone(transcript);
    const input = { transcript, reviewChapters: [{ questionTurnIndex: 1, title: 'Not a question' }, { questionTurnIndex: 4, title: 'Motivation' }, { questionTurnIndex: 4, title: 'Duplicate' }, { questionTurnIndex: 2, title: 'Background' }, { questionTurnIndex: 77, title: 'Missing' }], moments: [], metrics: {}, durationMs: 40000 };
    const chapters = buildChapters(input);
    assert.deepEqual(chapters.map(chapter => [chapter.title, chapter.startMs, chapter.endMs, chapter.questionTurnIndex]), [
      ['Opening', 0, 7500, null], ['Background', 7500, 20500, 2], ['Motivation', 20500, 33000, 4], ['Closing', 33000, 40000, null],
    ]);
    for (let index = 1; index < chapters.length; index += 1) assert.equal(chapters[index].startMs, chapters[index - 1].endMs, 'chapters tile the timeline');
    assert.deepEqual(input.reviewChapters.length, 5, 'the review input is not consumed');
    assert.deepEqual(transcript, snapshot, 'the transcript is not mutated');
    const bare = buildChapters({ transcript: [snapshot[0], snapshot[1]], durationMs: 7000 });
    assert.deepEqual(bare.map(chapter => [chapter.title, chapter.startMs, chapter.endMs]), [['Call', 0, 7000]], 'a call with no question still gets a chapter');
    assert.deepEqual(buildChapters({ transcript, reviewChapters: [], moments: [], metrics: {}, toneNotes: [], durationMs: 40000 }).map(chapter => [chapter.title, chapter.startMs, chapter.endMs]), [['Opening', 0, 33000], ['Closing', 33000, 40000]], 'an untagged farewell is still the closing chapter');
  } },
  { name: 'practice call analysis: the review schema and anchors are checked, and the prompt carries no numbers of its own', async run() {
    assert.deepEqual(REVIEW_SCHEMA.required, ['feedback', 'chapters', 'moments']);
    assert.equal(REVIEW_SCHEMA.additionalProperties, false);
    assert.deepEqual(REVIEW_SCHEMA.properties.feedback.required, ['overall', 'planned', 'priorities'], 'what the reviewer must send');
    assert.ok(!('session' in REVIEW_SCHEMA.properties.feedback.properties), 'no session code is offered to the reviewer');
    assert.equal(REVIEW_SCHEMA.properties.chapters.items.properties.questionTurnIndex.type, 'integer');
    assert.deepEqual(REVIEW_SCHEMA.properties.moments.items.properties.kind.enum, ['moment', 'filler']);
    assert.ok(REVIEW_SCHEMA.properties.feedback.properties.delivery, 'the review writes the delivery section');
    assert.match(checkReview({ ...review, feedback: { ...reviewFeedback, delivery: { summary: 's', fillerCount: -2 } } }, transcript).error, /delivery\.fillerCount/u);
    assert.match(checkReview({ ...review, chapters: [{ questionTurnIndex: 1, title: 'Candidate turn' }] }, transcript).error, /not an interviewer turn/u);
    assert.match(checkReview({ ...review, moments: [{ turnIndex: 2, label: 'x', kind: 'rant' }] }, transcript).error, /kind must be one of/u);
    assert.match(checkReview(null, transcript).error, /not a JSON object/u);
    assert.deepEqual(checkReview(review, transcript).review.chapters, [{ questionTurnIndex: 4, title: 'Motivation' }, { questionTurnIndex: 2, title: 'Background' }]);
    const repeated = checkReview({ ...review, chapters: [{ questionTurnIndex: 4, title: 'Your questions' }, { questionTurnIndex: 2, title: 'Background' }, { questionTurnIndex: 4, title: 'On-site or hybrid?' }, { questionTurnIndex: 4, title: 'Vacation?' }] }, transcript);
    assert.equal(repeated.error, undefined, 'a repeated interviewer turn is not a rejection');
    assert.deepEqual(repeated.review.chapters, [{ questionTurnIndex: 4, title: 'Your questions' }, { questionTurnIndex: 2, title: 'Background' }], 'the first title for the turn is kept, in order');
    assert.deepEqual(repeated.trimmed, [{ path: 'chapters[2]', dropped: 'repeated turn', turn: 4 }, { path: 'chapters[3]', dropped: 'repeated turn', turn: 4 }]);
    assert.match(checkReview({ ...review, chapters: [{ questionTurnIndex: 4, title: 'Your questions' }, { questionTurnIndex: 1, title: 'Candidate turn' }, { questionTurnIndex: 4, title: 'Again' }] }, transcript).error, /not an interviewer turn/u, 'a candidate-turn chapter is still an error beside a repeat');
    const prompt = buildReviewPrompt({ callRecord: { ...callRecord, toneSamples: [] }, plan: { cards: [] }, metrics: {}, wordsByTurn: { 3: [{ text: 'um' }] } });
    assert.match(prompt, /never against an easier bar because of the candidate's background/u, 'the review holds the role\'s real bar');
    assert.match(prompt, /Never fault the interviewer for asking about something the candidate has not done/u);
    assert.match(prompt, /\(no prepared answers were part of this call\)/u);
    assert.match(prompt, /covered, adapted, improve and extension, and each moment's note, at most 600 characters/u, 'the limits the validator enforces are stated');
    assert.doesNotMatch(prompt, /TONE NOTES|tone notes/u, 'the always-empty live tone notes section is gone');
    assert.match(prompt, /\(no tone samples\)/u);
    assert.match(prompt, /scribe verbatim: um/u, 'words reach the prompt per answer');
    assert.deepEqual(wordsByAnswer(transcript, words), { 3: [words[0], words[1]], 5: [words[2]] });
    assert.deepEqual(fillerTotals({ feedback: {}, moments: [{ kind: 'filler', turnIndex: 5 }, { kind: 'moment', turnIndex: 3 }], transcript, durationMs: 60000 }), { total: 1, perMinute: 1, byAnswer: [0, 0, 1, 0] });
  } },
  {
    name: "practice call analysis: prosody pauses, interruption labels, clamped markers and chat timing",
    async run() {
      const chapters = buildChapters({
        transcript: [
          { speaker: "interviewer", text: "Tell me about yourself.", startMs: 0, endMs: 5000 },
          { speaker: "candidate", text: "I build things.", startMs: 6000, endMs: 9000 },
          { speaker: "interviewer", text: "Why us?", startMs: 20000, endMs: 22000 },
          { speaker: "candidate", text: "Voice is fun.", startMs: 24000, endMs: 28000 },
          { speaker: "candidate", text: "Typed later.", startMs: 31000, endMs: 32000, channel: "chat" },
          { speaker: "candidate", text: "Untimed chat.", channel: "chat" },
        ],
        durationMs: 40000,
        candidateProsodyByTurn: {
          1: { pauses: [{ startMs: 9500, endMs: 11500 }, { startMs: 12000, endMs: 14000 }] },
          3: { pauses: [{ startMs: 50000, endMs: 52000 }] },
        },
        metrics: {
          answers: [{ turnIndex: 1, pauses: [{ startMs: 17000, endMs: 19000 }] }],
          candidateInterruptions: [
            { atMs: 20000, beforeQuestionFinished: true },
            { atMs: 24000, beforeQuestionFinished: false },
          ],
        },
        reviewChapters: [],
      });
      const flat = chapters.flatMap(chapter => chapter.markers);
      const pauseTimes = flat.filter(marker => marker.kind === "pause").map(marker => marker.atMs);
      assert.deepEqual(pauseTimes, [9500, 12000, 40000], "candidate-prosody pauses over 2 s, clamped to durationMs");
      assert.ok(!flat.some(marker => marker.kind === "pause" && marker.atMs === 17000), "metrics pauses are not a source");
      assert.deepEqual(flat.filter(marker => marker.kind === "interruption").map(marker => marker.label), ["Cut in before the question finished", "Talked over the interviewer"]);
      assert.deepEqual(flat.filter(marker => marker.kind === "chat").map(marker => marker.atMs), [], "the candidate's typed lines are never markers");
      assert.ok(chapters.at(-1).markers.some(marker => marker.atMs === 40000), "clamped marker belongs to the closing chapter");
    },
  },
  {
    name: 'practice call analysis: the review prompt says when the candidate ended the call early and never when the interviewer ended it',
    async run() {
      const build = reason => buildReviewPrompt({ callRecord: { ...callRecord, reason }, plan: { cards: [] }, metrics: {}, wordsByTurn: {} });
      for (const reason of ['candidate', 'window-closed']) {
        const early = build(reason);
        assert.equal(early.includes('the candidate ended the call early'), true, `${reason} is an early end`);
        assert.equal(early.includes('review only the part of the call that took place'), true);
      }
      const finished = build('interviewer');
      assert.equal(finished.includes('ended the call early'), false, 'an interviewer wrap-up is not an early end');
      assert.equal(finished.includes('the interviewer wrapped up and ended the call'), true);
      assert.equal(build(undefined).includes('how the call ended'), false, 'an unknown ending says nothing');
    },
  },
  {
    name: 'practice call analysis: the review prompt carries the candidate-requested interview focus only when one was set',
    async run() {
      const focus = 'Final round before an offer: ask my salary expectations.';
      const plain = buildReviewPrompt({ callRecord, plan: { cards: [] }, metrics: {}, wordsByTurn: {} });
      assert.equal(plain.includes('interview focus requested by the candidate'), false, 'no focus line without steering');
      assert.equal(plain.includes('judge the call against that requested focus'), false);
      for (const empty of ['', '   ']) {
        assert.equal(buildReviewPrompt({ callRecord: { ...callRecord, steering: empty }, plan: { cards: [] }, metrics: {}, wordsByTurn: {} }), plain, 'blank steering changes nothing');
      }
      assert.equal(buildReviewPrompt({ callRecord: { ...callRecord, steering: '   ' }, plan: { cards: [] }, metrics: {}, wordsByTurn: {} }), plain);
      const steered = buildReviewPrompt({ callRecord: { ...callRecord, steering: `  ${focus}  ` }, plan: { cards: [] }, metrics: {}, wordsByTurn: {} });
      const focusLine = `interview focus requested by the candidate: ${focus}`;
      assert.equal(steered.split(focusLine).length, 2, 'the trimmed focus line appears exactly once');
      assert.equal(steered.includes('judge the call against that requested focus'), true, 'the reviewer is told to judge against the focus');
      assert.equal(steered.indexOf(focusLine) > steered.indexOf('interviewer persona: Warm hiring manager'), true, 'the focus line sits next to the persona line');
      assert.equal(steered.split('\n').length, plain.split('\n').length + 2, 'only the focus line and its instruction are added');
    },
  },

  {
    name: 'practice call analysis: a call answered only by typing skips Scribe and tells the reviewer delivery was not measurable',
    async run() {
      const dir = await tempDir();
      try {
        const typed = [
          { speaker: 'interviewer', text: 'Tell me about yourself.', startMs: 1000, endMs: 3000 },
          { speaker: 'candidate', text: 'I build checkout systems.', startMs: 9000, endMs: 9000, channel: 'chat' },
          { speaker: 'interviewer', text: 'Thanks.', startMs: 12000, endMs: 13000 },
        ];
        let scribed = 0;
        let prompt = '';
        const result = await analyzeCall({ callDir: dir, callRecord: { ...callRecord, transcript: typed, toneSamples: [], candidateProsody: [], startedAt: Date.UTC(2026, 10, 8, 10), persona: { name: 'Dana Lee', role: 'Engineering manager', team: 'Voice', temperament: 'warm' } }, plan, brief, deps: {
          transcribe: () => { scribed += 1; throw new Error('empty recording'); },
          metrics: request => ({ typedOnly: request.transcript.length === 3 }),
          callText: request => { prompt = request.prompt; return { ...review, chapters: [{ questionTurnIndex: 0, title: 'Intro' }], moments: [] }; },
        } });
        assert.equal(scribed, 0, 'no transcription of a silent recording');
        assert.equal(result.analysis.status, 'ready');
        assert.doesNotMatch(prompt, /Scribe pass failed/u, 'typing is not a transcription failure');
        assert.match(prompt, /answered only by typing/u);
        assert.match(prompt, /Delivery was not measured because every answer was typed/u);
        assert.match(prompt, /Never make a claim about pace, pauses, fillers, confidence or tone for a typed turn/u);
        assert.doesNotMatch(prompt, /CANDIDATE PROSODY BY TURN/u);
        assert.doesNotMatch(prompt, /TONE TIMELINE/u);
        assert.match(prompt, /interviewer persona: Dana Lee, Engineering manager, Voice \(warm\)/u);
        assert.match(prompt, /started: 2026-11-08T10:00:00\.000Z/u);
        assert.doesNotMatch(prompt, /persona: \(unknown\)/u);
        assert.doesNotMatch(prompt, /started: \(unknown\)/u);
      } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
    },
  },
  {
    name: 'practice call analysis: a technical ending is not reviewed as a complete call or blamed on the candidate',
    async run() {
      const build = reason => buildReviewPrompt({ callRecord: { ...callRecord, reason }, plan: { cards: [] }, metrics: {}, wordsByTurn: {} });
      for (const reason of ['helper-error', 'audio-error', 'session-error']) {
        const text = build(reason);
        assert.match(text, new RegExp(`a technical failure cut the call short \\(${reason}\\)`, 'u'));
        assert.match(text, /must not be faulted/u);
        assert.match(text, /review only the part of the call that took place/u);
        assert.equal(text.includes('the candidate ended the call early'), false);
      }
    },
  },
  {
    name: 'practice call analysis: chapters use the recording timeline, which starts before the call clock',
    async run() {
      const dir = await tempDir();
      try {
        const result = await analyzeCall({ callDir: dir, callRecord: { ...callRecord, durationMs: 30000, recordingLeadMs: 10000 }, plan, brief, deps: {
          transcribe: () => ({ words }), metrics: () => metrics, callText: () => review,
        } });
        assert.equal(result.analysis.chapters.at(-1).title, 'Closing');
        assert.equal(result.analysis.chapters.at(-1).endMs, 40000, 'call length plus the lead before the answer');
      } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
    },
  },
  {
    name: 'practice call analysis: screens and the coding pad reach the review prompt only when present, and are capped',
    async run() {
      const build = record => buildReviewPrompt({ callRecord: record, plan: { cards: [] }, metrics: {}, wordsByTurn: {} });
      const plain = build(callRecord);
      assert.equal(build({ ...callRecord, screens: [], pad: { lang: 'python', snapshots: [] } }), plain, 'empty screens and pad change nothing');
      assert.equal(build({ ...callRecord, screens: undefined, pad: null }), plain);
      assert.equal(plain.includes('SHARED SCREENS'), false);
      const record = {
        ...callRecord,
        screens: [{ atMs: 8000, title: 'Sum pairs', content: 'Given a list, return pairs.\n\n```\nf([1,2])\n```', speakerId: 'A', endMs: 25000 }],
        pad: { lang: 'python', snapshots: [{ atMs: 15000, text: 'def f(x):\n  pass' }, { atMs: 30000, text: 'def f(x):\n  return sorted(x)' }] },
      };
      const text = build(record);
      assert.match(text, /--- SHARED SCREENS/u);
      assert.match(text, /screen 1: "Sum pairs" shown at 00:08 \(during or after transcript turn \[2\]\), until 00:25/u);
      assert.match(text, /Given a list, return pairs\./u);
      assert.match(text, /--- CANDIDATE CODING PAD \(final text, language: python\) ---/u);
      assert.equal(text.includes('return sorted(x)'), true, 'the last snapshot is the final text');
      assert.equal(text.includes('  pass'), false, 'earlier snapshots are not shown');
      assert.match(text, /Never claim anything about code that is not in the pad/u);
      assert.match(text, /What the screen states \(input ranges, types, start state\) is a given/u);
      assert.match(text, /Say when the interviewer ended or moved on from an exercise and which parts the candidate had not reached/u);
      const two = build({ ...record, pad: { snapshots: [{ atMs: 1, text: '' }, { atMs: 2, text: 'one()' }, { atMs: 3, text: '', sheet: 2 }, { atMs: 4, text: 'two' }, { atMs: 5, text: 'two()' }, { atMs: 6, text: 'two()', closed: true }] } });
      assert.match(two, /Each exercise had its own pad/u);
      assert.equal(two.includes('one()') && two.includes('two()'), true, 'the final text of each exercise');
      const big = build({ ...record, screens: [{ atMs: 0, title: 'Big', content: 'x'.repeat(7000) }], pad: { snapshots: [{ atMs: 1, text: 'y'.repeat(13000) }] } });
      assert.equal(big.includes('x'.repeat(6001)), false);
      assert.equal(big.includes('x'.repeat(6000)), true);
      assert.equal(big.includes('y'.repeat(12001)), false);
      assert.equal(big.includes('y'.repeat(12000)), true);
      assert.match(big, /cut: the first 6000 characters of 7000/u);
      assert.match(big, /cut: the first 12000 characters of 13000/u);
    },
  },
  {
    name: 'practice call analysis: a panel record names every interviewer, who spoke each turn, and adds the panel rule',
    async run() {
      const build = record => buildReviewPrompt({ callRecord: record, plan: { cards: [] }, metrics: {}, wordsByTurn: {} });
      const solo = build(callRecord);
      assert.equal(build({ ...callRecord, panel: [] }), solo, 'an empty panel is byte-for-byte the solo prompt');
      assert.equal(solo.includes('- Panel:'), false);
      const persona = { name: 'Dana', role: 'Engineering manager', temperament: 'warm' };
      const record = {
        ...callRecord, persona,
        panel: [
          { id: 'B', name: 'John', role: 'Senior engineer', focus: 'system design', joins: 'late', joinedAtMs: 95000, voiceId: 'v-b' },
          { id: 'C', name: 'Priya', role: 'Recruiter', focus: '', joins: 'late', joinedAtMs: null, voiceId: 'v-c' },
        ],
        transcript: [
          { speaker: 'interviewer', speakerId: 'A', text: 'Welcome.', startMs: 0, endMs: 3000 },
          { speaker: 'candidate', text: 'Thanks.', startMs: 3500, endMs: 4000 },
          { speaker: 'interviewer', speakerId: 'A', text: 'Over to John. John, go ahead.', startMs: 4500, endMs: 9000,
            segments: [{ speakerId: 'A', text: 'Over to John.' }, { speakerId: 'B', text: 'John, go ahead.' }] },
          { speaker: 'interviewer', text: 'No speaker recorded.', startMs: 9500, endMs: 10000 },
        ],
      };
      const text = build(record);
      assert.match(text, /interviewers on this call \(a panel\): Dana, Engineering manager; John, Senior engineer \(focus: system design; joined late at 01:35\); Priya, Recruiter \(joined late, but never joined the call\)/u);
      assert.match(text, /\[0\] Dana 00:00-00:03: Welcome\./u);
      assert.match(text, /\[1\] candidate 00:03-00:04: Thanks\./u);
      assert.match(text, /\[2\] Dana 00:04-00:09:\n {4}Dana: Over to John\.\n {4}John: John, go ahead\./u);
      assert.equal(text.includes('Over to John. John, go ahead.'), false, 'the joined text is replaced by the segments');
      assert.match(text, /\[3\] interviewer 00:09-00:10: No speaker recorded\./u, 'a turn with no speaker keeps the bare word');
      assert.equal(text.split('- Panel:').length, 2, 'the panel rule is added once');
      assert.match(text, /only when a candidate line shows it/u);
      // A record that repeats the lead inside the panel is read the same way.
      const withLead = build({ ...record, panel: [{ id: 'A', name: 'Dana', role: 'Engineering manager', joins: 'start' }, ...record.panel] });
      assert.match(withLead, /Dana, Engineering manager; John/u);
      assert.equal(withLead.includes('Engineering manager; Dana'), false, 'the lead is listed once in the panel line');
    },
  },
  {
    name: 'practice call analysis: an interviewer line that asked nothing is labelled, and the reviewer is told not to fault the silence after it',
    async run() {
      const marked = transcript.map((turn, index) => (index === 0 ? { ...turn, statement: true } : turn));
      const prompt = buildReviewPrompt({ callRecord: { ...callRecord, transcript: marked }, plan, brief, metrics });
      assert.match(prompt, /\[0\] [^\n]*\(asked nothing; left room for a reaction\)/u);
      assert(prompt.includes('never fault them for a silence after it'));
      assert.doesNotMatch(buildReviewPrompt({ callRecord, plan, brief, metrics }), /\(asked nothing; left room/u);
    },
  },
  {
    name: 'practice call analysis: an overlay entry is labelled as an overlapping remark and a call without one prompts as before',
    async run() {
      const plain = buildReviewPrompt({ callRecord, plan, brief, metrics });
      assert.doesNotMatch(plain, /overlapping remark/u);
      const withOver = [...transcript.slice(0, 1), { speaker: 'interviewer', speakerId: 'B', text: 'Hi there.', startMs: 1000, endMs: 1700, overlay: true }, ...transcript.slice(1)];
      const prompt = buildReviewPrompt({ callRecord: { ...callRecord, transcript: withOver }, plan, brief, metrics });
      assert.match(prompt, /\[1\] interviewer \(overlapping remark, said over the speaker\) 00:01-00:01: Hi there\./u);
      assert.equal(buildReviewPrompt({ callRecord: { ...callRecord, transcript }, plan, brief, metrics }), plain, 'no overlay, identical prompt');
    },
  },
  {
    name: 'practice call analysis: the unprepared question is named with its own judging rule, and an absent field leaves the prompt unchanged',
    async run() {
      const plain = buildReviewPrompt({ callRecord, plan, brief, metrics });
      assert.doesNotMatch(plain, /not among the prepared answers/u);
      const asked = 'Tell me about a time a launch went wrong.';
      const named = buildReviewPrompt({ callRecord: { ...callRecord, unpreparedQuestion: { text: asked, askedBy: 'A' } }, plan, brief, metrics });
      assert.ok(named.includes(asked));
      assert.match(named, /There is no prepared answer for it/u);
      assert.match(named, /on its structure, relevance and composure/u);
      assert.match(named, /never fault it for departing from prepared material/u);
      const viaPlan = buildReviewPrompt({ callRecord: { ...callRecord, setup: { plan: { questions: [{ number: 1 }, { number: 0, text: asked }] } } }, plan, brief, metrics });
      assert.ok(viaPlan.includes(asked));
    },
  },
  {
    name: 'practice call analysis: the unprepared note is judged only if the transcript shows it was reached',
    async run() {
      const named = buildReviewPrompt({ callRecord: { ...callRecord, unpreparedQuestion: { text: 'Which game system would you change?', askedBy: 'A' } }, plan, brief, metrics });
      assert.match(named, /Judge it only if the transcript shows the interviewer actually reached it/u);
      assert.match(named, /If the transcript never shows it being asked, say nothing about it and give it no score/u);
    },
  },
  {
    name: 'practice call analysis: chapter chat markers drop the candidate\'s typed lines and cut interviewer chat at a word with an ellipsis',
    async run() {
      const long = `${'word '.repeat(40)}end`;
      const chapters = buildChapters({
        transcript: [
          { speaker: 'interviewer', text: 'Q?', startMs: 0, endMs: 1000 },
          { speaker: 'candidate', text: 'My typed answer', startMs: 2000, endMs: 3000, channel: 'chat' },
          { speaker: 'interviewer', text: long, startMs: 4000, endMs: 5000, channel: 'chat' },
          { speaker: 'interviewer', text: 'Short note', startMs: 6000, endMs: 7000, channel: 'chat' },
        ],
        durationMs: 8000, reviewChapters: [{ questionTurnIndex: 0, title: 'Q' }],
        moments: [{ turnIndex: 1, label: 'Flagged typed answer', kind: 'moment' }],
      });
      const flat = chapters.flatMap(chapter => chapter.markers);
      assert.deepEqual(flat.map(marker => marker.label), ['Flagged typed answer', `Interviewer typed: ${'word '.repeat(24).trim()}…`, 'Interviewer typed: Short note']);
      const cutLabel = flat[1].label.slice('Interviewer typed: '.length);
      assert.ok(cutLabel.length <= 121 && cutLabel.endsWith('…') && !cutLabel.includes('wor…'), 'cut at a word boundary');
    },
  },
  (() => {
    const pool = Array.from({ length: 21 }, (_, at) => ({ id: `c${at + 1}`, question: `Pool question ${at + 1}?`, headline: `Headline ${at + 1}`, bullets: [`Point ${at + 1}`] }));
    const record = {
      ...callRecord, durationMs: 5_348_481, pausedMs: 4_766_985,
      pickedQuestions: [1, 7, 17], askedQuestions: [1, 17], answeredQuestions: [1, 17],
      unpreparedQuestion: { text: 'What action games have you played lately?', askedBy: 'A' },
      setup: { plan: { questions: [
        { number: 1, probes: ['Scope at the district'] }, { number: 7, probes: ['Why this role'] },
        { number: 0, text: 'What action games have you played lately?', probes: [] }, { number: 17, probes: ['Unreal exposure'] },
      ] } },
    };
    return {
      name: 'practice call analysis: the review is told the picked cards, what was asked, probes, scope and hedge rules, and the active length',
      async run() {
        const prompt = buildReviewPrompt({ callRecord: record, plan: pool, brief, metrics });
        const section = prompt.slice(prompt.indexOf('--- PICKED QUESTIONS'), prompt.indexOf('--- THE UNPREPARED QUESTION'));
        assert.ok(section.indexOf('card 1: Pool question 1?') < section.indexOf('card 7:') && section.indexOf('card 7:') < section.indexOf('card 0') && section.indexOf('card 0') < section.indexOf('card 17:'), 'plan order, number 0 where the plan put it');
        assert.match(section, /card 1: Pool question 1\?[\s\S]*engine: asked yes, answered yes[\s\S]*possible probes the planner wrote \(the transcript shows which were actually asked; an unasked one is not a question the candidate faced\): Scope at the district/u);
        assert.match(section, /card 7: Pool question 7\?[\s\S]*engine: asked no, answered no/u);
        assert.match(section, /card 17: Pool question 17\?[\s\S]*points: Point 17/u, 'plan numbers are 1-based pool indexes');
        assert.doesNotMatch(prompt, /Pool question 2\?/u, 'unpicked cards are not in the prompt');
        assert.doesNotMatch(prompt, /--- PLAN \(/u);
        assert.match(prompt, /card number is a card's identity/u);
        assert.match(prompt, /one entry per listed card, in the listed order, with the question copied exactly/u);
        assert.match(prompt, /Follow-ups and every other interviewer line .* go into moments/u);
        assert.match(prompt, /may appear only in the optional extension of that entry, never in improve and never as a gap/u);
        assert.match(prompt, /Quote the hedge \("perhaps", "maybe"/u);
        assert.match(prompt, /Priorities, improve, communication and delivery notes rest only on what the transcript shows[\s\S]*cut short, moved on from or ended, is never a priority, a gap or an improvement/u);
        assert.match(prompt, /difference in pace between answers is never a reason to praise or fault how dense/u);
        assert.match(prompt, /In that planned entry's improve, say in one sentence what the role needs, that this is a gap/u);
        assert.match(prompt, /length: 09:41 active\. The call was also paused for 79:26/u);
        assert.match(prompt, /paused time is excluded/u);
        assert.doesNotMatch(prompt, /length: 89:08/u);
        assert.match(prompt, /Never critique typos/u);
      },
    };
  })(),
  (() => {
    const pool = [{ question: 'Alpha?' }, { question: 'Beta?' }, { question: 'Gamma?' }];
    const picked = [
      { number: 1, question: 'Alpha?', asked: true, unprepared: false }, { number: 3, question: 'Gamma?', asked: false, unprepared: false },
      { number: 0, question: 'Unplanned?', asked: null, unprepared: true },
    ];
    const base = { overall: { score: 6, summary: 's' }, moments: [], communication: {}, priorities: [] };
    const entry = (question, asked, extra = {}) => ({ question, asked, ...(asked ? { score: 5, covered: 'c' } : {}), ...extra });
    const check = planned => checkReview({ feedback: { ...base, planned }, chapters: [], moments: [] }, transcript, picked);
    return {
      name: 'practice call analysis: checkReview holds planned to the picked cards (drop strays, fix order and asked, add or demand missing)',
      async run() {
        const fixed = check([entry('beta?', true), entry('  alpha?  ', true), entry('Unplanned?', true), entry('Alpha?', true)]);
        assert.deepEqual(fixed.review.feedback.planned.map(item => [item.question, item.asked]), [['Alpha?', true], ['Gamma?', false], ['Unplanned?', true]], 'Beta dropped, Alpha first once, Gamma added as unasked');
        assert.equal(fixed.review.feedback.planned[0].score, 5);
        const forced = check([entry('Alpha?', true), entry('Gamma?', true, { askedAs: 'x', improve: 'y' })]);
        assert.deepEqual(forced.review.feedback.planned[1], { question: 'Gamma?', asked: false, askedAs: '', score: null, covered: '', adapted: '', improve: '', extension: '' }, 'an unasked card keeps no judgement');
        assert.equal(forced.review.feedback.planned.length, 2, 'the unprepared entry is not invented');
        assert.match(check([entry('Gamma?', false)]).error, /no entry for card 1 \(«Alpha\?»\), which the call asked/u);
        assert.ok(checkReview({ feedback: { ...base, planned: [entry('Anything', true)] }, chapters: [], moments: [] }, transcript).review, 'without a picked list nothing is held back');
        void pool;
      },
    };
  })(),
  {
    name: 'practice call analysis: a typed-only call asks for one delivery line and empty pace, pauses, fillers and confidence, and no metrics',
    async run() {
      const typed = transcript.map(turn => (turn.speaker === 'candidate' ? { ...turn, channel: 'chat' } : turn));
      const prompt = buildReviewPrompt({ callRecord: { ...callRecord, transcript: typed }, plan, brief, metrics: { typedOnly: true, candidateTalkMs: 0 } });
      assert.match(prompt, /write one summary line saying exactly that/u);
      assert.match(prompt, /leave pace, pauses, fillers, confidence, interruptions, typedAnswers, fillerCount and wordsPerMinute out \(empty strings for the text ones\)/u);
      assert.match(prompt, /communication, leave pace, confidence and filler as empty strings/u);
      assert.match(prompt, /typed text is judged for content only/u);
      assert.doesNotMatch(prompt, /DETERMINISTIC METRICS/u);
      assert.doesNotMatch(prompt, /candidateTalkMs/u);
    },
  },
  {
    name: 'practice call analysis: a call answered by the candidate\'s voice is a spoken call: measured delivery, no typed wording, a generated line read like any other, and the interviewer\'s cut-in is visible',
    async run() {
      const voiced = [
        { speaker: 'interviewer', text: 'Tell me about a mistake.', startMs: 0, endMs: 3000 },
        { speaker: 'candidate', text: 'The short version is that I was wrong about the cache and we fixed', channel: 'chat', voiced: true, generated: true, interrupted: true, cutOffBy: 'interviewer', startMs: 4000, endMs: 12000 },
        { speaker: 'interviewer', text: 'Let me stop you there.', startMs: 11000, endMs: 13000 },
      ];
      const record = { ...callRecord, transcript: voiced, candidateProsody: [{ startMs: 4000, endMs: 12000, speechMs: 6000, wordsPerMinute: 130, voiced: true, pauses: [] }] };
      const prompt = buildReviewPrompt({ callRecord: record, plan, brief, metrics: { typedOnly: false, interviewerCutInCount: 1 } });
      assert.doesNotMatch(prompt, /HOW THE CANDIDATE ANSWERED/u, 'not a typed-only call');
      assert.doesNotMatch(prompt, /answered only by typing|every answer was typed/u);
      assert.match(prompt, /DETERMINISTIC METRICS/u);
      assert.match(prompt, /CANDIDATE PROSODY BY TURN/u);
      assert.doesNotMatch(prompt, /^\[\d+\] .*\(chat\)/mu, 'the voiced line is not marked as chat');
      assert.match(prompt, /\[1\] candidate 00:04-00:12 \(AI voice\):/u, 'a generated line reads as the candidate speaking, with its voice named');
      assert.match(prompt, /Judge both the same way and to the same standard, for content and for delivery alike/u, 'no special treatment for the AI voice');
      assert.match(prompt, /this answer was cut off by the interviewer.*the reason is not recorded/u);
      assert.doesNotMatch(prompt, /"voiced"|voiced: true|"generated"/iu);
      assert.doesNotMatch(prompt, /while the candidate typed/u);
      // A typed line next to it is still typed; the call is not typed-only.
      const mixed = buildReviewPrompt({ callRecord: { ...record, transcript: [...voiced, { speaker: 'candidate', channel: 'chat', text: 'typed bit', startMs: 14000, endMs: 14000 }] }, plan, brief, metrics: {} });
      assert.match(mixed, /^\[\d+\] candidate .*\(chat\)/mu);
      assert.doesNotMatch(mixed, /HOW THE CANDIDATE ANSWERED/u);
    },
  },
  {
    name: 'practice call analysis: the review sees the words actually sent, the cut-in reason, and a cut after a finished answer is not a cut-in',
    async run() {
      const turns = [
        { speaker: 'interviewer', text: 'Tell me about a mistake.', startMs: 0, endMs: 3000 },
        { speaker: 'candidate', text: 'I was wrong about the tale', sentText: 'I was wrong about the tail', channel: 'chat', voiced: true, generated: true, interrupted: true, cutOffBy: 'interviewer', cutInReason: 'probe', cutWhileSpeaking: true, startMs: 4000, endMs: 12000 },
        { speaker: 'interviewer', text: 'Say more about that.', startMs: 11000, endMs: 13000 },
        { speaker: 'candidate', text: 'All done here', channel: 'chat', voiced: true, generated: true, interrupted: true, cutOffBy: 'interviewer', cutInReason: 'enough', cutWhileSpeaking: false, startMs: 14000, endMs: 20000 },
      ];
      const prompt = buildReviewPrompt({ callRecord: { ...callRecord, transcript: turns }, plan, brief, metrics: {} });
      assert.match(prompt, /\[1\] candidate 00:04-00:12 \(AI voice\): I was wrong about the tail/u);
      assert.match(prompt, /recogniser heard it as: I was wrong about the tale/u);
      assert.match(prompt, /the interviewer's reason: probe/u);
      assert.match(prompt, /not a cut-in/u);
      assert.match(prompt, /Never print transcript turn numbers/u);
    },
  },
  {
    name: 'practice call analysis: every clock time the review sees is on the active clock, and a call without pauses is unchanged',
    async run() {
      const turns = [
        { speaker: 'interviewer', text: 'First question?', startMs: 0, endMs: 5000 },
        { speaker: 'candidate', text: 'An answer.', startMs: 25000, endMs: 30000, interrupted: true, cutOffBy: 'interviewer', cutInReason: 'probe' },
        { speaker: 'interviewer', speakerId: 'A', text: 'Go on.', startMs: 31000, endMs: 33000 },
      ];
      const paused = { ...callRecord, transcript: turns, durationMs: 40000, pausedMs: 10000, pauseSpans: [{ startMs: 10000, endMs: 20000 }],
        toneSamples: [{ atMs: 25000, arousal: 0.4, dominance: 0.5, valence: 0.6 }],
        screens: [{ atMs: 12000, endMs: 28000, title: 'Sum pairs', content: 'Given a list.' }],
        panel: [{ id: 'A', name: 'Dana' }, { id: 'B', name: 'John', joins: 'late', joinedAtMs: 26000 }] };
      const text = buildReviewPrompt({ callRecord: paused, plan, brief, metrics: { interviewerCutIns: [{ turnIndex: 1, atMs: 30000, reason: 'probe' }], answers: [{ index: 0, startMs: 25000, endMs: 30000, durationMs: 5000 }] } });
      assert.match(text, /\[1\] candidate 00:15-00:20:/u, 'a turn after the pause shows active time');
      assert.match(text, /\[2\] Dana 00:21-00:23:/u);
      assert.match(text, /shown at 00:10 \(during or after transcript turn \[0\]\), until 00:18/u, 'a time inside the pause is its start');
      assert.match(text, /^00:15 arousal 0\.4/mu);
      assert.match(text, /joined late at 00:16/u);
      assert.match(text, /"at": "00:20"/u, 'the cut-in time is on the same clock');
      assert.doesNotMatch(text, /"atMs": 30000/u);
      assert.match(text, /"start": "00:15"/u, 'an answer span in the metrics is on the same clock');
      assert.doesNotMatch(text, /"startMs": 25000/u);
      assert.match(text, /Every clock time in this prompt is on that active clock/u);
      assert.doesNotMatch(text, /include the pauses/u);
      const plain = buildReviewPrompt({ callRecord: { ...paused, pausedMs: 0, pauseSpans: [] }, plan, brief, metrics: {} });
      assert.match(plain, /\[1\] candidate 00:25-00:30:/u);
      assert.doesNotMatch(plain, /active clock/u);
    },
  },
  {
    name: 'practice call analysis: a voiced line with no channel is not live speech, so a call of voiced lines runs no transcription',
    async run() {
      const dir = await tempDir();
      try {
        const calls = { scribe: 0 };
        const record = { ...callRecord, transcript: [
          { speaker: 'interviewer', text: 'Question?', startMs: 0, endMs: 2000 },
          { speaker: 'candidate', text: 'Answer given by voice.', voiced: true, generated: true, startMs: 3000, endMs: 6000 },
        ] };
        assert.deepEqual(candidateAnswerKinds(record.transcript), { spoken: 1, live: 0, typed: 0, typedOnly: false });
        await analyzeCall({ callDir: dir, callRecord: record, plan, brief, deps: {
          transcribe: () => { calls.scribe += 1; return { words: [] }; },
          metrics: () => ({ typedOnly: false }),
          callText: () => review,
          now: () => '2026-11-08T10:05:00.000Z',
        } });
        assert.equal(calls.scribe, 0);
        assert.equal(candidateAnswerKinds([...record.transcript, { speaker: 'candidate', text: 'Live words.', startMs: 7000, endMs: 8000 }]).live, 1, 'a microphone line still counts');
      } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
    },
  },
  {
    name: 'practice call analysis: a closing turn that answers the candidate\'s question and says goodbye is split at the lead\'s farewell, a plain farewell is all Closing',
    run() {
      const seg = (speakerId, text) => ({ speakerId, text });
      const base = [
        { speaker: 'interviewer', text: 'First?', startMs: 0, endMs: 5000 },
        { speaker: 'candidate', text: 'Answer.', startMs: 5000, endMs: 20000 },
        { speaker: 'interviewer', text: 'Any questions?', startMs: 20000, endMs: 24000 },
        { speaker: 'candidate', text: 'One question: what is the team like?', startMs: 24000, endMs: 30000 },
      ];
      const reviewChapters = [{ questionTurnIndex: 0, title: 'First' }, { questionTurnIndex: 2, title: 'Candidate question' }];
      const merged = [...base, { speaker: 'interviewer', text: 'Glad. Over to you. Here is the answer. Thanks. Take care. Good meeting you.', startMs: 31000, endMs: 60000,
        segments: [seg('A', 'Glad.'), seg('B', 'Here is the answer.'), seg('A', 'Thanks. Take care.'), seg('B', 'Good meeting you.')] }];
      const titles = turns => buildChapters({ transcript: turns, reviewChapters, durationMs: 60000 }).map(chapter => [chapter.title, chapter.startMs, chapter.endMs]);
      // Turn 31000-60000 (29000 ms). Characters before the lead's farewell (index 2): 'Glad.' + 'Here is the answer.' = 24 of 59 (+ 'Thanks. Take care.' 18 + 'Good meeting you.' 17).
      const total = merged.at(-1).segments.reduce((sum, item) => sum + item.text.length, 0);
      const estimated = Math.round(31000 + (24 / total) * 29000);
      assert.deepEqual(titles(merged), [['First', 0, 20000], ['Candidate question', 20000, estimated], ['Closing', estimated, 60000]], 'the answer stays in the previous chapter, Closing starts at the lead\'s farewell');
      const timed = [...base, { ...merged.at(-1), segments: merged.at(-1).segments.map((item, index) => (index === 2 ? { ...item, startMs: 50000 } : item)) }];
      assert.deepEqual(titles(timed).slice(-2), [['Candidate question', 20000, 50000], ['Closing', 50000, 60000]], 'a recorded segment start is used over the estimate');
      const early = [...base, { ...merged.at(-1), segments: merged.at(-1).segments.map((item, index) => (index === 2 ? { ...item, startMs: 5 } : item)) }];
      assert.equal(titles(early).at(-1)[1], 31000, 'a recorded time outside the turn is clamped to it');
      const replyThenBye = [...base, { speaker: 'interviewer', text: 'Here is the answer. Thanks. Take care.', startMs: 31000, endMs: 41000, segments: [seg('A', 'Here is the answer.'), seg('B', 'Thanks. Take care.')] }];
      assert.equal(titles(replyThenBye).at(-1)[0], 'Closing', 'a lead who speaks only first leaves nothing to tell apart: the whole turn is Closing');
      const replyHandOverBye = [...base, { speaker: 'interviewer', text: 'x', startMs: 31000, endMs: 41000, segments: [seg('A', 'Over to you.'), seg('B', 'The answer is long.'), seg('A', 'Take care.')] }];
      const lastTwo = titles(replyHandOverBye).slice(-2);
      assert.equal(lastTwo[1][0], 'Closing');
      assert.ok(lastTwo[1][1] > 31000 && lastTwo[1][1] < 41000, 'a three-part turn is split too');
      const farewell = [...base, { speaker: 'interviewer', text: 'Thanks, take care.', startMs: 31000, endMs: 36000 }];
      assert.deepEqual(titles(farewell).at(-1), ['Closing', 31000, 60000], 'a pure farewell turn keeps Closing');
      const handOver = [...base, { speaker: 'interviewer', text: 'Thanks. Good meeting you.', startMs: 31000, endMs: 36000, segments: [seg('A', 'Thanks.'), seg('B', 'Good meeting you.')] }];
      assert.deepEqual(titles(handOver).at(-1), ['Closing', 31000, 60000], 'lead plus a colleague\'s goodbye is all Closing');
      const noVoices = [...base, { speaker: 'interviewer', text: 'x', startMs: 31000, endMs: 41000, segments: [{ text: 'Over to you.' }, { text: 'Take care.' }] }];
      assert.equal(titles(noVoices).at(-1)[1], 31000, 'segments without speaker ids are not split (no lead to find)');
      const afterAcknowledgement = [...base.slice(0, 3), { speaker: 'candidate', text: 'Nothing.', acknowledgement: true, startMs: 24000, endMs: 25000 }, merged.at(-1)];
      assert.equal(titles(afterAcknowledgement).at(-1)[1], 31000, 'no candidate question before it: the turn is not split');
    },
  },
  {
    name: 'practice call analysis: voiced answers are not transcribed (they are not on the candidate track) and the metrics get the synthetic baseline',
    async run() {
      const dir = await tempDir();
      try {
        const calls = { scribe: 0, metrics: [] };
        const record = { ...callRecord, voicedBaseline: { pitchRangeSt: 4 }, transcript: [
          { speaker: 'interviewer', text: 'Question?', startMs: 0, endMs: 2000 },
          { speaker: 'candidate', text: 'Answer given by voice.', channel: 'chat', voiced: true, startMs: 3000, endMs: 6000 },
        ] };
        await analyzeCall({ callDir: dir, callRecord: record, plan, brief, deps: {
          transcribe: () => { calls.scribe += 1; return { words: [] }; },
          metrics: request => { calls.metrics.push(request); return { typedOnly: false }; },
          callText: () => review,
          now: () => '2026-11-08T10:05:00.000Z',
        } });
        assert.equal(calls.scribe, 0, 'nothing live to transcribe');
        assert.deepEqual(calls.metrics[0].voicedBaselineSnapshot, { pitchRangeSt: 4 });
        const kinds = (await import('../../electron/practiceCall/analysis/reviewPrompt.js')).candidateAnswerKinds(record.transcript);
        assert.deepEqual(kinds, { spoken: 1, live: 0, typed: 0, typedOnly: false });
      } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
    },
  },
  (() => {
    const longQuestion = 'What do you assume an attacker can do in the boot path, and where do you draw the line between the platform and your own code? '.repeat(3).trim();
    const picked = [
      { number: 5, question: 'Alpha?', asked: true, unprepared: false }, { number: 0, question: longQuestion, asked: null, unprepared: true },
    ];
    const sentences = 'A sentence that says something useful about the answer. '.repeat(40);
    const base = { overall: { score: 6, summary: sentences }, moments: [], communication: {}, priorities: [] };
    const entry = (question, extra = {}) => ({ question, asked: true, score: 5, covered: 'c', ...extra });
    const reply = planned => ({ feedback: { ...base, planned }, chapters: [{ questionTurnIndex: 2, title: 'T'.repeat(130) }], moments: [] });
    return {
      name: 'practice call analysis: the host fills the planned questions from the picked cards and over-long model text is trimmed, not rejected',
      async run() {
        assert.ok(longQuestion.length > 300);
        // The model copied the plan's question wrongly (cut short) but the counts agree: position decides.
        const result = checkReview(reply([entry('Alpha?', { improve: sentences }), entry(longQuestion.slice(0, 120))]), transcript, picked);
        assert.equal(result.error, undefined, 'a mangled copy of a long question never fails validation');
        const planned = result.review.feedback.planned;
        assert.equal(planned[1].question, longQuestion, 'the plan\'s own question, whole');
        assert.ok(planned[0].improve.length <= PRACTICE_FEEDBACK_LIMITS.text && planned[0].improve.endsWith('.'), 'cut at a sentence end');
        assert.ok(result.review.feedback.overall.summary.length <= PRACTICE_FEEDBACK_LIMITS.long);
        assert.ok(result.review.chapters[0].title.length <= REVIEW_LIMITS.chapterTitle, 'chapter titles are cut too');
        assert.deepEqual(result.trimmed.map(item => item.path).sort(), ['chapters[0].title', 'overall.summary', 'planned[0].improve']);
        assert.deepEqual(result.trimmed.find(item => item.path === 'overall.summary'), { path: 'overall.summary', length: sentences.length, limit: PRACTICE_FEEDBACK_LIMITS.long });
        // Counts that differ leave the existing matching alone: an exact copy still matches by text.
        assert.equal(fillPlannedFromPicked([entry(longQuestion)], picked)[0].question, longQuestion);
        const stray = fillPlannedFromPicked([entry('Something else')], picked);
        assert.equal(stray[0].question, 'Something else', 'counts differ and nothing matches: left as it is');
        // A reordered reply is not guessed at: the mangled entry stays unmatched, so the reply is rejected and corrected
        // instead of one card's feedback being filed under another.
        const swapped = fillPlannedFromPicked([entry(longQuestion), entry('Al?')], picked);
        assert.deepEqual(swapped.map(item => item.question), [longQuestion, 'Al?']);
        // In plan order, a mangled copy takes the card at its own position.
        const mangled = fillPlannedFromPicked([entry('Al?'), entry(longQuestion)], picked);
        assert.deepEqual(mangled.map(item => item.question), ['Alpha?', longQuestion]);
        // Structural errors are still rejected, and every one is reported.
        const bad = checkReview({ feedback: { ...base, planned: [entry('Alpha?'), entry(longQuestion)], priorities: 'none' }, chapters: [{ questionTurnIndex: 99, title: 'x' }], moments: [{ turnIndex: 2, label: 'l', kind: 'nope' }] }, transcript, picked);
        assert.match(bad.error, /priorities.*chapters: 99 is not a transcript turn index.*moments: kind must be one of/u);
        assert.equal(checkReview({ feedback: base, chapters: 'x', moments: [] }, transcript).error.includes('chapters must be an array'), true);
      },
    };
  })(),
  { name: 'practice call analysis: a rejected reply is logged in full with its field lengths, and the correction names every violation', async run() {
    const dir = await tempDir();
    try {
      const prompts = [];
      const events = [];
      const huge = 'long words here '.repeat(500);
      const bad = { ...review, feedback: { ...reviewFeedback, overall: { score: 5, summary: huge }, priorities: 'none' }, chapters: [{ questionTurnIndex: 99, title: 'Nowhere' }], moments: [{ turnIndex: 3, label: 'x', kind: 'nope' }] };
      const replies = [bad, review];
      const result = await analyzeCall({ callDir: dir, callRecord, plan, brief, deps: {
        transcribe: () => ({ words }), metrics: () => metrics, onEvent: (name, fields) => events.push({ name, fields }),
        callText: request => { prompts.push(request.prompt); return replies.shift(); },
      } });
      assert.equal(result.analysis.status, 'ready');
      assert.match(prompts[1], /priorities[\s\S]*chapters: 99 is not a transcript turn index[\s\S]*moments: kind must be one of/u);
      const rejected = events.find(event => event.name === 'review-reply' && event.fields.outcome === 'rejected').fields;
      assert.equal(rejected.fieldLengths['feedback.overall.summary'], huge.length);
      assert.equal(rejected.replyText.join('') + events.filter(event => event.name === 'review-reply-text').flatMap(event => event.fields.replyText).join(''), JSON.stringify(bad), 'the whole reply, in pieces');
      assert.ok(rejected.replyText.every(piece => piece.length <= 1900));
      assert.ok(rejected.trimmed.some(item => item.path === 'overall.summary'), 'what was trimmed is logged even on a rejected reply');
      const accepted = events.find(event => event.name === 'review-reply' && event.fields.outcome === 'accepted').fields;
      assert.equal(accepted.replyText.join(''), JSON.stringify(review));
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  } },
  { name: 'practice call analysis: the length sentence of the prompt is generated from the validator limits', async run() {
    const sentence = lengthLimits();
    for (const limit of [PRACTICE_FEEDBACK_LIMITS.long, PRACTICE_FEEDBACK_LIMITS.text, PRACTICE_FEEDBACK_LIMITS.short, PRACTICE_FEEDBACK_LIMITS.priorities, PRACTICE_FEEDBACK_LIMITS.moments, REVIEW_LIMITS.chapterTitle, REVIEW_LIMITS.momentLabel, REVIEW_LIMITS.chapters]) assert.ok(sentence.includes(String(limit)), `the sentence states ${limit}`);
    assert.ok(buildReviewPrompt({ callRecord, plan, brief, metrics }).includes(sentence));
    assert.equal(REVIEW_SCHEMA.properties.chapters.items.properties.title.maxLength, REVIEW_LIMITS.chapterTitle);
    assert.doesNotMatch(sentence, /rejected whole/u);
  } },
  { name: 'practice call analysis: a re-run without the recording skips transcription, says so, and plans from the retry context; a failed run keeps that context', async run() {
    const dir = await tempDir();
    try {
      const prompts = [];
      const events = [];
      let transcribed = 0;
      const record = { ...callRecord, pickedQuestions: [18], askedQuestions: [18], answeredQuestions: [18], setup: { plan: { questions: [{ number: 18, probes: [] }] } } };
      const context = retryContext([{ number: 18, question: 'Q18?', unprepared: false, card: { question: 'Q18?', headline: 'Head 18' } }, { number: 0, question: 'U?', unprepared: true, card: null }], brief);
      assert.deepEqual(context, { role: { title: 'Product engineer', company: 'Discord' }, pool: { 18: { question: 'Q18?', headline: 'Head 18' } } });
      const plan18 = planFromRetryContext(context);
      assert.equal(plan18.length, 18); assert.deepEqual(plan18[17], { question: 'Q18?', headline: 'Head 18' }); assert.deepEqual(plan18[0], {});
      const failed = await analyzeCall({ callDir: dir, callRecord: record, retry: context, deps: {
        audioAvailable: false, transcribe: undefined, metrics: () => metrics, onEvent: (name, fields) => events.push({ name, fields }),
        callText: request => { prompts.push(request.prompt); return { nothing: true }; },
      } });
      assert.equal(transcribed, 0);
      assert.deepEqual(events.find(event => event.name === 'transcription').fields, { skipped: 'no-audio' });
      assert.match(prompts[0], /TRANSCRIPTION NOTE[\s\S]*no longer kept/u);
      assert.match(prompts[0], /card 18: Q18\?[\s\S]*headline: Head 18/u, 'the card comes from the retry context');
      assert.match(prompts[0], /role: Product engineer at Discord/u);
      assert.equal(failed.analysis.status, 'failed');
      assert.deepEqual(failed.analysis.retry, context, 'a failed review keeps what a re-run needs');
      assert.equal((await readAnalysis(dir)).retry.pool[18].headline, 'Head 18');
      const ok = await analyzeCall({ callDir: dir, callRecord: record, retry: context, deps: { audioAvailable: false, metrics: () => metrics, callText: () => review } });
      assert.equal(ok.analysis.status, 'ready');
      assert.equal('retry' in ok.analysis, false, 'a ready analysis carries no retry context');
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  } },
  {
    name: 'practice call analysis: a technical topic shows its exercise, typing spans are the recorded ones, and a hang-up in the goodbyes is not called early (call-mwuj4kjg)',
    run() {
      const topic = '[Technical topic, not a fixed question] Ruby. If you pick this, make up your own question or hands-on exercise on this topic, different from one you would have asked on an earlier call.';
      const record = { pickedQuestions: [1], askedQuestions: [1], answeredQuestions: [1], setup: { plan: { questions: [{ number: 1, probes: [] }], problems: [{ question: 1, parts: [{ title: 'Net revenue by currency' }] }] } } };
      assert.equal(pickedCards(record, [{ question: topic }])[0].question, 'Ruby: Net revenue by currency');
      assert.equal(pickedCards({ ...record, setup: { plan: { questions: [{ number: 1 }] } } }, [{ question: topic }])[0].question, 'Ruby');
      assert.deepEqual(typingSpans([{ atMs: 1000, text: 'a' }, { atMs: 20000, text: 'ab' }], undefined, [{ startMs: 1000, endMs: 34000 }]).length, 1);
      assert.equal(typingSpans([{ atMs: 1000, text: 'a' }, { atMs: 20000, text: 'ab' }]).length, 2, 'an older record infers them');
      assert.match(buildReviewPrompt({ callRecord: { reason: 'candidate', transcript: [] }, plan: [], brief: {}, metrics: {} }), /had already thanked them or taken their leave, the call was complete/u);
    },
  },
  {
    // Call of 2026-11-26 (call-mwx4sj3o): the review was told one pad language for a Go exercise and a regex one, read
    // 15 s of silent typing between two wand lines as talking while typing, scored a moment it called fine at 3, and
    // said "each answer" ended on an invitation when two of four did.
    name: 'practice call analysis: each exercise\'s pad language, typing with no speech, and a review that agrees with itself (call-mwx4sj3o)',
    run() {
      const callRecord = { reason: 'interviewer', transcript: [
        { speaker: 'interviewer', text: 'Write it in the pad.', startMs: 0, endMs: 5000 },
        { speaker: 'candidate', text: 'So I cut on the first equals.', startMs: 83310, endMs: 173965, voiced: true, generated: true, lineSpans: [{ startMs: 83310, endMs: 99219 }, { startMs: 114210, endMs: 122845 }, { startMs: 130310, endMs: 138692 }, { startMs: 151510, endMs: 173965 }] },
      ], pad: { lang: '', typing: [{ startMs: 99671, endMs: 151286 }], snapshots: [
        { atMs: 50000, text: '', lang: 'Go' }, { atMs: 160000, text: 'func ParseKeyValue() {}' },
        { atMs: 217000, text: '', sheet: 2, lang: '' }, { atMs: 270000, text: '^(0|[1-9][0-9]*)$' },
      ] } };
      const text = buildReviewPrompt({ callRecord, plan: [], brief: {}, metrics: {} });
      assert.match(text, /--- CANDIDATE CODING PAD \(final text\) ---/u);
      assert.match(text, /Pad 1 \(language: Go\):/u);
      assert.match(text, /Pad 2 \(no language set\):/u);
      const silent = silentTypingSpans(callRecord.pad.typing, callRecord.transcript, ms => `${Math.round(ms / 1000)}`);
      assert.deepEqual(silent, ['100-114', '123-130', '139-151'], 'the stretches between the lines, none under 2 s');
      assert(text.includes('Of that, typing while the candidate said nothing'), 'listed for the review');
      assert.deepEqual(silentTypingSpans([{ startMs: 0, endMs: 10000 }], [{ speaker: 'candidate', startMs: 0, endMs: 10000 }]), [], 'typing all spoken over has no silent stretch');
      assert.match(text, /Agree with yourself: a moment whose note says what the candidate did was fine/u);
      assert.match(text, /Count before you generalise/u);
      assert.match(text, /fastest20sWindowWpm is estimated from words spread evenly over the answer/u);
      const old = buildReviewPrompt({ callRecord: { ...callRecord, pad: { lang: 'python', snapshots: [{ atMs: 1, text: 'x = 1' }] } }, plan: [], brief: {}, metrics: {} });
      assert.match(old, /--- CANDIDATE CODING PAD \(final text, language: python\) ---/u, 'an older record keeps its one label');
    },
  },
  {
    name: 'practice call analysis: a chapter for the candidate\'s next question starts at that question, and a moment in an AI-voice answer is placed in its line (call-mwuj4kjg)',
    run() {
      const turns = [
        { speaker: 'interviewer', text: 'Any questions?', startMs: 0, endMs: 2000 }, { speaker: 'candidate', text: 'How do you review code?', startMs: 3000, endMs: 6000 },
        { speaker: 'interviewer', text: 'Together. Anything else?', startMs: 7000, endMs: 40000 }, { speaker: 'candidate', text: 'What is on-call like?', startMs: 45000, endMs: 50000 },
        { speaker: 'interviewer', text: 'Quiet. Thanks, bye.', startMs: 51000, endMs: 60000 },
      ];
      const chapters = buildChapters({ transcript: turns, reviewChapters: [{ questionTurnIndex: 0, title: 'Review' }, { questionTurnIndex: 2, title: 'On call' }], durationMs: 60000 });
      assert.deepEqual(chapters.slice(0, 2).map(item => [item.title, item.startMs, item.endMs]), [['Review', 0, 45000], ['On call', 45000, 51000]]);
      const transcript = [{ speaker: 'candidate', voiced: true, sentText: 'one two three four five six', lineSpans: [{ startMs: 1000, endMs: 4000 }, { startMs: 30000, endMs: 33000 }] }];
      const at = momentAtMs({ turnIndex: 0, quote: 'five six' }, {}, transcript);
      assert(at >= 30000 && at <= 33000, String(at));
      assert.equal(momentAtMs({ turnIndex: 0, quote: 'five six' }, {}, [{ speaker: 'candidate', sentText: 'five six' }]), null);
    },
  },
  {
    name: 'practice call analysis: a close that takes several turns is one Closing chapter from its first turn (call-mwuj4kjg)',
    run() {
      const turn = (speaker, text, startMs, endMs) => ({ speaker, text, startMs, endMs });
      const base = [
        turn('interviewer', 'First?', 0, 5000), turn('candidate', 'Answer.', 5000, 20000),
        turn('interviewer', 'Any questions?', 20000, 24000), turn('candidate', 'What is the team like?', 24000, 30000),
        turn('interviewer', 'It is small. We pair a lot.', 31000, 40000), turn('candidate', 'That is all I wanted to ask, thanks.', 41000, 44000),
      ];
      const closing = turns => buildChapters({ transcript: turns, reviewChapters: [{ questionTurnIndex: 0, title: 'First' }, { questionTurnIndex: 2, title: 'Candidate question' }], durationMs: 60000 }).at(-1);
      const thanks = turn('interviewer', 'Thanks for coming in. The team will be in touch.', 45000, 49000);
      const bye = [turn('candidate', 'Thank you both, goodbye.', 50000, 52000), turn('interviewer', 'Bye now.', 53000, 54000)];
      assert.deepEqual([closing([...base, thanks, ...bye]).title, closing([...base, thanks, ...bye]).startMs], ['Closing', 45000], 'from the thanks, not from the last goodbye; the answer before it is not closing');
      assert.equal(closing([...base, thanks, bye[1]]).startMs, 45000, 'a candidate who said nothing back');
      assert.equal(closing([...base, thanks]).startMs, 45000, 'a close in one turn is as before');
      assert.equal(closing([...base, turn('interviewer', 'Anything else?', 45000, 46000), ...bye]).startMs, 53000, 'a turn that asks something is not the close');
    },
  },
  {
    name: 'practice call analysis: a farewell after a candidate turn that asked nothing is all Closing, and a connection-second opening is folded (call-mwttebvu)',
    run() {
      const seg = (speakerId, text) => ({ speakerId, text });
      const farewell = { speaker: 'interviewer', text: 'x', startMs: 31000, endMs: 41000, segments: [seg('A', 'Thanks for your time.'), seg('B', 'Good talking with you.'), seg('A', 'Have a good day.')] };
      const base = candidate => [
        { speaker: 'interviewer', text: 'First?', startMs: 0, endMs: 5000 },
        { speaker: 'candidate', text: 'Answer.', startMs: 5000, endMs: 20000 },
        { speaker: 'interviewer', text: 'Any questions?', startMs: 20000, endMs: 24000 },
        { speaker: 'candidate', startMs: 24000, endMs: 30000, ...candidate },
        farewell,
      ];
      const closingStart = turns => buildChapters({ transcript: turns, reviewChapters: [{ questionTurnIndex: 0, title: 'First' }, { questionTurnIndex: 2, title: 'Candidate question' }], durationMs: 60000 }).at(-1);
      assert.deepEqual([closingStart(base({ text: 'No, I think that covers it.' })).title, closingStart(base({ text: 'No, I think that covers it.' })).startMs], ['Closing', 31000], 'nothing asked: the whole turn is Closing');
      assert.equal(closingStart(base({ text: 'garbled', sentText: 'No, that covers it.' })).startMs, 31000, 'the sent text is what counts');
      assert.ok(closingStart(base({ text: 'garbled', sentText: 'What is the team like?' })).startMs > 31000, 'a question sent is answered by the first part');
      assert.ok(closingStart(base({ text: 'What is the team like?' })).startMs > 31000);
      // An opening of a second with no candidate speech belongs to the first chapter.
      const opening = [
        { speaker: 'interviewer', text: 'Hi, Jack?', startMs: 1100, endMs: 3000 },
        { speaker: 'candidate', text: 'Yes.', startMs: 3200, endMs: 4000 },
        { speaker: 'interviewer', text: 'Tell me about yourself.', startMs: 4500, endMs: 6000 },
        { speaker: 'candidate', text: 'I build things.', startMs: 7000, endMs: 20000 },
        { speaker: 'interviewer', text: 'Thanks, bye.', startMs: 21000, endMs: 25000 },
      ];
      const titles = (turns, anchors) => buildChapters({ transcript: turns, reviewChapters: anchors, durationMs: 25000 }).map(chapter => [chapter.title, chapter.startMs, chapter.endMs]);
      assert.deepEqual(titles(opening, [{ questionTurnIndex: 0, title: 'Greeting' }]).at(0), ['Greeting', 0, 21000], 'a 1.1 s opening is folded into the first chapter');
      const spoken = [{ speaker: 'candidate', text: 'Hello?', startMs: 200, endMs: 900 }, ...opening];
      assert.deepEqual(titles(spoken, [{ questionTurnIndex: 1, title: 'Greeting' }]).at(0), ['Opening', 0, 1100], 'candidate speech keeps the opening');
      const long = opening.map(turn => ({ ...turn, startMs: turn.startMs + 5000, endMs: turn.endMs + 5000 }));
      assert.equal(titles(long, [{ questionTurnIndex: 0, title: 'Greeting' }]).at(0)[0], 'Opening', 'a long opening stays');
    },
  },
  {
    name: 'practice call analysis: a flagged moment lands where its quoted words were said, else at the start of its turn',
    run() {
      const spoken = 'so I start here and then I only load fifteen at the very end because it is the base register';
      const words = spoken.split(' ').map((text, at) => ({ text, startMs: 10000 + at * 400 }));
      const at = quote => momentAtMs({ turnIndex: 1, quote }, { 1: words });
      assert.equal(at('I only load 15 at the very end'), 10000 + 6 * 400, 'a misheard number does not matter');
      assert.equal(at('So I start here'), 10000);
      assert.equal(at('nothing like this was said'), null);
      assert.equal(at(undefined), null);
      const transcript = [{ speaker: 'interviewer', text: 'Go.', startMs: 0, endMs: 5000 }, { speaker: 'candidate', text: spoken, startMs: 10000, endMs: 20000 }];
      const marks = buildChapters({ transcript, reviewChapters: [{ questionTurnIndex: 0, title: 'Q' }], moments: [{ turnIndex: 1, label: 'A', kind: 'moment', atMs: 12800 }, { turnIndex: 1, label: 'B', kind: 'moment', atMs: null }], durationMs: 20000 }).flatMap(chapter => chapter.markers);
      assert.deepEqual(marks.map(mark => [mark.label, mark.atMs]), [['B', 10000], ['A', 12800]]);
    },
  },
  {
    name: 'practice call analysis: the review is given the pad typing spans and rules on typing, panels, voiced answers and conditional points (call-mwttebvu)',
    run() {
      const record = {
        ...callRecord,
        transcript: callRecord.transcript.map((turn, index) => (index === 1 ? { ...turn, voiced: true } : turn)),
        panel: [{ id: 'A', name: 'Dana' }, { id: 'B', name: 'John', joins: 'late', joinedAtMs: 26000 }],
        pad: { lang: 'python', snapshots: [{ atMs: 0, text: '' }, { atMs: 15000, text: 'a' }, { atMs: 17000, text: 'ab' }, { atMs: 19000, text: 'abc' }, { atMs: 19500, text: 'abc' }, { atMs: 30000, text: 'abcd' }] },
        pauseSpans: [{ startMs: 5000, endMs: 10000 }],
      };
      const text = buildReviewPrompt({ callRecord: record, plan: { cards: [] }, metrics: { answers: [{ index: 0, turnIndexes: [1], wordsPerMinute: 236.1 }, { index: 1, turnIndexes: [3], wordsPerMinute: 120 }] }, wordsByTurn: {} });
      assert.match(text, /When the candidate was typing in the pad \(active clock, stretches of changes\): 00:10-00:14, 00:25\n/u, 'spans are on the active clock, merged, the gap splits them');
      assert.match(text, /judged only from the typing spans listed with the pad[\s\S]*say nothing about whether they narrated/u);
      assert.match(text, /can only state conditionally[\s\S]*is never a priority/u);
      assert.match(text, /only when a candidate line shows it, and then you name what they said/u);
      assert.match(text, /"voice": "AI voice",\n\s+"index": 0/u, 'the answer made of voiced lines is named as such');
      assert.match(text, /"voice": "own voice",\n\s+"index": 1/u, 'and the microphone answer as the candidate\'s own');
      assert.match(text, /^\[1\] candidate .* \(AI voice\):/mu);
      assert.match(text, /^\[3\] candidate .* \(own voice\):/mu);
      assert.match(text, /The voice is never a reason to score higher or lower/u);
      assert.doesNotMatch(text, /never coach them and never make them a priority/u, 'the AI voice is judged on delivery too');
      const given = buildReviewPrompt({ callRecord: { ...callRecord, pad: { snapshots: [{ atMs: 1000, text: '' }, { atMs: 1000, text: 'GIVEN', starter: true }, { atMs: 9000, text: 'GIVEN\nMINE' }] } }, plan: { cards: [] }, metrics: {}, wordsByTurn: {} });
      assert.match(given, /opened with this code already in it[^\n]*neither credited nor faulted/u);
      assert.match(given, /stretches of changes\): 00:09\n/u, 'the given code is not typing');
      const quiet = buildReviewPrompt({ callRecord: { ...callRecord, pad: { snapshots: [{ atMs: 1, text: 'x' }] } }, plan: { cards: [] }, metrics: {}, wordsByTurn: {} });
      assert.equal(quiet.includes('Two voices:'), false, 'no voiced line, no voice rule');
      assert.doesNotMatch(quiet, /^\[\d+\] candidate .*own voice/mu, 'nor any voice mark');
      const none = buildReviewPrompt({ callRecord: { ...callRecord, pad: { snapshots: [{ atMs: 1, text: '' }] } }, plan: { cards: [] }, metrics: {}, wordsByTurn: {} });
      assert.equal(none.includes('typing in the pad'), false, 'no pad text, no typing line');
    },
  },
];
