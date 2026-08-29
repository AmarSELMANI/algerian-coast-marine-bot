# Verification against measured conditions

Everything else in this repository compares models against models. That catches
disagreement between them. It cannot catch the case where all of them are wrong
together, and it says nothing about whether the numbers driving the ratings
resemble reality.

This is the part that checks against something measured.

```bash
node scripts/verify-against-observations.mjs          # score the last 2 days
node scripts/verify-against-observations.mjs --csv    # and append to the log
```

---

## Method

Algerian coastal airports publish METAR hourly — observed wind speed, direction,
gusts and temperature — free and without a key, via `aviationweather.gov`.
Open-Meteo serves `past_days`, so the model's own view of those same hours can be
pulled back and scored against what was actually recorded. That gives real
verification immediately rather than after a month of collecting.

**The comparison runs at the airport's own coordinates, not at the bot's
offshore points.** This matters. Comparing an offshore forecast against a land
station measures the land–sea difference, which is real but is not an error, and
would swamp everything else. Running the model where the observation actually is
isolates the question being asked: do this pipeline's numbers correspond to
measured reality?

Stations further than 80 km from the site, or above 200 m elevation, are not
scored. A reading from the wrong side of a mountain is not a verification.

| Site | Station | Distance | Elevation |
|---|---|---|---|
| Algiers | DAAG Algiers Intl | 18 km | 18 m |
| Oran | DAOO Oran/Es-Sénia | 15 km | 87 m |
| Bejaia | DAAE Béjaïa | 9 km | 1 m |
| Annaba | DABB Annaba/Bitat | 16 km | 3 m |
| Mostaganem | DAOL Oran/Benbella | 74 km | 103 m |
| **Skikda** | *nearest is 81 km* | — | **not scored** |

Skikda has no usable station. Its ratings are unverified by this method, and
that is stated rather than papered over.

---

### One observation per hour

Airports issue a routine METAR each hour, plus a **SPECI** whenever conditions
change sharply. Counting both would not merely double-count — it would
double-count *exactly the volatile hours*, weighting the sample toward
changeable weather.

The first version of this script did that, scoring 130 observations across 82
hours. Only the report closest to the top of the hour is kept now, which is also
the instant Open-Meteo's hourly value represents. The corrected numbers below
barely moved, which says the bias was not distorting the conclusions — but that
was luck, not method.

---

## Results — first run, 82 paired hours

### Wind speed

| | |
|---|---|
| Mean bias | **−1.5 kt** (the forecast reads slightly low) |
| Mean absolute error | **2.5 kt** |
| Median absolute error | 2.2 kt |
| Worst single hour | 10.1 kt |

Per site:

```
algiers      n= 17   bias -1.7 kt   MAE 2.2 kt
oran         n= 17   bias -2.8 kt   MAE 2.8 kt
bejaia       n= 16   bias +0.4 kt   MAE 1.6 kt
annaba       n= 17   bias -1.7 kt   MAE 3.4 kt
mostaganem   n= 15   bias -1.5 kt   MAE 2.5 kt
```

**Read this as encouraging but not conclusive.** A 2.5 kt mean error against a
5 kt sailing rating band means roughly half a band of noise — acceptable, and
the errors are consistent across sites, which argues against a broken
coordinate or a unit mistake anywhere in the chain. The negative bias is
expected: these are land stations, and the bot's points are offshore where wind
is stronger.

### Gusts — the one clear negative finding

The forecast's gustiness does not verify.

```
Hours where the forecast gust exceeded the forecast mean by 10+ kt
— large enough that a station would have recorded a real one:

    forecast said so     17 of 82 hours
    station recorded      1
    confirmation rate    6%
```

The 10 kt filter matters: METAR only records a gust once it exceeds the mean by
roughly that much, so counting every "forecast gusty, nothing observed" hour
would mostly be counting gusts too small to register, which would prove nothing.
Restricting to gusts large enough to be recorded makes it a fair test.

Some of the gap is genuine — airports sit in flat, sheltered terrain and the bot
forecasts open water. But a 6% confirmation rate is the strongest evidence
available that **the gust field runs high on this coast**, and gusts drive most
of the ratings.

This independently confirms a decision made earlier on different grounds: the
median forecast gust factor is 2.3–2.5× sustained wind where real-world factors
run 1.3–2.0×, which is why ratings use the gust **held for two hours or more**
rather than the hourly peak (`docs/architecture.md`, decision 8a). Two separate
lines of evidence now point the same way.

**No threshold has been loosened on the strength of this.** Two days of data
from five land stations is not grounds for relaxing a safety limit. The
finding is recorded, the conservative treatment stays, and the log accumulates.

### Direction

Mean absolute error **46°**, median 39°, worst 177°, over 68 hours with wind
above 3 kt. That is poor in isolation, though direction is inherently noisy in
light wind and most of this period was light. The useful signal is negative: a
gross coordinate or projection error would appear as a large *consistent*
offset, and this is scatter, not offset.

Wind direction steadiness feeds the sailing assessment, so this is worth
watching as the log grows.

---

## What this does not establish

**Nothing about the sea.** Wave height, wave period, swell, currents and
sea-surface temperature are unverified and cannot be verified by this method —
no public observation exists for them on this coast. They drive the swimming
rating outright and half the small-boat rating.

That is the largest remaining gap in the project, and it is not closeable with
the sources currently available. Candidates if it ever becomes a priority:
Copernicus Marine in-situ products, or a moored buoy if one is ever deployed and
published.

**Nothing about the offshore points themselves.** A bias measured at an airport
does not transfer unchanged to a point 5 km out to sea.

**Nothing about the thresholds.** Verification asks whether the forecast is
right. Whether 22 kt is the correct limit for a recreational sailor off Algiers
is a different question, answerable only by local experience.

---

## Keeping it honest over time

One run is a snapshot. `--csv` appends every scored hour to
`data/verification-log.csv` with the run timestamp, so skill can be tracked as
the sample grows and across different weather regimes — this period was light
and settled, which is the easy case.

Run it daily. A month of it is worth more than any amount of further reasoning
about whether the numbers are plausible.
