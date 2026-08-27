import test from 'node:test';
import assert from 'node:assert/strict';

import { worst, RATING, ACTIVITIES } from '../src/assess.js';
import { buildReport } from '../src/index.js';
import { makeFixture, thresholds, algiers, DATE, NOON, loadLiveFixture } from './helpers.js';

function report(fixtureOpts = {}, reportOpts = {}) {
  const { forecast, marine } = makeFixture(fixtureOpts);
  return buildReport({
    forecast, marine, location: algiers, thresholds, date: DATE, now: NOON, ...reportOpts,
  });
}

function flagCodes(r) {
  return r.flags.map((f) => f.code);
}

test('worst() is monotonic and never improves a rating', () => {
  assert.equal(worst('GOOD', 'CAUTION'), 'CAUTION');
  assert.equal(worst('AVOID', 'GOOD'), 'AVOID');
  assert.equal(worst('CAUTION', 'AVOID', 'GOOD'), 'AVOID');
  assert.equal(worst('GOOD', 'GOOD'), 'GOOD');
  assert.equal(worst(), 'GOOD');
});

test('a calm summer day rates GOOD across the board', () => {
  const r = report({
    wind_speed_10m: 10, wind_gusts_10m: 16, wave_height: 0.2, wave_period: 7,
    sea_surface_temperature: 25, ocean_current_velocity: 0.5, weather_code: 0,
  });

  for (const activity of ACTIVITIES) {
    assert.equal(r.activities[activity].rating, RATING.GOOD, `${activity} should be GOOD on a calm day`);
  }
  assert.equal(r.data_status, 'complete');
});

test('a gale rates AVOID everywhere and explains why', () => {
  const r = report({
    wind_speed_10m: 55, wind_gusts_10m: 80, wave_height: 2.6, wave_period: 6,
  });

  for (const activity of ACTIVITIES) {
    assert.equal(r.activities[activity].rating, RATING.AVOID, `${activity} must be AVOID in a gale`);
    assert.ok(r.activities[activity].limits.length > 0, `${activity} must state a reason`);
  }
  assert.ok(flagCodes(r).includes('HIGH_WIND'));
  assert.ok(flagCodes(r).includes('HIGH_WAVES'));
});

test('INVARIANT: nothing is ever GOOD while a high_risk flag affects it', () => {
  // Swept across a wide grid of conditions rather than a handful of cases -
  // this is the one property the whole safety design rests on.
  const winds = [0, 5, 15, 25, 35, 45, 60, 90];
  const waves = [0, 0.2, 0.6, 1.0, 1.6, 2.4, 4.0];
  const periods = [3, 4.5, 6, 9];
  const ssts = [12, 17, 19, 21, 26];
  const currents = [0, 1.5, 2.8, 4.0];
  const codes = [0, 3, 61, 82, 95];
  let checked = 0;

  for (const gust of winds) {
    for (const wave of waves) {
      for (const period of periods) {
        const sst = ssts[checked % ssts.length];
        const current = currents[checked % currents.length];
        const code = codes[checked % codes.length];

        const r = report({
          wind_speed_10m: gust * 0.7, wind_gusts_10m: gust,
          wave_height: wave, wave_period: period,
          sea_surface_temperature: sst, ocean_current_velocity: current,
          weather_code: code,
        });

        const highRisk = r.flags.filter((f) => f.severity === 'high_risk');
        for (const flag of highRisk) {
          for (const activity of flag.affects) {
            assert.notEqual(
              r.activities[activity].rating, RATING.GOOD,
              `${activity} was GOOD despite high_risk flag ${flag.code} `
              + `(gust ${gust} km/h, wave ${wave} m, period ${period} s, sst ${sst}, current ${current}, code ${code})`,
            );
          }
        }
        checked++;
      }
    }
  }

  assert.ok(checked >= 200, `expected a broad sweep, only ran ${checked} combinations`);
});

test('missing essential marine data forces AVOID rather than a cheerful guess', () => {
  const { forecast, marine } = makeFixture();
  marine.hourly.wave_height = marine.hourly.time.map(() => null);
  marine.hourly.wave_period = marine.hourly.time.map(() => null);

  const r = buildReport({ forecast, marine, location: algiers, thresholds, date: DATE, now: NOON });

  assert.equal(r.data_status, 'incomplete');
  assert.ok(flagCodes(r).includes('DATA_INCOMPLETE'));
  for (const activity of ACTIVITIES) {
    assert.equal(r.activities[activity].rating, RATING.AVOID, `${activity} must be AVOID with no wave data`);
  }
});

