import {
  completion,
  json as jsonResponse,
  localDate,
  MODEL,
  rateLimit,
  serve,
} from "../_shared/coach-api.ts";
import { laps as activityLaps, workouts } from "../_shared/workouts.ts";
import { sessionDate } from "../_shared/plan-validation.ts";
import promptTemplate from "./prompts/session-feedback-v0-prompt.ts";

interface PlanSessionRow {
  id: string;
  day: string;
  sport: string;
  type: string;
  duration_minutes: number;
  matched_workout_id: string | null;
  order_in_day: number;
  week_id: string;
  template_id: string | null;
  plan_weeks: {
    id: string;
    phase: string;
    is_recovery: boolean;
    week_number: number;
    start_date: string;
    plan_id: string;
    training_plans: {
      user_id: string;
    };
  };
}

interface ActivityRow {
  id: string;
  normalized_sport: string | null;
  duration_seconds: number;
  distance_meters: number | null;
  start_date_local: string;
  average_speed: number | null;
  average_heartrate: number | null;
  average_watts: number | null;
}

interface UserProfileRow {
  timezone: string | null;
  race_objective: string | null;
  race_date: string | null;
  experience_years: number | null;
  vma: number | null;
  css_seconds_per100m: number | null;
  ftp: number | null;
}

interface LapRow {
  lap_index: number;
  elapsed_time: number;
  moving_time: number;
  distance: number | null;
  average_speed: number | null;
  average_cadence: number | null;
  average_watts: number | null;
  average_heartrate: number | null;
  max_heartrate: number | null;
}

interface WeekSessionRow {
  id: string;
  day: string;
  sport: string;
  type: string;
  duration_minutes: number;
  matched_workout_id: string | null;
  order_in_day: number;
}

// ── Workout Library Types ────────────────────────────────────────────────────

interface WorkoutSegment {
  label: string;
  duration_minutes?: number;
  distance_meters?: number;
  ftp_pct?: number;
  mas_pct?: number;
  pace?: string;
  repeats?: number;
  segments?: WorkoutSegment[];
  recovery?: WorkoutSegment;
  rest_seconds?: number;
}

