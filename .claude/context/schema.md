# Database Schema Reference

> Updated 2026-12-28 for the local migration `20261228_healthkit_activities_and_proposals.sql`. This document describes the target schema. The production history skips some numbered migrations, including 010. The rollout leaves demographic columns and all legacy activity tables alone.

## Tables Overview

```
auth.users → public.users (1:1) → training_plans (1:1 via UNIQUE) → plan_weeks (1:N) → plan_sessions (1:N)
public.users → activities → activity_laps
public.users → chat_messages → plan_proposals → plan_snapshots
public.users → ai_usage
public.users (1:1) → strava_connections
public.users (1:N) → strava_activities → strava_activity_laps (1:N)
```

All tables use RLS. Account ownership cascades on deletion. Optional links have individual deletion rules.

---

## `public.users`

Profile data linked to `auth.users` via UUID primary key.

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `id` | UUID | PK, FK → `auth.users(id)` CASCADE | Auth ID |
| `email` | TEXT | NOT NULL | |
| `name` | TEXT | | Display name |
| `created_at` | TIMESTAMPTZ | NOT NULL, DEFAULT `now()` | |
| `updated_at` | TIMESTAMPTZ | NOT NULL, DEFAULT `now()` | Auto-trigger |
| `race_objective` | TEXT | CHECK IN ('Sprint','Olympic','Ironman 70.3','Ironman') OR NULL | |
| `race_date` | TIMESTAMPTZ | | Target race date |
| `time_objective_minutes` | INT | CHECK > 0 OR NULL | Target race time |
| `vma` | DECIMAL(4,2) | CHECK 10-25 OR NULL | VO2max pace (km/h) |
| `css_seconds_per100m` | INT | CHECK 25-300 OR NULL | Critical Swim Speed |
| `ftp` | INT | CHECK 50-500 OR NULL | Functional Threshold Power (watts) |
| `experience_years` | INT | CHECK >= 0 OR NULL | |
| `timezone` | TEXT | NOT NULL, DEFAULT 'Europe/Paris' | Device time zone identifier |
| `healthkit_connected_at` | TIMESTAMPTZ | nullable | Time of the Health authorization flow. Read permission is private to HealthKit. |
| `onboarding_completed` | BOOLEAN | NOT NULL, DEFAULT FALSE | |
| `swim_days` | JSONB | DEFAULT `'[]'` | e.g. `["Monday","Wednesday"]` (full day names) |
| `bike_days` | JSONB | DEFAULT `'[]'` | Same format as swim_days |
| `run_days` | JSONB | DEFAULT `'[]'` | Same format as swim_days |
| `mon_duration` | INT | CHECK 30-420 OR NULL | Minutes available Monday |
| `tue_duration` | INT | CHECK 30-420 OR NULL | |
| `wed_duration` | INT | CHECK 30-420 OR NULL | |
| `thu_duration` | INT | CHECK 30-420 OR NULL | |
| `fri_duration` | INT | CHECK 30-420 OR NULL | |
| `sat_duration` | INT | CHECK 30-420 OR NULL | |
| `sun_duration` | INT | CHECK 30-420 OR NULL | |
| `current_weekly_hours` | DECIMAL(3,1) | CHECK 0-25 OR NULL | Self-reported avg weekly hours |
| `max_hr` | INT | CHECK 100-220 OR NULL | Maximum heart rate (BPM). Used by `hr_zone`/`hr_pct_max` targets. Set via onboarding (new users) or Settings (existing users). |
| `birth_year` | INT | CHECK 1920-2030 OR NULL | Birth year. Supports "220 − age" formula affordance in onboarding. |

**Triggers:** `on_auth_user_created` (auto-insert on signup), `update_users_updated_at` (auto-update timestamp)

**RLS:** SELECT/UPDATE/INSERT own row only (`auth.uid() = id`)

---

## `public.training_plans`

