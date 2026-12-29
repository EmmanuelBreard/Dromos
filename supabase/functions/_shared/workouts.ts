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

export function segments(db: SupabaseClient, ids: string[]) {
  return db.from("activity_segments")
    .select(
      "activity_id,segment_index,label,elapsed_time,moving_time,distance,average_speed,average_watts,average_heartrate,max_heartrate",
    )
    .in("activity_id", ids).order("segment_index");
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

type Split = {
  activity_id: string;
  distance: number | null;
  moving_time: number;
  average_heartrate?: number | null;
  max_heartrate?: number | null;
};

type Lap = Split & { lap_index: number; elapsed_time?: number };

export type RecordedSegment = Split & {
  segment_index: number;
  label: string | null;
  elapsed_time: number;
  average_speed: number | null;
  average_watts: number | null;
};

export type SegmentRole = "warm-up" | "rep" | "recovery" | "cool-down";
export type SegmentOptions = { monthPace?: number | null; vma?: number | null };
export type CompactSegment = {
  index: number;
  role?: SegmentRole;
  label?: string;
  duration: string;
  distance_km?: number;
  distance_m?: number;
  pace?: string;
  avg_watts?: number;
  avg_hr?: number;
  rest_s?: number;
};
export type WorkoutSegmentsSummary = { segments: CompactSegment[]; summary?: string };

export function hasRecordedSegments(rows: RecordedSegment[]) {
  return rows.length >= 2;
}

type Effort = { meters: number; seconds: number };
type Block = Effort & { hr: number[] };
const pace = (effort: Effort) => effort.seconds * 1000 / effort.meters;
const meaningfulWork = (effort: Effort) => effort.meters >= 400 && effort.seconds >= 90;

function effort(split: Split): Block {
  return {
    meters: Number(split.distance),
    seconds: split.moving_time,
    hr: [split.average_heartrate, split.max_heartrate].filter((n): n is number => n != null && n > 0),
  };
}

function total(efforts: Effort[]) {
  return efforts.reduce((sum, e) => ({
    meters: sum.meters + e.meters,
    seconds: sum.seconds + e.seconds,
  }), { meters: 0, seconds: 0 });
}

function workCutoff(splits: Effort[], { monthPace, vma }: SegmentOptions) {
  // Pauses break continuity but must not skew the reference pace.
  const moving = splits.filter((s) => s.meters > 0 && s.seconds > 0);
  if (!moving.length) return 0;
  // The monthly baseline also identifies steady fast runs with no easy splits.
  const slower = moving.sort((a, b) => pace(b) - pace(a)).slice(0, Math.ceil(moving.length / 2));
  const reference = Math.max(pace(total(slower)), monthPace ?? 0);
  return vma && vma > 0 ? Math.min(0.88 * reference, 360000 / (vma * 82)) : 0.88 * reference;
}

function fastBlocks(laps: Lap[], options: SegmentOptions) {
  const ordered = laps.toSorted((a, b) => a.lap_index - b.lap_index);
  const splits = ordered.map(effort);
  const cutoff = workCutoff(splits, options);
  const blocks: Array<Block & { gap: number }> = [];
  let block: typeof blocks[number] | undefined;
  let gap = 0;
  for (const [i, split] of splits.entries()) {
    if (split.meters < 150 || split.seconds <= 0 || pace(split) > cutoff) {
      gap += ordered[i].elapsed_time ?? split.seconds;
      block = undefined;
      continue;
    }
    if (!block || Math.abs(pace(split) - pace(block)) > 18) {
      block = { meters: 0, seconds: 0, hr: [], gap };
      blocks.push(block);
      gap = 0;
    }
    block.meters += split.meters;
    block.seconds += split.seconds;
    block.hr.push(...split.hr);
  }
  // Only infer a recovery between two qualifying efforts. Speed changes
  // without a separate slow lap don't provide recovery evidence.
  const rests = blocks.flatMap((b, i) =>
    i && meaningfulWork(blocks[i - 1]) && meaningfulWork(b) && b.gap > 0 ? [b.gap] : []
  );
  return { blocks: blocks.filter(meaningfulWork), rests };
}

function runRoles(splits: Effort[], options: SegmentOptions): (SegmentRole | undefined)[] {
  const cutoff = workCutoff(splits, options);
  const fast = splits.map((s) => s.meters > 0 && s.seconds > 0 && pace(s) <= cutoff);
  const reps = splits.map((s, i) => fast[i] && meaningfulWork(s));
  return splits.map((_, i) => {
    if (reps[i]) return "rep";
    if (fast[i]) return;
    if (i === 0 && reps[i + 1]) return "warm-up";
    if (i === splits.length - 1 && reps[i - 1]) return "cool-down";
    if (reps[i - 1] && reps[i + 1]) return "recovery";
  });
}

function labelRole(label: string | null): SegmentRole | undefined {
  const name = label?.trim().toLowerCase() ?? "";
  if (/^warm[ -]?up\b/.test(name)) return "warm-up";
  if (/^cool[ -]?down\b/.test(name)) return "cool-down";
  if (/^(recovery|rest)\b/.test(name)) return "recovery";
  if (/^(rep|repeat|work|interval)\b/.test(name)) return "rep";
}

export function formatDuration(seconds: number) {
  const s = Math.round(seconds);
  const pad = (n: number) => String(n).padStart(2, "0");
  const min = Math.floor(s / 60);
  const minutes = min >= 60 ? `${Math.floor(min / 60)}:${pad(min % 60)}` : min;
  return `${minutes}:${pad(s % 60)}`;
}

function range(values: number[], format: (n: number) => string) {
  const low = format(Math.min(...values)), high = format(Math.max(...values));
  return low === high ? low : `${low}–${high}`;
}

// Use the measured distance and time before rounding for either display or comparison.
function segmentPace(row: RecordedSegment) {
  if (row.distance != null && row.distance > 0 && row.moving_time > 0) {
    return pace({ meters: row.distance, seconds: row.moving_time });
  }
  if (row.average_speed != null && row.average_speed > 0) return 1000 / row.average_speed;
}

function formatPaces(sport: string, secPerKm: number[]) {
  if (!secPerKm.length) return;
  if (sport === "run") return `${range(secPerKm, formatDuration)}/km`;
  if (sport === "swim") return `${range(secPerKm, (n) => formatDuration(n / 10))}/100m`;
  if (sport === "bike") return `${range(secPerKm.map((n) => 3600 / n), (n) => n.toFixed(1))} km/h`;
}

export function formatPace(sport: string, speed: number | null) {
  if (speed == null || speed <= 0) return "N/A";
  return formatPaces(sport, [1000 / speed]) ?? "N/A";
}

function qualitySummary(reps: RecordedSegment[], rests: number[], sport: string) {
  if (!reps.length) return;
  const distances = reps.map((s) => s.distance ?? 0);
  let summary = `${reps.length} ${reps.length === 1 ? "rep" : "reps"}`;
  if (distances.every((d) => d > 0)) {
    const meters = sport === "swim" || Math.max(...distances) < 1000;
    const unit = meters ? "m" : "km";
    const format = (m: number) =>
      meters ? String(Math.round(m / 10) * 10) : String(+(m / 1000).toFixed(1));
    const low = format(Math.min(...distances)), high = format(Math.max(...distances));
    summary = low === high ? `${reps.length}×${low} ${unit}` : `${summary} (${low}–${high} ${unit})`;
  }
  const paces = reps.map(segmentPace).filter((p) => p != null);
  const speed = formatPaces(sport, paces);
  if (speed) summary += ` @ ${speed}`;
  if (rests.length) {
    summary += `, ${range(rests, formatDuration)} ${rests.length === 1 ? "recovery" : "recoveries"}`;
  }
  return summary;
}

function analyzeSegments(rows: RecordedSegment[], sport: string, options: SegmentOptions) {
  const ordered = rows.toSorted((a, b) => a.segment_index - b.segment_index);
  const roles = sport === "run"
    ? runRoles(ordered.map(effort), options)
    : ordered.map((s) => labelRole(s.label));
  const segments = ordered.map((s, i) => ({ ...s, role: roles[i] }));
  const reps = segments.filter((s) => s.role === "rep");
  const rests = segments.filter((s) => s.role === "recovery").map((s) => s.elapsed_time);
  return { segments, reps, rests, summary: qualitySummary(reps, rests, sport) };
}

export function summarizeWorkoutSegments(
  rows: RecordedSegment[],
  sport: string,
  options: SegmentOptions = {},
): WorkoutSegmentsSummary {
  const { segments: classified, summary } = analyzeSegments(rows, sport, options);
  const segments = classified.map((s) => {
    const item: CompactSegment = {
      index: s.segment_index + 1,
      duration: formatDuration(s.elapsed_time),
    };
    if (s.role) item.role = s.role;
    const label = s.label?.trim().replace(/\s+/g, " ");
    if (label && label.toLowerCase().replace(/[- ]/g, "") !== s.role?.replace("-", "")) {
      item.label = label.slice(0, 40);
    }
    if (s.distance != null && s.distance > 0) {
      if (sport === "swim") item.distance_m = Math.round(s.distance);
      else item.distance_km = +(s.distance / 1000).toFixed(3);
    }
    const secPerKm = segmentPace(s);
    const formatted = secPerKm && formatPaces(sport, [secPerKm]);
    if (formatted) item.pace = formatted;
    if (sport === "bike" && s.average_watts != null) item.avg_watts = Math.round(s.average_watts);
    if (s.average_heartrate != null) item.avg_hr = Math.round(s.average_heartrate);
    const rest = s.elapsed_time - s.moving_time;
    if (rest > 10) item.rest_s = rest;
    return item;
  });
  return summary ? { segments, summary } : { segments };
}

export function workoutDetails(
  activities: Activity[],
  laps: Lap[],
  recordedSegments: RecordedSegment[],
  options: SegmentOptions,
) {
  const byActivity = Map.groupBy(recordedSegments, (s) => s.activity_id);
  const fallback = new Set<string>();
  const workout_segments = activities.flatMap((activity) => {
    const rows = byActivity.get(activity.id) ?? [];
    if (!hasRecordedSegments(rows)) {
      fallback.add(activity.id);
      return [];
    }
    const sport = activity.normalized_sport ?? "other";
    return [{
      activity_id: activity.id,
      sport,
      ...summarizeWorkoutSegments(rows, sport, options),
    }];
  });
  return { workout_segments, laps: laps.filter((lap) => fallback.has(lap.activity_id)) };
}

export function formatRecordedSegments(
  rows: RecordedSegment[],
  sport: string,
  options: SegmentOptions = {},
) {
  const { segments, summary } = summarizeWorkoutSegments(rows, sport, options);
  const lines = ["Recorded workout segments (primary structure):"];
  if (summary) lines.push(summary);
  for (const s of segments) {
    const parts = [s.role, s.label, s.duration];
    if (s.distance_km != null) parts.push(`${s.distance_km} km`);
    if (s.distance_m != null) parts.push(`${s.distance_m} m`);
    if (s.pace) parts.push(s.pace);
    if (s.avg_watts != null) parts.push(`${s.avg_watts} W`);
    if (s.avg_hr != null) parts.push(`avg ${s.avg_hr} bpm`);
    if (s.rest_s) parts.push(`${s.rest_s}s rest`);
    lines.push(`Segment ${s.index}: ${parts.filter(Boolean).join(", ")}`);
  }
  return lines.join("\n");
}

export function runQualityEvidence(
  activities: Activity[],
  laps: Lap[],
  today: string,
  profile: Profile,
  recordedSegments: RecordedSegment[] = [],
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
  const options = { monthPace, vma: Number(profile.vma) };
  const lapsByRun = Map.groupBy(laps, (lap) => lap.activity_id);
  const segmentsByRun = Map.groupBy(recordedSegments, (s) => s.activity_id);
  const best: Record<"5min" | "10min" | "20min", number | null> = {
    "5min": null,
    "10min": null,
    "20min": null,
  };
  const sessions = runs.flatMap((run) => {
    const rows = segmentsByRun.get(run.id) ?? [];
    const recorded = hasRecordedSegments(rows) ? analyzeSegments(rows, "run", options) : null;
    const { blocks, rests } = recorded
      ? { blocks: recorded.reps.map(effort), rests: recorded.rests.filter((s) => s > 0) }
      : fastBlocks(lapsByRun.get(run.id) ?? [], options);
    const work = total(blocks);
    if (!blocks.length || (!recorded && work.meters < 1000 && work.seconds < 300)) return [];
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
    const recovery = rests.length
      ? Math.round(rests.reduce((sum, s) => sum + s, 0) / rests.length)
      : null;
    return [{
      date: run.start_date_local.slice(0, 10),
      blocks: blocks.length,
      median_block_m: Math.round(median),
      work_sec_km: Math.round(pace(work)),
      work_total_m: Math.round(work.meters),
      ...(recovery ? { recovery_sec: recovery } : {}),
      hr_range: hr.length ? [Math.round(Math.min(...hr)), Math.round(Math.max(...hr))] : null,
      ...(recorded
        ? { confidence: "recorded" as const, summary: recorded.summary }
        : { confidence: "inferred" as const }),
    }];
  });
  return { best_sustained_sec_km: best, total_count: sessions.length, sessions: sessions.slice(0, 5) };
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
