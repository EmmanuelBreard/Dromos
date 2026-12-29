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
  const anchors: {
    vma_kmh?: number;
    vma_paces_sec_km?: Record<string, number>;
    goal_pace_sec_km?: number;
  } = {};
  const vma = Number(profile.vma);
  if (vma > 0) {
    anchors.vma_kmh = vma;
    anchors.vma_paces_sec_km = Object.fromEntries(
      [65, 70, 75, 80, 85, 87, 88, 90, 95, 98, 100].map((pct) => [
        pct,
        Math.round(360000 / (vma * pct)),
      ]),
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
  id: string;
  start_date_local: string;
  normalized_sport: string | null;
  duration_seconds: number;
  distance_meters: number | null;
  average_heartrate?: number | null;
};

type Lap = {
  activity_id: string;
  lap_index: number;
  distance: number | null;
  moving_time: number;
  average_heartrate?: number | null;
  max_heartrate?: number | null;
};

type Effort = { meters: number; seconds: number };
const pace = (effort: Effort) => effort.seconds / (effort.meters / 1000);
function total(efforts: Effort[]) {
  return efforts.reduce((sum, e) => ({
    meters: sum.meters + e.meters,
    seconds: sum.seconds + e.seconds,
  }), { meters: 0, seconds: 0 });
}

function fastBlocks(laps: Lap[], monthPace: number, vma: number) {
  const splits = laps.toSorted((a, b) => a.lap_index - b.lap_index)
    .map((l) => ({
      meters: Number(l.distance),
      seconds: l.moving_time,
      hr: [l.average_heartrate, l.max_heartrate].filter((n): n is number => n != null && n > 0),
    }));
  // Pauses break continuity but must not skew the reference pace.
  const moving = splits.filter((s) => s.meters > 0 && s.seconds > 0);
  if (!moving.length) return [];
  // The monthly baseline also identifies steady fast runs with no easy splits.
  const slower = moving.sort((a, b) => pace(b) - pace(a)).slice(0, Math.ceil(moving.length / 2));
  const reference = Math.max(pace(total(slower)), monthPace);
  const cutoff = vma > 0 ? Math.min(0.88 * reference, 360000 / (vma * 82)) : 0.88 * reference;
  const blocks: Array<Effort & { hr: number[] }> = [];
  let block: typeof blocks[number] | undefined;
  for (const split of splits) {
    if (split.meters < 150 || split.seconds <= 0 || pace(split) > cutoff) {
      block = undefined;
      continue;
    }
    if (!block || Math.abs(pace(split) - pace(block)) > 18) {
      block = { meters: 0, seconds: 0, hr: [] };
      blocks.push(block);
    }
    block.meters += split.meters;
    block.seconds += split.seconds;
    block.hr.push(...split.hr);
  }
  return blocks.filter((b) => b.meters >= 400 && b.seconds >= 90);
}

export function runQualityEvidence(
  activities: Activity[],
  laps: Lap[],
  today: string,
  profile: Profile,
) {
  const start = addDays(today, -27);
  const runs = activities.filter((a) =>
    a.normalized_sport === "run" && a.start_date_local >= start &&
    a.start_date_local.slice(0, 10) <= today
  ).sort((a, b) => b.start_date_local.localeCompare(a.start_date_local));
  const month = total(
    runs.filter((a) => Number(a.distance_meters) > 0 && a.duration_seconds > 0)
      .map((a) => ({ meters: Number(a.distance_meters), seconds: a.duration_seconds })),
  );
  const monthPace = month.meters ? pace(month) : 0;
  const byRun = Map.groupBy(laps, (lap) => lap.activity_id);
  const best: Record<"5min" | "10min" | "20min", number | null> = {
    "5min": null,
    "10min": null,
    "20min": null,
  };
  const sessions = runs.flatMap((run) => {
    const blocks = fastBlocks(byRun.get(run.id) ?? [], monthPace, Number(profile.vma));
    const work = total(blocks);
    if (work.meters < 1000 && work.seconds < 300) return [];
    for (const block of blocks) {
      for (const minutes of [5, 10, 20] as const) {
        if (block.seconds < minutes * 60) continue;
        const key = `${minutes}min` as const;
        best[key] = Math.min(best[key] ?? Infinity, Math.round(pace(block)));
      }
    }
    const distances = blocks.map((b) => b.meters).sort((a, b) => a - b);
    const mid = Math.floor(distances.length / 2);
    const median = distances.length % 2 ? distances[mid] : (distances[mid - 1] + distances[mid]) / 2;
    const hr = blocks.flatMap((b) => b.hr);
    return [{
      date: run.start_date_local.slice(0, 10),
      blocks: blocks.length,
      median_block_m: Math.round(median),
      work_sec_km: Math.round(pace(work)),
      work_total_m: Math.round(work.meters),
      hr_range: hr.length ? [Math.round(Math.min(...hr)), Math.round(Math.max(...hr))] : null,
      confidence: "inferred" as const,
    }];
  });
  return { best_sustained_sec_km: best, sessions: sessions.slice(0, 5) };
}

function athleteMetrics(data: Activity[], today: string, profile: Profile) {
  const rows = data.map((a) => ({
    date: a.start_date_local.slice(0, 10),
    sport: a.normalized_sport ?? "other",
    seconds: a.duration_seconds,
    hr: a.average_heartrate ?? null,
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
    const fastest = sport === "run"
      ? valid.filter((a) => (a.km ?? 0) >= 3).sort((a, b) => a.seconds / a.km! - b.seconds / b.km!)[0]
      : undefined;
    return {
      d7: summarize(week, 7),
      d28: summarize(month, 28),
      d90: summarize(all, 90),
      longest_28d_min: round(Math.max(0, ...month.map((a) => a.seconds)) / 60),
      longest_28d_km: round(Math.max(0, ...month.map((a) => a.km ?? 0))),
      ...(sport === "run"
        ? {
          recent_pace_sec_km: valid.length ? Math.round(seconds(valid) / km(valid)) : null,
          fastest_run_28d: fastest && {
            date: fastest.date,
            km: round(fastest.km!),
            avg_sec_km: Math.round(fastest.seconds / fastest.km!),
            avg_hr: fastest.hr == null ? null : Math.round(fastest.hr),
          },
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
