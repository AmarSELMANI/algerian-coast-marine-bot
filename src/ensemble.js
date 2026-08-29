/**
 * Multi-model ensemble handling.
 *
 * WHY THIS EXISTS
 *
 * Measured against the live API for all six sites on a calm day
 * (scripts/model-spread.mjs, scripts/wind-spread.mjs):
 *
 *   wave height   models disagreed by 0.33 m on average, up to 0.62 m
 *                 (the swimming CAUTION band is 0.50 m wide)
 *   peak gust     models disagreed by 10.9 kt on average
 *                 (the sailing CAUTION band is 5 kt wide)
 *
 * At Skikda the wave forecast ranged 0.44-1.06 m for the same hour. Reporting
 * any single model's figure as "the" wave height states a precision the data
 * does not have, and the disagreement is wider than the rating boundaries it
 * feeds. So the bot asks several models and combines them.
 *
 * HOW IT COMBINES
 *
 * Element-wise, hour by hour, in whichever direction is CONSERVATIVE for that
 * variable - the highest waves, the shortest period, the coldest water. The
 * result is an envelope: a worst-plausible-case series that no single model
 * predicts, which is the appropriate basis for a safety rating.
 *
 * The disagreement itself is kept and reported, because "the models do not
 * agree" is information the user needs, not noise to hide.
 */

/**
 * Which direction is pessimistic for each variable.
 *
 * Getting this backwards would be dangerous rather than merely wrong: taking
 * the MAXIMUM wave period would make a steep, dangerous sea look like a long,
 * comfortable swell.
 */
const CONSERVATIVE = {
  // Higher is worse.
  wave_height: 'max',
  wind_wave_height: 'max',
  swell_wave_height: 'max',
  wind_speed_10m: 'max',
  wind_gusts_10m: 'max',
  ocean_current_velocity: 'max',
  precipitation: 'max',
  precipitation_probability: 'max',
  weather_code: 'max',

  // Lower is worse.
  wave_period: 'min',
  wind_wave_period: 'min',
  swell_wave_period: 'min',
  sea_surface_temperature: 'min',

  // Directions and air temperature have no meaningful "worse" end; a circular
  // mean of several models is not defensible either, so the first model that
  // has data wins.
  wave_direction: 'first',
  wind_wave_direction: 'first',
  swell_wave_direction: 'first',
  wind_direction_10m: 'first',
  ocean_current_direction: 'first',
  temperature_2m: 'first',
};

/** Variables whose model disagreement is worth reporting to the user. */
const SPREAD_TRACKED = ['wave_height', 'wind_gusts_10m'];

/**
 * Splits an Open-Meteo multi-model response into { variable: { model: series } }.
 *
 * With `&models=a,b`, keys arrive suffixed: `wave_height_a`, `wave_height_b`.
 * A single-model response has plain keys, which this treats as a one-member
 * ensemble so the rest of the pipeline is identical either way.
 */
export function splitByModel(hourly, models) {
  const byVariable = {};

  for (const key of Object.keys(hourly ?? {})) {
    if (key === 'time') continue;

    const model = models.find((m) => key.endsWith(`_${m}`));
    const variable = model ? key.slice(0, -(model.length + 1)) : key;

    byVariable[variable] ??= {};
    byVariable[variable][model ?? '_single'] = hourly[key];
  }

  return byVariable;
}

function combine(series, how) {
  const present = series.filter((s) => Array.isArray(s));
  if (!present.length) return { values: [], models: 0 };

  const length = Math.max(...present.map((s) => s.length));
  const values = [];

  for (let i = 0; i < length; i++) {
    const hour = present.map((s) => s[i]).filter((v) => v !== null && v !== undefined && !Number.isNaN(v));

    if (!hour.length) { values.push(null); continue; }
    if (how === 'max') values.push(Math.max(...hour));
    else if (how === 'min') values.push(Math.min(...hour));
    else values.push(hour[0]);
  }

  return { values, models: present.length };
}

/** Largest gap between models at any single hour. */
function maxSpread(series) {
  const present = series.filter((s) => Array.isArray(s));
  if (present.length < 2) return null;

  const length = Math.max(...present.map((s) => s.length));
  let worst = 0;

  for (let i = 0; i < length; i++) {
    const hour = present.map((s) => s[i]).filter((v) => v !== null && v !== undefined && !Number.isNaN(v));
    if (hour.length < 2) continue;
    worst = Math.max(worst, Math.max(...hour) - Math.min(...hour));
  }

  return worst;
}

/**
 * Collapses a multi-model response into a single conservative series, shaped
 * exactly like an ordinary single-model response so nothing downstream needs to
 * know an ensemble was involved.
 *
 * Adds `ensemble` metadata describing how many models contributed and how far
 * apart they were.
 */
