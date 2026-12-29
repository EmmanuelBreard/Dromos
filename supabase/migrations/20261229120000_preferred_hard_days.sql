BEGIN;
SET LOCAL lock_timeout = '5s';

-- NULL means unanswered. An empty array records explicit flexibility.
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS preferred_hard_days jsonb;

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
      preferred_hard_days = profile.preferred_hard_days, time_objective_minutes = profile.time_objective_minutes,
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

REVOKE ALL ON FUNCTION public.save_coach_turn(uuid,text,text,jsonb,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_coach_turn(uuid,text,text,jsonb,jsonb) TO service_role;
COMMIT;
