import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { describeGustPeak } from '../src/metrics.js';
import { buildReport } from '../src/index.js';
import { renderFallback } from '../src/render.js';
import { validateLlmOutput } from '../src/llm-validate.js';
import { makeFixture, thresholds, algiers, DATE, NOON, loadLiveFixture, fixtureArgs } from './helpers.js';

const i18n = JSON.parse(await readFile(new URL('../config/i18n.json', import.meta.url), 'utf8'));

test('gust peak profile measures magnitude, duration and the sustained level', () => {
  const wind = [10, 10, 10, 10];
  const steady = describeGustPeak(wind, [16, 17, 17, 16]);
  assert.ok(steady.factor < 2);
  // A steady wind puts every hour within 10% of the peak - which is exactly the
  // signal that separates a real blow from a one-hour artefact.
  assert.equal(steady.peak_hours, 4);
  assert.equal(steady.sustained_kmh, 17);

  const spike = describeGustPeak([10, 10, 4.7, 10], [15, 15, 51, 15]);
  assert.ok(spike.factor > 10);
  assert.equal(spike.peak_hours, 1);
  // The lone 51 is excluded from the sustained level; 15 is what the wind
  // actually held.
  assert.equal(spike.sustained_kmh, 15);
});

test('a one-hour spike caps the day at CAUTION - not GOOD, not AVOID', () => {
  // Modelled on data actually returned for Algiers on 2026-08-27: 4.7 km/h
  // sustained with a 51.1 km/h gust in a single hour out of thirteen.
  //
  // AVOID for the whole day overstates a single anomalous hour; GOOD would
  // hide a 27 kt gust. CAUTION plus an explicit note is the honest answer, and
  // it is the one that keeps the report worth reading.
  const hours = 24;
  const wind = Array.from({ length: hours }, () => 5);
  const gust = Array.from({ length: hours }, () => 12);
  gust[16] = 51.1;
  wind[16] = 4.7;

  const { forecast, marine } = makeFixture({ wind_speed_10m: wind, wind_gusts_10m: gust });
  const r = buildReport({ forecast, marine, location: algiers, thresholds, date: DATE, now: NOON });

  const spikeFlag = r.flags.find((f) => f.code === 'GUST_SPIKE');
  assert.ok(spikeFlag, 'the spike should be identified');
  assert.equal(spikeFlag.severity, 'caution', 'a 27 kt peak must carry weight, not be filed as trivia');

  assert.equal(r.activities.sailing.rating, 'CAUTION');
  assert.notEqual(r.activities.sailing.rating, 'GOOD');

  // The peak is still the number the user is shown - it is never hidden.
  const msg = renderFallback(r, i18n);
  assert.ok(msg.includes(String(r.metrics.wind.gust_max_kmh)), 'the peak gust must appear in the report');
  assert.match(msg, /brief one-hour spike/i);
});

test('a sustained blow is rated on the blow, not written off as a spike', () => {
  const { forecast, marine } = makeFixture({ wind_speed_10m: 40, wind_gusts_10m: 60 });
  const r = buildReport({ forecast, marine, location: algiers, thresholds, date: DATE, now: NOON });

  assert.ok(!r.flags.some((f) => f.code === 'GUST_SPIKE'), 'a real gale must not be labelled an artefact');
  assert.equal(r.activities.sailing.rating, 'AVOID');
  assert.equal(r.metrics.wind.gust_sustained_kt, r.metrics.wind.gust_max_kt);
});

test('two strong hours are enough to count as sustained', () => {
  // The boundary that matters: one bad hour is a spike, two is weather.
  const hours = 24;
  const gust = Array.from({ length: hours }, () => 12);
  gust[14] = 62;
  gust[15] = 61;

  const { forecast, marine } = makeFixture({ wind_speed_10m: 30, wind_gusts_10m: gust });
  const r = buildReport({ forecast, marine, location: algiers, thresholds, date: DATE, now: NOON });

  assert.ok(r.metrics.wind.gust_sustained_kt > 30, 'the second strong hour must set the sustained level');
  assert.equal(r.activities.sailing.rating, 'AVOID');
});

test('the peak still governs when the rating basis is set to peak', () => {
  // The policy is configurable; this proves the switch actually works.
  const peakPolicy = JSON.parse(JSON.stringify(thresholds));
  peakPolicy.gust_policy.rating_basis = 'peak';

  const hours = 24;
  const gust = Array.from({ length: hours }, () => 12);
  gust[16] = 80;

  const { forecast, marine } = makeFixture({ wind_speed_10m: 5, wind_gusts_10m: gust });
  const r = buildReport({ forecast, marine, location: algiers, thresholds: peakPolicy, date: DATE, now: NOON });

  assert.equal(r.activities.sailing.rating, 'AVOID');
});

