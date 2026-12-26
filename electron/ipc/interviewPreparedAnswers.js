/**
 * The prepared answer set of a posting and the General set: writing, repair,
 * and the private record that binds a sealed set to its brief.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadInterviewHelperCareerSnapshot } from './interviewHelper.js';
import {
  buildInterviewAnswerEvidence,
  interviewAnswerBankSchema,
  interviewAnswerBankPrompt,
  validateInterviewAnswerBank,
  publishInterviewAnswerBank,
  loadInterviewAnswerBank,
  answerBankRecordId,
  pruneInterviewAnswerBindings,
  inspectInterviewAnswerCards,
  validateInterviewAnswerDraft,
  mergeInterviewAnswerCardRepair,
  interviewAnswerRepairSchema,
  interviewAnswerRepairPrompt,
  INTERVIEW_ANSWER_MIN_CARDS,
  isRequiredInterviewCard,
} from './interviewAnswerBank.js';
import { cardKind } from './interviewCardKinds.js';
import { deriveInterviewResumeConsistency } from './interviewResumeCoverage.js';
import { sanitizeInterviewExtensions } from './interviewAnswerExtensions.js';
import { interviewRequiredFallbackCandidates, interviewWhyFallbackCandidates, interviewHasPassingWording } from './interviewRequiredFallback.js';
import { latestJobSnapshot } from './careerText.js';
import { validationFailure } from './validationFailure.js';
import {
  ANSWER_BINDING_DIR,
  checkedDirectory,
  ensureDirectoryStill,
  openBoundFile,
  readOpened,
  loadPrivateInterviewPreparationBundle,
} from './interviewPreparationBundle.js';
import { ID_RE, sha256, throwIfAborted, stable, privateStoreRoot } from './interviewPreparationCommon.js';
import { exactObject, isPublishedInterviewBrief, loadInterviewPreparedBrief } from './interviewPreparedBrief.js';

/** Writes the answer cards from the career text and the research brief. Research keeps its no-candidate contract. */
export async function buildInterviewPreparedAnswers({ brief, snapshotId, canonicalJobUrl, bundleArtifactId, signal, userDataPath,
  loadBundle = loadPrivateInterviewPreparationBundle, loadSnapshot = loadInterviewHelperCareerSnapshot, callText,
  onValidationRound, sets, savedGeneral } = {}) {
  if (typeof callText !== 'function') throw new TypeError('Interview answer preparation needs the AI transport.');
  throwIfAborted(signal);
  if (!isPublishedInterviewBrief(brief) || brief.inputs.careerSnapshotId !== snapshotId
    || brief.inputs.jobUrlSha256 !== sha256(canonicalJobUrl) || brief.inputs.applicationArtifactId !== bundleArtifactId) throw new Error('Interview answer inputs changed.');
  const bundle = await loadBundle({ artifactId: bundleArtifactId, userDataPath });
  throwIfAborted(signal);
  const snapshot = await loadSnapshot({ snapshotId, userDataPath });
  throwIfAborted(signal);
  if (!bundle || !snapshot || snapshot.snapshotId !== snapshotId
    || sha256(stable(bundle.digests)) !== brief.inputs.applicationArtifactDigest) throw new Error('Interview answer inputs are unavailable.');
  const context = { snapshot: latestJobSnapshot(snapshot), brief, bundle, canonicalJobUrl, bundleArtifactId };
  return writeInterviewAnswerCards({ context, sets, savedGeneral, callText, signal, onValidationRound });
}

/**
 * The draft, repair rounds, required-card fallback and floor, shared by the posting writer and the
 * career-only General writer. `context` holds the career `snapshot`; a posting write adds `brief`,
 * `bundle`, `canonicalJobUrl` and `bundleArtifactId`, a career-only write has none of them.
 */
