-- Additive rollout. Leave the existing plans and legacy activity links intact.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- 1. Per-user timezone + Health connection state
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'Europe/Paris',
  ADD COLUMN IF NOT EXISTS healthkit_connected_at TIMESTAMPTZ;

-- 005 and 009 have executable DOWN sections in git. Repair fresh local
-- replays without changing any of the existing production columns.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS mon_duration int CHECK (mon_duration BETWEEN 30 AND 420),
  ADD COLUMN IF NOT EXISTS tue_duration int CHECK (tue_duration BETWEEN 30 AND 420),
  ADD COLUMN IF NOT EXISTS wed_duration int CHECK (wed_duration BETWEEN 30 AND 420),
  ADD COLUMN IF NOT EXISTS thu_duration int CHECK (thu_duration BETWEEN 30 AND 420),
  ADD COLUMN IF NOT EXISTS fri_duration int CHECK (fri_duration BETWEEN 30 AND 420),
  ADD COLUMN IF NOT EXISTS sat_duration int CHECK (sat_duration BETWEEN 30 AND 420),
  ADD COLUMN IF NOT EXISTS sun_duration int CHECK (sun_duration BETWEEN 30 AND 420),
  ADD COLUMN IF NOT EXISTS current_weekly_hours numeric(3,1) CHECK (current_weekly_hours BETWEEN 0 AND 25);

-- 2. Source-agnostic activities (HealthKit today; never holds Strava data)
CREATE TABLE IF NOT EXISTS public.activities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'healthkit' CHECK (source IN ('healthkit')),
  external_id TEXT NOT NULL,                 -- HKWorkout.uuid
  activity_type TEXT NOT NULL,               -- HKWorkoutActivityType name, e.g. 'running'
  normalized_sport TEXT CHECK (normalized_sport IN ('run','bike','swim','strength','other')),
  name TEXT,
  start_date TIMESTAMPTZ NOT NULL,           -- UTC
  end_date TIMESTAMPTZ NOT NULL,
  start_date_local TIMESTAMP NOT NULL,       -- wall-clock local start (matcher uses calendar day)
  tz_offset_minutes INT,
  duration_seconds INT NOT NULL,             -- HKWorkout.duration (excludes pauses)
  elapsed_seconds INT NOT NULL,
  distance_meters DOUBLE PRECISION,
  active_energy_kcal DOUBLE PRECISION,
  average_heartrate DOUBLE PRECISION,
  max_heartrate DOUBLE PRECISION,
  average_speed DOUBLE PRECISION,            -- m/s
  average_watts DOUBLE PRECISION,            -- running/cycling power
  average_cadence DOUBLE PRECISION,
  elevation_gain_meters DOUBLE PRECISION,
  is_indoor BOOLEAN,
  source_bundle_id TEXT,                     -- e.g. com.apple.health.<watch>
  source_name TEXT,
  route_polyline TEXT,                       -- encoded HKWorkoutRoute, NULL if none
  swimming_strokes INT,
  is_apple_watch BOOLEAN NOT NULL DEFAULT FALSE,
  is_duplicate BOOLEAN NOT NULL DEFAULT FALSE,
  CHECK (duration_seconds >= 0 AND elapsed_seconds >= 0 AND end_date >= start_date),
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, source, external_id)
);
CREATE INDEX IF NOT EXISTS idx_activities_user_start ON public.activities (user_id, start_date DESC);
ALTER TABLE public.activities ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "read own activities" ON public.activities;
CREATE POLICY "read own activities" ON public.activities FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "insert own activities" ON public.activities;
CREATE POLICY "insert own activities" ON public.activities FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "update own activities" ON public.activities;
CREATE POLICY "update own activities" ON public.activities FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "delete own activities" ON public.activities;
CREATE POLICY "delete own activities" ON public.activities FOR DELETE USING (auth.uid() = user_id);

