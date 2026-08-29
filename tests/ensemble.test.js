/**
 * Tests for multi-model ensemble handling.
 *
 * Built after measuring, against the live API on a calm day, that the models
 * disagree by more than the width of the rating bands they feed:
 *   wave height  0.33 m mean spread   (swimming CAUTION band: 0.50 m)
 *   peak gust    10.9 kt mean spread  (sailing CAUTION band: 5 kt)
 *
 * At Skikda the wave forecast spanned 0.44-1.06 m for the same hour.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { collapseEnsemble, splitByModel, ensembleUncertainty } from '../src/ensemble.js';
import { buildReport } from '../src/index.js';
import { renderFallback } from '../src/render.js';
import { thresholds, algiers, DATE, NOON } from './helpers.js';

const i18n = JSON.parse(await readFile(new URL('../config/i18n.json', import.meta.url), 'utf8'));
const runtime = JSON.parse(await readFile(new URL('../config/runtime.json', import.meta.url), 'utf8'));

const MARINE = runtime.ensemble.marine_models;
const ATMOS = runtime.ensemble.atmospheric_models;

/** Multi-model marine response: one constant value per model. */
function marineEnsemble(perModelWave, { period = 7, hours = 24, date = DATE } = {}) {
  const time = Array.from({ length: hours }, (_, h) => `${date}T${String(h).padStart(2, '0')}:00`);
  const hourly = { time };
  const units = { time: 'iso8601' };

  for (const [model, wave] of Object.entries(perModelWave)) {
    hourly[`wave_height_${model}`] = time.map(() => wave);
    hourly[`wave_period_${model}`] = time.map(() => period);
    hourly[`sea_surface_temperature_${model}`] = time.map(() => 25);
    hourly[`swell_wave_height_${model}`] = time.map(() => wave * 0.7);
    hourly[`wave_direction_${model}`] = time.map(() => 20);
    units[`wave_height_${model}`] = 'm';
    units[`wave_period_${model}`] = 's';
    units[`sea_surface_temperature_${model}`] = '°C';
    units[`swell_wave_height_${model}`] = 'm';
    units[`wave_direction_${model}`] = '°';
  }

  return { hourly, hourly_units: units, timezone: 'Africa/Algiers' };
}

function atmosEnsemble(perModelGust, { wind = 12, hours = 24, date = DATE } = {}) {
  const time = Array.from({ length: hours }, (_, h) => `${date}T${String(h).padStart(2, '0')}:00`);
  const hourly = { time };
  const units = { time: 'iso8601' };

  for (const [model, gust] of Object.entries(perModelGust)) {
    hourly[`wind_gusts_10m_${model}`] = time.map(() => gust);
    hourly[`wind_speed_10m_${model}`] = time.map(() => wind);
    hourly[`wind_direction_10m_${model}`] = time.map(() => 20);
    hourly[`temperature_2m_${model}`] = time.map(() => 26);
    hourly[`weather_code_${model}`] = time.map(() => 1);
    hourly[`precipitation_probability_${model}`] = time.map(() => 5);
    hourly[`precipitation_${model}`] = time.map(() => 0);
    units[`wind_gusts_10m_${model}`] = 'km/h';
    units[`wind_speed_10m_${model}`] = 'km/h';
    units[`wind_direction_10m_${model}`] = '°';
    units[`temperature_2m_${model}`] = '°C';
    units[`weather_code_${model}`] = 'wmo code';
    units[`precipitation_probability_${model}`] = '%';
    units[`precipitation_${model}`] = 'mm';
  }

  return { hourly, hourly_units: units, timezone: 'Africa/Algiers' };
}

// --- Mechanics --------------------------------------------------------------

test('suffixed multi-model keys are split back into variable and model', () => {
  const split = splitByModel({
    time: [],
    wave_height_ewam: [1],
    wave_height_gwam: [2],
    wave_period_ewam: [7],
  }, MARINE);

  assert.deepEqual(Object.keys(split).sort(), ['wave_height', 'wave_period']);
  assert.deepEqual(Object.keys(split.wave_height).sort(), ['ewam', 'gwam']);
});

