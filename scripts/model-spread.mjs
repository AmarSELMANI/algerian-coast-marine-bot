/**
 * Measures how much the available wave models disagree with each other.
 *
 * The bot currently reports one model's number as if it were the answer. If the
 * models routinely disagree by more than the gap between rating thresholds,
 * then that single number carries hidden uncertainty larger than the decision
 * it is driving - and the honest response is to report a range and lean
 * conservative, not to quote false precision.
 *
 *   node scripts/model-spread.mjs
 */
import { readFile } from 'node:fs/promises';

const cfg = JSON.parse(await readFile(new URL('../config/locations.json', import.meta.url), 'utf8'));
const thresholds = JSON.parse(await readFile(new URL('../config/thresholds.v1.json', import.meta.url), 'utf8'));

const MODELS = ['ewam', 'gwam', 'ecmwf_wam025', 'meteofrance_wave'];
const tz = encodeURIComponent(cfg.timezone);

const rows = [];

for (const loc of cfg.locations) {
  const perModel = {};

  for (const model of MODELS) {
    const url = `https://marine-api.open-meteo.com/v1/marine?latitude=${loc.latitude}&longitude=${loc.longitude}`
      + `&timezone=${tz}&forecast_days=1&hourly=wave_height,wave_period&models=${model}`;
    try {
      const r = await fetch(url).then((x) => x.json());
      const day = (r.hourly?.time ?? [])
        .map((t, i) => ({ hour: Number(t.slice(11, 13)), wave: r.hourly.wave_height[i] }))
        .filter((x) => x.hour >= 6 && x.hour < 19 && x.wave !== null)
        .map((x) => x.wave);
      if (day.length) perModel[model] = Math.max(...day);
    } catch {
      // A model with no coverage here simply drops out of the ensemble.
    }
  }

  const values = Object.values(perModel);
  if (values.length < 2) continue;

  const min = Math.min(...values);
  const max = Math.max(...values);
  rows.push({ id: loc.id, perModel, min, max, spread: max - min, ratio: max / (min || 0.01) });
}

const pad = (s, n) => String(s).padEnd(n);
const num = (v) => (v === undefined ? '   -  ' : v.toFixed(2).padStart(6));

console.log(`\nMaximum wave height over today's 06:00-19:00 window, by model (metres)\n`);
console.log(`${pad('location', 13)}${MODELS.map((m) => pad(m, 18)).join('')}${'spread'.padStart(8)}${'ratio'.padStart(8)}`);
console.log('─'.repeat(13 + MODELS.length * 18 + 16));

for (const r of rows) {
  console.log(pad(r.id, 13)
    + MODELS.map((m) => pad(num(r.perModel[m]), 18)).join('')
    + num(r.spread) + `${r.ratio.toFixed(2)}x`.padStart(8));
}

// How does the disagreement compare with the decisions it drives?
const swim = thresholds.activities.swimming.recreational.wave_m;
const gap = swim.avoid_above - swim.good_max;

const avgSpread = rows.reduce((a, r) => a + r.spread, 0) / rows.length;
const worst = rows.reduce((a, r) => (r.spread > a.spread ? r : a), rows[0]);

console.log(`\nSwimming thresholds: GOOD up to ${swim.good_max} m, AVOID above ${swim.avoid_above} m`);
console.log(`  → the whole CAUTION band is ${gap.toFixed(2)} m wide`);
console.log(`\nMean disagreement between models: ${avgSpread.toFixed(2)} m`);
console.log(`Worst site today: ${worst.id}, ${worst.spread.toFixed(2)} m (${worst.ratio.toFixed(1)}x)`);

if (avgSpread >= gap * 0.5) {
  console.log(`\nThe models disagree by a similar amount to the width of an entire rating band.`);
  console.log(`A single model's number therefore cannot support a confident rating:`);
  console.log(`  - use the ensemble maximum for safety thresholds (conservative)`);
  console.log(`  - report the range rather than one falsely precise figure`);
  console.log(`  - flag wide disagreement and cap the rating at CAUTION`);
} else {
  console.log(`\nModels broadly agree today. Re-run in different conditions - agreement in a`);
  console.log(`calm spell says little about agreement in a blow, which is when it matters.`);
}

// Which single model is most and least conservative overall?
const totals = {};
for (const m of MODELS) {
  const vals = rows.map((r) => r.perModel[m]).filter((v) => v !== undefined);
  if (vals.length) totals[m] = vals.reduce((a, b) => a + b, 0) / vals.length;
}
const ranked = Object.entries(totals).sort((a, b) => b[1] - a[1]);
console.log(`\nMean forecast across sites, most to least conservative:`);
for (const [m, v] of ranked) console.log(`  ${pad(m, 20)} ${v.toFixed(2)} m`);
console.log(`\nPicking one model is picking a bias. The most optimistic reads `
  + `${((ranked.at(-1)[1] / ranked[0][1]) * 100).toFixed(0)}% of the most conservative.`);