CREATE TABLE IF NOT EXISTS public.activity_laps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  activity_id UUID NOT NULL REFERENCES public.activities(id) ON DELETE CASCADE,
  lap_index INT NOT NULL,
  elapsed_time INT NOT NULL,
  moving_time INT NOT NULL,
  distance DOUBLE PRECISION,
  average_speed DOUBLE PRECISION,
  average_cadence DOUBLE PRECISION,
  average_watts DOUBLE PRECISION,
  average_heartrate DOUBLE PRECISION,
  max_heartrate DOUBLE PRECISION,
  UNIQUE (activity_id, lap_index)
);
ALTER TABLE public.activity_laps ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "read own activity laps" ON public.activity_laps;
CREATE POLICY "read own activity laps" ON public.activity_laps FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.activities a WHERE a.id = activity_id AND a.user_id = auth.uid()));
DROP POLICY IF EXISTS "write own activity laps" ON public.activity_laps;
CREATE POLICY "write own activity laps" ON public.activity_laps FOR ALL
  USING (EXISTS (SELECT 1 FROM public.activities a WHERE a.id = activity_id AND a.user_id = auth.uid()))
  WITH CHECK (EXISTS (SELECT 1 FROM public.activities a WHERE a.id = activity_id AND a.user_id = auth.uid()));

-- 3. Link planned sessions to HealthKit activities (keep matched_activity_id for legacy Strava rows)
ALTER TABLE public.plan_sessions
  ADD COLUMN IF NOT EXISTS matched_workout_id UUID REFERENCES public.activities(id) ON DELETE SET NULL;

-- Keep older messages visible without forwarding legacy workout context to the model.
ALTER TABLE public.chat_messages ADD COLUMN IF NOT EXISTS coach_turn boolean NOT NULL DEFAULT false;

