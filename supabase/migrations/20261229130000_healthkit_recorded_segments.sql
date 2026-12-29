BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.activities ADD COLUMN IF NOT EXISTS healthkit_structure jsonb;

CREATE TABLE IF NOT EXISTS public.activity_segments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  activity_id uuid NOT NULL REFERENCES public.activities(id) ON DELETE CASCADE,
  segment_index int NOT NULL CHECK (segment_index >= 0),
  source text NOT NULL CHECK (source IN ('workout_activities', 'segment_events', 'manual_laps')),
  start_offset double precision NOT NULL CHECK (start_offset >= 0), -- seconds from workout start
  label text,
  elapsed_time int NOT NULL CHECK (elapsed_time >= 0),
  moving_time int NOT NULL CHECK (moving_time BETWEEN 0 AND elapsed_time),
  distance double precision,
  average_speed double precision,
  average_cadence double precision,
  average_watts double precision,
  average_heartrate double precision,
  max_heartrate double precision,
  UNIQUE (activity_id, segment_index)
);
ALTER TABLE public.activity_segments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "own activity segments" ON public.activity_segments;
CREATE POLICY "own activity segments" ON public.activity_segments FOR ALL
  USING (EXISTS (SELECT 1 FROM public.activities a WHERE a.id = activity_id AND a.user_id = auth.uid()))
  WITH CHECK (EXISTS (SELECT 1 FROM public.activities a WHERE a.id = activity_id AND a.user_id = auth.uid()));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.activity_segments TO authenticated;
GRANT ALL ON public.activity_segments TO service_role;

-- Replace the old signature so PostgREST can resolve the three-argument deletion request.
DROP FUNCTION IF EXISTS public.sync_health_workout(jsonb,jsonb,boolean);
CREATE OR REPLACE FUNCTION public.sync_health_workout(
  p_workout jsonb, p_laps jsonb, p_delete boolean,
  p_segments jsonb DEFAULT NULL, p_structure jsonb DEFAULT NULL
)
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
      route_polyline, swimming_strokes, is_apple_watch, healthkit_structure
    ) VALUES (
      uid, a.external_id, a.activity_type, a.normalized_sport, a.name, a.start_date, a.end_date,
      a.start_date_local, a.tz_offset_minutes, a.duration_seconds, a.elapsed_seconds, a.distance_meters,
      a.active_energy_kcal, a.average_heartrate, a.max_heartrate, a.average_speed, a.average_watts,
      a.average_cadence, a.elevation_gain_meters, a.is_indoor, a.source_bundle_id, a.source_name,
      a.route_polyline, a.swimming_strokes, a.is_apple_watch, p_structure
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
      healthkit_structure = coalesce(excluded.healthkit_structure, activities.healthkit_structure),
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
      elapsed_time = excluded.elapsed_time, moving_time = excluded.moving_time,
      distance = excluded.distance, average_speed = excluded.average_speed,
      average_cadence = excluded.average_cadence, average_watts = excluded.average_watts,
      average_heartrate = excluded.average_heartrate, max_heartrate = excluded.max_heartrate;

    -- Older clients omit p_segments. Only an explicit array replaces the recording,
    -- including an empty array when an edit removes all segments.
    IF p_segments IS NOT NULL THEN
      DELETE FROM public.activity_segments WHERE activity_id = a.id;
      INSERT INTO public.activity_segments (
        activity_id, segment_index, source, start_offset, label, elapsed_time, moving_time,
        distance, average_speed, average_cadence, average_watts, average_heartrate, max_heartrate
      )
        SELECT a.id, s.segment_index, s.source, s.start_offset, s.label, s.elapsed_time, s.moving_time,
          s.distance, s.average_speed, s.average_cadence, s.average_watts, s.average_heartrate, s.max_heartrate
        FROM jsonb_populate_recordset(null::public.activity_segments, p_segments) s;
    END IF;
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
REVOKE ALL ON FUNCTION public.sync_health_workout(jsonb,jsonb,boolean,jsonb,jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_health_workout(jsonb,jsonb,boolean,jsonb,jsonb) TO authenticated;

COMMIT;
