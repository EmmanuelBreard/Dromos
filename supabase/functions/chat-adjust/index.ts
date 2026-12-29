import {
  completion,
  corsHeaders,
  json,
  localDate,
  MODEL,
  rateLimit,
  serve,
} from "../_shared/coach-api.ts";
import {
  addDays,
  isPlanFinished,
  library,
  profileUpdates,
  proposalFallbackNotice,
  responseFormat,
  sessionDate,
  validateProposal,
} from "../_shared/plan-validation.ts";
import { laps, workoutHistory } from "../_shared/workouts.ts";
import prompt from "./prompts/coach-chat-v0-prompt.ts";
import { coachStream } from "./stream.ts";

serve(async (req, { db, userId, url }) => {
  const body = await req.json().catch(() => null);
  const intake = body?.intake === true;
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if ((!intake && !message) || [...message].length > 1000 || (intake && message)) {
    return json({ error: "Enter a message up to 1000 characters." }, 400);
  }
  const blocked = await rateLimit(db, userId, "coach");
  if (blocked) return blocked;

  const [profile, planResult, history, lib] = await Promise.all([
    db.from("users").select(
      "timezone,race_objective,race_date,time_objective_minutes,vma,ftp,css_seconds_per100m,max_hr,experience_years,current_weekly_hours,swim_days,bike_days,run_days,mon_duration,tue_duration,wed_duration,thu_duration,fri_duration,sat_duration,sun_duration",
    ).eq("id", userId).single(),
    db.from("training_plans").select(
      "status,updated_at,start_date,race_date,race_objective,total_weeks,plan_weeks(week_number,start_date,phase,is_recovery,plan_sessions(id,day,sport,type,template_id,duration_minutes,notes,matched_workout_id,matched_activity_id,feedback))",
    ).eq("user_id", userId).maybeSingle(),
    db.from("chat_messages").select("role,content").eq("user_id", userId).eq("coach_turn", true)
      .order("created_at", { ascending: false }).limit(40),
    library(url),
  ]);
  if (!profile.data || planResult.error || history.error) throw new Error("Context unavailable");
  const today = localDate(profile.data.timezone);
  const { activities, baseline } = await workoutHistory(db, userId, today);
  const plan = planResult.data;
  // Never include legacy link IDs or previous generated feedback in the model input.
  const protectedSessions = new Set<string>();
  const current = plan && {
    ...plan,
    plan_weeks: plan.plan_weeks.map((w) => ({
      ...w,
      plan_sessions: w.plan_sessions.map(({ matched_activity_id, feedback, ...s }) => {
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
          segments: nearToday ? lib.get(s.template_id)?.segments : undefined,
        };
      }),
    })),
  };
  const matched = new Set(
    current?.plan_weeks.flatMap((w) => w.plan_sessions.map((s) => s.matched_workout_id)),
  );
  const recent = activities.filter((a) => matched.has(a.id)).slice(0, 3);
  const lapIds = [...new Set([...recent, ...activities.slice(0, 3)].map((a) => a.id))];
  const splits = lapIds.length ? await laps(db, lapIds) : { data: [], error: null };
  if (splits.error) throw splits.error;
  const planFinished = isPlanFinished(current, today);
  const hasLivePlan = current?.status === "active" && !planFinished;
  const context = {
    today,
    profile: profile.data,
    plan: planFinished && current
      ? {
        status: "completed",
        start_date: current.start_date,
        race_date: current.race_date,
        race_objective: current.race_objective,
        total_weeks: current.total_weeks,
      }
      : current,
    baseline_90_days: baseline,
    recent_workouts: activities.slice(0, 16),
    last_three_completed: recent,
    laps: splits.data,
    templates_with_minutes: [...lib.values()].map((t) => [t.template_id, t.duration_minutes]),
  };
  const upstream = await completion({
    max_completion_tokens: 32768,
    stream: true,
    stream_options: { include_usage: true },
    response_format: responseFormat,
    messages: [
      { role: "system", content: prompt },
      { role: "user", content: JSON.stringify(context) },
      ...history.data.reverse(),
      { role: "user", content: intake ? "Open the first-plan intake." : message },
    ],
  }, req.signal);
  if (!upstream.ok || !upstream.body) {
    console.error("Coach unavailable", MODEL, upstream.status);
    return json({ error: "Coach unavailable. Please try again." }, 502);
  }

  const stream = coachStream(
    async (raw, sent) => {
      let reply = sent, proposal: ReturnType<typeof validateProposal> | null = null;
      let updates: Record<string, unknown> = {};
      try {
        const turn = JSON.parse(raw);
        if (
          typeof turn.reply !== "string" || !turn.reply.trim() || !turn.reply.startsWith(sent)
        ) throw new Error("Invalid reply");
        reply = turn.reply;
        if (!hasLivePlan && !intake) {
          updates = profileUpdates(turn.profile_updates, today);
        }
        if (turn.proposal !== null) {
          if (intake) throw new Error("Unexpected proposal");
          proposal = validateProposal(turn.proposal, current, today, lib, protectedSessions);
          if (proposal.payload.plan) {
            const target = proposal.payload.plan;
            const profileWithAnswers = {
              ...profile.data,
              ...updates,
              race_objective: target.race_objective,
              race_date: target.race_date,
            };
            const availability = [
              profileWithAnswers.swim_days,
              profileWithAnswers.bike_days,
              profileWithAnswers.run_days,
            ];
            if (
              !availability.some((d) => Array.isArray(d) && d.length) ||
              (!baseline.length && profileWithAnswers.current_weekly_hours == null)
            ) {
              throw new Error("Missing intake information");
            }
          }
        }
      } catch (error) {
        proposal = null;
        // Model output can contain health data. Log only the failure category.
        console.warn(
          JSON.stringify({
            event: "coach-validation",
            reason: error instanceof Error && error.name === "Error"
              ? error.message
              : error instanceof Error
              ? error.name
              : "invalid",
          }),
        );
        reply += (reply ? "\n\n" : "") + proposalFallbackNotice(message, reply);
      }
      const saved = await db.rpc("save_coach_turn", {
        p_user_id: userId,
        p_message: intake ? null : message,
        p_reply: reply,
        p_profile: updates,
        p_proposal: proposal,
      });
      if (saved.error || !saved.data) throw new Error("Unable to save turn");
      return {
        reply,
        card: proposal
          ? { ...saved.data, kind: proposal.kind, summary: proposal.summary, changes: proposal.changes }
          : undefined,
      };
    },
    (counts) =>
      console.log(
        JSON.stringify({ event: "chat-adjust-tokens", model: MODEL, user_id: userId, ...counts }),
      ),
  );
  return new Response(upstream.body.pipeThrough(stream), {
    headers: {
      ...corsHeaders,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });
});
