import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assert } from './testHelpers.js';
import {
  buildInterviewBrief, buildInterviewGeneralAnswers, buildInterviewPreparedAnswers, captureInterviewPreparationBundle,
  loadInterviewPreparedAnswerBank, publishInterviewPreparedAnswers, publishInterviewPreparedBrief,
  publishTypedJobBundle, registerInterviewPreparationHandlers, validateInterviewBriefAssessment,
} from '../../electron/ipc/interviewPreparation.js';
import { answerBankRecordId, buildInterviewAnswerEvidence, inspectInterviewAnswerCards, isInterviewAnswerBank } from '../../electron/ipc/interviewAnswerBank.js';
import { canonicalizeGeneratedUntrustedBoundaryNonces } from '../../electron/ipc/nonApiAi.js';
import { deriveInterviewResumeConsistency, resumeCoverage } from '../../electron/ipc/interviewResumeCoverage.js';

// No model is reachable from this suite: later pipeline steps degrade to their warnings.
const syntheticAiTransport = { callText: async () => { throw new Error('Synthetic transport has no reply queued.'); }, callRaw: async () => { throw new Error('Synthetic transport has no reply queued.'); } };
const snapshotId = 'a'.repeat(64);
const canonicalJobUrl = 'https://jobs.example.test/interview';
const TOPICS = ['deployment automation', 'release validation', 'documentation', 'data migration', 'integration', 'operations', 'testing', 'planning', 'reporting', 'support', 'monitoring', 'tooling'];
const snapshot = { snapshotId, profile: { roles: [{ id: 'r1', title: 'Engineer', employer: 'Fixture Labs' }],
  achievements: TOPICS.map((topic, index) => ({ id: `a${index + 1}`, roleId: 'r1',
    claim: `${index ? '' : 'Led deployment automation. '}I maintained the ${topic} system and created a ${topic} guide. I tested the ${topic} system against a documented checklist. I reviewed the ${topic} guide with internal staff. I automated the ${topic} status report for internal staff.`,
    evidenceSegmentIds: [`segment-${String(index + 1).padStart(4, '0')}`] })), projects: [], otherEvidence: [] } };
const COMPANY_FACT = 'Example Studio builds free tools for teams.';
const research = `${COMPANY_FACT} https://example.test/about`;
const assessment = { role: { title: 'Engineer', company: 'Example Studio', location: 'Remote', summary: '' },
  roleThemes: ['Release automation'], companyFacts: [{ fact: COMPANY_FACT, sourceUrl: 'https://example.test/about', sourceDate: 'unknown', evidenceQuote: COMPANY_FACT }],
  recentContext: [], likelyQuestions: ['How did you improve release automation?'], questionsToAsk: [], applicationPositioning: [], warnings: [] };

// The writer's own questions, one per card. Cards 2 and 3 ask why, card 11 is the introduction and card 4
// a project walkthrough (an ordinary card now). Five are general and seven belong to the posting.
const INTENTS = [
  ['posting', 'other', 'What else about your approach to release automation should we hear?', ['Is there anything about your background you would like to add?']],
  ['posting', 'other', 'Which of your experiences fits this engineer role best?', ['What experience could you bring to this role?']],
  ['posting', 'motivation', 'What draws you to this role?', ['Why does this position appeal to you?']],
  ['posting', 'motivation', 'Why would you like to work at Example Studio?', ['What interests you about Example Studio as a company?']],
  ['general', 'other', 'Walk me through a piece of work you are proud of.', ['Describe one piece of work from start to finish.']],
  ['general', 'problem', 'Tell me about a time something got hard and how you handled it.', ['What is a difficult situation you worked through?']],
  ['posting', 'priority', 'How do you decide what to do first when releases collide?', ['How do you handle competing demands on your time?']],
  ['general', 'collaboration', 'How do you work with people who see a problem differently?', ['Describe your approach to teamwork.']],
  ['general', 'disagreement', 'Describe a time you disagreed with someone you worked with.', ['How do you handle a conflict with a teammate?']],
  ['posting', 'leadership', 'How do you help the people around you grow?', ['What does supporting teammates look like for you?']],
  ['posting', 'problem', 'Walk me through how you would approach a messy release problem.', ['What steps do you take when a system misbehaves?']],
  ['general', 'intro', 'Can you give me a quick introduction to who you are professionally?', ['Tell us a little about your background.']],
].map(([set, kind, question, variants]) => ({ set, kind, question, variants }));
// What the writer returns when Prepare writes one tab only: the General tab alone, or the posting's alone.
// The same twelve cards, each in the one set asked for; the cards that were the introduction and the why cards
// become ordinary cards of the posting set, and the General tab holds no why card.
const PLAIN = { 'What draws you to this role?': 'What would you want an interviewer to know about you?', 'Why would you like to work at Example Studio?': 'What are you hoping to find in your next role?' };
const INTENTS_POSTING_ONLY = INTENTS.map(intent => ({ ...intent, set: 'posting',
  ...(intent.kind === 'intro' ? { kind: 'other', question: 'Which part of this engineer role would you want to start with?', variants: ['What would you work on first in this role?'] } : {}) }));
const INTENTS_GENERAL_ONLY = INTENTS.map(intent => ({ ...intent, set: 'general',
  ...(intent.kind === 'motivation' ? { kind: 'other', question: PLAIN[intent.question], variants: ['What matters most to you in a team?'] } : {}) }));

// The answer set a fixture's writer returns when only one tab is asked for.
const ONE_TAB = new WeakMap();
async function fixture(root, { typed = null } = {}) {
  const directory = path.join(root, 'bundle');
  if (!typed) await fs.promises.mkdir(directory);
  if (!typed) await fs.promises.writeFile(path.join(directory, 'Application.html'), `<section data-ic-document-panel="resume"><main><h2>Experience</h2><h3>Engineer · Fixture Labs</h3><p>May 2022 – June 2025</p><ul>${snapshot.profile.achievements.map(item => `<li>${item.claim}</li>`).join('')}</ul></main></section>`);
  if (!typed) await fs.promises.writeFile(path.join(directory, 'Original Job Listing.md'), '# Engineer\n\n**Company:** Example Studio\n**Location:** Remote\n\n---\n\nRelease automation.');
  // A typed source stores only a listing: no application file and no résumé text.
  const captured = typed ? (await publishTypedJobBundle({ result: typed, userDataPath: root })).bundle : await captureInterviewPreparationBundle({ directory, userDataPath: root });
  const bundle = JSON.parse(await fs.promises.readFile(path.join(root, 'interview-helper-artifacts', `${captured.artifactId}.json`), 'utf8'));
  const brief = validateInterviewBriefAssessment(assessment, { rawResearch: research, bundle, snapshotId, canonicalJobUrl, bundleArtifactId: captured.artifactId });
  const projection = buildInterviewAnswerEvidence({ snapshot, brief, bundle });
  const evidence = projection.filter(item => item.kind === 'career');
  const motivation = projection.find(item => item.kind === 'research' && item.text === COMPANY_FACT);
  const statement = (item, text) => ({ text, evidenceIds: [item.id], quotes: [{ evidenceId: item.id, quote: item.text }] });
  const build = intents => {
    const made = { cards: intents.map((intent, index) => {
      const topic = TOPICS[index]; const item = evidence[index];
      const why = intent.kind === 'motivation'; const intro = intent.kind === 'intro';
      const headline = why ? `This ${index === 2 ? 'role' : 'company'} interests me because ${COMPANY_FACT}`
        : `I maintained the ${topic} system and created a ${topic} guide.`;
      const first = `I tested the ${topic} system against a documented checklist.`;
      const second = intro ? `This role interests me because ${COMPANY_FACT}` : `I reviewed the ${topic} guide with internal staff.`;
      const example = `I automated the ${topic} status report for internal staff.`;
      return { id: `card-${index}`, set: intent.set, kind: intent.kind, question: intent.question, variants: [...intent.variants], thinEvidence: true, extensions: [],
        headline: statement(why ? motivation : item, headline), bullets: [first, second].map((text, bullet) => ({ stage: 'point', ...statement(intro && bullet === 1 ? motivation : item, text) })), example: statement(item, example),
        consistency: { consistentWithResume: true, resumeQuote: item.text } };
    }) };
    for (const card of made.cards) {
      card.consistency = typed ? { consistentWithResume: false, resumeQuote: '' } : deriveInterviewResumeConsistency([card.headline, ...card.bullets, card.example], evidence, bundle.applicationPositioning.resume);
      assert(typed || card.consistency?.consistentWithResume, 'each synthetic prepared card has a genuine captured résumé match');
    }
    return made;
  };
  const value = build(INTENTS);
  ONE_TAB.set(value, { posting: build(INTENTS_POSTING_ONLY), general: build(INTENTS_GENERAL_ONLY) });
  return { captured, bundle, brief, value, args: { nodeId: 'interview-node', snapshotId, canonicalJobUrl, bundleArtifactId: captured.artifactId, manualAiRunId: 'interview-run' } };
}

const REVIEW_STAGES = ['qa-answer-entailment', 'qa-fact-check', 'qa-fact-verify'];
// The host makes no AI review of wording: a fake model that is asked for one fails the test.
function refuseReview(prompt, opts) {
  assert(!REVIEW_STAGES.includes(opts?.claudeStage) && !prompt.includes('INTERVIEW ANSWER ENTAILMENT REVIEW'), 'no semantic review or fact-check call is made');
}
function promptData(prompt, label) {
  const match = prompt.match(new RegExp(`<untrusted-${label}-[^>]+>\\n([\\s\\S]*?)\\n</untrusted-`));
  return match ? JSON.parse(match[1]) : null;
}
function sparseReply(value, prompt, opts) {
  const targets = promptData(prompt, 'interview-answer-failing-cards');
  if (targets) return { cards: targets.map(({ card }) => structuredClone(value.cards.find(item => item.id === card.id))) };
  // The writer is asked for the empty tab alone when only one is empty.
  const asked = opts?.responseSchema?.properties?.cards?.items?.properties?.set?.enum;
  return asked?.length === 1 ? ONE_TAB.get(value)?.[asked[0]] || value : value;
}
function answerReply(value, prompt, opts) {
  refuseReview(prompt, opts);
  const reply = sparseReply(value, prompt, opts);
  opts?.responseValidator?.(reply);
  return reply;
}

