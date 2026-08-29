/**
 * Runs the JavaScript that will actually execute inside n8n.
 *
 * The engine modules are tested directly elsewhere. This file tests the other
 * half: the glue inside each Code node, built by the bundler and read straight
 * out of workflows/dist/. A typo in a node script - a wrong node name in a
 * $('...') reference, a field that does not exist - would otherwise only show
 * up as a failed execution in production at 07:00.
 *
 * n8n's `$input` and `$('Node')` helpers are stubbed with the same shape n8n
 * provides.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { makeFixture, loadLiveFixture, algiers, DATE } from './helpers.js';

const workflow = JSON.parse(
  await readFile(new URL('../workflows/dist/B-generate-marine-report.json', import.meta.url), 'utf8'),
);

function nodeCode(name) {
  const node = workflow.nodes.find((n) => n.name === name);
  if (!node) throw new Error(`No node named "${name}" in the built workflow`);
  if (node.type !== 'n8n-nodes-base.code') throw new Error(`"${name}" is not a Code node`);
  return node.parameters.jsCode;
}

/** Minimal stand-in for the n8n Code-node runtime. */
function runNode(name, { input = [{}], nodes = {} } = {}) {
  const wrap = (items) => ({
    first: () => (Array.isArray(items) ? items[0] : items),
    all: () => (Array.isArray(items) ? items : [items]),
    last: () => (Array.isArray(items) ? items.at(-1) : items),
  });

  const $input = wrap(input.map((json) => ({ json })));
  const $ = (nodeName) => {
    if (!(nodeName in nodes)) throw new Error(`Node "${nodeName}" not executed`);
    return wrap([{ json: nodes[nodeName] }]);
  };

  // eslint-disable-next-line no-new-func
  const fn = new Function('$input', '$', '$json', nodeCode(name));
  const result = fn($input, $, input[0]);

  assert.ok(Array.isArray(result), `${name} must return an array of items`);
  assert.ok(result.every((r) => r && typeof r.json === 'object'), `${name} must return {json} items`);
  return result.map((r) => r.json);
}

// ---------------------------------------------------------------------------

test('every Code node in the built workflow is syntactically valid', () => {
  const codeNodes = workflow.nodes.filter((n) => n.type === 'n8n-nodes-base.code');
  assert.ok(codeNodes.length >= 5, 'expected the workflow to contain several Code nodes');

  for (const node of codeNodes) {
    assert.doesNotThrow(
      // eslint-disable-next-line no-new-func
      () => new Function('$input', '$', '$json', node.parameters.jsCode),
      `Code node "${node.name}" does not parse`,
    );
    assert.ok(
      !node.parameters.jsCode.includes('@@ENGINE@@'),
      `Code node "${node.name}" still contains an un-injected marker`,
    );
  }
});

test('every $(...) reference points at a node that exists', () => {
  const names = new Set(workflow.nodes.map((n) => n.name));

  for (const node of workflow.nodes.filter((n) => n.type === 'n8n-nodes-base.code')) {
    for (const m of node.parameters.jsCode.matchAll(/\$\(\s*'([^']+)'\s*\)/g)) {
      assert.ok(names.has(m[1]), `Code node "${node.name}" references missing node "${m[1]}"`);
    }
  }

  // Expressions in non-Code nodes reference nodes the same way.
  const serialised = JSON.stringify(workflow.nodes.filter((n) => n.type !== 'n8n-nodes-base.code'));
  for (const m of serialised.matchAll(/\\?\$\(\s*\\?'([^'\\]+)\\?'\s*\)/g)) {
    assert.ok(names.has(m[1]), `An expression references missing node "${m[1]}"`);
  }
});

test('every connection names a node that exists', () => {
  const names = new Set(workflow.nodes.map((n) => n.name));

  for (const [from, outputs] of Object.entries(workflow.connections)) {
    assert.ok(names.has(from), `Connection source "${from}" does not exist`);
    for (const branch of outputs.main ?? []) {
      for (const target of branch ?? []) {
        assert.ok(names.has(target.node), `Connection target "${target.node}" does not exist`);
      }
    }
  }
});

// --- Resolve Request -------------------------------------------------------

