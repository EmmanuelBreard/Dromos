import { midpoint, runPace, segmentSeconds } from "./custom-session.ts";
import type { SessionStructure, StructureSegment } from "./materialize-structure.ts";
import { dailyCap, days, mondayOf, type Profile } from "./planner-context.ts";

export type QualityWeek = {
  week_number: number;
  start_date: string;
  is_recovery: boolean;
  phase: string;
  sessions: {
    day: string;
    type: string;
    sport: string;
    duration_minutes: number;
    notes?: string | null;
    structure?: SessionStructure | null;
  }[];
};

export type ProgressionMetrics = {
  run?: {
    d28?: { min?: number; weekly_hours?: number; sessions?: number };
    longest_28d_min?: number;
    quality_28d?: {
      total_count?: number;
      sessions: Array<{ work_sec_km: number; work_total_m: number; confidence?: string }>;
    };
  };
  week_to_date?: { run_min?: number };
  anchors?: { goal_pace_sec_km?: number };
};

type Diagnostic =
  | "volume_flat"
  | "volume_spike"
  | "long_stalled"
  | "quality_missing"
  | "quality_regression"
  | "specificity_missing"
  | "subT_share"
  | "intensity_too_high"
  | "x_too_early"
  | "hard_too_frequent"
  | "pace_progression_without_evidence";

// Use the prescribed unit for intensity. A VMA target also gives us a pace for
// comparing weeks, but that conversion must not override its explicit band.
function intensity(seg: StructureSegment, pace: number | undefined, goal: number, reference: number) {
  const t = seg.target;
  if (!t) return;
  const value = midpoint(t);
  switch (t.type) {
    case "vma_pct":
      return value >= 93 ? "x" : value >= 90 ? "hard" : value >= 80 ? "subT" : undefined;
    case "hr_pct_max":
      return value >= 90 ? "x" : value >= 89 ? "hard" : value >= 80 ? "subT" : undefined;
    case "hr_zone":
      return value === 5 ? "x" : value >= 3 ? "subT" : undefined;
    case "rpe":
      return value >= 9 ? "x" : value >= 6 ? "z3+" : undefined;
    case "pace_per_km":
      if (!pace) return;
      if (pace < reference * 0.98) return "x";
      if (pace <= Math.max(goal, reference)) return "hard";
      // Pace targets use whole seconds. Include near-race effort in the Z3+ total.
      if (pace <= Math.round(reference * 1.12)) {
        return pace >= Math.round(reference * 1.01) ? "subT" : "z3+";
      }
  }
}

function dose(
  structure: SessionStructure | null | undefined,
  profile: Profile,
  goal: number,
  reference: number,
) {
  let seconds = 0, specificMeters = 0, subT = 0, hard = 0, hasX = false;
  const paces: number[] = [];
  function visit(seg: StructureSegment, times: number) {
    if (seg.repeats && seg.segments) {
      for (const child of seg.segments) visit(child, times * seg.repeats);
      return;
    }
    if (seg.label !== "work") return;
    const pace = runPace(seg.target, profile);
    const rep = segmentSeconds(seg, "run", profile);
    const duration = times * rep;
    if (pace && goal && Math.abs(pace - goal) <= goal * 0.03) {
      specificMeters += duration / pace * 1000;
    }
    const band = intensity(seg, pace, goal, reference);
    if (!band) return;
    seconds += duration;
    if (band === "subT") {
      subT += duration;
      if (pace) {
        for (let i = 0; i < times; i++) paces.push(pace);
      }
    }
    if (band === "x" || band === "hard") hard += duration;
    if (band === "x" && rep > 30) hasX = true;
  }
  for (const seg of structure?.segments ?? []) visit(seg, 1);
  return { seconds, specificMeters, subT, hard, hasX, paces };
}