test('a single-model response passes through untouched', () => {
  const single = { hourly: { time: [`${DATE}T06:00`], wave_height: [0.5] }, hourly_units: { wave_height: 'm' } };
  const out = collapseEnsemble(single, MARINE);

  assert.deepEqual(out.hourly.wave_height, [0.5]);
  assert.equal(out.ensemble.model_count, 1);
});

test('wave height takes the HIGHEST model — the conservative direction', () => {
  const out = collapseEnsemble(marineEnsemble({ ewam: 0.5, gwam: 0.8, ecmwf_wam025: 0.68, meteofrance_wave: 0.42 }), MARINE);
  assert.equal(out.hourly.wave_height[0], 0.8);
});

test('SAFETY: wave period takes the SHORTEST model, not the longest', () => {
  // Getting this backwards would be actively dangerous, not merely wrong: a
  // steep 4 s sea would be presented as a comfortable 9 s swell.
  const out = collapseEnsemble(
    marineEnsemble({ ewam: 0.5, gwam: 0.5 }, { period: 4 }),
    MARINE,
  );
  const mixed = marineEnsemble({ ewam: 0.5, gwam: 0.5 });
  mixed.hourly.wave_period_ewam = mixed.hourly.wave_period_ewam.map(() => 9);
  mixed.hourly.wave_period_gwam = mixed.hourly.wave_period_gwam.map(() => 4);

  assert.equal(out.hourly.wave_period[0], 4);
  assert.equal(collapseEnsemble(mixed, MARINE).hourly.wave_period[0], 4, 'must take the shorter, steeper period');
});

test('SAFETY: sea temperature takes the COLDEST model', () => {
  const m = marineEnsemble({ ewam: 0.3, gwam: 0.3 });
  m.hourly.sea_surface_temperature_ewam = m.hourly.sea_surface_temperature_ewam.map(() => 24);
  m.hourly.sea_surface_temperature_gwam = m.hourly.sea_surface_temperature_gwam.map(() => 17);

  assert.equal(collapseEnsemble(m, MARINE).hourly.sea_surface_temperature[0], 17);
});

test('gusts take the highest model', () => {
  const out = collapseEnsemble(atmosEnsemble({ icon_eu: 24, ecmwf_ifs025: 20, ukmo_seamless: 18 }), ATMOS);
  assert.equal(out.hourly.wind_gusts_10m[0], 24);
});

test('a model with no coverage at this point is excluded from the ensemble', () => {
  // Real behaviour when a grid cell falls outside a model's domain: every
  // variable comes back null, not just one.
  const m = marineEnsemble({ ewam: 0.5, gwam: 0.8 });
  for (const key of Object.keys(m.hourly)) {
    if (key.endsWith('_gwam')) m.hourly[key] = m.hourly[key].map(() => null);
  }

  const out = collapseEnsemble(m, MARINE);
  assert.equal(out.hourly.wave_height[0], 0.5, 'the surviving model must define the value');
  assert.ok(!out.ensemble.contributing.includes('gwam'));
  assert.equal(out.ensemble.model_count, 1);
});

test('a model missing ONE variable still contributes the others', () => {
  // Partial coverage is common - a wave model may carry height but not period.
  // Dropping the whole model would discard usable data.
  const m = marineEnsemble({ ewam: 0.5, gwam: 0.8 });
  m.hourly.wave_period_gwam = m.hourly.wave_period_gwam.map(() => null);

  const out = collapseEnsemble(m, MARINE);
  assert.equal(out.hourly.wave_height[0], 0.8, 'gwam still sets the conservative wave height');
  assert.equal(out.ensemble.variables.wave_period.models_with_data, 1);
  assert.ok(out.ensemble.contributing.includes('gwam'));
});

test('units lose their model suffix so downstream lookups still work', () => {
  const out = collapseEnsemble(marineEnsemble({ ewam: 0.5, gwam: 0.8 }), MARINE);
  assert.equal(out.hourly_units.wave_height, 'm');
  assert.equal(out.hourly_units.wave_period, 's');
});

