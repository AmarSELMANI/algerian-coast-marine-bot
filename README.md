# Algerian Coast Marine Weather Bot

[![Tests](https://github.com/AmarSELMANI/algerian-coast-marine-bot/actions/workflows/test.yml/badge.svg)](https://github.com/AmarSELMANI/algerian-coast-marine-bot/actions/workflows/test.yml)

**[Try the live demo](https://amarselmani.github.io/demos/marine-bot/)**: the same rating engine, running in your browser on a live forecast.

A Telegram bot that sends a daily marine outlook for six cities on the Algerian
Mediterranean coast at 07:00 `Africa/Algiers`, rating conditions for **sailing**,
**shore fishing**, **small-boat fishing** and **swimming**.

Built on [n8n](https://n8n.io), [Open-Meteo](https://open-meteo.com) and the
Google Gemini free tier.

![A report for Algiers, with the flags that lowered its ratings](docs/img/telegram-report.webp)

```
🌊 Marine outlook — Oran
📅 2026-08-27 | Forecast window: 06:00-19:00 (Algiers time)

⛵ Sailing: CAUTION 🟡
Gusts hold near 24 kt through the afternoon over 0.9 m waves at 4.8 s —
short, steep going for a small boat. The morning is calmer.
Better window: 06:00-11:00 (GOOD)

🎣 Fishing:
• Shore: GOOD 🟢 — operational comfort and safety only
• Small boat: AVOID 🔴 — operational safety only

🏊 Swimming: CAUTION 🟡
0.92 m of wave height with a 26.4°C sea; the chop is the limiting factor.

Key forecast: Wind 10 km/h (5.4 kt) W, gusts to 62.6 km/h (33.8 kt);
waves 0.92 m, period 4.8 s; swell 0.76 m; sea 26.4°C.

⚠️ strong wind, short, steep chop.
⚠️ Official marine warnings were NOT checked — no machine-readable feed
   exists for this coast. Check them yourself.

Forecast only — not an observed sea state. Verify official marine alerts,
harbour guidance, lifeguard flags and conditions at the launch or beach
before going out.
```

---

## The idea

Marine forecasts are easy to find and hard to read. "1.2 m at 4 s" and "1.2 m at
9 s" are the same number and completely different days on the water. This turns
the numbers into an answer, without pretending to more certainty than a forecast
can carry.

Two rules shape the whole design:

**Code decides, the model writes.** Every rating comes from plain JavaScript
over the forecast data. The LLM receives an assessment that is already final and
turns it into readable prose. It cannot change a rating — not because it is
asked not to, but because the ratings are overwritten from the deterministic
assessment after the response is parsed.

**Nothing positive is ever asserted on thin evidence.** Missing essential data
produces AVOID, not a guess. A warning source that could not be checked is
reported as unchecked, never as clear. The word "safe" is banned from the output
in every language, and there is a test that holds the project's own templates to
that same rule.

---

## Architecture

Three workflows plus a shared error handler, so each piece can be tested and
re-used on its own.

```mermaid
flowchart TB
    subgraph A["Workflow A — Command Router"]
        A1[Telegram Trigger] --> A2[Normalize + validate update]
        A2 --> A3[(Upsert subscriber)]
        A3 --> A4{Route command}
        A4 -->|/location /language /profile| A5[(Save setting)]
        A4 -->|/report| A6[Call Workflow B]
        A5 --> A7[Send reply]
        A6 --> A7
    end

    subgraph B["Workflow B — Generate Marine Report"]
        B1[Execute Workflow Trigger] --> B2[Resolve + validate location]
        B2 --> B3{Cached today?}
        B3 -->|hit| B9[Return report]
        B3 -->|miss| B4[Open-Meteo forecast]
        B3 -->|miss| B5[Open-Meteo marine]
        B4 --> B6[Merge]
        B5 --> B6
        B6 --> B7["Deterministic assessment<br/>metrics · flags · ratings"]
        B7 --> B8[Gemini: prose only]
        B8 --> B10["Validate · re-stamp ratings · render"]
        B10 --> B11[(Save report)]
        B11 --> B9
    end

    subgraph C["Workflow C — Daily Broadcast 07:00"]
        C1[Schedule Trigger] --> C2[(Distinct location+language+profile)]
        C2 --> C3[Generate each once via B]
        C3 --> C4[(Join subscribers to reports)]
        C4 --> C5[Batched Telegram send]
        C5 --> C6[(Log delivery)]
    end

    A6 -.-> B1
    C3 -.-> B1
```

### Why the broadcast generates per *location*, not per subscriber

The obvious design calls the report workflow once per subscriber. That makes LLM
usage grow linearly with users and exhausts a free tier almost immediately.

Instead the broadcast resolves the **distinct** `(location, language, profile)`
combinations that anyone is actually subscribed to, generates each once, caches
it in `marine_reports`, and fans the finished message out to every matching
subscriber. Six cities in two languages cost at most twelve model calls per day
whether there are five subscribers or five thousand.

---

## How a rating is produced

```
Open-Meteo forecast + marine
        ↓  aligned by timestamp, never by array index
Time windows        morning / midday / afternoon / full day, local hours
        ↓
Derived metrics     units from the response · vector-mean bearings · knots
        ↓
Safety flags        each with a severity and the values that caused it
        ↓
Activity ratings    thresholds by activity × experience level
        ↓  worst() — a flag can only ever make a rating worse
GOOD · CAUTION · AVOID
        ↓
Gemini writes the prose, and only the prose
        ↓
Validate → re-stamp ratings → render → Telegram
```

The invariant the whole thing rests on — *nothing is ever GOOD while a
high-risk flag affects it* — is one function, `worst()`, and is asserted across
a 224-combination sweep in the test suite.

### The four gates on the model's output

| Gate | Rejects |
|---|---|
| Envelope | refusals, truncation, empty responses |
| Schema | missing fields, a rating outside the three allowed values |
| **Numeric traceability** | any number in the prose that matches no real measurement |
| Language | "safe", "perfect", "guaranteed" and their French equivalents |

Failing any gate costs nothing: the deterministic report was rendered *before*
the model was called, and is sent instead. The fallback is a complete report,
not an apology — same ratings, same numbers, same warnings, plainer sentences.

---

## What the data actually looked like

Findings from running the engine against live forecasts for all six sites. None
of them showed up against hand-made fixtures.

**One model's number is not the answer.** Asked the same hour at the same
point, the four available wave models disagreed by **0.33 m on average and
0.62 m at worst** — against a swimming CAUTION band that is 0.50 m wide. The
wind models were worse: **10.9 kt mean spread** against a 5 kt sailing band. At
Skikda the wave forecast spanned 0.44–1.06 m, which is GOOD to nearly AVOID
depending purely on which model you ask — and the default aggregate turned out
to be the most optimistic of the four.

So the bot queries several models and combines them element-wise in whichever
direction is conservative for each variable: highest waves, shortest period,
coldest water, strongest gusts. When they disagree beyond a threshold it says
so and holds the rating at CAUTION:

> ℹ️ 4 forecast models disagree today (waves: 0.42–0.8 m; gusts: 18.1–24.5 kt).
> The rating uses the most pessimistic and is held at CAUTION or worse.

The ensembles are curated, not "everything available". `gfs_seamless` averaged
12.1 kt where the others averaged 20–22 kt — at ~25 km it cannot resolve this
coastline, so it is an outlier rather than a peer. `icon_seamless` returned
values identical to `icon_eu`; counting one model twice would manufacture
agreement that isn't there.

**Combining several models introduced two failures of its own**, and both stayed
invisible until the threshold sweep was pointed at the production path rather
than the single-model one it had been measuring:

*Disagreement was measured over the wrong hours.* The spread was computed across
the entire three-day fetch, nights included, then compared against a threshold
meant for one daytime window. That reads 11–17 kt where the real per-day figure
is 0.4–8.4 kt, so the uncertainty flag fired on **every single report**, capping
every activity at CAUTION. A flag that always fires carries no information.

*Weather codes were combined by taking the maximum.* WMO codes are labels that
happen to be numbers, so `max` ranks snow (71) above heavy rain (65) — and, more
seriously, lets one model outvote the rest. Across all six sites `ukmo_seamless`
produced **32 of the 33** forecast thunderstorm hours while `icon_eu` produced
none. That flagged thunderstorms on 12 of 18 site-days in settled late-August
weather. A majority vote gives 1 of 18. The dissenting model isn't discarded —
it raises a caution naming it, which still bars a GOOD rating:

> ⚠️ thunderstorms possible — 1 of 3 forecast models shows thunderstorms in this
> window; the others do not.

Together those two bugs had the bot rating **AVOID on 67–72% of samples**. After
the fix: sailing GOOD 6% / CAUTION 89% / AVOID 6%. The conservatism is now
carried by CAUTION, where it belongs, rather than by an AVOID nobody would read
twice.

Two further findings:

**Gust spikes are endemic.** The median gust factor across 18 samples was
**3.8×** the sustained wind, with a maximum of **10.9×** — one site reported
4.7 km/h sustained with a 51.1 km/h gust in the same hour. Real gust factors run
1.3–2.0×. Rating a thirteen-hour day from its single worst hour is neither
accurate nor useful, so ratings use the gust level actually held for two hours
or more. The peak is never hidden: it is shown in the report, it raises a flag,
and it still caps the day at CAUTION, so a spiky day can never read GOOD.

**Wave period means nothing on its own.** Steepness is height over period. A 5 s
comfort floor applied without regard to height marked a glassy 0.3 m day as
choppy — and because the Mediterranean wind-sea normally runs 3–5 s, it did so
almost every day.

Both of these moved sailing from GOOD 6% / AVOID 22% to GOOD 50% / AVOID 17% on
the single-model path where they were found. That matters: **a report that never
says yes gets ignored, which is a safety failure of its own** — which is exactly
why `threshold-report.mjs` warns above 60% AVOID, and exactly how the two
ensemble bugs above were caught.

Re-run any of this yourself:

```bash
node scripts/model-spread.mjs      # how far the wave models disagree, per site
node scripts/wind-spread.mjs       # same for wind
npm run thresholds                 # rating distribution across all six sites
npm run verify                     # score the forecast against measured METAR
```

`npm run verify` is the only one of these that checks against something
measured rather than against another model — see
**[docs/verification.md](docs/verification.md)** for what it does and does not
establish.

---

## Repository layout

| Path | What it is |
|---|---|
| `src/` | The engine. Plain ES modules, no n8n dependency, fully unit-tested. |
| `config/` | Locations, thresholds, runtime settings, all user-facing text. Editable without touching code. |
| `workflows/` | Reviewable workflow source, with an `// @@ENGINE@@` marker where the engine goes. |
| `workflows/dist/` | Built, importable workflow JSON. **Import these.** |
| `build/` | Inlines `src/` + `config/` into the Code nodes. |
| `sql/` | Schema and a readable copy of every query the workflows run. |
| `scripts/` | Coordinate check, fixture recorder, local report preview, threshold analysis, push, sanitize. |
| `tests/` | 183 tests over the engine, the generated Code nodes, and workflow structure. |
| `data/` | Accumulated forecast-vs-observation log. Evidence, not config. |
| `docs/` | Setup, threshold rationale, architecture notes, verification results. |

### Why the Code nodes are generated

n8n Code nodes cannot `import`, so logic has to live inside each node as one
blob. Maintaining those copies by hand guarantees they drift from whatever is
under test, and a stale copy of a safety threshold is exactly the kind of bug
that never announces itself. So `npm run build` inlines the tested modules into
the nodes, syntax-checks the result, and writes `workflows/dist/`. The test
suite then runs the *generated* node scripts against a stub of the n8n runtime.

---

## Getting started

```bash
npm test                              # 183 tests, no network, no credentials
node scripts/preview-report.mjs       # render a real report in your terminal
node scripts/preview-report.mjs --live oran --lang fr
node scripts/threshold-report.mjs     # rating distribution across all six sites
npm run build                         # produce workflows/dist/
```

Full deployment — Supabase, the Telegram bot, the Gemini key, importing and
activating the workflows — is in **[docs/setup.md](docs/setup.md)**.

---

## Honest limitations

- **Coastal resolution is poor.** The marine model runs at roughly 5–8 km and
  Open-Meteo warns explicitly that accuracy near shore is limited. A sheltered
  harbour can differ sharply from an open beach a few kilometres away.
- **The six coordinates are desk estimates.** Each is placed 3–6 km offshore and
  verified to return real sea-state data, but they have not been reviewed by
  anyone who sails there. `config/locations.json` records the exposure sector
  for each so this can be corrected properly.
- **The thresholds are starting assumptions.** They are derived from Beaufort
  and Douglas conventions and common recreational practice, not from local
  observation. They are versioned, and every stored report records the version
  that produced it, so a rating can always be traced back — but they need tuning
  against reality and against local sailors before anyone leans on them.
- **No official warnings.** Algeria's ONM publishes bulletins with no
  machine-readable feed, and WMO CAP coverage for Algeria could not be
  confirmed. Every report says so rather than implying an all-clear. The
  integration point is ready for the day a feed exists.
- **The wind is verified against measurements; the sea is not.** Forecast wind
  scores a 2.5 kt mean absolute error against Algerian coastal METAR
  observations, and the forecast's gustiness does *not* verify — reportable
  gusts were confirmed 6% of the time. Wave height, period, swell, currents and
  sea temperature have no public observation on this coast and remain entirely
  unchecked, while driving the swimming rating outright. See
  **[docs/verification.md](docs/verification.md)**.
- **One verification run is a snapshot, taken in settled weather.** The spec
  calls for weeks of comparison before anyone uses this for boating decisions.
  `npm run verify` appends to a log so that can accumulate; it holds two days so far.

**This is a forecast tool, not a safety authority.** It does not replace
official marine warnings, harbour guidance, lifeguard flags, or your own
judgement at the water's edge.

---

## What I would do next

1. Compare a month of reports against observed conditions and reputable
   forecasts, then tune the thresholds on evidence rather than convention.
2. Get the six coordinates and exposure sectors reviewed by people who sail
   these bays.
3. Feedback buttons — "matched conditions" / "too optimistic" / "too
   conservative" — recorded against the threshold version that produced the
   rating, which the schema already supports.
4. Per-beach and per-marina points instead of one point per city.
5. Arabic and Darija, once a native speaker has reviewed the safety wording.

## Licence

MIT — see [LICENSE](LICENSE).

Weather and marine data from [Open-Meteo](https://open-meteo.com) (CC BY 4.0).
