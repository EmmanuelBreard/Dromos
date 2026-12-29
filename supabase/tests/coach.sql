-- Run only against an isolated test database after the migrations.
BEGIN;
DO $$
DECLARE
  uid uuid := gen_random_uuid();
  other_user uuid := gen_random_uuid();
  pid uuid;
  s uuid;
  old_s uuid;
  old_week uuid;
  earlier uuid;
  extra uuid;
  plan_id uuid;
  wid uuid;
  version timestamptz;
  activity jsonb;
  payload jsonb;
  result jsonb;
  d date := date_trunc('week', now())::date + 14;
BEGIN
  INSERT INTO auth.users(id,email) VALUES (uid,'coach@example.test'),(other_user,'other@example.test');
  PERFORM set_config('app.uid',uid::text,true);
  PERFORM set_config('request.jwt.claim.sub',uid::text,true);
  ASSERT public.session_date(d+2,'Monday') = d;
  ASSERT NOT has_function_privilege('anon','public.apply_plan_proposal(uuid,uuid,text)','execute');
  ASSERT has_function_privilege('service_role','public.apply_plan_proposal(uuid,uuid,text)','execute');
  ASSERT NOT has_function_privilege('authenticated','public.apply_plan_proposal(uuid,uuid,text)','execute');
  ASSERT NOT has_function_privilege('authenticated','public.save_coach_turn(uuid,text,text,jsonb,jsonb)','execute');
  ASSERT NOT has_function_privilege('anon','public.save_coach_turn(uuid,text,text,jsonb,jsonb)','execute');
  ASSERT has_function_privilege('service_role','public.save_coach_turn(uuid,text,text,jsonb,jsonb)','execute');
  PERFORM public.save_coach_turn(uid,'goal','saved',
    '{"preferred_hard_days":["Tuesday"],"time_objective_minutes":37,"tue_duration":60}',null);
  ASSERT (SELECT preferred_hard_days = '["Tuesday"]'::jsonb AND time_objective_minutes = 37
    FROM public.users WHERE id = uid);
  PERFORM public.save_coach_turn(uid,'flexible','saved','{"preferred_hard_days":[]}',null);
  ASSERT (SELECT preferred_hard_days = '[]'::jsonb AND time_objective_minutes = 37 AND tue_duration = 60
    FROM public.users WHERE id = uid);
  ASSERT public.consume_ai_usage(uid,'coach',2,1) = 'ok';
  ASSERT public.consume_ai_usage(uid,'coach',2,1) = 'burst';
  ASSERT public.consume_ai_usage(uid,'feedback',1,1) = 'ok';
  ASSERT public.consume_ai_usage(uid,'feedback',1,1) = 'daily';
  activity := jsonb_build_object('user_id',uid,'external_id','first','activity_type','running',
    'normalized_sport','run','start_date',d-30,'start_date_local',d-30,'end_date',d-30,
    'duration_seconds',60,'elapsed_seconds',60,'source_bundle_id','third','is_apple_watch',false);
  SET LOCAL ROLE authenticated;
  PERFORM public.sync_health_workout(activity,'[]',false);
  PERFORM public.sync_health_workout(activity,'[]',false);
  activity := activity || '{"external_id":"watch","source_bundle_id":"apple","is_apple_watch":true}';
  PERFORM public.sync_health_workout(activity,'[{"lap_index":0,"elapsed_time":60,"moving_time":60}]',false);
  ASSERT (SELECT count(*) FROM public.activities WHERE user_id = uid AND NOT is_duplicate) = 1;
  SELECT id INTO STRICT wid FROM public.activities WHERE user_id = uid AND external_id = 'watch' AND NOT is_duplicate;
  ASSERT EXISTS (SELECT 1 FROM public.activity_laps WHERE activity_id = wid);
  PERFORM set_config('app.uid',other_user::text,true);
  PERFORM set_config('request.jwt.claim.sub',other_user::text,true);
  ASSERT NOT EXISTS (SELECT FROM public.activities WHERE id=wid);
  ASSERT NOT EXISTS (SELECT FROM public.activity_laps WHERE activity_id=wid);
  ASSERT NOT EXISTS (SELECT FROM public.ai_usage WHERE user_id=uid);
  RESET ROLE;
  PERFORM set_config('app.uid',uid::text,true);
  PERFORM set_config('request.jwt.claim.sub',uid::text,true);
  payload := jsonb_build_object('kind','create_plan','summary','test','changes','[]'::jsonb,
    'payload',jsonb_build_object('plan',jsonb_build_object('total_weeks',1,'start_date',d),
    'weeks',jsonb_build_array(jsonb_build_object('week_number',1,'phase','Base','start_date',d,
      'is_recovery',false,'sessions','[{"day":"Monday","sport":"run","type":"Easy","template_id":"RUN_Easy_01","duration_minutes":30}]'::jsonb))));
  pid := (public.save_coach_turn(uid,'hello','test','{"mon_duration":60}',payload)->>'proposal_id')::uuid;
  ASSERT (SELECT mon_duration FROM public.users WHERE id = uid) = 60;
  BEGIN
    PERFORM public.apply_plan_proposal(other_user,pid);
    RAISE EXCEPTION 'foreign proposal applied';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  result := public.apply_plan_proposal(uid,pid);
  ASSERT result->>'status' = 'applied';
  PERFORM public.apply_plan_proposal(uid,pid,'undo');
  ASSERT NOT EXISTS (SELECT FROM public.training_plans WHERE user_id = uid);
  pid := (public.save_coach_turn(uid,'again','test','{}',payload)->>'proposal_id')::uuid;
  PERFORM public.apply_plan_proposal(uid,pid);
  SELECT ps.id, tp.updated_at INTO STRICT s,version FROM public.plan_sessions ps JOIN public.plan_weeks pw
    ON pw.id=ps.week_id JOIN public.training_plans tp ON tp.id=pw.plan_id WHERE tp.user_id=uid;
  SELECT id INTO plan_id FROM public.training_plans WHERE user_id = uid;
  -- Revising a pending replacement leaves the live plan intact until Apply.
  payload := payload || jsonb_build_object('base_plan_updated_at',version);
  earlier := (public.save_coach_turn(uid,'rebuild','test','{}',payload)->>'proposal_id')::uuid;
  payload := jsonb_set(payload,'{payload,weeks,0,sessions,0,duration_minutes}','45');
  pid := (public.save_coach_turn(uid,'too easy','test','{}',payload)->>'proposal_id')::uuid;
  ASSERT (SELECT status FROM public.plan_proposals WHERE id=earlier) = 'superseded';
  ASSERT (SELECT duration_minutes FROM public.plan_sessions WHERE id=s) = 30;
  PERFORM public.apply_plan_proposal(uid,pid);
  ASSERT NOT EXISTS (SELECT FROM public.training_plans WHERE id=plan_id);
  ASSERT EXISTS (SELECT FROM public.plan_sessions ps JOIN public.plan_weeks pw ON pw.id=ps.week_id
    JOIN public.training_plans tp ON tp.id=pw.plan_id WHERE tp.user_id=uid AND ps.duration_minutes=45);
  PERFORM public.apply_plan_proposal(uid,pid,'undo');
  ASSERT (SELECT duration_minutes FROM public.plan_sessions WHERE id=s) = 30;

  INSERT INTO public.plan_weeks(plan_id,week_number,phase,start_date)
    VALUES (plan_id,2,'Base',d-35) RETURNING id INTO old_week;
  INSERT INTO public.plan_sessions(week_id,day,sport,type,template_id,duration_minutes)
    VALUES (old_week,'Saturday','run','Easy','RUN_Easy_01',45) RETURNING id INTO old_s;
  PERFORM public.save_workout_feedback(uid,old_s,wid,'RUN_Easy_01','keep');
  INSERT INTO public.plan_sessions(week_id,day,sport,type,template_id,duration_minutes)
    SELECT week_id,'Thursday','swim','Easy','SWIM_Easy_01',40 FROM public.plan_sessions WHERE id=s RETURNING id INTO extra;
  payload := jsonb_build_object('kind','modify_sessions','summary','swap','changes','[]'::jsonb,
    'base_plan_updated_at',version,'payload',jsonb_build_object('operations',jsonb_build_array(
       jsonb_build_object('op','move','session_id',s,'to_day','Friday','to_week_number',1),
       '{"op":"add","week_number":1,"day":"Tuesday","sport":"bike","type":"Tempo","template_id":"BIKE_Tempo_01","duration_minutes":50,"is_brick":false}'::jsonb)));
  pid := (public.save_coach_turn(uid,'move','test','{}',payload)->>'proposal_id')::uuid;
  PERFORM public.apply_plan_proposal(uid,pid);
  ASSERT (SELECT day FROM public.plan_sessions WHERE id = s) = 'Friday';
  BEGIN
    PERFORM public.apply_plan_proposal(uid,pid);
    RAISE EXCEPTION 'double apply';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  PERFORM public.apply_plan_proposal(uid,pid,'undo');
  ASSERT (SELECT day FROM public.plan_sessions WHERE id = s) = 'Monday';
  ASSERT EXISTS (SELECT FROM public.plan_sessions WHERE id = old_s AND feedback='keep' AND matched_workout_id=wid);
  -- Exercise the other two operations and restore the original UUID.
  payload := jsonb_set(payload,'{payload,operations}',jsonb_build_array(
    jsonb_build_object('op','update','session_id',s,'type','Tempo','duration_minutes',45,
      'template_id','RUN_Tempo_01','structure','{"segments":[]}'::jsonb,'notes','test'),
    jsonb_build_object('op','remove','session_id',extra)));
  earlier := (public.save_coach_turn(uid,'change','test','{}',payload)->>'proposal_id')::uuid;
  pid := (public.save_coach_turn(uid,'again','test','{}',payload)->>'proposal_id')::uuid;
  ASSERT (SELECT status FROM public.plan_proposals WHERE id=earlier) = 'superseded';
  PERFORM public.apply_plan_proposal(uid,pid);
  ASSERT NOT EXISTS (SELECT FROM public.plan_sessions WHERE id=extra);
  ASSERT (SELECT duration_minutes FROM public.plan_sessions WHERE id=s) = 45;
  PERFORM public.apply_plan_proposal(uid,pid,'undo');
  ASSERT EXISTS (SELECT FROM public.plan_sessions WHERE id=extra);
  ASSERT (SELECT duration_minutes FROM public.plan_sessions WHERE id=s) = 30;
  pid := (public.save_coach_turn(uid,'dismiss','test','{}',payload)->>'proposal_id')::uuid;
  PERFORM public.apply_plan_proposal(uid,pid,'dismiss');
  ASSERT (SELECT status FROM public.plan_proposals WHERE id=pid) = 'dismissed';
  -- A manual change must invalidate a card. Simulate a base version from a prior transaction.
  pid := (public.save_coach_turn(uid,'stale','test','{}',
    payload || jsonb_build_object('base_plan_updated_at',version-interval '1 second'))->>'proposal_id')::uuid;
  PERFORM public.reorder_sessions(jsonb_build_array(jsonb_build_object('id',s,'day','Sunday',
    'week_id',(SELECT week_id FROM public.plan_sessions WHERE id=s),'order_in_day',0)));
  BEGIN
    PERFORM public.apply_plan_proposal(uid,pid);
    RAISE EXCEPTION 'Stale proposal applied';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  ASSERT (SELECT day FROM public.plan_sessions WHERE id=s)='Sunday';
  -- An ineligible second operation rolls back the first edit.
  payload := jsonb_set(payload,'{payload,operations,1,session_id}',to_jsonb(old_s));
  pid := (public.save_coach_turn(uid,'past','test','{}',payload)->>'proposal_id')::uuid;
  BEGIN
    PERFORM public.apply_plan_proposal(uid,pid);
    RAISE EXCEPTION 'Past session deleted';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  ASSERT (SELECT duration_minutes FROM public.plan_sessions WHERE id=s) = 30;
  ASSERT EXISTS (SELECT FROM public.plan_sessions WHERE id=old_s AND feedback='keep' AND matched_workout_id=wid);
  PERFORM public.sync_health_workout(activity,'[]',true);
  ASSERT EXISTS (SELECT FROM public.plan_sessions WHERE id = old_s AND matched_workout_id IS NULL);
  ASSERT EXISTS (SELECT FROM public.activities WHERE user_id = uid AND external_id = 'first' AND NOT is_duplicate);

  -- Use an explicit older initial timestamp to exercise the real version trigger
  -- even though now() is constant during the test transaction.
  PERFORM set_config('app.uid',other_user::text,true);
  PERFORM set_config('request.jwt.claim.sub',other_user::text,true);
  INSERT INTO public.training_plans(user_id,status,total_weeks,start_date,updated_at)
    VALUES (other_user,'active',1,d,now()-interval '1 day') RETURNING id,updated_at INTO plan_id,version;
  INSERT INTO public.plan_weeks(plan_id,week_number,phase,start_date)
    VALUES (plan_id,1,'Build',d) RETURNING id INTO old_week;
  INSERT INTO public.plan_sessions(week_id,day,sport,type,template_id,duration_minutes)
    VALUES (old_week,'Tuesday','run','Easy','RUN_Easy_01',45) RETURNING id INTO extra;
  payload := jsonb_build_object('kind','modify_sessions','summary','remove','changes','[]'::jsonb,
    'base_plan_updated_at',version,'payload',jsonb_build_object('operations',jsonb_build_array(
       jsonb_build_object('op','remove','session_id',extra))));
  pid := (public.save_coach_turn(other_user,'remove','test','{}',payload)->>'proposal_id')::uuid;
  PERFORM public.reorder_sessions(jsonb_build_array(jsonb_build_object('id',extra,'day','Friday',
    'week_id',old_week,'order_in_day',0)));
  ASSERT (SELECT updated_at FROM public.training_plans WHERE id=plan_id) > version;
  BEGIN
    PERFORM public.apply_plan_proposal(other_user,pid);
    RAISE EXCEPTION 'Stale proposal removed a moved session';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  ASSERT EXISTS (SELECT FROM public.plan_sessions WHERE id=extra AND day='Friday');
  DELETE FROM auth.users WHERE id = uid;
  ASSERT NOT EXISTS (SELECT FROM public.activities WHERE user_id=uid);
  ASSERT NOT EXISTS (SELECT FROM public.plan_proposals WHERE user_id=uid);
