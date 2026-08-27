# Algerian Coast Sailing & Marine Conditions Telegram Bot

## Project Overview

Build an automated Telegram bot that delivers **daily marine-weather reports** for the Algerian Mediterranean coast. The bot must interpret forecast data accurately for **sailing, fishing, and swimming** and communicate practical, safety-conscious guidance in human-friendly language.

## Product Principles

- **Accuracy before simplicity**: preserve the source data, use transparent rules, and distinguish forecast uncertainty from observations.
- **Safety first**: never claim conditions are safe; use conservative language such as “generally suitable,” “use caution,” or “avoid.” Include a clear disclaimer that users must check official marine warnings and local conditions.
- **One intelligent free LLM**: use one cloud LLM with a genuinely usable free tier. Do **not** use local models, Ollama, or self-hosted inference.
- **LLM explains; deterministic logic decides**: use code to calculate metrics, hard safety flags, and preliminary activity classifications. Let the LLM synthesize the result, explain trade-offs, and write a clear report. This reduces hallucination and makes results more consistent.
- **Evidence in every report**: state the important underlying values, such as wind, gusts if available, wave height, swell, wave period, sea temperature, and time window.

---

## Primary Goal

Every day, at 07:00 in `Africa/Algiers`, send each subscribed Telegram user a report for their selected Algerian coastal location answering:

1. Is it suitable for sailing?
2. Is it suitable for fishing?
3. Is it suitable for swimming?
4. What are the important risks, best time windows, and practical recommendations?

The same analysis should also be available on demand through `/report`.

---

## Scope

### Target Coastal Locations

Start with fixed coastal-city/nearshore coordinates. Coordinates should be offshore enough to represent sea conditions, not a point inside the city or harbor. Make them configurable in one database/configuration node.

```json
[
  {"id":"algiers","name":"Algiers","latitude":36.7525,"longitude":3.0420},
  {"id":"oran","name":"Oran","latitude":35.6970,"longitude":-0.6300},
  {"id":"bejaia","name":"Bejaia","latitude":36.7525,"longitude":5.0500},
  {"id":"annaba","name":"Annaba","latitude":36.9000,"longitude":7.7667},
  {"id":"skikda","name":"Skikda","latitude":36.8700,"longitude":6.9100},
  {"id":"mostaganem","name":"Mostaganem","latitude":35.9300,"longitude":0.0900}
]
```

Before production, review each coordinate against the exact beach, marina, bay, and exposure. A sheltered harbor can differ substantially from an open beach a few kilometers away.

### User Commands

- `/start` — Register the subscriber and show location/language setup.
- `/location` — Display supported cities and save the user’s selected location.
- `/report` — Generate an immediate report for the user’s saved location.
- `/language` — Choose English, French, Arabic, or Darija-style Arabic if supported by the selected LLM.
- `/settings` — Show current location, language, and subscription status.
- `/unsubscribe` — Disable scheduled daily messages without deleting the account.

---

## Data Sources

### 1. Open-Meteo Forecast API

Use the regular forecast endpoint for atmospheric data such as temperature, precipitation, weather code, wind speed/direction, and wind gusts.

Endpoint:

```text
https://api.open-meteo.com/v1/forecast
```

Request fields should include, at minimum:

```text
latitude={{latitude}}
longitude={{longitude}}
timezone=Africa%2FAlgiers
forecast_days=3
hourly=temperature_2m,precipitation_probability,precipitation,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m
```

### 2. Open-Meteo Marine API

Use the marine endpoint for sea-state data.

Endpoint:

```text
https://marine-api.open-meteo.com/v1/marine
```

Request fields should include, at minimum:

```text
latitude={{latitude}}
longitude={{longitude}}
timezone=Africa%2FAlgiers
forecast_days=3
hourly=wave_height,wave_direction,wave_period,wind_wave_height,wind_wave_direction,wind_wave_period,swell_wave_height,swell_wave_direction,swell_wave_period,sea_surface_temperature,ocean_current_velocity,ocean_current_direction
```