function median(values: number[]) {
  if (!values.length) return;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

function analyzeWeek(week: QualityWeek, profile: Profile, goal: number, reference: number) {
  const monday = Date.parse(mondayOf(week.start_date)) / 86400000;
  const remainingDays = 7 - (Date.parse(week.start_date) / 86400000 - monday);
  const runs = week.sessions.filter((s) => s.sport === "run" && s.type !== "Race").map((s) => ({
    ...s,
    dayIndex: days.findIndex((d) => d === s.day),
    dose: dose(s.structure, profile, goal, reference),
  })).sort((a, b) => a.dayIndex - b.dayIndex);
  const hard = runs.filter((s) => s.type === "Tempo" || s.type === "Intervals");
  const test = runs.find((s) =>
    /\b(test|time[ -]?trial|tune[ -]?up|(?:5|10)\s*km?)\b/i.test(s.notes ?? "")
  );
  const race = week.sessions.some((s) => s.type === "Race");
  return {
    week,
    remainingDays,
    normal: remainingDays === 7 && !race && !week.is_recovery &&
      !["Recovery", "Taper"].includes(week.phase),
    volume: runs.reduce((sum, s) => sum + s.duration_minutes, 0),
    long: Math.max(0, ...runs.map((s) => s.duration_minutes)),
    hard,
    hardDays: hard.map((s) => monday + s.dayIndex),
    subT: runs.reduce((sum, s) => sum + s.dose.subT, 0),
    intense: runs.reduce((sum, s) => sum + s.dose.hard, 0),
    z3: runs.reduce((sum, s) => sum + s.dose.seconds, 0),
    hasX: runs.some((s) => s.dose.hasX),
    hasTest: !!test || race,
    // A test later in the week cannot justify faster reps earlier that week.
    pace: median(runs.flatMap((s) => !test || s.dayIndex < test.dayIndex ? s.dose.paces : [])),
  };
}

// Compare successive full training weeks across deloads. These signals are
// deliberately advisory: injury, availability and recent load can justify exceptions.
export function checkProgression(
  weeks: QualityWeek[],
  metrics: ProgressionMetrics,
  profile: Profile,
  raceObjective: string,
  warn: (line: string) => void = console.warn,
) {
  if (!["5K", "10K", "Half Marathon", "Marathon"].includes(raceObjective)) return [];
  const issues = new Map<Diagnostic, Set<number>>();
  function flag(code: Diagnostic, week: number) {
    const list = issues.get(code) ?? new Set<number>();
    list.add(week);
    issues.set(code, list);
  }
  const run = metrics.run ?? {};
  const available = days.filter((d) => !Array.isArray(profile.run_days) || profile.run_days.includes(d));
  if (!available.length) return [];
  const maxHard = Array.isArray(profile.run_days) && available.length >= 5 ? 3 : 2;
  const cap = Math.max(...available.map((d) => dailyCap(profile, d) ?? 420));
  const baseline = run.d28?.min != null ? run.d28.min / 4 : (run.d28?.weekly_hours ?? 0) * 60;
  const quality = run.quality_28d;
  const history = quality?.sessions ?? [];
  const recorded = history.filter((s) => s.confidence === "recorded");
  const evidence = recorded.length ? recorded : history;
  const best =
    evidence.toSorted((a, b) => b.work_total_m * b.work_sec_km - a.work_total_m * a.work_sec_km)[0];
  const count = quality?.total_count ?? history.length;
  const frequency = (run.d28?.sessions ?? 0) / 4;
  const expected = count >= 6 && frequency >= 3 && available.length >= 3
    ? 2
    : count > 0 || frequency >= 3
    ? 1
    : 0;
  const goal = raceObjective === "10K"
    ? metrics.anchors?.goal_pace_sec_km || Number(profile.time_objective_minutes) * 6 || 0
    : 0;
  // Recent recorded quality is a 10K capacity reference, not a sub-T prescription.
  const vma = Number(profile.vma);
  const reference = best?.work_sec_km || (vma > 0 ? 360000 / (87 * vma) : goal);
  const loads = weeks.map((w) => analyzeWeek(w, profile, goal, reference));
  let lastHardDay = -Infinity, tested = false;
  let previousPace: number | undefined;
  for (const load of loads) {
    const { week, volume, long, hardDays } = load;
    const n = week.week_number;
    if (n === 1) {
      if (load.remainingDays < 7 && baseline > 0) {
        const projected = Math.max(
          volume * 7 / load.remainingDays,
          volume + (metrics.week_to_date?.run_min ?? 0),
        );
        if (projected > baseline * 1.10) flag("volume_spike", n);
      }
      if (run.longest_28d_min && long > run.longest_28d_min + 10) flag("volume_spike", n);
    }
    if (hardDays.length > maxHard) flag("hard_too_frequent", n);
    for (const day of hardDays) {
      if (day - lastHardDay < 2) flag("hard_too_frequent", n);
      lastHardDay = day;
    }
    if (week.phase === "Base" && load.hasX) flag("x_too_early", n);
    const total = volume * 60;
    // A harder session or test can replace one sub-threshold day in Build and Peak.
    const mixed = (week.phase === "Build" || week.phase === "Peak") &&
      (load.intense > 0 || load.hasTest);
    const subTFloor = mixed ? 0.10 : 0.15;
    if (load.normal && total && (load.subT < total * subTFloor || load.subT > total * 0.30)) {
      flag("subT_share", n);
    }
    if (load.intense > total * (week.phase === "Peak" ? 0.12 : 0.10) || load.z3 > total * 0.32) {
      flag("intensity_too_high", n);
    }
    if (load.normal && !tested) {
      const early = week.phase === "Base" || (week.phase === "Build" && n <= 8);
      if (early && load.pace != null && previousPace != null && previousPace - load.pace > 3) {
        flag("pace_progression_without_evidence", n);
      }
      previousPace = early ? load.pace : undefined;
    }
    tested ||= load.hasTest;
  }

  const normal = loads.filter((load) => load.normal);
  const longTarget = raceObjective === "10K" ? 90 : Infinity;
  let previous = baseline, longest = run.longest_28d_min ?? 0;
  let firstQuality = true, peakMeters = 0;
  const hasPeak = normal.some(({ week }) => week.phase === "Peak");
  for (const [i, { week, volume, long, hard }] of normal.entries()) {
    const n = week.week_number;
    if ((previous > 0 && volume > previous * 1.10) || (i && long > normal[i - 1].long + 10)) {
      flag("volume_spike", n);
    }
    if (previous > 0 && volume < previous * (i ? 1.03 : 0.90)) flag("volume_flat", n);
    if (i && longest && long <= longest && longest + 5 <= Math.min(cap, volume * 0.4, longTarget)) {
      flag("long_stalled", n);
    }
    previous = volume;
    longest = Math.max(longest, long);
    if (hard.length < expected) flag("quality_missing", n);
    if (firstQuality && hard.length && best && hard.every((s) => s.structure)) {
      const demonstrated = best.work_total_m / 1000 * best.work_sec_km;
      if (Math.max(...hard.map((s) => s.dose.seconds)) < demonstrated * 0.9) {
        flag("quality_regression", n);
      }
      firstQuality = false;
    }
    if (!hasPeak || week.phase === "Peak") {
      peakMeters = Math.max(peakMeters, ...hard.map((s) => s.dose.specificMeters));
    }
  }
  // A Base-only block should not require any race-pace work.
  const hasBuild = normal.some(({ week }) => week.phase === "Build");
  if (goal && (hasPeak || (hasBuild && normal.length >= 3)) && peakMeters < (hasPeak ? 5900 : 1000)) {
    flag("specificity_missing", normal.at(-1)!.week.week_number);
  }
  for (const [code, numbers] of issues) {
    warn(
      JSON.stringify({ event: "coach-progression", code, weeks: [...numbers].sort((a, b) => a - b) }),
    );
  }
  return [...issues.keys()];
}
