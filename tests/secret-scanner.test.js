/**
 * Tests for the pre-commit secret scanner.
 *
 * Written after a real miss: the scanner matched Google API keys by their
 * `AIza` prefix, and Google changed the format. A scanner that silently passes
 * a live credential is worse than no scanner, because it is trusted.
 *
 * The lesson these tests encode: prefix rules have a shelf life, so there must
 * also be a format-agnostic rule based on WHERE a value sits rather than what
 * it looks like.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Pull the live rules out of the script so the tests cannot drift from it.
const source = await readFile(new URL('../scripts/sanitize-workflows.mjs', import.meta.url), 'utf8');
const block = /const SECRETS = \[([\s\S]*?)\n\];/.exec(source);
assert.ok(block, 'could not locate the SECRETS array in sanitize-workflows.mjs');

// eslint-disable-next-line no-new-func
const SECRETS = new Function(`return [${block[1]}\n];`)();

function scan(text) {
  return SECRETS.filter(({ re }) => {
    re.lastIndex = 0;
    return re.test(text);
  }).map((s) => s.name);
}

const inField = (name, value) => `{"parameters":{"${name}":"${value}"}}`;

test('catches a legacy AIza-format Google key', () => {
  assert.ok(scan(inField('value', 'AIzaSyDdI0hCZtE6vySjMm3fake0key1234567890')).length > 0);
});

test('catches a Google ephemeral AQ. token', () => {
  assert.ok(scan(inField('value', 'AQ.Ab8RN6FAKEtokenForTestingOnly1234567890')).length > 0);
});

test('REGRESSION: catches a Google key in a format nobody has seen yet', () => {
  // The actual failure. Google's current keys match none of the prefix rules,
  // so only the field-name rule can save you. If this test ever fails, the
  // scanner has quietly stopped protecting the repository.
  const unknownFormat = 'gk9_2Xq7RmZv4NpLdYtW8HbEcF3JsQaU6KiO0PxT3PXQ';

  for (const field of ['x-goog-api-key', 'apiKey', 'api_key', 'accessToken', 'clientSecret', 'password']) {
    const findings = scan(inField(field, unknownFormat));
    assert.ok(
      findings.length > 0,
      `an unrecognised key format in a "${field}" field was not flagged`,
    );
  }
});

test('catches Telegram tokens, JWTs, AWS keys and database URLs', () => {
  assert.ok(scan('token: 1234567890:AAEabcdefghijklmnopqrstuvwxyz012345678').length > 0);
  assert.ok(scan('eyJhbGciOiJIUzI1NiIsInR5cCI6.eyJzdWIiOiIxMjM0NTY3ODkw.dBjftJeZ4CVPmB92K').length > 0);
  assert.ok(scan('AKIAIOSFODNN7EXAMPLE').length > 0);
  assert.ok(scan('postgresql://postgres.abc:hunter2@aws-1-eu-west-3.pooler.supabase.com:5432/postgres').length > 0);
});

test('does NOT flag the placeholders the repository ships with', () => {
  // False positives here would make the scanner noise, and a noisy scanner
  // gets ignored exactly like a bot that always says AVOID.
  for (const value of [
    'REPLACE_WITH_GEMINI_CREDENTIAL_ID',
    'REPLACE_WITH_POSTGRES_CREDENTIAL_ID',
    'REPLACE_WITH_TELEGRAM_CREDENTIAL_ID',
  ]) {
    assert.deepEqual(scan(inField('value', value)), [], `placeholder ${value} was flagged`);
  }
});

test('does NOT flag n8n expressions that reference a credential', () => {
  assert.deepEqual(scan(inField('value', '={{ $json.gemini_endpoint }}')), []);
  assert.deepEqual(scan(inField('apiKey', '={{ $credentials.apiKey }}')), []);
});

test('does NOT flag ordinary long strings in non-credential fields', () => {
  const prose = 'Forecast only - not an observed sea state. Verify official marine alerts before going out.';
  assert.deepEqual(scan(inField('text', prose)), []);
  assert.deepEqual(scan(inField('query', 'SELECT * FROM marine_reports WHERE location_id = $1')), []);
});

test('the shipped workflow files are clean under these rules', async () => {
  for (const file of [
    'A-telegram-router.json',
    'B-generate-marine-report.json',
    'C-daily-broadcast.json',
    'E-error-handler.json',
  ]) {
    const content = await readFile(new URL(`../workflows/dist/${file}`, import.meta.url), 'utf8');
    assert.deepEqual(scan(content), [], `${file} tripped the secret scanner`);
  }
});