Top-level plan container. One active plan per user (UNIQUE on `user_id`).

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `id` | UUID | PK, DEFAULT `gen_random_uuid()` | |
| `user_id` | UUID | NOT NULL, UNIQUE, FK → `users(id)` CASCADE | |
| `status` | TEXT | NOT NULL, CHECK IN ('generating','active','failed') | |
| `error_message`, `failed_at` | TEXT, TIMESTAMPTZ | nullable | Legacy generation failure |
| `race_date` | DATE | | Snapshot at creation |
| `race_objective` | TEXT | | Snapshot at creation |
| `total_weeks` | INT | NOT NULL, CHECK > 0 | |
| `start_date` | DATE | NOT NULL | |
| `created_at` | TIMESTAMPTZ | NOT NULL, DEFAULT `now()` | |
| `updated_at` | TIMESTAMPTZ | NOT NULL, DEFAULT `now()` | Auto-trigger |

**RLS:** SELECT own plan only. No client UPDATE/INSERT (Edge Function writes via `service_role`).

---

## `public.plan_weeks`

Weekly division of a plan.

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `id` | UUID | PK, DEFAULT `gen_random_uuid()` | |
| `plan_id` | UUID | NOT NULL, FK → `training_plans(id)` CASCADE | |
| `week_number` | INT | NOT NULL, CHECK > 0 | |
| `phase` | TEXT | NOT NULL, CHECK IN ('Base','Build','Peak','Taper','Recovery') | |
| `is_recovery` | BOOLEAN | NOT NULL, DEFAULT FALSE | |
| `rest_days` | JSONB | NOT NULL, DEFAULT `'[]'` | e.g. `["Monday","Friday"]` (full day names, same format as user availability) |
| `notes` | TEXT | | Coach notes |
| `start_date` | DATE | NOT NULL | |
| UNIQUE(`plan_id`, `week_number`) | | | |

**RLS:** SELECT own weeks (via join to `training_plans`).

**Indexes:** `idx_plan_weeks_start_date` on `(start_date)`

---

## `public.plan_sessions`

Individual training sessions within a week.

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `id` | UUID | PK, DEFAULT `gen_random_uuid()` | |
| `week_id` | UUID | NOT NULL, FK → `plan_weeks(id)` CASCADE | |
| `day` | TEXT | NOT NULL, CHECK IN (Mon-Sun) | |
| `sport` | TEXT | NOT NULL, CHECK IN ('swim','bike','run','strength','race') | |
| `type` | TEXT | NOT NULL, CHECK IN ('Easy','Tempo','Intervals','Race') | |
| `template_id` | TEXT | NOT NULL | e.g. `BIKE_Tempo_03` |
| `duration_minutes` | INT | NOT NULL, CHECK > 0 | |
| `is_brick` | BOOLEAN | NOT NULL, DEFAULT FALSE | |
| `notes` | TEXT | | |
| `order_in_day` | INT | NOT NULL, DEFAULT 0 | |
| `feedback` | TEXT | | AI-generated coaching commentary |
| `matched_workout_id` | UUID | UNIQUE when present, FK → `activities(id)` ON DELETE SET NULL | HealthKit feedback match |
| `matched_activity_id` | UUID | FK → `strava_activities(id)` | Persists the Strava match for feedback |
| `structure` | JSONB | nullable | Materialised `SessionStructure` blob. Written at plan-generation time and by the backfill script. Renderer prefers this column; falls back to `template_id` lookup when NULL. See `supabase/functions/_shared/materialize-structure.ts` for the shape. |

**RLS:** SELECT own sessions (via join to `plan_weeks` → `training_plans`). Manual moves use `reorder_sessions`. Service-only functions apply proposals and write feedback.

**Indexes:** `idx_plan_sessions_week_id_day` on `(week_id, day)`

---

---

## `public.activities` and `public.activity_laps`

