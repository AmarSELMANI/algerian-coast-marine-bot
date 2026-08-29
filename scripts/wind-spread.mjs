/**
 * Same question as model-spread.mjs, asked of the atmospheric models.
 *
 * Gusts drive more ratings than waves do, so if the wind models disagree as
 * much as the wave models, a single-model gust figure is just as unsupportable
 * as a single-model wave height.
 *
 *   node scripts/wind-spread.mjs
 */
import { readFile } from 'node:fs/promises';

const cfg = JSON.parse(await readFile(new URL('../config/locations.json', import.meta.url), 'utf8'));
const MODELS = ['icon_eu', 'ecmwf_ifs025', 'gfs_seamless', 'icon_seamless', 'ukmo_seamless'];
const tz = encodeURIComponent(cfg.timezone);
const KT = 1.852;

const rows = [];

for (const loc of cfg.locations) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}`
    + `&timezone=${tz}&forecast_days=1&hourly=wind_gusts_10m&models=${MODELS.join(',')}`;

  const r = await fetch(url).then((x) => x.json());
  const times = r.hourly?.time ?? [];
  const daytime = times.map((t, i) => ({ i, hour: Number(t.slice(11, 13)) }))
    .filter((x) => x.hour >= 6 && x.hour < 19)
    .map((x) => x.i);

  const perModel = {};
  for (const m of MODELS) {
    const series = r.hourly?.[`wind_gusts_10m_${m}`];
    if (!Array.isArray(series)) continue;
    const vals = daytime.map((i) => series[i]).filter((v) => v !== null && v !== undefined);
    if (vals.length) perModel[m] = Math.max(...vals) / KT; // knots
  }

  const values = Object.values(perModel);
  if (values.length < 2) continue;

  const min = Math.min(...values);
  const max = Math.max(...values);
  rows.push({ id: loc.id, perModel, min, max, spread: max - min, ratio: max / (min || 0.01) });
}

const pad = (s, n) => String(s).padEnd(n);
const num = (v) => (v === undefined ? '    - ' : v.toFixed(1).padStart(6));

console.log(`\nMaximum gust over today's 06:00-19:00 window, by model (knots)\n`);
console.log(pad('location', 13) + MODELS.map((m) => pad(m, 16)).join('') + 'spread'.padStart(8) + 'ratio'.padStart(8));
console.log('─'.repeat(13 + MODELS.length * 16 + 16));

for (const r of rows) {
  console.log(pad(r.id, 13)
    + MODELS.map((m) => pad(num(r.perModel[m]), 16)).join('')
    + num(r.spread) + `${r.ratio.toFixed(2)}x`.padStart(8));
}

const avgSpread = rows.reduce((a, r) => a + r.spread, 0) / rows.length;
// Recreational sailing: GOOD to 22 kt, AVOID above 27 - a 5 kt CAUTION band.
const band = 5;

console.log(`\nSailing (recreational): GOOD up to 22 kt, AVOID above 27 kt`);
console.log(`  → the CAUTION band is ${band} kt wide`);
console.log(`\nMean disagreement between wind models: ${avgSpread.toFixed(1)} kt`);

if (avgSpread >= band * 0.5) {
  console.log(`\nWind models disagree by a comparable amount to a whole rating band.`);
  console.log(`Gusts drive most ratings, so this matters at least as much as the wave spread.`);
} else {
  console.log(`\nWind models agree more closely than the wave models do.`);
}

const totals = {};
for (const m of MODELS) {
  const vals = rows.map((r) => r.perModel[m]).filter((v) => v !== undefined);
  if (vals.length) totals[m] = vals.reduce((a, b) => a + b, 0) / vals.length;
}
console.log(`\nMean gust across sites, most to least conservative:`);
for (const [m, v] of Object.entries(totals).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${pad(m, 18)} ${v.toFixed(1)} kt`);
}
