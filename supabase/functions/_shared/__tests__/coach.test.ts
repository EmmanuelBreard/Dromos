import assert from "node:assert/strict";
import {
  astraCreatePlanFormat,
  astraModifyFormat,
  checkPreferredHardDays,
  checkProgression,
  coachResponseFormat,
  expandCompactPlan,
  isPlanFinished,
  type Library,
  lunaResponseFormat,
  profileUpdates,
  proposalFallbackNotice,
  replyPromisesProposal,
  requiredProposalKind,
  responseFormat,
  sessionDate,
  validateProposal,
  validateSessionStructure,
} from "../plan-validation.ts";
import { readModelStream } from "../../chat-adjust/stream.ts";
import { materialize, type WorkoutTemplate } from "../materialize-structure.ts";
import {
  addDays,
  buildCalendarGrid,
  classifyTemplate,
  expectedRaceTemplateId,
  filterTemplates,
  planStartDate,
  summarizeTemplate,
} from "../planner-context.ts";
import { workoutHistory } from "../workouts.ts";
import { formatPlannedWorkout, normalizeDisplayText } from "../structure-summary.ts";
import type { ProgressionMetrics, QualityWeek } from "../progression.ts";
import { expandCustom, segmentSeconds } from "../custom-session.ts";
import library from "../../../../ai/context/workout-library.json" with { type: "json" };

const lib: Library = new Map();
for (const [sport, templates] of Object.entries(library)) {
  for (const t of templates as WorkoutTemplate[]) lib.set(t.template_id, { ...t, sport });
}
const today = "2027-01-04";
const session = {
  day: "Tuesday",
  sport: "run",
  type: "Easy",
  template_id: "RUN_Easy_01",
  duration_minutes: 30,
  is_brick: false,
  notes: null,
  order_in_day: 0,
};
const current = {
  status: "active",
  updated_at: "2027-01-01T10:00:00Z",
  plan_weeks: [
    {
      week_number: 1,
      start_date: today,
      plan_sessions: [{
        ...session,
        id: crypto.randomUUID(),
        matched_workout_id: null,
        completed: false,
      }],
    },
  ],
};
const move = {
  op: "move",
  session_id: current.plan_weeks[0].plan_sessions[0].id,
  to_week_number: 1,
  to_day: "Friday",
};
const modify = (operations: unknown[]) => ({ kind: "modify_sessions", summary: "Change", operations });
const race = {
  ...session,
  day: "Sunday",
  sport: "race",
  type: "Race",
  template_id: "RACE_10K",
  duration_minutes: 45,
};
const create = {
  kind: "create_plan",
  summary: "First plan",
  plan: { start_date: today, race_objective: "10K", race_date: "2027-01-10", total_weeks: 1 },
  weeks: [{
    week_number: 1,
    phase: "Base",
    is_recovery: false,
    rest_days: [],
    notes: null,
    start_date: today,
    sessions: [session, race],
  }],
};

Deno.test("validate owned sessions and calculate card from actual dates", () => {
  const ready = validateProposal(modify([move]), current, today, lib);
  assert.match(ready.changes[0].before!, /2027-01-05/);
  assert.match(ready.changes[0].after!, /2027-01-08/);
  assert.equal(ready.base_plan_updated_at, current.updated_at);
  for (
    const operations of [
      [],
      [move, move],
      [{ ...move, session_id: crypto.randomUUID() }],
      [{ ...move, to_week_number: 2 }],
      [{ ...move, to_day: "Fri" }],
      [{ ...move, week_number: 1 }],
      [{
        op: "update",
        session_id: move.session_id,
        duration_minutes: 421,
        template_id: "RUN_Easy_01",
        notes: null,
        type: "Easy",
      }],
    ]
  ) {
    assert.throws(() => validateProposal(modify(operations), current, today, lib));
  }
  assert.throws(() => validateProposal(modify([move]), current, "2027-01-06", lib));
  assert.throws(() =>
    validateProposal(modify([{ ...move, to_day: "Monday" }]), current, "2027-01-05", lib)
  );
  const finished = structuredClone(current);
  finished.plan_weeks[0].plan_sessions[0].completed = true;
  assert.throws(() => validateProposal(modify([move]), finished, today, lib));
});

Deno.test("create uses import materialization and rejects invalid library, date or sports", () => {
  const result = validateProposal(create, null, today, lib);
  assert.ok(result.payload.weeks?.[0].sessions[0].structure.segments.length);
  const replacement = validateProposal(create, current, today, lib);
  assert.equal(replacement.base_plan_updated_at, current.updated_at);
  assert.deepEqual(replacement.payload, result.payload);
  for (const status of ["generating", "failed"]) {
    assert.throws(() => validateProposal(create, { ...current, status }, today, lib));
  }
  const failed = { ...current, status: "failed", plan_weeks: [] };
  assert.equal(validateProposal(create, failed, today, lib).base_plan_updated_at, failed.updated_at);
  assert.throws(() => validateProposal(create, null, "2027-01-06", lib));
  assert.throws(() => validateProposal(create, null, today, new Map()));
  for (
    const patch of [{ sport: "swim" }, { sport: "tennis" }, { duration_minutes: 0 }, { day: "Mon" }, {
      type: "invalid",
    }]
  ) {
    assert.throws(() =>
      validateProposal(
        { ...create, weeks: [{ ...create.weeks[0], sessions: [{ ...session, ...patch }, race] }] },
        null,
        today,
        lib,
      )
    );
  }
});

Deno.test("profile is an allowlist and null means unchanged", () => {
  assert.deepEqual(
    profileUpdates({ mon_duration: 45, bike_days: ["Monday"], race_date: null }, today),
    {
      mon_duration: 45,
      bike_days: ["Monday"],
    },
  );
  for (
    const bad of [{ timezone: "a" }, { email: "a" }, { mon_duration: 1 }, { race_date: "2027-02-29" }, {
      swim_days: ["Sun"],
    }, { current_weekly_hours: 30 }]
  ) {
    assert.throws(() => profileUpdates(bad, today));
  }
  const schema = JSON.stringify(responseFormat);
  assert(!schema.includes("allOf"));
  assert.equal(responseFormat.json_schema.strict, true);
});

Deno.test("SSE decodes split JSON escapes, hides payload, waits for DONE before saving", async () => {
  const reply = 'Hi "you"\n🚲';
  const raw = JSON.stringify({
    escalate_to_planner: null,
    reply,
    proposal: { summary: "private" },
    profile_updates: null,
  });
  const delta = (content: string) =>
    "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n";
  const data = Array.from(raw).map(delta).join("") + 'data: {"choices":[{"finish_reason":"stop"}]}\n\n';
  async function run(input: string) {
    const bytes = new TextEncoder().encode(input);
    let output = "";
    const turn = await readModelStream(
      new ReadableStream({
        start(controller) {
          for (const b of bytes) controller.enqueue(new Uint8Array([b]));
          controller.close();
        },
      }),
      {
        signal: new AbortController().signal,
        onText(delta) {
          output += delta;
        },
        onEscalate() {
          assert.fail("Unexpected escalation");
        },
        onUsage() {},
      },
    );
    assert.equal(turn.reply, reply);
    return output;
  }
  await assert.rejects(run(data));
  assert.equal(await run(data + "data: [DONE]\n\n"), reply);
});

Deno.test("legacy midweek plan anchors agree with the iOS calendar", () => {
  assert.equal(sessionDate("2027-01-06", "Monday"), "2027-01-04");
  assert.equal(sessionDate("2027-01-10", "Sunday"), "2027-01-10");
  const legacy = structuredClone(current);
  legacy.plan_weeks[0].start_date = "2027-01-06";
  assert.throws(() => validateProposal(modify([move]), legacy, "2027-01-06", lib));
});