### 3. Official Warning Source

Add an official meteorological/marine-warning source if it offers a machine-readable feed. If no reliable API/feed is available, do not invent warnings. The report must explicitly say whether official alerts were successfully checked.

### Data Quality Rules

- Store the raw API response or selected hourly rows for auditability.
- Validate that all required metrics exist and have plausible units/ranges.
- Mark data as `incomplete` if essential fields are missing.
- If data are incomplete, do not produce a positive activity rating; send a limited report telling users to verify local and official sources.
- Clearly label outputs as a **forecast**, not real-time observed sea state.

---

## Required n8n Architecture

Use **three workflows**, not one monolithic workflow. The design must be modular, testable, and reusable.

```text
Workflow A — Telegram Command Router
[Telegram Trigger]
  -> [Validate user/input]
  -> [Switch: command]
  -> [/start, /location, /language, /settings, /unsubscribe handlers]
  -> [/report -> Execute Workflow B]
  -> [Telegram Send Message]

Workflow B — Generate Marine Report (Reusable Sub-workflow)
[Execute Workflow Trigger / Webhook input]
  -> [Load user + location preferences]
  -> [Validate coordinates]
  -> [HTTP: atmospheric forecast]
  -> [HTTP: marine forecast]
  -> [Optional: official warning lookup]
  -> [Merge all source data]
  -> [Code: select forecast windows]
  -> [Code: derive metrics and safety flags]
  -> [Code: construct strict LLM input]
  -> [HTTP: free cloud LLM]
  -> [Code: validate/format LLM structured output]
  -> [Return report payload]

Workflow C — Daily Broadcast
[Schedule Trigger: 07:00 Africa/Algiers]
  -> [Get active subscribers]
  -> [Split in Batches]
  -> [Execute Workflow B once per subscriber]
  -> [Telegram Send Message]
  -> [Log delivery result]
```

### Workflow A: Telegram Command Router

Purpose: receive user messages, manage preferences, and call the report-generation sub-workflow for on-demand reports.

Required nodes:

1. **Telegram Trigger** — receives messages and callback queries.
2. **Code: Normalize Update** — extracts `chat_id`, Telegram username, command, arguments, message ID, and selected language/location values.
3. **PostgreSQL: Upsert User** — creates/updates the user record.
4. **Switch** — routes each command.
5. **Telegram: Send Message** — sends menus, confirmation messages, and on-demand report results.
6. **Execute Workflow** — calls Workflow B for `/report`.
7. **Error Trigger / Error Workflow** — logs unexpected command errors and returns a safe retry message.

### Workflow B: Generate Marine Report

Purpose: one reusable, deterministic pipeline that converts weather data into a report object. This workflow must work for both scheduled and on-demand usage.

Required nodes:

1. **Execute Workflow Trigger** — accepts `chat_id`, `location_id`, `language`, and `request_type`.
2. **PostgreSQL: Load Preferences** — gets user location/language if omitted.
3. **Code: Resolve Location** — returns a normalized location object and validation failure if unsupported.
4. **HTTP Request: Atmosphere** — calls Open-Meteo Forecast API.
5. **HTTP Request: Marine** — calls Open-Meteo Marine API.
6. **Merge** — joins location, atmospheric, marine, and optional alert data without dropping source metadata.
7. **Code: Time Window Selection** — selects local daytime activity windows; for example, morning, midday, afternoon, and full-day maximums.
8. **Code: Deterministic Assessment** — computes derived metrics and conservative safety flags. This node must not use an LLM.
9. **Code: Build LLM Request** — sends only validated, summarized, structured data to the LLM.
10. **HTTP Request: Cloud LLM** — invokes a single recommended free-tier cloud provider.
11. **Code: Parse and Validate LLM Output** — enforces JSON schema, verifies each claim is traceable to input, and creates Telegram Markdown.
12. **Return from Sub-workflow** — returns both structured report and formatted message.

