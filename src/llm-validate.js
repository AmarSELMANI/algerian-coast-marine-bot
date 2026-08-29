/**
 * Validation of the LLM response.
 *
 * Four gates, in order. Failing any one of them discards the LLM output and the
 * caller renders the deterministic template instead - which is a complete,
 * correct report, so rejecting is cheap and we can afford to be strict.
 *
 *   1. Envelope   - did Gemini actually return text, or did it refuse / truncate?
 *   2. Schema     - required fields present, ratings within the enum.
 *   3. Numbers    - every number in the prose traces back to a real measurement.
 *   4. Language   - no overconfident phrasing the spec forbids.
 *
 * Then the ratings are re-stamped from the deterministic assessment. That step
 * is what makes "the LLM cannot change a rating" a structural property rather
 * than a hopeful instruction in a prompt.
 */
import { ACTIVITIES, RATING } from './assess.js';

/**
 * Phrases that must never reach a user, per the spec's language rules.
 *
 * Note the French entry requires the circumflex in "sûr" (safe). Matching a
 * bare "sur" would also hit the ordinary preposition - "les conditions sur
 * place" appears in the disclaimer of every French report, so the looser
 * pattern rejected 100% of valid French output and silently disabled the LLM
 * path entirely. Caught by the self-consistency test in tests/gust-anomaly.test.js.
 */

/**
 * Word-boundary matcher that understands accented letters.
 *
 * JavaScript's `\b` is defined against [A-Za-z0-9_], so "é" counts as a
 * non-word character: `/\ben toute sécurité\b/` never matches, because there is
 * no word boundary between "é" and the following ".". Unicode property escapes
 * give a boundary that behaves the way the phrase list assumes.
 */
function phrase(text) {
  return new RegExp(`(?<!\\p{L})${text}(?!\\p{L})`, 'iu');
}

const FORBIDDEN = {
  en: [
    phrase('safe'),
    phrase('perfect'),
    phrase('guarantee(d|s)?'),
    phrase('no risk'),
    phrase('completely calm'),
  ],
  fr: [
    phrase('sûr(e|es|s)?'),
    phrase('parfait(e|es|s)?'),
    phrase('garanti(e|es|s)?'),
    phrase('aucun risque'),
    phrase('sans danger'),
    phrase('en toute sécurité'),
  ],
  ar: [/آمن/, /مثالي/, /مضمون/],
};

/** Pull the model's text out of a Gemini generateContent response. */
export function extractText(geminiResponse) {
  const candidate = geminiResponse?.candidates?.[0];

  if (!candidate) {
    const blockReason = geminiResponse?.promptFeedback?.blockReason;
    throw new Error(blockReason ? `Gemini blocked the prompt: ${blockReason}` : 'Gemini returned no candidates');
  }

  // MAX_TOKENS means the JSON is very likely cut mid-object; treat it as a failure
  // rather than trying to repair a truncated safety report.
  if (candidate.finishReason && !['STOP', 'MODEL_MAX_TOKENS'].includes(candidate.finishReason)) {
    throw new Error(`Gemini stopped early: ${candidate.finishReason}`);
  }

  const text = candidate.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
  if (!text.trim()) throw new Error('Gemini returned an empty response');
  return text;
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    // Structured output should make this unnecessary, but a stray code fence is
    // a cheap thing to survive.
    const match = /\{[\s\S]*\}/.exec(text);
    if (!match) throw new Error('Gemini response was not JSON');
    return JSON.parse(match[0]);
  }
}

