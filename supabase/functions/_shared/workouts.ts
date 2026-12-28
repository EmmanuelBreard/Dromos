import type { SupabaseClient } from "npm:@supabase/supabase-js@2.90.1";
import { addDays } from "./plan-validation.ts";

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

export async function workoutHistory(db: SupabaseClient, userId: string, today: string) {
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
  return { baseline, activities: data };
}
