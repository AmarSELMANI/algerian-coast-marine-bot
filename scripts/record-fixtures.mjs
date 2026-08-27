/**
 * Records a real Open-Meteo response pair into tests/fixtures/ so the test
 * suite runs offline and deterministically against data the API actually
 * produced - not against data I imagined it produces.
 *
 *   node scripts/record-fixtures.mjs [locationId]
 *
 * Re-run occasionally to catch upstream schema drift; commit the result.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';

const FORECAST_HOURLY = [
  'temperature_2m', 'precipitation_probability', 'precipitation', 'weather_code',
  'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m',
].join(',');

const MARINE_HOURLY = [
  'wave_height', 'wave_direction', 'wave_period',
  'wind_wave_height', 'wind_wave_direction', 'wind_wave_period',
  'swell_wave_height', 'swell_wave_direction', 'swell_wave_period',
  'sea_surface_temperature', 'ocean_current_velocity', 'ocean_current_direction',
].join(',');

const locationId = process.argv[2] ?? 'algiers';
const cfg = JSON.parse(await readFile(new URL('../config/locations.json', import.meta.url), 'utf8'));
const loc = cfg.locations.find((l) => l.id === locationId);
if (!loc) throw new Error(`Unknown location: ${locationId}`);

const tz = encodeURIComponent(cfg.timezone);
const forecastUrl = `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}`
  + `&timezone=${tz}&forecast_days=3&hourly=${FORECAST_HOURLY}`;
const marineUrl = `https://marine-api.open-meteo.com/v1/marine?latitude=${loc.latitude}&longitude=${loc.longitude}`
  + `&timezone=${tz}&forecast_days=3&hourly=${MARINE_HOURLY}`;

const [forecast, marine] = await Promise.all([
  fetch(forecastUrl).then((r) => r.json()),
  fetch(marineUrl).then((r) => r.json()),
]);

const dir = new URL('../tests/fixtures/', import.meta.url);
await mkdir(dir, { recursive: true });

const payload = {
  _recorded_at: new Date().toISOString(),
  _note: 'Real Open-Meteo response pair, recorded verbatim. Used by the test suite so assertions run against the API shape as it actually is.',
  location: loc,
  forecast,
  marine,
};

const out = new URL(`${locationId}-live.json`, dir);
await writeFile(out, `${JSON.stringify(payload, null, 2)}\n`);

const firstDate = forecast.hourly.time[0].slice(0, 10);
console.log(`Recorded ${locationId}: ${forecast.hourly.time.length} hourly steps from ${firstDate}`);
console.log(`  wind ${forecast.hourly_units.wind_speed_10m}, waves ${marine.hourly_units.wave_height}, current ${marine.hourly_units.ocean_current_velocity}`);
console.log(`  -> tests/fixtures/${locationId}-live.json`);