Deno.test("edits use the owned session sport and materialized library structure", () => {
  const { type, template_id, duration_minutes, notes } = session;
  const update = {
    op: "update",
    session_id: move.session_id,
    type,
    template_id,
    duration_minutes,
    notes,
  };
  const add = {
    op: "add",
    week_number: 1,
    day: "Friday",
    sport: "run",
    type,
    template_id,
    duration_minutes,
    notes,
    is_brick: false,
  };
  const result = validateProposal(modify([update, add]), current, today, lib);
  assert(result.payload.operations?.every((op) => "structure" in op && op.structure.segments.length));
  assert.throws(() => validateProposal(modify([{ ...add, sport: "bike" }]), current, today, lib));
  assert.throws(() =>
    validateProposal(modify([update]), current, today, lib, new Set([move.session_id]))
  );
});

Deno.test("finished plans can be replaced with create_plan including running objectives", () => {
  const expired = {
    status: "active",
    updated_at: "2026-06-06T10:00:00Z",
    start_date: "2026-06-08",
    race_date: "2026-09-19",
    plan_weeks: [{
      week_number: 15,
      start_date: "2026-09-14",
      plan_sessions: [{
        ...session,
        id: crypto.randomUUID(),
        matched_workout_id: null,
        completed: true,
      }],
    }],
  };
  assert.equal(isPlanFinished(expired, "2026-12-29"), true);
  assert.equal(isPlanFinished(current, today), false);
  assert.equal(isPlanFinished({ ...current, race_date: "2027-01-10" }, "2027-01-10"), false);

  const runPlan = {
    ...create,
    summary: "Plan 10 km sub-37",
    plan: { start_date: today, race_objective: "10K", race_date: "2027-01-10", total_weeks: 1 },
  };
  const ready = validateProposal(runPlan, expired, today, lib);
  assert.equal(ready.kind, "create_plan");
  assert.equal(ready.base_plan_updated_at, expired.updated_at);
  assert.equal(ready.payload.plan?.race_objective, "10K");

  assert.throws(() => validateProposal(modify([move]), expired, today, lib));
  assert.deepEqual(profileUpdates({ race_objective: "10K", race_date: "2027-03-21" }, today), {
    race_objective: "10K",
    race_date: "2027-03-21",
  });
});

Deno.test("proposal fallback notice matches French or English conversation language", () => {
  assert.match(
    proposalFallbackNotice("Fais-moi un plan 10 km", "Je pars sur un départ le lundi 4 janvier."),
    /Je n'ai pas pu préparer/,
  );
  assert.match(
    proposalFallbackNotice("Build me a 10K plan", "I will start your plan next Monday."),
    /I couldn't prepare/,
  );
});

Deno.test("required Coach schemas accept only the selected proposal kind", () => {
  assert.equal(coachResponseFormat(), responseFormat);
  for (const kind of ["create_plan", "modify_sessions"] as const) {
    const { strict, schema } = coachResponseFormat(kind).json_schema;
    assert.equal(strict, true);
    assert.deepEqual(schema.required, ["reply", "proposal", "profile_updates"]);
    const proposal = schema.properties?.proposal;
    assert(proposal && typeof proposal === "object");
    assert.equal(proposal.type, "object");
    assert.equal(proposal.anyOf, undefined);
    assert(proposal.required?.includes("kind"));
    assert.deepEqual(proposal.properties?.kind, { type: "string", const: kind });
  }
  const optional = responseFormat.json_schema.schema.properties?.proposal;
  assert(optional && typeof optional === "object");
  assert(optional.anyOf?.some((option) => typeof option === "object" && option.type === "null"));
});

Deno.test("a first plan request after the assistant intake opener allows follow-up questions", () => {
  const history = [{ role: "assistant", content: "Quel est ton prochain objectif ?" }];
  const message = "Peux-tu me faire un plan 10 km ?";
  assert.equal(requiredProposalKind({ intake: false, hasLivePlan: false, history, message }), null);
});

Deno.test("retries use plan status even after an unrelated assistant message", () => {
  const history = [
    { role: "user", content: "Je prépare un 10 km." },
    { role: "assistant", content: "Quels jours préfères-tu ?" },
  ];
  const input = { intake: false, hasLivePlan: false, history, message: "Réessaye" };
  for (
    const message of ["Réessaye", "RÉESSAIE !", "retry", "Try again please", "Recommence", "Relance"]
  ) {
    assert.equal(requiredProposalKind({ ...input, message }), "create_plan", message);
    assert.equal(
      requiredProposalKind({ ...input, message, hasLivePlan: true }),
      "modify_sessions",
      message,
    );
  }
  for (
    const message of [
      "Fais-moi un plan de course",
      "Fais moi le plan",
      "Peux-tu me faire un plan ?",
      "Propose-moi un plan",
      "Génère mon plan",
      "Crée un plan 10 km",
      "Repropose le plan",
      "Build my plan",
      "Create a plan",
      "Generate a new plan",
      "Make me a plan",
      "Propose a plan",
    ]
  ) {
    assert.equal(requiredProposalKind({ ...input, message }), "create_plan", message);
    assert.equal(requiredProposalKind({ ...input, message, hasLivePlan: true }), null, message);
  }
  assert.equal(requiredProposalKind({ ...input, history: [] }), null);
  assert.equal(requiredProposalKind({ ...input, intake: true }), null);
  assert.equal(
    requiredProposalKind({ ...input, message: "Comment était ma séance hier ?", hasLivePlan: true }),
    null,
  );
  assert.equal(requiredProposalKind({ ...input, message: "Quel est le but de ce plan ?" }), null);
});

Deno.test("empty promises in French and English are distinct from advice and intake", () => {
  for (
    const reply of [
      "Je vais structurer les semaines autour du lundi.",
      "Je prépare le plan.",
      "Je vais préparer ça.",
      "Voici le plan.",
      "Je réessaie de proposer le calendrier.",
      "Je ne peux pas appliquer ce changement sans proposition de calendrier.",
      "Je réessaie : je peux préparer le plan, mais je ne peux pas appliquer un changement sans proposition de calendrier à valider. Je vais structurer les semaines...",
      "I can't apply this without a calendar proposal. Try again?",
      "I will prepare it.",
      "I’ll build the plan.",
      "I'm going to generate your schedule.",
      "I'm preparing the plan.",
      "Here is your plan.",
      "I'm retrying the calendar proposal.",
    ]
  ) assert.equal(replyPromisesProposal(reply), true, reply);
  for (
    const reply of [
      "Je peux préparer le plan.",
      "I can build a plan for your 10K.",
      "Je peux te préparer un plan pour ton 10 km, mais quels jours es-tu disponible ?",
      "I can build a plan for your 10K — which days are you available?",
      "Je vais te préparer un plan. Quels jours es-tu disponible ?  ",
      "I'll prepare your plan. Which days are you available?",
      "What is your goal and how many days are you available?",
      "Ton plan actuel comporte trois sorties par semaine.",
      "Je te propose de ralentir si tu es fatigué.",
      "Voici tes temps au tour. La séance correspond au plan.",
      "Yesterday's run went according to plan.",
    ]
  ) assert.equal(replyPromisesProposal(reply), false, reply);
});

Deno.test("strict output schemas separate Luna's routing key from the two Astra tasks", () => {
  for (
    const [format, required] of [
      [lunaResponseFormat, ["escalate_to_planner", "reply", "proposal", "profile_updates"]],
      [astraCreatePlanFormat, ["reply", "summary", "weeks"]],
      [astraModifyFormat, ["reply", "proposal"]],
    ] as const
  ) {
    assert.equal(format.json_schema.strict, true);
    const schema = format.json_schema.schema;
    assert.deepEqual(Object.keys(schema.properties!), required);
    assert.deepEqual(schema.required, required);
    assert.equal(schema.additionalProperties, false);
    assert(!JSON.stringify(schema).includes("allOf"));
  }
  const modify = astraModifyFormat.json_schema.schema.properties?.proposal;
  assert(modify && typeof modify === "object");
  assert.equal(modify.type, "object");
  const ops = modify.properties?.operations;
  assert(ops && typeof ops === "object");
  assert.equal(ops.maxItems, 50);
});