async function writeInterviewAnswerCards({ context, sets, savedGeneral, callText, signal, onValidationRound }) {
  const { brief, bundle } = context;
  const evidence = buildInterviewAnswerEvidence(context);
  const basePrompt = interviewAnswerBankPrompt({ brief, bundle, evidence, sets, savedGeneral });
  const draft = await callText(basePrompt, {
    signal, task: 'interview-answer-bank', responseSchema: interviewAnswerBankSchema(sets),
    responseValidator: value => validateInterviewAnswerDraft(value, undefined, { sets }),
  });
  throwIfAborted(signal);
  let cards = validateInterviewAnswerDraft(draft, undefined, { sets }).cards;
  // Only claims of cards that passed the host's checks against these sealed evidence IDs
  // may be reused by the fallback below.
  const claimKey = claim => stable({ text: claim?.text, evidenceIds: claim?.evidenceIds });
  const approvedClaims = new Map();
  const approvedExtensions = new Set();
  const priorBullets = new Map();
  // No AI review of the wording: the person reads and edits every card. A card that passes
  // the host's own checks is kept as written.
  const approve = card => {
    for (const { stage: _stage, ...claim } of [card.headline, ...(Array.isArray(card.bullets) ? card.bullets : []), card.example]) {
      approvedClaims.set(claimKey(claim), structuredClone(claim));
    }
    // Optional claims never become replacement memorized claims in the required-card fallback.
    for (const point of Array.isArray(card.extensions) ? card.extensions : []) approvedExtensions.add(claimKey(point));
  };
  const withFallbackExtensions = (candidate, original, reviewedOnly = false) => {
    if (!Object.hasOwn(original, 'extensions')) return candidate;
    const proposed = (Array.isArray(original.extensions) ? original.extensions : [])
      .filter(point => !reviewedOnly || approvedExtensions.has(claimKey(point)));
    const extensions = sanitizeInterviewExtensions({ ...candidate, extensions: proposed }, evidence, { compareSiblingDetails: reviewedOnly });
    return { ...candidate, extensions };
  };
  const lockedIds = new Set();
  const fallbackExtensionReviews = [];
  let failures = [];
  const diagnosticCards = (values, issues) => values.flatMap(card => {
    const own = issues.filter(issue => issue.cardId === card.id);
    return own.length ? [{ id: card.id, question: card.question,
      issueCodes: [...new Set(own.map(issue => issue.rule))], issues: own.map(({ path, rule }) => ({ path, rule })) }] : [];
  });
  const report = async (phase, round, values, issues, droppedCards = []) => {
    const failingCards = diagnosticCards(values, issues);
    await onValidationRound?.({ phase, round, survivingCardCount: values.length - failingCards.length,
      failingCards, droppedCards,
      ...(fallbackExtensionReviews.length ? { fallbackExtensionReviews } : {}) });
  };
  const byEvidenceId = new Map(evidence.map(item => [item.id, item]));
  const recoverQuote = value => {
    // The host owns the evidence toggle. Restore a full source from an existing
    // bijective ID binding, never infer an ID from a model's quote or wording.
    // All speech is subsequently checked against that entire original source.
    if (!value || !Array.isArray(value.evidenceIds) || !Array.isArray(value.quotes)
      || value.evidenceIds.length !== value.quotes.length || new Set(value.evidenceIds).size !== value.evidenceIds.length
      || new Set(value.quotes.map(quote => quote?.evidenceId)).size !== value.quotes.length
      || value.quotes.some(quote => !quote || !value.evidenceIds.includes(quote.evidenceId) || !byEvidenceId.has(quote.evidenceId))) return value;
    return { ...value, quotes: value.quotes.map(quote => ({ ...quote, quote: byEvidenceId.get(quote.evidenceId).text })) };
  };
  const hydrateExtension = point => {
    // The compact handoff binds claims by content-addressed IDs. Only the host
    // adds exact source text; unknown IDs and extra/malformed fields still fail
    // the ordinary per-point validator. Fully cited replay data stays checked.
    if (!exactObject(point, ['id', 'text', 'evidenceIds']) || !Array.isArray(point.evidenceIds)
      || !point.evidenceIds.every(id => byEvidenceId.has(id))) return point;
    return { ...point, quotes: point.evidenceIds.map(evidenceId => ({ evidenceId, quote: byEvidenceId.get(evidenceId).text })) };
  };
  const recoverResumeConsistency = values => values.map(card => {
    let consistency;
    try {
      consistency = deriveInterviewResumeConsistency([card.headline, ...(Array.isArray(card.bullets) ? card.bullets : []), card.example],
        evidence.filter(item => item.kind === 'career'), bundle?.applicationPositioning?.resume);
    } catch { /* Malformed speech is diagnosed below; résumé coverage stays false. */ }
    if (consistency && /[\p{Cc}\p{Cf}]/u.test(consistency.resumeQuote)) consistency = null;
    return { ...card, consistency: consistency || { consistentWithResume: false, resumeQuote: '' } };
  });
  const recoverDraft = values => recoverResumeConsistency(values.map(card => {
    if (lockedIds.has(card.id)) return card;
    const recovered = { ...card, headline: recoverQuote(card.headline),
      bullets: Array.isArray(card.bullets) ? card.bullets.map(recoverQuote) : card.bullets, example: recoverQuote(card.example),
      ...(Object.hasOwn(card, 'extensions') ? { extensions: Array.isArray(card.extensions) ? card.extensions.map(hydrateExtension) : [] } : {}) };
    return { ...recovered, ...(Object.hasOwn(card, 'extensions') ? { extensions: sanitizeInterviewExtensions(recovered, evidence, { compareSiblingDetails: false }) } : {}) };
  }));
  // Claim failures are accepted as internal draft data. Only this host loop
  // requests repairs, so the transport cannot rewrite previously passing cards.
  // Every retained claim still has to pass the host's checks.
  const inspectAll = () => {
    let inspected = inspectInterviewAnswerCards(cards, context, { lockedIds, floors: true, sets });
    // Missing behavioral breadth is an evidence warning, never permission to
    // add facts. The same factual guards still apply after this.
    const thinIds = new Set(inspected.failures.filter(issue => issue.rule === 'INTERVIEW_ANSWER_QUESTION_FIT')
      .map(issue => cards[issue.cardIndex]?.id));
    if (thinIds.size) {
      cards = cards.map(card => thinIds.has(card.id) ? { ...card, thinEvidence: true } : card);
      inspected = inspectInterviewAnswerCards(cards, context, { lockedIds, floors: true, sets });
    }
    return inspected.failures.map(failure => ({ ...failure, cardId: cards[failure.cardIndex]?.id }));
  };
  for (let round = 0; round <= 2; round++) {
    throwIfAborted(signal);
    cards = recoverDraft(cards);
    for (const card of cards) {
      const history = priorBullets.get(card.id) || new Map();
      for (const [index, bullet] of (Array.isArray(card.bullets) ? card.bullets : []).entries()) {
        history.set(`${index}:${claimKey(bullet)}`, { index, bullet: structuredClone(bullet) });
      }
      priorBullets.set(card.id, history);
    }
    failures = inspectAll();
    const invalid = new Set(failures.map(failure => failure.cardId));
    for (const card of cards.filter(card => !invalid.has(card.id))) { approve(card); lockedIds.add(card.id); }
    await report('validation', round, cards, failures);
    if (!failures.length) {
      const bank = validateInterviewAnswerBank({ cards }, context, { sets });
      await report('final', round, cards, []);
      return { bank };
    }
    if (round === 2) break;
    const targets = cards.filter(card => invalid.has(card.id));
    try {
      const response = await callText(interviewAnswerRepairPrompt({ cards: targets, failures, evidence, brief, bundle,
        lockedCards: cards.filter(card => lockedIds.has(card.id)) }), {
        signal, task: 'interview-answer-bank', claudeStage: 'qa-card-repair', responseSchema: interviewAnswerRepairSchema(targets),
        responseValidator: value => validateInterviewAnswerDraft(value, targets),
      });
      throwIfAborted(signal);
      cards = mergeInterviewAnswerCardRepair(cards, response, targets);
    } catch (error) {
      throwIfAborted(signal);
      // An exhausted malformed repair leaves the requested cards failing.
      // It cannot discard the already approved part of the bank or reset the
      // bounded round budget. Transport/provider failures still surface.
      if (error?.code !== 'VALIDATION_FAILED') throw error;
    }
  }
  // A required card (the introduction) none of whose wording passes the question rule has no fallback
  // to keep, and the whole Prepare would end on it. Its wording alone is asked for once more, through the
  // same repair step: the writer rewrites a question it was told was refused, as for any other card.
  const wordless = cards.filter(card => isRequiredInterviewCard(card) && failures.some(issue => issue.cardId === card.id)
    && !interviewHasPassingWording(card, context));
  if (wordless.length) {
    try {
      const response = await callText(interviewAnswerRepairPrompt({ cards: wordless, failures, evidence, brief, bundle,
        lockedCards: cards.filter(card => lockedIds.has(card.id)) }), {
        signal, task: 'interview-answer-bank', claudeStage: 'qa-card-repair', responseSchema: interviewAnswerRepairSchema(wordless),
        responseValidator: value => validateInterviewAnswerDraft(value, wordless),
      });
      throwIfAborted(signal);
      cards = recoverDraft(mergeInterviewAnswerCardRepair(cards, response, wordless));
      failures = inspectAll();
    } catch (error) {
      throwIfAborted(signal);
      if (error?.code !== 'VALIDATION_FAILED') throw error;
    }
  }
  const omitted = new Set(failures.map(failure => failure.cardId));
  const validatedClaims = [...approvedClaims.values()];
  // A repair can accidentally repeat a locked card's bullet. Restore an
  // earlier approved detail from this same card rather than discarding safe
  // new headline/example wording. Never invent or paraphrase a replacement.
  const priorDetailRecovery = new Map();
  for (const card of cards.filter(card => omitted.has(card.id))) {
    const own = failures.filter(issue => issue.cardId === card.id);
    if (!own.length || own.some(issue => issue.rule !== 'INTERVIEW_ANSWER_BULLET_DUPLICATE')) continue;
    const indices = [...new Set(own.map(issue => Number(/\.bullets\[(\d+)\]/u.exec(issue.path)?.[1])))];
    let candidate = card;
    for (const index of indices) {
      const earlier = [...(priorBullets.get(card.id)?.values() || [])].sort((a, b) => Number(b.index === index) - Number(a.index === index));
      for (const { bullet } of earlier) {
        if (!approvedClaims.has(claimKey(bullet))) continue;
        const attempt = { ...candidate, bullets: candidate.bullets.map((value, at) => at === index ? bullet : value) };
        const issues = inspectInterviewAnswerCards([...cards.filter(value => lockedIds.has(value.id)), attempt], context, { lockedIds, sets }).failures;
        // Other duplicate positions may still need restoring, but this one
        // must be fully safe and no new issue may be introduced.
        if (issues.every(issue => issue.rule === 'INTERVIEW_ANSWER_BULLET_DUPLICATE'
          && !issue.path.endsWith(`.bullets[${index}]`))) { candidate = attempt; break; }
      }
    }
    if (candidate !== card && !inspectInterviewAnswerCards([...cards.filter(value => lockedIds.has(value.id)), candidate], context, { lockedIds, sets }).failures.length) {
      priorDetailRecovery.set(card.id, candidate);
    }
  }
  // First use already approved claims. Narrowing only removes claims;
  // the mechanical validator rechecks the new question/format and citations.
  const replacements = new Map();
  const extensionsAwaitingReview = new Map();
  for (const card of cards.filter(card => omitted.has(card.id))) {
    const candidates = isRequiredInterviewCard(card)
      ? interviewRequiredFallbackCandidates(card, context, { validatedClaims, validatedOnly: true })
      : interviewWhyFallbackCandidates(card, context, validatedClaims);
    const supported = candidates.find(candidate => [candidate.headline, ...candidate.bullets, candidate.example]
      .every(claim => approvedClaims.has(claimKey(claim))));
    if (supported) {
      const candidate = withFallbackExtensions(supported, card);
      if (candidate.extensions?.some(point => !approvedExtensions.has(claimKey(point)))) {
        // A mechanically failing draft's points were never approved. Its narrowed answer
        // is safe, but they go through the fallback step below before any is sealed.
        extensionsAwaitingReview.set(card.id, candidate);
      } else {
        replacements.set(card.id, withFallbackExtensions(supported, card, true)); omitted.delete(card.id);
      }
    }
  }
  cards = recoverResumeConsistency(cards.map(card => replacements.get(card.id) || card));
  // Required questions survive with fewer verified claims. Inspect candidate
  // fallbacks with every ordinary truth guard. No third writing/repair round is permitted.
  const fallbackTargets = cards.filter(card => omitted.has(card.id)
    && (isRequiredInterviewCard(card) || cardKind(card) === 'motivation' || priorDetailRecovery.has(card.id)));
  if (fallbackTargets.length) {
    // Already-supported replacements come first so the bounded candidate
    // batch cannot crowd them out.
    const fallbackCards = [...extensionsAwaitingReview.values(), ...fallbackTargets.filter(card => !extensionsAwaitingReview.has(card.id))
      .flatMap(card => (isRequiredInterviewCard(card)
      ? interviewRequiredFallbackCandidates(card, context)
      : (priorDetailRecovery.has(card.id) ? [priorDetailRecovery.get(card.id)]
        : interviewWhyFallbackCandidates(card, context, validatedClaims).slice(0, 1)))
      .map(candidate => withFallbackExtensions(candidate, card)))]
      .slice(0, 20);
    for (const card of fallbackCards) {
      const submittedCount = card.extensions?.length || 0;
      // Duplicate optional details are resolved here, sibling against sibling.
      if (Object.hasOwn(card, 'extensions')) card.extensions = sanitizeInterviewExtensions(card, evidence);
      if (submittedCount) fallbackExtensionReviews.push({ cardId: card.id, submittedCount, retainedCount: card.extensions.length });
    }
    for (const card of fallbackCards) if (!replacements.has(card.id)) replacements.set(card.id, card);
    cards = recoverResumeConsistency(cards.map(card => replacements.get(card.id) || card));
    for (const id of replacements.keys()) omitted.delete(id);
    const unsafe = fallbackTargets.filter(card => omitted.has(card.id) && isRequiredInterviewCard(card));
    if (unsafe.length) {
      await report('fallback', 2, cards, failures.filter(issue => omitted.has(issue.cardId)));
      await report('final', 2, cards, failures.filter(issue => omitted.has(issue.cardId)), diagnosticCards(cards, failures.filter(issue => omitted.has(issue.cardId))));
      throw validationFailure({
      stage: 'interview-answer-bank', reason: 'required-answer', ruleIds: ['INTERVIEW_ANSWER_REQUIRED_SAFE_CLAIM'],
      details: [`No supported narrow claim survived for required questions: ${JSON.stringify(unsafe.map(card => card.question))}.`],
      message: 'A required interview answer could not be grounded safely.',
      });
    }
  }
  failures = failures.filter(issue => omitted.has(issue.cardId));
  await report('fallback', 2, cards, failures);
  const droppedCards = diagnosticCards(cards, failures);
  const droppedQuestions = cards.filter(card => omitted.has(card.id)).map(card => card.question);
  cards = cards.filter(card => !omitted.has(card.id));
  let finalIssues = [];
  // Recheck coverage and all remaining bank constraints before sealing.
  while (cards.length >= INTERVIEW_ANSWER_MIN_CARDS) {
    throwIfAborted(signal);
    const remaining = inspectInterviewAnswerCards(cards, context, { sets }).failures;
    finalIssues = remaining.map(issue => ({ ...issue, cardId: cards[issue.cardIndex]?.id }));
    if (!remaining.length) {
      const bank = validateInterviewAnswerBank({ cards }, context, { droppedQuestions, sets });
      await report('final', 2, cards, [], droppedCards);
      return { bank };
    }
    const invalid = new Set(remaining.map(failure => failure.cardIndex));
    if (invalid.has(null)) break;
    if (cards.some((card, index) => invalid.has(index) && isRequiredInterviewCard(card))) break;
    droppedCards.push(...diagnosticCards(cards, remaining.map(issue => ({ ...issue, cardId: cards[issue.cardIndex]?.id }))));
    droppedQuestions.push(...cards.filter((_, index) => invalid.has(index)).map(card => card.question));
    cards = cards.filter((_, index) => !invalid.has(index));
    finalIssues = [];
  }
  await report('final', 2, cards, finalIssues, droppedCards);
  throw validationFailure({ stage: 'interview-answer-bank', reason: 'answer-floor',
    details: [`Only ${cards.length} valid cards survived two repair rounds; at least ${INTERVIEW_ANSWER_MIN_CARDS} are required. Dropped questions: ${JSON.stringify(droppedQuestions)}.`],
    ruleIds: ['INTERVIEW_ANSWER_CARD_FLOOR'], message: 'Fewer than eight valid prepared interview answers survived.' });
}

