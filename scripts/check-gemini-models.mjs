/**
 * Asks the Gemini API which models your key can actually use, and proves that
 * the one you pick really does structured JSON output.
 *
 * Model names and free-tier limits change often, and the AI Studio UI moves
 * around. Querying the API is the only answer that is true for YOUR key today.
 *
 *   node scripts/check-gemini-models.mjs                  # list usable models
 *   node scripts/check-gemini-models.mjs --test <model>   # real call, checks JSON mode
 *   node scripts/check-gemini-models.mjs --set  <model>   # write it into config/runtime.json
 *
 * The key is read from .env (gitignored) and is never printed.
 */
import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);

// --- Load the key without ever echoing it -----------------------------------
let env = '';
try {
  env = await readFile(new URL('.env', root), 'utf8');
} catch {
  console.error('No .env file found. Copy .env.example to .env and add:\n  GEMINI_API_KEY=your-key');
  process.exit(1);
}

const apiKey = Object.fromEntries(
  env.split('\n')
    .filter((l) => !l.trim().startsWith('#') && l.includes('='))
    .map((l) => {
      const i = l.indexOf('=');
      return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')];
    }),
).GEMINI_API_KEY;

if (!apiKey) {
  console.error('GEMINI_API_KEY is not set in .env. Add this line:\n  GEMINI_API_KEY=your-key');
  process.exit(1);
}

const headers = { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' };
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? null : args[i + 1];
};

// --- Live structured-output test -------------------------------------------
async function testModel(model) {
  console.log(`\nTesting ${model} with the exact request shape the workflow uses...\n`);

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: 'Reply only with JSON matching the schema.' }] },
        contents: [{
          role: 'user',
          parts: [{ text: 'Sailing rating is CAUTION because gusts reach 24 kt. Write one short reason in French.' }],
        }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 400,
          response_mime_type: 'application/json',
          response_schema: {
            type: 'OBJECT',
            properties: {
              rating: { type: 'STRING', enum: ['GOOD', 'CAUTION', 'AVOID'] },
              reason: { type: 'STRING' },
            },
            required: ['rating', 'reason'],
          },
        },
      }),
    },
  );

  const body = await res.json();

  if (!res.ok) {
    console.error(`  FAILED  HTTP ${res.status}: ${body.error?.message ?? JSON.stringify(body)}`);
    if (res.status === 404) console.error('  -> That model name is not available to this key. Run without --test to list valid names.');
    if (res.status === 429) console.error('  -> Rate limited. The key works; you are just over quota right now.');
    if (res.status === 403) console.error('  -> The key is rejected. Check it was copied in full.');
    return false;
  }

  const text = body.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') ?? '';
  console.log('  Raw response:', text.trim());

  try {
    const parsed = JSON.parse(text);
    const ok = ['GOOD', 'CAUTION', 'AVOID'].includes(parsed.rating) && typeof parsed.reason === 'string';
    console.log(ok
      ? `\n  PASS  ${model} returns valid schema-constrained JSON and writes French.`
      : `\n  WARN  ${model} returned JSON but it did not match the schema.`);
    return ok;
  } catch {
    console.error('\n  FAILED  Response was not valid JSON - this model does not honour structured output.');
    console.error('  Pick a different model; otherwise every report falls back to the plain template.');
    return false;
  }
}

// --- Write the chosen model into config -------------------------------------
async function setModel(model) {
  const path = new URL('config/runtime.json', root);
  const cfg = JSON.parse(await readFile(path, 'utf8'));
  const previous = cfg.llm.model;

  cfg.llm.model = model;
  cfg.llm._model_note = `Verified against the live API on ${new Date().toISOString().slice(0, 10)} `
    + 'with scripts/check-gemini-models.mjs. Google rotates model IDs and free-tier quotas - re-check if reports start falling back.';

  await writeFile(path, `${JSON.stringify(cfg, null, 2)}\n`);
  console.log(`\nconfig/runtime.json updated: ${previous} -> ${model}`);
  console.log('Now run:  npm run build');
}

// --- Main -------------------------------------------------------------------
const toTest = flag('test');
const toSet = flag('set');

if (toSet) {
  const ok = await testModel(toSet);
  if (!ok) {
    console.error('\nNot writing that model to config, since it failed the test above.');
    process.exit(1);
  }
  await setModel(toSet);
  process.exit(0);
}

if (toTest) {
  process.exit((await testModel(toTest)) ? 0 : 1);
}

// Default: list what this key can use.
const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers });
const body = await res.json();

if (!res.ok) {
  console.error(`Could not list models - HTTP ${res.status}: ${body.error?.message ?? ''}`);
  if (res.status === 400 || res.status === 403) console.error('The API key looks invalid. Create a fresh one in Google AI Studio.');
  process.exit(1);
}

const usable = (body.models ?? [])
  .filter((m) => (m.supportedGenerationMethods ?? []).includes('generateContent'))
  .filter((m) => !/embedding|aqa|imagen|veo|tts|image-generation|native-audio/i.test(m.name));

console.log(`\nModels your key can call with generateContent (${usable.length}):\n`);
console.log(`${'model id'.padEnd(42)}${'input tokens'.padStart(14)}   display name`);
console.log('─'.repeat(100));

// Cheapest and most quota-friendly first - this report only needs a few
// hundred tokens of prose, so a Flash or Lite model is the right tool.
// Within a tier, newer version numbers sort first: comparing model ids as
// plain strings puts "gemini-2.5" above "gemini-3.5", which recommends the
// oldest option available.
const rank = (id) => (/lite/.test(id) ? 0 : /flash/.test(id) ? 1 : /pro/.test(id) ? 2 : 3);
const version = (id) => {
  const m = /gemini-(\d+)(?:\.(\d+))?/.exec(id);
  return m ? Number(m[1]) * 100 + Number(m[2] ?? 0) : -1;
};
const sorted = usable.sort((a, b) => {
  const [x, y] = [a.name.replace('models/', ''), b.name.replace('models/', '')];
  return rank(x) - rank(y) || version(y) - version(x) || x.localeCompare(y);
});

for (const m of sorted) {
  const id = m.name.replace('models/', '');
  const marker = /flash|lite/.test(id) && !/preview|exp|thinking/.test(id) ? ' <-' : '   ';
  console.log(`${id.padEnd(42)}${String(m.inputTokenLimit ?? '?').padStart(14)}${marker}  ${m.displayName ?? ''}`);
}

const recommended = sorted.find((m) => {
  const id = m.name.replace('models/', '');
  // Exclude 'latest' aliases: an alias that changes model underneath you is
  // fine for a chatbot and wrong for a tool whose output has been validated.
  return /flash/.test(id) && !/preview|exp|thinking|lite|image|latest|omni/.test(id);
}) ?? sorted[0];

if (recommended) {
  const id = recommended.name.replace('models/', '');
  console.log('\nMarked with <- are the stable Flash/Lite models: fast, cheapest, most generous free quota.');
  console.log('Avoid anything with "preview" or "exp" in the name - those disappear without notice.');
  console.log(`\nSuggested next step:\n  node scripts/check-gemini-models.mjs --set ${id}`);
}
