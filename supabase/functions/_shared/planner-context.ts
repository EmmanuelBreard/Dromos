import {
  materialize,
  type StructureSegment,
  type Target,
  type WorkoutTemplate,
} from "./materialize-structure.ts";

export const days = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const;
export type Profile = Record<string, unknown>;
export type Template = WorkoutTemplate & { sport: string };
export type Library = Map<string, Template>;

const raceTemplates = new Map([
  ["5K", "RACE_5K"],
  ["10K", "RACE_10K"],
  ["Half Marathon", "RACE_HALF_MARATHON"],
  ["Marathon", "RACE_MARATHON"],
  ["Sprint", "RACE_Race_02"],
  ["Olympic", "RACE_OLYMPIC"],
  ["Ironman 70.3", "RACE_Race_01"],
  ["Ironman", "RACE_Race_01"],
]);

export function expectedRaceTemplateId(objective: string) {
  return raceTemplates.get(objective);
}

export function classifyTemplate(id: string, sport: string): "Easy" | "Tempo" | "Intervals" | "Race" {
  if (sport === "race" || /^RACE_/i.test(id)) return "Race";
  if (
    /^(RUN|SWIM|BIKE)_(INTERVALS|VO2|OU|OPENER|TT)_/i.test(id) ||
    /^(RUN|SWIM)_RACE_/i.test(id)
  ) return "Intervals";
  if (/^(RUN|SWIM|BIKE)_(TEMPO|THR|SS|CSS|BRICK)_/i.test(id) || /^BIKE_RACE_/i.test(id)) return "Tempo";
  if (/^(RUN|SWIM|BIKE)_(EASY|Z2|DRILLS)_/i.test(id) || sport === "strength") return "Easy";
  throw new Error("Unclassified template");
}

export const templateLegend =
  "ID|minutes|class|structure. E/T/I/R = Easy/Tempo/Intervals/Race. W/C = warmup/cooldown, D = drill. " +
  "NxWORK/REC = repeats with recovery. Bare numbers are minutes. v/f/c = %VMA/FTP/CSS, h = %HRmax, RPE = effort /10.";

function targetText(target: Target) {
  const value = "value" in target ? target.value : `${target.min}-${target.max}`;
  switch (target.type) {
    case "rpe":
      return `RPE${value}`;
    case "hr_zone":
      return `Z${value}`;
    case "vma_pct":
      return value + "v";
    case "ftp_pct":
      return value + "f";
    case "css_pct":
      return value + "c";
    case "hr_pct_max":
      return value + "h";
    case "power_watts":
      return value + "W";
    case "pace_per_km":
      return value + "/km";
    case "pace_per_100m":
      return value + "/100m";
  }
}

function segmentText(s: StructureSegment): string {
  const prefix = s.label === "warmup"
    ? "W"
    : s.label === "cooldown"
    ? "C"
    : s.label === "drill"
    ? "D"
    : "";
  const rest = s.rest_seconds ? `${s.rest_seconds}s` : "";
  if (s.repeats && s.segments) {
    const work = s.segments.map(segmentText).join("+");
    const rec = s.recovery ? segmentText(s.recovery) : rest;
    const group = s.segments.length > 1 || s.segments[0]?.repeats ? `(${work})` : work;
    return `${prefix}${s.repeats}x${group}${rec ? "/" + rec : ""}`;
  }
  const m = s.distance_meters;
  const measure = s.duration_minutes ?? (m == null ? rest : m >= 1000 ? m / 1000 + "km" : m + "m");
  return prefix + measure + (s.target ? "@" + targetText(s.target) : "") +
    (s.cadence_rpm ? `:${s.cadence_rpm}rpm` : "");
}

export function summarizeTemplate(template: WorkoutTemplate & { sport?: string }) {
  const cls = classifyTemplate(template.template_id, template.sport ?? "");
  const structure = materialize(template).segments.map(segmentText).join(" ");
  return [template.template_id, template.duration_minutes, cls[0], structure].join("|");
}

