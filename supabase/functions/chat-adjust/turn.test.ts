import assert from "node:assert/strict";
import {
  addDays,
  coachResponseFormat,
  type Library,
  requiredProposalKind,
  responseFormat,
  validateProposal,
} from "../_shared/plan-validation.ts";
import { coachTurn } from "./turn.ts";

const today = "2026-12-29";
const confusedReply =
  "Je réessaie : je peux préparer le plan, mais je ne peux pas appliquer un changement sans proposition de calendrier à valider. Je vais structurer les semaines autour de lundi et vendredi...";
const history = [
  { role: "assistant", content: "Quel est ton prochain objectif et quelles sont tes disponibilités ?" },
  { role: "user", content: "10 km en moins de 37 min le 21 mars 2027, mon record est de 38:55." },
  {
    role: "user",
    content:
      "3 à 4 sorties par semaine, environ 60 min en semaine et 120 min le week-end. Je préfère lundi et vendredi, du vélo en milieu de semaine. Pas de blessure.",
  },
  { role: "user", content: "Fais-moi le plan." },
  { role: "assistant", content: "I couldn't prepare that change. Please ask me to try again." },
  { role: "user", content: "Réessaye" },
  { role: "assistant", content: confusedReply },
];
const olympic = {
  status: "active",
  updated_at: "2026-06-06T10:00:00Z",
  start_date: "2026-06-08",
  race_date: "2026-09-19",
  race_objective: "Olympic",
  total_weeks: 15,
  plan_weeks: [{ week_number: 15, start_date: "2026-09-14", plan_sessions: [] }],
};
const context = {
  today,
  plan: olympic,
  profile: {},
  baseline_90_days: [{ sport: "run", workouts: 35 }],
};
const goal = { race_objective: "10K", race_date: "2027-03-21" };
const availability = {
  run_days: ["Monday", "Friday", "Sunday"],
  bike_days: ["Wednesday"],
  mon_duration: 60,
  wed_duration: 60,
  fri_duration: 60,
  sun_duration: 120,
};
const lib: Library = new Map();
function session(day: string, sport = "run", duration_minutes = 60) {
  const template_id = sport + duration_minutes;
  lib.set(template_id, {
    template_id,
    sport,
    duration_minutes,
    segments: [{ label: "work", duration_minutes }],
  });
  return {
    day,
    sport,
    template_id,
    duration_minutes,
    type: sport === "race" ? "Race" : "Easy",
    is_brick: false,
    order_in_day: 0,
    notes: null,
  };
}
const plan = { ...goal, start_date: "2027-01-04", total_weeks: 11 };
const create = {
  kind: "create_plan",
  summary: "10 km en moins de 37 min",
  plan,
  weeks: Array.from({ length: plan.total_weeks }, (_, i) => ({
    week_number: i + 1,
    start_date: addDays(plan.start_date, 7 * i),
    phase: i === 10 ? "Taper" : "Build",
    is_recovery: false,
    rest_days: ["Tuesday", "Thursday", "Saturday"],
    notes: null,
    sessions: [
      session("Monday"),
      session("Wednesday", "bike"),
      session("Friday"),
      i === 10 ? session("Sunday", "race", 37) : session("Sunday", "run", 90),
    ],
  })),
};
const prepared = {
  reply: "Voici ton plan pour le 10 km. Valide-le pour l'ajouter au calendrier.",
  proposal: create,
  profile_updates: { ...goal, ...availability },
};
const empty = { reply: confusedReply, proposal: null, profile_updates: null };
const upcoming = {
  ...session("Friday"),
  id: crypto.randomUUID(),
  completed: false,
  matched_workout_id: null,
};
const active = {
  ...context,
  plan: {
    ...plan,
    status: "active",
    updated_at: "2026-12-28T10:00:00Z",
    plan_weeks: [{ week_number: 1, start_date: plan.start_date, plan_sessions: [upcoming] }],
  },
};

type Input = Parameters<typeof coachTurn>[0];
type ModelTurn = { reply: string; proposal: unknown; profile_updates: unknown };
const usage = {
  prompt_tokens: 1200,
  completion_tokens: 87,
  prompt_tokens_details: { cached_tokens: 512 },
};

function streamed(turn: ModelTurn) {
  const delta = (content: string) =>
    "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n";
  const raw = JSON.stringify(turn);
  return new Response(
    delta(raw.slice(0, 15)) + delta(raw.slice(15)) +
      'data: {"choices":[{"finish_reason":"stop"}]}\n\n' +
      "data: " + JSON.stringify({ choices: [], usage }) + "\n\ndata: [DONE]\n\n",
  );
}

function recovered(turn: ModelTurn, finish_reason = "stop") {
  return Response.json({
    choices: [{ message: { content: JSON.stringify(turn) }, finish_reason }],
    usage: { ...usage, completion_tokens: 5200 },
  });
}