An activity has a generated UUID, an owner, source `healthkit`, and the HealthKit UUID in `external_id`. Unique on `(user_id, source, external_id)`. Indexes cover UTC start and local start per user. Owners can read and write their rows. Lap access checks the parent owner for both the existing and new parent.

| Fields | Meaning |
|---|---|
| `activity_type`, `normalized_sport`, `name` | Original workout type and display data. Sports are run, bike, swim, strength or other. |
| `start_date`, `end_date`, `start_date_local`, `tz_offset_minutes` | UTC instants and local wall time without a zone, plus the offset |
| `duration_seconds`, `elapsed_seconds` | Moving and elapsed time |
| `distance_meters`, `active_energy_kcal`, `average_heartrate`, `max_heartrate`, `average_speed`, `average_watts`, `average_cadence`, `swimming_strokes`, `elevation_gain_meters`, `is_indoor` | Optional workout statistics. Speed uses m/s. |
| `source_bundle_id`, `source_name`, `is_apple_watch`, `route_polyline` | Recording source and optional route. Excluded from model input. |
| `is_deleted`, `is_duplicate`, `created_at`, `updated_at` | Sync state. Hide deleted and duplicate rows from all reads used for display and coaching. |

Laps have a UUID and a unique `(activity_id, lap_index)` pair. The parent FK cascades. Each stores `elapsed_time`, `moving_time`, optional `distance`, `average_speed`, `average_cadence`, `average_watts`, `average_heartrate` and `max_heartrate`.

## `public.plan_proposals`

UUID key, owner `user_id`, optional assistant `chat_message_id` (SET NULL), kind `create_plan` or `modify_sessions`, summary, validated JSONB payload and display changes, base and applied plan timestamps, affected session IDs, snapshot ID, creation and resolution timestamps. Status is pending, applied, dismissed, superseded, failed or undone. A partial unique index allows one pending proposal per owner. Owners have SELECT only.

## `public.ai_usage`

Primary key `(user_id, day)` uses the athlete's local day. Integer `coach_messages` and `feedback_calls` count admitted calls. `coach_times` holds admission timestamps for the rolling window including across midnight. Owners have SELECT only.

## `public.strava_connections`

One row per user. Stores OAuth tokens for Strava API access.

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `id` | UUID | PK | |
| `user_id` | UUID | UNIQUE, FK → `users(id)` CASCADE | |
| `strava_athlete_id` | BIGINT | NOT NULL | Strava athlete ID |
| `access_token` | TEXT | NOT NULL | Short-lived token |
| `refresh_token` | TEXT | NOT NULL | Long-lived token |
| `expires_at` | TIMESTAMPTZ | NOT NULL | Token expiry |
| `scope` | TEXT | NOT NULL | Granted OAuth scope (e.g. `activity:read_all`) |
| `last_sync_at` | TIMESTAMPTZ | | NULL on first sync |
| `created_at` | TIMESTAMPTZ | NOT NULL, DEFAULT `now()` | |
| `updated_at` | TIMESTAMPTZ | NOT NULL, DEFAULT `now()` | |

**RLS:** Edge Functions use `service_role` (bypasses RLS). No direct client access.

---

## `public.strava_activities`