/** Writes only the General set (sets: ['general']) from career text alone: no brief, listing, research or job link. Nothing is sealed. */
export async function buildInterviewGeneralAnswers({ snapshotId, userDataPath, signal, callText,
  loadSnapshot = loadInterviewHelperCareerSnapshot, onValidationRound } = {}) {
  if (typeof callText !== 'function') throw new TypeError('General Q&A needs the AI transport.');
  throwIfAborted(signal);
  const snapshot = await loadSnapshot({ snapshotId, userDataPath });
  throwIfAborted(signal);
  if (!snapshot || snapshot.snapshotId !== snapshotId) throw new Error('General Q&A career data is unavailable.');
  const { bank } = await writeInterviewAnswerCards({ context: { snapshot: latestJobSnapshot(snapshot) }, sets: ['general'], callText, signal, onValidationRound });
  return { bank: { cards: bank.cards, evidence: bank.evidence } };
}


// This private lookup is only an index into the separately content-addressed
// answer store. It grants no authority: the bank's complete input bindings and
// exact evidence are revalidated on every load. No answer prose enters a brief
// or the canvas, and legacy briefs simply have no index.
async function readAnswerBinding({ brief, userDataPath }) {
  if (!isPublishedInterviewBrief(brief) || typeof userDataPath !== 'string' || !path.isAbsolute(userDataPath)) return null;
  try {
    const parent = await checkedDirectory(userDataPath);
    const directory = await checkedDirectory(path.join(parent.real, ANSWER_BINDING_DIR));
    if (directory.real !== path.join(parent.real, ANSWER_BINDING_DIR) || (directory.identity.mode & 0o077) !== 0) return null;
    const opened = await openBoundFile(directory, `${brief.briefId}.json`, 2048);
    if ((opened.opened.mode & 0o077) !== 0) { await opened.handle.close(); return null; }
    const { text } = await readOpened(opened, 'utf8');
    const binding = JSON.parse(text);
    return exactObject(binding, ['version', 'briefId', 'answerBankRecordId']) && binding.version === 1
      && binding.briefId === brief.briefId && ID_RE.test(binding.answerBankRecordId) ? binding : null;
  } catch { return null; }
}

