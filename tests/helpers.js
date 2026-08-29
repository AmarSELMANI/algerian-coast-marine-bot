import { readFile } from 'node:fs/promises';

export const thresholds = JSON.parse(
  await readFile(new URL('../config/thresholds.v1.json', import.meta.url), 'utf8'),
);

export const locations = JSON.parse(
  await readFile(new URL('../config/locations.json', import.meta.url), 'utf8'),
);

export async function loadLiveFixture(id = 'algiers') {
  return JSON.parse(await readFile(new URL(`./fixtures/${id}-live.json`, import.meta.url), 'utf8'));
}

/**
 * buildReport arguments for a recorded fixture, including the model lists it
 * was recorded with. Without these the multi-model keys are unrecognised and
 * every variable reads as missing.
 */
export function fixtureArgs(fixture) {
  const date = fixture.forecast.hourly.time[0].slice(0, 10);
  return {
    forecast: fixture.forecast,
    marine: fixture.marine,
    seaState: fixture.seaState ?? null,
    location: fixture.location,
    thresholds,
    date,
    now: new Date(`${date}T06:00:00Z`),
    marineModels: fixture.models?.marine ?? [],
    atmosphericModels: fixture.models?.atmospheric ?? [],
  };
}

export const DATE = '2026-08-27';

/**
 * Builds an Open-Meteo-shaped response pair with constant hourly values, so a
 * test can state exactly the sea it is describing. Any field set to null is
 * emitted as a null-filled series, which is how the API reports a variable it
 * cannot produce for a grid cell.
 */
export function makeFixture({
  date = DATE,
  hours = 24,
  wind_speed_10m = 12,
  wind_gusts_10m = 18,
  wind_direction_10m = 20,
  temperature_2m = 26,
  precipitation_probability = 5,
  precipitation = 0,
  weather_code = 1,
  wave_height = 0.3,
  wave_period = 7,
  wave_direction = 20,
  wind_wave_height = 0.2,
  wind_wave_period = 4,
  wind_wave_direction = 20,
  swell_wave_height = 0.2,
  swell_wave_period = 8,
  swell_wave_direction = 20,
  sea_surface_temperature = 25,
  ocean_current_velocity = 0.9,
  ocean_current_direction = 90,
  dropMarineHours = 0,
} = {}) {
  const time = Array.from({ length: hours }, (_, h) => `${date}T${String(h).padStart(2, '0')}:00`);
  const fill = (v) => time.map(() => v);

  const marineTime = dropMarineHours ? time.slice(dropMarineHours) : time;
  const marineFill = (v) => marineTime.map(() => v);

  return {
    forecast: {
      latitude: 36.82,
      longitude: 3.1,
      timezone: 'Africa/Algiers',
      hourly_units: {
        time: 'iso8601',
        temperature_2m: '°C',
        precipitation_probability: '%',
        precipitation: 'mm',
        weather_code: 'wmo code',
        wind_speed_10m: 'km/h',
        wind_direction_10m: '°',
        wind_gusts_10m: 'km/h',
      },
      hourly: {
        time,
        temperature_2m: fill(temperature_2m),
        precipitation_probability: fill(precipitation_probability),
        precipitation: fill(precipitation),
        weather_code: Array.isArray(weather_code) ? weather_code : fill(weather_code),
        wind_speed_10m: Array.isArray(wind_speed_10m) ? wind_speed_10m : fill(wind_speed_10m),
        wind_direction_10m: Array.isArray(wind_direction_10m) ? wind_direction_10m : fill(wind_direction_10m),
        wind_gusts_10m: Array.isArray(wind_gusts_10m) ? wind_gusts_10m : fill(wind_gusts_10m),
      },
    },
    marine: {
      latitude: 36.875,
      longitude: 3.2083435,
      timezone: 'Africa/Algiers',
      hourly_units: {
        time: 'iso8601',
        wave_height: 'm',
        wave_direction: '°',
        wave_period: 's',
        wind_wave_height: 'm',
        wind_wave_direction: '°',
        wind_wave_period: 's',
        swell_wave_height: 'm',
        swell_wave_direction: '°',
        swell_wave_period: 's',
        sea_surface_temperature: '°C',
        ocean_current_velocity: 'km/h',
        ocean_current_direction: '°',
      },
      hourly: {
        time: marineTime,
        wave_height: marineFill(wave_height),
        wave_direction: marineFill(wave_direction),
        wave_period: marineFill(wave_period),
        wind_wave_height: marineFill(wind_wave_height),
        wind_wave_direction: marineFill(wind_wave_direction),
        wind_wave_period: marineFill(wind_wave_period),
        swell_wave_height: marineFill(swell_wave_height),
        swell_wave_direction: marineFill(swell_wave_direction),
        swell_wave_period: marineFill(swell_wave_period),
        sea_surface_temperature: marineFill(sea_surface_temperature),
        ocean_current_velocity: marineFill(ocean_current_velocity),
        ocean_current_direction: marineFill(ocean_current_direction),
      },
    },
  };
}

export const algiers = locations.locations.find((l) => l.id === 'algiers');

/** Noon on the fixture date, Africa/Algiers (UTC+1). */
export const NOON = new Date(`${DATE}T11:00:00Z`);
