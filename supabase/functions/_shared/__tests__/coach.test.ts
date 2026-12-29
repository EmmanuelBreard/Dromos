import assert from "node:assert/strict";
import {
  coachResponseFormat,
  isPlanFinished,
  type Library,
  profileUpdates,
  proposalFallbackNotice,
  replyPromisesProposal,
  requiredProposalKind,
  responseFormat,
  sessionDate,
  validateProposal,
} from "../plan-validation.ts";
import { coachStream } from "../../chat-adjust/stream.ts";

const lib: Library = new Map([["RUN_Easy_01", {
  template_id: "RUN_Easy_01",
  duration_minutes: 30,
  sport: "run",
  segments: [{ label: "work", duration_minutes: 30 }],
}]]);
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
const create = {
  kind: "create_plan",
  summary: "First plan",
  plan: { start_date: today, race_objective: "Sprint", race_date: "2027-01-10", total_weeks: 1 },
  weeks: [{
    week_number: 1,
    phase: "Base",
    is_recovery: false,
    rest_days: [],
    notes: null,
    start_date: today,
    sessions: [session],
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
  assert.throws(() => validateProposal(create, current, today, lib));
  assert.throws(() => validateProposal(create, null, "2027-01-06", lib));
  assert.throws(() => validateProposal(create, null, today, new Map()));
  for (
    const patch of [{ sport: "swim" }, { sport: "tennis" }, { duration_minutes: 0 }, { day: "Mon" }, {
      type: "invalid",
    }]
  ) {
    assert.throws(() =>
      validateProposal(
        { ...create, weeks: [{ ...create.weeks[0], sessions: [{ ...session, ...patch }] }] },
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
  const raw = JSON.stringify({ reply, proposal: { summary: "private" }, profile_updates: null });
  const delta = (content: string) =>
    "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n";
  const data = Array.from(raw).map(delta).join("") + 'data: {"choices":[{"finish_reason":"stop"}]}\n\n';
  let saves = 0;
  function run(input: string) {
    const stream = coachStream((all, sent) => {
      assert.equal(all, raw);
      assert.equal(sent, reply);
      saves++;
      return Promise.resolve({ reply, card: { proposal_id: "id" } });
    }, () => {});
    const bytes = new TextEncoder().encode(input);
    return new Response(new ReadableStream({
      start(controller) {
        for (const b of bytes) controller.enqueue(new Uint8Array([b]));
        controller.close();
      },
    }).pipeThrough(stream)).text();
  }
  await assert.rejects(run(data));
  assert.equal(saves, 0);
  const output = await run(data + "data: [DONE]\n\n");
  assert.equal(saves, 1);
  assert(!output.includes("private"));
  assert(output.includes("event: proposal"));
  assert(output.endsWith("data: [DONE]\n\n"));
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
