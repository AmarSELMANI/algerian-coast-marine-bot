import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { buildReport } from '../src/index.js';
import { buildGeminiRequest, buildLlmInput, responseSchema, systemInstruction } from '../src/llm-request.js';
import {
  validateLlmOutput, collectAllowedNumbers, findUntraceableNumbers, extractText,
} from '../src/llm-validate.js';
import { renderReport, renderFallback, renderDataUnavailable, escapeHtml } from '../src/render.js';
import { makeFixture, thresholds, algiers, DATE, NOON } from './helpers.js';

const i18n = JSON.parse(await readFile(new URL('../config/i18n.json', import.meta.url), 'utf8'));

function report(opts = {}, reportOpts = {}) {
  const { forecast, marine } = makeFixture(opts);
  return buildReport({ forecast, marine, location: algiers, thresholds, date: DATE, now: NOON, ...reportOpts });
}

/** A well-formed response echoing the deterministic ratings. */
function goodResponse(r, overrides = {}) {
  const m = r.metrics;
  return {
    location: r.location.name,
    forecast_date: r.forecast_date,
    window: r.headline_window.label,
    sailing: {
      rating: r.activities.sailing.rating,
      reason: `Wind averages ${m.wind.mean_kt} kt with gusts to ${m.wind.gust_max_kt} kt over ${m.waves.max_m} m waves.`,
    },
    fishing: {
      shore_rating: r.activities.fishing_shore.rating,
      shore_reason: `Waves of ${m.waves.max_m} m keep the shoreline workable.`,
      small_boat_rating: r.activities.fishing_small_boat.rating,
      small_boat_reason: `Gusts to ${m.wind.gust_max_kt} kt are the limiting factor for a small boat.`,
    },
    swimming: {
      rating: r.activities.swimming.rating,
      reason: `Sea temperature is ${m.sea.sst_mean_c}°C with ${m.waves.max_m} m of wave height.`,
    },
    key_conditions: `Wind ${m.wind.mean_kmh} km/h, waves ${m.waves.max_m} m, period ${m.waves.period_mean_s} s.`,
    warnings: [],
    best_window: '',
    disclaimer: 'Forecast only. Check official marine alerts before going out.',
    ...overrides,
  };
}

test('the request pins JSON output and constrains ratings to the three values', () => {
  const r = report();
  const req = buildGeminiRequest(r);

  assert.match(req.endpoint, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/.+:generateContent$/);
  assert.equal(req.body.generationConfig.response_mime_type, 'application/json');

  const schema = responseSchema();
  assert.deepEqual(schema.properties.sailing.properties.rating.enum, ['GOOD', 'CAUTION', 'AVOID']);
  assert.deepEqual(schema.properties.fishing.properties.small_boat_rating.enum, ['GOOD', 'CAUTION', 'AVOID']);
});

test('the model receives summarised data, never the raw hourly arrays', () => {
  const r = report();
  const input = buildLlmInput(r);
  const serialised = JSON.stringify(input);

  assert.ok(!serialised.includes('T06:00'), 'hourly timestamps leaked into the prompt');
  assert.equal(input.measurements.wind_mean_kt, r.metrics.wind.mean_kt);
  assert.ok(input.hazard_flags.every((f) => f.code && f.severity));
});

test('the system instruction states the language and the overwrite rule', () => {
  assert.match(systemInstruction('fr'), /French/);
  assert.match(systemInstruction('en'), /overwritten/i);
});

test('a clean response passes and keeps the deterministic ratings', () => {
  const r = report();
  const verdict = validateLlmOutput({ raw: goodResponse(r), report: r });

  assert.equal(verdict.ok, true, verdict.issues?.join('; '));
  assert.equal(verdict.value.sailing.rating, r.activities.sailing.rating);
  assert.equal(verdict.rating_overrides.length, 0);
});

