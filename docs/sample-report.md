# Sample output

Real output from recorded Open-Meteo data for Algiers, 2026-08-27. Reproduce
with `node scripts/preview-report.mjs`.

Both messages below are the **deterministic fallback** — rendered with no LLM
involved at all. That is deliberate: it shows the floor of what the system
produces when Gemini is unavailable, out of quota, or has its output rejected by
validation. The LLM path replaces only the reason sentences; every rating,
number and warning is identical.

---

## The underlying assessment

```
ASSESSMENT  Algiers  2026-08-27  profile=recreational
  sailing              CAUTION   better: 06:00-11:00
      · Gusts hold at 23.7 kt or above, past the 22 kt caution threshold (peak 27.6 kt).
  fishing_shore        CAUTION   better: 06:00-11:00
      · maximum gust 23.7 kt is above the GOOD limit of 22 kt
  fishing_small_boat   AVOID     better: 11:00-15:00
      · maximum gust 23.7 kt exceeds the AVOID limit of 22 kt
  swimming             CAUTION   better: 06:00-11:00
      · maximum wave height 0.54 m is above the GOOD limit of 0.5 m

FLAGS
  [caution  ] HIGH_WIND      Gusts hold at 23.7 kt or above, past the 22 kt caution threshold (peak 27.6 kt).
  [caution  ] GUST_SPIKE     Gusts peak at 27.6 kt for about 1 h (10.9x the sustained wind of 2.8 kt),
                             while holding near 23.7 kt for longer. Treat the peak as real and plan around it.
  [info     ] OFFICIAL_ALERTS_NOT_CHECKED

WINDOWS
  morning    06:00-11:00  gust  20.0 kt  wave 0.46 m  period 5.2 s  | sail GOOD,    swim GOOD
  midday     11:00-15:00  gust  15.3 kt  wave 0.50 m  period 5.1 s  | sail GOOD,    swim GOOD
  afternoon  15:00-19:00  gust  27.6 kt  wave 0.54 m  period 5.2 s  | sail CAUTION, swim CAUTION
  day        06:00-19:00  gust  27.6 kt  wave 0.54 m  period 5.2 s  | sail CAUTION, swim CAUTION
```

Note what the window breakdown makes possible. The day as a whole is CAUTION
because of a late-afternoon gust, but the morning is genuinely GOOD — so the
report leads with the rating *and* points at the better window, instead of
flattening the day into a single unhelpful verdict.

---

## English

```
🌊 Marine outlook — Algiers
📅 2026-08-27 | Forecast window: 06:00-19:00 (Algiers time)

⛵ Sailing: CAUTION 🟡
Workable for experienced users, but there are real trade-offs. (strong wind, brief gust spike)
Better window: 06:00-11:00 (GOOD)

🎣 Fishing:
• Shore: CAUTION 🟡 — operational comfort and safety only
Workable for experienced users, but there are real trade-offs. (strong wind, brief gust spike)
• Small boat: AVOID 🔴 — operational safety only
Conditions exceed the limits set for this activity. (strong wind, brief gust spike)

🏊 Swimming: CAUTION 🟡
Workable for experienced users, but there are real trade-offs. (strong wind, brief gust spike)

Key forecast: Wind 5.3 km/h (2.8 kt) NNW, gusts to 51.1 km/h (27.6 kt);
waves 0.54 m, period 5.2 s; swell 0.44 m; sea 27.9°C.

⚠️ strong wind, brief gust spike.
⚠️ Official marine warnings were NOT checked — no machine-readable feed exists
   for this coast. Check them yourself.
ℹ️ The peak gust is a brief one-hour spike far above the sustained wind, which
   can be a forecast-model artefact. The rating still assumes it happens —
   check a second source before deciding.

Forecast only — not an observed sea state. Verify official marine alerts,
harbour guidance, lifeguard flags and conditions at the launch or beach before
going out.
```

## French

```
🌊 Conditions marines — Alger
📅 2026-08-27 | Fenêtre de prévision: 06:00-19:00 (heure d'Alger)

⛵ Voile: PRUDENCE 🟡
Praticable pour les pratiquants expérimentés, mais avec de vraies contreparties.
(vent fort, pic de rafale bref)
Meilleure fenêtre: 06:00-11:00 (FAVORABLE)

🎣 Pêche:
• Du bord: PRUDENCE 🟡 — confort et sécurité d'exercice uniquement
Praticable pour les pratiquants expérimentés, mais avec de vraies contreparties.
(vent fort, pic de rafale bref)
• Petit bateau: À ÉVITER 🔴 — sécurité d'exercice uniquement
Les conditions dépassent les limites fixées pour cette activité.
(vent fort, pic de rafale bref)

🏊 Baignade: PRUDENCE 🟡
Praticable pour les pratiquants expérimentés, mais avec de vraies contreparties.
(vent fort, pic de rafale bref)

Prévisions clés: Vent 5.3 km/h (2.8 nd) NNW, rafales jusqu'à 51.1 km/h (27.6 nd) ;
vagues 0.54 m, période 5.2 s ; houle 0.44 m ; mer 27.9°C.

⚠️ vent fort, pic de rafale bref.
⚠️ Les avis maritimes officiels n'ont PAS été vérifiés — aucun flux exploitable
   n'existe pour cette côte. Vérifiez-les vous-même.
ℹ️ La rafale maximale est un pic bref d'une heure, très supérieur au vent moyen :
   cela peut être un artefact du modèle. L'évaluation en tient tout de même
   compte — vérifiez une seconde source avant de décider.

Prévision seulement — il ne s'agit pas d'un état de la mer observé. Vérifiez les
avis maritimes officiels, les consignes du port, les drapeaux de sécurité et les
conditions sur place avant de sortir.
```

Ratings are translated (`GOOD` → `FAVORABLE`, `AVOID` → `À ÉVITER`) rather than
left in English, and a test asserts no English label or untranslated rating word
survives into the French output.

---

## Failure output

When both forecast APIs are unreachable, no rating is produced and no stale data
is reused:

```
🌊 Marine outlook — Algiers

⚠️ Forecast data is unavailable right now, so I can't give you a reliable
   outlook. Please try again shortly and check official sources before going out.

Forecast only — not an observed sea state. Verify official marine alerts,
harbour guidance, lifeguard flags and conditions at the launch or beach before
going out.
```

When essential marine data is missing but the atmospheric forecast is present,
the report is produced with every activity rated AVOID and the limitation stated
outright — never a positive rating on partial evidence.
