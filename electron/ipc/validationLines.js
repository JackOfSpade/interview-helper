import { validationFailure } from './validationFailure.js';

// Code-authored teaching sentences. Variable values are formatted below.
const VALIDATION_TEMPLATES = Object.freeze({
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
        const values = { ...vars, ids: bracket(group.map(entry => entry.entity)), raw: String(first.raw) };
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
