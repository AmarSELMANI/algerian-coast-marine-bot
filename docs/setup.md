# Setup

End to end, roughly 30–40 minutes. Nothing here needs a paid account.

You will need: an n8n instance (Cloud or self-hosted), a Supabase project, a
Telegram bot, and a Google AI Studio API key.

---

## 1. Database — Supabase

1. Create a project at [supabase.com](https://supabase.com). Note the database
   password; it is shown once.
2. Open **SQL Editor**, paste the contents of [`sql/001_schema.sql`](../sql/001_schema.sql),
   and run it. Four tables are created.
3. Go to **Project Settings → Database → Connection string** and select the
   **Session pooler** (or Transaction pooler) entry.

> **Use the pooler host, not the direct one.** Supabase's direct database host
> resolves to IPv6 only, and n8n Cloud cannot reach it. The failure looks like a
> connection timeout with no useful error. The pooler host contains
> `pooler.supabase.com` and works over IPv4.

Verify the schema:

```sql
SELECT table_name FROM information_schema.tables
WHERE table_schema = 'public' ORDER BY table_name;
-- marine_reports, report_deliveries, subscribers, workflow_errors
```

---

## 2. Telegram bot

1. Message [@BotFather](https://t.me/BotFather) → `/newbot`, pick a name and a
   username. Keep the token it gives you; it is a password.
2. `/setcommands` on the same bot, and paste:

```
start - Register and set up
report - Marine outlook now
location - Change your city
language - Change language
profile - Set your experience level
settings - Show your settings
unsubscribe - Stop daily reports
delete_my_data - Erase everything stored about you
```

3. Message your own bot once, so it can message you back.

---

## 3. Gemini API key

1. Go to [aistudio.google.com](https://aistudio.google.com) → **Get API key**.
2. Create a key in a project on the **free** tier.
3. **Check the current free-tier model and quota** on the rate-limits page, and
   set the model in [`config/runtime.json`](../config/runtime.json) to match:

```json
"llm": { "model": "gemini-3.5-flash", ... }
```

Google rotates model names and free-tier limits regularly. The value in the repo
was correct on 2026-08-27. If it is wrong, reports fall back to the deterministic
template — correct, just less fluent — and `marine_reports.fallback_reason` will
say so.

The broadcast needs at most 12 calls per day (six cities × two languages), so any
current free tier has ample headroom.

---

## 4. Credentials in n8n

Create these three under **Credentials → Add credential**. Give them exactly
these names so the workflow files line up with them:

| Name | Type | Settings |
|---|---|---|
| `Supabase Postgres` | Postgres | Pooler host, port `5432` or `6543`, database `postgres`, user `postgres.<project-ref>`, your password, **SSL: require** |
| `Marine Bot` | Telegram | The BotFather token |
| `Gemini API Key` | Header Auth | Name `x-goog-api-key`, Value: your Gemini key |

Header Auth is used for Gemini rather than putting the key in the URL, so it
never appears in execution logs or a proxy's access log.

Test the Postgres credential before continuing — most setup problems are here.

---

## 5. Build and import the workflows

```bash
npm test          # confirm the engine is sound before deploying it
npm run build     # writes workflows/dist/
```

### Option A — push them via the n8n API

```powershell
cp .env.example .env      # then fill in N8N_API_URL and N8N_API_KEY
.\scripts\push-workflows.ps1
```

Get the API key from **Settings → n8n API → Create an API key**.

The script reads `.env` itself and never prints the key. It is idempotent —
re-run it after any change and it updates in place rather than duplicating. It
also substitutes the workflow ids into each other automatically, so
`REPLACE_WITH_WORKFLOW_B_ID` and `REPLACE_WITH_ERROR_WORKFLOW_ID` need no manual
editing.

If your plan does not expose the public API, the script says so; use Option B.

### Option B — import by hand

In n8n: **Workflows → Import from File**, once per file in `workflows/dist/`,
in this order: `E`, `B`, `A`, `C`.

Then set the cross-references by hand:
- In **A** and **C**, open the *Execute Workflow* node and select
  **B — Generate Marine Report**.
- In **A**, **B** and **C**: *Settings → Error Workflow* → **E — Error Handler**.

---

## 6. Attach credentials and finish

1. Open each workflow. Any node with a red warning needs its credential picked
   from the dropdown — the imported files carry `REPLACE_WITH_..._ID`
   placeholders rather than real ids, so an unconfigured import fails loudly
   instead of silently pointing at the wrong database.
2. In **E — Error Handler**, set the *Notify Admin* node's Chat ID to your own
   Telegram chat id. To find it: message your bot, open Workflow A's execution
   log, and read `message.chat.id`.
3. Confirm every workflow's **Settings → Timezone** reads `Africa/Algiers`.
   n8n Cloud defaults to UTC, which would send the report at the wrong local
   hour. The test suite checks this in the files; verify it survived the import.

To skip the credential clicking next time, pass the ids to the push script.
Credential ids are not secrets — they are visible in the n8n URL bar:

```powershell
.\scripts\push-workflows.ps1 -Activate -CredentialMap @{
  REPLACE_WITH_POSTGRES_CREDENTIAL_ID = 'aBc123'
  REPLACE_WITH_TELEGRAM_CREDENTIAL_ID = 'dEf456'
  REPLACE_WITH_GEMINI_CREDENTIAL_ID   = 'gHi789'
  REPLACE_WITH_ADMIN_CHAT_ID          = '123456789'
}
```

---

## 7. Test before going live

**Workflow B alone.** Open it, *Execute Workflow*, and give the trigger:

```json
{ "location_id": "algiers", "language": "en", "activity_profile": "recreational", "request_type": "on_demand" }
```

Check: both HTTP nodes return hourly arrays; *Assess Conditions* produces
ratings; *Validate & Render* shows `used_llm: true`. If it shows `false`, read
`fallback_reason` — the report is still correct, but it tells you what the model
did wrong.

Then confirm the row landed:

```sql
SELECT location_id, sailing_rating, swimming_rating, used_llm, fallback_reason
FROM marine_reports ORDER BY created_at DESC LIMIT 5;
```

**Workflow A.** Activate it, then in Telegram: `/start` → pick a city →
`/settings` → `/report`. Also try `/language` and confirm the *next* reply is in
the new language.

**Workflow C.** With at least two test subscribers on different cities:

1. Temporarily set the schedule two minutes ahead and activate.
2. Confirm *Generate Report* runs once per distinct combination — **not** once
   per subscriber. This is the whole point of the cache.
3. Confirm both subscribers received their message.
4. Check the log, then restore 07:00:

```sql
SELECT delivery_status, COUNT(*) FROM report_deliveries
WHERE report_date = CURRENT_DATE GROUP BY delivery_status;
```

### Force each failure path

Worth doing once — these are the paths that matter and the ones nobody tests.

| Break this | Expected |
|---|---|
| Wrong Gemini key | Report still sends; `used_llm: false`, `fallback_reason` starts `llm_unavailable` |
| Bad URL on *Fetch Marine* | "Forecast data is unavailable" — and **no** stale data |
| Stop the database | Report still reaches the user; error logged by Workflow E |
| Block the bot, then run C | That chat logs `blocked` and is deactivated; everyone else still receives theirs |

---

## Maintenance

```bash
node scripts/check-coordinates.mjs    # after editing any location
node scripts/record-fixtures.mjs      # refresh test fixtures, catches upstream drift
node scripts/threshold-report.mjs     # rating distribution — run while tuning
node scripts/sanitize-workflows.mjs   # before committing, on a public repo
```

Changing a threshold is a config edit plus `npm run build` — never node editing
in the n8n UI. Anything typed directly into a node is lost on the next push and
is invisible to the tests.

### Health checks

```sql
-- Is the LLM path actually working?
SELECT used_llm, fallback_reason, COUNT(*) FROM marine_reports
WHERE created_at > NOW() - INTERVAL '7 days'
GROUP BY used_llm, fallback_reason ORDER BY COUNT(*) DESC;

-- Anything failing?
SELECT workflow_name, error_message, COUNT(*) FROM workflow_errors
WHERE occurred_at > NOW() - INTERVAL '7 days'
GROUP BY workflow_name, error_message ORDER BY COUNT(*) DESC;
```

---

## Troubleshooting

**Postgres connection times out.** You are on the direct host. Switch to the
pooler (see step 1).

**Workflow A does not respond.** It has to be *activated* — the Telegram webhook
is only registered on activation. Self-hosted also needs `WEBHOOK_URL` set to a
publicly reachable address.

**Reports are always in English.** The subscriber row's `language_code` is not
being set. Check `SELECT language_code FROM subscribers;` and that the *Save
Language* node ran.

**`used_llm` is always false.** Read `fallback_reason`:

| Reason | Meaning |
|---|---|
| `llm_unavailable` | Key, quota or network. Check the model name against AI Studio. |
| `untraceable_numbers` | The model invented a figure. Working as designed. Frequent occurrence means the prompt needs work. |
| `forbidden_language` | It claimed something was "safe". Also working as designed. |
| `schema_failed` | Structured output is not being honoured — usually a model name that does not support it. |

**Everything is AVOID.** Check `source_data_status`. If it is `incomplete`, the
marine API is returning nulls — run `node scripts/check-coordinates.mjs`. If it
is `complete`, run `node scripts/threshold-report.mjs`; the thresholds may need
tuning for the season.
