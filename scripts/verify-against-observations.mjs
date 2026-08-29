/**
 * Verifies the forecast against MEASURED conditions, not against another forecast.
 *
 * Everything else in this repo compares models to models. That catches
 * disagreement; it cannot catch the case where every model is wrong together,
 * and it cannot tell you whether the numbers driving the ratings resemble
 * reality at all.
 *
 * Algerian coastal airports publish METAR hourly: observed wind speed,
 * direction, gusts and temperature, free and without a key. Open-Meteo serves
 * `past_days`, so the model's own view of those same hours can be pulled back
 * and scored. That gives verification today rather than after a month of
 * collecting.
 *
 * WHAT THIS DOES AND DOES NOT ESTABLISH
 *
 * The comparison runs at the AIRPORT's coordinates, not at the bot's offshore
 * points. That is deliberate: comparing an offshore forecast against a land
 * station measures the land-sea difference, which is real but is not an error,
 * and would drown out everything else. Running the model where the observation
 * actually is isolates the thing being tested - whether this pipeline's numbers
 * correspond to measured reality.
 *
 * So it verifies: units, timezone alignment, coordinate handling, and regional
 * model skill for wind and gusts.
 * It does not verify: wave height, period, swell or currents, for which no
 * public observation exists on this coast. Those remain unvalidated, and the
 * report says so.
 *
 *   node scripts/verify-against-observations.mjs
 *   node scripts/verify-against-observations.mjs --days 3 --csv
 *
 * With --csv the per-hour rows are appended to data/verification-log.csv so
 * skill can be tracked over time instead of re-derived each run.
 */
import { readFile, mkdir, appendFile, access } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const load = (p) => readFile(new URL(p, root), 'utf8').then(JSON.parse);

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const days = Math.min(Number(arg('days', 2)), 3);
const writeCsv = args.includes('--csv');

const cfg = await load('config/locations.json');
const runtime = await load('config/runtime.json');

const KT_PER_KMH = 1 / 1.852;

/** Great-circle distance in km. */
function haversine(a, b) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** Smallest signed angle between two bearings, in degrees. */
function bearingError(forecast, observed) {
  let d = ((forecast - observed) % 360 + 540) % 360 - 180;
  return d;
}

// --- Observations -----------------------------------------------------------
// A generous bounding box over northern Algeria; stations are filtered to those
// low enough and close enough to represent a coastal site.
const METAR_BBOX = '34.5,-2.5,37.5,9.0';
const MAX_STATION_ELEV_M = 200;
const MAX_STATION_DIST_KM = 80;

const metarUrl = `https://aviationweather.gov/api/data/metar`
  + `?bbox=${METAR_BBOX}&format=json&hours=${days * 24}`;

const observations = await fetch(metarUrl).then((r) => r.json());
if (!Array.isArray(observations) || !observations.length) {
  console.error('No METAR observations returned. The service may be unavailable; nothing is verified.');
  process.exit(1);
}

const stations = new Map();
for (const o of observations) {
  if (o.elev > MAX_STATION_ELEV_M) continue;
  if (!stations.has(o.icaoId)) {
    stations.set(o.icaoId, { id: o.icaoId, name: o.name, lat: o.lat, lon: o.lon, elev: o.elev, obs: [] });
  }
  stations.get(o.icaoId).obs.push(o);
}

// --- Pair each bot location with its nearest usable station -----------------
const pairs = [];
for (const loc of cfg.locations) {
  let best = null;
  for (const st of stations.values()) {
    const d = haversine({ lat: loc.latitude, lon: loc.longitude }, { lat: st.lat, lon: st.lon });
    if (!best || d < best.distance_km) best = { station: st, distance_km: d };
  }
  if (!best) continue;
  pairs.push({ location: loc, ...best, usable: best.distance_km <= MAX_STATION_DIST_KM });
}

