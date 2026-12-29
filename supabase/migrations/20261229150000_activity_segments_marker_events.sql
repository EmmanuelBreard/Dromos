BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.activity_segments DROP CONSTRAINT IF EXISTS activity_segments_source_check;
ALTER TABLE public.activity_segments ADD CONSTRAINT activity_segments_source_check
  CHECK (source IN ('workout_activities', 'segment_events', 'marker_events', 'manual_laps'));

COMMIT;