test('Resolve Request accepts a valid request and normalises it', () => {
  const [out] = runNode('Resolve Request', {
    input: [{ chat_id: 123, location_id: 'ALGIERS ', language: 'fr', activity_profile: 'beginner', request_type: 'scheduled' }],
  });

  assert.equal(out.valid, true);
  assert.equal(out.location_id, 'algiers');
  assert.equal(out.language, 'fr');
  assert.equal(out.activity_profile, 'beginner');
  assert.equal(out.request_type, 'scheduled');
  assert.equal(out.location.id, 'algiers');
  assert.match(out.forecast_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(out.api.forecast_url.startsWith('https://'));
});

test('Resolve Request rejects an unknown city instead of guessing', () => {
  const [out] = runNode('Resolve Request', { input: [{ chat_id: 1, location_id: 'marseille' }] });

  assert.equal(out.valid, false);
  assert.match(out.errors[0], /Unsupported location/);
  assert.equal(out.location, null);
});

test('Resolve Request falls back to safe defaults for unknown language and profile', () => {
  const [out] = runNode('Resolve Request', {
    input: [{ chat_id: 1, location_id: 'oran', language: 'klingon', activity_profile: 'expert' }],
  });

  assert.equal(out.language, 'en');
  // Defaulting to 'recreational' rather than 'experienced' keeps an unknown
  // value from silently loosening the thresholds.
  assert.equal(out.activity_profile, 'recreational');
  assert.equal(out.valid, true);
});

test('Resolve Request rejects a location dragged outside Algerian waters', () => {
  // Simulates a bad edit to config/locations.json.
  const original = JSON.parse(JSON.stringify(algiers));
  const code = nodeCode('Resolve Request');
  const tampered = code.replace(/"latitude":36\.82/, '"latitude":48.85');

  // eslint-disable-next-line no-new-func
  const fn = new Function('$input', '$', '$json', tampered);
  const items = fn(
    { first: () => ({ json: { chat_id: 1, location_id: 'algiers' } }) },
    () => { throw new Error('unused'); },
    {},
  );

  assert.equal(items[0].json.valid, false);
  assert.match(items[0].json.errors[0], /bounding box/);
  assert.equal(original.latitude, 36.82, 'fixture should be untouched');
});

// --- Assess Conditions -----------------------------------------------------

function resolvedContext(overrides = {}) {
  return {
    chat_id: 42,
    location_id: 'algiers',
    language: 'en',
    activity_profile: 'recreational',
    request_type: 'on_demand',
    forecast_date: DATE,
    timezone: 'Africa/Algiers',
    location: algiers,
    cache_hours: 3,
    ...overrides,
  };
}

test('Assess Conditions produces a report, a fallback message and a Gemini body', () => {
  const { forecast, marine } = makeFixture({ wind_speed_10m: 20, wind_gusts_10m: 30, wave_height: 0.8 });

  const [out] = runNode('Assess Conditions', {
    input: [{}],
    nodes: {
      'Resolve Request': resolvedContext(),
      'Fetch Atmospheric': forecast,
      'Fetch Marine': marine,
      'Fetch Sea State': marine,
    },
  });

  assert.equal(out.available, true);
  assert.ok(out.report.activities.sailing.rating);
  assert.ok(out.fallback_message.includes('Marine outlook'), 'fallback must be ready before the LLM is called');
  assert.match(out.gemini_endpoint, /generateContent$/);
  assert.equal(out.gemini_body.generationConfig.response_mime_type, 'application/json');
  assert.equal(out.gemini_body.generationConfig.thinkingConfig.thinkingBudget, 0);
  assert.ok(out.model);
});

test('Assess Conditions survives the sea-state fetch failing', () => {
  // Sea temperature and currents are a bonus request, not an essential one.
  // Losing them must narrow the claims, never fail the report.
  const { forecast, marine } = makeFixture({ wind_speed_10m: 10, wind_gusts_10m: 16, wave_height: 0.2 });

  const [out] = runNode('Assess Conditions', {
    input: [{}],
    nodes: {
      'Resolve Request': resolvedContext(),
      'Fetch Atmospheric': forecast,
      'Fetch Marine': marine,
      'Fetch Sea State': { error: { message: 'gateway timeout' } },
    },
  });

  assert.equal(out.available, true, 'a failed sea-state fetch must not fail the report');
  assert.ok(out.report.activities.sailing.rating);
});

test('Assess Conditions reports unavailability rather than inventing a sea state', () => {
  const { forecast } = makeFixture();

  const [out] = runNode('Assess Conditions', {
    input: [{}],
    nodes: {
      'Resolve Request': resolvedContext(),
      'Fetch Atmospheric': forecast,
      'Fetch Marine': { error: { message: 'gateway timeout' } },
    },
  });

  assert.equal(out.available, false);
  assert.match(out.failure_reason, /marine/);
  assert.match(out.message_html, /unavailable/i);
  assert.ok(!/GOOD/.test(out.message_html));
});

// --- Validate & Render -----------------------------------------------------

function assessedContext(fixtureOpts = {}) {
  const { forecast, marine } = makeFixture(fixtureOpts);
  return runNode('Assess Conditions', {
    input: [{}],
    nodes: {
      'Resolve Request': resolvedContext(),
      'Fetch Atmospheric': forecast,
      'Fetch Marine': marine,
      'Fetch Sea State': marine,
    },
  })[0];
}

function geminiEnvelope(report, overrides = {}) {
  const m = report.metrics;
  const payload = {
    location: report.location.name,
    forecast_date: report.forecast_date,
    window: report.headline_window.label,
    sailing: { rating: report.activities.sailing.rating, reason: `Gusts reach ${m.wind.gust_max_kt} kt.` },
    fishing: {
      shore_rating: report.activities.fishing_shore.rating,
      shore_reason: `Waves near ${m.waves.max_m} m.`,
      small_boat_rating: report.activities.fishing_small_boat.rating,
      small_boat_reason: `Period around ${m.waves.period_mean_s} s.`,
    },
    swimming: { rating: report.activities.swimming.rating, reason: `Sea near ${m.sea.sst_mean_c}°C.` },
    key_conditions: `Wind ${m.wind.mean_kmh} km/h.`,
    warnings: [],
    disclaimer: 'Forecast only.',
    ...overrides,
  };
  return { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(payload) }] } }] };
}

