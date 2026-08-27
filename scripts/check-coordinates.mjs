/**
 * Verifies every location in config/locations.json returns real sea-state data.
 *
 * The marine model is a grid: a point that lands on land (or on a cell the model
 * treats as land) returns nulls for every wave variable, which would silently
 * turn every report into DATA_INCOMPLETE. Run this after changing any coordinate.
 *
 *   node scripts/check-coordinates.mjs
 */
import { readFile } from 'node:fs/promises';

const MARINE = 'https://marine-api.open-meteo.com/v1/marine';
const FORECAST = 'https://api.open-meteo.com/v1/forecast';

const cfg = JSON.parse(await readFile(new URL('../config/locations.json', import.meta.url), 'utf8'));

const marineVars = [
  'wave_height', 'wave_period', 'wave_direction',
  'swell_wave_height', 'swell_wave_period',
  'wind_wave_height', 'wind_wave_period',
  'sea_surface_temperature', 'ocean_current_velocity',
];

function coverage(series) {
  if (!Array.isArray(series)) return null;
  const present = series.filter((v) => v !== null && v !== undefined).length;
  return { present, total: series.length, pct: Math.round((present / series.length) * 100) };
}

let failures = 0;

for (const loc of cfg.locations) {
  const marineUrl = `${MARINE}?latitude=${loc.latitude}&longitude=${loc.longitude}`
    + `&timezone=${encodeURIComponent(cfg.timezone)}&forecast_days=1&hourly=${marineVars.join(',')}`;
  const forecastUrl = `${FORECAST}?latitude=${loc.latitude}&longitude=${loc.longitude}`
    + `&timezone=${encodeURIComponent(cfg.timezone)}&forecast_days=1`
    + `&hourly=wind_speed_10m,wind_gusts_10m,weather_code`;

  const [marineRes, forecastRes] = await Promise.all([fetch(marineUrl), fetch(forecastUrl)]);

  if (!marineRes.ok) {
    console.log(`FAIL ${loc.id}: marine HTTP ${marineRes.status} ${await marineRes.text()}`);
    failures++;
    continue;
  }
  if (!forecastRes.ok) {
    console.log(`FAIL ${loc.id}: forecast HTTP ${forecastRes.status}`);
    failures++;
    continue;
  }

  const marine = await marineRes.json();
  const forecast = await forecastRes.json();

  const report = {};
  for (const v of marineVars) report[v] = coverage(marine.hourly?.[v]);

  const essential = ['wave_height', 'wave_period'];
  const bad = essential.filter((v) => !report[v] || report[v].pct === 0);

  console.log(`\n${bad.length ? 'FAIL' : ' OK '} ${loc.id.padEnd(11)} ${loc.latitude}, ${loc.longitude}`
    + `  (grid cell: ${marine.latitude}, ${marine.longitude})`);
  for (const v of marineVars) {
    const c = report[v];
    console.log(`        ${v.padEnd(24)} ${c ? `${c.pct}%`.padStart(4) : ' n/a'}  unit=${marine.hourly_units?.[v] ?? '-'}`);
  }
  console.log(`        wind unit=${forecast.hourly_units?.wind_speed_10m} gust unit=${forecast.hourly_units?.wind_gusts_10m}`);
  if (bad.length) {
    console.log(`        -> missing essential: ${bad.join(', ')}. Move the point further offshore.`);
    failures++;
  }
}

console.log(`\n${failures ? `${failures} location(s) need attention.` : 'All locations return sea-state data.'}`);
process.exit(failures ? 1 : 0);
