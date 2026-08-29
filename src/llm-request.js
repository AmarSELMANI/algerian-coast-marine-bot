/**
 * Builds the Gemini request.
 *
 * The LLM's job is narrow on purpose: turn an already-decided assessment into
 * two or three readable sentences per activity, in the user's language. It
 * receives only validated, summarised data - never the raw hourly arrays - and
 * it is told plainly that its ratings will be overwritten, because a model that
 * knows a field is ignored wastes no effort fighting over it.
 *
 * Endpoint (verified 2026-08-27):
 *   POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
 *   header: x-goog-api-key: <key>
 *
 * The key goes in a header, not the `?key=` query parameter the older docs show,
 * so it stays out of n8n execution logs and any proxy's access log.
 */

export const DEFAULT_MODEL = 'gemini-3.5-flash';

export const GEMINI_ENDPOINT = (model = DEFAULT_MODEL) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const LANGUAGE_NAME = {
  en: 'English',
  fr: 'French',
  ar: 'Modern Standard Arabic',
};

/**
 * Gemini's structured-output schema subset: uppercase type names, `enum` on
 * strings, no `additionalProperties`. Every rating is constrained to the three
 * allowed values so a malformed rating cannot even be generated.
 */
export function responseSchema() {
  const RATING = { type: 'STRING', enum: ['GOOD', 'CAUTION', 'AVOID'] };
  const reason = (description) => ({ type: 'STRING', description });

  return {
    type: 'OBJECT',
    properties: {
      location: { type: 'STRING' },
      forecast_date: { type: 'STRING', description: 'YYYY-MM-DD, copied exactly from the input' },
      window: { type: 'STRING' },
      sailing: {
        type: 'OBJECT',
        properties: {
          rating: RATING,
          reason: reason('One or two sentences citing wind, gusts, wave height and period.'),
        },
        required: ['rating', 'reason'],
      },
      fishing: {
        type: 'OBJECT',
        properties: {
          shore_rating: RATING,
          shore_reason: reason('Operational comfort and safety from the shore only. Never claim fish are biting.'),
          small_boat_rating: RATING,
          small_boat_reason: reason('Operational safety for a small open boat only. Stricter than sailing.'),
        },
        required: ['shore_rating', 'shore_reason', 'small_boat_rating', 'small_boat_reason'],
      },
      swimming: {
        type: 'OBJECT',
        properties: {
          rating: RATING,
          reason: reason('One or two sentences citing wave height, current if available, and sea temperature.'),
        },
        required: ['rating', 'reason'],
      },
      key_conditions: reason('One line summarising the headline numbers.'),
      warnings: {
        type: 'ARRAY',
        items: { type: 'STRING' },
        description: 'Only hazards present in the supplied flags. Never invent one.',
      },
      best_window: { type: 'STRING', description: 'A better time window if the input names one, else the empty string.' },
      disclaimer: { type: 'STRING' },
    },
    required: ['location', 'forecast_date', 'window', 'sailing', 'fishing', 'swimming', 'key_conditions', 'warnings', 'disclaimer'],
  };
}

export function systemInstruction(language) {
  const languageName = LANGUAGE_NAME[language] ?? LANGUAGE_NAME.en;

  return [
    'You write short marine weather reports for recreational users on the Algerian Mediterranean coast.',
    '',
    'A deterministic safety engine has ALREADY decided every rating. You are writing the explanation, not the assessment.',
    '',
    'Absolute rules:',
    '1. Use ONLY the numbers and facts in the supplied JSON. Introducing any number that is not in the input is a failure, and the output will be discarded automatically.',
    '2. Copy each rating exactly as supplied. Ratings you return are overwritten by the caller regardless, so changing one only makes your prose contradict the report.',
    '3. Never invent official warnings, observations, tide data, lifeguard status, water quality, or fish activity.',
    '4. Never claim anything is "safe", "perfect", "guaranteed" or "ideal". Conditions are "generally suitable", "workable with care", or "not suitable".',
    '5. State this is a forecast, not an observed sea state.',
    '6. For fishing, describe only operational comfort and safety. Do NOT predict catches.',
    '7. If the input says official warnings were not checked, do not imply an all-clear.',
    '8. If data is incomplete, say so plainly and do not soften it.',
    '',
    `Write every string in ${languageName}. Keep each reason to one or two sentences and cite the specific values that drove the rating.`,
    'The whole report must read in under 220 words.',
    'Return JSON only, matching the supplied schema.',
  ].join('\n');
}

