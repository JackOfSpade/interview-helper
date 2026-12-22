import { validationFailure } from './validationFailure.js';

// Code-authored teaching sentences. Variable values are formatted below.
const VALIDATION_TEMPLATES = Object.freeze({
  "sections.preface": "text outside the sections was found; put nothing before the first BEGIN marker or after the last END marker, and no code fences",
  "sections.marker-malformed": "{raw} marker lines are malformed, nested or unmatched; each marker is on its own line in the exact form BEGIN {label} <id> and END {label} <id>, with one END for every BEGIN and no trailing spaces",
  "sections.unknown": "sections {ids} use ids that were not requested",
  "sections.duplicate": "sections {ids} appear more than once",
  "sections.empty": "sections {ids} are empty; every requested section needs content",
  "sections.missing": "requested sections {ids} are missing; return exactly one section for every requested id",
  "sections.order": "sections are not in the requested order",
  "text.official-research-empty": "official posting research is empty; return one candidate section or NOT FOUND section for every requested id",
  "text.official-research-length": "official posting research exceeds {max} characters; shorten candidate lists without omitting any requested id",
  "text.official-research-row": "official posting sections {ids} need only NOT FOUND or 1 to 6 CANDIDATE JSON lines; do not return a verdict or commentary",
  "text.official-research-json": "official posting candidate lines at {ids} are not valid JSON objects; use one complete object per CANDIDATE line",
  "text.official-research-fields": "official posting candidates at {ids} need exactly careersPageUrl, postingUrl, employer, employerDomain and ats as bounded strings",
  "text.official-research-url": "official posting candidates at {ids} need an absolute HTTPS careers or posting URL without credentials, whitespace or control characters",
  "text.official-research-domain": "official posting employerDomain at {ids} must be empty or an absolute HTTPS domain root without credentials, a query or a fragment",
  "text.official-research-duplicate": "official posting sections {ids} repeat a candidate; return each candidate URL combination once",
  "text.empty": "the response is empty; return the full research text",
  "text.too-long": "the response has {raw} characters and at most {max} are allowed; return a shorter answer that keeps the facts, direct URLs and quotes",
  "interview.not-object": "the answer is not a JSON object; return the brief object defined by the response schema",
  "interview.fact": "fact must be non-blank text copied exactly from RAW RESEARCH at {ids}",
  "interview.quote": "evidenceQuote must be non-blank text copied exactly from RAW RESEARCH at {ids}",
  "interview.url": "sourceUrl must be an http(s) URL copied exactly from RAW RESEARCH at {ids}",
  "interview.date": "sourceDate must be exactly unknown, or date text of at most 80 characters copied exactly from RAW RESEARCH and never a URL, at {ids}",
  "interview.positioning-kind": "documentKind must be resume or coverLetter at {ids}",
  "interview.positioning-point": "point must be text copied exactly from the APPLICATION POSITIONING of the same documentKind at {ids}",
  "interview.positioning-quote": "evidenceQuote must be text copied exactly from the APPLICATION POSITIONING of the same documentKind at {ids}",

});

export function templatesFor(...prefixes) {
  return Object.freeze(Object.fromEntries(Object.entries(VALIDATION_TEMPLATES).filter(([id]) => prefixes.some(prefix => id.startsWith(prefix)))));
}
const SECTION_CORRECTION_TEMPLATES = templatesFor('sections.');

function quoted(value, max = 80) {
  let text = String(value ?? '').replace(/\p{Cc}/gu, ' ').replace(/\s+/gu, ' ').trim().replace(/'/g, String.fromCharCode(8217));
  if (text.length > max) text = `${text.slice(0, Math.max(0, max - 1))}${String.fromCharCode(8230)}`;
  return JSON.stringify(text);
}
function bracket(items, max = 8, maxChars = 120) {
  const all = [...new Set((Array.isArray(items) ? items : []).filter(value => typeof value === 'string' || typeof value === 'number')
    .map(value => String(value).replace(/[[\]"'\p{Cc}]/gu, '').replace(/\//g, ':').trim().slice(0, 40)).filter(Boolean))];
  const kept = [];
  for (const value of all) {
    if (kept.length >= max || [...kept, value].join(', ').length > maxChars) break;
    kept.push(value);
  }
  if (kept.length < all.length) {
    let suffix = `+${all.length - kept.length} more`;
    while (kept.length && [...kept, suffix].join(', ').length > maxChars) {
      kept.pop(); suffix = `+${all.length - kept.length} more`;
    }
    kept.push(suffix);
  }
  return `[${kept.join(', ')}]`;
}
const correctionRuleId = id => id.replace(/[.-]/g, '_').toUpperCase();

export function collector() {
  const entries = [];
  const api = {
    add(ruleId, entity, extra = {}) { entries.push({ ruleId, entity, ...extra }); },
    get size() { return entries.length; },
    first() { return entries[0] || null; },
    render(templates, vars = {}) {
      const grouped = new Map();
      for (const entry of entries) {
        if (!Object.hasOwn(templates, entry.ruleId)) throw new TypeError(`Missing validation template ${entry.ruleId}`);
        if (!grouped.has(entry.ruleId)) grouped.set(entry.ruleId, []);
        grouped.get(entry.ruleId).push(entry);
      }
      const problems = [...grouped].slice(0, 12).map(([ruleId, group]) => {
        const first = group[0];
        const values = { ...vars, ids: bracket(group.map(entry => entry.entity)), value: quoted(first.value), raw: String(first.raw), list: bracket(first.list || []), count: String(group.length) };
        const line = templates[ruleId].replace(/\{([A-Za-z]+)\}/g, (_match, name) => {
          if (!Object.hasOwn(values, name)) throw new TypeError(`Unknown validation placeholder ${name}`);
          return String(values[name]);
        });
        return { ruleId, correctionRuleId: correctionRuleId(ruleId), line };
      });
      return { problems, first: api.first() };
    },
    fail({ templates, vars, error, message = error?.message, code = error?.code ?? null, validationDiagnostic = error?.validationDiagnostic } = {}) {
      if (!entries.length) return;
      const { problems, first } = api.render(templates, vars);
      const lines = problems.map(problem => problem.line);
      // A correction round is sent the message alone, so with several problems it lists them all.
      const all = entries.length > 1 ? [first.message, ...lines].filter(Boolean).join(' | ') : first.message;
      throw validationFailure({ error, message: message ?? all, code,
        validationDiagnostic: validationDiagnostic ?? first.diagnostic,
        details: lines, ruleIds: problems.map(problem => problem.correctionRuleId) });
    },
  };
  return api;
}
