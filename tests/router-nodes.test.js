/**
 * Tests for the Telegram router's Code nodes, run as n8n will run them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const workflow = JSON.parse(
  await readFile(new URL('../workflows/dist/A-telegram-router.json', import.meta.url), 'utf8'),
);

function runNode(name, { input = [{}], nodes = {} } = {}) {
  const node = workflow.nodes.find((n) => n.name === name);
  if (!node) throw new Error(`No node named "${name}"`);

  const wrap = (items) => ({
    first: () => items[0],
    all: () => items,
    last: () => items.at(-1),
  });

  const $input = wrap(input.map((json) => ({ json })));
  const $ = (nodeName) => {
    if (!(nodeName in nodes)) throw new Error(`Node "${nodeName}" not executed`);
    return wrap([{ json: nodes[nodeName] }]);
  };

  // eslint-disable-next-line no-new-func
  const fn = new Function('$input', '$', '$json', node.parameters.jsCode);
  return fn($input, $, input[0]).map((r) => r.json);
}

const message = (text, chatId = 555) => ({
  message: {
    message_id: 10,
    text,
    chat: { id: chatId, type: 'private' },
    from: { id: 999, username: 'sailor', is_bot: false },
  },
});

const callback = (data, chatId = 555) => ({
  callback_query: {
    id: 'cb-1',
    data,
    from: { id: 999, username: 'sailor' },
    message: { message_id: 10, chat: { id: chatId, type: 'private' } },
  },
});

// --- Normalize Update ------------------------------------------------------

test('commands are recognised, including the @BotName suffix groups add', () => {
  const cases = {
    '/start': 'start',
    '/report': 'report',
    '/report@AlgerianMarineBot': 'report',
    '/location': 'menu_location',
    '/language': 'menu_language',
    '/profile': 'menu_profile',
    '/settings': 'settings',
    '/unsubscribe': 'unsubscribe',
    '/delete_my_data': 'delete_data',
    '/help': 'help',
  };

  for (const [text, expected] of Object.entries(cases)) {
    const [out] = runNode('Normalize Update', { input: [message(text)] });
    assert.equal(out.action, expected, `"${text}" should map to ${expected}`);
  }
});

test('plain chatter gets the unknown-command reply, not a crash', () => {
  const [out] = runNode('Normalize Update', { input: [message('is it windy tomorrow?')] });
  assert.equal(out.action, 'unknown');
  assert.equal(out.chat_id, 555);
});

test('button presses map to setting changes', () => {
  const [loc] = runNode('Normalize Update', { input: [callback('loc:bejaia')] });
  assert.equal(loc.action, 'set_location');
  assert.equal(loc.argument, 'bejaia');
  assert.equal(loc.is_callback, true);
  assert.equal(loc.callback_query_id, 'cb-1');

  const [lang] = runNode('Normalize Update', { input: [callback('lang:fr')] });
  assert.equal(lang.action, 'set_language');
  assert.equal(lang.argument, 'fr');

  const [prof] = runNode('Normalize Update', { input: [callback('prof:experienced')] });
  assert.equal(prof.action, 'set_profile');
  assert.equal(prof.argument, 'experienced');
});

test('SECURITY: callback payloads are validated against the known sets', () => {
  // callback_data is attacker-controlled - anyone can send an arbitrary value
  // to the bot's API. These reach a SQL parameter and the report engine, so an
  // unrecognised value must be rejected outright rather than passed along.
  const hostile = [
    "loc:algiers'; DROP TABLE subscribers;--",
    'loc:../../etc/passwd',
    'loc:marseille',
    'lang:de',
    'prof:god_mode',
    'prof:experienced ',
    'evil:payload',
    'loc:',
    '',
  ];

  for (const data of hostile) {
    const [out] = runNode('Normalize Update', { input: [callback(data)] });
    assert.equal(out.action, 'help', `"${data}" should have been rejected, got action=${out.action}`);
    assert.equal(out.argument, null, `"${data}" should not carry an argument through`);
  }
});

test('every valid location id from the config is accepted', () => {
  const locations = JSON.parse(
    // Read through the built workflow so this tests what actually ships.
    /const LOCATIONS_CONFIG = (\{.*?\});\n/s.exec(
      workflow.nodes.find((n) => n.name === 'Normalize Update').parameters.jsCode,
    )[1],
  ).locations;

  assert.equal(locations.length, 6);
  for (const loc of locations) {
    const [out] = runNode('Normalize Update', { input: [callback(`loc:${loc.id}`)] });
    assert.equal(out.action, 'set_location', `${loc.id} should be accepted`);
    assert.equal(out.argument, loc.id);
  }
});

test('updates with no addressable chat are dropped rather than half-processed', () => {
  assert.deepEqual(runNode('Normalize Update', { input: [{ channel_post: { text: 'hi' } }] }), []);
  assert.deepEqual(runNode('Normalize Update', { input: [{}] }), []);
});

// --- Resolve Context -------------------------------------------------------

test('Resolve Context merges the stored row over the parsed update', () => {
  const [out] = runNode('Resolve Context', {
    input: [{ id: 7, location_id: 'oran', language_code: 'fr', activity_profile: 'beginner', active: true }],
    nodes: { 'Normalize Update': { chat_id: 555, action: 'report', argument: null } },
  });

  assert.equal(out.subscriber_id, 7);
  assert.equal(out.location_id, 'oran');
  assert.equal(out.language, 'fr');
  assert.equal(out.activity_profile, 'beginner');
  assert.equal(out.action, 'report');
});

test('a brand-new subscriber gets safe defaults, not a missing language', () => {
  const [out] = runNode('Resolve Context', {
    input: [{ id: 8, location_id: null, language_code: null, activity_profile: null, active: true }],
    nodes: { 'Normalize Update': { chat_id: 555, action: 'start' } },
  });

  assert.equal(out.language, 'en');
  assert.equal(out.activity_profile, 'recreational');
  assert.equal(out.location_id, null);
});

// --- Build Reply -----------------------------------------------------------

function reply(action, { context = {}, incoming = {} } = {}) {
  return runNode('Build Reply', {
    input: [incoming],
    nodes: {
      'Resolve Context': {
        chat_id: 555, action, language: 'en', location_id: 'algiers',
        activity_profile: 'recreational', active: true, ...context,
      },
    },
  })[0];
}

test('a saved location is confirmed by name, in the chosen language', () => {
  const en = reply('set_location', { incoming: { location_id: 'bejaia', language_code: 'en', activity_profile: 'recreational', active: true } });
  assert.match(en.text, /Bejaia/);

  const fr = reply('set_location', { incoming: { location_id: 'bejaia', language_code: 'fr', activity_profile: 'recreational', active: true } });
  assert.match(fr.text, /Béjaïa/);
  assert.match(fr.text, /Lieu défini/);
});

test('switching language immediately answers in the new language', () => {
  // The confirmation has to use the language just chosen, not the previous one.
  const out = reply('set_language', {
    context: { language: 'en' },
    incoming: { location_id: 'algiers', language_code: 'fr', activity_profile: 'recreational', active: true },
  });
  assert.match(out.text, /français/i);
});

test('/settings shows location, language, level and delivery status', () => {
  const active = reply('settings');
  assert.match(active.text, /Algiers/);
  assert.match(active.text, /Recreational/);
  assert.match(active.text, /07:00/);

  const inactive = reply('settings', { context: { active: false } });
  assert.match(inactive.text, /off/);
});

test('/start welcomes a new user and re-activates a returning one', () => {
  const fresh = reply('start', { context: { location_id: null } });
  assert.match(fresh.text, /Welcome/);

  const returning = reply('start', { incoming: { location_id: 'oran', language_code: 'en', activity_profile: 'recreational', active: true } });
  assert.match(returning.text, /back on/);
  assert.match(returning.text, /\/report/);
});

test('unsubscribing says the settings are kept', () => {
  const out = reply('unsubscribe', { incoming: { location_id: 'algiers', language_code: 'en', activity_profile: 'recreational', active: false } });
  assert.match(out.text, /settings are kept/i);
  assert.match(out.text, /\/start/);
});

test('an unknown command lists what the bot understands', () => {
  const out = reply('unknown');
  assert.match(out.text, /\/report/);
});

test('replies are HTML-escaped so a crafted username cannot inject markup', () => {
  const out = reply('settings', { context: { location_id: null } });
  assert.ok(!/<(?!\/?(b|i|code|pre)\b)/.test(out.text), 'unexpected raw markup in reply');
});

// --- Build Report Reply ----------------------------------------------------

test('/report without a saved location asks for one instead of failing', () => {
  const [out] = runNode('Build Report Reply', {
    input: [{}],
    nodes: { 'Resolve Context': { chat_id: 555, language: 'en', location_id: null } },
  });
  assert.match(out.text, /Set a location first/);
});

test('/report passes the generated message straight through', () => {
  const [out] = runNode('Build Report Reply', {
    input: [{ message_html: '<b>Marine outlook — Oran</b>' }],
    nodes: { 'Resolve Context': { chat_id: 555, language: 'en', location_id: 'oran' } },
  });
  assert.equal(out.text, '<b>Marine outlook — Oran</b>');
});

test('/report says so plainly when the sub-workflow returned nothing', () => {
  const [out] = runNode('Build Report Reply', {
    input: [{}],
    nodes: { 'Resolve Context': { chat_id: 555, language: 'fr', location_id: 'oran' } },
  });
  assert.match(out.text, /indisponibles/);
  assert.ok(!/FAVORABLE/.test(out.text), 'must not imply conditions are fine');
});

// --- Prepare Report Request ------------------------------------------------

test('the report request carries the stored preferences, not the raw update', () => {
  const [out] = runNode('Prepare Report Request', {
    input: [{
      chat_id: 555, location_id: 'skikda', language: 'fr',
      activity_profile: 'experienced', action: 'report',
    }],
  });

  assert.deepEqual(out, {
    chat_id: 555,
    location_id: 'skikda',
    language: 'fr',
    activity_profile: 'experienced',
    request_type: 'on_demand',
  });
});
