import crypto from 'node:crypto';
import { assert } from './testHelpers.js';
import { interviewRequiredFallbackCandidates, interviewWhyFallbackCandidates, interviewHasPassingWording } from '../../electron/ipc/interviewRequiredFallback.js';
import { buildInterviewAnswerEvidence, inspectInterviewAnswerCards,
  interviewAnswerBankApplicationDigest } from '../../electron/ipc/interviewAnswerBank.js';

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
function contextFixture(text = 'I built an internal reporting hub. I tested the reporting workflow.') {
  const bundle = { digests: { applicationHtml: 'b'.repeat(64) }, applicationPositioning: { resume: '', coverLetter: '' } };
  const snapshot = { snapshotId: 'a'.repeat(64), profile: {
    roles: [{ id: 'role-main', title: 'Software Engineer', employer: 'Sample Works', endDate: 'June 2025' }],
    achievements: [{ id: 'achievement-main', roleId: 'role-main', claim: text, evidenceSegmentIds: ['segment-0001'] }],
    projects: [], otherEvidence: [],
  } };
  const canonicalJobUrl = 'https://jobs.example.test/role'; const bundleArtifactId = 'e'.repeat(64);
  const brief = { briefId: 'd'.repeat(64), inputs: { careerSnapshotId: snapshot.snapshotId, applicationArtifactId: bundleArtifactId,
    applicationArtifactDigest: interviewAnswerBankApplicationDigest(bundle), jobUrlSha256: sha(canonicalJobUrl) },
  role: { title: 'Engineer', company: 'Example Labs' }, roleThemes: [], companyFacts: [], recentContext: [] };
  return { snapshot, bundle, brief, canonicalJobUrl, bundleArtifactId };
}
const CARD_SHAPES = {
  'Walk me through a project.': ['general', 'other'], 'Why are you interested in this role?': ['posting', 'motivation'],
  'Why are you interested in this company?': ['posting', 'motivation'], 'Tell me about yourself.': ['general', 'intro'],
  'Describe a challenge you faced.': ['general', 'problem'],
};
function cardFixture(context, question = 'Tell me about yourself.') {
  const source = buildInterviewAnswerEvidence(context).find(item => item.kind === 'career');
  const claim = text => ({ text, evidenceIds: [source.id], quotes: [{ evidenceId: source.id, quote: source.text }] });
  const [set, kind] = CARD_SHAPES[question];
  return { id: 'required-answer', question, set, kind, thinEvidence: false,
    headline: claim('I built 900 reporting hubs.'),
    bullets: [{ stage: 'point', ...claim('I tested the reporting workflow.') }],
    example: claim('I built 800 reporting hubs.'), consistency: { consistentWithResume: false, resumeQuote: '' } };
}