test('spread is measured across models', () => {
  const marine = collapseEnsemble(marineEnsemble({ ewam: 0.44, gwam: 0.76, ecmwf_wam025: 1.06 }), MARINE);
  const forecast = collapseEnsemble(atmosEnsemble({ icon_eu: 45, ecmwf_ifs025: 20 }), ATMOS);
  const u = ensembleUncertainty({ forecast, marine });

  assert.equal(u.wave_spread_m, 0.62);
  assert.deepEqual(u.wave_range_m, { min: 0.44, max: 1.06 });
  assert.ok(u.gust_spread_kt > 13);
  assert.equal(u.marine_model_count, 3);
});

// --- Effect on ratings ------------------------------------------------------

function ensembleReport(perModelWave, perModelGust, opts = {}) {
  return buildReport({
    forecast: atmosEnsemble(perModelGust),
    marine: marineEnsemble(perModelWave),
    location: algiers,
    thresholds,
    date: DATE,
    now: NOON,
    marineModels: MARINE,
    atmosphericModels: ATMOS,
    ...opts,
  });
}

test('the rating follows the most pessimistic model, not the average', () => {
  // Skikda's real numbers. The optimistic model alone would rate swimming GOOD.
  const r = ensembleReport(
    { meteofrance_wave: 0.44, gwam: 0.76, ecmwf_wam025: 1.06 },
    { icon_eu: 15, ecmwf_ifs025: 14, ukmo_seamless: 13 },
  );

  assert.equal(r.metrics.waves.max_m, 1.06, 'must rate on the highest model');
  assert.notEqual(r.activities.swimming.rating, 'GOOD');
});

test('wide disagreement raises FORECAST_UNCERTAIN and blocks GOOD', () => {
  const r = ensembleReport(
    { meteofrance_wave: 0.1, gwam: 0.15, ecmwf_wam025: 0.55 },
    { icon_eu: 12, ecmwf_ifs025: 11, ukmo_seamless: 10 },
  );

  const flag = r.flags.find((f) => f.code === 'FORECAST_UNCERTAIN');
  assert.ok(flag, 'a 0.45 m split should be flagged');
  assert.equal(flag.severity, 'caution');

  for (const activity of ['sailing', 'fishing_shore', 'fishing_small_boat', 'swimming']) {
    assert.notEqual(
      r.activities[activity].rating, 'GOOD',
      `${activity} was rated GOOD despite the models disagreeing by 0.45 m`,
    );
  }
});

test('models that agree do NOT trigger the uncertainty flag', () => {
  // The flag has to mean something. If it fired every day it would be ignored.
  const r = ensembleReport(
    { ewam: 0.30, gwam: 0.32, ecmwf_wam025: 0.28, meteofrance_wave: 0.31 },
    { icon_eu: 14, ecmwf_ifs025: 15, ukmo_seamless: 13 },
  );

  assert.ok(!r.flags.some((f) => f.code === 'FORECAST_UNCERTAIN'));
  assert.equal(r.activities.sailing.rating, 'GOOD');
});

test('the report states the range when models disagree', () => {
  const r = ensembleReport(
    { meteofrance_wave: 0.44, gwam: 0.76, ecmwf_wam025: 1.06 },
    { icon_eu: 15, ecmwf_ifs025: 14, ukmo_seamless: 13 },
  );
  const msg = renderFallback(r, i18n);

  assert.match(msg, /0\.44-1\.06 m/, 'the user should see the spread, not a single false-precision figure');
  assert.match(msg, /disagree/i);
});

test('the French report states the range too', () => {
  const r = ensembleReport(
    { meteofrance_wave: 0.44, gwam: 0.76, ecmwf_wam025: 1.06 },
    { icon_eu: 15, ecmwf_ifs025: 14, ukmo_seamless: 13 },
    { language: 'fr' },
  );
  const msg = renderFallback(r, i18n);

  assert.match(msg, /0\.44-1\.06 m/);
  assert.match(msg, /divergent/i);
});