Synced Strava activities for a user. Written by the `strava-sync` Edge Function.

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `id` | UUID | PK, DEFAULT `gen_random_uuid()` | |
| `user_id` | UUID | NOT NULL, FK → `users(id)` CASCADE | |
| `strava_activity_id` | BIGINT | NOT NULL | Strava activity ID |
| `sport_type` | TEXT | NOT NULL | Raw Strava sport type (e.g. `Run`, `Ride`) |
| `normalized_sport` | TEXT | CHECK IN ('run','bike','swim') OR NULL | Dromos canonical sport |
| `name` | TEXT | | Activity title |
| `start_date` | TIMESTAMPTZ | NOT NULL | UTC start |
| `start_date_local` | TIMESTAMPTZ | NOT NULL | Local start |
| `elapsed_time` | INT | NOT NULL | Seconds (0 if missing) |
| `moving_time` | INT | NOT NULL | Seconds (0 if missing) |
| `distance` | DOUBLE PRECISION | | Meters |
| `total_elevation_gain` | DOUBLE PRECISION | | Meters |
| `average_speed` | DOUBLE PRECISION | | m/s |
| `average_heartrate` | DOUBLE PRECISION | | BPM |
| `average_watts` | DOUBLE PRECISION | | Watts |
| `is_manual` | BOOLEAN | NOT NULL, DEFAULT FALSE | |
| `summary_polyline` | TEXT | | Encoded polyline from Strava map |
| `streams_data` | JSONB | | Raw Strava streams (time, HR, power, cadence, speed, distance). NULL if not yet fetched. |
| `created_at` | TIMESTAMPTZ | NOT NULL, DEFAULT `now()` | |

**UNIQUE:** `(user_id, strava_activity_id)` — upsert conflict target.

**RLS:** Edge Functions use `service_role`. iOS reads via user JWT (SELECT own rows).

---

## `public.strava_activity_laps`

Per-lap breakdown of Strava activities. Written by `strava-sync` Edge Function.

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `id` | UUID | PK, DEFAULT `gen_random_uuid()` | |
| `activity_id` | UUID | NOT NULL, FK → `strava_activities(id)` CASCADE | |
| `lap_index` | INT | NOT NULL | Zero-based lap order |
| `elapsed_time` | INT | NOT NULL | Seconds |
| `moving_time` | INT | NOT NULL | Seconds |
| `distance` | DOUBLE PRECISION | | Meters |
| `average_speed` | DOUBLE PRECISION | | m/s |
| `average_cadence` | DOUBLE PRECISION | | RPM |
| `average_watts` | DOUBLE PRECISION | | Watts |
| `average_heartrate` | DOUBLE PRECISION | | BPM |
| `max_heartrate` | DOUBLE PRECISION | | BPM |
| `start_index` | INT | | Index into streams arrays |
| `end_index` | INT | | Index into streams arrays |

**UNIQUE:** `(activity_id, lap_index)` — upsert conflict target.

**RLS:** SELECT own laps via EXISTS join to `strava_activities` where `user_id = auth.uid()`. Edge Functions write via `service_role`.

**Indexes:** `idx_strava_activity_laps_activity_id` on `(activity_id)`

---

## `public.users` — additional Strava column

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `strava_athlete_id` | BIGINT | | Denormalised from `strava_connections`. NULL = not connected. |

---

## `public.plan_snapshots`

Point-in-time snapshots of training plans, written before destructive import/replace operations. Enables rollback safety. Created in migration `017_plan_snapshots.sql`.

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `id` | UUID | PK, DEFAULT `gen_random_uuid()` | |
| `user_id` | UUID | NOT NULL, FK → `users(id)` CASCADE | |
| `snapshot` | JSONB | NOT NULL | Full plan state: `{plan: {...}, weeks: [{week: {...}, sessions: [...]}]}` |
| `reason` | TEXT | NOT NULL | Short slug, e.g. `"import-plan-replace"` |
| `created_at` | TIMESTAMPTZ | NOT NULL, DEFAULT `now()` | |

**RLS:** SELECT own snapshots only (`auth.uid() = user_id`). Writes via `service_role` / `import_plan_atomic` SECURITY DEFINER function only.

**Indexes:** `idx_plan_snapshots_user_id_created_at` on `(user_id, created_at DESC)` — fast latest-snapshot lookup.

---

## Functions (updated)