test('Validate & Render uses the LLM prose when the response is clean', () => {
  const ctx = assessedContext();

  const [out] = runNode('Validate & Render', {
    input: [{}],
    nodes: { 'Assess Conditions': ctx, 'Call Gemini': geminiEnvelope(ctx.report) },
  });

  assert.equal(out.used_llm, true);
  assert.equal(out.fallback_reason, null);
  assert.ok(out.message_html.length > 0);
  assert.equal(out.ratings.sailing, ctx.report.activities.sailing.rating);
});

test('Validate & Render falls back cleanly when Gemini returns an error', () => {
  const ctx = assessedContext();

  const [out] = runNode('Validate & Render', {
    input: [{}],
    nodes: {
      'Assess Conditions': ctx,
      'Call Gemini': { error: { message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } },
    },
  });

  assert.equal(out.used_llm, false);
  assert.match(out.fallback_reason, /llm_unavailable/);
  // The user still gets a complete report, not an apology.
  assert.equal(out.message_html, ctx.fallback_message);
  assert.ok(out.ratings.sailing);
});

test('Validate & Render rejects hallucinated numbers and falls back', () => {
  const ctx = assessedContext({ wind_gusts_10m: 15 });

  const [out] = runNode('Validate & Render', {
    input: [{}],
    nodes: {
      'Assess Conditions': ctx,
      'Call Gemini': geminiEnvelope(ctx.report, {
        sailing: { rating: ctx.report.activities.sailing.rating, reason: 'Gusts hit 48 kt this afternoon.' },
      }),
    },
  });

  assert.equal(out.used_llm, false);
  assert.match(out.fallback_reason, /untraceable_numbers/);
  assert.equal(out.message_html, ctx.fallback_message);
});

test('Validate & Render keeps the deterministic rating when the LLM upgrades it', () => {
  const ctx = assessedContext({ wind_speed_10m: 55, wind_gusts_10m: 80, wave_height: 2.6 });
  assert.equal(ctx.report.activities.sailing.rating, 'AVOID');

  const [out] = runNode('Validate & Render', {
    input: [{}],
    nodes: {
      'Assess Conditions': ctx,
      'Call Gemini': geminiEnvelope(ctx.report, {
        sailing: { rating: 'GOOD', reason: `Gusts reach ${ctx.report.metrics.wind.gust_max_kt} kt.` },
      }),
    },
  });

  assert.equal(out.ratings.sailing, 'AVOID');
  assert.match(out.fallback_reason, /ratings_overridden/);
  assert.ok(!out.message_html.includes('GOOD'));
});

test('Validate & Render emits every column the insert expects', () => {
  const ctx = assessedContext();
  const [out] = runNode('Validate & Render', {
    input: [{}],
    nodes: { 'Assess Conditions': ctx, 'Call Gemini': geminiEnvelope(ctx.report) },
  });

  // Mirrors the queryReplacement array in the Save Report node.
  for (const field of [
    'location_id', 'language', 'activity_profile', 'forecast_date', 'window_label',
    'source_data_status', 'official_alerts_checked', 'used_llm',
    'provider', 'model', 'thresholds_version', 'schema_version',
    'metrics', 'flags', 'message_html',
  ]) {
    assert.ok(field in out, `Save Report expects "${field}" but Validate & Render does not emit it`);
  }
  assert.ok(['complete', 'degraded', 'incomplete'].includes(out.source_data_status));
});

test('the whole node chain runs on real recorded data', async () => {
  const fixture = await loadLiveFixture('algiers');
  const date = fixture.forecast.hourly.time[0].slice(0, 10);

  const [assessed] = runNode('Assess Conditions', {
    input: [{}],
    nodes: {
      'Resolve Request': resolvedContext({ forecast_date: date, location: fixture.location }),
      'Fetch Atmospheric': fixture.forecast,
      'Fetch Marine': fixture.marine,
      'Fetch Sea State': fixture.seaState,
    },
  });
  assert.equal(assessed.available, true);

  // Production-shaped multi-model data must flow through the node, not just
  // through the module tests.
  assert.ok(assessed.report.uncertainty.marine_model_count >= 3);
  assert.notEqual(assessed.report.metrics.sea.sst_mean_c, null, 'the merged sea-state request must supply temperature');

  const [rendered] = runNode('Validate & Render', {
    input: [{}],
    nodes: { 'Assess Conditions': assessed, 'Call Gemini': geminiEnvelope(assessed.report) },
  });

  assert.equal(rendered.ok, true);
  assert.ok(rendered.message_html.length < 4096);
  assert.equal(rendered.forecast_date, date);
});
