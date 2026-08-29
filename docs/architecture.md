# Design decisions

A record of the choices that shaped this project, and what each one cost or
bought. Where a decision was reversed, the original is kept — the reasoning is
the useful part.

---

## 1. Deterministic logic decides; the LLM only writes

**Decision.** Every rating, flag and threshold comparison happens in plain
JavaScript. The model receives an assessment that is already final.

**Why.** An LLM asked to judge safety from raw numbers is inconsistent across
runs, cannot be unit-tested, and has no mechanism preventing it from being
cheerful about a gale. Thresholds in a config file can be reviewed by a sailor
who has never seen JavaScript.

**How it is enforced.** Not by prompt instruction. After the response is parsed,
every rating field is **overwritten** from the deterministic assessment:

```js
llm.sailing.rating = report.activities.sailing.rating;
```

A model that returns GOOD for a gale has its answer discarded and the override
logged. Instructions are still in the prompt, but only to stop the prose from
contradicting the rating it is printed beside.

---

## 2. Numeric traceability instead of trusting the prose

**Decision.** Every number appearing in model-written text is extracted and
matched against the set of real measurements, within a rounding tolerance.
Anything unmatched discards the whole response.

**Why.** Structured output guarantees valid JSON. It guarantees nothing about
whether "gusting to 45 knots" corresponds to reality. In a safety report, a
fabricated number is the worst possible failure and the hardest to notice.

**Cost.** False positives. A model writing "1–2 metres" when the forecast says
1.4 m fails on the "2". That is the right trade: rejection costs nothing,
because the deterministic report was rendered before the model was even called.

---

## 3. The fallback is a complete report, not an error message

**Decision.** `renderFallback()` produces the full report from templates —
same ratings, same numbers, same warnings, same disclaimer — just plainer
sentences. It is built *before* the LLM is called.

**Why.** It inverts the usual dependency. The LLM is a quality improvement, not
a dependency, so quota exhaustion, an API outage, a schema change or a failed
validation are all non-events. It also makes strict validation affordable: you
can only afford to reject freely when rejection costs nothing.

**Consequence.** Both paths must be held to the same standard. A test feeds the
project's own templates through the same forbidden-language validator applied to
the model — which is how it was discovered that the French rule `\bs[ûu]r\b`
matched the ordinary preposition **"sur"**, present in the disclaimer of every
French report. That single character would have silently disabled the LLM path
for French, permanently, with no error anywhere.

---

## 4. Report cache keyed by content, not by user

**Decision.** `marine_reports` is unique on
`(location_id, language_code, activity_profile, forecast_date)`. The broadcast
generates each distinct combination once and fans the finished message out.

**Why.** The obvious design — call the report workflow per subscriber — makes
LLM usage grow linearly with users and exhausts a free tier immediately. Two
subscribers in Algiers who both read English receive *identical* text; generating
it twice is pure waste.

**Result.** Six cities × two languages = at most 12 model calls per day,
whether there are five subscribers or five thousand. The same table doubles as
the audit trail and as the cache behind `/report`.

---

## 5. Code nodes are generated, not hand-written

**Decision.** Logic lives in `src/` as ES modules with tests. `npm run build`
strips the module syntax, concatenates in dependency order, appends the config
as frozen constants, syntax-checks the result, and injects it into the Code
nodes at an `// @@ENGINE@@` marker.

**Why.** n8n Code nodes cannot `import`. The alternatives were untestable logic
pasted into a JSON blob, or hand-maintained copies that drift from the source. A
stale copy of a safety threshold is exactly the kind of bug that never announces
itself.

**Bonus.** The test suite runs the *generated* node scripts against a stub of
the n8n runtime, so a wrong node name inside a `$('...')` reference fails a test
rather than an execution at 07:00.

**Cost.** Editing a Code node in the n8n UI is now pointless — changes are lost
on the next build. Every generated node says so in a header comment.

---

## 6. Units read from the response, never assumed

