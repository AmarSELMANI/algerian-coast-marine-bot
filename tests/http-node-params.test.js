/**
 * Guards the HTTP Request nodes' parameter completeness.
 *
 * Written after a real import failure: the Gemini node set `specifyBody: "json"`
 * but omitted `contentType: "json"`. n8n only reads `specifyBody` when
 * `contentType` is explicitly json, so on import the node silently fell back to
 * "Using Fields Below" with an empty body - it would have POSTed nothing to
 * Gemini and every report would have quietly used the fallback template.
 *
 * n8n's `displayOptions` mean a parameter is ignored unless its parent is also
 * set. Omitting a parent that "looks like the default" is the trap; these tests
 * make the dependency explicit.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

const distDir = new URL('../workflows/dist/', import.meta.url);
const files = (await readdir(distDir)).filter((f) => f.endsWith('.json'));

const workflows = Object.fromEntries(
  await Promise.all(files.map(async (f) => [f, JSON.parse(await readFile(new URL(f, distDir), 'utf8'))])),
);

const httpNodes = Object.entries(workflows).flatMap(([file, wf]) =>
  wf.nodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest').map((n) => ({ file, node: n })));

test('the workflows contain the HTTP nodes we expect', () => {
  const names = httpNodes.map(({ node }) => node.name).sort();
  assert.deepEqual(names, ['Call Gemini', 'Fetch Atmospheric', 'Fetch Marine', 'Fetch Sea State']);
});

test('the ensemble models are requested, and sea state deliberately is not', () => {
  const param = (node, name) =>
    node.parameters.queryParameters?.parameters.find((p) => p.name === name)?.value;

  const marine = httpNodes.find((h) => h.node.name === 'Fetch Marine').node;
  const atmos = httpNodes.find((h) => h.node.name === 'Fetch Atmospheric').node;
  const sea = httpNodes.find((h) => h.node.name === 'Fetch Sea State').node;

  assert.ok(param(marine, 'models'), 'the wave request must pin its model ensemble');
  assert.ok(param(atmos, 'models'), 'the wind request must pin its model ensemble');

  // The wave models carry no sea temperature or currents, so pinning them here
  // would return nulls and cap swimming at CAUTION every day for nothing.
  assert.equal(
    param(sea, 'models'), undefined,
    'the sea-state request must stay unpinned, or it returns nulls',
  );
  assert.match(param(sea, 'hourly'), /sea_state_hourly/);
});

test('a node that sends a JSON body declares contentType, not just specifyBody', () => {
  for (const { file, node } of httpNodes) {
    const p = node.parameters;
    if (!p.sendBody) continue;

    assert.equal(
      p.contentType, 'json',
      `${file}: "${node.name}" sends a body but omits contentType. `
      + 'n8n gates specifyBody behind it, so the node imports as an empty key/value body.',
    );
    assert.equal(p.specifyBody, 'json', `${file}: "${node.name}" should specify a raw JSON body`);
    assert.ok(
      typeof p.jsonBody === 'string' && p.jsonBody.startsWith('='),
      `${file}: "${node.name}" needs an expression in jsonBody`,
    );
    assert.ok(
      !p.bodyParameters,
      `${file}: "${node.name}" has leftover key/value bodyParameters alongside a JSON body`,
    );
  }
});

test('a node that sends query parameters declares sendQuery', () => {
  for (const { file, node } of httpNodes) {
    const p = node.parameters;
    if (!p.queryParameters) continue;

    assert.equal(
      p.sendQuery, true,
      `${file}: "${node.name}" defines queryParameters but sendQuery is not enabled, so they are ignored`,
    );
    assert.ok(
      p.queryParameters.parameters.every((q) => q.name && q.value !== undefined),
      `${file}: "${node.name}" has an incomplete query parameter`,
    );
  }
});

test('an authenticated node names both the auth type and a credential', () => {
  for (const { file, node } of httpNodes) {
    const p = node.parameters;
    if (p.authentication !== 'genericCredentialType') continue;

    assert.ok(
      p.genericAuthType,
      `${file}: "${node.name}" selects generic credentials but does not say which type`,
    );
    assert.ok(
      node.credentials?.[p.genericAuthType],
      `${file}: "${node.name}" declares genericAuthType "${p.genericAuthType}" `
      + 'but has no matching entry in credentials, so the dropdown imports empty',
    );
  }
});

test('every HTTP node has a timeout and a retry policy', () => {
  for (const { file, node } of httpNodes) {
    assert.ok(
      node.parameters.options?.timeout > 0,
      `${file}: "${node.name}" has no timeout and could hang the execution`,
    );
    assert.equal(node.retryOnFail, true, `${file}: "${node.name}" should retry transient failures`);
  }
});

test('the Gemini request body is built in code, not assembled in the node', () => {
  // The prompt and schema come from the tested engine. Rebuilding them by hand
  // in node parameters would put untested strings on the safety path.
  const { node } = httpNodes.find((h) => h.node.name === 'Call Gemini');
  assert.match(node.parameters.jsonBody, /gemini_body/);
  assert.match(node.parameters.url, /gemini_endpoint/);
});
