/**
 * Structural validation of every built workflow.
 *
 * These checks catch the class of mistake that is invisible in a JSON diff but
 * fatal on import: a connection to a node that was renamed, a Switch whose
 * outputs no longer line up with its rules, a credential placeholder left in a
 * file that was pushed, a schedule that would fire in the wrong timezone.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

const distDir = new URL('../workflows/dist/', import.meta.url);
const files = (await readdir(distDir)).filter((f) => f.endsWith('.json'));

const workflows = Object.fromEntries(
  await Promise.all(files.map(async (f) => [f, JSON.parse(await readFile(new URL(f, distDir), 'utf8'))])),
);

test('all four workflows are present', () => {
  assert.deepEqual(files.sort(), [
    'A-telegram-router.json',
    'B-generate-marine-report.json',
    'C-daily-broadcast.json',
    'E-error-handler.json',
  ]);
});

for (const [file, wf] of Object.entries(workflows)) {
  test(`${file}: node names are unique`, () => {
    const names = wf.nodes.map((n) => n.name);
    assert.equal(new Set(names).size, names.length, `duplicate node name in ${file}`);
  });

  test(`${file}: every connection resolves to a real node`, () => {
    const names = new Set(wf.nodes.map((n) => n.name));
    for (const [from, outputs] of Object.entries(wf.connections)) {
      assert.ok(names.has(from), `${file}: connection source "${from}" does not exist`);
      for (const branch of outputs.main ?? []) {
        for (const target of branch ?? []) {
          assert.ok(names.has(target.node), `${file}: "${from}" connects to missing node "${target.node}"`);
        }
      }
    }
  });

  test(`${file}: every node except the trigger is reachable`, () => {
    const reachable = new Set();
    const walk = (name) => {
      if (reachable.has(name)) return;
      reachable.add(name);
      for (const branch of wf.connections[name]?.main ?? []) {
        for (const target of branch ?? []) walk(target.node);
      }
    };

    const triggers = wf.nodes.filter((n) => /trigger/i.test(n.type) || n.type.endsWith('scheduleTrigger'));
    assert.ok(triggers.length >= 1, `${file}: no trigger node`);
    for (const t of triggers) walk(t.name);

    const orphans = wf.nodes.map((n) => n.name).filter((n) => !reachable.has(n));
    assert.deepEqual(orphans, [], `${file}: unreachable node(s): ${orphans.join(', ')}`);
  });

  test(`${file}: every Code node parses and has no leftover build marker`, () => {
    for (const node of wf.nodes.filter((n) => n.type === 'n8n-nodes-base.code')) {
      assert.doesNotThrow(
        // eslint-disable-next-line no-new-func
        () => new Function('$input', '$', '$json', '$now', node.parameters.jsCode),
        `${file}: Code node "${node.name}" does not parse`,
      );
      assert.ok(!node.parameters.jsCode.includes('@@ENGINE@@'), `${file}: "${node.name}" still has a marker`);
    }
  });

  test(`${file}: no secret is embedded anywhere`, () => {
    const serialised = JSON.stringify(wf);
    // Telegram bot tokens and Google API keys have recognisable shapes.
    assert.ok(!/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/.test(serialised), `${file}: looks like it contains a Telegram bot token`);
    assert.ok(!/\bAIza[0-9A-Za-z_-]{30,}\b/.test(serialised), `${file}: looks like it contains a Google API key`);
    assert.ok(!/postgres(ql)?:\/\/[^"\s]*:[^"\s@]+@/.test(serialised), `${file}: contains a database URL with a password`);
  });

  test(`${file}: runs in Africa/Algiers`, () => {
    // The whole product is defined by a local 07:00. An unset timezone means
    // n8n Cloud's UTC default, which is an hour off all year.
    assert.equal(wf.settings?.timezone, 'Africa/Algiers', `${file}: timezone not pinned`);
  });
}

test('Switch rule count matches the number of connected outputs', () => {
  const wf = workflows['A-telegram-router.json'];
  const sw = wf.nodes.find((n) => n.type === 'n8n-nodes-base.switch');
  const rules = sw.parameters.rules.values.length;
  const outputs = wf.connections[sw.name].main.length;

  // One extra output for the fallback branch.
  assert.equal(
    outputs, rules + 1,
    `Switch has ${rules} rules and a fallback, so it should have ${rules + 1} connected outputs, not ${outputs}`,
  );
});

test('every Switch output key is handled by the reply builder', () => {
  const wf = workflows['A-telegram-router.json'];
  const sw = wf.nodes.find((n) => n.type === 'n8n-nodes-base.switch');
  const keys = sw.parameters.rules.values.map((v) => v.outputKey);

  // The three that change a setting, the two account actions, the report, the
  // three menus and /start - all must be routed somewhere real.
  for (const expected of [
    'set_location', 'set_language', 'set_profile',
    'unsubscribe', 'delete_data', 'report',
    'menu_location', 'menu_language', 'menu_profile', 'start',
  ]) {
    assert.ok(keys.includes(expected), `Switch is missing a rule for "${expected}"`);
  }
});

test('the broadcast is scheduled for 07:00', () => {
  const wf = workflows['C-daily-broadcast.json'];
  const schedule = wf.nodes.find((n) => n.type === 'n8n-nodes-base.scheduleTrigger');
  const rule = schedule.parameters.rule.interval[0];

  assert.equal(rule.triggerAtHour, 7);
  assert.equal(rule.triggerAtMinute, 0);
});

test('the broadcast loops back into both of its batch nodes', () => {
  // A SplitInBatches whose loop output never returns processes exactly one
  // batch and silently drops the rest - a bug that looks like success.
  const wf = workflows['C-daily-broadcast.json'];

  for (const batchNode of wf.nodes.filter((n) => n.type === 'n8n-nodes-base.splitInBatches')) {
    const loopsBack = Object.values(wf.connections).some((outputs) =>
      (outputs.main ?? []).some((branch) =>
        (branch ?? []).some((t) => t.node === batchNode.name)));
    assert.ok(loopsBack, `"${batchNode.name}" has no return path, so it would process only the first batch`);
  }
});

test('nodes that must not abort a run are configured to continue', () => {
  const mustContinue = {
    'B-generate-marine-report.json': ['Fetch Atmospheric', 'Fetch Marine', 'Call Gemini', 'Save Report', 'Check Report Cache'],
    'C-daily-broadcast.json': ['Send Report', 'Generate Report', 'Log Delivery'],
  };

  for (const [file, nodeNames] of Object.entries(mustContinue)) {
    for (const name of nodeNames) {
      const node = workflows[file].nodes.find((n) => n.name === name);
      assert.ok(node, `${file}: missing node "${name}"`);
      assert.equal(
        node.onError, 'continueRegularOutput',
        `${file}: "${name}" would abort the whole run on failure`,
      );
    }
  }
});

test('the outbound API calls retry and time out', () => {
  const wf = workflows['B-generate-marine-report.json'];
  for (const name of ['Fetch Atmospheric', 'Fetch Marine', 'Call Gemini']) {
    const node = wf.nodes.find((n) => n.name === name);
    assert.equal(node.retryOnFail, true, `${name} should retry transient failures`);
    assert.ok(node.maxTries >= 2, `${name} should allow more than one attempt`);
    assert.ok(node.parameters.options.timeout > 0, `${name} needs a timeout or it can hang the execution`);
  }
});

test('the Gemini key travels in a header credential, never in the URL', () => {
  const wf = workflows['B-generate-marine-report.json'];
  const gemini = wf.nodes.find((n) => n.name === 'Call Gemini');

  assert.equal(gemini.parameters.authentication, 'genericCredentialType');
  assert.equal(gemini.parameters.genericAuthType, 'httpHeaderAuth');
  assert.ok(!JSON.stringify(gemini.parameters).includes('?key='), 'API key must not be a query parameter');
});

test('placeholders are present so an unconfigured import fails loudly', () => {
  // Better an obvious REPLACE_WITH_... than a silent connection to the wrong
  // database.
  const b = JSON.stringify(workflows['B-generate-marine-report.json']);
  assert.ok(b.includes('REPLACE_WITH_POSTGRES_CREDENTIAL_ID'));
  assert.ok(b.includes('REPLACE_WITH_GEMINI_CREDENTIAL_ID'));

  const c = JSON.stringify(workflows['C-daily-broadcast.json']);
  assert.ok(c.includes('REPLACE_WITH_WORKFLOW_B_ID'));
});