### Workflow C: Daily Broadcast

Purpose: deliver one report per active subscriber safely and reliably.

Required nodes:

1. **Schedule Trigger** — daily at 07:00 `Africa/Algiers`.
2. **PostgreSQL: Get Active Subscribers** — fetches `active = true` users with valid `chat_id`, location, and language.
3. **Split In Batches** — uses a configurable batch size and delay to remain below Telegram/API limits.
4. **Execute Workflow: Generate Marine Report** — calls Workflow B for every user.
5. **Telegram: Send Message** — sends the already formatted report.
6. **PostgreSQL: Delivery Log** — logs success/failure, report date, message ID, and error code.
7. **Error Handling** — retries transient failures; records permanent failures; disables delivery only after an explicit defined policy (for example, bot blocked).

---

## Deterministic Analysis Requirements

The LLM must **not** decide based on vague intuition alone. It receives a deterministic assessment computed by n8n code.

### Derived Metrics

For each useful activity window, calculate:

- Mean and maximum wind speed in km/h and knots.
- Maximum forecast gust in km/h and knots.
- Wind direction and direction variability.
- Mean and maximum combined wave height.
- Dominant wave direction and period.
- Swell height, direction, and period.
- Wind-wave height and period.
- Sea-surface temperature.
- Current velocity/direction if available.
- Rain probability/amount and weather code.
- Data completeness score.
- Time-range labels in local `Africa/Algiers` time.

Use explicit unit conversions, especially:

```text
knots = kmh / 1.852
```

### Safety Flags

Create explainable flags, each with a severity (`info`, `caution`, `high_risk`) and a reason based on measured/forecast values. Examples:

- `HIGH_WIND` — wind/gust threshold exceeded.
- `HIGH_WAVES` — wave-height threshold exceeded.
- `SHORT_PERIOD_CHOP` — relatively high waves with short period, implying uncomfortable/steep chop.
- `STRONG_CURRENT` — current exceeds a conservatively selected threshold.
- `THUNDERSTORM_OR_SEVERE_WEATHER` — derived only from reliable weather/official-warning data.
- `COLD_WATER` — sea temperature below a comfort threshold.
- `DATA_INCOMPLETE` — missing essential atmospheric or marine values.
- `OFFICIAL_WARNING_PRESENT` — only when a verified warning source reports it.

Thresholds are **starting assumptions**, not universal maritime safety rules. Claude must propose a documented, configurable threshold table by activity and user level (beginner/recreational/experienced), explain each decision, and make configuration values editable without changing code.

### Conservative Rating Policy

Use three ratings:

- `GOOD` — no high-risk flags and metrics fit the selected activity profile.
- `CAUTION` — conditions may suit experienced users, but there are meaningful trade-offs or elevated values.
- `AVOID` — high-risk flag, an official warning, or insufficient essential data.

The system must never output `GOOD` when an `AVOID`-level safety rule exists. If official warning data cannot be checked, state that explicitly; do not imply an official all-clear.

### Activity-Specific Considerations

#### Sailing

Assess wind range, gusts, wave height, wave period, wind direction consistency, and whether the user is assumed recreational/beginner by default. Favor conservative ratings because boat type, skipper skill, departure harbor, and route are unknown.

#### Fishing

Separate shore fishing from small-boat fishing in the report when possible. Small-boat assessment must be stricter and must prioritize wind, waves, chop, currents, and weather hazards. Do not claim fish are biting without an evidence-backed fishing model; report only operational comfort/safety conditions.

#### Swimming

Prioritize surf/wave height, currents, sea temperature, severe weather, and local beach exposure. State that lifeguard flags, beach closures, rip currents, and local conditions override the forecast assessment.

---

## LLM Provider Requirement

