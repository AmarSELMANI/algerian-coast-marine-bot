/**
 * Regressions from two live failures against the real Gemini API.
 *
 * 1. MAX_TOKENS with an apparently generous budget. Current Gemini models bill
 *    internal reasoning against maxOutputTokens; measured on this exact prompt,
 *    thinking consumed 1148 of 1200 tokens and left 37 for the answer, so the
 *    JSON was truncated and unparseable on every single request.
 *
 * 2. The validator rejecting the model for quoting a threshold. The prompt
 *    hands over explanations like "past the 22 kt caution threshold", so 22 is
 *    part of the input - but the allowlist was built only from measurements.
 *    The model was being punished for faithful reporting.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { buildReport } from '../src/index.js';
import { buildGeminiRequest } from '../src/llm-request.js';
import { validateLlmOutput, collectAllowedNumbers, findUntraceableNumbers } from '../src/llm-validate.js';
import { makeFixture, thresholds, algiers, DATE, NOON } from './helpers.js';

const runtime = JSON.parse(await readFile(new URL('../config/runtime.json', import.meta.url), 'utf8'));

function report(opts = {}, reportOpts = {}) {
  const { forecast, marine } = makeFixture(opts);
  return buildReport({ forecast, marine, location: algiers, thresholds, date: DATE, now: NOON, ...reportOpts });
}

// --- 1. Token budget --------------------------------------------------------

test('the request disables thinking, which this task does not need', () => {
  const body = buildGeminiRequest(report()).body;
  assert.equal(body.generationConfig.thinkingConfig.thinkingBudget, 0);
});

test('the output budget leaves real room for the answer', () => {
  const body = buildGeminiRequest(report()).body;
  // Measured need with thinking off is ~570 tokens; French runs longer.
  assert.ok(
    body.generationConfig.maxOutputTokens >= 2048,
    'too small a budget truncates the JSON and every report silently falls back',
  );
});

test('config and code agree on the token settings', () => {
  // The workflow passes these from config, so a mismatch means the deployed
  // behaviour differs from what the tests here prove.
  assert.equal(runtime.llm.thinking_budget, 0);
  assert.ok(runtime.llm.max_output_tokens >= 2048);
});

test('token settings are overridable, and thinkingConfig can be omitted entirely', () => {
  const custom = buildGeminiRequest(report(), { maxOutputTokens: 4096, thinkingBudget: 512 }).body;
  assert.equal(custom.generationConfig.maxOutputTokens, 4096);
  assert.equal(custom.generationConfig.thinkingConfig.thinkingBudget, 512);

  // Some models reject the field outright; null must drop it rather than send 0.
  const omitted = buildGeminiRequest(report(), { thinkingBudget: null }).body;
  assert.ok(!('thinkingConfig' in omitted.generationConfig));
});

test('a truncated response is rejected rather than half-parsed', () => {
  const r = report();
  const truncated = {
    candidates: [{
      finishReason: 'MAX_TOKENS',
      content: { parts: [{ text: '{"location":"Algiers","sailing":{"rating":"CAU' }] },
    }],
  };

  const verdict = validateLlmOutput({ raw: truncated, report: r });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'parse_failed');
});

// --- 2. Thresholds are traceable -------------------------------------------

test('REGRESSION: a threshold quoted from the prompt is traceable', () => {
  // The exact rejection seen in production: the model wrote "the 22 kt caution
  // threshold", quoting the flag explanation it was given.
  const r = report({ wind_speed_10m: 30, wind_gusts_10m: 44 });

  const flagText = r.flags.map((f) => f.reason).join(' ');
  assert.match(flagText, /22 kt/, 'the fixture should produce a flag quoting the 22 kt threshold');

  const allowed = collectAllowedNumbers(r);
  assert.equal(
    findUntraceableNumbers(['Gusts hold above the 22 kt caution threshold.'], allowed).length,
    0,
    'a threshold value handed to the model must be quotable back',
  );
});

test('threshold values from the limit explanations are traceable too', () => {
  const r = report({ wave_height: 1.3, wind_gusts_10m: 40 });
  const allowed = collectAllowedNumbers(r);

  const limits = Object.values(r.activities).flatMap((a) => a.limits);
  const numbers = limits.join(' ').match(/\d+(?:\.\d+)?/g) ?? [];
  assert.ok(numbers.length > 0, 'the fixture should produce limits containing numbers');

  for (const n of numbers) {
    assert.equal(
      findUntraceableNumbers([`Value ${n} here.`], allowed).length, 0,
      `${n} appears in a limit shown to the model but was flagged as invented`,
    );
  }
});

test('but a genuinely invented number is STILL rejected', () => {
  // The widened allowlist must not become a blanket pass. This is the property
  // that matters: loosening a safety check is only acceptable if the check
  // still catches what it was built to catch.
  const r = report({ wind_speed_10m: 10, wind_gusts_10m: 15, wave_height: 0.3 });
  const allowed = collectAllowedNumbers(r);

  for (const invented of [88, 145, 63.5, 200]) {
    assert.equal(
      findUntraceableNumbers([`Gusts reach ${invented} kt this afternoon.`], allowed).length, 1,
      `${invented} was fabricated but slipped through the traceability check`,
    );
  }
});

test('a full response quoting thresholds passes end to end', () => {
  const r = report({ wind_speed_10m: 30, wind_gusts_10m: 44 });
  const m = r.metrics;

  const verdict = validateLlmOutput({
    raw: {
      location: r.location.name,
      forecast_date: r.forecast_date,
      window: r.headline_window.label,
      sailing: {
        rating: r.activities.sailing.rating,
        reason: `Gusts hold near ${m.wind.gust_sustained_kt} kt, past the 22 kt caution threshold, peaking at ${m.wind.gust_max_kt} kt.`,
      },
      fishing: {
        shore_rating: r.activities.fishing_shore.rating,
        shore_reason: `Waves near ${m.waves.max_m} m.`,
        small_boat_rating: r.activities.fishing_small_boat.rating,
        small_boat_reason: `Gusts exceed the 22 kt limit for a small boat.`,
      },
      swimming: { rating: r.activities.swimming.rating, reason: `Sea near ${m.sea.sst_mean_c}°C.` },
      key_conditions: `Wind ${m.wind.mean_kmh} km/h.`,
      warnings: [],
      disclaimer: 'Forecast only.',
    },
    report: r,
  });

  assert.equal(verdict.ok, true, verdict.issues?.join('; '));
});
