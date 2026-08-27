import test from 'node:test';
import assert from 'node:assert/strict';

import { circularMean, computeWindowMetrics, describeSteadiness } from '../src/metrics.js';
import { selectWindows, parseLocalStamp, localDate } from '../src/windows.js';
import { kmhToKnots, speedToMs, compassPoint, lengthToM, tempToC } from '../src/units.js';
import { makeFixture, thresholds, DATE } from './helpers.js';

test('knots conversion uses the documented 1.852 factor', () => {
  assert.equal(kmhToKnots(18.52), 10);
  assert.equal(kmhToKnots(0), 0);
  assert.equal(kmhToKnots(null), null);
});

test('current velocity in km/h is converted to m/s, not passed through', () => {
  // Open-Meteo returns ocean_current_velocity in km/h. 3.6 km/h is 1.0 m/s.
  // Passing it through unchanged would understate a 1 m/s current as 3.6x its
  // threshold and flip a STRONG_CURRENT flag the wrong way.
  assert.equal(speedToMs(3.6, 'km/h'), 1);
  assert.equal(speedToMs(1, 'm/s'), 1);
});

test('unrecognised units throw rather than silently passing a wrong number', () => {
  assert.throws(() => speedToMs(5, 'furlongs/fortnight'), /Unsupported speed unit/);
  assert.throws(() => lengthToM(1, 'fathoms'), /Unsupported length unit/);
  assert.throws(() => tempToC(1, 'kelvin'), /Unsupported temperature unit/);
});

test('circular mean handles the wrap at north', () => {
  // The arithmetic mean of these is 180 (due south) - the exact opposite of the
  // truth. This is the bug the vector mean exists to prevent.
  const { mean_deg, steadiness } = circularMean([350, 10]);
  assert.ok(Math.abs(mean_deg - 0) < 0.001 || Math.abs(mean_deg - 360) < 0.001);
  assert.ok(steadiness > 0.98);
});

test('steadiness distinguishes a steady breeze from a shifty one', () => {
  const steady = circularMean([180, 182, 178, 181]);
  const shifty = circularMean([0, 90, 180, 270]);
  assert.equal(describeSteadiness(steady.steadiness), 'steady');
  assert.ok(shifty.steadiness < 0.1);
  assert.equal(describeSteadiness(shifty.steadiness), 'shifty');
});

test('compass labels map to the 16-point rose', () => {
  assert.equal(compassPoint(0), 'N');
  assert.equal(compassPoint(359), 'N');
  assert.equal(compassPoint(45), 'NE');
  assert.equal(compassPoint(247.5), 'WSW');
});

test('local timestamps are parsed without timezone conversion', () => {
  assert.deepEqual(parseLocalStamp('2026-08-27T14:00'), { date: '2026-08-27', hour: 14, minute: 0 });
  assert.equal(parseLocalStamp('nonsense'), null);
});

test('localDate reports the Algiers calendar date, not the machine date', () => {
  // 23:30 UTC on the 26th is already 00:30 on the 27th in Algiers (UTC+1).
  assert.equal(localDate('Africa/Algiers', new Date('2026-08-26T23:30:00Z')), '2026-08-27');
});

test('windows slice the correct local hours from both series', () => {
  const { forecast, marine } = makeFixture();
  const windows = selectWindows({ forecast, marine, thresholds, date: DATE });

  const morning = windows.find((w) => w.key === 'morning');
  assert.equal(morning.forecast_idx.length, 5); // 06,07,08,09,10
  assert.equal(morning.stamps[0], `${DATE}T06:00`);
  assert.equal(morning.stamps.at(-1), `${DATE}T10:00`);

  const day = windows.find((w) => w.key === 'day');
  assert.equal(day.forecast_idx.length, 13); // 06..18
});

test('the two endpoints are aligned by timestamp, not by array position', () => {
  // Marine series starting 4 hours later than the atmospheric one: naive
  // index-sharing would read 10:00 wave data as if it were 06:00.
  const { forecast, marine } = makeFixture({ dropMarineHours: 4, wave_height: 0.5 });
  const windows = selectWindows({ forecast, marine, thresholds, date: DATE });
  const morning = windows.find((w) => w.key === 'morning');

  assert.equal(morning.forecast_idx.length, 5);
  assert.equal(morning.marine_idx.length, 5);
  for (const i of morning.marine_idx) {
    const stamp = marine.hourly.time[i];
    const hour = parseLocalStamp(stamp).hour;
    assert.ok(hour >= 6 && hour < 11, `marine index ${i} resolved to hour ${hour}, outside the window`);
  }
});

test('missing values produce null, never zero', () => {
  // A zero would read as flat calm and could turn an outage into a GOOD rating.
  const { forecast, marine } = makeFixture();
  marine.hourly.sea_surface_temperature = marine.hourly.time.map(() => null);

  const windows = selectWindows({ forecast, marine, thresholds, date: DATE });
  const day = windows.find((w) => w.key === 'day');
  const metrics = computeWindowMetrics({ window: day, forecast, marine, thresholds });

  assert.equal(metrics.sea.sst_mean_c, null);
  assert.notEqual(metrics.sea.sst_mean_c, 0);
  assert.ok(metrics.completeness.degraded_fields.includes('sea_surface_temperature'));
  assert.equal(metrics.completeness.essential_ok, true, 'missing SST must not invalidate the whole window');
});

test('metrics carry both km/h and knots for wind, as the report format requires', () => {
  const { forecast, marine } = makeFixture({ wind_speed_10m: 18.52, wind_gusts_10m: 37.04 });
  const windows = selectWindows({ forecast, marine, thresholds, date: DATE });
  const day = windows.find((w) => w.key === 'day');
  const metrics = computeWindowMetrics({ window: day, forecast, marine, thresholds });

  assert.equal(metrics.wind.mean_kmh, 18.5);
  assert.equal(metrics.wind.mean_kt, 10);
  assert.equal(metrics.wind.gust_max_kt, 20);
});