Deno.test("all race objectives map to a library entry and run races materialize as distance and RPE", () => {
  for (
    const [objective, id, duration, distance, rpe] of [
      ["5K", "RACE_5K", 25, 5000, 9],
      ["10K", "RACE_10K", 45, 10000, 9],
      ["Half Marathon", "RACE_HALF_MARATHON", 100, 21098, 8],
      ["Marathon", "RACE_MARATHON", 210, 42195, 8],
    ] as const
  ) {
    assert.equal(expectedRaceTemplateId(objective), id);
    const t = lib.get(id)!;
    assert.equal(t.sport, "race");
    assert.equal(t.duration_minutes, duration);
    const { segments } = materialize(t);
    assert(segments[0].cue);
    assert.deepEqual(segments, [{
      label: "work",
      distance_meters: distance,
      target: { type: "rpe", value: rpe },
      cue: t.segments[0].cue,
    }]);
  }
  for (
    const [objective, id] of Object.entries({
      Sprint: "RACE_Race_02",
      Olympic: "RACE_OLYMPIC",
      "Ironman 70.3": "RACE_Race_01",
      Ironman: "RACE_Race_01",
    })
  ) {
    assert.equal(expectedRaceTemplateId(objective), id);
    assert.equal(lib.get(id)?.sport, "race");
  }
});

Deno.test("classifications and summaries cover the complete materialized catalog", () => {
  for (const t of lib.values()) {
    const summary = summarizeTemplate(t);
    assert(!summary.includes("undefined"), summary);
    assert(summary.startsWith(t.template_id + "|"));
  }
  for (
    const [prefix, cls] of Object.entries({
      RUN_Z2: "Easy",
      RUN_THR: "Tempo",
      RUN_TEMPO: "Tempo",
      RUN_BRICK: "Tempo",
      RUN_VO2: "Intervals",
      RUN_RACE_4x1km: "Intervals",
      RACE_10K: "Race",
      BIKE_Intervals: "Intervals",
      BIKE_Tempo: "Tempo",
      SWIM_Easy: "Easy",
    })
  ) {
    const t = [...lib.values()].find((t) => t.template_id.startsWith(prefix))!;
    assert.equal(classifyTemplate(t.template_id, t.sport), cls);
  }
  assert.equal(summarizeTemplate(lib.get("RUN_Easy_02")!), "RUN_Easy_02|45|E|45@65v");
  assert.equal(
    summarizeTemplate(lib.get("RUN_Tempo_06")!),
    "RUN_Tempo_06|65|T|W15@75v 3x12@87v/2@70v C10@70v",
  );
  assert.equal(summarizeTemplate(lib.get("RACE_10K")!), "RACE_10K|45|R|10km@RPE9");
});

Deno.test("planner catalog filters sports, race and daily ceilings while retaining referenced IDs", () => {
  const options = {
    raceObjective: "10K",
    sports: ["run", "bike"],
    maxDurationBySport: { run: 40, bike: 60 },
  };
  const subset = filterTemplates(lib, options);
  assert.deepEqual(new Set(subset.map((t) => t.sport)), new Set(["run", "bike", "race"]));
  assert.deepEqual(subset.filter((t) => t.sport === "race").map((t) => t.template_id), ["RACE_10K"]);
  assert(subset.every((t) => t.duration_minutes <= (t.sport === "run" ? 40 : 60)));
  const referencedIds = ["RACE_OLYMPIC", "RUN_Easy_02", "SWIM_Easy_01"];
  const withReferences = filterTemplates(lib, { ...options, referencedIds });
  for (const id of referencedIds) assert(withReferences.some((t) => t.template_id === id));
});

const tuesday = "2026-12-29";
const target = "2027-03-21";
function compactFixture(start = tuesday, raceDate = target) {
  const grid = buildCalendarGrid(start, raceDate, "10K");
  const compact = {
    reply: "A plan.",
    summary: "10K",
    weeks: grid.weeks.map((w) => ({
      phase: "Build",
      is_recovery: false,
      sessions: w.week_number === grid.race_week_number
        ? [{ d: grid.race_day_index, t: "RACE_10K", b: false, n: null as string | null }]
        : [],
    })),
  };
  return { compact, opts: { grid, raceObjective: "10K", raceDate, lib } };
}

Deno.test("start respects explicit tomorrow, local 20:00 cutoff, and race today", () => {
  const opts = { raceDate: target, now: new Date("2026-12-29T19:00:00Z") };
  assert.equal(planStartDate(tuesday, "Europe/Paris", opts), "2026-12-30");
  assert.equal(planStartDate(tuesday, "America/New_York", opts), tuesday);
  assert.equal(planStartDate(tuesday, "UTC", { ...opts, message: "I can't run tomorrow." }), tuesday);
  for (const message of ["Demain", "Start tomorrow", "Je préfère commencer demain."]) {
    assert.equal(planStartDate(tuesday, "UTC", { ...opts, message }), "2026-12-30");
    assert.equal(
      planStartDate(tuesday, "Europe/Paris", { ...opts, message, raceDate: tuesday }),
      tuesday,
    );
  }
  assert.throws(() => planStartDate(tuesday, "UTC", { ...opts, raceDate: "2026-12-28" }));
});