/** Every number the report legitimately contains, for traceability checking. */
export function collectAllowedNumbers(report) {
  const allowed = new Set([0]);

  const walk = (node) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'number' && Number.isFinite(node)) { allowed.add(node); return; }
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node === 'object') { Object.values(node).forEach(walk); }
  };

  walk(report.metrics);
  walk(report.windows);
  for (const f of report.flags ?? []) walk(f.values);

  // Threshold values are legitimately quotable: the prompt hands the model
  // explanations like "past the 22 kt caution threshold", so quoting 22 back is
  // faithful reporting, not invention. "Traceable to input" has to mean the
  // whole input, not just the measurements - otherwise the validator rejects
  // the model for doing exactly what it was asked to do.
  const numbersIn = (text) => {
    for (const m of String(text).match(/-?\d+(?:[.,]\d+)?/g) ?? []) {
      const n = Number(m.replace(',', '.'));
      if (Number.isFinite(n)) allowed.add(n);
    }
  };

  for (const activity of Object.values(report.activities ?? {})) {
    for (const limit of activity.limits ?? []) numbersIn(limit);
  }
  for (const f of report.flags ?? []) {
    if (f.reason) numbersIn(f.reason);
  }

  // The date and the window hours are legitimately quotable.
  const [y, mo, d] = report.forecast_date.split('-').map(Number);
  allowed.add(y); allowed.add(mo); allowed.add(d);
  for (const w of report.windows ?? []) {
    const [start, end] = String(w.label).split('-');
    allowed.add(Number(start.slice(0, 2)));
    allowed.add(Number(end.slice(0, 2)));
  }

  return allowed;
}

const NUMBER_RE = /-?\d+(?:[.,]\d+)?/g;

/**
 * Tolerance is absolute, not relative.
 *
 * A relative tolerance scales with the value, so a 5% window around a wave
 * direction of 90 degrees silently accepted a fabricated "88 kt" - the numbers
 * are compared bare, without units, so a bearing can vouch for a wind speed.
 * Half a unit covers every way a model legitimately rounds (27.6 -> "28",
 * 0.54 -> "0.5") and nothing else.
 */
const ROUNDING_TOLERANCE = 0.5;

function traceable(n, allowed) {
  for (const v of allowed) {
    if (Math.abs(n - v) <= ROUNDING_TOLERANCE) return true;
  }
  return false;
}

/**
 * Numbers in the prose that do not correspond to any measurement.
 *
 * This is the spec's "verify each claim is traceable to input" turned into
 * something mechanical. A hallucinated "gusting to 45 knots" fails here even
 * though it is perfectly well-formed JSON.
 */
export function findUntraceableNumbers(strings, allowed) {
  const offenders = [];

  for (const s of strings) {
    if (typeof s !== 'string') continue;
    // Ignore ISO dates and clock times, which are checked structurally elsewhere.
    const cleaned = s.replace(/\d{4}-\d{2}-\d{2}/g, ' ').replace(/\d{1,2}:\d{2}/g, ' ');
    for (const match of cleaned.match(NUMBER_RE) ?? []) {
      const n = Number(match.replace(',', '.'));
      if (!Number.isFinite(n)) continue;
      if (!traceable(n, allowed)) offenders.push({ text: s, number: n });
    }
  }

  return offenders;
}

function proseStrings(llm) {
  return [
    llm?.sailing?.reason,
    llm?.fishing?.shore_reason,
    llm?.fishing?.small_boat_reason,
    llm?.swimming?.reason,
    llm?.key_conditions,
    llm?.best_window,
    ...(Array.isArray(llm?.warnings) ? llm.warnings : []),
  ].filter((s) => typeof s === 'string');
}

function checkSchema(llm) {
  const issues = [];
  const validRating = (r) => Object.values(RATING).includes(r);

  if (!llm || typeof llm !== 'object') return ['response was not an object'];
  for (const field of ['location', 'forecast_date', 'window', 'key_conditions', 'disclaimer']) {
    if (typeof llm[field] !== 'string' || !llm[field].trim()) issues.push(`missing or empty: ${field}`);
  }
  if (!llm.sailing || !validRating(llm.sailing.rating)) issues.push('sailing.rating invalid');
  if (typeof llm.sailing?.reason !== 'string' || !llm.sailing.reason.trim()) issues.push('sailing.reason missing');
  if (!llm.fishing || !validRating(llm.fishing.shore_rating)) issues.push('fishing.shore_rating invalid');
  if (!validRating(llm.fishing?.small_boat_rating)) issues.push('fishing.small_boat_rating invalid');
  if (typeof llm.fishing?.shore_reason !== 'string' || !llm.fishing.shore_reason.trim()) issues.push('fishing.shore_reason missing');
  if (typeof llm.fishing?.small_boat_reason !== 'string' || !llm.fishing.small_boat_reason.trim()) issues.push('fishing.small_boat_reason missing');
  if (!llm.swimming || !validRating(llm.swimming.rating)) issues.push('swimming.rating invalid');
  if (typeof llm.swimming?.reason !== 'string' || !llm.swimming.reason.trim()) issues.push('swimming.reason missing');
  if (!Array.isArray(llm.warnings)) issues.push('warnings must be an array');

  return issues;
}

