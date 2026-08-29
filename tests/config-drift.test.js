/**
 * Guards against the failure that hid two safety bugs for a whole development
 * cycle: a validation script that fetches differently from production.
 *
 * scripts/threshold-report.mjs had its own hardcoded `hourly=` lists and asked
 * for no models at all. It therefore measured the single-model path the bot had
 * stopped using, and reported a healthy rating distribution while production was
 * rating AVOID on 67-72% of days. Every test passed throughout.
 *
 * A validation tool that does not exercise the production path validates
 * nothing, and it is worse than no tool because it manufactures confidence.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = (p) => readFile(new URL(p, root), 'utf8');

const runtime = JSON.parse(await read('config/runtime.json'));

/** Scripts that must see exactly what the bot sees. */
const PRODUCTION_PATH_SCRIPTS = [
  'scripts/threshold-report.mjs',
  'scripts/preview-report.mjs',
];

for (const script of PRODUCTION_PATH_SCRIPTS) {
  test(`${script} reads its API parameters from runtime config`, async () => {
    const source = await read(script);

    assert.match(source, /runtime\.api\.forecast_hourly/,
      'must take the atmospheric variable list from config, not a local copy');
    assert.match(source, /runtime\.api\.marine_hourly/,
      'must take the marine variable list from config, not a local copy');
    assert.match(source, /runtime\.api\.sea_state_hourly/,
      'must fetch sea state, or it silently drops temperature and currents');
  });

  test(`${script} requests the model ensemble`, async () => {
    const source = await read(script);

    assert.match(source, /runtime\.ensemble\.marine_models/,
      'must request the marine ensemble the bot rates on');
    assert.match(source, /runtime\.ensemble\.atmospheric_models/,
      'must request the atmospheric ensemble the bot rates on');
    assert.match(source, /marineModels/,
      'must pass the model list to buildReport, or the response cannot be split by model');
    assert.match(source, /atmosphericModels/,
      'must pass the model list to buildReport');
  });

  test(`${script} does not carry its own copy of the variable lists`, async () => {
    const source = await read(script);

    // A duplicated list is how the drift started. Match on a distinctive pair of
    // adjacent variables rather than the whole string, so reformatting the
    // config does not defeat the check.
    const marker = 'wave_height,wave_direction';
    const inConfig = runtime.api.marine_hourly.includes(marker);
    assert.ok(inConfig, 'the marker must still exist in config for this test to mean anything');

    assert.ok(!source.includes(marker),
      `${script} contains a hardcoded copy of the marine variable list; it will drift from production`);
  });
}

test('the sea-state request stays unpinned', () => {
  // The pinned wave models carry no sea-surface temperature and no currents.
  // Pinning this request too would silently cap swimming at CAUTION every day
  // for a missing-data reason of our own making.
  for (const variable of ['sea_surface_temperature', 'ocean_current_velocity']) {
    assert.ok(runtime.api.sea_state_hourly.includes(variable),
      `sea_state_hourly must carry ${variable}`);
    assert.ok(!runtime.api.marine_hourly.includes(variable),
      `${variable} must come from the unpinned request, not the pinned wave models`);
  }
});

test('every ensemble member is distinct', () => {
  for (const key of ['marine_models', 'atmospheric_models']) {
    const models = runtime.ensemble[key];
    assert.equal(new Set(models).size, models.length,
      `${key} contains a duplicate; counting one model twice manufactures agreement`);
  }
});