export default [
  {
    name: 'interview why fallback: a pooled reason must itself be a plain statement of interest or fact, and the card\'s own reason leads',
    run() {
      const context = contextFixture();
      context.brief.companyFacts = [{ sourceId: 'synthetic-research', sourceUrl: 'https://example.test/about',
        fact: 'Example Labs builds internal reporting tools for support teams.' }];
      const evidence = buildInterviewAnswerEvidence(context);
      const research = evidence.find(source => source.kind === 'research');
      const career = evidence.find(source => source.kind === 'career');
      const claim = (source, text) => ({ text, evidenceIds: [source.id], quotes: [{ evidenceId: source.id, quote: source.text }] });
      {
        const card = cardFixture(context, 'Why are you interested in this role?');
        card.question = 'What draws you to this role?';
        const connection = claim(career, 'I tested the reporting workflow.');
        card.bullets = []; card.example = connection;
        // A reason that speaks of the candidate's past, or as the company, is never pooled.
        const unsafe = [claim(research, `I built ${research.text}`), claim(research, `This role interests me because we build ${research.text}`)];
        assert(interviewWhyFallbackCandidates(card, context, [...unsafe, connection]).length === 0, `a reason that fails the interest rule cannot answer the question`);
        const ownReason = claim(research, `I am drawn to this role because ${research.text}`);
        card.bullets = [{ stage: 'point', ...ownReason }];
        const candidates = interviewWhyFallbackCandidates(card, context, [...unsafe, connection, claim(research, research.text)]);
        assert(candidates.length && candidates[0].bullets[0].text === ownReason.text, `the card's own safe research reason precedes a pooled third-person fact`);
        assert(candidates.every(candidate => inspectInterviewAnswerCards([candidate], context).failures.length === 0
          && candidate.question === card.question
          && candidate.kind === 'motivation' && candidate.set === 'posting' && !('variants' in candidate)),
        `every candidate keeps the card's identity and passes every factual guard`);
      }
    },
  },
  {
    name: 'interview why fallback: both questions retain separately cited research without unsafe rejected headlines',
    run() {
      const context = contextFixture();
      context.brief.companyFacts = [{ sourceId: 'synthetic-research', sourceUrl: 'https://example.test/about',
        fact: 'Example Labs builds internal reporting tools for support teams.' }];
      const evidence = buildInterviewAnswerEvidence(context);
      const research = evidence.find(source => source.kind === 'research');
      const career = evidence.find(source => source.kind === 'career');
      const claim = (source, text) => ({ text, evidenceIds: [source.id], quotes: [{ evidenceId: source.id, quote: source.text }] });
      const cards = ['Why are you interested in this role?', 'Why are you interested in this company?'].map((question, index) => {
        const original = cardFixture(context, question); original.id = `why-${index}`;
        original.bullets = [{ stage: 'point', ...claim(research, research.text) }];
        original.example = claim(career, 'I tested the reporting workflow.');
        const candidates = interviewWhyFallbackCandidates(original, context);
        assert(candidates.length && candidates.every(card => !JSON.stringify(card).includes('900 reporting')), 'unsafe headline quantities cannot survive narrowing');
        return candidates[0];
      });
      assert(cards.every(card => card.thinEvidence && card.bullets.length === 1 && card.bullets[0].evidenceIds[0] === research.id),
        'each fallback keeps a separate research citation and explicit warning');
      assert(inspectInterviewAnswerCards(cards, context).failures.length === 0,
        'the same verified research reason may preserve both warned why questions');
    },
  },
  {
    name: 'interview required fallback: retains a narrower verified worker bullet without unsupported numbers',
    run() {
      const context = contextFixture(); const card = cardFixture(context);
      const candidates = interviewRequiredFallbackCandidates(card, context);
      assert(candidates.length > 0 && candidates.length <= 8, 'fallback candidates are bounded and available');
      assert(candidates[0].headline.text === card.bullets[0].text, 'prefer the worker claim that already passes all factual guards');
      for (const candidate of candidates) {
        assert(candidate.id === card.id && candidate.question === card.question, 'required identity remains bound');
        assert(candidate.thinEvidence && candidate.bullets.length === 0 && JSON.stringify(candidate.headline) === JSON.stringify(candidate.example), 'narrow candidate contains one claim and an explicit evidence warning');
        assert(!/\b(?:800|900)\b/u.test(candidate.headline.text), 'malicious unsupported quantities never survive narrowing');
        assert(inspectInterviewAnswerCards([candidate], context).failures.length === 0, 'every returned candidate passes the complete mechanical validator');
      }
      assert(card.bullets.length === 1 && !card.thinEvidence, 'candidate construction does not mutate the failed draft');
    },
  },
  {
    name: 'interview required fallback: intro employment metadata remains safe with inherited shared project evidence',
    run() {
      const context = contextFixture('Maintained the inherited reporting system with the other engineer. The system was later retired.');
      const card = cardFixture(context, 'Tell me about yourself.');
      const candidates = interviewRequiredFallbackCandidates(card, context);
      const summary = candidates.find(candidate => candidate.headline.text === 'I worked as Software Engineer at Sample Works.');
      assert(summary && summary.thinEvidence, 'verified employment metadata can preserve an intro without claiming project creation or solo agency');
      assert(candidates.every(candidate => inspectInterviewAnswerCards([candidate], context).failures.length === 0), 'metadata fallback does not bypass the bank validator');
      assert(!candidates.some(candidate => /\bI built\b/u.test(candidate.headline.text)), 'the inherited project cannot become original construction');
    },
  },
  {
    name: 'interview required fallback: project literal source fallback retains whole safe sentences and exact quotes',
    run() {
      const context = contextFixture('I built an internal reporting hub. I tested the reporting workflow.');
      const card = cardFixture(context); card.bullets = [];
      const candidates = interviewRequiredFallbackCandidates(card, context);
      assert(candidates.some(candidate => candidate.headline.text === 'I built an internal reporting hub.'), 'an exact complete source sentence can retain a required project');
      const source = buildInterviewAnswerEvidence(context)[0];
      assert(candidates.every(candidate => candidate.headline.quotes[0].quote === source.text), 'source sentence extraction preserves the complete quoted evidence separately');
      const unsafe = contextFixture('I built a reporting hub (inherited from another engineer). Tech used: ExampleDB.');
      const salvaged = interviewRequiredFallbackCandidates(cardFixture(unsafe), unsafe);
      assert(!salvaged.some(candidate => /\bI built\b|ExampleDB/u.test(JSON.stringify(candidate.headline.text))), 'a source note or inherited creation claim cannot be salvaged by dropping qualifiers');
    },
  },
  {
    name: 'interview required fallback: genuine captured résumé coverage survives narrowing and optional questions do not use fallback',
    run() {
      const context = contextFixture(); context.bundle.applicationPositioning.resume = 'Experience\u2029Software Engineer · Sample Works\u2029Tested the reporting workflow.';
      const candidates = interviewRequiredFallbackCandidates(cardFixture(context), context);
      assert(candidates[0].consistency.consistentWithResume && candidates[0].consistency.resumeQuote.includes('Tested the reporting workflow.'), 'host recovers genuine complete captured résumé support for the surviving claim');
      const optional = cardFixture(context, 'Describe a challenge you faced.');
      assert(interviewRequiredFallbackCandidates(optional, context).length === 0, 'optional questions never acquire the required-card format exception');
    },
  },
  {
    name: 'interview required fallback: a current intro keeps its set, kind and question, and a question that fails the question rule leaves no fallback',
    run() {
      const context = contextFixture();
      const card = cardFixture(context, 'Tell me about yourself.');
      delete card.variants;
      Object.assign(card, { set: 'general', kind: 'intro', question: 'Can you give me a short introduction to your background?' });
      const candidates = interviewRequiredFallbackCandidates(card, context);
      assert(candidates.length > 0 && candidates.every(candidate => candidate.kind === 'intro' && candidate.set === 'general'), 'the candidate carries the writer\'s set and kind');
      assert(candidates.every(candidate => candidate.question === card.question && !('variants' in candidate)), 'the card\'s own question is kept and the candidate has no variants');
      assert(candidates.every(candidate => inspectInterviewAnswerCards([candidate], context).failures.length === 0), 'every candidate passes the validator, question rule included');
      const failing = { ...card, question: 'Which employers have you worked for in 2019?', variants: ['Can you give me a short introduction to your background?'] };
      assert(interviewRequiredFallbackCandidates(failing, context).length === 0, 'a question that fails the rule is not replaced by a variant that would pass');
      assert(interviewHasPassingWording(failing, context) === false && interviewHasPassingWording(card, context) === true, 'only the question decides whether a card has passing wording');
      const noneUsable = { ...card, question: 'How did you cut costs by 40 percent?' };
      assert(interviewRequiredFallbackCandidates(noneUsable, context).length === 0, 'with a question that fails there is no fallback, and the required-answer failure applies');
      const other = { ...card, kind: 'other', set: 'posting' };
      assert(interviewRequiredFallbackCandidates(other, context).length === 0, 'only the introduction is required of a current card');
    },
  },
];
