-- Allow Coach create_plan proposals to replace a finished (expired) plan
-- while snapshotting full history and restoring weeks+sessions on undo.
-- Also widen users.race_objective to support standalone running races (5K, 10K, Half Marathon, Marathon).

BEGIN;

ALTER TABLE public.users DROP CONSTRAINT IF EXISTS check_race_objective;
ALTER TABLE public.users ADD CONSTRAINT check_race_objective
  CHECK (
    race_objective IS NULL OR race_objective = ANY (
      ARRAY[
        '5K'::text,
        '10K'::text,
        'Half Marathon'::text,
        'Marathon'::text,
        'Sprint'::text,
        'Olympic'::text,
        'Ironman 70.3'::text,
        'Ironman'::text
      ]
    )
  );

CREATE OR REPLACE FUNCTION public.is_plan_finished(
  p_plan_id uuid, p_race_date date, p_today date
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT (p_race_date IS NULL OR p_race_date < p_today)
    AND NOT EXISTS (
      SELECT 1 FROM public.plan_weeks w
      WHERE w.plan_id = p_plan_id
        AND public.session_date(w.start_date, 'Sunday') >= p_today
    )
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
      IF snapshot->'plan' IS NOT NULL AND snapshot->'plan' <> 'null'::jsonb THEN
        INSERT INTO public.training_plans
          SELECT * FROM jsonb_populate_record(null::public.training_plans, snapshot->'plan');
        INSERT INTO public.plan_weeks
          SELECT w.* FROM jsonb_array_elements(snapshot->'weeks') elem,
            jsonb_populate_record(null::public.plan_weeks, elem->'week') w;
        INSERT INTO public.plan_sessions
          SELECT s.* FROM jsonb_array_elements(snapshot->'weeks') elem,
            jsonb_populate_recordset(null::public.plan_sessions, elem->'sessions') s;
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
      -- Allow replacing an empty failed plan or a finished (expired) plan; protect live plans.
      IF (
        plan.id IS NOT NULL
        AND NOT (plan.status = 'failed' AND snapshot->'weeks' = '[]'::jsonb)
        AND NOT (plan.status = 'active' AND public.is_plan_finished(plan.id, plan.race_date, today))
      )
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(card.payload->'weeks') w,
          jsonb_array_elements(w->'sessions') s
          WHERE public.session_date((w->>'start_date')::date,s->>'day') < today) THEN
        RAISE EXCEPTION 'Plan already exists or dates expired' USING ERRCODE = 'PT409';
      END IF;
      PERFORM public.import_plan_atomic(
        p_user_id,
        card.payload->'plan',
        card.payload->'weeks',
        jsonb_build_object(
          'race_objective', card.payload->'plan'->>'race_objective',
          'race_date', card.payload->'plan'->>'race_date'
        )
      );
    ELSE
      IF plan.id IS NULL OR plan.status <> 'active' OR public.is_plan_finished(plan.id, plan.race_date, today) THEN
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

REVOKE ALL ON FUNCTION public.is_plan_finished(uuid,date,date),
  public.apply_plan_proposal(uuid,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_plan_proposal(uuid,uuid,text) TO service_role;

COMMIT;