interface WorkoutTemplate {
  template_id: string;
  duration_minutes: number;
  segments: WorkoutSegment[];
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Map day name to offset from Monday (0-indexed). */
const dayOffsets: Record<string, number> = {
  Mon: 0,
  Tue: 1,
  Wed: 2,
  Thu: 3,
  Fri: 4,
  Sat: 5,
  Sun: 6,
};

/**
 * Format sport-specific pace from average_speed (m/s).
 * - Run: min:sec/km
 * - Bike: km/h
 * - Swim: min:sec/100m
 */
function formatPace(sport: string, avgSpeedMs: number | null): string {
  if (avgSpeedMs == null || avgSpeedMs <= 0) return "N/A";

  switch (sport) {
    case "run": {
      // m/s → sec/km → min:sec/km
      const secPerKm = 1000 / avgSpeedMs;
      let min = Math.floor(secPerKm / 60);
      let sec = Math.round(secPerKm % 60);
      if (sec === 60) {
        sec = 0;
        min += 1;
      }
      return `${min}:${String(sec).padStart(2, "0")}/km`;
    }
    case "bike": {
      // m/s → km/h
      const kmh = avgSpeedMs * 3.6;
      return `${kmh.toFixed(1)} km/h`;
    }
    case "swim": {
      // m/s → sec/100m → min:sec/100m
      const secPer100m = 100 / avgSpeedMs;
      let min = Math.floor(secPer100m / 60);
      let sec = Math.round(secPer100m % 60);
      if (sec === 60) {
        sec = 0;
        min += 1;
      }
      return `${min}:${String(sec).padStart(2, "0")}/100m`;
    }
    default:
      return "N/A";
  }
}

/**
 * Format lap data for the prompt.
 * Each lap line includes duration, HR (if available), sport-specific metric, and distance.
 * Rest is inferred from elapsed_time vs moving_time difference per lap.
 */
function formatLaps(laps: LapRow[], sport: string): string {
  if (!laps || laps.length === 0) return "No lap data available.";

  return laps.map((lap) => {
    const parts: string[] = [];

    // Duration: format moving_time as M:SS
    let durMin = Math.floor(lap.moving_time / 60);
    let durSec = Math.round(lap.moving_time % 60);
    if (durSec === 60) {
      durSec = 0;
      durMin += 1;
    }
    parts.push(`${durMin}:${String(durSec).padStart(2, "0")}`);

    // HR: avg bpm if available
    if (lap.average_heartrate != null) {
      parts.push(`avg ${Math.round(lap.average_heartrate)} bpm`);
    }

    // Sport-specific metric
    switch (sport) {
      case "run":
        parts.push(formatPace("run", lap.average_speed));
        break;
      case "bike":
        if (lap.average_watts != null) {
          parts.push(`${Math.round(lap.average_watts)} W`);
        }
        break;
      case "swim":
        parts.push(formatPace("swim", lap.average_speed));
        break;
    }

    // Distance: km for run/bike, meters for swim
    if (lap.distance != null) {
      if (sport === "swim") {
        parts.push(`${Math.round(lap.distance)} m`);
      } else {
        parts.push(`${(lap.distance / 1000).toFixed(2)} km`);
      }
    }

    let line = `Lap ${lap.lap_index + 1}: ${parts.join(", ")}`;

    // Append rest indicator if elapsed_time significantly exceeds moving_time
    const rest = lap.elapsed_time - lap.moving_time;
    if (rest > 10) {
      line += ` (includes ${Math.round(rest)}s rest)`;
    }

    return line;
  }).join("\n");
}

/**
 * Format weekly sessions context for the prompt.
 * Each session: "Mon: Easy Swim 45 min [completed]" / "[missed]" / "[upcoming]"
 */
function formatWeekSessions(
  sessions: WeekSessionRow[],
  weekStartDate: string,
  today: Date,
): string {
  if (!sessions || sessions.length === 0) return "No sessions this week.";

  // Parse week start date
  const weekStart = new Date(sessionDate(weekStartDate, "Monday"));

  const lines = sessions
    .sort((a, b) => {
      const dayDiff = (dayOffsets[a.day.slice(0, 3)] ?? 0) - (dayOffsets[b.day.slice(0, 3)] ?? 0);
      return dayDiff !== 0 ? dayDiff : a.order_in_day - b.order_in_day;
    })
    .map((s) => {
      const offset = dayOffsets[s.day.slice(0, 3)] ?? 0;
      const sessionDate = new Date(weekStart);
      sessionDate.setUTCDate(sessionDate.getUTCDate() + offset);

      let status: string;
      if (s.matched_workout_id != null) {
        status = "[completed]";
      } else if (sessionDate < today) {
        // "pending" rather than "missed" — the session may just not be synced yet
        status = "[pending]";
      } else {
        status = "[upcoming]";
      }

      const sportLabel = s.sport.charAt(0).toUpperCase() + s.sport.slice(1);
      return `${s.day}: ${s.type} ${sportLabel} ${s.duration_minutes} min ${status}`;
    });

  return lines.join("\n");
}

/**
 * Fetch the workout library from Supabase Storage and index by template_id.
 * Returns an empty map on failure (non-critical — feedback still works without it).
 */
async function fetchWorkoutLibrary(): Promise<Map<string, WorkoutTemplate>> {
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    if (!supabaseUrl) return new Map();
    const url = `${supabaseUrl}/storage/v1/object/public/static-assets/workout-library.json`;
    const res = await fetch(url);
    if (!res.ok) return new Map();
    const lib = await res.json();
    if (!lib || typeof lib !== "object") return new Map();
    const map = new Map<string, WorkoutTemplate>();
    for (const sport of ["swim", "bike", "run"]) {
      for (const t of lib[sport] ?? []) {
        map.set(t.template_id, t);
      }
    }
    return map;
  } catch (err) {
    console.error("Workout library fetch warning:", err instanceof Error ? err.message : String(err));
    return new Map();
  }
}