export async function loadInterviewPreparedAnswerBank({ brief, briefRecordId, userDataPath, snapshot,
  loadSnapshot = loadInterviewHelperCareerSnapshot } = {}) {
  const sealed = await loadInterviewPreparedBrief({ brief, briefRecordId, userDataPath });
  if (!sealed) return null;
  const binding = await readAnswerBinding({ brief: sealed, userDataPath });
  if (!binding) return null;
  const bundle = await loadPrivateInterviewPreparationBundle({ artifactId: sealed.inputs.applicationArtifactId, userDataPath });
  const pinned = snapshot || await loadSnapshot({ snapshotId: sealed.inputs.careerSnapshotId, userDataPath });
  if (!bundle || !pinned || pinned.snapshotId !== sealed.inputs.careerSnapshotId) return null;
  return loadInterviewAnswerBank({ answerBankRecordId: binding.answerBankRecordId, userDataPath,
    snapshot: pinned, brief: sealed, bundle });
}

export async function publishInterviewPreparedAnswers({ bank, brief, userDataPath, signal, loadSnapshot = loadInterviewHelperCareerSnapshot } = {}) {
  throwIfAborted(signal);
  if (!isPublishedInterviewBrief(brief) || bank?.inputs?.briefId !== brief.briefId) throw new Error('Invalid interview answer binding.');
  const published = await publishInterviewAnswerBank({ bank, userDataPath, signal });
  throwIfAborted(signal);
  const snapshot = await loadSnapshot({ snapshotId: brief.inputs.careerSnapshotId, userDataPath });
  throwIfAborted(signal);
  const bundle = await loadPrivateInterviewPreparationBundle({ artifactId: brief.inputs.applicationArtifactId, userDataPath });
  const verified = await loadInterviewAnswerBank({ answerBankRecordId: published.answerBankRecordId, userDataPath, snapshot, brief, bundle });
  if (!snapshot || !bundle || !verified) throw new Error('Interview answer sources changed before publication.');
  throwIfAborted(signal);
  const root = await privateStoreRoot(userDataPath, ANSWER_BINDING_DIR, 'answer binding store');
  const directory = await checkedDirectory(root);
  if ((directory.identity.mode & 0o077) !== 0) throw new Error('Unsafe answer binding store.');
  const target = path.join(root, `${brief.briefId}.json`);
  const tmp = path.join(root, `.${brief.briefId}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  try {
    await fs.promises.writeFile(tmp, JSON.stringify({ version: 1, briefId: brief.briefId, answerBankRecordId: published.answerBankRecordId }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    throwIfAborted(signal);
    await ensureDirectoryStill(directory);
    // A successful explicit Prepare replaces the lookup, including a stale or
    // corrupt older lookup. Candidate content remains immutable by its hash.
    await fs.promises.rename(tmp, target);
    const reloaded = await loadInterviewPreparedAnswerBank({ brief, userDataPath, snapshot });
    throwIfAborted(signal);
    if (!reloaded || answerBankRecordId(reloaded) !== published.answerBankRecordId) throw new Error('Interview answers could not be sealed safely.');
    await pruneInterviewAnswerBindings({ userDataPath, briefId: brief.briefId });
    return { answerBankAvailable: true, answerCardCount: reloaded.cards.length };
  } finally { await fs.promises.unlink(tmp).catch(() => undefined); }
}