export function collapseEnsemble(response, models = []) {
  if (!response?.hourly?.time) return response;

  const byVariable = splitByModel(response.hourly, models);
  const hourly = { time: response.hourly.time };
  const perVariable = {};
  const contributing = new Set();

  for (const [variable, perModel] of Object.entries(byVariable)) {
    const modelNames = Object.keys(perModel);
    const series = Object.values(perModel);
    const how = CONSERVATIVE[variable] ?? 'first';

    const { values, models: count } = combine(series, how);
    hourly[variable] = values;

    // A model that returns only nulls at this point is not part of the ensemble.
    const withData = modelNames.filter((m) => (perModel[m] ?? []).some((v) => v !== null && v !== undefined));
    withData.forEach((m) => { if (m !== '_single') contributing.add(m); });

    perVariable[variable] = {
      combined_by: how,
      models_with_data: withData.length,
      model_count: count,
    };

    if (SPREAD_TRACKED.includes(variable)) {
      perVariable[variable].max_spread = maxSpread(series);
      perVariable[variable].per_model_max = Object.fromEntries(
        withData.map((m) => {
          const vals = (perModel[m] ?? []).filter((v) => v !== null && v !== undefined);
          return [m, vals.length ? Math.max(...vals) : null];
        }),
      );
    }
  }

  // Units arrive suffixed too; strip the suffix so downstream lookups work.
  const hourlyUnits = {};
  for (const [key, unit] of Object.entries(response.hourly_units ?? {})) {
    const model = models.find((m) => key.endsWith(`_${m}`));
    hourlyUnits[model ? key.slice(0, -(model.length + 1)) : key] = unit;
  }

  return {
    ...response,
    hourly,
    hourly_units: hourlyUnits,
    ensemble: {
      requested: models,
      contributing: [...contributing].sort(),
      model_count: contributing.size || 1,
      variables: perVariable,
    },
  };
}

/**
 * Summarises disagreement for the window being reported, in the units the
 * report uses.
 *
 * `wave_spread_m` and `gust_spread_kt` are the numbers the uncertainty flag and
 * the reported ranges are built from.
 */
export function ensembleUncertainty({ forecast, marine }) {
  const KMH_PER_KNOT = 1.852;

  const waveVar = marine?.ensemble?.variables?.wave_height;
  const gustVar = forecast?.ensemble?.variables?.wind_gusts_10m;

  const waveModels = waveVar?.per_model_max ?? {};
  const gustModels = gustVar?.per_model_max ?? {};

  const gustModelsKt = Object.fromEntries(
    Object.entries(gustModels).map(([m, v]) => [m, v === null ? null : Math.round((v / KMH_PER_KNOT) * 10) / 10]),
  );

  const round = (v, d) => (v === null || v === undefined ? null : Math.round(v * 10 ** d) / 10 ** d);

  return {
    marine_models: marine?.ensemble?.contributing ?? [],
    atmospheric_models: forecast?.ensemble?.contributing ?? [],
    marine_model_count: marine?.ensemble?.model_count ?? 1,
    atmospheric_model_count: forecast?.ensemble?.model_count ?? 1,

    wave_spread_m: round(waveVar?.max_spread ?? null, 2),
    gust_spread_kt: round(gustVar?.max_spread == null ? null : gustVar.max_spread / KMH_PER_KNOT, 1),

    wave_range_m: rangeOf(Object.values(waveModels), 2),
    gust_range_kt: rangeOf(Object.values(gustModelsKt), 1),

    per_model_wave_max_m: waveModels,
    per_model_gust_max_kt: gustModelsKt,
  };
}

/**
 * Merges a second response's series into a multi-model one, aligned by
 * timestamp.
 *
 * The wave models (EWAM, GWAM, WAM, Météo-France) carry sea state only - no
 * sea-surface temperature and no currents. Pinning the model list therefore
 * silently dropped two variables that the default aggregate does provide, which
 * capped swimming at CAUTION every single day for a missing-data reason that
 * was self-inflicted.
 *
 * So those variables come from a separate unpinned request and are merged here.
 * They arrive with plain, unsuffixed keys, which collapseEnsemble treats as a
 * single-member ensemble - no special casing needed downstream.
 */
export function mergeByTime(base, extra, variables) {
  if (!base?.hourly?.time || !extra?.hourly?.time) return base;

  const index = new Map(extra.hourly.time.map((t, i) => [String(t).slice(0, 16), i]));
  const hourly = { ...base.hourly };
  const units = { ...(base.hourly_units ?? {}) };

  for (const variable of variables) {
    const source = extra.hourly[variable];
    if (!Array.isArray(source)) continue;

    hourly[variable] = base.hourly.time.map((t) => {
      const i = index.get(String(t).slice(0, 16));
      return i === undefined ? null : source[i];
    });

    if (extra.hourly_units?.[variable]) units[variable] = extra.hourly_units[variable];
  }

  return { ...base, hourly, hourly_units: units };
}

function rangeOf(values, decimals) {
  const present = values.filter((v) => v !== null && v !== undefined);
  if (present.length < 2) return null;
  const f = 10 ** decimals;
  return {
    min: Math.round(Math.min(...present) * f) / f,
    max: Math.round(Math.max(...present) * f) / f,
  };
}
