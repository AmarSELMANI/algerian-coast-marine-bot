# Thresholds — what they are and why

> **These are starting assumptions, not maritime safety rules.** They are
> derived from Beaufort force and Douglas sea-state conventions plus common
> recreational practice. They have **not** been validated against observed
> conditions on this coast, and no local sailor has reviewed them yet. Treat
> every number below as a hypothesis with a rationale attached.

All values live in [`config/thresholds.v1.json`](../config/thresholds.v1.json)
and are editable without touching code. The file carries a `version`, and every
stored report records the version that produced it — so any rating can be traced
back to the exact table that produced it, even after the table changes.

---

## How a rating is reached

1. Each **criterion** (gust, wave height, period, current, sea temperature, rain
   probability) is rated GOOD / CAUTION / AVOID against the table for that
   activity and experience level.
2. Separately, **flags** are raised, each with a severity and the values that
   caused it.
3. The activity's rating is the **worst** of: its criteria, the ceiling imposed
   by any flag affecting it, and any cap from degraded data.

A flag can only ever make a rating worse. `worst()` is the only function that
combines ratings anywhere in the codebase, which is what makes the invariant —
*never GOOD while a high-risk flag applies* — checkable rather than hoped for.

---

## Wind

| Profile | GOOD up to | AVOID above |
|---|---|---|
| Beginner | 15 kt gust | 21 kt (F6) |
| Recreational | 22 kt gust | 27 kt (F7) |
| Experienced | 25 kt gust | 33 kt (F8) |

Force 7 is where a recreational skipper in an unknown boat, from an unknown
harbour, on an unknown route should not be encouraged out. Because boat type and
skill are unknown, the recreational profile is the default and the ratings lean
conservative.

**Light wind is not a hazard.** Below 5 kt mean, sailing still rates GOOD with an
informational note that it will likely be motoring. Rating a calm day as
"caution" would be nonsense and would erode trust in the ratings that matter.

### Which gust number drives the rating

Ratings use the gust level **actually held for two hours or more**, not the
single worst hour. This is a real, measured correction rather than a
convenience:

> Across 18 samples over all six sites (2026-08-27), the median gust factor —
> peak gust ÷ sustained wind in the same hour — was **3.8×**, with a maximum of
> **10.9×**. One site reported 4.7 km/h sustained alongside a 51.1 km/h gust.
> Real-world gust factors run 1.3–2.0×, up to about 3× in convective conditions.

Rating a thirteen-hour day from one anomalous hour produced CAUTION or AVOID for
sailing in 94% of samples. The peak is nevertheless **never hidden**:

- it is the number shown in the report's "Key forecast" line;
- it raises the `GUST_SPIKE` flag, which explains the spike in plain language;
- when it exceeds the caution threshold that flag carries `caution` severity,
  which caps every affected activity at CAUTION.

So a spiky day can never be rated GOOD. Set `gust_policy.rating_basis` to
`"peak"` to revert to worst-hour rating.

---

## Waves

| Activity | Profile | GOOD up to | AVOID above |
|---|---|---|---|
| Sailing | Recreational | 1.0 m | 1.5 m |
| Shore fishing | Recreational | 0.8 m | 1.5 m |
| Small boat | Recreational | 0.7 m | 1.2 m |
| Swimming | Recreational | 0.5 m | 1.0 m |

Shore fishing tolerates more wind than the others — you are standing on land —
but its AVOID wave threshold is deliberately strict. Rocks and breakwaters in
1.5 m of swell are where people are swept off, and that risk does not scale
with comfort.

Small-boat fishing is stricter than sailing on every axis. A small open boat with
a single outboard has less freeboard, less recovery margin, and no rig to steady
it. A test asserts small-boat fishing is never rated better than sailing in the
same conditions.

### Wave period, and why it needs a height floor

Steepness is height over period: 1.2 m at 4 s and 1.2 m at 9 s are the same
number and completely different seas. A short period alone, though, means
nothing — a 0.3 m wave at 4 s is glassy.

The first version applied a 5 s comfort floor regardless of height. Because the
Mediterranean wind-sea normally runs 3–5 s, that flagged almost every day as
choppy. The period criterion now applies only above a wave-height floor
(`applies_above_wave_m`, 0.5 m for most profiles).

The `SHORT_PERIOD_CHOP` flag couples the two directly: **caution** at ≥0.8 m
with period <5 s, **high risk** at ≥1.5 m with period <5 s.

### What these two corrections were worth

