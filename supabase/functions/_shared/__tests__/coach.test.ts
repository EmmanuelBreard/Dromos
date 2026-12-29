import assert from "node:assert/strict";
import {
  astraCreatePlanFormat,
  astraModifyFormat,
  checkPreferredHardDays,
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
  assert.deepEqual(profileUpdates({ mon_duration: 45, bike_days: ["Monday"], race_date: null }, today), {
    mon_duration: 45,
    bike_days: ["Monday"],
  });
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
  assert.deepEqual(checkPreferredHardDays([full], preferred, { ...availability, tue_duration: 60 }), []);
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
