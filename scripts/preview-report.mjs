/**
 * Renders a report locally, without n8n, Telegram or the LLM.
 *
 *   node scripts/preview-report.mjs                 # recorded Algiers fixture
 *   node scripts/preview-report.mjs --live oran     # hit the real API now
 *   node scripts/preview-report.mjs --lang fr
 *   node scripts/preview-report.mjs --profile beginner
 *
 * This is the fastest way to sanity-check a threshold change: edit
 * config/thresholds.v1.json, re-run, read the report.
 */
import { readFile } from 'node:fs/promises';
import { buildReport } from '../src/index.js';
import { renderFallback } from '../src/render.js';
import { buildLlmInput } from '../src/llm-request.js';

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const live = args.includes('--live');
const locationId = flag('live', null) ?? flag('location', 'algiers');
const language = flag('lang', 'en');
const profile = flag('profile', 'recreational');

const load = (p) => readFile(new URL(p, import.meta.url), 'utf8').then(JSON.parse);
const thresholds = await load('../config/thresholds.v1.json');
const i18n = await load('../config/i18n.json');
const locationsCfg = await load('../config/locations.json');
const runtime = await load('../config/runtime.json');

const marineModels = runtime.ensemble.marine_models;
const atmosphericModels = runtime.ensemble.atmospheric_models;

let forecast; let marine; let seaState; let location;

if (live) {
  location = locationsCfg.locations.find((l) => l.id === locationId);
  if (!location) throw new Error(`Unknown location: ${locationId}`);
  const tz = encodeURIComponent(locationsCfg.timezone);

  const fUrl = `https://api.open-meteo.com/v1/forecast?latitude=${location.latitude}&longitude=${location.longitude}`
    + `&timezone=${tz}&forecast_days=2&hourly=${runtime.api.forecast_hourly}&models=${atmosphericModels.join(',')}`;
  const mUrl = `https://marine-api.open-meteo.com/v1/marine?latitude=${location.latitude}&longitude=${location.longitude}`
    + `&timezone=${tz}&forecast_days=2&hourly=${runtime.api.marine_hourly}&models=${marineModels.join(',')}`;
  // Deliberately unpinned: the wave models carry no sea temperature or currents.
  const sUrl = `https://marine-api.open-meteo.com/v1/marine?latitude=${location.latitude}&longitude=${location.longitude}`
    + `&timezone=${tz}&forecast_days=2&hourly=${runtime.api.sea_state_hourly}`;

  [forecast, marine, seaState] = await Promise.all([
    fetch(fUrl).then((r) => r.json()),
    fetch(mUrl).then((r) => r.json()),
    fetch(sUrl).then((r) => r.json()),
  ]);
} else {
  const fixture = await load(`../tests/fixtures/${locationId}-live.json`);
  ({ forecast, marine, seaState, location } = fixture);
}

const date = forecast.hourly.time[0].slice(0, 10);
const report = buildReport({
  forecast, marine, seaState, location, thresholds, language, profile, date,
  now: new Date(`${date}T06:00:00Z`),
  marineModels,
  atmosphericModels,
});

const rule = (label) => console.log(`\n${'─'.repeat(64)}\n${label}\n${'─'.repeat(64)}`);

rule(`ASSESSMENT  ${report.location.name}  ${report.forecast_date}  profile=${profile}`);
for (const [activity, v] of Object.entries(report.activities)) {
  console.log(`  ${activity.padEnd(20)} ${v.rating.padEnd(8)} ${v.best_window ? `better: ${v.best_window.label}` : ''}`);
  for (const limit of v.limits) console.log(`      · ${limit}`);
}

rule('FLAGS');
if (!report.flags.length) console.log('  (none)');
for (const f of report.flags) console.log(`  [${f.severity.padEnd(9)}] ${f.code.padEnd(32)} ${f.reason}`);

rule('MODEL ENSEMBLE');
const u = report.uncertainty;
console.log(`  marine       ${u.marine_models.join(', ') || '(single model)'}`);
console.log(`  atmospheric  ${u.atmospheric_models.join(', ') || '(single model)'}`);
if (u.per_model_wave_max_m && Object.keys(u.per_model_wave_max_m).length) {
  console.log('\n  max wave height by model (m):');
  for (const [m, v] of Object.entries(u.per_model_wave_max_m)) console.log(`    ${m.padEnd(20)} ${v}`);
  console.log(`    spread               ${u.wave_spread_m} m`);
}
if (u.per_model_gust_max_kt && Object.keys(u.per_model_gust_max_kt).length) {
  console.log('\n  max gust by model (kt):');
  for (const [m, v] of Object.entries(u.per_model_gust_max_kt)) console.log(`    ${m.padEnd(20)} ${v}`);
  console.log(`    spread               ${u.gust_spread_kt} kt`);
}

rule('WINDOWS');
for (const w of report.windows) {
  console.log(`  ${w.key.padEnd(10)} ${w.label}  gust ${String(w.wind_gust_kt ?? '-').padStart(5)} kt`
    + `  wave ${String(w.wave_max_m ?? '-').padStart(5)} m  period ${String(w.wave_period_s ?? '-').padStart(4)} s`
    + `  | sail ${w.ratings.sailing}, swim ${w.ratings.swimming}`);
}

rule(`TELEGRAM MESSAGE (${language}, deterministic fallback — no LLM)`);
console.log(renderFallback(report, i18n).replace(/<[^>]+>/g, ''));

rule('PROMPT SIZE');
const promptChars = JSON.stringify(buildLlmInput(report)).length;
console.log(`  ${promptChars} characters of JSON sent to the model (~${Math.ceil(promptChars / 4)} tokens)`);
console.log(`  data_status=${report.data_status}  official_alerts_checked=${report.official_alerts_checked}`);