END $$;
-- Apply and undo a partial first week over a finished plan. Use local dates
-- so the fixture works on any day, including an empty first Sunday.
DO $$
DECLARE
  uid uuid := gen_random_uuid();
  old_id uuid;
  old_version timestamptz;
  pid uuid;
  d date;
  next_monday date;
  payload jsonb;
BEGIN
  INSERT INTO auth.users(id,email) VALUES (uid,'partial@example.test');
  d := public.coach_today(uid);
  INSERT INTO public.training_plans(user_id,status,total_weeks,start_date,race_date)
    VALUES (uid,'active',1,d-28,d-22) RETURNING id,updated_at INTO old_id,old_version;
  INSERT INTO public.plan_weeks(plan_id,week_number,phase,start_date) VALUES (old_id,1,'Taper',d-28);
  FOR offset_days IN 0..1 LOOP
    d := public.coach_today(uid) + offset_days;
    next_monday := public.session_date(d,'Monday') + 7;
    payload := jsonb_build_object('kind','create_plan','summary','10K','changes','[]'::jsonb,
      'base_plan_updated_at',old_version,'payload',jsonb_build_object(
        'plan',jsonb_build_object('start_date',d,'total_weeks',2,'race_objective','10K','race_date',next_monday+6),
        'weeks',jsonb_build_array(
          jsonb_build_object('week_number',1,'phase','Base','start_date',d,'is_recovery',false,
            'sessions',CASE WHEN offset_days = 0 THEN jsonb_build_array(jsonb_build_object(
              'day',to_char(d,'FMDay'),'sport','run','type','Easy','template_id','RUN_Easy_01','duration_minutes',30))
              ELSE '[]'::jsonb END),
          jsonb_build_object('week_number',2,'phase','Taper','start_date',next_monday,'is_recovery',false,
            'sessions','[{"day":"Sunday","sport":"race","type":"Race","template_id":"RACE_10K","duration_minutes":45}]'::jsonb))));
    pid := (public.save_coach_turn(uid,'plan','ready','{}',payload)->>'proposal_id')::uuid;
    PERFORM public.apply_plan_proposal(uid,pid);
    ASSERT EXISTS (SELECT FROM public.plan_weeks w JOIN public.training_plans p ON p.id=w.plan_id
      WHERE p.user_id=uid AND w.week_number=1 AND w.start_date=d AND p.start_date=d);
    ASSERT EXISTS (SELECT FROM public.plan_weeks w JOIN public.training_plans p ON p.id=w.plan_id
      JOIN public.plan_sessions s ON s.week_id=w.id WHERE p.user_id=uid AND w.week_number=2
      AND w.start_date=next_monday AND public.session_date(w.start_date,s.day)=p.race_date);
    PERFORM public.apply_plan_proposal(uid,pid,'undo');
    ASSERT EXISTS (SELECT FROM public.plan_weeks WHERE plan_id=old_id);
  END LOOP;
END $$;
ROLLBACK;