// The General writer's answer set: twelve general cards drawn from career text only. The introduction has no why-this-role line.
function careerOnlyReply() {
  const evidence = buildInterviewAnswerEvidence({ snapshot });
  const statement = (item, text) => ({ text, evidenceIds: [item.id], quotes: [{ evidenceId: item.id, quote: item.text }] });
  return { cards: INTENTS_GENERAL_ONLY.map((intent, index) => {
    const topic = TOPICS[index]; const item = evidence[index];
    return { id: `card-${index}`, set: 'general', kind: intent.kind, question: intent.question, variants: [...intent.variants], thinEvidence: true, extensions: [],
      headline: statement(item, `I maintained the ${topic} system and created a ${topic} guide.`),
      bullets: [`I tested the ${topic} system against a documented checklist.`, `I reviewed the ${topic} guide with internal staff.`].map(text => ({ stage: 'point', ...statement(item, text) })),
      example: statement(item, `I automated the ${topic} status report for internal staff.`),
      consistency: { consistentWithResume: false, resumeQuote: '' } };
  }) };
}

const TYPED_RESULT = { kind: 'generated', job: { title: 'Engineer', company: 'Example Studio', location: 'Remote' }, organization: 'Example Studio',
  listingText: 'Engineer at Example Studio. Release automation for a remote team.', jobUrl: `${canonicalJobUrl}?utm=typed#top`, notes: ['No open posting for this role was found, so this listing is generated.'] };

