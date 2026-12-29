import { completion, json, localDate, rateLimit, serve } from "../_shared/coach-api.ts";
import { addDays, library, sessionDate, summarizeStructure } from "../_shared/plan-validation.ts";
import {
  laps,
  runQualityEvidence,
  segments,
  workoutDetails,
  workoutHistory,
} from "../_shared/workouts.ts";
import { coachTurn } from "./turn.ts";

serve(async (req, { db, userId, url }) => {
  const body = await req.json().catch(() => null);
  const intake = body?.intake === true;
  const supportsStatus = body?.supports_status === true ||
    req.headers.get("x-dromos-stream-version") === "2";
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if ((!intake && !message) || [...message].length > 1000 || (intake && message)) {
    return json({ error: "Enter a message up to 1000 characters." }, 400);
  }
  const blocked = await rateLimit(db, userId, "coach");
  if (blocked) return blocked;

  const [profile, planResult, history, lib] = await Promise.all([
    db.from("users").select(
      "timezone,race_objective,race_date,time_objective_minutes,preferred_hard_days,vma,ftp,css_seconds_per100m,max_hr,experience_years,current_weekly_hours,swim_days,bike_days,run_days,mon_duration,tue_duration,wed_duration,thu_duration,fri_duration,sat_duration,sun_duration",
    ).eq("id", userId).single(),
    db.from("training_plans").select(
      "status,updated_at,start_date,race_date,race_objective,total_weeks,plan_weeks(week_number,start_date,phase,is_recovery,plan_sessions(id,day,sport,type,template_id,structure,duration_minutes,notes,matched_workout_id,matched_activity_id,feedback))",
    ).eq("user_id", userId).maybeSingle(),
    db.from("chat_messages").select("role,content").eq("user_id", userId).eq("coach_turn", true)
      .order("created_at", { ascending: false }).limit(40),
    library(url),
  ]);
  if (!profile.data || planResult.error || history.error) throw new Error("Context unavailable");
  const today = localDate(profile.data.timezone);
  const { activities, baseline, metrics } = await workoutHistory(db, userId, today, profile.data);
  const plan = planResult.data;
  // Never include legacy link IDs or previous generated feedback in the model input.
  const protectedSessions = new Set<string>();
  const current = plan && {
    ...plan,
    plan_weeks: plan.plan_weeks.map((w) => ({
      ...w,
      plan_sessions: w.plan_sessions.map(({ matched_activity_id, feedback, structure, ...s }) => {
        const date = sessionDate(w.start_date, s.day);
        if (matched_activity_id || feedback) protectedSessions.add(s.id);
        const completed = !!s.matched_workout_id ||
          (["run", "bike", "swim"].includes(s.sport) &&
            activities.some((a) =>
              a.normalized_sport === s.sport && a.start_date_local.startsWith(date)
            ));
        const nearToday = date >= addDays(today, -1) && date <= addDays(today, 1);
        return {
          ...s,
          date,
          completed,
          protected: protectedSessions.has(s.id),
          segments: nearToday ? (structure?.segments ?? lib.get(s.template_id)?.segments) : undefined,
          structure_summary: s.template_id.startsWith("CUSTOM_") && structure?.segments?.length
            ? summarizeStructure(structure, s.sport, profile.data)
            : undefined,
        };
      }),
    })),
  };
  const matched = new Set(
    current?.plan_weeks.flatMap((w) => w.plan_sessions.map((s) => s.matched_workout_id)),
  );
  const recent = activities.filter((a) => matched.has(a.id)).slice(0, 3);
  const lapIds = new Set([...recent, ...activities.slice(0, 3)].map((a) => a.id));
  const start28 = addDays(today, -27);
  const runIds = new Set(
    activities.filter((a) => a.normalized_sport === "run" && a.start_date_local >= start28)
      .map((a) => a.id),
  );
  const ids = [...new Set([...lapIds, ...runIds])];
  const empty = { data: [], error: null };
  const [splits, recorded] = ids.length
    ? await Promise.all([laps(db, ids), segments(db, ids)])
    : [empty, empty];
  if (splits.error) throw splits.error;
  if (recorded.error) throw recorded.error;
  const runLaps = splits.data.filter((lap) => runIds.has(lap.activity_id));
  const runSegments = recorded.data.filter((s) => runIds.has(s.activity_id));
  if (metrics.run && (runLaps.length || runSegments.length)) {
    Object.assign(metrics.run, {
      quality_28d: runQualityEvidence(activities, runLaps, today, profile.data, runSegments),
    });
  }
  const orderedHistory = [...history.data].reverse();
  const context = {
    today,
    profile: profile.data,
    plan: current,
    baseline_90_days: baseline,
    metrics,
    recent_workouts: activities.slice(0, 16),
    last_three_completed: recent,
    ...workoutDetails(
      activities.filter((a) => lapIds.has(a.id)),
      splits.data,
      recorded.data,
      { monthPace: metrics.run?.recent_pace_sec_km, vma: profile.data.vma },
    ),
  };
  return coachTurn({
    db,
    completion,
    signal: req.signal,
    userId,
    intake,
    supportsStatus,
    message,
    orderedHistory,
    context,
    lib,
    protectedSessions,
  });
});
