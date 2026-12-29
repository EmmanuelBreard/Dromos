import { z } from "npm:zod@4.3.6";
import { materialize, type WorkoutTemplate } from "./materialize-structure.ts";

export const days = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const;
const day = z.enum(days);
const objective = z.enum(["5K", "10K", "Half Marathon", "Marathon", "Sprint", "Olympic", "Ironman 70.3", "Ironman"]);
const sport = z.enum(["run", "bike", "swim", "strength", "race"]);
const integer = z.int();
const notes = z.string().max(2000).nullable();
const fields = {
  type: z.enum(["Easy", "Tempo", "Intervals", "Race"]),
  template_id: z.string().min(1).max(100),
  duration_minutes: integer.min(1).max(420),
  notes,
};
const session = z.strictObject({
  day,
  sport,
  ...fields,
  is_brick: z.boolean(),
  order_in_day: integer.min(0).max(100),
});
const week = z.strictObject({
  week_number: integer.min(1).max(60),
  phase: z.enum(["Base", "Build", "Peak", "Taper", "Recovery"]),
  is_recovery: z.boolean(),
  rest_days: z.array(day).max(7),
  notes,
  start_date: z.iso.date(),
  sessions: z.array(session).max(14),
});
const plan = z.strictObject({
  race_objective: objective,
  race_date: z.iso.date(),
  start_date: z.iso.date(),
  total_weeks: integer.min(1).max(60),
});
const importProfile = z.strictObject({
  max_hr: integer.min(100).max(220),
  ftp: integer.min(50).max(500),
  vma: z.number().min(10).max(25),
  css_seconds_per100m: integer.min(25).max(300),
  race_objective: objective,
  race_date: z.iso.date(),
}).partial();
export const importBody = z.object({
  plan,
  weeks: z.array(week.extend({
    notes: notes.optional(),
    sessions: z.array(session.extend({ notes: notes.optional() })).max(14),
  })).min(1).max(60),
  profile_updates: importProfile.nullish(),
  replace: z.boolean().optional(),
});

const summary = z.string().min(1).max(500);
const session_id = z.uuid();
const weekNumber = integer.min(1);
const operation = z.union([
  z.strictObject({ op: z.literal("move"), session_id, to_week_number: weekNumber, to_day: day }),
  z.strictObject({ op: z.literal("update"), session_id, ...fields }),
  z.strictObject({ op: z.literal("remove"), session_id }),
  z.strictObject({
    op: z.literal("add"),
    week_number: weekNumber,
    day,
    sport,
    ...fields,
    is_brick: z.boolean(),
  }),
]);
const createPlan = z.strictObject({
  kind: z.literal("create_plan"),
  summary,
  plan,
  weeks: z.array(week).min(1).max(60),
});
const modifySessions = z.strictObject({
  kind: z.literal("modify_sessions"),
  summary,
  operations: z.array(operation).min(1).max(50),
});
const proposal = z.union([createPlan, modifySessions]);
type ProposalKind = z.infer<typeof proposal>["kind"];

const availability = z.array(day).max(7).nullable();
const duration = integer.min(30).max(420).nullable();
const intake = z.strictObject({
  race_objective: objective.nullable(),
  race_date: z.iso.date().nullable(),
  swim_days: availability,
  bike_days: availability,
  run_days: availability,
  mon_duration: duration,
  tue_duration: duration,
  wed_duration: duration,
  thu_duration: duration,
  fri_duration: duration,
  sat_duration: duration,
  sun_duration: duration,
  current_weekly_hours: z.number().min(0).max(25).nullable(),
});

function turnFormat(proposal: z.ZodType) {
  const output = z.strictObject({
    reply: z.string(),
    proposal,
    profile_updates: intake.nullable(),
  });
  return {
    type: "json_schema",
    json_schema: {
      name: "coach_turn",
      strict: true,
      schema: z.toJSONSchema(output, {
        target: "draft-7",
        // Keep string length checks in the server parser for model schema compatibility.
        override: ({ jsonSchema }) => {
          delete jsonSchema.minLength;
          delete jsonSchema.maxLength;
        },
      }),
    },
  };
}
export const responseFormat = turnFormat(proposal.nullable());
const requiredFormats = {
  create_plan: turnFormat(createPlan),
  modify_sessions: turnFormat(modifySessions),
};

export function coachResponseFormat(required?: ProposalKind) {
  return required ? requiredFormats[required] : responseFormat;
}

function normalizedText(text: string) {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/[’‘]/g, "'").replace(/\s+/g, " ");
}