test('the report records which models actually contributed', () => {
  const r = ensembleReport(
    { ewam: 0.3, gwam: 0.35 },
    { icon_eu: 14, ecmwf_ifs025: 15 },
  );

  assert.deepEqual(r.sources.marine_models, ['ewam', 'gwam']);
  assert.deepEqual(r.sources.atmospheric_models, ['ecmwf_ifs025', 'icon_eu']);
});

// --- Categorical weather codes ---------------------------------------------
//
// Measured against the live API for all six sites: ukmo_seamless produced 32 of
// the 33 forecast thunderstorm hours, icon_eu produced none. Combining the code
// by 'max' let that one model flag thunderstorms - and so force AVOID - on 12 of
// 18 site-days in settled late-August weather. A majority vote gives 1 of 18.

/** Sets one model's weather code for the whole day. */
function withCodes(response, perModelCode) {
  const out = { hourly: { ...response.hourly }, hourly_units: response.hourly_units, timezone: response.timezone };
  for (const [model, code] of Object.entries(perModelCode)) {
    out.hourly[`weather_code_${model}`] = out.hourly.time.map(() => code);
  }
  return out;
}

test('SAFETY: a minority thunderstorm forecast does not force AVOID on its own', () => {
  const forecast = withCodes(
    atmosEnsemble({ icon_eu: 14, ecmwf_ifs025: 15, ukmo_seamless: 13 }),
    { icon_eu: 1, ecmwf_ifs025: 2, ukmo_seamless: 95 },
  );
  const out = collapseEnsemble(forecast, ATMOS);

  // One of three is not a majority, so the combined code is not the storm.
  assert.ok(![95, 96, 99].includes(out.hourly.weather_code[0]),
    'one model out of three must not decide the whole ensemble');
});

test('SAFETY: a majority thunderstorm forecast is still carried through', () => {
  const forecast = withCodes(
    atmosEnsemble({ icon_eu: 14, ecmwf_ifs025: 15, ukmo_seamless: 13 }),
    { icon_eu: 95, ecmwf_ifs025: 95, ukmo_seamless: 1 },
  );
  const out = collapseEnsemble(forecast, ATMOS);
  assert.equal(out.hourly.weather_code[0], 95);
});

test('SAFETY: an even split on thunderstorms resolves to the storm', () => {
  const forecast = withCodes(
    atmosEnsemble({ icon_eu: 14, ecmwf_ifs025: 15 }),
    { icon_eu: 95, ecmwf_ifs025: 1 },
  );
  const out = collapseEnsemble(forecast, ATMOS);
  assert.equal(out.hourly.weather_code[0], 95);
});

test('a minority thunderstorm is reported as a caution, never discarded', () => {
  const r = buildReport({
    forecast: withCodes(
      atmosEnsemble({ icon_eu: 14, ecmwf_ifs025: 15, ukmo_seamless: 13 }),
      { icon_eu: 1, ecmwf_ifs025: 2, ukmo_seamless: 95 },
    ),
    marine: marineEnsemble({ ewam: 0.3, gwam: 0.3 }),
    location: algiers, thresholds, date: DATE, now: NOON,
    marineModels: MARINE, atmosphericModels: ATMOS,
  });

  const flag = r.flags.find((f) => f.code === 'SEVERE_WEATHER_POSSIBLE');
  assert.ok(flag, 'the outvoted model must still surface');
  assert.equal(flag.severity, 'caution');
  assert.deepEqual(flag.values.models, ['ukmo_seamless']);

  // Outvoted is not the same as wrong: it must still bar a GOOD rating.
  assert.notEqual(r.activities.sailing.rating, 'GOOD');
  assert.notEqual(r.activities.swimming.rating, 'GOOD');
});