console.log('\nSTATION PAIRING');
console.log('─'.repeat(96));
console.log(`${'site'.padEnd(12)}${'station'.padEnd(8)}${'dist'.padStart(8)}  ${'elev'.padStart(5)}  name`);
for (const p of pairs) {
  console.log(`${p.location.id.padEnd(12)}${p.station.id.padEnd(8)}`
    + `${p.distance_km.toFixed(0).padStart(6)} km${String(p.station.elev).padStart(6)}m  ${p.station.name}`
    + `${p.usable ? '' : '   <- TOO FAR, not scored'}`);
}
console.log(`\n  Stations further than ${MAX_STATION_DIST_KM} km or above ${MAX_STATION_ELEV_M} m are not scored:`);
console.log('  a reading from the wrong side of a mountain is not a verification.');

// --- The model's view of those same hours, at the station's own position ----
const scored = [];
const rows = [];

for (const p of pairs) {
  if (!p.usable) continue;

  const url = 'https://api.open-meteo.com/v1/forecast'
    + `?latitude=${p.station.lat}&longitude=${p.station.lon}`
    + '&timezone=UTC&past_days=' + days + '&forecast_days=1'
    + `&hourly=wind_speed_10m,wind_gusts_10m,wind_direction_10m`
    + `&models=${runtime.ensemble.atmospheric_models.join(',')}`;

  const fc = await fetch(url).then((r) => r.json());
  if (!fc?.hourly?.time) { console.error(`  ${p.location.id}: forecast fetch failed`); continue; }

  // Index the model by UTC hour, per model member, so the ensemble's own
  // conservative pick can be scored alongside each individual member.
  const members = runtime.ensemble.atmospheric_models;
  const byHour = new Map();
  fc.hourly.time.forEach((t, i) => {
    const hour = String(t).slice(0, 13);
    const speeds = [];
    const gusts = [];
    let dir = null;
    for (const m of members) {
      const s = fc.hourly[`wind_speed_10m_${m}`]?.[i];
      const g = fc.hourly[`wind_gusts_10m_${m}`]?.[i];
      const d = fc.hourly[`wind_direction_10m_${m}`]?.[i];
      if (s !== null && s !== undefined) speeds.push(s);
      if (g !== null && g !== undefined) gusts.push(g);
      if (dir === null && d !== null && d !== undefined) dir = d;
    }
    if (!speeds.length) return;
    byHour.set(hour, {
      // What the bot actually uses: the pessimistic member.
      wind_kt: Math.max(...speeds) * KT_PER_KMH,
      gust_kt: gusts.length ? Math.max(...gusts) * KT_PER_KMH : null,
      dir,
      member_wind_kt: speeds.map((s) => s * KT_PER_KMH),
    });
  });

  // ONE OBSERVATION PER HOUR, AND NOT AN ARBITRARY ONE.
  //
  // Airports issue a routine METAR each hour plus a SPECI whenever conditions
  // change sharply. Bucketing both into the same hour does not merely
  // double-count - it double-counts exactly the volatile hours, weighting the
  // sample toward changeable weather and flattering or damning the forecast for
  // the wrong reason. Keep the report closest to the top of the hour, which is
  // also the instant Open-Meteo's hourly value represents.
  const perHour = new Map();
  for (const o of p.station.obs) {
    if (o.wspd === null || o.wspd === undefined) continue;
    const t = new Date(o.obsTime * 1000);
    const hour = t.toISOString().slice(0, 13);
    const offsetMin = Math.abs(t.getUTCMinutes() > 30 ? 60 - t.getUTCMinutes() : t.getUTCMinutes());
    const held = perHour.get(hour);
    if (!held || offsetMin < held.offsetMin) perHour.set(hour, { o, offsetMin });
  }

  for (const { o } of perHour.values()) {
    const hour = new Date(o.obsTime * 1000).toISOString().slice(0, 13);
    const f = byHour.get(hour);
    if (!f) continue;

    // METAR reports wind in knots; calm is 0 with an undefined direction.
    const obsWind = o.wspd;
    const obsGust = o.wgst ?? null;

    scored.push({
      site: p.location.id,
      station: p.station.id,
      hour,
      obs_wind_kt: obsWind,
      fc_wind_kt: f.wind_kt,
      obs_gust_kt: obsGust,
      fc_gust_kt: f.gust_kt,
      // METAR reports "VRB" for variable wind, and a calm hour has no meaningful
      // direction at all. Both must drop out rather than become NaN.
      dir_err: (!Number.isFinite(Number(o.wdir)) || !Number.isFinite(Number(f.dir)) || obsWind < 3)
        ? null : bearingError(Number(f.dir), Number(o.wdir)),
      member_wind_kt: f.member_wind_kt,
    });
  }
}

