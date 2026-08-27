-- Algerian Coast Marine Bot — schema
-- Target: PostgreSQL 14+ (developed against Supabase free tier)
--
-- Run once:  psql "$SUPABASE_POOLER_URL" -f sql/001_schema.sql
--
-- Connect n8n through Supabase's POOLER host, not the direct one: the direct
-- host resolves to IPv6 only and n8n Cloud cannot reach it.

BEGIN;

-- ---------------------------------------------------------------------------
-- subscribers
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS subscribers (
  id                BIGSERIAL PRIMARY KEY,
  telegram_chat_id  BIGINT UNIQUE NOT NULL,
  telegram_user_id  BIGINT,
  username          TEXT,
  location_id       TEXT,
  language_code     TEXT NOT NULL DEFAULT 'en',
  activity_profile  TEXT NOT NULL DEFAULT 'recreational',
  active            BOOLEAN NOT NULL DEFAULT TRUE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Enforced in the database as well as in code: a bad language or profile
  -- would silently produce a report in the wrong language or at the wrong
  -- conservatism level, which is a safety issue, not a cosmetic one.
  CONSTRAINT subscribers_language_valid
    CHECK (language_code IN ('en', 'fr', 'ar')),
  CONSTRAINT subscribers_profile_valid
    CHECK (activity_profile IN ('beginner', 'recreational', 'experienced'))
);

-- location_id is nullable so /start can register a user before they choose a
-- city; the broadcast query below simply skips anyone who has not chosen one.
CREATE INDEX IF NOT EXISTS idx_subscribers_active
  ON subscribers (active) WHERE active = TRUE;
CREATE INDEX IF NOT EXISTS idx_subscribers_location
  ON subscribers (location_id);

-- ---------------------------------------------------------------------------
-- marine_reports  — the report cache and the audit trail
--
-- One row per (location, language, profile, date). The broadcast generates each
-- combination once and every subscriber sharing it receives the same message,
-- which keeps LLM calls flat as the subscriber count grows.
--
-- It doubles as the audit record the spec asks for: the deterministic metrics,
-- the flags, the raw LLM JSON and the exact message sent are all retained, so
-- any rating can be reconstructed months later.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS marine_reports (
  id                      BIGSERIAL PRIMARY KEY,
  location_id             TEXT NOT NULL,
  language_code           TEXT NOT NULL,
  activity_profile        TEXT NOT NULL,
  forecast_date           DATE NOT NULL,
  window_label            TEXT NOT NULL,

  sailing_rating          TEXT NOT NULL,
  fishing_shore_rating    TEXT NOT NULL,
  fishing_boat_rating     TEXT NOT NULL,
  swimming_rating         TEXT NOT NULL,

  metrics                 JSONB NOT NULL,
  flags                   JSONB NOT NULL,
  llm_output              JSONB,
  message_html            TEXT NOT NULL,

  source_data_status      TEXT NOT NULL,
  official_alerts_checked BOOLEAN NOT NULL DEFAULT FALSE,
  used_llm                BOOLEAN NOT NULL DEFAULT FALSE,
  fallback_reason         TEXT,
  provider_name           TEXT,
  model_name              TEXT,
  thresholds_version      TEXT NOT NULL,
  schema_version          TEXT NOT NULL,

  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT marine_reports_unique_key
    UNIQUE (location_id, language_code, activity_profile, forecast_date),
  CONSTRAINT marine_reports_ratings_valid CHECK (
    sailing_rating       IN ('GOOD', 'CAUTION', 'AVOID') AND
    fishing_shore_rating IN ('GOOD', 'CAUTION', 'AVOID') AND
    fishing_boat_rating  IN ('GOOD', 'CAUTION', 'AVOID') AND
    swimming_rating      IN ('GOOD', 'CAUTION', 'AVOID')
  ),
  CONSTRAINT marine_reports_status_valid
    CHECK (source_data_status IN ('complete', 'degraded', 'incomplete')),

  -- The core safety rule, enforced by the database itself. Even a future bug in
  -- the workflow cannot persist a GOOD rating for a report built on missing
  -- essential data.
  CONSTRAINT marine_reports_incomplete_never_good CHECK (
    source_data_status <> 'incomplete' OR (
      sailing_rating = 'AVOID' AND fishing_shore_rating = 'AVOID' AND
      fishing_boat_rating = 'AVOID' AND swimming_rating = 'AVOID'
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_marine_reports_lookup
  ON marine_reports (location_id, language_code, activity_profile, forecast_date DESC);
CREATE INDEX IF NOT EXISTS idx_marine_reports_date
  ON marine_reports (forecast_date DESC);

-- ---------------------------------------------------------------------------
-- report_deliveries
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS report_deliveries (
  id                  BIGSERIAL PRIMARY KEY,
  subscriber_id       BIGINT NOT NULL REFERENCES subscribers (id) ON DELETE CASCADE,
  marine_report_id    BIGINT REFERENCES marine_reports (id) ON DELETE SET NULL,
  report_date         DATE NOT NULL,
  request_type        TEXT NOT NULL,
  delivery_status     TEXT NOT NULL,
  telegram_message_id BIGINT,
  provider_name       TEXT,
  source_data_status  TEXT NOT NULL,
  error_message       TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT report_deliveries_type_valid
    CHECK (request_type IN ('scheduled', 'on_demand')),
  CONSTRAINT report_deliveries_status_valid
    CHECK (delivery_status IN ('sent', 'failed', 'blocked', 'skipped'))
);

-- Makes the daily broadcast idempotent: a re-run cannot double-send. On-demand
-- reports are excluded from the constraint so /report stays repeatable.
CREATE UNIQUE INDEX IF NOT EXISTS idx_deliveries_once_per_day
  ON report_deliveries (subscriber_id, report_date)
  WHERE request_type = 'scheduled';

CREATE INDEX IF NOT EXISTS idx_deliveries_recent
  ON report_deliveries (created_at DESC);

-- ---------------------------------------------------------------------------
-- workflow_errors  — fed by the shared error workflow
-- Deliberately holds no chat IDs or message text: the spec forbids exposing
-- user identifiers in logs.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS workflow_errors (
  id                 BIGSERIAL PRIMARY KEY,
  workflow_name      TEXT NOT NULL,
  node_name          TEXT,
  execution_id       TEXT,
  error_message      TEXT NOT NULL,
  http_status        INTEGER,
  endpoint           TEXT,
  provider_name      TEXT,
  model_name         TEXT,
  thresholds_version TEXT,
  occurred_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_workflow_errors_recent
  ON workflow_errors (occurred_at DESC);

-- ---------------------------------------------------------------------------
-- updated_at maintenance
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS subscribers_touch_updated_at ON subscribers;
CREATE TRIGGER subscribers_touch_updated_at
  BEFORE UPDATE ON subscribers
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

COMMIT;