function checkLanguage(strings, language) {
  const patterns = FORBIDDEN[language] ?? FORBIDDEN.en;
  const hits = [];
  for (const s of strings) {
    for (const p of patterns) if (p.test(s)) hits.push({ text: s, pattern: String(p) });
  }
  return hits;
}

/**
 * Validate and normalise. Never throws - returns a verdict the workflow can
 * branch on and log.
 *
 * On success, `value` carries ratings taken from the deterministic assessment,
 * not from the model, and `rating_overrides` records any the model had tried to
 * change (useful signal when tuning the prompt).
 */
export function validateLlmOutput({ raw, report }) {
  const issues = [];
  let llm;

  // Accepts any of the three shapes this is called with: the raw Gemini
  // envelope (n8n HTTP node), a JSON string, or an already-parsed object.
  try {
    if (typeof raw === 'string') {
      llm = parseJson(raw);
    } else if (raw && (raw.candidates || raw.promptFeedback)) {
      llm = parseJson(extractText(raw));
    } else {
      llm = raw;
    }
  } catch (err) {
    return { ok: false, reason: 'parse_failed', issues: [err.message], value: null };
  }

  const schemaIssues = checkSchema(llm);
  if (schemaIssues.length) {
    return { ok: false, reason: 'schema_failed', issues: schemaIssues, value: null };
  }

  const strings = proseStrings(llm);

  const untraceable = findUntraceableNumbers(strings, collectAllowedNumbers(report));
  if (untraceable.length) {
    return {
      ok: false,
      reason: 'untraceable_numbers',
      issues: untraceable.map((o) => `"${o.number}" in: ${o.text}`),
      value: null,
    };
  }

  const forbidden = checkLanguage(strings, report.language);
  if (forbidden.length) {
    return {
      ok: false,
      reason: 'forbidden_language',
      issues: forbidden.map((o) => `${o.pattern} matched: ${o.text}`),
      value: null,
    };
  }

  // A warning claiming official status when nothing was checked is a hard fail.
  if (!report.official_alerts_checked) {
    const CLAIMS_OFFICIAL = /\bofficial (warning|alert|advisory)\b|\bavis officiel\b|\bwarning (is )?in force\b|\balerte officielle\b/i;
    const DISCLAIMS = /not checked|non v[ée]rifi|could not be checked|unavailable/i;
    const impliesOfficial = (llm.warnings ?? [])
      .some((w) => CLAIMS_OFFICIAL.test(w) && !DISCLAIMS.test(w));
    if (impliesOfficial) {
      return { ok: false, reason: 'implied_official_warning', issues: llm.warnings, value: null };
    }
  }

  // --- Re-stamp ratings from the deterministic assessment ------------------
  const overrides = [];
  const stamp = (path, current, authoritative) => {
    if (current !== authoritative) overrides.push({ field: path, llm: current, applied: authoritative });
    return authoritative;
  };

  const a = report.activities;
  llm.sailing.rating = stamp('sailing.rating', llm.sailing.rating, a.sailing.rating);
  llm.fishing.shore_rating = stamp('fishing.shore_rating', llm.fishing.shore_rating, a.fishing_shore.rating);
  llm.fishing.small_boat_rating = stamp('fishing.small_boat_rating', llm.fishing.small_boat_rating, a.fishing_small_boat.rating);
  llm.swimming.rating = stamp('swimming.rating', llm.swimming.rating, a.swimming.rating);

  // Metadata is authoritative too - the model has no business editing these.
  llm.location = report.location.name;
  llm.forecast_date = report.forecast_date;
  llm.window = report.headline_window.label;

  return {
    ok: true,
    reason: 'valid',
    issues,
    value: llm,
    rating_overrides: overrides,
  };
}

/** Convenience for tests and the n8n Code node: every deterministic rating. */
export function deterministicRatings(report) {
  return Object.fromEntries(ACTIVITIES.map((a) => [a, report.activities[a].rating]));
}