if (!scored.length) {
  console.error('\nNothing could be paired in time. Nothing is verified.');
  process.exit(1);
}

// --- Skill ------------------------------------------------------------------
const stat = (values) => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return { n: values.length, mean, median: s[Math.floor(s.length / 2)], max: s.at(-1) };
};

const windErrors = scored.map((r) => r.fc_wind_kt - r.obs_wind_kt);
const windAbs = windErrors.map(Math.abs);
const gustPairs = scored.filter((r) => r.obs_gust_kt !== null && r.fc_gust_kt !== null);
const dirErrs = scored.filter((r) => r.dir_err !== null).map((r) => Math.abs(r.dir_err));

const bias = stat(windErrors);
const mae = stat(windAbs);

console.log(`\n\nWIND SPEED — forecast vs measured, ${scored.length} paired hours`);
console.log('─'.repeat(96));
console.log(`  mean bias        ${bias.mean >= 0 ? '+' : ''}${bias.mean.toFixed(1)} kt   `
  + `(positive = the forecast reads high, which is the safe direction)`);
console.log(`  mean abs error   ${mae.mean.toFixed(1)} kt`);
console.log(`  median abs error ${mae.median.toFixed(1)} kt`);
console.log(`  worst            ${mae.max.toFixed(1)} kt`);

// Per-site, because one bad coordinate hides inside a pooled average.
console.log('\n  by site');
for (const p of pairs.filter((x) => x.usable)) {
  const mine = scored.filter((r) => r.site === p.location.id);
  if (!mine.length) continue;
  const b = stat(mine.map((r) => r.fc_wind_kt - r.obs_wind_kt));
  const a = stat(mine.map((r) => Math.abs(r.fc_wind_kt - r.obs_wind_kt)));
  console.log(`    ${p.location.id.padEnd(12)} n=${String(b.n).padStart(3)}   `
    + `bias ${(b.mean >= 0 ? '+' : '') + b.mean.toFixed(1)} kt   MAE ${a.mean.toFixed(1)} kt`);
}

// The gust question: the ensemble's median gust factor measured 2.5x sustained
// wind, where real-world factors run 1.3-2.0x. Only observations settle it.
console.log(`\n\nGUST FACTOR — is the forecast's gustiness real?`);
console.log('─'.repeat(96));
const fcFactors = scored.filter((r) => r.fc_gust_kt && r.obs_wind_kt >= 3)
  .map((r) => r.fc_gust_kt / r.fc_wind_kt);
const obsFactors = gustPairs.filter((r) => r.obs_wind_kt >= 3)
  .map((r) => r.obs_gust_kt / r.obs_wind_kt);

const ff = stat(fcFactors);
const of_ = stat(obsFactors);
console.log(`  forecast gust / forecast wind   median ${ff ? ff.median.toFixed(2) : '-'}x  (n=${ff?.n ?? 0})`);
if (of_) {
  console.log(`  observed gust / observed wind   median ${of_.median.toFixed(2)}x  (n=${of_.n})`);
} else {
  console.log('  observed gust / observed wind   no gusts reported in this period');
}

// A fair test, because METAR only records a gust once it exceeds the mean by
// about 10 kt. Counting "forecast gusty, nothing observed" over all hours would
// mostly be counting gusts too small for the instrument to report - which says
// nothing. Restrict to hours where the FORECAST gust exceeds the forecast mean
// by 10 kt or more: had that verified, the station would have recorded it.
const REPORTABLE_KT = 10;
const reportable = scored.filter((r) => r.fc_gust_kt !== null
  && (r.fc_gust_kt - r.fc_wind_kt) >= REPORTABLE_KT);
