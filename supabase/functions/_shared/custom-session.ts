import { z } from "npm:zod@4.3.6";
import type { SessionStructure, StructureSegment, Target } from "./materialize-structure.ts";
import type { Profile } from "./planner-context.ts";

// The model only sees these two flat alternatives. The canonical shape is server-owned.
const measure = { x: z.int().min(1), u: z.enum(["s", "m"]), q: z.string() };
const labels = { w: "warmup", a: "work", r: "recovery", c: "cooldown", d: "drill" } as const;
const classes = { E: "Easy", T: "Tempo", I: "Intervals" } as const;
export const customSession = z.strictObject({
  s: z.enum(["run", "bike", "swim"]),
  k: z.enum(["E", "T", "I"]),
  m: z.int().min(1).max(420),
  a: z.array(z.union([
    z.strictObject({ l: z.enum(["w", "a", "r", "c", "d"]), ...measure }),
    z.strictObject({ r: z.int().min(2).max(30), ...measure, g: z.int().min(10).max(600) }),
  ])).min(1).max(16),
});

const tags = {
  v: "vma_pct",
  f: "ftp_pct",
  c: "css_pct",
  h: "hr_pct_max",
  w: "power_watts",
  z: "hr_zone",
  e: "rpe",
  p: "pace_per_km",
  s: "pace_per_100m",
} as const;

