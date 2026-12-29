import type { SupabaseClient } from "npm:@supabase/supabase-js@2.90.1";
import { addDays, mondayOf, type Profile } from "./planner-context.ts";

// Explicit projection keeps route, device and source identifiers out of model context.
// Some athletes also have another app copying legacy workouts into Apple Health.
export function workouts(db: SupabaseClient, userId: string) {
  return db.from("activities")
    .select(
      "id,activity_type,normalized_sport,start_date_local,duration_seconds,distance_meters,average_speed,average_heartrate,max_heartrate,average_watts,average_cadence",
    )
    .eq("user_id", userId).eq("source", "healthkit").eq("is_deleted", false).eq("is_duplicate", false)
    .or("source_bundle_id.is.null,source_bundle_id.not.ilike.*strava*");
}
export function laps(db: SupabaseClient, ids: string[]) {
  return db.from("activity_laps")
    .select(
      "activity_id,lap_index,elapsed_time,moving_time,distance,average_speed,average_cadence,average_watts,average_heartrate,max_heartrate",
    )
    .in("activity_id", ids).order("lap_index");
}

export async function workoutHistory(
  db: SupabaseClient,
  userId: string,
  today: string,
  profile: Profile = {},
) {
  const { data, error } = await workouts(db, userId)
    .gte("start_date_local", addDays(today, -89)).lt("start_date_local", addDays(today, 1))
    .order("start_date_local", { ascending: false });
  if (error) throw error;
  const totals: Record<
    string,
    {
      count: number;
      seconds: number;
      meters: number;
      hr: number;
      hrCount: number;
      speed: number;
      speedCount: number;
    }
  > = {};
  for (const a of data) {
    const group = a.normalized_sport ?? "other";
    const t = totals[group] ??= {
      count: 0,
      seconds: 0,
      meters: 0,
      hr: 0,
      hrCount: 0,
      speed: 0,
      speedCount: 0,
    };
    t.count++;
    t.seconds += a.duration_seconds;
    t.meters += a.distance_meters ?? 0;
    if (a.average_heartrate) {
      t.hr += a.average_heartrate;
      t.hrCount++;
    }
    if (a.average_speed) {
      t.speed += a.average_speed;
      t.speedCount++;
    }
  }
  const baseline = Object.entries(totals).map(([sport, t]) => ({
    sport,
    workouts: t.count,
    weekly_hours: +(t.seconds * 7 / 90 / 3600).toFixed(2),
    km: +(t.meters / 1000).toFixed(1),
    mean_bpm: t.hrCount ? Math.round(t.hr / t.hrCount) : null,
    mean_speed_mps: t.speedCount ? +(t.speed / t.speedCount).toFixed(2) : null,
  }));
  return { baseline, activities: data, metrics: athleteMetrics(data, today, profile) };
}

export function paceAnchors(profile: Profile) {
  const anchors: { vma_paces_sec_km?: Record<string, number>; goal_pace_sec_km?: number } = {};
  const vma = Number(profile.vma);
  if (vma > 0) {
    anchors.vma_paces_sec_km = Object.fromEntries(
      [65, 75, 85, 90, 95].map((pct) => [pct, Math.round(360000 / (vma * pct))]),
    );
  }
  // Multisport finish times are not run pace targets.
  const km = new Map([["5K", 5], ["10K", 10], ["Half Marathon", 21.0975], ["Marathon", 42.195]])
    .get(String(profile.race_objective));
  const minutes = Number(profile.time_objective_minutes);
  if (km && minutes > 0) anchors.goal_pace_sec_km = Math.round(minutes * 60 / km);
  return anchors;
}

type Activity = {
  start_date_local: string;
  normalized_sport: string | null;
  duration_seconds: number;
  distance_meters: number | null;
};

function athleteMetrics(data: Activity[], today: string, profile: Profile) {
  const rows = data.map((a) => ({
    date: a.start_date_local.slice(0, 10),
    sport: a.normalized_sport ?? "other",
    seconds: a.duration_seconds,
    km: a.distance_meters == null ? null : a.distance_meters / 1000,
  }));
  type Rows = typeof rows;
  const seconds = (list: Rows) => list.reduce((sum, a) => sum + a.seconds, 0);
  const km = (list: Rows) => list.reduce((sum, a) => sum + (a.km ?? 0), 0);
  const round = (n: number) => +n.toFixed(2);
  const summarize = (list: Rows, days: number) => ({
    sessions: list.length,
    km: round(km(list)),
    min: round(seconds(list) / 60),
    weekly_hours: round(seconds(list) * 7 / (3600 * days)),
  });
  const start7 = addDays(today, -6), start28 = addDays(today, -27);
  function sportMetrics(sport: string) {
    const all = rows.filter((a) => a.sport === sport);
    if (!all.length) return undefined;
    const month = all.filter((a) => a.date >= start28);
    const week = month.filter((a) => a.date >= start7);
    const valid = month.filter((a) => a.seconds > 0 && (a.km ?? 0) > 0);
    return {
      d7: summarize(week, 7),
      d28: summarize(month, 28),
      d90: summarize(all, 90),
      longest_28d_min: round(Math.max(0, ...month.map((a) => a.seconds)) / 60),
      longest_28d_km: round(Math.max(0, ...month.map((a) => a.km ?? 0))),
      ...(sport === "run"
        ? {
          recent_pace_sec_km: valid.length ? Math.round(seconds(valid) / km(valid)) : null,
        }
        : {}),
    };
  }
  const monday = mondayOf(today);
  const week = rows.filter((a) => a.date >= monday);
  const minutes = (sport: string) => round(seconds(week.filter((a) => a.sport === sport)) / 60);
  return {
    as_of: today,
    run: sportMetrics("run"),
    bike: sportMetrics("bike"),
    swim: sportMetrics("swim"),
    week_to_date: {
      run_min: minutes("run"),
      run_km: round(km(week.filter((a) => a.sport === "run"))),
      bike_min: minutes("bike"),
      swim_min: minutes("swim"),
      sessions: week.length,
    },
    recent7: rows.filter((a) => a.date >= start7)
      .map((a) => [a.date, a.sport, round(a.seconds / 60), a.km == null ? null : round(a.km)]),
    anchors: paceAnchors(profile),
  };
}