test('an LLM that upgrades a rating is overruled, not trusted', () => {
  // The whole point of the design: even a model that returns GOOD for a gale
  // cannot put GOOD in front of a user.
  const r = report({ wind_speed_10m: 55, wind_gusts_10m: 80, wave_height: 2.6, wave_period: 6 });
  assert.equal(r.activities.sailing.rating, 'AVOID');

  const tampered = goodResponse(r, {
    sailing: { rating: 'GOOD', reason: `Gusts reach ${r.metrics.wind.gust_max_kt} kt.` },
  });
  const verdict = validateLlmOutput({ raw: tampered, report: r });

  assert.equal(verdict.ok, true);
  assert.equal(verdict.value.sailing.rating, 'AVOID');
  assert.equal(verdict.rating_overrides.length, 1);
  assert.deepEqual(verdict.rating_overrides[0], { field: 'sailing.rating', llm: 'GOOD', applied: 'AVOID' });
});

test('a hallucinated measurement is caught and the response rejected', () => {
  const r = report({ wind_gusts_10m: 18 });
  const tampered = goodResponse(r, {
    sailing: { rating: r.activities.sailing.rating, reason: 'Gusts reach 45 kt by mid-afternoon.' },
  });

  const verdict = validateLlmOutput({ raw: tampered, report: r });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'untraceable_numbers');
  assert.match(verdict.issues[0], /45/);
});

test('rounding a real value is allowed; inventing one is not', () => {
  const r = report({ wind_speed_10m: 18.4, wind_gusts_10m: 27.3 });
  const allowed = collectAllowedNumbers(r);

  const rounded = findUntraceableNumbers([`Gusts to ${Math.round(r.metrics.wind.gust_max_kt)} kt.`], allowed);
  assert.equal(rounded.length, 0, 'a rounded real value must pass');

  const invented = findUntraceableNumbers(['Gusts to 63 kt.'], allowed);
  assert.equal(invented.length, 1);
});

test('dates and clock times in prose are not treated as measurements', () => {
  const r = report();
  const allowed = collectAllowedNumbers(r);
  const offenders = findUntraceableNumbers([`On ${DATE} between 06:00 and 19:00.`], allowed);
  assert.equal(offenders.length, 0);
});

test('overconfident wording is rejected in both languages', () => {
  const en = report();
  const enBad = validateLlmOutput({
    raw: goodResponse(en, { swimming: { rating: en.activities.swimming.rating, reason: 'It is safe to swim today.' } }),
    report: en,
  });
  assert.equal(enBad.ok, false);
  assert.equal(enBad.reason, 'forbidden_language');

  const fr = report({}, { language: 'fr' });
  const frBad = validateLlmOutput({
    raw: goodResponse(fr, { swimming: { rating: fr.activities.swimming.rating, reason: 'Les conditions sont parfaites.' } }),
    report: fr,
  });
  assert.equal(frBad.ok, false);
  assert.equal(frBad.reason, 'forbidden_language');
});