Research and select **one cloud LLM provider/model with a free tier that is available at implementation time**, capable of reliable structured JSON output and multilingual reports (English, French, Arabic; Darija only if quality is adequate).

Selection criteria:

1. Free-tier availability and clearly documented limits.
2. Strong instruction following and JSON-schema/structured-output reliability.
3. Suitable multilingual quality.
4. HTTP API that n8n can call directly.
5. Acceptable response time for daily broadcast.
6. Clear API key and data-handling requirements.

Do not propose local models, Ollama, paid-only APIs, or multiple production LLMs. Pick one primary free cloud option and document a graceful fallback: when quota/API is unavailable, produce a deterministic non-LLM template report rather than guessing.

### LLM Boundaries

The LLM must:

- Use only the provided structured data and deterministic assessment.
- Never invent measurements, official warnings, current observations, local lifeguard status, tides, or legal/safety guarantees.
- Preserve `GOOD`, `CAUTION`, and `AVOID` ratings produced by deterministic logic unless the supplied policy explicitly permits a more conservative downgrade with a cited input reason.
- Mention the date, location, forecast time window, and critical values.
- Clearly separate forecast-based guidance from official/local safety decisions.
- Return valid JSON only, matching the supplied schema.

---

## Required Report Format

Telegram report target length: roughly 130–220 words. It must be readable within one message.

```text
🌊 Marine outlook — {location}
📅 {date} | Forecast window: {window} (Algiers time)

⛵ Sailing: {GOOD | CAUTION | AVOID}
One concise reason with wind, gust, waves, and period.

🎣 Fishing:
• Shore: {GOOD | CAUTION | AVOID} — operational comfort/safety only.
• Small boat: {GOOD | CAUTION | AVOID} — operational safety only.

🏊 Swimming: {GOOD | CAUTION | AVOID}
One concise reason with wave height, current if available, and sea temperature.

Key forecast: Wind {x} km/h ({y} kt), gusts up to {x} km/h; waves {x} m, period {x} s; swell {x} m; sea {x}°C.

⚠️ {only real safety flags / data limitations / official-warning check status}

Forecast only: verify official marine alerts, harbor guidance, lifeguard flags, and conditions at the launch/beach before going out.
```

The system must avoid overconfident phrases such as “safe to sail,” “perfect,” or “guaranteed.”

---

## LLM Structured Output Schema

Require JSON conforming to this shape:

```json
{
  "location": "string",
  "forecast_date": "YYYY-MM-DD",
  "window": "string",
  "sailing": {
    "rating": "GOOD|CAUTION|AVOID",
    "reason": "string"
  },
  "fishing": {
    "shore_rating": "GOOD|CAUTION|AVOID",
    "shore_reason": "string",
    "small_boat_rating": "GOOD|CAUTION|AVOID",
    "small_boat_reason": "string"
  },
  "swimming": {
    "rating": "GOOD|CAUTION|AVOID",
    "reason": "string"
  },
  "key_conditions": "string",
  "warnings": ["string"],
  "best_window": "string|null",
  "disclaimer": "string"
}
```

Validate this output in n8n before sending. If parsing/schema validation fails, use the deterministic fallback message and log the raw LLM response for debugging without exposing it to users.

---

## Database Design

Use PostgreSQL for production.

### `subscribers`

```sql
CREATE TABLE subscribers (
  id BIGSERIAL PRIMARY KEY,
  telegram_chat_id BIGINT UNIQUE NOT NULL,
  telegram_user_id BIGINT,
  username TEXT,
  location_id TEXT NOT NULL,
  language_code TEXT NOT NULL DEFAULT 'en',
  activity_profile TEXT NOT NULL DEFAULT 'recreational',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_subscribers_active ON subscribers(active) WHERE active = TRUE;
CREATE INDEX idx_subscribers_location ON subscribers(location_id);
```

### `report_deliveries`