async function runTurn(
  primary: ModelTurn,
  recovery?: Response | Error,
  overrides: Partial<
    Pick<Input, "context" | "message" | "orderedHistory" | "intake" | "protectedSessions">
  > = {},
) {
  const calls: Record<string, unknown>[] = [];
  const saves: Parameters<Input["db"]["rpc"]>[1][] = [];
  const logs: string[] = [], warnings: string[] = [];
  const signal = new AbortController().signal;
  const response = await coachTurn({
    userId: "athlete",
    context,
    lib,
    signal,
    message: "Réessaye",
    orderedHistory: history,
    intake: false,
    protectedSessions: new Set(),
    ...overrides,
    completion(options, requestSignal) {
      assert.equal(requestSignal, signal);
      calls.push(options);
      if (calls.length === 1) return Promise.resolve(streamed(primary));
      if (recovery instanceof Error) throw recovery;
      return Promise.resolve(recovery ?? new Response(null, { status: 500 }));
    },
    db: {
      rpc(name, args) {
        assert.equal(name, "save_coach_turn");
        saves.push(args);
        const data = { chat_message_id: "chat", proposal_id: args.p_proposal ? "card" : null };
        return Promise.resolve({ data, error: null });
      },
    },
    logger: {
      log: (line) => logs.push(line),
      warn: (line) => warnings.push(line),
      error: (line) => assert.fail(line),
    },
  });
  assert.match(response.headers.get("Content-Type")!, /text\/event-stream/);
  const output = await response.text();
  assert.equal(saves.length, 1);
  const [saved] = saves;
  assert(output.endsWith("data: [DONE]\n\n"));
  const events = output.split("\n\n").slice(0, -2);
  const visible = events.filter((event) => event.startsWith("data: "))
    .map((event) => JSON.parse(event.slice(6)).choices[0].delta.content).join("");
  assert.equal(visible, saved.p_reply);
  const cards = events.filter((event) => event.startsWith("event: proposal\n"))
    .map((event) => JSON.parse(event.split("data: ")[1]));
  return { calls, saved, cards, warnings, logs };
}

Deno.test("Réessaye after a failed and then confused turn saves the replacement 10K plan and emits the Apply card", async () => {
  assert.equal(
    requiredProposalKind({ intake: false, hasLivePlan: false, message: "Réessaye", history }),
    "create_plan",
  );
  const { calls, saved, cards, warnings } = await runTurn(prepared);
  assert.equal(calls.length, 1);
  const [request] = calls;
  assert.equal(request.stream, true);
  assert.equal(request.max_completion_tokens, 32768);
  assert.deepEqual(request.stream_options, { include_usage: true });
  assert.equal(request.response_format, coachResponseFormat("create_plan"));
  const messages = request.messages as Input["orderedHistory"];
  const previous = JSON.parse(messages[1].content).plan;
  assert.equal(previous.status, "completed");
  assert.equal(previous.race_objective, "Olympic");
  assert.equal(previous.plan_weeks, undefined);
  assert.deepEqual(messages.slice(2, -2), history);
  assert.equal(messages.at(-2)?.role, "system");
  assert.match(messages.at(-2)!.content, /create_plan.*proposal: null/);
  assert.deepEqual(messages.at(-1), { role: "user", content: "Réessaye" });
  const expected = validateProposal(create, olympic, today, lib);
  assert.equal(expected.payload.weeks?.length, 11);
  assert.equal(expected.base_plan_updated_at, olympic.updated_at);
  assert.deepEqual(saved, {
    p_user_id: "athlete",
    p_message: "Réessaye",
    p_reply: prepared.reply,
    p_proposal: expected,
    p_profile: prepared.profile_updates,
  });
  assert.deepEqual(cards, [{
    chat_message_id: "chat",
    proposal_id: "card",
    kind: "create_plan",
    summary: create.summary,
    changes: expected.changes,
  }]);
  assert.deepEqual(warnings, []);
});

Deno.test("one non-streaming recovery fills a missing proposal and merges only stated intake answers", async () => {
  const { calls, saved, cards, warnings, logs } = await runTurn(
    { ...empty, profile_updates: goal },
    recovered({ ...prepared, profile_updates: { ...availability, race_date: null } }),
  );
  assert.equal(calls.length, 2);
  const [first, retry] = calls;
  assert.equal(retry.stream, false);
  assert.equal(retry.stream_options, undefined);
  assert.equal(retry.max_completion_tokens, 32768);
  assert.equal(retry.response_format, coachResponseFormat("create_plan"));
  const messages = retry.messages as Input["orderedHistory"];
  assert.deepEqual(messages.slice(0, -2), first.messages);
  assert.deepEqual(messages.at(-2), { role: "assistant", content: confusedReply });
  assert.equal(messages.at(-1)?.role, "system");
  assert.match(messages.at(-1)!.content, /create_plan.*profile_updates/);
  assert.equal(saved.p_reply, confusedReply);
  assert.deepEqual(saved.p_profile, prepared.profile_updates);
  assert.deepEqual(saved.p_proposal, validateProposal(create, olympic, today, lib));
  assert.equal(cards.length, 1);
  assert.equal(cards[0].proposal_id, "card");
  assert.equal(cards[0].kind, "create_plan");
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    logs.map((line) => JSON.parse(line)),
    [87, 5200].map((completion_tokens) => ({
      event: "chat-adjust-tokens",
      model: "gpt-6-luna",
      user_id: "athlete",
      prompt_tokens: 1200,
      completion_tokens,
      cached_tokens: 512,
    })),
  );
});

