/**
 * Sends the REAL report request to Gemini and reports exactly where the tokens
 * go, then runs the response through the real validator.
 *
 * Exists because of a live failure: `MAX_TOKENS` with an apparently generous
 * 1200-token budget. On current Gemini models the internal reasoning
 * ("thoughts") is billed against maxOutputTokens, so the model can exhaust the
 * budget before emitting a single character of JSON. Guessing a bigger number
 * is not a fix - measuring is.
 *
 *   node scripts/test-llm-call.mjs
 *   node scripts/test-llm-call.mjs --max-tokens 4096
 *   node scripts/test-llm-call.mjs --thinking 0        # try disabling thinking
 *   node scripts/test-llm-call.mjs --lang fr
 */
import { readFile } from 'node:fs/promises';
import { buildReport } from '../src/index.js';
import { buildGeminiRequest } from '../src/llm-request.js';
import { validateLlmOutput } from '../src/llm-validate.js';

const root = new URL('../', import.meta.url);
const load = (p) => readFile(new URL(p, root), 'utf8').then(JSON.parse);

const args = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};

// --- key, never printed -----------------------------------------------------
const env = await readFile(new URL('.env', root), 'utf8').catch(() => '');
const apiKey = Object.fromEntries(
  env.split('\n').filter((l) => !l.trim().startsWith('#') && l.includes('='))
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')]; }),
).GEMINI_API_KEY;

if (!apiKey) { console.error('GEMINI_API_KEY missing from .env'); process.exit(1); }

const runtime = await load('config/runtime.json');
const thresholds = await load('config/thresholds.v1.json');
const fixture = await load('tests/fixtures/algiers-live.json');

const language = arg('lang', 'en');
const maxTokens = Number(arg('max-tokens', runtime.llm.max_output_tokens ?? 1200));
const thinking = arg('thinking', null);
const model = arg('model', runtime.llm.model);

const date = fixture.forecast.hourly.time[0].slice(0, 10);
const report = buildReport({
  forecast: fixture.forecast,
  marine: fixture.marine,
  seaState: fixture.seaState ?? null,
  location: fixture.location,
  thresholds,
  language,
  date,
  now: new Date(`${date}T06:00:00Z`),
  marineModels: fixture.models?.marine ?? [],
  atmosphericModels: fixture.models?.atmospheric ?? [],
});

const { endpoint, body } = buildGeminiRequest(report, { model });
body.generationConfig.maxOutputTokens = maxTokens;
if (thinking !== null) {
  body.generationConfig.thinkingConfig = { thinkingBudget: Number(thinking) };
}

console.log(`model        ${model}`);
console.log(`language     ${language}`);
console.log(`maxOutput    ${maxTokens}`);
console.log(`thinking     ${thinking === null ? '(default)' : `budget ${thinking}`}`);
console.log(`prompt size  ${JSON.stringify(body.contents).length} chars\n`);

const started = Date.now();
const res = await fetch(endpoint, {
  method: 'POST',
  headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const elapsed = Date.now() - started;
const json = await res.json();

if (!res.ok) {
  console.error(`HTTP ${res.status}: ${json.error?.message ?? JSON.stringify(json)}`);
  if (/thinking/i.test(json.error?.message ?? '')) {
    console.error('\n-> This model does not accept thinkingConfig. Re-run without --thinking and raise --max-tokens instead.');
  }
  process.exit(1);
}

// --- where did the tokens go? ----------------------------------------------
const u = json.usageMetadata ?? {};
const thoughts = u.thoughtsTokenCount ?? 0;
const output = u.candidatesTokenCount ?? 0;

console.log('TOKENS');
console.log('──────────────────────────────────────────');
console.log(`  prompt              ${String(u.promptTokenCount ?? '?').padStart(6)}`);
console.log(`  thinking            ${String(thoughts).padStart(6)}   <- counts against maxOutputTokens`);
console.log(`  visible output      ${String(output).padStart(6)}`);
console.log(`  ------------------------------`);
console.log(`  output budget used  ${String(thoughts + output).padStart(6)} / ${maxTokens}`);
console.log(`  latency             ${String(elapsed).padStart(6)} ms\n`);

const finish = json.candidates?.[0]?.finishReason;
console.log(`finishReason  ${finish}`);

if (finish === 'MAX_TOKENS') {
  const needed = Math.ceil(((thoughts + output) * 1.6) / 512) * 512;
  console.error('\nTRUNCATED. The response was cut off before the JSON was complete.');
  console.error(`Thinking alone consumed ${thoughts} tokens of the ${maxTokens} budget.`);
  console.error(`\nTry:  node scripts/test-llm-call.mjs --max-tokens ${Math.max(needed, 4096)}`);
  console.error('Or disable reasoning, which this task does not need:');
  console.error('      node scripts/test-llm-call.mjs --thinking 0');
  process.exit(1);
}

// --- does it survive the real validator? ------------------------------------
const verdict = validateLlmOutput({ raw: json, report });

console.log(`\nVALIDATION    ${verdict.ok ? 'PASS' : `REJECTED (${verdict.reason})`}`);
if (!verdict.ok) {
  for (const issue of verdict.issues ?? []) console.log(`  - ${issue}`);
  console.log('\n(The bot would send the deterministic template instead - still a correct report.)');
} else {
  console.log('\nPROSE THE MODEL WROTE');
  console.log('──────────────────────────────────────────');
  console.log(`  sailing     ${verdict.value.sailing.reason}`);
  console.log(`  shore       ${verdict.value.fishing.shore_reason}`);
  console.log(`  small boat  ${verdict.value.fishing.small_boat_reason}`);
  console.log(`  swimming    ${verdict.value.swimming.reason}`);
  if (verdict.rating_overrides?.length) {
    console.log('\n  ratings the model tried to change (overruled):');
    for (const o of verdict.rating_overrides) console.log(`    ${o.field}: ${o.llm} -> ${o.applied}`);
  }
}

console.log(`\nRecommended config/runtime.json -> llm.max_output_tokens: `
  + `${Math.max(Math.ceil(((thoughts + output) * 2) / 512) * 512, 2048)}`);