```sql
CREATE TABLE report_deliveries (
  id BIGSERIAL PRIMARY KEY,
  subscriber_id BIGINT NOT NULL REFERENCES subscribers(id),
  report_date DATE NOT NULL,
  request_type TEXT NOT NULL,
  delivery_status TEXT NOT NULL,
  telegram_message_id BIGINT,
  provider_name TEXT,
  source_data_status TEXT NOT NULL,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(subscriber_id, report_date, request_type)
);
```

### `marine_reports` (Recommended)

Store the normalized condition data, deterministic flags, LLM structured JSON, formatted message, and timestamps. This enables audits, threshold tuning, and debugging.

---

## Error Handling and Reliability

- Use dedicated n8n error workflows for Workflow A, B, and C.
- Retry transient HTTP failures with exponential backoff and a small maximum retry count.
- Do not retry authentication errors, schema errors, invalid user preferences, or permanent Telegram delivery errors indefinitely.
- If Open-Meteo calls fail, send a clear “forecast data unavailable” message; do not use stale data as if it were current.
- If only the LLM fails, send a deterministic, template-based report using the validated metrics and flags.
- If Telegram indicates the bot was blocked, record it and deactivate delivery for that chat according to an explicit policy.
- Log source endpoint, request time, response status, model/provider, report version, thresholds version, and error cause.

---

## Security and Privacy

- Store API keys and Telegram bot token exclusively in n8n credentials/environment variables, never in Code nodes or workflow exports.
- Use a minimal database schema and retain user data only as long as needed for service operation.
- Add `/delete_my_data` later if the project is public.
- Keep raw forecasts and logs on a defined retention schedule.
- Do not expose user chat IDs in logs, screenshots, or public dashboards.

---

## Development Phases

### Phase 1 — Accurate Single-Location MVP

- One location: Algiers.
- Open-Meteo atmospheric + marine calls.
- Deterministic metrics, flags, ratings, and non-LLM fallback report.
- One selected free cloud LLM for wording/interpretation.
- `/report` and a single daily subscriber/chat.
- Verify outputs manually against reputable forecast sources for at least several weeks before public use.

### Phase 2 — Subscriber Preferences

- PostgreSQL subscriber records.
- Location/language commands.
- Daily broadcast with batching, delivery logging, and error workflow.

### Phase 3 — Better Precision

- Add verified official marine-warning integration if accessible.
- Tune thresholds using historical forecast-vs-observation comparisons and feedback from experienced local sailors/fishers.
- Add beach/marina-specific coordinates and exposure profiles.
- Add an activity-profile setting: beginner, recreational, experienced.

### Phase 4 — Product Quality

- Add report-history dashboard.
- Add feedback buttons: “matched conditions,” “too optimistic,” “too conservative.”
- Version threshold policies and prompts so rating changes are traceable.

---

## Definition of Done

The first production version is complete when:

- The workflow sends a report at 07:00 `Africa/Algiers` without manual intervention.
- `/report` returns a report for a user’s saved coastal location.
- The report includes actual forecast values and ratings for sailing, shore/small-boat fishing, and swimming.
- Positive ratings cannot override deterministic high-risk flags.
- API/LLM failure paths produce safe, clear fallback messages.
- Subscriber preferences and delivery logs are persisted in PostgreSQL.
- Secrets are stored only in n8n credentials/environment variables.
- The implementation has been tested against real forecast conditions and reviewed by knowledgeable local users before relying on it for boating decisions.

---

## Implementation Instruction for Claude

Act as the lead n8n architect. First research the current Open-Meteo parameter names/endpoints and choose the best currently free cloud LLM API based on the stated criteria. Then propose the exact n8n nodes, expressions, JavaScript Code-node scripts, PostgreSQL queries, request payloads, output validation approach, and importable workflow JSON where feasible.

Do not simplify away safety controls, deterministic assessment, structured-output validation, error workflows, or the non-LLM fallback. If an API field or capability is uncertain, verify it from current documentation rather than assuming it exists.