**Decision.** Every conversion reads `hourly_units` from the API response and
throws on an unrecognised unit.

**Why.** `ocean_current_velocity` comes back in **km/h**, not the m/s that
"velocity" suggests and that every rip-current reference uses. Assuming m/s puts
every current threshold out by a factor of 3.6 — and the numbers would still
look plausible, which is what makes it dangerous.

Throwing rather than passing the value through is deliberate: a failed report is
recoverable, a wrong safety number is not.

---

## 7. Bearings use a vector mean

**Decision.** All directions go through `atan2` of the mean sine and cosine.

**Why.** The arithmetic mean of 350° and 10° is 180° — due south, the exact
opposite of the true northerly mean.

**Bonus.** The length of the resultant vector falls out for free and measures
how steady the direction is, which for sailing matters nearly as much as the
speed.

---

## 8. Two rating-policy corrections found by running against live data

Both were invisible against hand-written fixtures and only appeared when the
engine was run over real forecasts for all six sites.

### 8a. Gust spikes

Median gust factor **3.8×** sustained wind, maximum **10.9×**, against a
real-world range of 1.3–2.0×. One site: 4.7 km/h sustained with a 51.1 km/h
gust in the same hour.

Rating a thirteen-hour day from its single worst hour gave sailing CAUTION or
AVOID 94% of the time. Ratings now use the gust held for two hours or more.

The peak is never discarded — it is shown, flagged, and still caps the day at
CAUTION. The rule is *"a spike cannot define the day"*, not *"ignore spikes"*.

### 8b. Wave period without wave height

Steepness is height over period, so period alone means nothing: a 0.3 m wave at
4 s is glassy. A flat 5 s comfort floor marked nearly every Mediterranean day as
choppy, because the local wind-sea normally runs 3–5 s.

Together: sailing went from GOOD 6% to GOOD 50% over the same samples, with no
safety limit loosened. Both were measurements being used in a way they do not
support.

**The general lesson.** A safety report that almost always says AVOID gets
ignored, and an ignored safety report is worse than none. Rating *distribution*
is a correctness property, not a UX nicety — which is why
`scripts/threshold-report.mjs` exists and warns when AVOID exceeds 60%.

---

## 9. A conservative ensemble, with the disagreement reported

**Decision.** Query four wave models and three atmospheric models, combine them
element-wise in whichever direction is conservative per variable, and tell the
user when they disagree.

**Why.** Measured on a calm day across all six sites: wave models disagreed by
0.33 m on average (0.62 m worst), wind models by 10.9 kt. The swimming CAUTION
band is 0.50 m wide; the sailing band is 5 kt. **The disagreement between
models was wider than the decisions it was feeding.** At Skikda the same hour
read 0.44–1.06 m depending on the model — and the default aggregate was the
most optimistic of the four.

A single figure quoted to two decimals was claiming precision the data did not
have.

**Direction of conservatism is per variable, and asserted in tests.** Highest
waves, strongest gusts, **shortest** period, **coldest** water. Taking the
maximum period would have turned a steep 4 s sea into a comfortable swell —
the one transposition here that would be actively dangerous rather than merely
wrong.

**Curated, not exhaustive.** `gfs_seamless` averaged 12.1 kt where the others
averaged 20–22 kt: at ~25 km it cannot resolve this coastline, so it is an
outlier, not a peer. `icon_seamless` returned values identical to `icon_eu` —
including both would have manufactured agreement.

**Two guards, opposite directions.** The conservative combination protects
against under-calling. `FORECAST_UNCERTAIN` protects against over-confidence:
past 0.4 m or 10 kt of spread, nothing may be rated GOOD, because at that point
even the pessimistic figure is unreliable.

**What it cost.** Pinning the wave models silently dropped sea temperature and
currents, which those models don't carry — capping swimming at CAUTION every
day for a self-inflicted missing-data reason. They now come from a separate
unpinned request merged by timestamp. A reminder that narrowing a data source
to improve one variable can quietly remove others.

