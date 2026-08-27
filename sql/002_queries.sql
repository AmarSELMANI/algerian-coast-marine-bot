-- Reference copies of every query the workflows run.
--
-- The workflows hold their own copy inside the Postgres nodes; this file exists
-- so the queries can be read, reviewed and tested with psql without opening
-- n8n. Keep the two in step when changing either.

-- ===========================================================================
-- Workflow A — Telegram Command Router
-- ===========================================================================

-- A1. Upsert on /start. Existing subscribers keep their settings and are
--     re-activated; new ones are created without a location so the bot can
--     prompt for one.
INSERT INTO subscribers (telegram_chat_id, telegram_user_id, username, active)
VALUES ($1, $2, $3, TRUE)
ON CONFLICT (telegram_chat_id) DO UPDATE
  SET username = EXCLUDED.username,
      telegram_user_id = EXCLUDED.telegram_user_id,
      active = TRUE
RETURNING *;

-- A2. Load one subscriber.
SELECT * FROM subscribers WHERE telegram_chat_id = $1;

-- A3. Set location / language / profile (one statement each, same shape).
UPDATE subscribers SET location_id = $2 WHERE telegram_chat_id = $1 RETURNING *;
UPDATE subscribers SET language_code = $2 WHERE telegram_chat_id = $1 RETURNING *;
UPDATE subscribers SET activity_profile = $2 WHERE telegram_chat_id = $1 RETURNING *;

-- A4. /unsubscribe — disable delivery, keep the account and its settings.
UPDATE subscribers SET active = FALSE WHERE telegram_chat_id = $1 RETURNING *;

-- A5. /delete_my_data — deliveries cascade from the foreign key.
DELETE FROM subscribers WHERE telegram_chat_id = $1;

-- ===========================================================================
-- Workflow B — Generate Marine Report
-- ===========================================================================

-- B1. Cache lookup. A report is reused when it is for today and still fresh.
--     Three hours is short enough that an afternoon /report reflects a morning
--     forecast update, and long enough to keep the free LLM tier comfortable.
SELECT *
FROM marine_reports
WHERE location_id = $1
  AND language_code = $2
  AND activity_profile = $3
  AND forecast_date = $4
  AND created_at > NOW() - INTERVAL '3 hours'
LIMIT 1;

-- B2. Store a generated report. Re-running for the same key replaces the row,
--     so a retry after a transient failure does not accumulate duplicates.
INSERT INTO marine_reports (
  location_id, language_code, activity_profile, forecast_date, window_label,
  sailing_rating, fishing_shore_rating, fishing_boat_rating, swimming_rating,
  metrics, flags, llm_output, message_html,
  source_data_status, official_alerts_checked, used_llm, fallback_reason,
  provider_name, model_name, thresholds_version, schema_version
) VALUES (
  $1, $2, $3, $4, $5,
  $6, $7, $8, $9,
  $10, $11, $12, $13,
  $14, $15, $16, $17,
  $18, $19, $20, $21
)
ON CONFLICT (location_id, language_code, activity_profile, forecast_date)
DO UPDATE SET
  window_label            = EXCLUDED.window_label,
  sailing_rating          = EXCLUDED.sailing_rating,
  fishing_shore_rating    = EXCLUDED.fishing_shore_rating,
  fishing_boat_rating     = EXCLUDED.fishing_boat_rating,
  swimming_rating         = EXCLUDED.swimming_rating,
  metrics                 = EXCLUDED.metrics,
  flags                   = EXCLUDED.flags,
  llm_output              = EXCLUDED.llm_output,
  message_html            = EXCLUDED.message_html,
  source_data_status      = EXCLUDED.source_data_status,
  official_alerts_checked = EXCLUDED.official_alerts_checked,
  used_llm                = EXCLUDED.used_llm,
  fallback_reason         = EXCLUDED.fallback_reason,
  provider_name           = EXCLUDED.provider_name,
  model_name              = EXCLUDED.model_name,
  thresholds_version      = EXCLUDED.thresholds_version,
  schema_version          = EXCLUDED.schema_version,
  created_at              = NOW()
RETURNING id;

-- ===========================================================================
-- Workflow C — Daily Broadcast
-- ===========================================================================

-- C1. The distinct combinations that actually need generating.
--     This is what keeps LLM usage flat: 500 subscribers across 6 cities and 2
--     languages still cost at most 12 generations, not 500.
SELECT DISTINCT location_id, language_code, activity_profile
FROM subscribers
WHERE active = TRUE
  AND location_id IS NOT NULL
ORDER BY location_id, language_code, activity_profile;

-- C2. Subscribers joined to the report they should receive, skipping anyone
--     already sent today's scheduled message (so a re-run is safe).
SELECT
  s.id             AS subscriber_id,
  s.telegram_chat_id,
  s.language_code,
  r.id             AS marine_report_id,
  r.message_html,
  r.source_data_status
FROM subscribers s
JOIN marine_reports r
  ON  r.location_id      = s.location_id
  AND r.language_code    = s.language_code
  AND r.activity_profile = s.activity_profile
  AND r.forecast_date    = $1
WHERE s.active = TRUE
  AND s.location_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM report_deliveries d
    WHERE d.subscriber_id = s.id
      AND d.report_date   = $1
      AND d.request_type  = 'scheduled'
  );

-- C3. Log a delivery.
INSERT INTO report_deliveries (
  subscriber_id, marine_report_id, report_date, request_type,
  delivery_status, telegram_message_id, provider_name, source_data_status, error_message
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
ON CONFLICT DO NOTHING;

-- C4. Telegram reported the bot was blocked (403). Explicit, narrow policy:
--     deactivate only on that specific signal, never on a transient error.
UPDATE subscribers SET active = FALSE WHERE telegram_chat_id = $1;

-- ===========================================================================
-- Operations
-- ===========================================================================

-- Yesterday's delivery summary.
SELECT delivery_status, COUNT(*)
FROM report_deliveries
WHERE report_date = CURRENT_DATE - 1
GROUP BY delivery_status;

-- How often the LLM path is actually being used, and why it is being skipped.
SELECT used_llm, fallback_reason, COUNT(*)
FROM marine_reports
WHERE created_at > NOW() - INTERVAL '7 days'
GROUP BY used_llm, fallback_reason
ORDER BY COUNT(*) DESC;

-- Rating distribution, for tuning thresholds against reality.
SELECT location_id, sailing_rating, COUNT(*)
FROM marine_reports
WHERE created_at > NOW() - INTERVAL '30 days'
GROUP BY location_id, sailing_rating
ORDER BY location_id, sailing_rating;

-- Retention: drop raw audit payloads after 90 days, keep the ratings.
UPDATE marine_reports
SET metrics = '{}'::jsonb, llm_output = NULL
WHERE created_at < NOW() - INTERVAL '90 days'
  AND metrics <> '{}'::jsonb;
