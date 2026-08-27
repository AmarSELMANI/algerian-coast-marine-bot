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

let forecast; let marine; let location;

if (live) {
  location = locationsCfg.locations.find((l) => l.id === locationId);
  if (!location) throw new Error(`Unknown location: ${locationId}`);
  const tz = encodeURIComponent(locationsCfg.timezone);
  const fUrl = `https://api.open-meteo.com/v1/forecast?latitude=${location.latitude}&longitude=${location.longitude}`
    + `&timezone=${tz}&forecast_days=2&hourly=temperature_2m,precipitation_probability,precipitation,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m`;
  const mUrl = `https://marine-api.open-meteo.com/v1/marine?latitude=${location.latitude}&longitude=${location.longitude}`
    + `&timezone=${tz}&forecast_days=2&hourly=wave_height,wave_direction,wave_period,wind_wave_height,wind_wave_direction,wind_wave_period,swell_wave_height,swell_wave_direction,swell_wave_period,sea_surface_temperature,ocean_current_velocity,ocean_current_direction`;
  [forecast, marine] = await Promise.all([
    fetch(fUrl).then((r) => r.json()),
    fetch(mUrl).then((r) => r.json()),
  ]);
} else {
  const fixture = await load(`../tests/fixtures/${locationId}-live.json`);
  ({ forecast, marine, location } = fixture);
}

const date = forecast.hourly.time[0].slice(0, 10);
const report = buildReport({
  forecast, marine, location, thresholds, language, profile, date,
  now: new Date(`${date}T06:00:00Z`),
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