Deno.test("midweek, tomorrow, empty Sunday and race-only plans follow the exact ISO grid", () => {
  for (
    const [start, now, first] of [
      [tuesday, tuesday, 1],
      ["2026-12-30", tuesday, 2],
      ["2027-01-03", "2027-01-03", 6],
    ] as const
  ) {
    const { compact, opts } = compactFixture(start);
    const result = expandCompactPlan(compact, { ...opts, today: now });
    const weeks = result.payload.weeks!;
    assert.equal(weeks.length, 12);
    assert.equal(weeks[0].start_date, start);
    assert.equal(weeks[0].sessions.length, 0);
    assert.equal(weeks[0].rest_days.length, 7 - first);
    assert.equal(weeks[1].start_date, "2027-01-04");
    assert.deepEqual(opts.grid.weeks[0].allowed_days, [0, 1, 2, 3, 4, 5, 6].slice(first));
    assert.deepEqual(opts.grid.weeks[1].allowed_days, [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(opts.grid.race_week_number, 12);
    assert.equal(opts.grid.race_day_index, 6);
    assert.equal(opts.grid.expected_race_template_id, "RACE_10K");
    assert.equal(weeks.at(-1)?.sessions[0].sport, "race");
    assert.match(result.changes[0].after!, /2027-03-21/);
  }
  const same = compactFixture(tuesday, tuesday);
  assert.deepEqual(same.opts.grid.weeks[0].allowed_days, [1]);
  assert.equal(expandCompactPlan(same.compact, same.opts).payload.weeks![0].rest_days.length, 0);
  assert.deepEqual(buildCalendarGrid(tuesday, "2027-01-06", "10K").weeks[1].allowed_days, [0, 1, 2]);
  const late = compactFixture("2027-01-04");
  assert.throws(() => expandCompactPlan(late.compact, { ...late.opts, today: tuesday }), /start date/);
});

Deno.test("compact expansion derives session order, rest days and enforces combined caps", () => {
  const { compact, opts } = compactFixture();
  const first = compact.weeks[0].sessions;
  first.push({ d: 1, t: "RUN_Easy_01", b: false, n: null }, {
    d: 1,
    t: "RUN_Easy_02",
    b: false,
    n: null,
  });
  const result = expandCompactPlan(compact, opts);
  assert.deepEqual(
    result.payload.weeks![0].sessions.map((s) => [s.day, s.duration_minutes, s.order_in_day]),
    [["Tuesday", 30, 0], ["Tuesday", 45, 1]],
  );
  assert.equal(result.payload.weeks![0].rest_days[0], "Wednesday");
  assert.throws(
    () => expandCompactPlan(compact, { ...opts, availability: { tue_duration: 60 } }),
    /cap/,
  );
  assert.throws(
    () => expandCompactPlan(compact, { ...opts, availability: { run_days: ["Friday"] } }),
    /Unavailable/,
  );
  first[0].d = 0;
  assert.throws(() => expandCompactPlan(compact, opts), /outside calendar/);
  first[0].d = 1;
  first[0].n = "a".repeat(81);
  assert.throws(() => expandCompactPlan(compact, opts));
});

Deno.test("full proposals reject invalid boundaries, missing, duplicate, wrong or misplaced race and wrong duration", () => {
  const valid = {
    ...create,
    plan: { ...create.plan, start_date: tuesday, race_date: "2027-01-06", total_weeks: 2 },
    weeks: [
      { ...create.weeks[0], start_date: tuesday, sessions: [session] },
      { ...create.weeks[0], week_number: 2, sessions: [{ ...race, day: "Wednesday" }] },
    ],
  };
  validateProposal(valid, null, tuesday, lib);
  const patches: Array<(p: typeof valid) => void> = [
    (p) => p.weeks[0].start_date = "2026-12-28",
    (p) => p.weeks[0].sessions[0].day = "Monday",
    (p) => p.weeks[1].start_date = "2027-01-05",
    (p) => p.weeks[1].sessions = [],
    (p) => p.weeks[1].sessions[0].day = "Tuesday",
    (p) =>
      p.weeks[1].sessions[0] = {
        ...race,
        template_id: "RACE_OLYMPIC",
        duration_minutes: 132,
        day: "Wednesday",
      },
    (p) => p.weeks[1].sessions.push({ ...race, day: "Wednesday" }),
    (p) => p.weeks[1].sessions.push({ ...session, day: "Wednesday" }),
    (p) => p.weeks[1].sessions.push({ ...session, day: "Thursday" }),
    (p) => p.weeks[0].sessions[0].duration_minutes = 31,
    (p) => p.plan.race_date = "2027-01-11",
    (p) => {
      p.plan.total_weeks++;
      p.weeks.push({ ...p.weeks[1], week_number: 3, start_date: "2027-01-11", sessions: [] });
    },
  ];
  for (const patch of patches) {
    const p = structuredClone(valid);
    patch(p);
    assert.throws(() => validateProposal(p, null, tuesday, lib), String(patch));
  }
});

Deno.test("edits protect race day and allow an exact replacement in either operation order", () => {
  const scheduled = {
    ...race,
    day: "Thursday",
    id: crypto.randomUUID(),
    completed: false,
    matched_workout_id: null,
  };
  const active = {
    ...current,
    race_date: "2027-01-07",
    race_objective: "10K",
    plan_weeks: [{
      ...current.plan_weeks[0],
      plan_sessions: [...current.plan_weeks[0].plan_sessions, scheduled],
    }],
  };
  const remove = { op: "remove", session_id: scheduled.id };
  const add = {
    op: "add",
    week_number: 1,
    sport: "race",
    day: "Thursday",
    type: "Race",
    template_id: "RACE_10K",
    notes: null,
    duration_minutes: 45,
    is_brick: false,
  };
  for (const ops of [[remove, add], [add, remove]]) validateProposal(modify(ops), active, today, lib);
  const run = {
    ...add,
    day: "Wednesday",
    sport: "run",
    type: "Easy",
    template_id: "RUN_Easy_01",
    duration_minutes: 30,
  };
  for (
    const ops of [
      [remove],
      [move],
      [add],
      [{ ...move, to_day: "Thursday" }],
      [{ ...move, session_id: scheduled.id, to_day: "Wednesday" }],
      [{ ...run, day: "Thursday" }],
      [{ ...run, day: "Friday" }],
      [{ ...run, duration_minutes: 31 }],
      [{
        op: "update",
        session_id: move.session_id,
        type: "Easy",
        template_id: "RUN_Easy_01",
        duration_minutes: 31,
        notes: null,
      }],
      [remove, { ...add, template_id: "RACE_5K", duration_minutes: 25 }],
    ]
  ) assert.throws(() => validateProposal(modify(ops), active, today, lib));
});

Deno.test("profile stores explicit flexibility and goal time, rejecting bad preferences and limits", () => {
  for (const preferred_hard_days of [["Tuesday"], []]) {
    const update = { preferred_hard_days, time_objective_minutes: 37 };
    assert.deepEqual(profileUpdates(update, today), update);
  }
  assert.deepEqual(
    profileUpdates({ preferred_hard_days: null, time_objective_minutes: null }, today),
    {},
  );
  for (const bad of [["Sunday", "Sunday"], ["Fri"]]) {
    assert.throws(() => profileUpdates({ preferred_hard_days: bad }, today));
  }
  for (const n of [9, 1201, 37.5]) {
    assert.throws(() => profileUpdates({ time_objective_minutes: n }, today));
  }
});

Deno.test("preferred days warn only on feasible misses in normal full weeks", () => {
  const quality = { ...session, day: "Friday", type: "Tempo", duration_minutes: 65 };
  const full = { ...create.weeks[0], sessions: [quality] };
  const availability = {
    run_days: ["Tuesday", "Friday"],
    tue_duration: 65,
    preferred_hard_days: ["Tuesday"],
  };
  const preferred = ["Tuesday"];
  assert.deepEqual(checkPreferredHardDays([full], preferred, availability), [1]);
  assert.deepEqual(checkPreferredHardDays([full], [], availability), []);
  assert.deepEqual(checkPreferredHardDays([full], preferred, { run_days: ["Friday"] }), []);
  assert.deepEqual(
    checkPreferredHardDays([full], preferred, { ...availability, tue_duration: 60 }),
    [],
  );
  assert.deepEqual(
    checkPreferredHardDays(
      [
        { ...full, start_date: tuesday },
        { ...full, is_recovery: true },
        { ...full, phase: "Recovery" },
        { ...full, sessions: [quality, race] },
        { ...full, sessions: [session] },
        { ...full, sessions: [{ ...quality, day: "Tuesday" }] },
        { ...full, sessions: [quality, session] },
      ],
      preferred,
      availability,
    ),
    [],
  );
  const { compact, opts } = compactFixture();
  compact.weeks[1].sessions.push({ d: 4, t: "RUN_Tempo_06", b: false, n: null });
  const warnings: string[] = [];
  expandCompactPlan(compact, { ...opts, availability, warn: (line) => warnings.push(line) });
  assert.deepEqual(warnings.map((line) => JSON.parse(line)), [{
    event: "coach-preferred-hard-day-missed",
    weeks: [2],
  }]);
});

Deno.test("workout history uses full local 7/28/90 day windows, Monday totals, weighted pace and goal anchors", async () => {
  function row(ago: number, sport: string, minutes: number, km: number | null) {
    return {
      start_date_local: addDays(tuesday, -ago) + "T20:30:00",
      normalized_sport: sport,
      duration_seconds: 60 * minutes,
      distance_meters: km == null ? null : km * 1000,
    };
  }
  const data = [
    row(0, "run", 30, 5),
    row(0, "swim", 30, 1),
    row(1, "bike", 60, 20),
    row(1, "run", 20, null),
    row(2, "strength", 10, null),
    row(6, "run", 60, 12),
    row(7, "run", 40, 8),
    ...Array.from({ length: 12 }, (_, i) => row(8 + i, "bike", 30, 10)),
    row(27, "run", 90, 15),
    row(28, "run", 120, 20),
    row(89, "run", 30, 5),
  ];
  const query = {
    from() {
      return this;
    },
    select() {
      return this;
    },
    eq() {
      return this;
    },
    or() {
      return this;
    },
    gte(_: string, start: string) {
      assert.equal(start, addDays(tuesday, -89));
      return this;
    },
    lt(_: string, end: string) {
      assert.equal(end, "2026-12-30");
      return this;
    },
    order() {
      return { data, error: null };
    },
  };
  const { metrics, activities } = await workoutHistory(
    query as unknown as Parameters<typeof workoutHistory>[0],
    "user",
    tuesday,
    { vma: 18, race_objective: "10K", time_objective_minutes: 37 },
  );
  assert.equal(activities.length, data.length);
  assert.equal(metrics.as_of, tuesday);
  assert.deepEqual(metrics.run?.d7, { sessions: 3, km: 17, min: 110, weekly_hours: 1.83 });
  assert.deepEqual(metrics.run?.d28, { sessions: 5, km: 40, min: 240, weekly_hours: 1 });
  assert.deepEqual(metrics.run?.d90, { sessions: 7, km: 65, min: 390, weekly_hours: 0.51 });
  assert.equal(metrics.run?.longest_28d_min, 90);
  assert.equal(metrics.run?.longest_28d_km, 15);
  assert.equal(metrics.run?.recent_pace_sec_km, 330);
  assert.equal(metrics.bike?.d28.sessions, 13);
  assert.equal(metrics.swim?.d7.min, 30);
  assert.deepEqual(metrics.week_to_date, {
    run_min: 50,
    run_km: 5,
    bike_min: 60,
    swim_min: 30,
    sessions: 4,
  });
  assert.equal(metrics.recent7.length, 6);
  assert.deepEqual(metrics.recent7.at(-1), ["2026-12-23", "run", 60, 12]);
  assert.deepEqual(metrics.anchors, {
    goal_pace_sec_km: 222,
    vma_kmh: 18,
    vma_paces_sec_km: {
      65: 308,
      70: 286,
      75: 267,
      80: 250,
      85: 235,
      87: 230,
      88: 227,
      90: 222,
      95: 211,
      98: 204,
      100: 200,
    },
  });
});

const athlete = { vma: 18, ftp: 250, css_seconds_per100m: 100 };
const distanceReps = { r: 3, x: 2000, u: "m", q: "p228", g: 120 };
const intervals = { s: "run", k: "I", m: 27, a: [distanceReps] };
function customFixture(entries: unknown[], availability: Record<string, unknown> = athlete) {
  const { compact, opts } = compactFixture(today, "2027-01-10");
  const sessions = entries.map((entry) => ({ d: 1, b: false, n: null, ...entry as object }));
  return expandCompactPlan({
    ...compact,
    weeks: [{ ...compact.weeks[0], sessions: [...sessions, ...compact.weeks[0].sessions] }],
  }, { ...opts, availability });
}
function expanded(entry: unknown, profile?: Record<string, unknown>) {
  return customFixture([entry], profile).payload.weeks![0].sessions[0];
}

Deno.test("Astra strict schemas have flat custom alternatives, Luna stays template-only", () => {
  function verify(value: unknown) {
    if (!value || typeof value !== "object") return;
    if ("type" in value && value.type === "object") {
      const obj = value as { properties?: object; required?: string[]; additionalProperties?: boolean };
      assert.equal(obj.additionalProperties, false);
      assert.deepEqual(obj.required, Object.keys(obj.properties!));
    }
    for (const child of Object.values(value)) verify(child);
  }
  for (const format of [astraCreatePlanFormat, astraModifyFormat]) {
    const schema = format.json_schema.schema;
    verify(schema);
    assert.doesNotMatch(JSON.stringify(schema), /\$ref|allOf|oneOf/);
    assert.match(JSON.stringify(schema), /"q":/);
  }
  assert.doesNotMatch(JSON.stringify(lunaResponseFormat), /"custom"|"q":/);
});

Deno.test("custom run repeats produce stable IDs, exact recovery count and readable cards", () => {
  const plan = customFixture([intervals]);
  const s = plan.payload.weeks![0].sessions[0];
  assert.match(s.template_id, /^CUSTOM_RUN_I_[a-f0-9]{8}$/);
  assert(!lib.has(s.template_id));
  assert.equal(s.template_id, expanded({ ...intervals, m: 30, n: "Run relaxed" }).template_id);
  assert.notEqual(
    s.template_id,
    expanded({ ...intervals, a: [{ ...distanceReps, q: "p230" }] }).template_id,
  );
  assert.equal(s.type, "Intervals");
  assert.equal(s.duration_minutes, 27);
  assert.deepEqual(s.structure.segments, [{
    label: "repeat",
    repeats: 3,
    recovery: { label: "recovery", duration_minutes: 2 },
    segments: [{
      label: "work",
      distance_meters: 2000,
      target: { type: "pace_per_km", value: "3:48" },
    }],
  }]);
  assert.equal(segmentSeconds(s.structure.segments[0], "run", athlete), 1608);
  assert.match(plan.changes[0].after!, /3\u00a0×\u00a02\u00a0km @ 3:48\/km \(rec 2'\)/);
  assert.match(
    customFixture([{ ...intervals, n: "Keep it smooth" }]).changes[0].after!,
    /Keep it smooth$/,
  );
});

Deno.test("all compact targets expand to typed canonical values, including ranges and fractional minutes", () => {
  for (
    const [sport, q, target] of [
      ["run", "v85-90", { type: "vma_pct", min: 85, max: 90 }],
      ["bike", "f98", { type: "ftp_pct", value: 98 }],
      ["swim", "c95-100", { type: "css_pct", min: 95, max: 100 }],
      ["run", "h70-80", { type: "hr_pct_max", min: 70, max: 80 }],
      ["swim", "z4", { type: "hr_zone", value: 4 }],
      ["bike", "e10", { type: "rpe", value: 10 }],
      ["bike", "w230-245", { type: "power_watts", min: 230, max: 245 }],
      ["run", "p228", { type: "pace_per_km", value: "3:48" }],
      ["swim", "s105", { type: "pace_per_100m", value: "1:45" }],
    ]
  ) {
    const result = expanded({ s: sport, k: "E", m: 1, a: [{ l: "a", x: 41, u: "s", q }] });
    assert.equal(result.type, "Easy");
    assert.deepEqual(result.structure.segments[0], { label: "work", duration_minutes: 0.68, target });
  }
  const a = ["w", "d", "a", "r", "c"].map((l) => ({ l, x: 60, u: "s", q: "e3" }));
  const result = expanded({ s: "run", k: "T", m: 5, a });
  assert.equal(result.type, "Tempo");
  assert.deepEqual(result.structure.segments.map((s) => s.label), [
    "warmup",
    "drill",
    "work",
    "recovery",
    "cooldown",
  ]);
});

Deno.test("quantities stay together in notes across create, add and update", () => {
  const notes = "3 × 1 500 m ou 3×1,5 km, 2 min à 170 bpm";
  const expected = "3\u00a0×\u00a01\u00a0500\u00a0m ou 3\u00a0×\u00a01,5\u00a0km, 2\u00a0min à 170\u00a0bpm";
  assert.equal(normalizeDisplayText(notes), expected);
  assert.equal(normalizeDisplayText(expected), expected);
  assert.equal(
    normalizeDisplayText("90 s, 245 W, 95 %, 80 rpm\n2 minutes à 1:40/100m"),
    "90\u00a0s, 245\u00a0W, 95\u00a0%, 80\u00a0rpm\n2 minutes à 1:40/100m",
  );
  const custom = { ...intervals, m: 31 };
  const created = expanded({ ...custom, n: notes });
  assert.equal(created.notes, expected);
  assert.equal(created.duration_minutes, 27);
  const changes = validateProposal(modify([
    { op: "add", week_number: 1, day: "Tuesday", is_brick: false, custom, notes },
    { op: "update", session_id: move.session_id, custom, notes },
  ]), current, today, lib);
  for (const op of changes.payload.operations!) {
    assert(op.op === "add" || op.op === "update");
    assert.equal(op.notes, expected);
    assert.equal(op.duration_minutes, 27);
  }
});

Deno.test("canonical feedback renders distance, percentage ranges, watts and passive swim rest", () => {
  const run = expanded({
    ...intervals,
    m: 47,
    a: [
      { l: "w", x: 600, u: "s", q: "v65-70" },
      distanceReps,
      { l: "c", x: 600, u: "s", q: "z1" },
    ],
  });
  assert.equal(
    formatPlannedWorkout(run.structure, "run", athlete),
    "warmup 10' @ 4:46–5:08/km → 3\u00a0×\u00a02\u00a0km @ 3:48/km (rec 2') → cooldown 10' @ Z1",
  );
  const bike = expanded({ s: "bike", k: "T", m: 35, a: [{ r: 2, x: 900, u: "s", q: "f98", g: 300 }] });
  assert.equal(bike.duration_minutes, 35);
  assert.equal(formatPlannedWorkout(bike.structure, "bike", athlete), "2\u00a0×\u00a015' @ 245\u00a0W (rec 5')");
  const swim = expanded({ s: "swim", k: "I", m: 8, a: [{ r: 4, x: 100, u: "m", q: "c100", g: 20 }] });
  assert.equal(swim.duration_minutes, 8);
  assert.equal(swim.structure.segments[0].rest_seconds, 20);
  assert.equal(swim.structure.segments[0].recovery, undefined);
  assert.equal(formatPlannedWorkout(swim.structure, "swim", athlete), "4\u00a0×\u00a0100\u00a0m @ 1:40/100m (rest 20\u00a0s)");
});

Deno.test("distance durations resolve pace, percentage midpoints and sport fallbacks", () => {
  for (
    const [s, x, q, profile, expected] of [
      ["run", 2000, "v75-85", athlete, 500],
      ["run", 3000, "e3", athlete, 800],
      ["run", 1000, "v75", {}, 300],
      ["swim", 200, "s90", athlete, 180],
      ["swim", 200, "c75-85", athlete, 250],
      ["swim", 200, "e4", athlete, 200],
      ["swim", 200, "c90", {}, 220],
      ["bike", 10000, "w250", athlete, 1200],
    ] as const
  ) {
    const m = Math.round(expected / 60);
    const result = expanded({ s, m, k: "E", a: [{ l: "a", x, u: "m", q }] }, profile);
    assert.equal(result.duration_minutes, m);
    assert.equal(segmentSeconds(result.structure.segments[0], s, profile), expected);
  }
});

Deno.test("distance repeats round only after work and inter-rep gaps are summed", () => {
  for (
    const [s, x, q, profile, total] of [
      ["run", 1500, "p229", athlete, 1150.5],
      ["run", 2000, "v75-85", athlete, 1620],
      ["swim", 200, "s90", athlete, 660],
      ["swim", 200, "c75-85", athlete, 870],
      ["swim", 200, "c90", {}, 780],
      ["bike", 5000, "f80", athlete, 1920],
    ] as const
  ) {
    const m = Math.round(total / 60);
    const result = expanded({ s, m: m + 3, k: "I", a: [{ r: 3, x, u: "m", q, g: 60 }] }, profile);
    assert.equal(segmentSeconds(result.structure.segments[0], s, profile), total);
    assert.equal(result.duration_minutes, m);
  }
});

Deno.test("server reconciles small and intermediate errors, rejects beyond 8 minutes or 20%, applies caps last", () => {
  function timed(m: number, actual: number) {
    return { s: "run", k: "E", m, a: [{ l: "a", x: actual * 60, u: "s", q: "e4" }] };
  }
  for (const [m, actual] of [[30, 25], [30, 38], [90, 99], [100, 120], [100, 80], [420, 422]]) {
    assert.equal(expanded(timed(m, actual)).duration_minutes, Math.min(420, actual));
  }
  for (const [m, actual] of [[30, 39], [30, 21], [100, 121], [100, 79]]) {
    assert.throws(() => expanded(timed(m, actual)), /Duration mismatch/);
  }
  assert.throws(() => customFixture([timed(30, 34), timed(30, 30)], { tue_duration: 60 }), /Daily cap/);
  assert.throws(() => expanded(intervals, { run_days: ["Wednesday"] }), /Unavailable sport/);
  assert.throws(
    () => expanded(intervals, { bike_days: ["Tuesday"], run_days: null }),
    /Unavailable sport/,
  );
});

Deno.test("invalid custom grammar, ranges, sports, depth, measures and excessive leaves are rejected", () => {
  for (
    const q of [
      "",
      "3:48",
      "v90%",
      "p228-230",
      "p228.5",
      "v95-90",
      "v49",
      "v106",
      "p149",
      "p601",
      "p180",
      "p405",
      "f80",
      "c95",
      "s95",
      "w200",
      "z6",
      "z2-3",
      "e0",
      "e11",
      "h101",
      "h49",
    ]
  ) {
    assert.throws(
      () => expanded({ ...intervals, a: [{ ...distanceReps, q }] }),
      /target|sport|VMA|integer|seconds/i,
      q,
    );
  }
  for (
    const [s, q] of [["bike", "w801"], ["bike", "f39"], ["swim", "c121"], ["swim", "s59"], [
      "swim",
      "p200",
    ]]
  ) {
    assert.throws(
      () => expanded({ s, k: "E", m: 1, a: [{ l: "a", x: 60, u: "s", q }] }),
      /target|sport/i,
    );
  }
  const leaf = { label: "work", duration_minutes: 1 };
  const block = { label: "repeat", repeats: 30, segments: [leaf], rest_seconds: 10 };
  for (
    const segments of [
      [],
      Array(17).fill(leaf),
      [block, block, block],
      [{ ...block, segments: [block] }],
      [{ ...leaf, distance_meters: 10 }],
      [{ label: "work" }],
      [{ ...leaf, label: "anything" }],
      [{ ...leaf, duration_minutes: Infinity }],
      [{ ...leaf, cue: "x".repeat(81) }],
      [{ ...leaf, target: { type: "pace_per_km", value: "3:99" } }],
      [{ ...leaf, target: { type: "rpe", value: 4, max: 7 } }],
    ]
  ) assert.throws(() => validateSessionStructure({ segments }, "run", athlete));
  for (
    const a of [[], [{ ...distanceReps, r: 31 }], [{ ...distanceReps, g: 9 }], [{
      ...distanceReps,
      x: -1,
    }]]
  ) {
    assert.throws(() => expanded({ ...intervals, a }));
  }
  assert.throws(
    () => expanded({ ...intervals, a: [{ l: "w", x: 1200, u: "s", q: "e4" }] }),
    /requires work/,
  );
});

Deno.test("only Astra can prescribe custom adds and updates, preserving sport and existing bookings", () => {
  const add = {
    op: "add",
    week_number: 1,
    day: "Tuesday",
    is_brick: false,
    custom: intervals,
    notes: null,
  };
  const update = { op: "update", session_id: move.session_id, custom: intervals, notes: null };
  const result = validateProposal(modify([add, update]), current, today, lib);
  for (const op of result.payload.operations!) {
    assert("structure" in op && !("custom" in op));
    assert.equal(op.duration_minutes, 27);
    assert.equal(op.template_id, expanded(intervals).template_id);
    assert.deepEqual(op.structure, expanded(intervals).structure);
  }
  assert.throws(() => validateProposal(modify([add]), current, today, lib, new Set(), { luna: true }));
  assert.throws(
    () =>
      validateProposal(
        modify([{ ...update, custom: { ...intervals, s: "bike" } }]),
        current,
        today,
        lib,
      ),
    /sport/,
  );
  assert.throws(
    () =>
      validateProposal(modify([add]), current, today, lib, new Set(), {
        availability: { tue_duration: 56 },
      }),
    /Daily cap/,
  );
});

const emmanuel = {
  ...athlete,
  time_objective_minutes: 37,
  run_days: ["Monday", "Tuesday", "Friday", "Sunday"],
  preferred_hard_days: ["Tuesday", "Friday"],
  mon_duration: 60,
  tue_duration: 75,
  fri_duration: 60,
  sun_duration: 120,
};
const recentRun = {
  run: {
    d28: { min: 800, sessions: 16 },
    longest_28d_min: 70,
    quality_28d: {
      total_count: 7,
      sessions: [{ confidence: "recorded", work_total_m: 6000, work_sec_km: 229, recovery_sec: 120 }],
    },
  },
};
function timedRun(d: number, m: number, k = "E", q = "v70") {
  return { d, b: false, n: null, s: "run", k, m, a: [{ l: "a", x: m * 60, u: "s", q }] };
}

Deno.test("progression warnings include the original six diagnostics without rejecting a valid plan", () => {
  const { compact, opts } = compactFixture(today, "2027-01-31");
  const warnings: string[] = [];
  const short = { ...timedRun(1, 23, "I"), a: [{ r: 6, x: 180, u: "s", q: "p228", g: 60 }] };
  const sessions = [short, timedRun(0, 52), timedRun(4, 55), timedRun(6, 70)];
  const result = expandCompactPlan({
    ...compact,
    weeks: [
      ...[sessions, sessions, [...sessions.slice(0, 3), timedRun(6, 120)]].map((sessions, i) => ({
        phase: i === 2 ? "Peak" : "Build",
        is_recovery: false,
        sessions,
      })),
      compact.weeks.at(-1),
    ],
  }, { ...opts, availability: emmanuel, metrics: recentRun, warn: (w) => warnings.push(w) });
  assert.equal(result.payload.weeks?.length, 4);
  const issues = warnings.map((w) => JSON.parse(w));
  assert(issues.every((w) => w.event === "coach-progression"));
  assert.deepEqual(Object.fromEntries(issues.map((w) => [w.code, w.weeks])), {
    subT_share: [1, 2, 3],
    quality_missing: [1, 2, 3],
    quality_regression: [1],
    volume_flat: [2],
    volume_spike: [3],
    long_stalled: [2],
    specificity_missing: [3],
  });
});

type PlannedRun = QualityWeek["sessions"][number];

function trainingWeek(n: number, sessions: PlannedRun[], phase = "Base"): QualityWeek {
  return {
    week_number: n,
    start_date: addDays(today, (n - 1) * 7),
    phase,
    is_recovery: phase === "Recovery",
    sessions,
  };
}

function warningsFor(
  weeks: QualityWeek[],
  metrics: ProgressionMetrics = recentRun,
  profile: Record<string, unknown> = emmanuel,
) {
  const warnings: Record<string, number[]> = {};
  const codes = checkProgression(weeks, metrics, profile, "10K", (line) => {
    const { code, weeks } = JSON.parse(line);
    warnings[code] = weeks;
  });
  assert.deepEqual(codes, Object.keys(warnings));
  return warnings;
}

function qualityRun(q: string, minutes: number, day = "Tuesday"): PlannedRun {
  const run = expandCustom({
    s: "run",
    k: "I",
    m: 50,
    a: [
      { l: "w", x: 600, u: "s", q: "v65" },
      { r: 2, x: minutes * 30, u: "s", q, g: 60 },
      { l: "c", x: (39 - minutes) * 60, u: "s", q: "v60" },
    ],
  });
  return { ...run, day, structure: validateSessionStructure(run.structure, "run") };
}

Deno.test("volume_spike caps normal growth across deloads, long runs and partial Week 1", () => {
  function week(n: number, volume: number, long: number) {
    return trainingWeek(n, [
      { ...session, duration_minutes: long },
      ...["Monday", "Friday", "Sunday"].map((day) => ({
        ...session,
        day,
        duration_minutes: (volume - long) / 3,
      })),
    ]);
  }
  const first = week(1, 200, 80);
  const rest = trainingWeek(2, [], "Recovery");
  assert.equal(warningsFor([first, rest, week(3, 220, 90)]).volume_spike, undefined);
  assert.deepEqual(warningsFor([first, rest, week(3, 221, 90)]).volume_spike, [3]);
  assert.deepEqual(warningsFor([first, rest, week(3, 210, 91)]).volume_spike, [3]);
  assert.deepEqual(warningsFor([week(1, 200, 81)]).volume_spike, [1]);
  const partial = {
    ...trainingWeek(1, [{ ...session, day: "Sunday", duration_minutes: 64 }]),
    start_date: addDays(today, 5),
  };
  assert.deepEqual(warningsFor([partial]).volume_spike, [1]); // 64 × 7/2 = 224
  const shorter = { ...partial, sessions: [{ ...session, day: "Sunday", duration_minutes: 60 }] };
  assert.equal(warningsFor([shorter]).volume_spike, undefined);
  assert.deepEqual(
    warningsFor([shorter], { ...recentRun, week_to_date: { run_min: 161 } }).volume_spike,
    [1],
  );
});

Deno.test("subT_share counts only work across all runs, including repeats and easy-run finishes", () => {
  for (const q of ["v80", "v85-89", "h80", "h88", "z3", "z4", "p235", "p255"]) {
    for (const minutes of [14, 15, 30, 31]) {
      const finish = { ...qualityRun(q, minutes), type: "Easy" };
      const easy = { ...qualityRun("v70", 20, "Friday"), type: "Easy" };
      const result = warningsFor([trainingWeek(1, [finish, easy])]);
      assert.deepEqual(result.subT_share, minutes < 15 || minutes > 30 ? [1] : undefined, q);
    }
  }
  const mixed = qualityRun("p245", 15);
  mixed.structure!.segments.push(
    { label: "recovery", duration_minutes: 10, target: { type: "hr_zone", value: 5 } },
    { label: "cooldown", duration_minutes: 10, target: { type: "hr_zone", value: 3 } },
  );
  const week = trainingWeek(1, [mixed, qualityRun("p235", 15, "Friday")]);
  const result = warningsFor([week]);
  assert.equal(result.subT_share, undefined);
  assert.equal(result.x_too_early, undefined);
  assert.equal(result.intensity_too_high, undefined);
  for (const phase of ["Recovery", "Taper"]) {
    assert.equal(warningsFor([trainingWeek(1, [session], phase)]).subT_share, undefined);
  }
  assert.equal(
    warningsFor([{ ...trainingWeek(1, [session]), start_date: addDays(today, 1) }]).subT_share,
    undefined,
  );
});

Deno.test("only mixed Build and Peak weeks allow 10–15% sub-threshold work", () => {
  for (const phase of ["Base", "Build", "Peak"]) {
    const share = (minutes: number, other: PlannedRun) =>
      warningsFor([trainingWeek(1, [qualityRun("v82", minutes), other], phase)]).subT_share;
    const easy = qualityRun("v70", 8, "Friday");
    assert.deepEqual(share(14, easy), [1]);
    for (const other of [qualityRun("v95", 8, "Friday"), qualityRun("p222", 8, "Friday"),
      { ...easy, notes: "Test" }]) {
      assert.deepEqual(share(9, other), [1]);
      assert.deepEqual(share(10, other), phase === "Base" ? [1] : undefined);
      assert.deepEqual(share(31, other), [1]);
    }
  }
});

Deno.test("Peak specificity counts distance reps at a VMA range midpoint near goal pace", () => {
  function missing(q: string, meters: number) {
    const run = expanded({ ...intervals, m: 27, a: [{ ...distanceReps, x: meters, q }] });
    return warningsFor([trainingWeek(11, [run], "Peak")]).specificity_missing;
  }
  assert.equal(missing("v87-90", 2000), undefined);
  assert.deepEqual(missing("v87-90", 1950), [11]);
  assert.deepEqual(missing("v80-84", 2000), [11]);
});

Deno.test("x_too_early recognizes Base VO2 targets and exempts individual strides through 30 s", () => {
  for (const q of ["v93", "h90", "z5", "e9", "p224"]) {
    const reps = qualityRun(q, 2);
    assert.deepEqual(warningsFor([trainingWeek(1, [reps])]).x_too_early, [1], q);
    assert.equal(warningsFor([trainingWeek(1, [reps], "Build")]).x_too_early, undefined);
    assert.equal(warningsFor([trainingWeek(1, [qualityRun(q, 1)])]).x_too_early, undefined);
  }
  for (const q of ["v92", "h89", "z4", "e8", "p225"]) {
    assert.equal(warningsFor([trainingWeek(1, [qualityRun(q, 2)])]).x_too_early, undefined, q);
  }
});

Deno.test("intensity_too_high enforces the non-Peak, Peak and combined Z3+ limits", () => {
  function high(q: string, minutes: number, phase = "Build", subT = 20) {
    const runs = [qualityRun(q, minutes), qualityRun("v85", subT, "Friday")];
    return warningsFor([trainingWeek(1, runs, phase)]).intensity_too_high;
  }
  for (const q of ["v90", "h89", "z5", "e9", "p229", "p222"]) {
    assert.equal(high(q, 10), undefined, q);
    assert.deepEqual(high(q, 11), [1], q);
    assert.equal(high(q, 12, "Peak"), undefined, q);
    assert.deepEqual(high(q, 13, "Peak"), [1], q);
  }
  assert.equal(high("p222", 8, "Build", 24), undefined);
  assert.deepEqual(high("p222", 8, "Build", 25), [1]);
  assert.deepEqual(high("e6", 9, "Build", 24), [1]);
});

Deno.test("hard_too_frequent uses available days, calendar order and Sunday to Monday spacing", () => {
  const hard = (day: string) => qualityRun("h85", 10, day);
  const three = trainingWeek(1, ["Friday", "Monday", "Wednesday"].map(hard));
  const fiveDays = { ...emmanuel, run_days: [...emmanuel.run_days, "Wednesday"] };
  assert.deepEqual(warningsFor([three]).hard_too_frequent, [1]);
  assert.equal(warningsFor([three], recentRun, fiveDays).hard_too_frequent, undefined);
  const four = { ...three, sessions: [...three.sessions, hard("Sunday")] };
  assert.deepEqual(warningsFor([four], recentRun, fiveDays).hard_too_frequent, [1]);
  const sunday = trainingWeek(1, [hard("Sunday")], "Recovery");
  const monday = trainingWeek(2, [{ ...hard("Monday"), type: "Tempo" }]);
  assert.deepEqual(warningsFor([sunday, monday]).hard_too_frequent, [2]);
  assert.equal(warningsFor([sunday, trainingWeek(2, [hard("Tuesday")])]).hard_too_frequent, undefined);
  assert.deepEqual(
    warningsFor([trainingWeek(1, [hard("Friday"), hard("Thursday")])]).hard_too_frequent,
    [1],
  );
});

Deno.test("pace_progression_without_evidence compares median sub-T pace only before testing", () => {
  const first = trainingWeek(1, [qualityRun("p245", 20), qualityRun("p235", 20, "Friday")]);
  const warning = (weeks: QualityWeek[]) => warningsFor(weeks).pace_progression_without_evidence;
  assert.equal(warning([first, trainingWeek(2, [qualityRun("p237", 20)])]), undefined);
  const faster = trainingWeek(3, [qualityRun("p236", 20)], "Build");
  assert.deepEqual(warning([first, trainingWeek(2, [], "Recovery"), faster]), [3]);
  for (const notes of ["Test 5 km", "Time trial", "tune-up", "5K", "10K"]) {
    const test = { ...qualityRun("p218", 16), notes };
    assert.equal(warning([first, trainingWeek(2, [test], "Recovery"), faster]), undefined, notes);
    const later = { ...faster, sessions: [...faster.sessions, { ...test, day: "Friday" }] };
    assert.deepEqual(warning([first, later]), [3]);
  }
});

Deno.test("Emmanuel's Norwegian Singles + 10K Hybrid plan passes all progression checks", () => {
  const { compact, opts } = compactFixture(today, "2027-03-28");
  function reps(d: number, n: string, r: number, x: number, u: string, q: string, g = 60) {
    const seconds = u === "s" ? x : x / 1000 * Number(q.slice(1));
    return {
      ...timedRun(d, Math.round(20 + (r * seconds + (r - 1) * g) / 60), "I"),
      n,
      a: [
        { l: "w", x: 720, u: "s", q: "v65" },
        { r, x, u, q, g },
        { l: "c", x: 480, u: "s", q: "v60" },
      ],
    };
  }
  const subT = (r: number, minutes: number) =>
    reps(1, "Sub-seuil – répétitions longues", r, minutes * 60, "s", "p245");
  const short = (r: number) => reps(4, "Sub-seuil – répétitions courtes", r, 180, "s", "p235");
  const x = reps(4, "Séance X – VMA", 4, 240, "s", "h90-95", 120);
  const test = {
    ...timedRun(4, 38, "I"),
    n: "Test 5 km",
    a: [
      { l: "w", x: 720, u: "s", q: "v65" },
      { l: "a", x: 5000, u: "m", q: "p216" },
      { l: "c", x: 480, u: "s", q: "v60" },
    ],
  };
  const specific = (meters: number) => reps(4, "Allure 10 km", 3, meters, "m", "p222", 90);
  function normal(
    phase: string,
    total: number,
    long: number,
    tue: ReturnType<typeof reps>,
    fri: { m: number },
  ) {
    return {
      phase,
      is_recovery: false,
      sessions: [timedRun(0, total - long - tue.m - fri.m), tue, fri, timedRun(6, long)],
    };
  }
  function recovery(long: number) {
    return {
      phase: "Recovery",
      is_recovery: true,
      sessions: [timedRun(1, 50), timedRun(4, 50), timedRun(6, long)],
    };
  }
  const weeks = [
    normal("Base", 200, 75, subT(3, 7), short(7)),
    normal("Base", 210, 80, subT(3, 8), short(7)),
    normal("Base", 220, 85, subT(3, 8), short(8)),
    recovery(65),
    normal("Build", 231, 90, subT(4, 9), x),
    normal("Build", 240, 95, subT(4, 9), test),
    normal("Build", 250, 100, subT(4, 10), x),
    recovery(90),
    normal("Peak", 258, 100, subT(4, 10), specific(1500)),
    normal("Peak", 266, 100, subT(5, 9), specific(1750)),
    normal("Peak", 275, 100, subT(5, 10), specific(2000)),
    {
      phase: "Taper",
      is_recovery: false,
      sessions: [
        timedRun(0, 60),
        reps(1, "Allure 10 km", 2, 1000, "m", "p222"),
        timedRun(4, 50),
        ...compact.weeks.at(-1)!.sessions,
      ],
    },
  ];
  const result = expandCompactPlan({ ...compact, weeks }, {
    ...opts,
    availability: emmanuel,
    metrics: recentRun,
    warn: assert.fail,
  });
  const planWeeks = result.payload.weeks!;
  assert.equal(planWeeks.length, 12);
  assert.equal(planWeeks[5].sessions[2].notes, "Test 5\u00a0km");
  assert.deepEqual(checkProgression(planWeeks.slice(0, 4), recentRun, emmanuel, "10K", assert.fail), []);
  assert.deepEqual(checkProgression(planWeeks, recentRun, emmanuel, "10K", assert.fail), []);
});