/**
 * The compact, already-validated view of the assessment that the model sees.
 * Deliberately excludes hourly arrays, coordinates and internal threshold
 * bookkeeping - less surface for the model to misread or leak.
 */
export function buildLlmInput(report) {
  const m = report.metrics;
  const a = report.activities;

  return {
    location: report.location.name,
    forecast_date: report.forecast_date,
    window: `${report.headline_window.label} Algiers time`,
    data_status: report.data_status,
    official_alerts_checked: report.official_alerts_checked,

    decided_ratings: {
      sailing: a.sailing.rating,
      fishing_shore: a.fishing_shore.rating,
      fishing_small_boat: a.fishing_small_boat.rating,
      swimming: a.swimming.rating,
    },

    why_each_rating: {
      sailing: a.sailing.limits,
      fishing_shore: a.fishing_shore.limits,
      fishing_small_boat: a.fishing_small_boat.limits,
      swimming: a.swimming.limits,
    },

    better_windows: Object.fromEntries(
      Object.entries(a).map(([k, v]) => [k, v.best_window ? `${v.best_window.label} (${v.best_window.rating})` : null]),
    ),

    measurements: {
      wind_mean_kmh: m.wind.mean_kmh,
      wind_mean_kt: m.wind.mean_kt,
      wind_max_kmh: m.wind.max_kmh,
      gust_max_kmh: m.wind.gust_max_kmh,
      gust_max_kt: m.wind.gust_max_kt,
      wind_direction: m.wind.direction_compass,
      wind_direction_steadiness: m.wind.direction_description,
      wave_max_m: m.waves.max_m,
      wave_mean_m: m.waves.mean_m,
      wave_period_s: m.waves.period_mean_s,
      wave_direction: m.waves.direction_compass,
      swell_max_m: m.swell.max_m,
      swell_period_s: m.swell.period_mean_s,
      wind_wave_max_m: m.wind_wave.max_m,
      sea_temperature_c: m.sea.sst_mean_c,
      current_max_ms: m.sea.current_max_ms,
      air_temperature_c: m.weather.air_temp_mean_c,
      rain_probability_pct: m.weather.precip_probability_max_pct,
    },

    hazard_flags: report.flags.map((f) => ({
      code: f.code,
      severity: f.severity,
      explanation: f.reason,
    })),

    required_disclaimer_points: [
      'this is a forecast, not an observed sea state',
      'check official marine alerts and harbour guidance',
      'check lifeguard flags and conditions at the beach or launch point',
    ],
  };
}

/**
 * Full request body for the Gemini generateContent endpoint.
 *
 * Two settings here are the result of a measured failure rather than a guess:
 *
 * `thinkingBudget: 0` - current Gemini models bill internal reasoning against
 * maxOutputTokens. Measured on this exact prompt: 1148 thinking tokens against
 * a 1200 budget, leaving 37 for the answer and a truncated, unparseable
 * response. This task is pure rewriting of an assessment that has already been
 * made, so reasoning buys nothing and costs the entire budget.
 *
 * `maxOutputTokens` - with thinking off the report needs ~570 tokens; the
 * default leaves comfortable headroom for the longer French phrasing.
 * Re-measure with scripts/test-llm-call.mjs after any prompt change.
 */
export function buildGeminiRequest(report, {
  model = DEFAULT_MODEL,
  temperature = 0.2,
  maxOutputTokens = 2048,
  thinkingBudget = 0,
} = {}) {
  const input = buildLlmInput(report);

  const generationConfig = {
    temperature,
    maxOutputTokens,
    response_mime_type: 'application/json',
    response_schema: responseSchema(),
  };

  // Omitted entirely when null, for models that reject the field.
  if (thinkingBudget !== null && thinkingBudget !== undefined) {
    generationConfig.thinkingConfig = { thinkingBudget };
  }

  return {
    model,
    endpoint: GEMINI_ENDPOINT(model),
    body: {
      systemInstruction: {
        parts: [{ text: systemInstruction(report.language) }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: `Write the report for this assessment:\n\n${JSON.stringify(input, null, 2)}` }],
        },
      ],
      generationConfig,
    },
  };
}