test('claiming an official warning that was never checked is rejected', () => {
  const r = report();
  assert.equal(r.official_alerts_checked, false);

  const verdict = validateLlmOutput({
    raw: goodResponse(r, { warnings: ['An official warning is in force for this coast.'] }),
    report: r,
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'implied_official_warning');
});

test('saying warnings were NOT checked is allowed', () => {
  const r = report();
  const verdict = validateLlmOutput({
    raw: goodResponse(r, { warnings: ['Official marine warnings were not checked for this report.'] }),
    report: r,
  });
  assert.equal(verdict.ok, true, verdict.issues?.join('; '));
});

test('malformed and truncated responses fail closed', () => {
  const r = report();

  assert.equal(validateLlmOutput({ raw: 'not json at all', report: r }).reason, 'parse_failed');
  assert.equal(validateLlmOutput({ raw: { location: 'Algiers' }, report: r }).reason, 'schema_failed');
  assert.equal(
    validateLlmOutput({ raw: goodResponse(r, { sailing: { rating: 'PROBABLY_FINE', reason: 'x' } }), report: r }).reason,
    'schema_failed',
  );
});

test('a blocked or empty Gemini envelope raises a clear error', () => {
  assert.throws(() => extractText({ promptFeedback: { blockReason: 'SAFETY' } }), /blocked/i);
  assert.throws(() => extractText({ candidates: [{ finishReason: 'RECITATION' }] }), /stopped early/i);
  assert.throws(() => extractText({ candidates: [{ content: { parts: [{ text: '  ' }] } }] }), /empty/i);
});

test('a real Gemini envelope is unwrapped correctly', () => {
  const r = report();
  const envelope = {
    candidates: [{
      finishReason: 'STOP',
      content: { parts: [{ text: JSON.stringify(goodResponse(r)) }] },
    }],
  };
  const verdict = validateLlmOutput({ raw: envelope, report: r });
  assert.equal(verdict.ok, true, verdict.issues?.join('; '));
});

// --- Rendering -------------------------------------------------------------

test('the fallback report contains every element the spec requires', () => {
  const r = report({ wind_speed_10m: 20, wind_gusts_10m: 30, wave_height: 0.9, wave_period: 5 });
  const msg = renderFallback(r, i18n);

  assert.match(msg, /Marine outlook/);
  assert.match(msg, new RegExp(DATE));
  assert.match(msg, /Sailing:/);
  assert.match(msg, /Shore:/);
  assert.match(msg, /Small boat:/);
  assert.match(msg, /Swimming:/);
  assert.match(msg, /Key forecast:/);
  assert.match(msg, /km\/h.*kt.*waves.*period/s);
  assert.match(msg, /Forecast only/);
  assert.match(msg, /official marine (alerts|warnings)/i);
});

test('the fallback works in French with no English leaking through', () => {
  const r = report({ wind_speed_10m: 30, wind_gusts_10m: 45 }, { language: 'fr' });
  const msg = renderFallback(r, i18n);

  assert.match(msg, /Conditions marines/);
  assert.match(msg, /Voile:/);
  assert.match(msg, /Baignade:/);
  assert.match(msg, /Prévision seulement/);
  assert.ok(!/\bSailing\b/.test(msg), 'English label leaked into the French report');
  assert.ok(!/\bGOOD\b|\bCAUTION\b|\bAVOID\b/.test(msg), 'untranslated rating word leaked into the French report');
});

test('both renderers agree on ratings and numbers; only the prose differs', () => {
  const r = report({ wind_speed_10m: 24, wind_gusts_10m: 34, wave_height: 1.1, wave_period: 5 });
  const verdict = validateLlmOutput({ raw: goodResponse(r), report: r });

  const withLlm = renderReport(r, verdict.value, i18n);
  const withoutLlm = renderFallback(r, i18n);

  for (const msg of [withLlm, withoutLlm]) {
    assert.match(msg, new RegExp(`${r.activities.sailing.rating}`));
    assert.ok(msg.includes(String(r.metrics.waves.max_m)), 'wave height missing from a rendered report');
  }
});

test('reports stay within one Telegram message and the spec length target', () => {
  const r = report({ wind_speed_10m: 24, wind_gusts_10m: 34, wave_height: 1.1, wave_period: 4 });
  const msg = renderFallback(r, i18n);

  assert.ok(msg.length < 4096, `message is ${msg.length} chars, over the Telegram single-message limit`);
  const words = msg.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;
  assert.ok(words < 260, `report is ${words} words, well over the 130-220 target`);
});

test('HTML special characters are escaped so Telegram cannot reject the message', () => {
  assert.equal(escapeHtml('Cap & <Rock>'), 'Cap &amp; &lt;Rock&gt;');

  const r = report();
  const msg = renderReport(r, { sailing: { reason: 'Wind < 10 kt & steady' } }, i18n);
  assert.ok(msg.includes('&lt; 10 kt &amp; steady'));
});

test('a data-unavailable message never implies conditions are fine', () => {
  const msg = renderDataUnavailable('en', i18n, 'Algiers');
  assert.match(msg, /unavailable/i);
  assert.ok(!/GOOD/.test(msg));
  assert.match(msg, /Forecast only/);
});

test('an incomplete-data report states the limitation and rates nothing positively', () => {
  const { forecast, marine } = makeFixture();
  marine.hourly.wave_height = marine.hourly.time.map(() => null);
  marine.hourly.wave_period = marine.hourly.time.map(() => null);
  const r = buildReport({ forecast, marine, location: algiers, thresholds, date: DATE, now: NOON });

  const msg = renderFallback(r, i18n);
  assert.match(msg, /Essential forecast data is missing/);
  assert.ok(!/GOOD/.test(msg));
});