export function requiredProposalKind(input: {
  intake: boolean;
  hasLivePlan: boolean;
  message: string;
  history: Array<{ role: string; content: string }>;
}): ProposalKind | null {
  if (input.intake || !input.history.some((m) => m.role === "user")) return null;
  const text = normalizedText(input.message);
  // A previous attempt can have buried the fallback notice several turns back.
  if (/\b(?:re-?essa(?:ie|ye)[rz]?|retry|try again|recommence[rz]?|relance[rz]?)\b/.test(text)) {
    return input.hasLivePlan ? "modify_sessions" : "create_plan";
  }
  const requestsPlan =
    /\b(?:(?:fais|propose)[ -]?moi|fais (?:un|le|mon)|me faire|(?:re)?(?:genere|cree|propose|prepare)[rz]?|build|create|generate|make)\b.*\bplan\b/;
  return !input.hasLivePlan && requestsPlan.test(text) ? "create_plan" : null;
}

export function replyPromisesProposal(reply: string): boolean {
  const text = normalizedText(reply);
  if (/\b(?:sans proposition de calendrier|without a calendar proposal)\b/.test(text)) return true;
  if (text.trim().endsWith("?")) return false;
  if (/\bje vais (?:te )?(?:structurer|preparer)\b/.test(text)) return true;
  if (/\bi(?: will|'ll) (?:prepare|structure)\b/.test(text)) return true;

  // Tie less specific wording, such as "je te propose", to a plan in the same sentence.
  const subject = /\b(?:plan|programme|calendrier|planning|proposition|schedule|calendar|proposal)\b/;
  const french =
    /\bje (?:vais )?(?:(?:te|vous) )?(?:preparer?|structurer?|proposer?|creer?|generer?|construi(?:s|re)|reessaie|reessayer?|relancer?)\b/;
  const english =
    /\bi(?: will|'ll|(?: am|'m) going to)? (?:prepare|structure|propose|build|create|generate|retry|try again)\b/;
  const ongoing =
    /\bi(?: am|'m) (?:preparing|structuring|proposing|building|creating|generating|retrying|trying again)\b/;
  return text.split(/[.!?]/).some((sentence) =>
    subject.test(sentence) &&
    (french.test(sentence) || english.test(sentence) || ongoing.test(sentence) ||
      /\b(?:voici|here is|here's)\b/.test(sentence))
  );
}

export function profileUpdates(raw: unknown, today: string) {
  const parsed = intake.partial().parse(raw ?? {});
  if (parsed.race_date && parsed.race_date < today) throw new Error("Past race date");
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value) && new Set(value).size !== value.length) {
      throw new Error("Repeated availability");
    }
    values[key] = value;
  }
  return values;
}

export type Library = Map<string, WorkoutTemplate & { sport: string }>;
let cached: Library | undefined;
export async function library(url: string): Promise<Library> {
  if (cached) return cached;
  const result = await fetch(`${url}/storage/v1/object/public/static-assets/workout-library.json`);
  if (!result.ok) throw new Error("Workout library unavailable");
  const raw: Record<string, WorkoutTemplate[]> = await result.json();
  const map: Library = new Map();
  for (const [sport, templates] of Object.entries(raw)) {
    for (const template of templates) map.set(template.template_id, { ...template, sport });
  }
  cached = map;
  return map;
}

function structure(lib: Library, id: string, sport: string) {
  const template = lib.get(id);
  if (!template || template.sport !== sport) throw new Error("Template does not match sport");
  return materialize(template);
}

export function addDays(start: string, n: number) {
  return new Date(Date.parse(start) + n * 86400000).toISOString().slice(0, 10);
}

export function sessionDate(start: string, name: string) {
  // Existing plan weeks can start midweek. Resolve the same ISO week as iOS.
  const weekday = (new Date(start).getUTCDay() + 6) % 7;
  return addDays(start, days.indexOf(day.parse(name)) - weekday);
}

export function preparePlan(input: unknown, lib: Library, today?: string) {
  const body = importBody.parse(input);
  const { plan, weeks } = body;
  if (plan.total_weeks !== weeks.length) throw new Error("Incorrect week count");
  if (
    today && (plan.start_date < today || plan.race_date < plan.start_date ||
      plan.race_date >= addDays(plan.start_date, weeks.length * 7) ||
      new Date(plan.start_date).getUTCDay() !== 1)
  ) throw new Error("Invalid start or race date");
  let count = 0;
  const ready = weeks.sort((a, b) => a.week_number - b.week_number).map((w, i) => {
    if (w.week_number !== i + 1) throw new Error("Invalid week number");
    if (today && w.start_date !== addDays(plan.start_date, i * 7)) throw new Error("Invalid week date");
    return {
      ...w,
      sessions: w.sessions.map((s) => {
        if (today && sessionDate(w.start_date, s.day) < today) throw new Error("Past session");
        count++;
        return { ...s, structure: structure(lib, s.template_id, s.sport) };
      }),
    };
  });
  if (today && !count) throw new Error("Empty plan");
  return { ...body, weeks: ready };
}

export interface Scheduled {
  id: string;
  day: string;
  sport: string;
  type: string;
  template_id: string;
  duration_minutes: number;
  notes: string | null;
  matched_workout_id: string | null;
  completed: boolean;
}
export interface PlanContext {
  status: string;
  updated_at: string;
  start_date?: string;
  race_date?: string | null;
  plan_weeks: Array<{ week_number: number; start_date: string; plan_sessions: Scheduled[] }>;
}

export function isPlanFinished(current: PlanContext | null, today: string): boolean {
  if (!current || current.status !== "active") return false;
  if (current.race_date && current.race_date.slice(0, 10) >= today) return false;
  if (!current.plan_weeks.length) return true;
  return current.plan_weeks.every((w) => sessionDate(w.start_date, "Sunday") < today);
}

export function isFrenchText(text: string): boolean {
  return /[àâäçéèêëîïôöùûüœæ]/i.test(text) ||
    /\b(je|tu|nous|vous|les|des|pour|avec|semaine|séance|vélo|objectif|merci|bonjour|salut|demain|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\b/i
      .test(text);
}

export function proposalFallbackNotice(message: string, reply: string): string {
  return isFrenchText(reply || message)
    ? "Je n'ai pas pu préparer ce changement. Demande-moi de réessayer."
    : "I couldn't prepare that change. Please ask me to try again.";
}
function label(
  date: string,
  s: {
    sport: string;
    type: string;
    duration_minutes: number;
    template_id: string;
    notes?: string | null;
  },
) {
  return `${date} · ${s.sport} ${s.type} · ${s.duration_minutes} min · ${s.template_id}${
    s.notes ? " · " + s.notes : ""
  }`;
}

export function validateProposal(
  raw: unknown,
  current: PlanContext | null,
  today: string,
  lib: Library,
  protectedSessions = new Set<string>(),
) {
  const p = proposal.parse(raw);
  if (!p.summary.trim()) throw new Error("Missing summary");
  const base = { kind: p.kind, summary: p.summary, base_plan_updated_at: current?.updated_at ?? null };
  const changes: Array<{ before: string | null; after: string | null }> = [];
  if (p.kind === "create_plan") {
    const canReplace = !current ||
      (current.status === "failed" && !current.plan_weeks.length) ||
      isPlanFinished(current, today);
    if (!canReplace) {
      throw new Error("Plan exists");
    }
    const { plan, weeks } = preparePlan(p, lib, today);
    for (const w of weeks) {
      for (const s of w.sessions) {
        changes.push({ before: null, after: label(sessionDate(w.start_date, s.day), s) });
      }
    }
    return { ...base, changes, payload: { plan, weeks } };
  }
  if (current?.status !== "active" || isPlanFinished(current, today)) throw new Error("No active plan");
  const touched = new Set<string>();
  const destination = (number: number, day: string) => {
    const week = current.plan_weeks.find((w) => w.week_number === number);
    if (!week) throw new Error("Unknown week");
    const date = sessionDate(week.start_date, day);
    if (date < today || (current.start_date && date < current.start_date)) {
      throw new Error("Past destination");
    }
    return date;
  };
  const operations = p.operations.map((op) => {
    if (op.op === "add") {
      changes.push({ before: null, after: label(destination(op.week_number, op.day), op) });
      return { ...op, structure: structure(lib, op.template_id, op.sport) };
    }
    const week = current.plan_weeks.find((w) => w.plan_sessions.some((s) => s.id === op.session_id));
    const s = week?.plan_sessions.find((s) => s.id === op.session_id);
    if (
      !s || !week || protectedSessions.has(s.id) || s.completed || s.matched_workout_id ||
      touched.has(s.id)
    ) throw new Error("Session unavailable");
    touched.add(s.id);
    const date = destination(week.week_number, s.day);
    const before = label(date, s);
    if (op.op === "update") {
      changes.push({ before, after: label(date, { ...s, ...op }) });
      return { ...op, structure: structure(lib, op.template_id, s.sport) };
    }
    const after = op.op === "move" ? label(destination(op.to_week_number, op.to_day), s) : null;
    if (before === after) throw new Error("No change");
    changes.push({ before, after });
    return op;
  });
  return { ...base, changes, payload: { operations } };
}
