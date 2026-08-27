import test from 'node:test';
import assert from 'node:assert/strict';

import { buildReport } from '../src/index.js';
import { validateLlmOutput } from '../src/llm-validate.js';
import { makeFixture, thresholds, algiers, DATE, NOON } from './helpers.js';

function reportIn(language) {
  const { forecast, marine } = makeFixture();
  return buildReport({ forecast, marine, location: algiers, thresholds, date: DATE, now: NOON, language });
}

function probe(r, reason) {
  return validateLlmOutput({
    raw: {
      location: r.location.name,
      forecast_date: r.forecast_date,
      window: r.headline_window.label,
      sailing: { rating: r.activities.sailing.rating, reason },
      fishing: {
        shore_rating: r.activities.fishing_shore.rating,
        shore_reason: 'ok',
        small_boat_rating: r.activities.fishing_small_boat.rating,
        small_boat_reason: 'ok',
      },
      swimming: { rating: r.activities.swimming.rating, reason: 'ok' },
      key_conditions: 'ok',
      warnings: [],
      disclaimer: 'ok',
    },
    report: r,
  });
}

test('French "sur" (preposition) is allowed; "sûr" (safe) is not', () => {
  const fr = reportIn('fr');

  const preposition = probe(fr, 'Vérifiez les conditions sur place avant de sortir.');
  assert.equal(preposition.ok, true, `the preposition "sur" must not be flagged: ${preposition.issues?.join('; ')}`);

  const claim = probe(fr, 'La navigation est sûre aujourd’hui.');
  assert.equal(claim.ok, false);
  assert.equal(claim.reason, 'forbidden_language');
});

test('other French safety claims are still caught', () => {
  const fr = reportIn('fr');
  for (const phrase of [
    'Vous pouvez nager sans danger.',
    'Sortie garantie sans problème.',
    'Les conditions sont parfaites.',
    'Il n’y a aucun risque aujourd’hui.',
    'Vous pouvez sortir en toute sécurité.',
  ]) {
    const verdict = probe(fr, phrase);
    assert.equal(verdict.ok, false, `should have rejected: ${phrase}`);
    assert.equal(verdict.reason, 'forbidden_language');
  }
});

test('English "safety" is allowed; "safe" as a claim is not', () => {
  const en = reportIn('en');

  const ok = probe(en, 'Check lifeguard flags and local safety guidance before entering the water.');
  assert.equal(ok.ok, true, `"safety" must not be flagged: ${ok.issues?.join('; ')}`);

  const bad = probe(en, 'It is safe to head out this morning.');
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'forbidden_language');
});

test('normal descriptive language passes in both languages', () => {
  const en = reportIn('en');
  assert.equal(probe(en, 'Conditions are generally suitable, with light wind and a low swell.').ok, true);

  const fr = reportIn('fr');
  const verdict = probe(fr, 'Conditions généralement favorables, vent faible et houle courte.');
  assert.equal(verdict.ok, true, verdict.issues?.join('; '));
});