test('weather codes are not ranked numerically', () => {
  // 71 (snow) is numerically above 65 (heavy rain) but they are labels, not a
  // scale; 'max' would have picked snow on the Algerian coast in August.
  const forecast = withCodes(
    atmosEnsemble({ icon_eu: 14, ecmwf_ifs025: 15, ukmo_seamless: 13 }),
    { icon_eu: 65, ecmwf_ifs025: 65, ukmo_seamless: 71 },
  );
  const out = collapseEnsemble(forecast, ATMOS);
  assert.equal(out.hourly.weather_code[0], 65, 'the agreed code must win over the numerically larger one');
});

// --- Uncertainty is scoped to the reported window ---------------------------

test('SAFETY: model disagreement is measured over the reported day only', () => {
  // Measured over a whole three-day fetch including nights, daytime gust spread
  // at these sites reads 11-17 kt; over the reported day it is 0.4-8.4 kt.
  // Against a 10 kt threshold that is a flag that fires always versus one that
  // discriminates - and a flag that always fires carries no information while
  // capping every activity at CAUTION.
  const day = DATE;
  const next = '2026-08-30';
  const time = [
    ...Array.from({ length: 24 }, (_, h) => `${day}T${String(h).padStart(2, '0')}:00`),
    ...Array.from({ length: 24 }, (_, h) => `${next}T${String(h).padStart(2, '0')}:00`),
  ];

  const calmThenWild = (calm, wild) => time.map((t) => (t.startsWith(day) ? calm : wild));

  const forecast = {
    hourly: {
      time,
      wind_gusts_10m_icon_eu: calmThenWild(20, 20),
      wind_gusts_10m_ecmwf_ifs025: calmThenWild(22, 90),
      wind_speed_10m_icon_eu: time.map(() => 12),
      wind_speed_10m_ecmwf_ifs025: time.map(() => 12),
      wind_direction_10m_icon_eu: time.map(() => 20),
      wind_direction_10m_ecmwf_ifs025: time.map(() => 20),
      temperature_2m_icon_eu: time.map(() => 26),
      temperature_2m_ecmwf_ifs025: time.map(() => 26),
      weather_code_icon_eu: time.map(() => 1),
      weather_code_ecmwf_ifs025: time.map(() => 1),
      precipitation_probability_icon_eu: time.map(() => 5),
      precipitation_probability_ecmwf_ifs025: time.map(() => 5),
      precipitation_icon_eu: time.map(() => 0),
      precipitation_ecmwf_ifs025: time.map(() => 0),
    },
    hourly_units: {
      wind_gusts_10m: 'km/h', wind_speed_10m: 'km/h', wind_direction_10m: '°',
      temperature_2m: '°C', weather_code: 'wmo code',
      precipitation_probability: '%', precipitation: 'mm',
    },
    timezone: 'Africa/Algiers',
  };

  const r = buildReport({
    forecast,
    marine: marineEnsemble({ ewam: 0.3, gwam: 0.3 }, { hours: 48 }),
    location: algiers, thresholds, date: day, now: NOON,
    marineModels: MARINE, atmosphericModels: ATMOS,
  });

  // The 68 km/h disagreement all falls on the following day.
  assert.ok(r.uncertainty.gust_spread_kt < 3,
    `spread should reflect ${day} only, got ${r.uncertainty.gust_spread_kt} kt`);
  assert.ok(!r.flags.some((f) => f.code === 'FORECAST_UNCERTAIN'),
    'tomorrow\'s disagreement must not raise uncertainty on today\'s report');
});

test('the configured ensembles exclude the models measurement rejected', () => {
  // gfs_seamless averaged 12.1 kt where the others averaged 20-22 kt across the
  // same six sites - too coarse for this coastline, so an outlier not a peer.
  // icon_seamless returned values identical to icon_eu; counting one model
  // twice would manufacture agreement that is not there.
  assert.ok(!ATMOS.includes('gfs_seamless'));
  assert.ok(!ATMOS.includes('icon_seamless'));
  assert.ok(ATMOS.length >= 3, 'need at least three independent models for a spread to mean anything');
  assert.ok(MARINE.length >= 3);
});