-- 4. Coach proposals awaiting one-tap Apply
CREATE TABLE IF NOT EXISTS public.plan_proposals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  chat_message_id UUID REFERENCES public.chat_messages(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('create_plan','modify_sessions')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','applied','dismissed','superseded','failed','undone')),
  summary TEXT NOT NULL,
  payload JSONB NOT NULL,                    -- validated operations or full plan
  changes JSONB NOT NULL DEFAULT '[]',
  applied_plan_updated_at TIMESTAMPTZ,
  affected_ids UUID[] NOT NULL DEFAULT '{}',
  base_plan_updated_at TIMESTAMPTZ,          -- staleness check
  snapshot_id UUID REFERENCES public.plan_snapshots(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_plan_proposals_user_status ON public.plan_proposals (user_id, status, created_at DESC);
ALTER TABLE public.plan_proposals ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "read own proposals" ON public.plan_proposals;
CREATE POLICY "read own proposals" ON public.plan_proposals FOR SELECT USING (auth.uid() = user_id);
-- writes: service_role only

-- 5. Per-user AI usage guardrail
CREATE TABLE IF NOT EXISTS public.ai_usage (
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  coach_messages INT NOT NULL DEFAULT 0,
  coach_times TIMESTAMPTZ[] NOT NULL DEFAULT '{}',
  feedback_calls INT NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
ALTER TABLE public.ai_usage ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "read own usage" ON public.ai_usage;
CREATE POLICY "read own usage" ON public.ai_usage FOR SELECT USING (auth.uid() = user_id);

CREATE UNIQUE INDEX IF NOT EXISTS one_pending_proposal
  ON public.plan_proposals(user_id) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS one_session_per_workout
  ON public.plan_sessions(matched_workout_id) WHERE matched_workout_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS activities_local_day ON public.activities(user_id, start_date_local);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.activities, public.activity_laps TO authenticated;
GRANT SELECT ON public.plan_proposals, public.ai_usage TO authenticated;
GRANT ALL ON public.activities, public.activity_laps, public.plan_proposals, public.ai_usage TO service_role;

-- The HealthKit anchor advances only after these transactions succeed. Keep
-- duplicate rows so deleting the preferred recording can reveal its alternate.
CREATE OR REPLACE FUNCTION public.sync_health_workout(p_workout jsonb, p_laps jsonb, p_delete boolean)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  a public.activities;
  uid uuid := auth.uid();
BEGIN
  IF uid IS NULL OR uid IS DISTINCT FROM (p_workout->>'user_id')::uuid THEN
    RAISE EXCEPTION 'Invalid owner';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(uid::text, 0));
  IF p_delete THEN
    UPDATE public.activities SET is_deleted = true, updated_at = now()
      WHERE user_id = uid AND external_id = p_workout->>'external_id'
      RETURNING * INTO a;
    IF NOT FOUND THEN RETURN; END IF;
  ELSE
    a := jsonb_populate_record(null::public.activities, p_workout);
    INSERT INTO public.activities (
      user_id, external_id, activity_type, normalized_sport, name, start_date, end_date,
      start_date_local, tz_offset_minutes, duration_seconds, elapsed_seconds, distance_meters,
      active_energy_kcal, average_heartrate, max_heartrate, average_speed, average_watts,
      average_cadence, elevation_gain_meters, is_indoor, source_bundle_id, source_name,
      route_polyline, swimming_strokes, is_apple_watch
    ) VALUES (
      uid, a.external_id, a.activity_type, a.normalized_sport, a.name, a.start_date, a.end_date,
      a.start_date_local, a.tz_offset_minutes, a.duration_seconds, a.elapsed_seconds, a.distance_meters,
      a.active_energy_kcal, a.average_heartrate, a.max_heartrate, a.average_speed, a.average_watts,
      a.average_cadence, a.elevation_gain_meters, a.is_indoor, a.source_bundle_id, a.source_name,
      a.route_polyline, a.swimming_strokes, a.is_apple_watch
    ) ON CONFLICT (user_id, source, external_id) DO UPDATE SET
      -- A workout edited in Health (or re-added after a deletion) comes back as an
      -- added sample with the same UUID, so refresh every synced field.
      activity_type = excluded.activity_type, normalized_sport = excluded.normalized_sport,
      name = excluded.name, start_date = excluded.start_date, end_date = excluded.end_date,
      start_date_local = excluded.start_date_local, tz_offset_minutes = excluded.tz_offset_minutes,
      duration_seconds = excluded.duration_seconds, elapsed_seconds = excluded.elapsed_seconds,
      distance_meters = excluded.distance_meters, active_energy_kcal = excluded.active_energy_kcal,
      average_heartrate = excluded.average_heartrate, max_heartrate = excluded.max_heartrate,
      average_speed = excluded.average_speed, average_watts = excluded.average_watts,
      average_cadence = excluded.average_cadence, elevation_gain_meters = excluded.elevation_gain_meters,
      is_indoor = excluded.is_indoor, source_bundle_id = excluded.source_bundle_id,
      source_name = excluded.source_name, swimming_strokes = excluded.swimming_strokes,
      is_apple_watch = excluded.is_apple_watch,
      route_polyline = coalesce(excluded.route_polyline, activities.route_polyline),
      is_deleted = false, updated_at = now()
    RETURNING * INTO a;

    -- Drop laps that no longer exist after an edit (e.g. fewer laps than before).
    DELETE FROM public.activity_laps WHERE activity_id = a.id AND lap_index >= (
      SELECT count(*) FROM jsonb_populate_recordset(null::public.activity_laps, p_laps));

    INSERT INTO public.activity_laps (activity_id, lap_index, elapsed_time, moving_time, distance,
        average_speed, average_cadence, average_watts, average_heartrate, max_heartrate)
      SELECT a.id, l.lap_index, l.elapsed_time, l.moving_time, l.distance,
        l.average_speed, l.average_cadence, l.average_watts, l.average_heartrate, l.max_heartrate
      FROM jsonb_populate_recordset(null::public.activity_laps, p_laps) l
    ON CONFLICT (activity_id, lap_index) DO UPDATE SET
      distance = excluded.distance, average_speed = excluded.average_speed,
      average_cadence = excluded.average_cadence, average_watts = excluded.average_watts,
      average_heartrate = excluded.average_heartrate, max_heartrate = excluded.max_heartrate;
  END IF;

  -- Two different apps recording the same type within a minute at both ends.
  UPDATE public.activities x SET is_duplicate = EXISTS (
    SELECT 1 FROM public.activities y WHERE y.user_id = uid AND NOT y.is_deleted
      AND y.activity_type = x.activity_type AND y.source_bundle_id IS DISTINCT FROM x.source_bundle_id
      AND y.start_date BETWEEN x.start_date - interval '1 minute' AND x.start_date + interval '1 minute'
      AND abs(extract(epoch FROM y.end_date - x.end_date)) <= 60
      AND (NOT y.is_apple_watch, y.start_date, y.created_at, y.external_id)
        < (NOT x.is_apple_watch, x.start_date, x.created_at, x.external_id)
  ) WHERE x.user_id = uid AND x.activity_type = a.activity_type AND NOT x.is_deleted
    AND x.start_date BETWEEN a.start_date - interval '1 minute' AND a.start_date + interval '1 minute';
END $$;
REVOKE ALL ON FUNCTION public.sync_health_workout(jsonb,jsonb,boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_health_workout(jsonb,jsonb,boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.clear_workout_match()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.plan_sessions SET matched_workout_id = null, feedback = null
    WHERE matched_workout_id = NEW.id;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS clear_workout_match ON public.activities;
CREATE TRIGGER clear_workout_match AFTER UPDATE OF is_deleted, is_duplicate ON public.activities
  FOR EACH ROW WHEN (NEW.is_deleted OR NEW.is_duplicate) EXECUTE FUNCTION public.clear_workout_match();

-- Reorder RPCs on older clients don't update the parent timestamp.
CREATE OR REPLACE FUNCTION public.touch_session_plan()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.training_plans SET updated_at = now()
    WHERE id = (SELECT plan_id FROM public.plan_weeks WHERE id = NEW.week_id);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS touch_session_plan ON public.plan_sessions;
CREATE TRIGGER touch_session_plan AFTER UPDATE OF day, week_id, order_in_day ON public.plan_sessions
  FOR EACH ROW EXECUTE FUNCTION public.touch_session_plan();

CREATE OR REPLACE FUNCTION public.coach_today(p_user_id uuid)
RETURNS date LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT (now() AT TIME ZONE coalesce(
    (SELECT name FROM pg_timezone_names WHERE name = u.timezone), 'Europe/Paris'))::date
  FROM public.users u WHERE u.id = p_user_id
$$;

CREATE OR REPLACE FUNCTION public.consume_ai_usage(
  p_user_id uuid, p_kind text, p_daily int, p_burst int
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  d date;
  usage public.ai_usage;
BEGIN
  PERFORM 1 FROM public.users WHERE id = p_user_id FOR UPDATE;
  d := public.coach_today(p_user_id);
  INSERT INTO public.ai_usage(user_id, day) VALUES (p_user_id, d) ON CONFLICT DO NOTHING;
  SELECT * INTO usage FROM public.ai_usage WHERE user_id = p_user_id AND day = d;
  IF p_kind = 'coach' THEN
    IF usage.coach_messages >= p_daily THEN RETURN 'daily'; END IF;
    -- The rolling window also covers messages sent just before local midnight.
    IF (SELECT count(*) FROM public.ai_usage u, unnest(u.coach_times) t
        WHERE u.user_id = p_user_id AND u.day BETWEEN d-2 AND d+2
          AND t > now() - interval '10 minutes') >= p_burst THEN RETURN 'burst'; END IF;
    UPDATE public.ai_usage SET coach_messages = coach_messages + 1,
      coach_times = array_append(coach_times, now()) WHERE user_id = p_user_id AND day = d;
  ELSIF p_kind = 'feedback' THEN
    IF usage.feedback_calls >= p_daily THEN RETURN 'daily'; END IF;
    UPDATE public.ai_usage SET feedback_calls = feedback_calls + 1 WHERE user_id = p_user_id AND day = d;
  ELSE
    RAISE EXCEPTION 'Invalid usage kind';
  END IF;
  RETURN 'ok';
END $$;

-- A completed stream commits both messages, intake and card together.
CREATE OR REPLACE FUNCTION public.save_coach_turn(
  p_user_id uuid, p_message text, p_reply text, p_profile jsonb, p_proposal jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  mid uuid;
  pid uuid;
  profile public.users;
BEGIN
  PERFORM 1 FROM public.users WHERE id = p_user_id FOR UPDATE;
  IF p_profile <> '{}'::jsonb THEN
    SELECT (jsonb_populate_record(u, p_profile)).* INTO profile FROM public.users u WHERE id = p_user_id;
    UPDATE public.users SET race_objective = profile.race_objective, race_date = profile.race_date,
      swim_days = profile.swim_days, bike_days = profile.bike_days, run_days = profile.run_days,
      mon_duration = profile.mon_duration, tue_duration = profile.tue_duration, wed_duration = profile.wed_duration,
      thu_duration = profile.thu_duration, fri_duration = profile.fri_duration, sat_duration = profile.sat_duration,
      sun_duration = profile.sun_duration, current_weekly_hours = profile.current_weekly_hours WHERE id = p_user_id;
  END IF;
  IF p_message IS NOT NULL THEN
    INSERT INTO public.chat_messages(user_id, role, content, coach_turn) VALUES (p_user_id, 'user', p_message, true);
  END IF;
  INSERT INTO public.chat_messages(user_id, role, content, created_at, coach_turn)
    VALUES (p_user_id, 'assistant', p_reply, clock_timestamp(), true) RETURNING id INTO mid;
  IF p_proposal IS NOT NULL THEN
    UPDATE public.plan_proposals SET status = 'superseded', resolved_at = now()
      WHERE user_id = p_user_id AND status = 'pending';
    INSERT INTO public.plan_proposals(user_id, chat_message_id, kind, summary, payload, changes, base_plan_updated_at)
      VALUES (p_user_id, mid, p_proposal->>'kind', p_proposal->>'summary', p_proposal->'payload',
        p_proposal->'changes', (p_proposal->>'base_plan_updated_at')::timestamptz)
      RETURNING id INTO pid;
  END IF;
  RETURN jsonb_build_object('chat_message_id', mid, 'proposal_id', pid);
END $$;

CREATE OR REPLACE FUNCTION public.session_date(week_start date, weekday text)
RETURNS date LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  -- Legacy generators can anchor a week midweek. Match Weekday.date(relativeTo:) on iOS.
  SELECT week_start - (extract(isodow FROM week_start)::int - 1) + (array_position(ARRAY['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'], weekday) - 1)
$$;

-- Also protect a workout uploaded while feedback is still in flight.
CREATE OR REPLACE FUNCTION public.can_edit_session(
  s public.plan_sessions, week_start date, uid uuid, today date
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT public.session_date(week_start, s.day) >= today AND s.matched_workout_id IS NULL
    AND s.matched_activity_id IS NULL AND s.feedback IS NULL AND NOT EXISTS (
      SELECT 1 FROM public.activities a WHERE a.user_id = uid
        AND NOT a.is_deleted AND NOT a.is_duplicate AND a.normalized_sport = s.sport
        AND s.sport IN ('run','bike','swim')
        AND a.start_date_local::date = public.session_date(week_start, s.day))
$$;

CREATE OR REPLACE FUNCTION public.apply_plan_proposal(
  p_user_id uuid, p_proposal_id uuid, p_action text DEFAULT 'apply'
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  card public.plan_proposals;
  plan public.training_plans;
  today date;
  snapshot jsonb;
  sid uuid;
  affected uuid[] := '{}';
  op jsonb;
  target public.plan_weeks;
  target_day text;
  next_order int;
  session_id uuid;
  previous public.plan_sessions;
  previous_start date;
  result_status text;
  version timestamptz;
BEGIN
  PERFORM 1 FROM public.users WHERE id = p_user_id FOR UPDATE;
  SELECT * INTO card FROM public.plan_proposals
    WHERE id = p_proposal_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND OR p_action IS NULL OR p_action NOT IN ('apply','dismiss','undo')
    OR card.status <> (CASE WHEN p_action = 'undo' THEN 'applied' ELSE 'pending' END) THEN
    RAISE EXCEPTION 'Proposal unavailable' USING ERRCODE = 'PT409';
  END IF;
  SELECT * INTO plan FROM public.training_plans WHERE user_id = p_user_id FOR UPDATE;
  today := public.coach_today(p_user_id);
  IF p_action = 'dismiss' THEN
    UPDATE public.plan_proposals SET status = 'dismissed', resolved_at = now() WHERE id = card.id;
    RETURN jsonb_build_object('status','dismissed','snapshot_id',null,'plan_updated_at',plan.updated_at);
  END IF;
  IF plan.updated_at IS DISTINCT FROM
    (CASE WHEN p_action = 'undo' THEN card.applied_plan_updated_at ELSE card.base_plan_updated_at END) THEN
    RAISE EXCEPTION 'Plan changed' USING ERRCODE = 'PT409';
  END IF;

  -- Hold the session locks through both eligibility checks and writes.
  PERFORM 1 FROM public.plan_sessions s JOIN public.plan_weeks w ON w.id = s.week_id
    WHERE w.plan_id = plan.id ORDER BY s.id FOR UPDATE OF s;

  IF p_action = 'undo' THEN
    IF plan.id IS NULL OR card.resolved_at < now() - interval '5 minutes' THEN
      RAISE EXCEPTION 'Undo expired' USING ERRCODE = 'PT409';
    END IF;
    sid := card.snapshot_id;
    SELECT sn.snapshot INTO STRICT snapshot FROM public.plan_snapshots sn WHERE sn.id = sid AND sn.user_id = p_user_id;
    IF EXISTS (SELECT 1 FROM public.plan_sessions s JOIN public.plan_weeks w ON w.id = s.week_id
      WHERE w.plan_id = plan.id AND (card.kind = 'create_plan' OR s.id = ANY(card.affected_ids))
        AND NOT public.can_edit_session(s, w.start_date, p_user_id, today)) THEN
      RAISE EXCEPTION 'Session completed or past' USING ERRCODE = 'PT409';
    END IF;
    IF card.kind = 'create_plan' THEN
      DELETE FROM public.training_plans WHERE id = plan.id;
      IF snapshot->'plan' <> 'null'::jsonb THEN
        INSERT INTO public.training_plans SELECT * FROM jsonb_populate_record(null::public.training_plans,snapshot->'plan');
      END IF;
    ELSE
      -- Only reverse touched rows. Never replay feedback or matches from a snapshot.
      FOR session_id IN SELECT unnest(card.affected_ids) LOOP
        SELECT s.* INTO previous
        FROM jsonb_array_elements(snapshot->'weeks') w,
          jsonb_populate_recordset(null::public.plan_sessions,w->'sessions') s
        WHERE s.id = session_id;
        IF FOUND THEN
          SELECT start_date INTO STRICT previous_start FROM public.plan_weeks WHERE id = previous.week_id AND plan_id = plan.id;
          IF NOT public.can_edit_session(previous, previous_start, p_user_id, today) THEN
            RAISE EXCEPTION 'Original session no longer editable' USING ERRCODE = 'PT409';
          END IF;
          INSERT INTO public.plan_sessions SELECT previous.*
            ON CONFLICT (id) DO UPDATE SET week_id = excluded.week_id, day = excluded.day,
              order_in_day = excluded.order_in_day, duration_minutes = excluded.duration_minutes,
              type = excluded.type, template_id = excluded.template_id, structure = excluded.structure,
              notes = excluded.notes, is_brick = excluded.is_brick;
        ELSE
          DELETE FROM public.plan_sessions WHERE id = session_id;
        END IF;
      END LOOP;
      UPDATE public.training_plans SET updated_at = now() WHERE id = plan.id;
    END IF;
    result_status := 'undone';
  ELSE
    SELECT jsonb_build_object('plan', CASE WHEN plan.id IS NULL THEN null ELSE to_jsonb(plan) END,
      'weeks', coalesce(jsonb_agg(jsonb_build_object('week',to_jsonb(w),'sessions',
        coalesce((SELECT jsonb_agg(to_jsonb(s)) FROM public.plan_sessions s WHERE s.week_id = w.id),'[]'::jsonb)
      ) ORDER BY w.week_number),'[]'::jsonb)) INTO snapshot
      FROM public.plan_weeks w WHERE w.plan_id = plan.id;
    INSERT INTO public.plan_snapshots(user_id,snapshot,reason)
      VALUES (p_user_id,snapshot,'coach-proposal') RETURNING id INTO sid;

    IF card.kind = 'create_plan' THEN
      -- import_plan_atomic may replace only an empty failed generation here.
      IF (plan.id IS NOT NULL AND (plan.status <> 'failed' OR snapshot->'weeks' <> '[]'::jsonb))
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(card.payload->'weeks') w,
          jsonb_array_elements(w->'sessions') s
          WHERE public.session_date((w->>'start_date')::date,s->>'day') < today) THEN
        RAISE EXCEPTION 'Plan already exists or dates expired' USING ERRCODE = 'PT409';
      END IF;
      PERFORM public.import_plan_atomic(p_user_id,card.payload->'plan',card.payload->'weeks',null);
    ELSE
      IF plan.id IS NULL OR plan.status <> 'active' THEN
        RAISE EXCEPTION 'No active plan' USING ERRCODE = 'PT409';
      END IF;
      FOR op IN SELECT * FROM jsonb_array_elements(card.payload->'operations') LOOP
        IF op->>'op' <> 'add' THEN
          session_id := (op->>'session_id')::uuid;
          IF session_id = ANY(affected) OR NOT EXISTS (
            SELECT 1 FROM public.plan_sessions s JOIN public.plan_weeks w ON w.id = s.week_id
            WHERE s.id = session_id AND w.plan_id = plan.id
              AND public.can_edit_session(s,w.start_date,p_user_id,today)) THEN
            RAISE EXCEPTION 'Session unavailable' USING ERRCODE = 'PT409';
          END IF;
        END IF;
        IF op->>'op' IN ('move','add') THEN
          SELECT * INTO target FROM public.plan_weeks WHERE plan_id = plan.id
            AND week_number = coalesce(op->>'to_week_number',op->>'week_number')::int;
          target_day := coalesce(op->>'to_day',op->>'day');
          IF target.id IS NULL OR (public.session_date(target.start_date,target_day) >= greatest(today,plan.start_date)) IS NOT TRUE THEN
            RAISE EXCEPTION 'Invalid destination' USING ERRCODE = 'PT409';
          END IF;
          SELECT coalesce(max(order_in_day),-1)+1 INTO next_order FROM public.plan_sessions
            WHERE week_id = target.id AND day = target_day;
        END IF;
        CASE op->>'op'
          WHEN 'move' THEN
            UPDATE public.plan_sessions SET week_id = target.id, day = target_day, order_in_day = next_order
              WHERE id = session_id;
          WHEN 'update' THEN
            UPDATE public.plan_sessions SET duration_minutes = (op->>'duration_minutes')::int,
              template_id = op->>'template_id', type = op->>'type', notes = op->>'notes',
              structure = op->'structure' WHERE id = session_id;
          WHEN 'add' THEN
            INSERT INTO public.plan_sessions(week_id,day,order_in_day,sport,type,template_id,
                duration_minutes,is_brick,notes,structure)
              VALUES (target.id,target_day,next_order,op->>'sport',op->>'type',op->>'template_id',
                (op->>'duration_minutes')::int,(op->>'is_brick')::boolean,op->>'notes',op->'structure')
              RETURNING id INTO session_id;
          WHEN 'remove' THEN
            DELETE FROM public.plan_sessions WHERE id = session_id;
          ELSE RAISE EXCEPTION 'Invalid operation';
        END CASE;
        affected := array_append(affected,session_id);
      END LOOP;
      UPDATE public.training_plans SET updated_at = now() WHERE id = plan.id;
    END IF;
    result_status := 'applied';
  END IF;

  SELECT updated_at INTO version FROM public.training_plans WHERE user_id = p_user_id;
  UPDATE public.plan_proposals SET status = result_status, resolved_at = now(), snapshot_id = sid,
    applied_plan_updated_at = version, affected_ids = affected WHERE id = card.id;
  RETURN jsonb_build_object('status',result_status,'snapshot_id',sid,'plan_updated_at',version);
END $$;

REVOKE ALL ON FUNCTION public.apply_plan_proposal(uuid,uuid,text),
  public.save_coach_turn(uuid,text,text,jsonb,jsonb), public.consume_ai_usage(uuid,text,int,int),
  public.coach_today(uuid), public.can_edit_session(public.plan_sessions,date,uuid,date),
  public.touch_session_plan(), public.clear_workout_match() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_plan_proposal(uuid,uuid,text),
  public.save_coach_turn(uuid,text,text,jsonb,jsonb), public.consume_ai_usage(uuid,text,int,int)
  TO service_role;
CREATE OR REPLACE FUNCTION public.save_workout_feedback(
  p_user_id uuid, p_session_id uuid, p_activity_id uuid, p_template_id text, p_feedback text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  workout public.activities;
BEGIN
  SELECT * INTO STRICT workout FROM public.activities WHERE id = p_activity_id AND user_id = p_user_id
    AND NOT is_duplicate AND NOT is_deleted AND normalized_sport IN ('run','bike','swim') FOR UPDATE;
  UPDATE public.plan_sessions s SET matched_workout_id = workout.id, feedback = p_feedback
    FROM public.plan_weeks w JOIN public.training_plans t ON w.plan_id = t.id
    WHERE s.week_id = w.id AND s.id = p_session_id AND t.user_id = p_user_id
      AND s.template_id = p_template_id AND s.sport = workout.normalized_sport
      AND public.session_date(w.start_date,s.day) = workout.start_date_local::date
      AND (s.matched_workout_id IS NULL OR (s.matched_workout_id = workout.id AND s.feedback IS NULL));
  IF NOT FOUND THEN RAISE EXCEPTION 'Session changed' USING ERRCODE = 'PT409'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.save_workout_feedback(uuid,uuid,uuid,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_workout_feedback(uuid,uuid,uuid,text,text) TO service_role;
COMMIT;