/**
 * Format a single non-repeat segment's intensity label.
 * Bike: watts from FTP. Run: km/h + pace from VMA. Swim: pace label.
 */
function formatSegmentIntensity(
  seg: WorkoutSegment,
  sport: string,
  profile: UserProfileRow | null,
): string {
  if (sport === "bike") {
    if (seg.ftp_pct != null && profile?.ftp != null) {
      return `@${Math.round(seg.ftp_pct / 100 * profile.ftp)}W`;
    }
    if (seg.ftp_pct != null) return `@${seg.ftp_pct}% FTP`;
    return "";
  }

  if (sport === "run") {
    if (seg.mas_pct != null && profile?.vma != null) {
      const speedKmh = Math.round(seg.mas_pct / 100 * profile.vma * 10) / 10;
      const speedMs = seg.mas_pct / 100 * profile.vma / 3.6;
      const pace = formatPace("run", speedMs);
      return `@${speedKmh.toFixed(1)} km/h (${pace})`;
    }
    if (seg.mas_pct != null) return `@${seg.mas_pct}% VMA`;
    return "";
  }

  // Swim: use pace label
  if (seg.pace) return `${seg.pace} pace`;
  return "";
}

/**
 * Format a single segment (non-repeat) with its duration/distance and intensity.
 */
function formatSingleSegment(
  seg: WorkoutSegment,
  sport: string,
  profile: UserProfileRow | null,
): string {
  const intensity = formatSegmentIntensity(seg, sport, profile);
  const label = seg.label.charAt(0).toUpperCase() + seg.label.slice(1);

  if (sport === "swim") {
    // Swim: distance-based or duration-based with pace label
    if (seg.distance_meters != null) {
      return `${label} ${seg.distance_meters}m ${intensity}`.trim();
    }
    if (seg.duration_minutes != null) {
      return `${label} ${seg.duration_minutes}min ${intensity}`.trim();
    }
    return `${label} ${intensity}`.trim();
  }

  // Bike / Run: always duration-based with @intensity
  if (seg.duration_minutes != null) {
    return `${label} ${seg.duration_minutes}min ${intensity}`.trim();
  }
  return `${label} ${intensity}`.trim();
}

/**
 * Format a repeat block: "4x8min @240W / 3min recovery @156W"
 */
function formatRepeatSegment(
  seg: WorkoutSegment,
  sport: string,
  profile: UserProfileRow | null,
): string {
  const repeats = seg.repeats ?? 1;
  const workSeg = seg.segments?.[0];
  if (!workSeg) return "";

  // Work portion
  let workPart: string;
  if (sport === "swim" && workSeg.distance_meters != null) {
    const intensity = formatSegmentIntensity(workSeg, sport, profile);
    workPart = `${repeats}\u00d7${workSeg.distance_meters}m ${intensity}`.trim();
  } else if (workSeg.duration_minutes != null) {
    const intensity = formatSegmentIntensity(workSeg, sport, profile);
    workPart = `${repeats}\u00d7${workSeg.duration_minutes}min ${intensity}`.trim();
  } else {
    return "";
  }

  // Recovery portion
  if (sport === "swim" && seg.rest_seconds != null) {
    return `${workPart} / ${seg.rest_seconds}s rest`;
  }
  if (seg.recovery) {
    const recIntensity = formatSegmentIntensity(seg.recovery, sport, profile);
    if (seg.recovery.duration_minutes != null) {
      return `${workPart} / ${seg.recovery.duration_minutes}min recovery ${recIntensity}`.trim();
    }
  }

  return workPart;
}