export function filterTemplates(lib: Library, opts: {
  raceObjective: string;
  sports: Iterable<string>;
  maxDurationBySport?: Record<string, number>;
  referencedIds?: Iterable<string>;
}) {
  const expected = expectedRaceTemplateId(opts.raceObjective);
  const sports = new Set(opts.sports);
  const referenced = new Set(opts.referencedIds);
  return [...lib.values()].filter((t) => {
    if (referenced.has(t.template_id) || t.template_id === expected) return true;
    if (t.sport === "race" || !sports.has(t.sport)) return false;
    const max = opts.maxDurationBySport?.[t.sport];
    return max == null || t.duration_minutes <= max;
  });
}

export function dailyCap(profile: Profile, day: string) {
  const value = profile[day.slice(0, 3).toLowerCase() + "_duration"];
  return typeof value === "number" ? value : undefined;
}

export function sportAvailability(profile: Profile) {
  const sports: string[] = [];
  const maxDurationBySport: Record<string, number> = {};
  for (const sport of ["run", "bike", "swim"]) {
    const raw = profile[sport + "_days"];
    if (!Array.isArray(raw)) continue;
    const available = days.filter((d) => raw.includes(d));
    if (!available.length) continue;
    sports.push(sport);
    const caps = available.map((d) => dailyCap(profile, d)).filter((v) => v !== undefined);
    if (caps.length) maxDurationBySport[sport] = Math.max(...caps);
  }
  return { sports, maxDurationBySport };
}

export function addDays(start: string, n: number) {
  return new Date(Date.parse(start) + n * 86400000).toISOString().slice(0, 10);
}

function dayIndex(date: string) {
  return (new Date(date).getUTCDay() + 6) % 7;
}

export function mondayOf(date: string) {
  return addDays(date, -dayIndex(date));
}

export function planStartDate(today: string, timezone: string | null | undefined, opts: {
  raceDate: string;
  message?: string;
  now?: Date;
}) {
  if (opts.raceDate < today) throw new Error("Past race date");
  if (opts.raceDate === today) return today;
  const hour = (timeZone: string) =>
    Number(
      new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(
        opts.now ?? new Date(),
      ),
    );
  let localHour: number;
  try {
    localHour = hour(timezone || "Europe/Paris");
  } catch {
    localHour = hour("Europe/Paris");
  }
  // Merely mentioning tomorrow's workout or race isn't a request to defer the plan.
  const request = (opts.message ?? "").trim().toLowerCase();
  const tomorrow = /^(?:demain|tomorrow)\b[.!?\s]*$/.test(request) ||
    /\b(?:start(?:ing)?|begin(?:ning)?|from|commenc\w*|démarr\w*|début\w*|partir de|dès)\b[^.!?\n]{0,30}\b(?:demain|tomorrow)\b/u
      .test(request);
  return localHour >= 20 || tomorrow ? addDays(today, 1) : today;
}

export function buildCalendarGrid(startDate: string, raceDate: string, raceObjective: string) {
  if (raceDate < startDate) throw new Error("Past race date");
  const weeks: Array<{ week_number: number; start_date: string; allowed_days: number[] }> = [];
  const raceDay = dayIndex(raceDate);
  const lastMonday = mondayOf(raceDate);
  for (let monday = mondayOf(startDate); monday <= lastMonday; monday = addDays(monday, 7)) {
    if (weeks.length >= 60) throw new Error("Too many weeks");
    const start = weeks.length ? monday : startDate;
    const end = monday === lastMonday ? raceDay : 6;
    weeks.push({
      week_number: weeks.length + 1,
      start_date: start,
      allowed_days: days.map((_, i) => i).slice(dayIndex(start), end + 1),
    });
  }
  return {
    start_date: startDate,
    race_date: raceDate,
    weeks,
    race_week_number: weeks.length,
    race_day_index: raceDay,
    expected_race_template_id: expectedRaceTemplateId(raceObjective),
  };
}
