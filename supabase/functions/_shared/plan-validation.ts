import { z } from "npm:zod@4.3.6";
import { materialize, type SessionStructure, type WorkoutTemplate } from "./materialize-structure.ts";

import {
  customDuration,
  customId,
  customSession,
  expandCustom,
  validateSessionStructure,
} from "./custom-session.ts";
import { normalizeDisplayText, summarizeStructure } from "./structure-summary.ts";
import { checkProgression, type ProgressionMetrics, type QualityWeek } from "./progression.ts";
import {
  addDays,
  buildCalendarGrid,
  classifyTemplate,
  dailyCap,
  days,
  expectedRaceTemplateId,
  type Library,
  mondayOf,
  type Profile,
} from "./planner-context.ts";
export { checkProgression, summarizeStructure, validateSessionStructure };
export { addDays, days, type Library } from "./planner-context.ts";

const day = z.enum(days);
const objective = z.enum([
  "5K",
  "10K",
  "Half Marathon",
  "Marathon",
  "Sprint",
  "Olympic",
  "Ironman 70.3",
  "Ironman",
]);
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
const phase = z.enum(["Base", "Build", "Peak", "Taper", "Recovery"]);
const week = z.strictObject({
  week_number: integer.min(1).max(60),
  phase,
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
// Only internal expanded plans can carry structure. Keep the public model schemas strict.
const expandedSession = session.extend({ structure: z.unknown().optional() });
const expandedWeek = week.extend({ sessions: z.array(expandedSession).max(14) });
export const importBody = z.object({
  plan,
  weeks: z.array(week.extend({
    notes: notes.optional(),
    sessions: z.array(expandedSession.extend({ notes: notes.optional() })).max(14),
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
const smallEdit = modifySessions.extend({ operations: z.array(operation).min(1).max(4) });
const customFields = { custom: customSession, notes: z.string().max(80).nullable() };
const astraOperation = z.union([
  ...operation.options,
  z.strictObject({ session_id, op: z.literal("update"), ...customFields }),
  z.strictObject({
    week_number: weekNumber,
    op: z.literal("add"),
    day,
    is_brick: z.boolean(),
    ...customFields,
  }),
]);
const astraModify = modifySessions.extend({ operations: z.array(astraOperation).min(1).max(50) });
const expandedCreate = createPlan.extend({ weeks: z.array(expandedWeek).min(1).max(60) });
const expandedProposal = z.discriminatedUnion("kind", [expandedCreate, astraModify]);
const proposal = z.union([createPlan, modifySessions]);
type ProposalKind = z.infer<typeof proposal>["kind"];

const availability = z.array(day).max(7).nullable();
const duration = integer.min(30).max(420).nullable();
const intake = z.strictObject({
  race_objective: objective.nullable(),
  race_date: z.iso.date().nullable(),
  preferred_hard_days: availability,
  time_objective_minutes: integer.min(10).max(1200).nullable(),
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

function format(name: string, output: z.ZodType) {
  return {
    type: "json_schema",
    json_schema: {
      name,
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
const placement = {
  d: integer.min(0).max(6),
  b: z.boolean(),
  n: z.string().max(80).nullable(),
};
const compactPlan = z.strictObject({
  reply: z.string().min(1),
  summary,
  weeks: z.array(z.strictObject({
    phase,
    is_recovery: z.boolean(),
    sessions: z.array(z.union([
      z.strictObject({ t: fields.template_id, ...placement }),
      customSession.extend(placement),
    ])).max(14),
  })).min(1).max(60),
});
export const astraCreatePlanFormat = format("astra_create_plan", compactPlan);
export const astraModifyFormat = format(
  "astra_modify_sessions",
  z.strictObject({
    reply: z.string(),
    proposal: astraModify,
  }),
);
export const lunaResponseFormat = format(
  "luna_turn",
  z.strictObject({
    escalate_to_planner: z.enum(["create_plan", "modify_sessions"]).nullable(),
    reply: z.string(),
    proposal: smallEdit.nullable(),
    profile_updates: intake.nullable(),
  }),
);

function turnFormat(proposal: z.ZodType) {
  return format(
    "coach_turn",
    z.strictObject({
      reply: z.string(),
      proposal,
      profile_updates: intake.nullable(),
    }),
  );
}
export const responseFormat = turnFormat(proposal.nullable());
const requiredFormats = {
  create_plan: turnFormat(createPlan),
  modify_sessions: turnFormat(modifySessions),
};

export function coachResponseFormat(required?: ProposalKind) {
  return required ? requiredFormats[required] : responseFormat;
}

export function normalizedText(text: string) {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/[’‘]/g, "'").replace(/\s+/g, " ");
}

export function isShortConfirmation(message: string) {
  const text = normalizedText(message).replace(/[.!?,]/g, "").trim();
  return /^(?:(?:yes|oui|ok|please) )?(?:yes|oui|ok|vas[- ]y|go ahead|re-?essa(?:ie|ye)[rz]?|retry|try again|recommence[rz]?|relance[rz]?|(?:build|create|generate|make) (?:me )?(?:my|a|the) plan|(?:fais(?:[- ]moi)?|genere|cree|propose[- ]moi) (?:un|le|mon) plan)(?: please| stp| s'il te plait)?$/
    .test(text);
}

export function requiredProposalKind(input: {
  intake: boolean;
  hasLivePlan: boolean;
  message: string;
  history: Array<{ role: string; content: string }>;
}): ProposalKind | null {
  if (input.intake || !input.history.some((m) => m.role === "user")) return null;
  const text = normalizedText(input.message);
  const previous = input.history.at(-1);
  if (
    !input.hasLivePlan && isShortConfirmation(text) && previous?.role === "assistant" &&
    /\bplan\b.*\?\s*$/.test(normalizedText(previous.content))
  ) return "create_plan";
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

function templateStructure(
  lib: Library,
  s: { template_id: string; sport: string; duration_minutes: number; type: string },
  coach = true,
) {
  const template = lib.get(s.template_id);
  if (!template || template.sport !== s.sport) throw new Error("Template does not match sport");
  if (coach && template.duration_minutes !== s.duration_minutes) {
    throw new Error("Wrong template duration");
  }
  if (coach && classifyTemplate(s.template_id, s.sport) !== s.type) {
    throw new Error("Wrong template class");
  }
  return materialize(template);
}

export function sessionDate(start: string, name: string) {
  // Existing plan weeks can start midweek. Resolve the same ISO week as iOS.
  return addDays(mondayOf(start), days.indexOf(day.parse(name)));
}

// Keep the validation message safe for logs and the JSON path available for Astra.
function atPath<T>(path: string, validate: () => T): T {
  try {
    return validate();
  } catch (error) {
    if (error instanceof Error && !error.cause) error.cause = path;
    throw error;
  }
}

function resolveSession(
  lib: Library,
  s: {
    sport: string;
    type: string;
    template_id: string;
    duration_minutes: number;
    structure?: unknown;
  },
  profile: Profile = {},
  coach = true,
) {
  if (s.structure === undefined) {
    return { structure: templateStructure(lib, s, coach), duration_minutes: s.duration_minutes };
  }
  if (!coach || lib.has(s.template_id) || s.template_id !== customId(s.sport, s.type, s.structure)) {
    throw new Error("Invalid custom template ID");
  }
  const canonical = validateSessionStructure(s.structure, s.sport, profile, s.type);
  return {
    structure: canonical,
    duration_minutes: customDuration(canonical, s.sport, profile, s.duration_minutes),
  };
}

interface ValidationOptions {
  availability?: Profile;
  metrics?: ProgressionMetrics;
  warn?: (message: string) => void;
}

export function checkPreferredHardDays(
  weeks: QualityWeek[],
  preferredHardDays: string[] | null,
  availability: Profile,
) {
  const missed: number[] = [];
  if (!preferredHardDays?.length) return missed;
  for (const w of weeks) {
    if (
      w.is_recovery || w.phase === "Recovery" || w.start_date !== mondayOf(w.start_date) ||
      w.sessions.some((s) => s.type === "Race")
    ) continue;
    const quality = w.sessions.filter((s) => s.type === "Tempo" || s.type === "Intervals");
    if (quality.some((s) => preferredHardDays.includes(s.day))) continue;
    const feasible = preferredHardDays.some((d) => {
      const booked = w.sessions.filter((s) => s.day === d).reduce(
        (sum, s) => sum + s.duration_minutes,
        0,
      );
      const cap = dailyCap(availability, d);
      return quality.some((s) => {
        const available = availability[s.sport + "_days"];
        return Array.isArray(available) && available.includes(d) &&
          (cap == null || booked + s.duration_minutes <= cap);
      });
    });
    if (feasible) missed.push(w.week_number);
  }
  return missed;
}

function checkAvailability(
  weeks: QualityWeek[],
  { availability, warn = console.warn }: ValidationOptions,
  changed?: Map<QualityWeek["sessions"][number], number>,
) {
  if (!availability) return;
  // Custom sessions bypass catalog filtering. Once the athlete supplies sport
  // days, an omitted sport has no available days either.
  const scheduledSports = ["run", "bike", "swim"];
  const hasDays = scheduledSports.some((sport) => Array.isArray(availability[sport + "_days"]));
  for (const w of weeks) {
    const used = new Map<string, number>();
    for (const [i, s] of w.sessions.entries()) {
      if (s.type === "Race") continue;
      const total = (used.get(s.day) ?? 0) + s.duration_minutes;
      used.set(s.day, total);
      // Edits append incoming sessions after unchanged bookings. Count existing
      // minutes without revalidating historic exceptions to availability.
      if (changed && !changed.has(s)) continue;
      const path = changed
        ? `operations[${changed.get(s)}]`
        : `weeks[${w.week_number - 1}].sessions[${i}]`;
      const available = availability[s.sport + "_days"];
      if (
        hasDays && scheduledSports.includes(s.sport) &&
        (!Array.isArray(available) || !available.includes(s.day))
      ) {
        throw new Error("Unavailable sport day", { cause: path });
      }
      const cap = dailyCap(availability, s.day);
      if (cap != null && total > cap) throw new Error("Daily cap exceeded", { cause: path });
    }
  }
  const preferred = availability.preferred_hard_days;
  if (Array.isArray(preferred)) {
    const missed = checkPreferredHardDays(weeks, preferred, availability);
    if (missed.length) {
      warn(JSON.stringify({ event: "coach-preferred-hard-day-missed", weeks: missed }));
    }
  }
}

export function preparePlan(
  input: unknown,
  lib: Library,
  today?: string,
  opts: ValidationOptions = {},
) {
  const body = importBody.parse(input);
  const { plan, weeks } = body;
  if (plan.total_weeks !== weeks.length) throw new Error("Incorrect week count");
  // Manual imports can contain historical weeks. The Coach always supplies today.
  if (today && plan.start_date !== today && plan.start_date !== addDays(today, 1)) {
    throw new Error("Invalid start date");
  }
  const grid = today ? buildCalendarGrid(plan.start_date, plan.race_date, plan.race_objective) : null;
  if (grid && grid.weeks.length !== weeks.length) throw new Error("Plan must end in race week");
  let races = 0;
  const ready = weeks.sort((a, b) => a.week_number - b.week_number).map((w, i) => {
    if (w.week_number !== i + 1) throw new Error("Invalid week number");
    if (grid && w.start_date !== grid.weeks[i].start_date) throw new Error("Invalid week date");
    return {
      ...w,
      sessions: w.sessions.map((s, j) =>
        atPath(`weeks[${i}].sessions[${j}]`, () => {
          if (grid) {
            const date = sessionDate(w.start_date, s.day);
            if (date < plan.start_date || date > plan.race_date) {
              throw new Error("Session outside plan");
            }
            if (s.type === "Race" || s.sport === "race" || date === plan.race_date) {
              if (
                s.type !== "Race" || s.sport !== "race" || date !== plan.race_date ||
                s.template_id !== grid.expected_race_template_id
              ) throw new Error("Invalid race session");
              if (++races > 1) throw new Error("Expected one race");
            }
          }
          return {
            ...s,
            notes: grid && s.notes ? normalizeDisplayText(s.notes) : s.notes,
            ...resolveSession(lib, s, opts.availability, !!grid),
          };
        })
      ),
    };
  });
  if (grid && races !== 1) {
    throw new Error("Expected one race", { cause: `weeks[${weeks.length - 1}]` });
  }
  if (grid) checkAvailability(ready, opts);
  return { ...body, weeks: ready };
}

export function expandCompactPlan(
  compact: unknown,
  opts: ValidationOptions & {
    grid: ReturnType<typeof buildCalendarGrid>;
    raceObjective: string;
    raceDate: string;
    lib: Library;
    today?: string;
    current?: PlanContext | null;
  },
) {
  const { grid, raceObjective, raceDate, lib } = opts;
  if (
    grid.race_date !== raceDate ||
    grid.expected_race_template_id !== expectedRaceTemplateId(raceObjective)
  ) {
    throw new Error("Grid does not match race");
  }
  const parsed = compactPlan.parse(compact);
  if (parsed.weeks.length !== grid.weeks.length) {
    throw new Error("Incorrect week count", {
      cause: `weeks[${Math.min(parsed.weeks.length, grid.weeks.length)}]`,
    });
  }
  const weeks = parsed.weeks.map((w, i) => {
    const { week_number, start_date, allowed_days } = grid.weeks[i];
    const used = new Map<number, number>();
    const sessions = w.sessions.map((entry, j) =>
      atPath(`weeks[${i}].sessions[${j}]`, () => {
        const { d, b, n } = entry;
        if (!allowed_days.includes(d)) throw new Error("Day outside calendar");
        const order_in_day = used.get(d) ?? 0;
        used.set(d, order_in_day + 1);
        const slot = { day: days[d], is_brick: b, order_in_day, notes: n };
        if (!("t" in entry)) return { ...slot, ...expandCustom(entry) };
        const template = lib.get(entry.t);
        if (!template) throw new Error("Unknown template");
        return {
          ...slot,
          template_id: entry.t,
          sport: template.sport,
          type: classifyTemplate(entry.t, template.sport),
          duration_minutes: template.duration_minutes,
        };
      })
    );
    return {
      week_number,
      start_date,
      phase: w.phase,
      is_recovery: w.is_recovery,
      notes: null,
      rest_days: allowed_days.filter((d) => !used.has(d)).map((d) => days[d]),
      sessions,
    };
  });
  const plan = {
    start_date: grid.start_date,
    race_date: raceDate,
    race_objective: raceObjective,
    total_weeks: weeks.length,
  };
  return validateProposal(
    {
      kind: "create_plan",
      summary: parsed.summary,
      plan,
      weeks,
    },
    opts.current ?? null,
    opts.today ?? grid.start_date,
    lib,
    new Set(),
    opts,
  );
}

export interface Scheduled {
  id: string;
  day: string;
  sport: string;
  type: string;
  template_id: string;
  duration_minutes: number;
  notes: string | null;
  structure?: SessionStructure | null;
  structure_summary?: string;
  matched_workout_id: string | null;
  completed: boolean;
}
export interface PlanContext {
  status: string;
  updated_at: string;
  start_date?: string;
  race_date?: string | null;
  race_objective?: string | null;
  plan_weeks: Array<{
    week_number: number;
    start_date: string;
    plan_sessions: Scheduled[];
    phase?: string;
    is_recovery?: boolean;
  }>;
}

export function isPlanFinished(current: PlanContext | null, today: string): boolean {
  if (!current || current.status !== "active") return false;
  if (current.race_date && current.race_date.slice(0, 10) >= today) return false;
  if (!current.plan_weeks.length) return true;
  return current.plan_weeks.every((w) => sessionDate(w.start_date, "Sunday") < today);
}

export function isFrenchText(text: string): boolean {
  return /[àâäçéèêëîïôöùûüœæ]/i.test(text) ||
    /\b(je|tu|nous|vous|les|des|pour|avec|semaine|séance|vélo|objectif|merci|bonjour|salut|demain|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|fais|relance|recommence|propose-moi|vas-y)\b/i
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
    structure?: SessionStructure | null;
    structure_summary?: string;
  },
  lib: Library,
  profile?: Profile,
) {
  let detail = s.notes || s.structure_summary;
  if (!detail) {
    const template = s.structure ? undefined : lib.get(s.template_id);
    const structure = s.structure ?? (template && materialize(template));
    if (structure) detail = summarizeStructure(structure, s.sport, profile);
  }
  return `${date} · ${s.sport} ${s.type} · ${s.duration_minutes}\u00a0min${detail ? " · " + detail : ""}`;
}

export function validateProposal(
  raw: unknown,
  current: PlanContext | null,
  today: string,
  lib: Library,
  protectedSessions = new Set<string>(),
  opts: ValidationOptions & { luna?: boolean } = {},
) {
  const p = opts.luna ? smallEdit.parse(raw) : expandedProposal.parse(raw);
  if (!p.summary.trim()) throw new Error("Missing summary");
  const base = { kind: p.kind, summary: p.summary, base_plan_updated_at: current?.updated_at ?? null };
  const changes: Array<{ before: string | null; after: string | null }> = [];
  if (p.kind === "create_plan") {
    // Match apply_plan_proposal so Coach only offers replacements that can be applied.
    if (
      current && current.status !== "active" &&
      !(current.status === "failed" && !current.plan_weeks.length)
    ) {
      throw new Error("Plan unavailable for replacement");
    }
    const { plan, weeks } = preparePlan(p, lib, today, opts);
    if (opts.metrics) {
      checkProgression(weeks, opts.metrics, opts.availability ?? {}, plan.race_objective, opts.warn);
    }
    for (const w of weeks) {
      for (const s of w.sessions) {
        changes.push({
          before: null,
          after: label(sessionDate(w.start_date, s.day), s, lib, opts.availability),
        });
      }
    }
    return { ...base, changes, payload: { plan, weeks } };
  }
  if (current?.status !== "active" || isPlanFinished(current, today)) throw new Error("No active plan");
  const touched = new Set<string>();
  const raceDate = current.race_date?.slice(0, 10);
  const placed: Array<
    {
      date: string;
      session: QualityWeek["sessions"][number] & { template_id: string; structure_summary?: string };
    }
  > = [];
  const changed = new Map<QualityWeek["sessions"][number], number>();
  function place(date: string, session: typeof placed[number]["session"], index: number) {
    changed.set(session, index);
    if (raceDate && raceDate >= today) {
      if (date > raceDate) throw new Error("After race date");
      if (date === raceDate || session.type === "Race" || session.sport === "race") {
        const expected = expectedRaceTemplateId(current?.race_objective ?? "");
        if (
          date !== raceDate || session.type !== "Race" || session.sport !== "race" ||
          (expected && session.template_id !== expected)
        ) throw new Error("Invalid race session");
      }
    }
    placed.push({ date, session });
    return label(date, session, lib, opts.availability);
  }
  const destination = (number: number, day: string) => {
    const week = current.plan_weeks.find((w) => w.week_number === number);
    if (!week) throw new Error("Unknown week");
    const date = sessionDate(week.start_date, day);
    if (date < today || (current.start_date && date < current.start_date)) {
      throw new Error("Past destination");
    }
    return date;
  };
  const operations = p.operations.map((op, index) =>
    atPath(`operations[${index}]`, () => {
      if (op.op === "add") {
        const { week_number, day, is_brick, notes } = op;
        const fields = "custom" in op
          ? { op: op.op, week_number, day, is_brick, notes, ...expandCustom(op.custom) }
          : op;
        const add = {
          ...fields,
          notes: notes && normalizeDisplayText(notes),
          ...resolveSession(lib, fields, opts.availability),
        };
        changes.push({ before: null, after: place(destination(week_number, day), add, index) });
        return add;
      }
      const week = current.plan_weeks.find((w) => w.plan_sessions.some((s) => s.id === op.session_id));
      const s = week?.plan_sessions.find((s) => s.id === op.session_id);
      if (
        !s || !week || protectedSessions.has(s.id) || s.completed || s.matched_workout_id ||
        touched.has(s.id)
      ) throw new Error("Session unavailable");
      touched.add(s.id);
      const date = destination(week.week_number, s.day);
      const before = label(date, s, lib, opts.availability);
      if (op.op === "update") {
        const fields = "custom" in op ? expandCustom(op.custom) : { ...op, sport: s.sport };
        if (fields.sport !== s.sport) throw new Error("Cannot change sport on update");
        const update = {
          op: op.op,
          session_id: op.session_id,
          notes: op.notes && normalizeDisplayText(op.notes),
          type: fields.type,
          template_id: fields.template_id,
          ...resolveSession(lib, fields, opts.availability),
        };
        changes.push({
          before,
          after: place(date, { ...s, ...update, structure_summary: undefined }, index),
        });
        return update;
      }
      const after = op.op === "move"
        ? place(destination(op.to_week_number, op.to_day), { ...s, day: op.to_day }, index)
        : null;
      if (before === after) throw new Error("No change");
      changes.push({ before, after });
      return op;
    })
  );
  // Validate the final race day, independent of remove/add operation order.
  // Legacy plans without a race session can still receive unrelated edits.
  if (raceDate && raceDate >= today) {
    const existing = current.plan_weeks.flatMap((w) =>
      w.plan_sessions.filter((s) => sessionDate(w.start_date, s.day) === raceDate)
    );
    const added = placed.filter((entry) => entry.date === raceDate);
    if (added.length || existing.some((s) => s.type === "Race" && touched.has(s.id))) {
      const remaining = existing.filter((s) => !touched.has(s.id));
      if (added.length !== 1 || remaining.length) throw new Error("Expected one race");
    }
  }
  if (opts.availability) {
    const projected: QualityWeek[] = [];
    for (const w of current.plan_weeks) {
      const incoming = placed.filter((entry) => mondayOf(entry.date) === mondayOf(w.start_date));
      if (!incoming.length && !w.plan_sessions.some((s) => touched.has(s.id))) continue;
      projected.push({
        week_number: w.week_number,
        start_date: w.start_date < today ? today : w.start_date,
        phase: w.phase ?? "",
        is_recovery: w.is_recovery ?? false,
        sessions: [
          ...w.plan_sessions.filter((s) => !touched.has(s.id)),
          ...incoming.map((entry) => entry.session),
        ],
      });
    }
    checkAvailability(projected, opts, changed);
  }
  return { ...base, changes, payload: { operations } };
}