/**
 * Format the planned workout structure as a compact single-line string.
 * Segments joined with " → " for readability.
 * Returns empty string if template is null.
 *
 * Examples:
 * - Bike: Warmup 15min @156W → 4×8min @240W / 3min recovery @156W → Cooldown 10min @156W
 * - Run: Warmup 15min @12.0 km/h (5:00/km) → 2×20min @14.4 km/h (4:10/km) / 3min recovery @11.2 km/h (5:21/km) → Cooldown 10min @11.2 km/h (5:21/km)
 * - Swim: Warmup 300m slow pace → 10×100m medium pace / 20s rest → Cooldown 200m slow pace
 */
function formatPlannedWorkout(
  template: WorkoutTemplate,
  sport: string,
  profile: UserProfileRow | null,
): string {
  if (!template?.segments?.length) return "";

  const parts = template.segments.map((seg) => {
    if (seg.repeats != null && seg.repeats > 1) {
      return formatRepeatSegment(seg, sport, profile);
    }
    return formatSingleSegment(seg, sport, profile);
  }).filter(Boolean);

  return parts.join(" \u2192 ");
}

// ── Main handler ──────────────────────────────────────────────────────────────

serve(async (req, { db, userId }) => {
  const body = await req.json().catch(() => null);
  const planSessionId = body?.plan_session_id;
  const activityId = body?.activity_id;
  if (typeof planSessionId !== "string" || typeof activityId !== "string") {
    return jsonResponse({ error: "Provide a session and workout ID." }, 400);
  }
  const { data: sessionData, error: sessionFetchError } = await db
    .from("plan_sessions")
    .select(
      "id,day,sport,type,duration_minutes,matched_workout_id,feedback,order_in_day,week_id,template_id,plan_weeks!inner(id,phase,is_recovery,week_number,start_date,plan_id,training_plans!inner(user_id))",
    )
    .eq("id", planSessionId).eq("plan_weeks.training_plans.user_id", userId).single();
  if (sessionFetchError || !sessionData) return jsonResponse({ error: "Session not found" }, 404);
  const session = sessionData as unknown as PlanSessionRow;
  if (session.plan_weeks.training_plans.user_id !== userId) {
    return jsonResponse({ error: "Session not found" }, 404);
  }
  if (session.matched_workout_id === activityId && sessionData.feedback) {
    return jsonResponse({ skipped: true });
  }
  const activityResult = await workouts(db, userId).eq("id", activityId).single();
  if (activityResult.error || !activityResult.data) {
    return jsonResponse({ error: "Workout not found" }, 404);
  }
  const activity = activityResult.data as unknown as ActivityRow;
  const weekStartDate = session.plan_weeks.start_date;
  if (
    !["run", "bike", "swim"].includes(session.sport) || session.sport !== activity.normalized_sport ||
    !activity.start_date_local.startsWith(sessionDate(weekStartDate, session.day))
  ) {
    return jsonResponse({ error: "Workout does not match the session." }, 409);
  }
  const blocked = await rateLimit(db, userId, "feedback");
  if (blocked) return blocked;
  const [profileResult, weekSessionsResult, lapsResult, workoutLibrary] = await Promise.all([
    db.from("users").select(
      "timezone,race_objective,race_date,experience_years,vma,css_seconds_per100m,ftp",
    ).eq("id", userId).single(),
    db.from("plan_sessions").select("id,day,sport,type,duration_minutes,matched_workout_id,order_in_day")
      .eq("week_id", session.week_id),
    activityLaps(db, [activityId]),
    fetchWorkoutLibrary(),
  ]);
  const profile = profileResult.data as UserProfileRow | null;
  const weekSessions = weekSessionsResult.data ?? [];
  const laps = lapsResult.data ?? [];
  // Look up planned workout template (if assigned)
  const template = session.template_id ? workoutLibrary.get(session.template_id) ?? null : null;
  const plannedWorkout = template ? formatPlannedWorkout(template, session.sport, profile) : "";

  // 9. Build the rendered prompt
  const today = new Date(localDate(profile?.timezone));

  // Format CSS for the prompt
  let cssFormatted = "N/A";
  if (profile?.css_seconds_per100m != null) {
    let cssMin = Math.floor(profile.css_seconds_per100m / 60);
    let cssSec = Math.round(profile.css_seconds_per100m % 60);
    if (cssSec === 60) {
      cssSec = 0;
      cssMin += 1;
    }
    cssFormatted = `${cssMin}:${String(cssSec).padStart(2, "0")}`;
  }

  const movingTimeMin = Math.round(activity.duration_seconds / 60);
  const distanceKm = activity.distance_meters != null
    ? (activity.distance_meters / 1000).toFixed(2)
    : "N/A";
  const avgHr = activity.average_heartrate != null
    ? Math.round(activity.average_heartrate).toString()
    : "N/A";
  const formattedPace = formatPace(session.sport, activity.average_speed);
  const avgWatts = activity.average_watts != null
    ? Math.round(activity.average_watts).toString()
    : "N/A";

  const renderedPrompt = promptTemplate
    .replace("{{race_objective}}", profile?.race_objective ?? "N/A")
    .replace("{{race_date}}", profile?.race_date ?? "N/A")
    .replace("{{experience_years}}", profile?.experience_years?.toString() ?? "N/A")
    .replace("{{vma}}", profile?.vma?.toString() ?? "N/A")
    .replace("{{ftp}}", profile?.ftp?.toString() ?? "N/A")
    .replace("{{css}}", cssFormatted)
    .replace("{{phase}}", session.plan_weeks.phase)
    .replace("{{week_number}}", session.plan_weeks.week_number.toString())
    .replace("{{is_recovery}}", session.plan_weeks.is_recovery ? "Yes" : "No")
    .replace("{{week_sessions}}", formatWeekSessions(weekSessions, weekStartDate, today))
    .replace("{{sport}}", session.sport)
    .replace("{{type}}", session.type)
    .replace("{{planned_duration}}", session.duration_minutes.toString())
    .replace("{{planned_workout}}", plannedWorkout)
    .replace("{{moving_time_min}}", movingTimeMin.toString())
    .replace("{{distance_km}}", distanceKm)
    .replace("{{avg_hr}}", avgHr)
    .replace("{{formatted_pace}}", formattedPace)
    .replace("{{avg_watts}}", avgWatts)
    .replace("{{laps}}", formatLaps(laps, session.sport));

  const response = await completion({
    max_completion_tokens: 1024,
    messages: [{ role: "system", content: renderedPrompt }, {
      role: "user",
      content: "Please provide feedback for this session.",
    }],
  }, req.signal);
  if (!response.ok) return jsonResponse({ error: "Coach unavailable. Please try again." }, 502);
  const result = await response.json();
  console.log(
    JSON.stringify({
      event: "session-feedback-tokens",
      model: MODEL,
      user_id: userId,
      prompt_tokens: result.usage?.prompt_tokens,
      completion_tokens: result.usage?.completion_tokens,
    }),
  );
  const feedback = result.choices?.[0]?.message?.content?.trim();
  if (!feedback || result.choices[0].finish_reason !== "stop") {
    return jsonResponse({ error: "Incomplete feedback." }, 502);
  }
  // Recheck the workout and schedule inside the same transaction as the match.
  const { error } = await db.rpc("save_workout_feedback", {
    p_user_id: userId,
    p_session_id: planSessionId,
    p_activity_id: activityId,
    p_template_id: session.template_id,
    p_feedback: feedback,
  });
  if (error) return jsonResponse({ error: "Unable to match this workout. Please refresh." }, 409);
  return jsonResponse({ feedback });
});