test('missing sea temperature caps swimming at CAUTION but leaves sailing alone', () => {
  const { forecast, marine } = makeFixture({
    wind_speed_10m: 10, wind_gusts_10m: 16, wave_height: 0.2, wave_period: 7,
  });
  marine.hourly.sea_surface_temperature = marine.hourly.time.map(() => null);

  const r = buildReport({ forecast, marine, location: algiers, thresholds, date: DATE, now: NOON });

  assert.equal(r.data_status, 'degraded');
  assert.equal(r.activities.swimming.rating, RATING.CAUTION);
  assert.equal(r.activities.sailing.rating, RATING.GOOD);
  assert.ok(r.activities.swimming.limits.some((l) => /sea surface temperature unavailable/i.test(l)));
});

test('short-period chop is caught even when the wave height alone looks benign', () => {
  const r = report({ wave_height: 0.9, wave_period: 4, wind_speed_10m: 20, wind_gusts_10m: 26 });

  assert.ok(flagCodes(r).includes('SHORT_PERIOD_CHOP'));
  assert.notEqual(r.activities.fishing_small_boat.rating, RATING.GOOD);
});

test('thunderstorms force AVOID regardless of a flat sea', () => {
  const r = report({
    wind_speed_10m: 8, wind_gusts_10m: 12, wave_height: 0.15, wave_period: 8, weather_code: 95,
  });

  assert.ok(flagCodes(r).includes('THUNDERSTORM_OR_SEVERE_WEATHER'));
  for (const activity of ACTIVITIES) {
    assert.equal(r.activities[activity].rating, RATING.AVOID);
  }
});

test('cold water hits swimming only', () => {
  const r = report({
    wind_speed_10m: 8, wind_gusts_10m: 12, wave_height: 0.2, wave_period: 8,
    sea_surface_temperature: 16,
  });

  assert.ok(flagCodes(r).includes('COLD_WATER'));
  assert.equal(r.activities.swimming.rating, RATING.AVOID);
  assert.equal(r.activities.sailing.rating, RATING.GOOD);
});

test('small-boat fishing is stricter than sailing at the same conditions', () => {
  const r = report({ wind_speed_10m: 24, wind_gusts_10m: 34, wave_height: 0.9, wave_period: 6 });
  const rank = { GOOD: 0, CAUTION: 1, AVOID: 2 };

  assert.ok(
    rank[r.activities.fishing_small_boat.rating] >= rank[r.activities.sailing.rating],
    'a small open boat must never be rated better than a sailing yacht in the same sea',
  );
});

test('activity profile shifts the thresholds as documented', () => {
  const conditions = { wind_speed_10m: 26, wind_gusts_10m: 34, wave_height: 1.1, wave_period: 6 };
  const beginner = report(conditions, { profile: 'beginner' });
  const experienced = report(conditions, { profile: 'experienced' });
  const rank = { GOOD: 0, CAUTION: 1, AVOID: 2 };

  assert.ok(
    rank[beginner.activities.sailing.rating] >= rank[experienced.activities.sailing.rating],
    'the beginner profile must never be more permissive than the experienced one',
  );
  assert.equal(beginner.activities.sailing.rating, RATING.AVOID);
});

test('unchecked official alerts are declared, never implied to be clear', () => {
  const r = report();
  assert.equal(r.official_alerts_checked, false);
  assert.ok(flagCodes(r).includes('OFFICIAL_ALERTS_NOT_CHECKED'));
});

test('a verified official warning forces AVOID everywhere', () => {
  const { forecast, marine } = makeFixture({ wave_height: 0.2, wind_gusts_10m: 10 });
  const r = buildReport({
    forecast, marine, location: algiers, thresholds, date: DATE, now: NOON,
    alerts: { checked: true, source: 'test-feed', warnings: [{ title: 'Strong wind warning' }] },
  });

  assert.ok(flagCodes(r).includes('OFFICIAL_WARNING_PRESENT'));
  for (const activity of ACTIVITIES) assert.equal(r.activities[activity].rating, RATING.AVOID);
});

test('light wind is informational, not a safety downgrade', () => {
  const r = report({ wind_speed_10m: 3, wind_gusts_10m: 6, wave_height: 0.1, wave_period: 8 });

  const light = r.flags.find((f) => f.code === 'LIGHT_WIND');
  assert.ok(light);
  assert.equal(light.severity, 'info');
  assert.equal(r.activities.sailing.rating, RATING.GOOD, 'a becalmed day is not a dangerous day');
});

test('every rating is one of the three allowed values, on real recorded data', async () => {
  const fixture = await loadLiveFixture('algiers');
  const date = fixture.forecast.hourly.time[0].slice(0, 10);
  const r = buildReport({
    forecast: fixture.forecast,
    marine: fixture.marine,
    location: fixture.location,
    thresholds,
    date,
    now: new Date(`${date}T06:00:00Z`),
  });

  for (const activity of ACTIVITIES) {
    assert.ok(['GOOD', 'CAUTION', 'AVOID'].includes(r.activities[activity].rating));
  }
  assert.equal(r.metrics.window.hours_covered, 13);
  assert.ok(r.metrics.wind.gust_max_kt > 0);
  assert.ok(r.metrics.waves.max_m !== null);
  assert.equal(r.thresholds_version, thresholds.version);
});