### 9a. Two bugs the ensemble introduced, and how they surfaced

Neither was caught by 169 passing tests, because both concerned *scope* and
*semantics* rather than logic. Both appeared the moment `threshold-report.mjs`
was pointed at the production path — it had been measuring the single-model path
the bot no longer used, which is its own lesson: **a validation tool that does
not exercise the production path validates nothing.**

**Disagreement measured over the wrong hours.** `ensembleUncertainty` computed
spread across the whole three-day fetch, nights included, and compared it to a
threshold meant for one daytime window. Measured: 11–17 kt whole-fetch versus
0.4–8.4 kt per reported day. `FORECAST_UNCERTAIN` therefore fired on 18 of 18
reports and capped every activity at CAUTION. The function's own docstring said
"for the window being reported" — it was simply never passed a window. A comment
asserting an intent the code does not implement is worse than no comment.

**Categorical data combined as if ordinal.** `weather_code: 'max'` treats WMO
codes as a severity scale. They are labels: it ranks snow (71) above heavy rain
(65). Worse, `max` means any single model wins. `ukmo_seamless` produced 32 of
the 33 thunderstorm hours across all six sites — `icon_eu` produced none — so
one model's convective scheme flagged thunderstorms, and forced AVOID, on 12 of
18 site-days in settled weather. Now a majority vote: 1 of 18.

**The outvoted model is not discarded.** A minority thunderstorm forecast raises
`SEVERE_WEATHER_POSSIBLE` at caution severity, naming how many models saw it.
Outvoted is not the same as wrong, so it still bars GOOD — it just no longer
forces AVOID on one model's word. The first attempt at the vote broke ties
toward severity, which with three models disagreeing three ways handed every
split back to the storm and reproduced the original bug exactly; severe weather
now needs at least half the ensemble behind it.

**Net effect.** AVOID fell from 67–72% of samples to 6–22%. No threshold was
loosened. The conservatism moved to CAUTION, which is where a genuine trade-off
belongs, and AVOID went back to meaning something.

---

## 10. Telegram HTML rather than MarkdownV2

**Decision.** `parse_mode: HTML`, escaping only `&`, `<`, `>`.

**Why.** MarkdownV2 requires escaping 18 characters. An unescaped `.` inside
"1.5 m" makes Telegram reject the entire message with a 400 — meaning a report
would fail to send precisely when it contains the decimal values that matter.

---

## 11. Safety rules enforced in the database too

**Decision.** `marine_reports` carries a `CHECK` constraint rejecting any row
where `source_data_status = 'incomplete'` and any rating is not `AVOID`.

**Why.** Defence in depth. The application already guarantees this. The
constraint means a future refactor, a hand-run query, or a second client cannot
persist an optimistic rating built on absent data. Safety rules that live in
only one layer eventually get edited out of that layer.

---

## Rejected alternatives

| Considered | Why not |
|---|---|
| A local model (Ollama, llama.cpp) | Excluded by the spec, and it would put an inference server on the critical path of a 07:00 send for output that is pure presentation. |
| Anthropic / OpenAI paid APIs | No free tier, which was a hard requirement. |
| One monolithic workflow | `/report` and the broadcast need the same pipeline. Duplicating it guarantees divergence — and the divergent copy is the one with the stale thresholds. |
| n8n Data Tables instead of Postgres | No joins, no constraints, and the data would be trapped inside one n8n instance. The `CHECK` constraints above would not exist. |
| Supabase REST instead of the Postgres node | Would sidestep the node's query-parameter quirks, but ties the project to Supabase and loses portability to any Postgres. |
| Letting the LLM pick the best time window | It has the window ratings already; asking it to choose adds a judgement call to the one component not allowed to make judgement calls. `bestWindow()` does it in code. |
| Dropping anomalous gusts entirely | Would have produced the best-looking distribution and the worst bot. A forecast gust is a hazard signal; the fix was to stop one hour defining thirteen, not to look away. |