Same 18 samples, before and after:

| Activity | Before | After |
|---|---|---|
| Sailing | GOOD 6% · CAUTION 72% · AVOID 22% | GOOD 50% · CAUTION 33% · AVOID 17% |
| Shore fishing | GOOD 67% · CAUTION 22% · AVOID 11% | GOOD 67% · CAUTION 33% · AVOID 0% |
| Small boat | GOOD 0% · CAUTION 78% · AVOID 22% | GOOD 17% · CAUTION 61% · AVOID 22% |

Neither change loosened a safety limit; both corrected a measurement being used
in a way it does not support. The distribution matters in its own right: **a
report that never says yes gets ignored, and an ignored safety report is worse
than none.**

Reproduce with `node scripts/threshold-report.mjs`.

---

## Sea temperature — swimming only

| | GOOD | CAUTION | AVOID |
|---|---|---|---|
| Recreational | ≥22 °C | 18–22 °C | <18 °C |

Below roughly 15 °C, cold-shock response is a documented drowning mechanism;
18 °C is a conservative margin above that for unsupervised recreational
swimmers. Between 18 and 22 °C swimming is entirely normal for an acclimatised
local — hence CAUTION, not AVOID.

Sea temperature affects **swimming only**. A sailor in 17 °C water is a
different risk calculation, covered by wind and waves.

If sea-surface temperature is missing, swimming is capped at CAUTION rather than
failing the whole report — you cannot confirm comfort you have no data for.

---

## Currents

Caution above 0.5 m/s, high risk above 0.75 m/s, affecting swimming and
small-boat fishing.

0.5 m/s (about 1 kt) is roughly the speed at which an average swimmer can no
longer make headway against the flow. These values are conservative because the
model reports open-water surface current and **cannot see rip currents at all** —
which are the actual danger at Mediterranean beaches. Reports say as much.

> Note: Open-Meteo returns `ocean_current_velocity` in **km/h**, not m/s. The
> code reads the unit from the response rather than assuming; assuming would put
> every current threshold out by a factor of 3.6.

---

## Weather codes

| WMO codes | Flag | Severity |
|---|---|---|
| 95, 96, 99 | `THUNDERSTORM_OR_SEVERE_WEATHER` | high risk — AVOID everywhere |
| 65, 67, 75, 82, 86 | `HEAVY_PRECIPITATION` | caution |

Thunderstorms are the one purely atmospheric condition that overrides a calm
sea. Squalls arrive faster than a small boat can return, and open water is the
worst place to be caught.

---

## Data quality

**Essential** — missing any of these forces AVOID for everything:
`wind_speed_10m`, `wind_gusts_10m`, `wave_height`, `wave_period`.

**Degrading** — narrows what can be claimed, without invalidating the report:
`sea_surface_temperature` (caps swimming at CAUTION),
`ocean_current_velocity` (caps swimming and small-boat fishing at CAUTION).

Currents and sea temperature are deliberately *not* essential. Coastal marine
models return them inconsistently, and treating them as essential would produce a
permanent, useless AVOID — which teaches users to ignore the bot on exactly the
days it might matter.

This rule is also enforced in the database: a `CHECK` constraint on
`marine_reports` rejects any row with `source_data_status = 'incomplete'` that
is not AVOID across the board. A future bug in the workflow cannot store an
optimistic rating built on absent data.

---

## Tuning

1. Edit `config/thresholds.v1.json`.
2. `npm test` — the invariants must still hold.
3. `node scripts/preview-report.mjs` — read the resulting report.
4. `node scripts/threshold-report.mjs` — check the distribution across all six
   sites, not just the one you were looking at.
5. Bump `version` and record what changed and why, below.

Because the version is stored on every report, a later analysis can compare
ratings against outcomes per threshold version — which is what turns these
assumptions into evidence.

### What still needs doing

- Compare a month of reports against observed conditions and reputable
  forecasts.
- Have the numbers reviewed by people who actually sail these bays. Local
  knowledge about Bejaia's shelter behind Cap Carbon, or how the Gulf of Arzew
  behaves in a NW swell, is worth more than any convention table.
- Consider seasonal variation: the same 1 m sea is a different proposition in
  August and February.
- Split by beach and marina rather than one point per city.

## Change log

| Version | Date | Change |
|---|---|---|
| 1.0.0 | 2026-08-27 | Initial table. Gust ratings on a 2-hour sustained basis; wave period gated on a height floor — both after measuring live forecast data across all six sites. |