Deno.test("a promise alone recovers a plan even when the primary format was nullable", async () => {
  const { calls, saved, cards } = await runTurn(empty, recovered(prepared), {
    message: "Le vendredi me convient.",
    context: { ...context, plan: null },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].response_format, responseFormat);
  assert.equal(calls[1].response_format, coachResponseFormat("create_plan"));
  assert.equal(saved.p_proposal?.kind, "create_plan");
  assert.equal(cards.length, 1);
});

Deno.test("failed recovery logs only a category, saves the French fallback and never emits a card", async () => {
  const failures: Array<[Response | Error, string]> = [
    [recovered(empty), "Missing proposal"],
    [
      recovered({ ...prepared, proposal: { ...create, weeks: create.weeks.slice(1) } }),
      "Incorrect week count",
    ],
    [recovered({ ...prepared, profile_updates: goal }), "Missing intake information"],
    [recovered({ ...prepared, profile_updates: { private: confusedReply } }), "ZodError"],
    [recovered(prepared, "length"), "Incomplete recovery response"],
    [new Error(confusedReply), "Proposal recovery failed"],
    [new Response(confusedReply, { status: 503 }), "Proposal recovery HTTP 503"],
    [Response.json({ choices: [{ message: { content: confusedReply } }] }), "SyntaxError"],
  ];
  for (const [failure, reason] of failures) {
    const { calls, saved, cards, warnings } = await runTurn(empty, failure);
    assert.equal(calls.length, 2);
    assert.equal(saved.p_proposal, null);
    assert.equal(
      saved.p_reply,
      confusedReply + "\n\nJe n'ai pas pu préparer ce changement. Demande-moi de réessayer.",
    );
    assert.deepEqual(cards, []);
    assert.deepEqual(warnings, [JSON.stringify({ event: "coach-validation", reason })]);
  }
});

Deno.test("Try again on a live plan requires edits, even with a neutral reply, and respects protected sessions", async () => {
  const proposal = {
    kind: "modify_sessions",
    summary: "Move Friday's run to Saturday",
    operations: [{ op: "move", session_id: upcoming.id, to_week_number: 1, to_day: "Saturday" }],
  };
  for (const protectedSession of [false, true]) {
    const { calls, saved, cards, warnings } = await runTurn(
      { ...empty, reply: "Okay." },
      recovered({ ...prepared, proposal }),
      {
        context: active,
        message: "Try again",
        protectedSessions: new Set(protectedSession ? [upcoming.id] : []),
      },
    );
    assert.equal(calls.length, 2);
    for (const call of calls) assert.equal(call.response_format, coachResponseFormat("modify_sessions"));
    assert.deepEqual(saved.p_profile, {});
    if (protectedSession) {
      assert.equal(saved.p_proposal, null);
      assert.equal(cards.length, 0);
      assert.match(warnings[0], /Session unavailable/);
    } else {
      assert.equal(saved.p_proposal?.kind, "modify_sessions");
      assert.equal(cards[0].kind, "modify_sessions");
      assert.deepEqual(warnings, []);
    }
  }
});

Deno.test("ordinary workout questions and initial intake save just the reply without recovery", async () => {
  for (const intake of [false, true]) {
    const message = intake ? "" : "How was yesterday's workout?";
    const reply = intake ? "What is your next goal?" : "Yesterday's workout was a steady run.";
    const orderedHistory = intake ? [] : history;
    assert.equal(
      requiredProposalKind({ intake, hasLivePlan: !intake, message, history: orderedHistory }),
      null,
    );
    const { calls, saved, cards, warnings } = await runTurn({ ...empty, reply }, undefined, {
      intake,
      message,
      orderedHistory,
      context: intake ? { ...context, plan: null } : active,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].response_format, responseFormat);
    assert.equal(saved.p_message, intake ? null : message);
    assert.equal(saved.p_reply, reply);
    assert.equal(saved.p_proposal, null);
    assert.deepEqual(cards, []);
    assert.deepEqual(warnings, []);
  }
});