export function clockPace(seconds: number) {
  const s = Math.round(seconds);
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

function seconds(value: string) {
  const [m, s] = value.split(":").map(Number);
  return 60 * m + s;
}

function parseTarget(q: string, index: number) {
  const path = `a[${index}].q`;
  const match = /^([vfchwezps])([1-9]\d*(?:\.\d+)?)(?:-([1-9]\d*(?:\.\d+)?))?$/.exec(q);
  if (!match) throw new Error(`${path}: Invalid target grammar`);
  const type = tags[match[1] as keyof typeof tags];
  const value = Number(match[2]);
  if (type === "pace_per_km" || type === "pace_per_100m") {
    if (match[3] || match[2].includes(".")) throw new Error(`${path}: Pace requires whole seconds`);
    return { type, value: clockPace(value) };
  }
  if ((type === "hr_zone" || type === "rpe") && (match[3] || match[2].includes("."))) {
    throw new Error(`${path}: Zone and RPE require a single integer`);
  }
  return match[3] ? { type, min: value, max: Number(match[3]) } : { type, value };
}

function minutes(seconds: number) {
  return Math.round(seconds * 100 / 60) / 100;
}

export function expandCustom({ s, k, m, a }: z.infer<typeof customSession>) {
  const segments = a.map((seg, i) => {
    const leaf = {
      label: "l" in seg ? labels[seg.l] : "work",
      ...(seg.u === "s" ? { duration_minutes: minutes(seg.x) } : { distance_meters: seg.x }),
      target: parseTarget(seg.q, i),
    };
    if ("l" in seg) return leaf;
    return {
      label: "repeat",
      repeats: seg.r,
      segments: [leaf],
      ...(s === "swim"
        ? { rest_seconds: seg.g }
        : { recovery: { label: "recovery", duration_minutes: minutes(seg.g) } }),
    };
  });
  const structure = { segments };
  return {
    sport: s,
    type: classes[k],
    duration_minutes: m,
    structure,
    template_id: customId(s, classes[k], structure),
  };
}

// FNV-1a over the canonical prescription, independent of placement, notes and estimated minutes.
export function customId(sport: string, type: string, structure: unknown) {
  let hash = 0x811c9dc5;
  for (const char of JSON.stringify(structure)) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  }
  return `CUSTOM_${sport.toUpperCase()}_${type[0]}_${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function numeric<T extends string>(name: T, low: number, high: number) {
  const type = z.literal(name);
  const value = z.number().min(low).max(high);
  return z.union([
    z.strictObject({ type, value }),
    z.strictObject({ type, min: value, max: value }).refine((t) => t.min <= t.max, "Reversed range"),
  ]);
}
const pace = z.string().regex(/^[1-9]\d?:[0-5]\d$/);
const target = z.union([
  numeric("vma_pct", 50, 105),
  numeric("ftp_pct", 40, 130),
  numeric("css_pct", 70, 120),
  numeric("hr_pct_max", 50, 100),
  numeric("power_watts", 50, 800),
  z.strictObject({ type: z.literal("hr_zone"), value: z.literal([1, 2, 3, 4, 5]) }),
  z.strictObject({ type: z.literal("rpe"), value: z.int().min(1).max(10) }),
  z.strictObject({
    type: z.literal("pace_per_km"),
    value: pace.refine((p) => seconds(p) >= 150 && seconds(p) <= 600),
  }),
  z.strictObject({
    type: z.literal("pace_per_100m"),
    value: pace.refine((p) => seconds(p) >= 60 && seconds(p) <= 240),
  }),
]);
const cue = z.string().max(80).optional();
const leaf = z.strictObject({
  label: z.enum(["warmup", "work", "recovery", "cooldown", "rest", "drill"]),
  duration_minutes: z.number().positive().optional(),
  distance_meters: z.int().positive().optional(),
  target: target.optional(),
  cadence_rpm: z.int().positive().optional(),
  cue,
}).refine(
  (l) => (l.duration_minutes == null) !== (l.distance_meters == null),
  "Expected time XOR distance",
);
const repeat = z.strictObject({
  label: z.literal("repeat"),
  repeats: z.int().min(2).max(30),
  segments: z.array(leaf).min(1).max(64),
  rest_seconds: z.int().min(10).max(600).optional(),
  recovery: leaf.optional(),
  cue,
});
const canonical = z.strictObject({ segments: z.array(z.union([leaf, repeat])).min(1).max(16) });
const targetSports: Partial<Record<Target["type"], string>> = {
  vma_pct: "run",
  pace_per_km: "run",
  css_pct: "swim",
  pace_per_100m: "swim",
  ftp_pct: "bike",
  power_watts: "bike",
};

export function validateSessionStructure(
  raw: unknown,
  sport: string,
  profile: Profile = {},
  type = "Easy",
): SessionStructure {
  if (!["run", "bike", "swim"].includes(sport) || !Object.values<string>(classes).includes(type)) {
    throw new Error("Invalid custom sport or class");
  }
  const parsed = canonical.safeParse(raw);
  if (!parsed.success) {
    const path = parsed.error.issues[0].path.join(".");
    throw new Error(`Invalid custom segment, measure or target range at ${path}`);
  }
  let leaves = 0, work = false;
  function check(l: z.infer<typeof leaf>, count: number) {
    leaves += count;
    if (l.label === "work") work = true;
    const t = l.target;
    if (!t) return;
    if (targetSports[t.type] && targetSports[t.type] !== sport) {
      throw new Error(`Wrong sport for ${t.type}`);
    }
    if (t.type === "pace_per_km" && Number(profile.vma) > 0) {
      const pct = 360000 / (seconds(t.value) * Number(profile.vma));
      if (pct < 50 || pct > 105) throw new Error("Run pace outside 50–105% VMA");
    }
  }
  for (const seg of parsed.data.segments) {
    if (seg.label !== "repeat") {
      check(seg, 1);
      continue;
    }
    if (seg.recovery && (seg.rest_seconds || seg.recovery.label !== "recovery")) {
      throw new Error("Invalid repeat recovery");
    }
    for (const child of seg.segments) check(child, seg.repeats);
    if (seg.recovery) check(seg.recovery, seg.repeats - 1);
    if (seg.rest_seconds) leaves += seg.repeats - 1;
  }
  if (leaves > 128) throw new Error("More than 128 expanded leaves");
  if (!work && type !== "Easy") throw new Error("Quality session requires work");
  return parsed.data;
}

export function midpoint(t: Target) {
  return "value" in t ? Number(t.value) : (t.min + t.max) / 2;
}

export function runPace(t: Target | undefined, profile: Profile) {
  if (t?.type === "pace_per_km") return seconds(t.value);
  const vma = Number(profile.vma);
  if (t?.type === "vma_pct" && vma > 0) return 360000 / (vma * midpoint(t));
}

export function segmentSeconds(seg: StructureSegment, sport: string, profile: Profile): number {
  if (seg.repeats && seg.segments) {
    const work = seg.segments.reduce((sum, s) => sum + segmentSeconds(s, sport, profile), 0);
    const gap = seg.recovery ? segmentSeconds(seg.recovery, sport, profile) : seg.rest_seconds ?? 0;
    return seg.repeats * work + (seg.repeats - 1) * gap;
  }
  if (seg.duration_minutes != null) return seg.duration_minutes * 60;
  const m = seg.distance_meters ?? 0, t = seg.target;
  if (sport === "run") {
    const vma = Number(profile.vma);
    return m / 1000 * (runPace(t, profile) ?? (vma > 0 ? 3600 / (vma * 0.75) : 300));
  }
  if (sport === "swim") {
    const css = Number(profile.css_seconds_per100m);
    const pace = t?.type === "pace_per_100m"
      ? seconds(t.value)
      : css > 0
      ? (t?.type === "css_pct" ? css * 100 / midpoint(t) : css)
      : 110;
    return m / 100 * pace;
  }
  return m / 1000 * 120;
}

export function customDuration(
  structure: SessionStructure,
  sport: string,
  profile: Profile,
  estimate: number,
) {
  const total = structure.segments.reduce((s, seg) => s + segmentSeconds(seg, sport, profile), 0);
  const computed = Math.round(total / 60);
  if (!Number.isFinite(computed) || Math.abs(computed - estimate) > Math.max(8, estimate * 0.2)) {
    throw new Error(`Duration mismatch: m=${estimate}, computed ${computed} min`);
  }
  // Also use the calculated time in the grey area between close and reject thresholds.
  return Math.min(420, Math.max(1, computed));
}