| Function | Type | Behavior |
|----------|------|----------|
| `sync_health_workout(jsonb,jsonb,boolean)` | authenticated, invoker | Checks auth.uid(), serializes per user, upserts a workout and its laps or marks a deletion, then recomputes duplicate preference. |
| `clear_workout_match()` | trigger | Clears the workout match and feedback when hidden by sync. |
| `touch_session_plan()` | trigger | Updates the parent plan version on manual reorders. |
| `consume_ai_usage` | service only | Checks daily and rolling limits and consumes a slot atomically. |
| `save_coach_turn` | service only | Commits chat, allowed profile fields and a linked proposal together. Supersedes any earlier pending card when a new one is stored. |
| `save_workout_feedback` | service only | Rechecks owner, session, local date, discipline, template and workout state before writing feedback. |
| `apply_plan_proposal(p_user_id, p_proposal_id, p_action)` | service only | Apply by default, dismiss or undo. Locks rows, checks version and eligibility, snapshots with reason `coach-proposal`, edits in place. Undo lasts five minutes and restores only affected sessions. Creation uses `import_plan_atomic` for absent or empty failed plans. |
| `handle_new_user()` | TRIGGER (AFTER INSERT on `auth.users`) | Auto-inserts `users` row with id/email/name |
| `update_updated_at()` | TRIGGER (BEFORE UPDATE) | Sets `updated_at = now()` on `users` and `training_plans` |
| `reorder_sessions(JSONB)` | RPC (SECURITY DEFINER) | Batch-updates `day`, `week_id`, `order_in_day` on `plan_sessions`. Validates per-row ownership via `auth.uid()`. GRANT EXECUTE TO authenticated. |
| `import_plan_atomic(p_user_id, p_plan, p_weeks, p_profile_updates)` | RPC (SECURITY DEFINER) | Atomically: snapshots existing plan → plan_snapshots, DELETEs old plan (CASCADE), INSERTs new plan/weeks/sessions (with pre-materialised `structure` JSONB), optionally updates `users` profile fields. Returns `{plan_id, snapshot_id, weeks_inserted, sessions_inserted}`. GRANT EXECUTE TO service_role only — PUBLIC/anon/authenticated revoked (migration 018). `race_date` profile update cast via `::date::timestamptz` for UTC-safe writes (migration 018). Called by `import-plan` Edge Function. |

---

## Design Notes

- **Snapshots:** `training_plans` stores `race_date` and `race_objective` to preserve plan state if user edits profile later
- **JSONB for availability:** `swim_days`, `bike_days`, `run_days` use arrays instead of join tables (lightweight, LLM-friendly)
- Health deletions are soft. Account deletion cascades to the new tables.
- **No custom enums:** Validation via CHECK constraints on TEXT columns
- **Write pattern** — The app syncs HealthKit data under RLS. Edge Functions authenticate users before calling restricted RPCs. Session reordering validates ownership in the database.

---

## `public.chat_messages`

Stores the conversation history between athletes and the AI coaching agent. Single continuous thread per user (no sessions). Created by migration `013_create_chat_messages.sql`.

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `id` | UUID | PK, DEFAULT `gen_random_uuid()` | |
| `user_id` | UUID | NOT NULL, FK → `users(id)` CASCADE | |
| `role` | TEXT | NOT NULL, CHECK IN ('user', 'assistant') | Message sender |
| `content` | TEXT | NOT NULL | Message text |
| `status` | TEXT | CHECK IN ('ready', 'need_info', 'no_action', 'escalate') OR NULL | Only set on assistant messages |
| `coach_turn` | BOOLEAN | DEFAULT FALSE | Only new turns are included in model history. Older messages remain visible. |
| `constraint_summary` | JSONB | | Structured constraint data when status='ready' or 'escalate' |
| `created_at` | TIMESTAMPTZ | NOT NULL, DEFAULT `now()` | |

**Index:** `idx_chat_messages_user_id_created_at` on `(user_id, created_at)` — optimises per-user history fetch.

**RLS:**
- SELECT: `auth.uid() = user_id` (iOS reads own messages)
- DELETE: `auth.uid() = user_id` (iOS clear history)
- INSERT: No authenticated policy — `chat-adjust` Edge Function writes via `service_role`