const confirmed = reportable.filter((r) => r.obs_gust_kt !== null);

console.log(`\n  Hours where the forecast gust exceeded the forecast mean by ${REPORTABLE_KT}+ kt`);
console.log('  — large enough that a real one would have been recorded:');
console.log(`      forecast said so   ${String(reportable.length).padStart(4)} of ${scored.length} hours`);
console.log(`      station recorded   ${String(confirmed.length).padStart(4)}`);
if (reportable.length >= 10) {
  const rate = (confirmed.length / reportable.length) * 100;
  console.log(`      confirmation rate  ${rate.toFixed(0)}%`);
  if (rate < 25) {
    console.log('\n    The model forecasts reportable gusts far more often than the');
    console.log('    stations record them. Some of that gap is real - airports sit in');
    console.log('    sheltered, flat terrain and the bot forecasts open water - but a');
    console.log('    gap this wide is the strongest available evidence that the gust');
    console.log('    field runs high here, and gusts drive most of the ratings.');
    console.log('    This is why ratings use the gust HELD FOR 2+ HOURS rather than');
    console.log('    the hourly peak (see docs/architecture.md, decision 8a).');
  }
} else {
  console.log('      too few such hours in this period to draw a conclusion.');
}

if (dirErrs.length) {
  const d = stat(dirErrs);
  console.log(`\n\nWIND DIRECTION — ${d.n} paired hours`);
  console.log('─'.repeat(96));
  console.log(`  mean abs error   ${d.mean.toFixed(0)}°   median ${d.median.toFixed(0)}°   worst ${d.max.toFixed(0)}°`);
  console.log('  A gross coordinate or projection error would show here as a large,');
  console.log('  consistent offset rather than scatter.');
}

// --- Verdict ----------------------------------------------------------------
console.log('\n\nREAD THIS BEFORE QUOTING THE NUMBERS ABOVE');
console.log('─'.repeat(96));
console.log('  Verified here: wind speed, gusts and direction, at land stations,');
console.log('  against the same model the bot uses.');
console.log('  NOT verified anywhere: wave height, wave period, swell, currents and');
console.log('  sea-surface temperature. No public observation exists for them on this');
console.log('  coast, and they drive the swimming and small-boat ratings.');
console.log('');
console.log('  The bot forecasts OFFSHORE points, where wind is typically stronger and');
console.log('  steadier than at a coastal airport. A bias measured here does not');
console.log('  transfer to the offshore points unchanged.');

if (mae.mean > 6) {
  console.log('\n  WARNING: mean absolute error above 6 kt is large relative to the');
  console.log('  5 kt sailing rating band. Treat the wind-driven ratings as indicative only.');
}

// --- Log --------------------------------------------------------------------
if (writeCsv) {
  const dir = new URL('data/', root);
  await mkdir(dir, { recursive: true });
  const file = new URL('verification-log.csv', dir);
  let fresh = false;
  try { await access(file); } catch { fresh = true; }

  const header = 'run_utc,site,station,hour_utc,obs_wind_kt,fc_wind_kt,obs_gust_kt,fc_gust_kt,dir_err_deg\n';
  const now = new Date().toISOString();
  const body = scored.map((r) => [
    now, r.site, r.station, r.hour,
    r.obs_wind_kt, r.fc_wind_kt.toFixed(1),
    r.obs_gust_kt ?? '', r.fc_gust_kt === null ? '' : r.fc_gust_kt.toFixed(1),
    r.dir_err === null ? '' : r.dir_err.toFixed(0),
  ].join(',')).join('\n');

  await appendFile(file, (fresh ? header : '') + body + '\n', 'utf8');
  console.log(`\n  ${scored.length} rows appended to data/verification-log.csv`);
  console.log('  Run this daily; skill over weeks is worth more than any single run.');
}

console.log('');
