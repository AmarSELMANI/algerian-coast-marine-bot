/**
 * Rating distribution across every location and forecast day.
 *
 * The purpose is to catch a failure mode that no unit test can: thresholds that
 * are individually defensible but collectively produce AVOID nearly every day,
 * which trains users to ignore the bot - the worst possible outcome for a
 * safety tool. A useful report has to be able to say GOOD when conditions are
 * genuinely good.
 *
 *   node scripts/threshold-report.mjs
 *   node scripts/threshold-report.mjs --profile experienced
 *
 * Run it against real forecasts periodically while tuning
 * config/thresholds.v1.json, and record the results in docs/thresholds.md.
 */
import { readFile } from 'node:fs/promises';
import { buildReport } from '../src/index.js';

const args = process.argv.slice(2);
const flagValue = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const profile = flagValue('profile', 'recreational');
const days = Number(flagValue('days', 3));

const load = (p) => readFile(new URL(p, import.meta.url), 'utf8').then(JSON.parse);
const thresholds = await load('../config/thresholds.v1.json');
const cfg = await load('../config/locations.json');
const runtime = await load('../config/runtime.json');

// Read from runtime.json rather than redeclaring: this script exists to validate
// what production does, so it must not be able to drift from production's config.
const FORECAST_HOURLY = runtime.api.forecast_hourly;
const MARINE_HOURLY = runtime.api.marine_hourly;
const SEA_STATE_HOURLY = runtime.api.sea_state_hourly;
const marineModels = runtime.ensemble.marine_models;
const atmosphericModels = runtime.ensemble.atmospheric_models;

const tally = {};
const ACTIVITIES = ['sailing', 'fishing_shore', 'fishing_small_boat', 'swimming'];
for (const a of ACTIVITIES) tally[a] = { GOOD: 0, CAUTION: 0, AVOID: 0 };

const flagCounts = {};
const gustFactors = [];
const rows = [];

for (const loc of cfg.locations) {
  const tz = encodeURIComponent(cfg.timezone);
  const [forecast, marine, seaState] = await Promise.all([
    fetch(`https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}&timezone=${tz}&forecast_days=${days}&hourly=${FORECAST_HOURLY}&models=${atmosphericModels.join(',')}`).then((r) => r.json()),
    fetch(`https://marine-api.open-meteo.com/v1/marine?latitude=${loc.latitude}&longitude=${loc.longitude}&timezone=${tz}&forecast_days=${days}&hourly=${MARINE_HOURLY}&models=${marineModels.join(',')}`).then((r) => r.json()),
    // Unpinned: the pinned wave models carry no sea temperature or currents.
    fetch(`https://marine-api.open-meteo.com/v1/marine?latitude=${loc.latitude}&longitude=${loc.longitude}&timezone=${tz}&forecast_days=${days}&hourly=${SEA_STATE_HOURLY}`).then((r) => r.json()),
  ]);

  const dates = [...new Set(forecast.hourly.time.map((t) => t.slice(0, 10)))].slice(0, days);

  for (const date of dates) {
    const report = buildReport({
      forecast, marine, seaState, location: loc, thresholds, profile, date,
      now: new Date(`${date}T06:00:00Z`),
      marineModels, atmosphericModels,
    });

    for (const a of ACTIVITIES) tally[a][report.activities[a].rating]++;
    for (const f of report.flags) {
      flagCounts[f.code] = (flagCounts[f.code] ?? 0) + 1;
    }

    const gf = report.metrics.wind.gust_factor_at_peak;
    if (gf !== null) gustFactors.push(gf);

    rows.push({
      location: loc.id,
      date,
      sail: report.activities.sailing.rating,
      swim: report.activities.swimming.rating,
      gust_kt: report.metrics.wind.gust_max_kt,
      wind_kt: report.metrics.wind.mean_kt,
      gust_factor: gf,
      peak_hours: report.metrics.wind.gust_peak_hours,
      wave_m: report.metrics.waves.max_m,
      period_s: report.metrics.waves.period_mean_s,
      wave_spread_m: report.uncertainty?.wave_spread_m ?? null,
      gust_spread_kt: report.uncertainty?.gust_spread_kt ?? null,
    });
  }
}

const pad = (s, n) => String(s ?? '-').padEnd(n);
const padL = (s, n) => String(s ?? '-').padStart(n);

console.log(`\nProfile: ${profile}   Thresholds: v${thresholds.version}   Samples: ${rows.length}\n`);
console.log(`${pad('location', 12)}${pad('date', 12)}${pad('sail', 9)}${pad('swim', 9)}`
  + `${padL('wind kt', 8)}${padL('gust kt', 8)}${padL('factor', 8)}${padL('pk h', 6)}${padL('wave m', 8)}${padL('per s', 7)}`
  + `${padL('~wave', 8)}${padL('~gust', 8)}`);
console.log('─'.repeat(103));

for (const r of rows) {
  console.log(`${pad(r.location, 12)}${pad(r.date, 12)}${pad(r.sail, 9)}${pad(r.swim, 9)}`
    + `${padL(r.wind_kt, 8)}${padL(r.gust_kt, 8)}${padL(r.gust_factor, 8)}${padL(r.peak_hours, 6)}`
    + `${padL(r.wave_m, 8)}${padL(r.period_s, 7)}`
    + `${padL(r.wave_spread_m, 8)}${padL(r.gust_spread_kt, 8)}`);
}
console.log('\n  ~wave / ~gust = spread between models (max - min). This is forecast');
console.log('  uncertainty, not measurement error. Ratings use the pessimistic end.');

console.log('\nRating distribution');
console.log('─'.repeat(87));
for (const a of ACTIVITIES) {
  const t = tally[a];
  const total = t.GOOD + t.CAUTION + t.AVOID;
  const pct = (n) => `${String(Math.round((n / total) * 100)).padStart(3)}%`;
  console.log(`${pad(a, 22)} GOOD ${pct(t.GOOD)}   CAUTION ${pct(t.CAUTION)}   AVOID ${pct(t.AVOID)}`);
}

console.log('\nFlag frequency');
console.log('─'.repeat(87));
for (const [code, n] of Object.entries(flagCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${pad(code, 34)} ${padL(n, 3)} / ${rows.length}`);
}

if (gustFactors.length) {
  const sorted = [...gustFactors].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const implausible = sorted.filter((f) => f > 4).length;
  console.log('\nGust factor (peak gust / sustained wind at that hour)');
  console.log('─'.repeat(87));
  console.log(`  median ${median.toFixed(1)}x   max ${sorted.at(-1).toFixed(1)}x   `
    + `above 4x: ${implausible}/${sorted.length} samples`);
  console.log('  Typical real-world gust factors are 1.3-2.0x, up to ~3x in convective conditions.');
}

const avoidShare = tally.sailing.AVOID / (tally.sailing.GOOD + tally.sailing.CAUTION + tally.sailing.AVOID);
if (avoidShare > 0.6) {
  console.log(`\nWARNING: sailing is AVOID in ${Math.round(avoidShare * 100)}% of samples.`);
  console.log('A report that almost always says AVOID gets ignored, which is a safety problem in itself.');
  console.log('Check whether the gust data is driving this before loosening any threshold.');
}