test('light wind is not announced alongside strong gusts', () => {
  // Reporting "very light wind" next to a 27 kt gust reads as a contradiction
  // and undermines the credibility of the rest of the report.
  const hours = 24;
  const wind = Array.from({ length: hours }, () => 4);
  const gust = Array.from({ length: hours }, () => 12);
  gust[16] = 51.1;

  const { forecast, marine } = makeFixture({ wind_speed_10m: wind, wind_gusts_10m: gust });
  const r = buildReport({ forecast, marine, location: algiers, thresholds, date: DATE, now: NOON });

  assert.ok(!r.flags.some((f) => f.code === 'LIGHT_WIND'));

  const calm = makeFixture({ wind_speed_10m: 4, wind_gusts_10m: 8 });
  const calmReport = buildReport({
    forecast: calm.forecast, marine: calm.marine, location: algiers, thresholds, date: DATE, now: NOON,
  });
  assert.ok(calmReport.flags.some((f) => f.code === 'LIGHT_WIND'), 'a genuinely calm day should still say so');
});

test('SELF-CONSISTENCY: our own templates pass our own forbidden-language rules', () => {
  // The fallback text and the LLM output are held to the same standard. If a
  // phrase would be rejected coming from the model, it must not appear in a
  // template either.
  const cases = [
    { opts: { wind_speed_10m: 55, wind_gusts_10m: 80, wave_height: 2.6 }, lang: 'en' },
    { opts: { wind_speed_10m: 55, wind_gusts_10m: 80, wave_height: 2.6 }, lang: 'fr' },
    { opts: { wind_speed_10m: 10, wind_gusts_10m: 15, wave_height: 0.2 }, lang: 'en' },
    { opts: { wind_speed_10m: 10, wind_gusts_10m: 15, wave_height: 0.2 }, lang: 'fr' },
  ];

  for (const { opts, lang } of cases) {
    const { forecast, marine } = makeFixture(opts);
    const r = buildReport({
      forecast, marine, location: algiers, thresholds, date: DATE, now: NOON, language: lang,
    });
    const msg = renderFallback(r, i18n).replace(/<[^>]+>/g, '');

    // Reuse the validator's language gate by feeding the rendered text through it.
    const probe = {
      location: r.location.name,
      forecast_date: r.forecast_date,
      window: r.headline_window.label,
      sailing: { rating: r.activities.sailing.rating, reason: msg },
      fishing: {
        shore_rating: r.activities.fishing_shore.rating,
        shore_reason: 'ok',
        small_boat_rating: r.activities.fishing_small_boat.rating,
        small_boat_reason: 'ok',
      },
      swimming: { rating: r.activities.swimming.rating, reason: 'ok' },
      key_conditions: 'ok',
      warnings: [],
      disclaimer: 'ok',
    };

    const verdict = validateLlmOutput({ raw: probe, report: r });
    assert.notEqual(
      verdict.reason, 'forbidden_language',
      `the ${lang} fallback template uses wording we forbid the model from using: ${verdict.issues?.join('; ')}`,
    );
  }
});

test('the recorded Algiers day produces a coherent report end to end', async () => {
  const fixture = await loadLiveFixture('algiers');
  const r = buildReport(fixtureArgs(fixture));

  const msg = renderFallback(r, i18n);
  assert.ok(msg.length < 4096);
  assert.match(msg, /Marine outlook — Algiers/);

  // The ensemble must actually have engaged on recorded production-shaped data.
  assert.ok(r.uncertainty.marine_model_count >= 3, 'the wave ensemble should contribute several models');
  assert.ok(r.uncertainty.atmospheric_model_count >= 2, 'the wind ensemble should contribute several models');

  // The separate sea-state request must have supplied what the wave models cannot.
  assert.notEqual(r.metrics.sea.sst_mean_c, null, 'sea temperature should not be missing');
  assert.ok(
    !r.activities.swimming.limits.some((l) => /sea surface temperature unavailable/i.test(l)),
    'swimming must not be capped for missing sea temperature we do in fact have',
  );

  assert.ok(!r.flags.some((f) => f.code === 'LIGHT_WIND' && r.metrics.wind.gust_max_kt > 22));
});
