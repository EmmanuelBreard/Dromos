import type { SessionStructure, StructureSegment, Target } from "./materialize-structure.ts";
import { clockPace } from "./custom-session.ts";

type Metrics = { vma?: unknown; ftp?: unknown; css_seconds_per100m?: unknown };

// Bind quantities on one line while preserving paragraph breaks and pace suffixes like /100m.
export function normalizeDisplayText(text: string): string {
  return text
    .replace(/(\d)[ \t\u00a0\u202f]+(?=\d{3}(?!\d))/g, "$1\u00a0")
    .replace(/(\d)[ \t\u00a0\u202f]*×[ \t\u00a0\u202f]*(?=\d)/g, "$1\u00a0×\u00a0")
    .replace(/(?<![/\d])(\d+)[ \t\u00a0\u202f]*(?=(?:km|min|m|s|bpm|W|rpm)\b|%)/g, "$1\u00a0");
}

function intensity(t: Target, profile: Metrics) {
  if (t.type === "pace_per_km") return t.value + "/km";
  if (t.type === "pace_per_100m") return t.value + "/100m";
  if (t.type === "hr_zone") return "Z" + t.value;
  if (t.type === "rpe") return "RPE " + t.value;
  const values = "value" in t ? [t.value] : [t.min, t.max];
  const vma = Number(profile.vma), ftp = Number(profile.ftp), css = Number(profile.css_seconds_per100m);
  if (t.type === "vma_pct" && vma > 0) {
    return values.reverse().map((p) => clockPace(360000 / (vma * p))).join("–") + "/km";
  }
  if (t.type === "css_pct" && css > 0) {
    return values.reverse().map((p) => clockPace(css * 100 / p)).join("–") + "/100m";
  }
  if (t.type === "ftp_pct" && ftp > 0) {
    return values.map((p) => Math.round(ftp * p / 100)).join("–") + " W";
  }
  return values.join("–") + ({
    ftp_pct: "% FTP",
    css_pct: "% CSS",
    vma_pct: "% VMA",
    hr_pct_max: "% HRmax",
    power_watts: " W",
  })[t.type];
}

function duration(sec: number) {
  const s = Math.round(sec);
  return s % 60 === 0 ? s / 60 + "'" : s < 60 ? s + "s" : clockPace(s);
}

function describe(seg: StructureSegment, sport: string, profile: Metrics): string {
  if (seg.repeats && seg.segments) {
    const children = seg.segments.map((s) => describe(s, sport, profile)).join(" + ");
    const work = seg.segments.length > 1 ? "(" + children + ")" : children;
    const gap = seg.recovery
      ? " (" + describe(seg.recovery, sport, profile) + ")"
      : seg.rest_seconds
      ? " (rest " + duration(seg.rest_seconds) + ")"
      : "";
    return seg.repeats + "×" + work + gap;
  }
  const m = seg.distance_meters;
  const measure = m != null
    ? (m >= 1000 && sport !== "swim" ? m / 1000 + " km" : m + " m")
    : seg.duration_minutes
    ? duration(seg.duration_minutes * 60)
    : seg.rest_seconds
    ? duration(seg.rest_seconds)
    : "";
  const prefix = seg.label === "work" ? "" : seg.label === "recovery" ? "rec " : seg.label + " ";
  const target = seg.target ? " @ " + intensity(seg.target, profile) : "";
  return (prefix + measure + target + (seg.cadence_rpm ? " " + seg.cadence_rpm + " rpm" : "")).trim();
}

export function formatPlannedWorkout(
  structure: SessionStructure,
  sport: string,
  profile: Metrics = {},
) {
  return normalizeDisplayText(structure.segments.map((s) => describe(s, sport, profile)).join(" → "));
}

export function summarizeStructure(structure: SessionStructure, sport: string, profile: Metrics = {}) {
  const main = structure.segments.filter((s) => s.label !== "warmup" && s.label !== "cooldown");
  return formatPlannedWorkout(main.length ? { segments: main } : structure, sport, profile);
}