export default [
  {
    name: 'interview answer preparation: a typed generated listing resolves, passes brief validation and answer-bank bindings with no application documents',
    async run() {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-typed-job-'));
      try {
        const { args, value } = await fixture(root, { typed: TYPED_RESULT });
        const handlers = new Map(); const calls = []; const seenText = []; let answerPrompt = ''; let researchPrompt = ''; let assessmentPrompt = '';
        const loadSnapshot = async () => snapshot;
        const fakeTransport = { callText: async (prompt, opts) => { calls.push(['text', opts.claudeStage, opts.task, !!opts.responseSchema]); return { ok: true }; },
          callRaw: async (prompt, opts) => { calls.push(['raw', opts.claudeStage, opts.task]); return 'prose'; } };
        registerInterviewPreparationHandlers({ appInstance: { getPath: () => root }, registerHandler: (channel, handler) => handlers.set(channel, handler), aiTransport: fakeTransport,
          readTypedPage: async () => ({ ok: false }),
          typedJob: {
            resolveTypedJob: async ({ text, callText, readPage }) => {
              seenText.push(text); assert(typeof readPage === 'function', 'the resolver receives the composed page reader');
              await callText({ prompt: 'p1', claudeStage: 'typed-job-intake', task: 'typed-job-intake', schema: { type: 'object' } });
              await callText({ prompt: 'p2', claudeStage: 'typed-job-research', task: 'typed-job-research' });
              await callText({ prompt: 'p3', claudeStage: 'typed-job-listing', task: 'typed-job-listing' });
              return TYPED_RESULT;
            } },
          buildBrief: a => buildInterviewBrief({ ...a, callRaw: async prompt => { researchPrompt = prompt; return research; }, callText: async prompt => { assessmentPrompt = prompt; return assessment; } }),
          buildAnswers: a => buildInterviewPreparedAnswers({ ...a, loadSnapshot, callText: async (prompt, opts) => { answerPrompt = prompt; return answerReply(value, prompt, opts); } }),
          publishAnswers: a => publishInterviewPreparedAnswers({ ...a, loadSnapshot }),
          loadAnswers: a => loadInterviewPreparedAnswerBank({ ...a, loadSnapshot }),
        });
        const typedReply = await handlers.get('resolve-interview-typed-job')({}, { nodeId: 'interview-node', text: 'Engineer at Example Studio' });
        assert(seenText[0] === 'Engineer at Example Studio' && typedReply.kind === 'generated' && typedReply.notes.length === 1, 'the handler returns the kind and the notes');
        assert(typedReply.jobUrl === canonicalJobUrl, 'the session job URL is the canonical form: the typed link query and fragment are dropped');
        assert(JSON.stringify(calls) === JSON.stringify([['text', 'typed-job-intake', 'typed-job-intake', true], ['raw', 'typed-job-research', 'typed-job-research'], ['raw', 'typed-job-listing', 'typed-job-listing']]), `stages use the right transport entry points: ${JSON.stringify(calls)}`);
        assert(typedReply.bundle.artifactId === args.bundleArtifactId && typedReply.bundle.verification.status === 'typed-generated' && typedReply.bundle.displayName === 'Example Studio \u00B7 Engineer (generated listing)', 'a generated bundle reads as one');
        assert(/AI-generated stand-in/u.test(typedReply.bundle.integritySummary) && /^[a-f0-9]{64}$/u.test(typedReply.bundle.applicationArtifactDigest), 'the integrity text says what the source is and the digest is bound');
        const stored = JSON.parse(await fs.promises.readFile(path.join(root, 'interview-helper-artifacts', `${typedReply.bundle.artifactId}.json`), 'utf8'));
        assert(JSON.stringify(Object.keys(stored.digests)) === '["originalJobListing"]' && stored.applicationPositioning.resume === '' && stored.applicationPositioning.coverLetter === '', 'no application file is claimed and no application text exists');
        const reply = await handlers.get('build-interview-brief')({}, { ...args, bundleArtifactId: typedReply.bundle.artifactId });
        assert(reply.brief.inputs.applicationArtifactDigest === typedReply.bundle.applicationArtifactDigest && reply.answerBankAvailable && reply.answerCardCount === 12, 'brief validation and the answer-bank bindings accept a typed artifact');
        assert(reply.brief.warnings[0].includes('AI-generated stand-in') && reply.brief.applicationPositioning.length === 0, 'the sealed brief carries a plain warning and no application positioning');
        assert(researchPrompt.includes('AI-generated stand-in listing') && assessmentPrompt.includes('not the employer') && answerPrompt.includes('AI-generated stand-in listing') && answerPrompt.includes('consistentWithResume is false'), 'research, assessment and answer prompts say what the listing really is');
        const loaded = await handlers.get('load-interview-prepared-brief')({}, { nodeId: args.nodeId, briefRecordId: reply.briefRecordId, snapshotId, canonicalJobUrl, bundleArtifactId: typedReply.bundle.artifactId, bundleArtifactDigest: typedReply.bundle.applicationArtifactDigest });
        assert(loaded.answerBankAvailable && loaded.answerCardCount === 12, 'the sealed bank reloads against the typed artifact');
        const bank = await loadInterviewPreparedAnswerBank({ brief: reply.brief, userDataPath: root, snapshot });
        assert(bank.cards.every(card => card.consistency.consistentWithResume === false && card.consistency.resumeQuote === ''), 'every card reads as not verified against a résumé');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: exhausted repairs keep mechanically valid extensions without review and drop the invented metric',
    async run() {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-fallback-extensions-'));
      try {
        const { args, brief, value, bundle } = await fixture(root);
        const inputSnapshot = structuredClone(snapshot);
        inputSnapshot.profile.projects.push({ id: 'additional-release', name: 'Release migration', roleId: 'r1',
          description: 'I reviewed release feedback with staff. I tested rollback checklists with engineers. I documented migration requirements.',
          evidenceSegmentIds: ['segment-0099'] });
        const evidence = buildInterviewAnswerEvidence({ snapshot: inputSnapshot, brief, bundle });
        const source = evidence.find(item => item.entityId === 'additional-release');
        for (const targetIndex of [2, 3, 11]) {
          const invalid = structuredClone(value); const target = invalid.cards[targetIndex];
          if (targetIndex === 3) {
            // A thin intro may retain one separately research-cited reason;
            // approve the company frame without borrowing a role motive.
            invalid.cards[11].bullets = [{ stage: 'point', ...structuredClone(target.headline) }];
          }
          target.headline.text += ' with 997 widgets.';
          target.extensions = [
            { id: 'feedback', text: 'I reviewed release feedback with staff.', evidenceIds: [source.id] },
            { id: 'wrong-relationship', text: 'I reviewed rollback requirements with engineers.', evidenceIds: [source.id] },
            { id: 'invented-metric', text: 'I reduced rollback time by 90%.', evidenceIds: [source.id] },
          ];
          let generations = 0; const rounds = [];
          const { bank } = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root,
            loadSnapshot: async () => inputSnapshot, onValidationRound: round => rounds.push(round),
            callText: async (prompt, opts) => {
              refuseReview(prompt, opts);
              generations++; const reply = sparseReply(invalid, prompt);
              opts.responseValidator(reply); return reply;
            } });
          const rescued = bank.cards.find(card => card.id === target.id);
          assert(generations === 3 && bank.cards.length === 12 && !bank.droppedQuestions,
            'all exhausted draft rounds retain the full bank with no review call and no extra generation');
          assert(rescued.thinEvidence && rescued.extensions.map(point => point.id).join() === 'feedback,wrong-relationship',
            'mechanically valid optional points survive without review while the invented metric is dropped without losing its card');
          assert(rescued.extensions[0].quotes[0].quote === source.text && isInterviewAnswerBank(bank),
            'the retained point seals with the whole bound source and all ordinary bank guards');
          assert(rounds.filter(round => ['fallback', 'final'].includes(round.phase)).every(round => {
            const review = round.fallbackExtensionReviews?.find(item => item.cardId === target.id);
            return review?.submittedCount === 2 && review.rejectedCount === 0 && review.retainedCount === 2 && review.unreviewedDroppedCount === 0;
          }), 'fallback and final diagnostics count submitted and retained points without silently dropping material');
        }
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: compact extensions are hydrated from the full source and mechanically valid points are kept without review',
    async run() {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-extension-entailment-'));
      try {
        const { args, brief, value, bundle } = await fixture(root);
        const inputSnapshot = structuredClone(snapshot);
        inputSnapshot.profile.projects.push({ id: 'additional-release', name: 'Release migration', roleId: 'r1',
          description: 'I reviewed release feedback with staff. I tested rollback checklists with engineers. I documented migration requirements.', evidenceSegmentIds: ['segment-0099'] });
        inputSnapshot.profile.projects.push({ id: 'additional-audit', name: 'Rollback audit', roleId: 'r1',
          description: 'I reviewed rollback requirements with engineers.', evidenceSegmentIds: ['segment-0100'] });
        const evidence = buildInterviewAnswerEvidence({ snapshot: inputSnapshot, brief, bundle });
        const source = evidence.find(item => item.entityId === 'additional-release');
        const supported = evidence.find(item => item.entityId === 'additional-audit');
        const point = (id, text, citation = source) => ({ id, text, evidenceIds: [citation.id] });
        value.cards[0].extensions = [point('wrong-relationship', 'I reviewed rollback requirements with engineers.'),
          point('correct-relationship', 'I reviewed rollback requirements with engineers.', supported),
          point('feedback', 'I reviewed release feedback with staff.'),
          point('invented-metric', 'I reduced rollback time by 90%.')];
        let generations = 0;
        const { bank } = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => inputSnapshot,
          callText: async (prompt, opts) => {
            refuseReview(prompt, opts);
            generations++; const reply = value;
            opts.responseValidator(reply); return reply;
          } });
        assert(generations === 1 && bank.cards.length === 12 && !bank.droppedQuestions,
          'a mechanically dropped extension cannot cause card repair, card omission or another generation step');
        assert(bank.cards[0].extensions.map(item => item.id).join() === 'wrong-relationship,feedback', 'only the invented metric drops mechanically; with no semantic review the first of two same-text points survives (its wording is not checked against the relationship the evidence states) and the duplicate is dropped');
        assert(bank.cards[0].extensions.every(item => item.quotes[0].quote === evidence.find(source => source.id === item.evidenceIds[0]).text), 'sealed points bind complete exact quotes reconstructed only by evidence ID');
        assert(JSON.stringify(bank.cards.slice(1)) === JSON.stringify(value.cards.slice(1)), 'other prepared cards remain unchanged');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: a genuine captured résumé match survives a repair reset and sealed reload',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-resume-sealed-recovery-'));
      try {
        const { args, brief, value } = await fixture(root);
        const reset = structuredClone(value); reset.cards[0].consistency = { consistentWithResume: false, resumeQuote: '' };
        let generations = 0;
        const mechanical = structuredClone(value); mechanical.cards[0].headline.text += ' with 997 widgets.';
        const { bank } = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => snapshot,
          callText: async (prompt, opts) => {
            refuseReview(prompt, opts);
            const reply = sparseReply(++generations === 1 ? mechanical : reset, prompt);
            opts.responseValidator(reply); return reply;
          } });
        assert(generations === 2 && bank.cards[0].consistency.consistentWithResume && bank.cards[0].consistency.resumeQuote,
          'the host retains a genuine captured match after a repair returns false and an empty quote');
        await publishInterviewPreparedBrief({ brief, userDataPath: root });
        await publishInterviewPreparedAnswers({ bank, brief, userDataPath: root, loadSnapshot: async () => snapshot });
        const loaded = await loadInterviewPreparedAnswerBank({ brief, userDataPath: root, snapshot });
        assert(JSON.stringify(loaded.cards[0].consistency) === JSON.stringify(bank.cards[0].consistency),
          'canonical captured résumé proof survives sealing, persistence and bound validation');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: captured HTML keeps first résumé bullet separate from role headings and wrapped spans',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-resume-block-capture-'));
      try {
        const directory = path.join(root, 'bundle');
        await fs.promises.mkdir(directory);
        await fs.promises.writeFile(path.join(directory, 'Application.html'), `<section data-ic-document-panel="resume"><main>
          <h2>Experience</h2><h3>Software Engineer · Fixture Labs</h3><p>May 2022 – June 2025</p>
          <ul><li><span>Built a full-stack intranet portal with a</span><span>React and TypeScript frontend.</span></li>
          <li>Maintained scheduled data integrations for internal staff.</li></ul>
          <p>Observed:</p><ul><li>Led external delivery.</li></ul>
          <p>Contact fixture@example.test or 555-123-4567.</p>
        </main></section>`);
        await fs.promises.writeFile(path.join(directory, 'Original Job Listing.md'), '# Engineer\n\n**Company:** Example Studio\n**Location:** Remote\n\n---\n\nFull-stack engineering.');
        const captured = await captureInterviewPreparationBundle({ directory, userDataPath: root });
        const bundle = JSON.parse(await fs.promises.readFile(path.join(root, 'interview-helper-artifacts', `${captured.artifactId}.json`), 'utf8'));
        const resume = bundle.applicationPositioning.resume;
        const quote = 'Built a full-stack intranet portal with a React and TypeScript frontend.';
        const evidence = [{ id: 'first-bullet', text: quote }];
        assert(resume.includes(`June 2025\u2029${quote}`) && !/[\p{Cc}\p{Cf}]/u.test(resume), 'paragraph separators preserve role and item boundaries without allowing control characters');
        assert(resume.includes('[redacted email]') && resume.includes('[redacted phone]') && !resume.includes('fixture@example.test'), 'each captured semantic block retains identity redaction');
        assert(resumeCoverage(quote, evidence, resume, true, [{ text: `I ${quote[0].toLowerCase()}${quote.slice(1)}`, evidenceIds: ['first-bullet'] }]), 'the first genuine résumé statement matches despite preceding role metadata and inline wrapping');
        assert(!resumeCoverage('Led external delivery.', [{ id: 'observed', text: 'Led external delivery.' }], resume, true, [{ text: 'I led external delivery.', evidenceIds: ['observed'] }]), 'a paragraph boundary after an observation colon cannot detach its qualifier');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: malformed sparse repairs retain approved cards and degrade within the round budget',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-malformed-repair-'));
      try {
        const { args, brief, value } = await fixture(root);
        const invalid = structuredClone(value); invalid.cards[0].headline.text += ' with 997 widgets.';
        let generations = 0;
        const { bank } = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => snapshot,
          callText: async (prompt, opts) => {
            refuseReview(prompt, opts);
            generations++; const reply = generations === 1 ? invalid : { cards: [] };
            opts.responseValidator(reply); return reply;
          } });
        assert(generations === 3 && bank.cards.length === 11 && bank.droppedQuestions[0] === value.cards[0].question, 'malformed repairs consume the bounded budget without discarding eleven approved cards');
        assert(JSON.stringify(bank.cards) === JSON.stringify(value.cards.slice(1)), 'malformed patches cannot alter any passing claim');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: host restores canonical quotes and warns about missing question shape',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-host-recovery-'));
      try {
        const { args, brief, value } = await fixture(root);
        const draft = structuredClone(value); const card = draft.cards[5];
        card.thinEvidence = false;
        for (const claim of [card.headline, ...card.bullets, card.example]) claim.quotes[0].quote = 'A cropped or incorrectly copied source.';
        let generations = 0;
        const { bank } = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => snapshot,
          callText: async (prompt, opts) => {
            generations++;
            return answerReply(draft, prompt, opts);
          } });
        const restored = bank.cards.find(item => item.id === card.id);
        assert(generations === 1 && bank.cards.length === 12,
          'host-owned quote restoration and an evidence warning do not need a model repair');
        assert(restored.thinEvidence && restored.headline.text === card.headline.text,
          'a factual deliverable without challenge evidence retains its speech with a thin-evidence warning');
        for (const claim of [restored.headline, ...restored.bullets, restored.example]) {
          assert(claim.quotes.every(quote => bank.evidence.some(source => source.id === quote.evidenceId && source.text === quote.quote)),
            'each restored quote must be the complete sealed source bound to the existing ID');
        }
        assert(card.headline.quotes[0].quote === 'A cropped or incorrectly copied source.' && !card.thinEvidence,
          'host recovery leaves the untrusted model response unchanged');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: quote recovery and evidence warnings cannot rescue number entity or candor failures',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-recovery-guards-'));
      try {
        const { args, brief, bundle, value } = await fixture(root);
        for (const kind of ['number', 'entity', 'candor', 'unbound']) {
          const inputSnapshot = structuredClone(snapshot); const draft = structuredClone(value); const card = draft.cards[5];
          card.thinEvidence = false;
          if (kind === 'number') card.headline.text = 'I maintained 997 operations systems and created the operations guide.';
          if (kind === 'entity') card.headline.text = 'I maintained the UnlistedCorp operations system and created an operations guide.';
          if (kind === 'candor') {
            const entity = inputSnapshot.profile.achievements[5];
            entity.claim = entity.claim.replaceAll('I ', 'We ') + ' We co-built the operations system with the other engineer.';
            const source = buildInterviewAnswerEvidence({ snapshot: inputSnapshot, brief, bundle }).find(item => item.entityId === entity.id);
            for (const claim of [card.headline, ...card.bullets, card.example]) {
              claim.evidenceIds = [source.id]; claim.quotes = [{ evidenceId: source.id, quote: 'A cropped source omitting the shared-work qualification.' }];
            }
          } else {
            for (const claim of [card.headline, ...card.bullets, card.example]) claim.quotes[0].quote = 'A cropped source.';
          }
          if (kind === 'unbound') {
            card.headline.evidenceIds = [`career-${'0'.repeat(64)}`];
            card.headline.quotes[0].evidenceId = card.headline.evidenceIds[0];
          }
          const rounds = []; let generations = 0;
          const { bank } = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => inputSnapshot,
            onValidationRound: round => rounds.push(round),
            callText: async (prompt, opts) => {
              generations++;
              return answerReply(draft, prompt, opts);
            } });
          const expected = `INTERVIEW_ANSWER_${{ number: 'NUMBER', entity: 'ENTITY', candor: 'CO_BUILT', unbound: 'CITATION' }[kind]}`;
          assert(generations === 3 && bank.cards.length === 11 && !bank.cards.some(item => item.id === card.id),
            `${kind}: a persistent factual failure is dropped after the bounded repairs`);
          assert(rounds.some(round => round.failingCards.some(item => item.id === card.id && item.issueCodes.includes(expected))),
            `${kind}: diagnostics retain the factual guard that rejected the card`);
          assert(isInterviewAnswerBank(bank), `${kind}: every surviving claim still passes the sealed bank guards`);
        }
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: two sparse repair rounds seal eight survivors and reject seven',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-floor-'));
      try {
        const { args, brief, value } = await fixture(root);
        for (const rejectedCount of [4, 5]) {
          const invalid = structuredClone(value);
          invalid.cards.filter((_, index) => ![2, 3, 4, 11].includes(index)).slice(0, rejectedCount)
            .forEach(card => { card.headline.text += ' with 997 widgets.'; });
          let generations = 0; const repairSizes = [];
          let result; let error;
          try {
            result = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => snapshot,
              callText: async (prompt, opts) => {
                refuseReview(prompt, opts);
                generations++; const reply = sparseReply(invalid, prompt); if (generations > 1) repairSizes.push(reply.cards.length);
                opts.responseValidator(reply); return reply;
              } });
          } catch (caught) { error = caught; }
          assert(generations === 3 && repairSizes.every(count => count === rejectedCount), 'exactly two repairs target only failing cards and no review call is made');
          if (rejectedCount === 4) {
            assert(!error && result.bank.cards.length === 8 && result.bank.droppedQuestions.length === 4 && isInterviewAnswerBank(result.bank), 'eight survivors seal with all omitted questions recorded');
            await publishInterviewPreparedBrief({ brief, userDataPath: root });
            const summary = await publishInterviewPreparedAnswers({ bank: result.bank, brief, userDataPath: root, loadSnapshot: async () => snapshot });
            const loaded = await loadInterviewPreparedAnswerBank({ brief, userDataPath: root, snapshot });
            assert(summary.answerCardCount === 8 && JSON.stringify(loaded.droppedQuestions) === JSON.stringify(result.bank.droppedQuestions), 'degraded metadata survives sealed publication and verified reload');
          } else assert(error?.correctionRuleIds?.includes('INTERVIEW_ANSWER_CARD_FLOOR') && !result, 'seven survivors fail Prepare without accepting a failing claim');
        }
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: the required intro survives exhausted repairs with fewer verified claims, and an ordinary card is dropped',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-required-intro-'));
      try {
        const { args, brief, value } = await fixture(root);
        const invalid = structuredClone(value);
        // Card 11 is the introduction; card 4 is a project walkthrough, an ordinary card that earlier versions also required.
        for (const index of [4, 11]) invalid.cards[index].headline.text += ' with 997 widgets.';
        let generations = 0;
        const { bank } = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => snapshot,
            callText: async (prompt, opts) => {
              refuseReview(prompt, opts);
              const reply = sparseReply(invalid, prompt);
              generations++;
              opts.responseValidator(reply);
              return reply;
            } });
        assert(generations === 3 && bank.cards.length === 11 && JSON.stringify(bank.droppedQuestions) === JSON.stringify([value.cards[4].question]),
          'the introduction survives two repairs by reusing claims that already passed the host checks, without any review handoff; the project card is dropped like any other');
        const verifiedClaims = value.cards.filter((_, index) => ![4, 11].includes(index))
          .flatMap(card => [card.headline, ...card.bullets, card.example])
          .map(({ text, evidenceIds, quotes }) => JSON.stringify({ text, evidenceIds, quotes }));
        const card = bank.cards.find(item => item.kind === 'intro');
        assert(card?.question === value.cards[11].question && card.set === 'general' && card?.thinEvidence && card.bullets.length === 0
          && !card.headline.text.includes('997') && card.headline.text === card.example.text, 'retain only a narrower verified claim and a visible thin-evidence warning');
        assert(verifiedClaims.includes(JSON.stringify(card.headline)), 'the host fallback must exactly preserve a claim that already passed the host checks against its own citations');
        assert(isInterviewAnswerBank(bank), 'a narrowed required card passes the sealed-bank guards');
        assert(!fs.existsSync(path.join(root, 'interview-helper-answer-banks')) && !fs.existsSync(path.join(root, 'interview-helper-answer-bindings')), 'building narrowed answers never publishes a partial bank');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: an introduction none of whose wording passes the question rule gets one more rewrite of its wording instead of ending the Prepare',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-wordless-intro-'));
      try {
        const { args, brief, value } = await fixture(root);
        const invalid = structuredClone(value);
        // The introduction's question and every variant hold a figure that could be a result, in the draft and in both repairs.
        const intro = invalid.cards[11];
        intro.question = 'How did you save $2 million before this role?'; intro.variants = ['What did you do to raise revenue by 40 percent?'];
        intro.headline.text += ' with 997 widgets.';
        const asked = [];
        const { bank } = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => snapshot,
          callText: async (prompt, opts) => {
            refuseReview(prompt, opts);
            const targets = promptData(prompt, 'interview-answer-failing-cards');
            asked.push(targets ? targets.map(({ card }) => card.id).join() : 'draft');
            const reply = sparseReply(invalid, prompt);
            // Only the last request, which is about nothing but this card's wording, is answered with wording that passes.
            if (asked.length === 4) reply.cards[0] = { ...reply.cards[0], question: value.cards[11].question, variants: [...value.cards[11].variants] };
            opts.responseValidator(reply);
            return reply;
          } });
        assert(asked.join('|') === 'draft|card-11|card-11|card-11', `one more repair for the introduction alone, after the two rounds: ${asked.join('|')}`);
        const card = bank.cards.find(item => item.kind === 'intro');
        assert(card && card.question === value.cards[11].question && card.thinEvidence && !card.headline.text.includes('997'), 'the introduction is kept with its new wording and a narrower claim that already passed');
        assert(isInterviewAnswerBank(bank), 'the sealed set holds it');
        // Wording that is refused again leaves nothing to keep, and the Prepare ends as an unsupported required answer always did.
        let failure = null; let calls = 0;
        await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => snapshot,
          callText: async (prompt, opts) => { calls++; const reply = sparseReply(invalid, prompt); opts.responseValidator(reply); return reply; } }).catch(error => { failure = error; });
        assert(calls === 4 && failure?.correctionRuleIds?.includes('INTERVIEW_ANSWER_REQUIRED_SAFE_CLAIM'), `a rewrite that is refused again ends the Prepare with the required-answer failure after a single extra call (${calls} calls, ${failure?.correctionRuleIds})`);
        // A card that is not required gets no such round.
        const ordinary = structuredClone(value); ordinary.cards[4].question = 'How did you save $2 million before this role?'; ordinary.cards[4].variants = ['What did you do to raise revenue by 40 percent?'];
        let ordinaryCalls = 0;
        const ordinaryResult = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => snapshot,
          callText: async (prompt, opts) => { ordinaryCalls++; const reply = sparseReply(ordinary, prompt); opts.responseValidator(reply); return reply; } });
        assert(ordinaryCalls === 3 && ordinaryResult.bank.cards.length === 11, 'an ordinary card with refused wording is repaired twice and then dropped, with no extra round');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: the writer is asked for the posting set only, and a saved answer set is reused for the empty posting tab',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-scoped-'));
      try {
        const { args, value } = await fixture(root);
        const handlers = new Map(); const loadSnapshot = async () => snapshot;
        let empty = []; const asked = []; const prompts = []; const filled = [];
        registerInterviewPreparationHandlers({ appInstance: { getPath: () => root }, registerHandler: (channel, handler) => handlers.set(channel, handler), aiTransport: syntheticAiTransport,
          buildBrief: a => buildInterviewBrief({ ...a, callRaw: async () => research, callText: async (_prompt, opts) => { opts.responseValidator(assessment); return assessment; } }),
          buildAnswers: a => { asked.push([...(a.sets || [])]); return buildInterviewPreparedAnswers({ ...a, loadSnapshot, callText: async (prompt, opts) => { prompts.push(prompt); return answerReply(value, prompt, opts); } }); },
          publishAnswers: a => publishInterviewPreparedAnswers({ ...a, loadSnapshot }),
          loadAnswers: a => loadInterviewPreparedAnswerBank({ ...a, loadSnapshot }),
          emptyQaScopes: async () => [...empty],
          mapDisclosures: async () => [], fillQa: async a => { filled.push({ scopes: [...a.scopes], cards: a.bank?.cards?.length || 0 }); return { foundation: { cards: [] }, company: { cards: [] } }; },
          fillApproaches: async () => {}, fillGaps: async () => {}, fillTopics: async () => {}, writeTopics: async () => ({ topics: [], technical: [] }), preparePractice: async () => {} });
        const run = request => handlers.get('build-interview-brief')({}, request);
        empty = ['company']; await run({ ...args });
        assert(asked.length === 1 && asked[0].join() === 'posting' && /write no general card/u.test(prompts[0]) && !prompts[0].includes('ALWAYS include exactly one intro card'), 'only the posting tab is empty: the writer is asked for posting cards, with no introduction');
        // General is no longer written by Prepare: an empty General tab alone leaves nothing to write, so the saved
        // posting set is only reported, no writer call is made and General is not asked for.
        empty = ['foundation'];
        const general = await run({ ...args, reuseExisting: true });
        assert(general.reused === true && general.qaKept === true && asked.length === 1, 'an empty General tab alone makes no writer call');
        // Both tabs empty: still only the posting set is asked for, and only the posting tab is filled.
        empty = ['foundation', 'company'];
        await run({ ...args });
        assert(asked.length === 1 || (asked.length === 2 && asked[1].join() === 'posting'), 'both tabs empty: the writer is still asked for the posting set alone');
        assert(asked.every(sets => sets.join() === 'posting') && prompts.every(prompt => /write no general card/u.test(prompt) && !prompt.includes('ALWAYS include exactly one intro card')), 'the writer is never asked for a general card or an introduction');
        assert(filled.every(item => item.scopes.join() === 'company'), 'the fill is limited to the posting tab');
        // A saved posting set serves the empty posting tab.
        empty = ['company']; const before = asked.length;
        const reused = await run({ ...args, reuseExisting: true });
        assert(reused.reused === true && asked.length === before && !Object.hasOwn(reused, 'bank'), 'a saved posting set is reused for an empty posting tab');
        const last = filled.at(-1);
        assert(last.scopes.join() === 'company' && last.cards >= 8, `the empty posting tab is filled from the saved set (${JSON.stringify(last)})`);
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: an exhausted why headline retains a separately cited research bullet in a thin fallback',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-why-fallback-'));
      try {
        const { args, brief, value } = await fixture(root);
        const invalid = structuredClone(value);
        invalid.cards[2].headline.text += ' with 997 widgets.';
        const rejectedText = invalid.cards[2].headline.text;
        // Keep a separately approved role reason available. The company
        // interest frame must not rescue a failed why-role answer.
        value.cards[11].bullets[1].text = value.cards[11].bullets[1].text.replace('free tools', 'tools');
        let generations = 0;
        const { bank } = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => snapshot,
          callText: async (prompt, opts) => {
            refuseReview(prompt, opts);
            generations++; const reply = sparseReply(invalid, prompt);
            opts.responseValidator(reply); return reply;
          } });
        const why = bank.cards.find(card => card.id === value.cards[2].id);
        assert(generations === 3 && bank.cards.length === 12 && !bank.droppedQuestions,
          `a repeatedly failing why headline retains the card using claims that passed the host checks: ${JSON.stringify({ generations, count: bank.cards.length, dropped: bank.droppedQuestions })}`);
        assert(why?.thinEvidence && why.bullets.length === 1 && why.headline.text === why.example.text,
          'the warned fallback keeps one factual career connection and a separate research bullet');
        assert(why.bullets[0].evidenceIds.every(id => bank.evidence.some(source => source.id === id && source.kind === 'research')),
          'the fallback reason keeps its own sealed research citations');
        assert(![why.headline, ...why.bullets, why.example].some(claim => claim.text === rejectedText)
          && isInterviewAnswerBank(bank), 'the mechanically failing wording never enters the sealed fallback');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: banks and bindings retain only the newest 100 publications',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-retention-'));
      try {
        const { args, brief, bundle, value } = await fixture(root);
        const { bank } = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => snapshot, callText: async (prompt, opts) => answerReply(value, prompt, opts) });
        const publications = [];
        const publish = async index => {
          const selected = validateInterviewBriefAssessment({ ...assessment, roleThemes: [`Release automation ${index}`] }, {
            rawResearch: research, bundle, snapshotId, canonicalJobUrl, bundleArtifactId: args.bundleArtifactId,
          });
          const selectedBank = structuredClone(bank); selectedBank.inputs.briefId = selected.briefId;
          const current = buildInterviewAnswerEvidence({ snapshot, brief: selected, bundle });
          const replacements = new Map(selectedBank.evidence.filter(item => item.kind === 'research').map(item => [item.id,
            current.find(source => source.kind === 'research' && source.entityId === item.entityId && source.sourceField === item.sourceField && source.text === item.text)]));
          selectedBank.evidence = selectedBank.evidence.map(item => replacements.get(item.id) || item);
          for (const card of selectedBank.cards) for (const statement of [card.headline, ...card.bullets, card.example]) {
            statement.evidenceIds = statement.evidenceIds.map(id => replacements.get(id)?.id || id);
            statement.quotes = statement.quotes.map(quote => ({ ...quote, evidenceId: replacements.get(quote.evidenceId)?.id || quote.evidenceId }));
          }
          await publishInterviewPreparedBrief({ brief: selected, userDataPath: root });
          await publishInterviewPreparedAnswers({ bank: selectedBank, brief: selected, userDataPath: root, loadSnapshot: async () => snapshot });
          return { brief: selected, bank: selectedBank, recordId: answerBankRecordId(selectedBank) };
        };
        const bankDirectory = path.join(root, 'interview-helper-answer-banks');
        const bindingDirectory = path.join(root, 'interview-helper-answer-bindings');
        for (let index = 0; index < 100; index++) {
          const publication = await publish(index);
          publications.push(publication);
          const date = new Date(Date.UTC(2000, 0, 1, 0, 0, index));
          await fs.promises.utimes(path.join(bankDirectory, `${publication.recordId}.json`), date, date);
          await fs.promises.utimes(path.join(bindingDirectory, `${publication.brief.briefId}.json`), date, date);
        }
        // Republishing an immutable bank must renew its retention position;
        // otherwise the next Prepare can immediately evict the current bank.
        const renewed = publications[0];
        await publishInterviewPreparedAnswers({ bank: renewed.bank, brief: renewed.brief, userDataPath: root, loadSnapshot: async () => snapshot });
        const sentinel = path.join(root, 'outside-store.json');
        await fs.promises.writeFile(sentinel, 'retain outside contents');
        for (const directory of [bankDirectory, bindingDirectory]) {
          await fs.promises.writeFile(path.join(directory, '.in-progress.tmp'), 'pending publication');
          await fs.promises.writeFile(path.join(directory, 'notes.json'), 'unrelated');
          await fs.promises.symlink(sentinel, path.join(directory, `${'f'.repeat(64)}.json`));
        }
        const newest = await publish(100);
        for (const directory of [bankDirectory, bindingDirectory]) {
          const records = (await fs.promises.readdir(directory, { withFileTypes: true })).filter(entry => entry.isFile() && /^[a-f0-9]{64}\.json$/u.test(entry.name));
          assert(records.length === 100, 'both sealed bank and binding stores must stay capped at 100 records');
          assert(await fs.promises.readFile(path.join(directory, '.in-progress.tmp'), 'utf8') === 'pending publication'
            && await fs.promises.readFile(path.join(directory, 'notes.json'), 'utf8') === 'unrelated'
            && (await fs.promises.lstat(path.join(directory, `${'f'.repeat(64)}.json`))).isSymbolicLink(), 'retention must ignore temporary, unrelated and symlink entries');
        }
        assert(!fs.existsSync(path.join(bankDirectory, `${publications[1].recordId}.json`))
          && !fs.existsSync(path.join(bindingDirectory, `${publications[1].brief.briefId}.json`)), 'both oldest bank and binding records must expire');
        assert(await fs.promises.readFile(sentinel, 'utf8') === 'retain outside contents', 'retention must not touch a symlink target outside the store');
        const load = publication => loadInterviewPreparedAnswerBank({ brief: publication.brief, userDataPath: root, snapshot });
        assert(await load(publications[1]) === null, 'the oldest publication must expire rather than accumulate forever');
        assert((await load(renewed))?.cards.length === 12 && (await load(newest))?.cards.length === 12, 'renewed and newest prepared helpers must retain loadable banks');
        return { retainedBanks: 100, retainedBindings: 100 };
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: generation seals answers with no review call and without changing the brief contract',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-prep-'));
      try {
        const { args, value } = await fixture(root);
        const tasks = []; let answerPrompt; let answerValidator;
        const handlers = new Map();
        const loadSnapshot = async () => snapshot;
        registerInterviewPreparationHandlers({ appInstance: { getPath: () => root }, registerHandler: (channel, handler) => handlers.set(channel, handler), aiTransport: syntheticAiTransport,
          buildBrief: args => buildInterviewBrief({ ...args, callRaw: async (_prompt, opts) => { tasks.push(opts.task); return research; }, callText: async (_prompt, opts) => { tasks.push(opts.task); opts.responseValidator(assessment); return assessment; } }),
          buildAnswers: args => buildInterviewPreparedAnswers({ ...args, loadSnapshot, callText: async (prompt, opts) => { tasks.push(opts.task); answerPrompt = prompt; answerValidator = opts.responseValidator; return answerReply(value, prompt, opts); } }),
          publishAnswers: args => publishInterviewPreparedAnswers({ ...args, loadSnapshot }),
          loadAnswers: args => loadInterviewPreparedAnswerBank({ ...args, loadSnapshot }),
        });
        const reply = await handlers.get('build-interview-brief')({}, args);
        assert(tasks.join(',') === 'interview-brief-research,interview-brief-assessment,interview-answer-bank', 'Prepare must generate the answers in one call after the two no-candidate research steps, with no review step');
        assert(reply.answerBankAvailable && reply.answerCardCount === 12 && !Object.hasOwn(reply, 'bank') && !JSON.stringify(reply.brief).includes('Fixture Labs'), 'only an opaque readiness summary reaches the canvas; career answers never enter the brief');
        assert(answerPrompt.includes('Release automation') && answerPrompt.includes('Led deployment automation.') && answerPrompt.includes('interview-answer-submitted-positioning') && !answerPrompt.includes('evidenceSegmentContents'), 'job themes, restricted approved evidence and captured positioning drive selection');
        const bad = structuredClone(ONE_TAB.get(value).posting); bad.cards[0].bullets[0].text += ' Saved $1 million.';
        assert(answerValidator(bad).cards.length === 12, 'transport accepts internal drafts so card truth failures reach the sparse host loop');
        const invalid = inspectInterviewAnswerCards(bad.cards, { snapshot, brief: reply.brief,
          bundle: JSON.parse(await fs.promises.readFile(path.join(root, 'interview-helper-artifacts', `${args.bundleArtifactId}.json`), 'utf8')),
          canonicalJobUrl, bundleArtifactId: args.bundleArtifactId }).failures;
        assert(invalid.some(issue => /NUMBER/u.test(issue.rule) && issue.instruction.includes('million')), 'host still rejects unsupported numbers and names the worker’s offending value');
        const loaded = await handlers.get('load-interview-prepared-brief')({}, { nodeId: args.nodeId, briefRecordId: reply.briefRecordId, snapshotId, canonicalJobUrl, bundleArtifactId: args.bundleArtifactId, bundleArtifactDigest: reply.brief.inputs.applicationArtifactDigest });
        assert(loaded.answerBankAvailable && loaded.answerCardCount === 12, 'host-verified bank readiness survives a renderer reload');
        return { tasks, cards: reply.answerCardCount };
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: Prepare runs the technical-topics step after Q&A fill, remembers the finished preparation and reuses it only on request',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-reuse-'));
      try {
        const { args, value, bundle } = await fixture(root);
        const handlers = new Map(); const loadSnapshot = async () => snapshot;
        const order = []; const warnings = []; let aiCalls = 0; let topicRequest = null; let failTopics = false;
        const register = overrides => registerInterviewPreparationHandlers({ appInstance: { getPath: () => root }, registerHandler: (channel, handler) => handlers.set(channel, handler), aiTransport: syntheticAiTransport,
          logWarning: message => warnings.push(message),
          buildBrief: a => buildInterviewBrief({ ...a, callRaw: async () => { aiCalls++; return research; }, callText: async (_prompt, opts) => { aiCalls++; opts.responseValidator(assessment); return assessment; } }),
          buildAnswers: a => buildInterviewPreparedAnswers({ ...a, loadSnapshot, callText: async (prompt, opts) => { aiCalls++; return answerReply(value, prompt, opts); } }),
          publishAnswers: a => publishInterviewPreparedAnswers({ ...a, loadSnapshot }),
          loadAnswers: a => loadInterviewPreparedAnswerBank({ ...a, loadSnapshot }),
          mapDisclosures: async () => { order.push('disclosures'); return []; },
          fillQa: async () => { order.push('qa'); return { foundation: { cards: [{ question: 'Tell me about yourself.' }] }, company: { cards: [] } }; },
          fillApproaches: async () => { order.push('approaches'); },
          preparePractice: async () => { order.push('practice'); },
          fillTopics: async request => { order.push('topics'); if (failTopics) throw new Error('topics down'); topicRequest = request; },
          writeTopics: async () => ({ topics: [], technical: [] }),
          ...overrides });
        register({});
        const run = request => handlers.get('build-interview-brief')({}, request);
        // reuseExisting is validated as a boolean and nothing else changes in the request shape.
        let rejected = false; try { await run({ ...args, reuseExisting: 'yes' }); } catch (error) { rejected = error instanceof TypeError; }
        assert(rejected, 'a non-boolean reuseExisting is refused');
        const none = await run({ ...args, reuseExisting: true });
        assert(!none.reused && aiCalls > 0, 'with no finished preparation, reuseExisting runs a normal Prepare');
        assert(order.join() === 'disclosures,qa,approaches,topics,practice', `topics run after the Q&A fill and before practice, got ${order.join()}`);
        assert(typeof topicRequest.generate === 'function' && topicRequest.nodeId === args.nodeId, 'the topics step gets a generator for this node');
        const bundleOnDisk = JSON.parse(await fs.promises.readFile(path.join(root, 'interview-helper-artifacts', `${args.bundleArtifactId}.json`), 'utf8'));
        assert(bundleOnDisk && bundle, 'the posting bundle exists for the topics step');
        const indexFiles = await fs.promises.readdir(path.join(root, 'interview-helper-prepared-index'));
        assert(indexFiles.length === 1, 'rememberPrepared writes one index entry after a successful Prepare');
        const callsBefore = aiCalls; order.length = 0;
        const reused = await run({ ...args, reuseExisting: true });
        assert(reused.reused === true && reused.briefRecordId === none.briefRecordId && reused.answerBankAvailable === true && reused.answerCardCount === 12, `reuse returns the finished preparation, got ${JSON.stringify({ ...reused, brief: undefined })}`);
        // Both tabs are empty here (the stand-in fill writes nothing), so the saved set is what they are written from.
        assert(aiCalls === callsBefore && order.join() === 'qa,approaches,topics,practice', `reuse makes no AI call and writes the empty tabs from the saved set, got ${order.join()}`);
        const again = await run({ ...args });
        assert(!again.reused && aiCalls > callsBefore, 'Prepare again (reuseExisting false) always runs');
        for (const changed of [{ snapshotId: 'c'.repeat(64) }, { canonicalJobUrl: 'https://jobs.example.test/other' }]) {
          const miss = await run({ ...args, ...changed, reuseExisting: true }).catch(error => error);
          assert(!miss.reused, `a different ${Object.keys(changed)[0]} is not reused`);
        }
        failTopics = true;
        const warned = await run({ ...args });
        assert(warned.qaWarning === 'Technical topics could not be listed this time; add your own in the Q&A panel.' && warned.answerBankAvailable, 'a failing topics step leaves a warning and keeps the prepared answers');
        assert(warnings.some(message => message.includes('technical topics skipped')), 'the failure is logged');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: Prepare writes Q&A only for the tabs with no cards, writes no answer set when both have cards, and calls no AI when the inputs are already prepared',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-empty-tabs-'));
      try {
        const { args, value } = await fixture(root);
        const handlers = new Map(); const loadSnapshot = async () => snapshot;
        const order = []; const scoped = {}; let aiCalls = 0; let answerCalls = 0; let empty = []; let changed = 0; const asked = []; let duringAnswers = null;
        const step = name => async request => { order.push(name); scoped[name] = request.scopes; };
        registerInterviewPreparationHandlers({ appInstance: { getPath: () => root }, registerHandler: (channel, handler) => handlers.set(channel, handler), aiTransport: syntheticAiTransport,
          buildBrief: a => buildInterviewBrief({ ...a, callRaw: async () => { aiCalls++; return research; }, callText: async (_prompt, opts) => { aiCalls++; opts.responseValidator(assessment); return assessment; } }),
          buildAnswers: a => buildInterviewPreparedAnswers({ ...a, loadSnapshot, callText: async (prompt, opts) => { aiCalls++; answerCalls++; duringAnswers?.(); return answerReply(value, prompt, opts); } }),
          publishAnswers: a => publishInterviewPreparedAnswers({ ...a, loadSnapshot }),
          loadAnswers: a => loadInterviewPreparedAnswerBank({ ...a, loadSnapshot }),
          emptyQaScopes: async request => { asked.push(request.company); return [...empty]; },
          mapDisclosures: async () => { order.push('disclosures'); return []; },
          fillQa: async request => { order.push('qa'); scoped.qa = request.scopes; return { foundation: { cards: [{ question: 'Tell me about yourself.' }] }, company: { cards: [] } }; },
          fillApproaches: step('approaches'), fillGaps: step('gaps'),
          fillTopics: async () => { order.push('topics'); }, writeTopics: async () => ({ topics: [], technical: [] }),
          preparePractice: async () => { order.push('practice'); },
          onQaChanged: () => { changed += 1; } });
        const run = request => handlers.get('build-interview-brief')({}, request);
        // Both tabs have cards and these inputs were never prepared: the research is built, but no answer set
        // (it would be thrown away), and no Q&A step runs.
        const kept = await run({ ...args });
        assert(!kept.reused && kept.qaKept === true && kept.answerBankAvailable === false && kept.answerCardCount === 0 && aiCalls > 0 && answerCalls === 0,
          `a new preparation with both tabs holding cards is research only and says the tabs were kept, got ${JSON.stringify({ ...kept, brief: undefined, answerCalls })}`);
        assert(order.join() === 'qa,practice' && scoped.qa.length === 0 && changed === 0, `no Q&A writing step runs when no tab is empty, got ${order.join()}`);
        assert(asked.length === 2 && asked[0] === undefined && typeof asked[1] === 'string' && asked[1].length > 0, 'the tabs are checked before the run and again with the company name; with no empty tab there is no answer set to wait for');
        // A research-only preparation is not reused while a tab is empty: that tab needs answers.
        empty = ['company'];
        const needs = handlers.get('build-interview-brief');
        let refused = null;
        registerInterviewPreparationHandlers({ appInstance: { getPath: () => root }, registerHandler: (channel, handler) => { if (channel === 'build-interview-brief') refused = handler; }, aiTransport: syntheticAiTransport,
          buildBrief: async () => { throw new Error('research ran'); },
          loadAnswers: a => loadInterviewPreparedAnswerBank({ ...a, loadSnapshot }),
          emptyQaScopes: async () => [...empty] });
        const blocked = await refused({}, { ...args, reuseExisting: true }).catch(error => error);
        assert(blocked instanceof Error && !blocked.reused, 'reuseExisting with an empty tab does not reuse a research-only preparation');
        assert(needs === handlers.get('build-interview-brief'), 'the main handlers are untouched');
        empty = [];
        // The same inputs again: nothing to write and a saved preparation exists, so "Prepare again" calls no AI.
        const before = aiCalls; order.length = 0;
        const again = await run({ ...args });
        assert(again.reused === true && again.qaKept === true && again.briefRecordId === kept.briefRecordId && aiCalls === before && order.length === 0, 'both tabs with cards and a saved preparation: nothing is generated');
        // Only the posting tab is empty: every Q&A step runs for that tab alone.
        empty = ['company'];
        const posting = await run({ ...args });
        assert(!posting.reused && !Object.hasOwn(posting, 'qaKept') && aiCalls > before && answerCalls > 0 && posting.answerBankAvailable === true, 'an empty tab makes Prepare again run and write the answer set');
        assert(order.join() === 'disclosures,qa,approaches,topics,gaps,practice' && changed === 1, `the posting tab gets every step, got ${order.join()}`);
        for (const name of ['qa', 'approaches', 'gaps']) assert(scoped[name].join() === 'company', `${name} is limited to the empty tab`);
        // Only General is empty: Prepare no longer writes General, so it is research only and no Q&A step runs.
        empty = ['foundation']; order.length = 0;
        const generalOnly = await run({ ...args });
        assert(order.length === 0 && changed === 1 && generalOnly.qaKept === true, `General alone is not written by Prepare, got ${order.join()}`);
        // A first Prepare may still reuse while a tab is empty; it does not claim the tabs were kept.
        empty = ['company'];
        const first = await run({ ...args, reuseExisting: true });
        assert(first.reused === true && !Object.hasOwn(first, 'qaKept'), 'reuse with an empty tab leaves Prepare again able to write it');
        // A card added to the empty tab while the answer set is written keeps that tab as it is.
        empty = ['company']; order.length = 0; duringAnswers = () => { empty = []; };
        const raced = await run({ ...args });
        duringAnswers = null;
        assert(raced.qaKept === true && order.join() === 'qa,practice' && scoped.qa.length === 0, `the tabs are checked again after the answer set, got ${order.join()}`);
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: disclosed questions are matched with the saved General questions, and the practice order learns which question is the introduction',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-sets-'));
      try {
        const { args, value } = await fixture(root);
        const handlers = new Map(); const loadSnapshot = async () => snapshot;
        let empty = ['foundation', 'company']; let disclosure = null; let practice = null;
        registerInterviewPreparationHandlers({ appInstance: { getPath: () => root }, registerHandler: (channel, handler) => handlers.set(channel, handler), aiTransport: syntheticAiTransport,
          buildBrief: a => buildInterviewBrief({ ...a, callRaw: async () => research, callText: async (_prompt, opts) => { opts.responseValidator(assessment); return assessment; } }),
          buildAnswers: a => buildInterviewPreparedAnswers({ ...a, loadSnapshot, callText: async (prompt, opts) => answerReply(value, prompt, opts) }),
          publishAnswers: a => publishInterviewPreparedAnswers({ ...a, loadSnapshot }),
          loadAnswers: a => loadInterviewPreparedAnswerBank({ ...a, loadSnapshot }),
          emptyQaScopes: async () => [...empty],
          loadStoredQa: async () => ({ foundation: { cards: [{ question: 'What do you want to be asked about first?' }, { question: 'Tell me about yourself.' }] }, company: { cards: [] } }),
          mapDisclosures: async request => { disclosure = request; return []; },
          // What the Q&A files hold after the fill: the introduction carries the writer's kind; a hand-typed catalog question has none.
          fillQa: async () => ({ foundation: { cards: [{ question: value.cards[11].question, kind: 'intro' }, { question: value.cards[4].question, kind: 'other' }] }, company: { cards: [{ question: 'Tell me about yourself.' }, { question: value.cards[2].question }] } }),
          fillApproaches: async () => {}, fillGaps: async () => {}, fillTopics: async () => {}, writeTopics: async () => ({ topics: [], technical: [] }),
          preparePractice: async request => { practice = request; } });
        const run = request => handlers.get('build-interview-brief')({}, request);
        const saved = ['What do you want to be asked about first?', 'Tell me about yourself.'];
        await run({ ...args });
        const postingOnly = ONE_TAB.get(value).posting.cards.map(card => card.question);
        // Prepare writes the posting set alone, so every reported question is matched with the saved General questions.
        assert(JSON.stringify(disclosure.foundationQuestions) === JSON.stringify(saved) && JSON.stringify(disclosure.companyQuestions) === JSON.stringify(postingOnly),
          'both tabs empty: the writer is asked for the posting set alone and the mapping sees the saved General questions');
        assert(postingOnly.length === 12 && ONE_TAB.get(value).posting.cards.every(card => card.set === 'posting'), 'the posting-only answer set holds twelve posting cards');
        empty = ['company']; disclosure = null;
        await run({ ...args, reuseExisting: false });
        assert(JSON.stringify(disclosure.foundationQuestions) === JSON.stringify(saved) && disclosure.companyQuestions.length === 12,
          'with General already written, a reported question is matched with the saved General cards');
        assert(practice.opening.length === 2 && practice.opening.includes(value.cards[11].question) && practice.opening.includes('Tell me about yourself.')
          && practice.questions.length === 4, 'the practice order is told which questions are the introduction: by kind, or by the old wording when a card has no kind');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: stable resume prompt, no partial acceptance and cancellation before another handoff',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-resume-'));
      try {
        const { args, brief, value } = await fixture(root);
        const prompts = [];
        const run = selectedBrief => buildInterviewPreparedAnswers({ ...args, brief: selectedBrief, userDataPath: root, loadSnapshot: async () => snapshot,
          callText: async (prompt, opts) => { prompts.push(prompt); return answerReply(value, prompt, opts); } });
        await run(brief);
        await run({ ...brief, createdAt: '2026-01-01T00:00:00.000Z' });
        assert(canonicalizeGeneratedUntrustedBoundaryNonces(prompts[0]) === canonicalizeGeneratedUntrustedBoundaryNonces(prompts[1]), 'wall-clock brief publication must not change the durable answer-step identity on resume');
        await publishInterviewPreparedBrief({ brief, userDataPath: root });
        assert(await loadInterviewPreparedAnswerBank({ brief, userDataPath: root, snapshot }) === null, 'a research-only legacy brief must never gain unsealed candidate answers');
        assert(!fs.existsSync(path.join(root, 'interview-helper-answer-banks')) && !fs.existsSync(path.join(root, 'interview-helper-answer-bindings')), 'legacy lookup creates no answer store');
        const cancelled = new AbortController(); cancelled.abort(); let called = false;
        const rejected = await buildInterviewPreparedAnswers({ ...args, brief, signal: cancelled.signal, userDataPath: root, loadSnapshot: async () => snapshot, callText: async () => { called = true; return value; } }).then(() => false, () => true);
        assert(rejected && !called, 'a cancelled preparation must not start a third bridge handoff');
        const handlers = new Map();
        registerInterviewPreparationHandlers({ appInstance: { getPath: () => root }, registerHandler: (channel, handler) => handlers.set(channel, handler), aiTransport: syntheticAiTransport, buildBrief: async () => ({ brief }), buildAnswers: async () => { throw new Error('private provider/path diagnostic'); } });
        let failure; try { await handlers.get('build-interview-brief')({}, args); } catch (error) { failure = error; }
        assert(failure && !failure.message.includes('private provider') && !fs.existsSync(path.join(root, 'interview-helper-answer-bindings')), 'third-step failure returns fixed recovery text and cannot publish partial answers');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: a mechanical failure repairs only the failed card and passing cards stay unreviewed and unchanged',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-mechanical-correction-'));
      try {
        const { args, brief, value } = await fixture(root);
        const invalid = structuredClone(value); invalid.cards[0].headline.text += ' with 997 widgets.';
        const corrected = structuredClone(value);
        corrected.cards[0].headline.text = 'I created a deployment automation guide and maintained the deployment automation system.';
        const stages = []; let generations = 0; let correctionPrompt;
        const { bank } = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => snapshot,
          callText: async (prompt, opts) => {
            refuseReview(prompt, opts); stages.push(opts.claudeStage);
            generations += 1;
            if (generations > 1) correctionPrompt = prompt;
            const reply = sparseReply(generations === 1 ? invalid : corrected, prompt);
            opts.responseValidator(reply);
            return reply;
          } });
        assert(generations === 2 && stages[1] === 'qa-card-repair' && bank.cards[0].headline.text === corrected.cards[0].headline.text, 'a mechanical failure triggers exactly one repair call and the repaired card is accepted as written');
        assert(correctionPrompt.includes('cards[0].headline') && /INTERVIEW_ANSWER_NUMBER/u.test(correctionPrompt), 'correction must identify the claim path and failed rule');
        assert(promptData(correctionPrompt, 'interview-answer-failing-cards').length === 1 && !correctionPrompt.includes('COMPLETE bank'), 'repair must contain only the failed card');
        assert(JSON.stringify(bank.cards.slice(1)) === JSON.stringify(value.cards.slice(1)), 'all passing cards remain byte-for-byte unchanged');
        assert(!fs.existsSync(path.join(root, 'interview-helper-answer-banks')), 'building corrected answers alone must never publish a partial or accepted store record');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: mechanical failures are repaired within two rounds and persistent failures degrade, with no review call',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-bounded-correction-'));
      try {
        const { args, brief, value } = await fixture(root);
        const invalid = structuredClone(value); invalid.cards[0].headline.text += ' by 91%';
        let generations = 0; let correctionPrompt;
        const result = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => snapshot,
          callText: async (prompt, opts) => {
            refuseReview(prompt, opts);
            generations += 1;
            if (generations > 1) correctionPrompt = prompt;
            // Deliberately bypass the transport validator. The host must still
            // reject this response itself.
            return sparseReply(generations === 1 ? invalid : value, prompt);
          } });
        assert(result.bank.cards.length === 12 && generations === 2, 'one repair call fixes the failing card; nothing is reviewed');
        assert(correctionPrompt.includes('cards[0].headline') && /INTERVIEW_ANSWER_NUMBER/u.test(correctionPrompt), 'mechanical correction must identify the failed numeric rule and claim');
        assert(correctionPrompt.includes('91') && correctionPrompt.includes('never a template'), 'delta guidance names offending numbers and treats rejected wording as evidence');
        generations = 0;
        const stuck = structuredClone(invalid);
        const degraded = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => snapshot,
            callText: async (prompt, opts) => {
              refuseReview(prompt, opts);
              generations += 1; const reply = sparseReply(stuck, prompt);
              opts.responseValidator(reply);
              return reply;
            } });
        assert(degraded.bank.cards.length === 11 && generations === 3, 'after two repairs discard the unsupported card and keep eleven approved cards');
        assert(degraded.bank.droppedQuestions[0] === value.cards[0].question && isInterviewAnswerBank(degraded.bank), 'sealed degradation records the omitted question and passes every bank guard');
        assert(!fs.existsSync(path.join(root, 'interview-helper-answer-banks')) && !fs.existsSync(path.join(root, 'interview-helper-answer-bindings')), 'building candidates alone never publishes a store record');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: source bindings and unsafe private lookup records fail closed',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-binding-'));
      try {
        const { args, brief, bundle, value } = await fixture(root);
        await publishInterviewPreparedBrief({ brief, userDataPath: root });
        const { bank } = await buildInterviewPreparedAnswers({ ...args, brief, userDataPath: root, loadSnapshot: async () => snapshot, callText: async (prompt, opts) => answerReply(value, prompt, opts) });
        await publishInterviewPreparedAnswers({ bank, brief, userDataPath: root, loadSnapshot: async () => snapshot });
        const load = (extra = {}) => loadInterviewPreparedAnswerBank({ brief, userDataPath: root, snapshot, ...extra });
        assert((await load())?.cards.length === 12, 'an intact bound bank reloads');
        assert(await load({ snapshot: { ...snapshot, snapshotId: 'b'.repeat(64) } }) === null, 'changing the approved career pin invalidates the bank');
        const changed = validateInterviewBriefAssessment({ ...assessment, roleThemes: ['Changed role'] }, { rawResearch: research, bundle, snapshotId, canonicalJobUrl, bundleArtifactId: args.bundleArtifactId });
        await publishInterviewPreparedBrief({ brief: changed, userDataPath: root });
        assert(await load({ brief: changed }) === null, 'changed brief semantics cannot reuse another brief answer lookup');
        const file = path.join(root, 'interview-helper-answer-bindings', `${brief.briefId}.json`);
        const saved = await fs.promises.readFile(file);
        await fs.promises.unlink(file); await fs.promises.symlink(path.join(root, 'missing.json'), file);
        assert(await load() === null, 'a symlinked binding must not resolve');
        await fs.promises.unlink(file); await fs.promises.writeFile(file, 'x'.repeat(2049), { mode: 0o600 });
        assert(await load() === null, 'oversized binding is bounded before JSON parsing');
        await fs.promises.writeFile(file, saved);
        const replacement = structuredClone(bank); replacement.cards[0].headline.text = 'I created a deployment automation guide and maintained the deployment automation system.';
        await publishInterviewPreparedAnswers({ bank: replacement, brief, userDataPath: root, loadSnapshot: async () => snapshot });
        assert((await load()).cards[0].headline.text.startsWith('I created'), 'explicit repreparation atomically replaces a prior bank with the same semantic brief');
        await fs.promises.writeFile(file, 'corrupt', { mode: 0o600 });
        await publishInterviewPreparedAnswers({ bank, brief, userDataPath: root, loadSnapshot: async () => snapshot });
        assert((await load()).cards[0].headline.text === bank.cards[0].headline.text, 'a fresh validated Prepare repairs a corrupt lookup instead of retaining stale cards');
        const source = path.join(root, 'interview-helper-artifacts', `${args.bundleArtifactId}.json`);
        const tampered = JSON.parse(await fs.promises.readFile(source, 'utf8')); tampered.applicationPositioning.resume = 'Different submitted text.';
        await fs.promises.writeFile(source, JSON.stringify(tampered));
        assert(await load() === null, 'changed captured application content invalidates the bank through its content hash');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: the career-only writer asks for the General set from career text alone, with no brief, listing or why-this-role line, and seals nothing',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-general-writer-'));
      try {
        const reply = careerOnlyReply();
        const prompts = []; const schemas = []; const rounds = [];
        let bundleLoads = 0;
        const { bank } = await buildInterviewGeneralAnswers({ snapshotId, userDataPath: root, loadSnapshot: async () => snapshot,
          onValidationRound: round => rounds.push(round.phase),
          callText: async (prompt, opts) => { prompts.push(prompt); schemas.push(opts.responseSchema); opts.responseValidator(reply); return reply; } });
        assert(prompts.length === 1 && bundleLoads === 0, 'one call, no bundle');
        const prompt = prompts[0];
        for (const label of ['interview-answer-sealed-brief', 'interview-answer-original-listing', 'interview-answer-submitted-positioning', 'interview-answer-saved-general-questions']) {
          assert(!prompt.includes(label), `a career-only prompt has no ${label} block`);
        }
        assert(!prompt.includes('INTEREST LINES') && !/why this role/iu.test(prompt) && !/research brief/iu.test(prompt) && !prompt.includes('typed-posting'), 'no research, listing or interest-line instructions');
        assert(prompt.includes('ALWAYS include exactly one intro card') && /Every card is in the general set; write no posting card/u.test(prompt) && prompt.includes('no résumé is supplied'), 'the intro and the General set are asked for, with no résumé');
        assert(schemas[0].properties.cards.items.properties.set.enum.join() === 'general', 'the schema allows only general cards');
        assert(Object.keys(bank).sort().join() === 'cards,evidence' && bank.cards.length === 12 && bank.evidence.length > 0 && bank.evidence.every(item => item.kind === 'career'), 'the result is cards and the career evidence used, nothing sealed');
        assert(bank.cards.every(card => card.set === 'general' && card.consistency.consistentWithResume === false && card.consistency.resumeQuote === ''), 'every card is general and not résumé-consistent');
        assert(rounds.includes('final') && !isInterviewAnswerBank(bank) && (await fs.promises.readdir(root)).length === 0, 'no bank, binding or other store is written');
        // The introduction without a why line passes the career-only checks; with research given the same card fails INTRO_WHY.
        const intro = reply.cards.filter(card => card.kind === 'intro');
        assert(intro.length === 1 && inspectInterviewAnswerCards(reply.cards, { snapshot }, { sets: ['general'], floors: true }).failures.length === 0, 'a career-only introduction passes every check');
        const { brief, bundle, args } = await fixture(root);
        const withBrief = inspectInterviewAnswerCards(reply.cards, { snapshot, brief, bundle, canonicalJobUrl, bundleArtifactId: args.bundleArtifactId }, { sets: ['general'] }).failures;
        assert(withBrief.some(issue => issue.rule === 'INTERVIEW_ANSWER_INTRO_WHY'), 'with research given the introduction still needs its why-this-role line');
        // A snapshot that is not the requested one is refused before any call.
        let called = false;
        const refused = await buildInterviewGeneralAnswers({ snapshotId: 'b'.repeat(64), userDataPath: root, loadSnapshot: async () => snapshot, callText: async () => { called = true; } }).catch(error => error);
        assert(refused instanceof Error && !called, 'unavailable career data fails without a model call');
        await buildInterviewGeneralAnswers({ snapshotId, userDataPath: root, signal: AbortSignal.abort(), loadSnapshot: async () => snapshot, callText: async () => { called = true; } }).catch(() => {});
        assert(!called, 'a cancelled run makes no call');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: the career-only writer repairs, drops failing cards and keeps the eight-card floor',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-general-floor-'));
      try {
        for (const rejectedCount of [4, 5]) {
          const invalid = careerOnlyReply();
          invalid.cards.filter(card => card.kind !== 'intro').slice(0, rejectedCount).forEach(card => { card.headline.text += ' with 997 widgets.'; });
          let calls = 0; const repairSizes = [];
          let result; let error;
          try {
            result = await buildInterviewGeneralAnswers({ snapshotId, userDataPath: root, loadSnapshot: async () => snapshot,
              callText: async (prompt, opts) => {
                calls++;
                const targets = promptData(prompt, 'interview-answer-failing-cards');
                const reply = targets ? { cards: targets.map(({ card }) => structuredClone(invalid.cards.find(item => item.id === card.id))) } : invalid;
                if (targets) repairSizes.push(reply.cards.length);
                opts.responseValidator(reply); return reply;
              } });
          } catch (caught) { error = caught; }
          assert(calls === 3 && repairSizes.length === 2 && repairSizes.every(count => count === rejectedCount), `two repairs target only the failing cards (${calls} calls)`);
          if (rejectedCount === 4) assert(!error && result.bank.cards.length === 8 && result.bank.cards.some(card => card.kind === 'intro'), 'eight survivors are returned');
          else assert(error?.correctionRuleIds?.includes('INTERVIEW_ANSWER_CARD_FLOOR') && !result, 'seven survivors fail the run with the floor error');
        }
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
  {
    name: 'interview answer preparation: Prepare never asks for the General set and always hands the saved General questions to the writer',
    run: async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'interview-answer-no-general-'));
      try {
        const { args, value } = await fixture(root);
        const handlers = new Map(); const loadSnapshot = async () => snapshot;
        const requests = []; const prompts = []; const disclosures = [];
        const savedGeneral = ['Tell me about a project you are proud of.', 'How do you handle disagreement?'];
        registerInterviewPreparationHandlers({ appInstance: { getPath: () => root }, registerHandler: (channel, handler) => handlers.set(channel, handler), aiTransport: syntheticAiTransport,
          buildBrief: a => buildInterviewBrief({ ...a, callRaw: async () => research, callText: async (_prompt, opts) => { opts.responseValidator(assessment); return assessment; } }),
          buildAnswers: a => { requests.push({ sets: [...a.sets], savedGeneral: a.savedGeneral }); return buildInterviewPreparedAnswers({ ...a, loadSnapshot, callText: async (prompt, opts) => { prompts.push(prompt); return answerReply(value, prompt, opts); } }); },
          publishAnswers: a => publishInterviewPreparedAnswers({ ...a, loadSnapshot }),
          loadAnswers: a => loadInterviewPreparedAnswerBank({ ...a, loadSnapshot }),
          // Every scope is reported empty, General included: Prepare looks at the posting's tab only.
          emptyQaScopes: async () => ['foundation', 'company'],
          loadStoredQa: async () => ({ foundation: { cards: savedGeneral.map(question => ({ question })) }, company: { cards: [] } }),
          mapDisclosures: async request => { disclosures.push(request.foundationQuestions); return []; },
          fillQa: async request => { requests.push({ fillScopes: [...request.scopes] }); return { foundation: { cards: [] }, company: { cards: [] } }; },
          fillApproaches: async request => { requests.push({ approaches: [...request.scopes] }); }, fillGaps: async request => { requests.push({ gaps: [...request.scopes] }); },
          fillTopics: async () => {}, writeTopics: async () => ({ topics: [], technical: [] }), preparePractice: async () => {} });
        await handlers.get('build-interview-brief')({}, { ...args });
        assert(requests[0].sets.join() === 'posting' && JSON.stringify(requests[0].savedGeneral) === JSON.stringify(savedGeneral), 'the writer is asked for the posting set with the saved General questions');
        assert(prompts[0].includes('interview-answer-saved-general-questions') && prompts[0].includes(savedGeneral[0]) && !prompts[0].includes('ALWAYS include exactly one intro card'), 'the prompt lists the General questions to avoid and asks for no introduction');
        assert(requests.filter(item => item.fillScopes || item.approaches || item.gaps).every(item => Object.values(item).every(scopes => scopes.join() === 'company')), 'every Q&A step is limited to the posting tab');
        assert(JSON.stringify(disclosures[0]) === JSON.stringify(savedGeneral), 'reported questions are matched with the saved General questions');
      } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  },
];
