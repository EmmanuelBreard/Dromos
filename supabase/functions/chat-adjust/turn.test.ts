import assert from "node:assert/strict";
import { mock } from "node:test";
import {
  astraCreatePlanFormat,
  astraModifyFormat,
  type Library,
  lunaResponseFormat,
} from "../_shared/plan-validation.ts";
import {
  formatRecordedSegments,
  type RecordedSegment,
  runQualityEvidence,
  summarizeWorkoutSegments,
  workoutDetails,
} from "../_shared/workouts.ts";
import { coachTurn, isPlanningReady } from "./turn.ts";

const today = "2026-12-29";
const history = [
  { role: "assistant", content: "Quel est ton prochain objectif et quelles sont tes disponibilités ?" },
  { role: "user", content: "10 km en moins de 37 min le 21 mars 2027, mon record est de 38:55." },
  { role: "user", content: "Course lundi, vendredi, dimanche. Vélo mercredi. Pas de blessure." },
  { role: "assistant", content: "Quels jours préfères-tu pour les séances intenses ?" },
];
const goal = { race_objective: "10K", race_date: "2027-03-21", time_objective_minutes: 37 };
const availability = {
  run_days: ["Monday", "Friday", "Sunday"],
  bike_days: ["Wednesday"],
  mon_duration: 60,
  wed_duration: 60,
  fri_duration: 60,
  sun_duration: 120,
  preferred_hard_days: ["Friday"],
};
const profile = { ...goal, ...availability };
const dec27Run = {
  id: "ef2c36ae-70d8-4431-8e4b-38a8b0d21755",
  start_date_local: "2026-12-27 09:51:26",
  normalized_sport: "run",
  duration_seconds: 2928,
  distance_meters: 11056.93,
  average_heartrate: 158.4,
};
const dec27Laps = [
  // Distance (m), moving time (s), average HR, max HR.
  [1000.00000003795, 305, 126.75, 135],
  [609.343999896027, 183, 137.421052631579, 140],
  [390.656000085377, 112, 140.545454545455, 143],
  [1218.6879999434, 362, 146.541666666667, 158],
  [781.312000047719, 181, 166.945945945946, 172],
  [828.031999860115, 191, 171.054054054054, 172],
  [171.968000158813, 38, 172, 173],
  [1437.37599997675, 365, 168.219178082192, 177],
  [562.624000094597, 124, 177.28, 179],
  [1046.71999970082, 267, 168.442307692308, 178],
  [953.280000332624, 220, 177.022727272727, 181],
  [656.063999773969, 152, 180.1, 181],
  [343.936000142473, 96, 178.631578947368, 181],
  [1056.93338059455, 329, 150.166666666667, 168],
  [0, 4, 146, 146],
].map(([distance, moving_time, average_heartrate, max_heartrate], lap_index) => ({
  activity_id: dec27Run.id,
  lap_index,
  distance,
  moving_time,
  average_heartrate,
  max_heartrate,
}));

function segment(
  segment_index: number,
  distance: number | null,
  moving_time: number,
  average_heartrate: number | null = null,
  max_heartrate: number | null = null,
): RecordedSegment {
  return {
    activity_id: dec27Run.id,
    segment_index,
    distance,
    moving_time,
    elapsed_time: moving_time,
    average_heartrate,
    max_heartrate,
    average_speed: null,
    average_watts: null,
    label: null,
  };
}

const dec27Segments = [
  segment(0, 2860, 918, 138),
  segment(1, 2000, 475, 169, 173),
  segment(2, 360, 120, 162),
  segment(3, 2000, 459, 174, 179),
  segment(4, 350, 120, 165),
  segment(5, 2000, 467, 177, 181),
  segment(6, 1100, 368, 152),
];
const dec27Summary = "3×2 km @ 3:50–3:58/km, 2:00 recoveries";

Deno.test("Dec 27 recorded reps replace conflicting lap evidence without combining intervals", () => {
  const evidence = runQualityEvidence([dec27Run], dec27Laps, today, { vma: 18 }, dec27Segments);
  assert.deepEqual(evidence.sessions, [{
    date: "2026-12-27",
    confidence: "recorded",
    blocks: 3,
    median_block_m: 2000,
    work_total_m: 6000,
    recovery_sec: 120,
    work_sec_km: 234,
    hr_range: [169, 181],
    summary: dec27Summary,
  }]);
  assert.deepEqual(evidence.best_sustained_sec_km, { "5min": 230, "10min": null, "20min": null });
});

Deno.test("recorded segments give Luna compact, ordered details and feedback the same paces", () => {
  const result = summarizeWorkoutSegments(dec27Segments.toReversed(), "run");
  assert.equal(result.summary, dec27Summary);
  assert.deepEqual(result.segments.map((s) => s.role), [
    "warm-up",
    "rep",
    "recovery",
    "rep",
    "recovery",
    "rep",
    "cool-down",
  ]);
  assert.deepEqual(result.segments[1], {
    index: 2,
    role: "rep",
    duration: "7:55",
    distance_km: 2,
    pace: "3:58/km",
    avg_hr: 169,
  });
  assert.equal(result.segments[5].pace, "3:54/km");
  assert.ok(JSON.stringify(result).length < 850);
  const text = formatRecordedSegments(dec27Segments, "run", { vma: 18 });
  assert.ok(text.startsWith(`Recorded workout segments (primary structure):\n${dec27Summary}\n`));
  assert.ok(text.includes("Segment 4: rep, 7:39, 2 km, 3:50/km, avg 174 bpm"));
});

Deno.test("Luna only gets laps for selected workouts missing recorded structure", () => {
  const bike = { ...dec27Run, id: "bike", normalized_sport: "bike" };
  const lap = { ...dec27Laps[0], activity_id: bike.id };
  const other = { ...lap, activity_id: "older" };
  const details = workoutDetails(
    [dec27Run, bike],
    [...dec27Laps, lap, other],
    [...dec27Segments, { ...dec27Segments[0], activity_id: bike.id }],
    { vma: 18 },
  );
  assert.deepEqual(details.laps, [lap]);
  assert.deepEqual(details.workout_segments, [{
    activity_id: dec27Run.id,
    sport: "run",
    ...summarizeWorkoutSegments(dec27Segments, "run"),
  }]);
});

Deno.test("one recorded segment still uses inferred laps independently of other runs", () => {
  const prior = { ...dec27Run, id: "prior", start_date_local: "2026-12-26" };
  const laps = dec27Laps.map((lap) => ({ ...lap, activity_id: prior.id }));
  const rows = [...dec27Segments, { ...dec27Segments[1], activity_id: prior.id }];
  const evidence = runQualityEvidence([prior, dec27Run], laps, today, { vma: 18 }, rows);
  assert.deepEqual(evidence.sessions.map((s) => [s.date, s.confidence, s.work_total_m]), [
    ["2026-12-27", "recorded", 6000],
    ["2026-12-26", "inferred", 3953],
  ]);
});

Deno.test("two easy recorded segments suppress even convincing fast laps", () => {
  const easy = [segment(0, 5000, 1620), segment(1, 5000, 1600)];
  const result = summarizeWorkoutSegments(easy, "run");
  assert.equal(result.summary, undefined);
  assert.ok(result.segments.every((s) => !("role" in s)));
  const evidence = runQualityEvidence([dec27Run], dec27Laps, today, {}, easy);
  assert.deepEqual(evidence.sessions, []);
  assert.deepEqual(evidence.best_sustained_sec_km, { "5min": null, "10min": null, "20min": null });
});

Deno.test("stationary segments with zero or missing distance preserve recovery time and distinct reps", () => {
  const rows = [...dec27Segments];
  rows[2] = segment(2, 0, 120);
  rows[4] = segment(4, null, 120);
  const result = summarizeWorkoutSegments(rows, "run");
  assert.equal(result.summary, dec27Summary);
  for (const index of [3, 5]) {
    assert.deepEqual(result.segments[index - 1], { index, role: "recovery", duration: "2:00" });
  }
  const evidence = runQualityEvidence([dec27Run], [], today, {}, rows);
  assert.equal(evidence.sessions[0].blocks, 3);
  assert.equal(evidence.best_sustained_sec_km["10min"], null);
});

Deno.test("a continuous recorded tempo sets all sustained bests without inventing recoveries", () => {
  const tempo = [segment(0, 2000, 660), segment(1, 5000, 1200), segment(2, 1000, 320)];
  const result = summarizeWorkoutSegments(tempo, "run", { vma: 18 });
  assert.deepEqual(result.segments.map((s) => s.role), ["warm-up", "rep", "cool-down"]);
  assert.equal(result.summary, "1×5 km @ 4:00/km");
  const evidence = runQualityEvidence([dec27Run], [], today, { vma: 18 }, tempo);
  assert.equal(evidence.sessions[0].blocks, 1);
  assert.deepEqual(evidence.best_sustained_sec_km, { "5min": 240, "10min": 240, "20min": 240 });
});

Deno.test("GPS jitter groups 2 km reps while pace uses the measured distances", () => {
  const rows = [segment(0, 1992, 480), segment(1, 2004, 480), segment(2, 2008, 480)];
  const result = summarizeWorkoutSegments(rows, "run", { monthPace: 310 });
  assert.equal(result.summary, "3×2 km @ 3:59–4:01/km");
  assert.deepEqual(result.segments.map((s) => s.distance_km), [1.992, 2.004, 2.008]);
});

Deno.test("recorded work respects monthly pace and VMA and preserves unequal distances", () => {
  const rows = [segment(0, 1000, 250), segment(1, 0, 90), segment(2, 2000, 500)];
  const result = summarizeWorkoutSegments(rows, "run", { monthPace: 310 });
  assert.equal(result.summary, "2 reps (1–2 km) @ 4:10/km, 1:30 recovery");
  assert.equal(summarizeWorkoutSegments(rows, "run", { monthPace: 310, vma: 18 }).summary, undefined);
});

Deno.test("swim summaries round to tens of meters and cap verbose labels", () => {
  const label = "Rep 1 with a very long description from a third-party workout app";
  const rows = [
    { ...segment(0, 1496, 1500), label },
    { ...segment(1, 1504, 1500), label: "Rep 2" },
  ];
  const result = summarizeWorkoutSegments(rows, "swim");
  assert.equal(result.summary, "2×1500 m @ 1:40/100m");
  assert.equal(result.segments[0].label, label.slice(0, 40));
});

Deno.test("bike and swim feedback use sport units and only assign roles from clear labels", () => {
  const bike = [
    { ...segment(0, 30000, 3600, 138.6), average_watts: 199.7, elapsed_time: 3615 },
    { ...segment(1, 5000, 500), label: "Cool-down" },
  ];
  const text = formatRecordedSegments(bike, "bike");
  assert.ok(text.includes("Segment 1: 1:00:15, 30 km, 30.0 km/h, 200 W, avg 139 bpm, 15s rest"));
  assert.ok(text.includes("Segment 2: cool-down, 8:20, 5 km, 36.0 km/h"));
  const swim = [
    { ...segment(0, 200, 190), label: "Rep 1", elapsed_time: 200 },
    { ...segment(1, null, 0), label: "Rest", elapsed_time: 20 },
  ];
  const pool = formatRecordedSegments(swim, "swim");
  assert.ok(pool.includes("Segment 1: rep, Rep 1, 3:20, 200 m, 1:35/100m\n"));
  assert.ok(pool.includes("Segment 2: recovery, Rest, 0:20, 20s rest"));
  assert.ok(
    summarizeWorkoutSegments(dec27Segments, "strength").segments.every((s) => !s.role && !s.pace),
  );
});

Deno.test("Dec 27 laps show three fast blocks at 3:49/km without a continuous 10-minute effort", () => {
  const evidence = runQualityEvidence([dec27Run], dec27Laps.toReversed(), today, { vma: 18 });
  assert.equal(evidence.sessions.length, 1);
  const [session] = evidence.sessions;
  assert.equal(session.date, "2026-12-27");
  assert.equal(session.confidence, "inferred");
  assert.equal(session.blocks, 3);
  assert.equal(session.work_total_m, 3953);
  assert.equal(session.work_sec_km, 229);
  assert.deepEqual(evidence.best_sustained_sec_km, { "5min": 230, "10min": null, "20min": null });
});

Deno.test("without VMA, substantial speed-ups and slow-downs split otherwise fast laps", () => {
  const laps = [360, 250, 230, 250, 360].map((moving_time, lap_index) => ({
    activity_id: dec27Run.id,
    lap_index,
    moving_time,
    distance: 1000,
  }));
  const run = { ...dec27Run, duration_seconds: 1450, distance_meters: 5000 };
  for (const vma of [undefined, 0]) {
    const evidence = runQualityEvidence([run], laps, today, { vma });
    assert.equal(evidence.sessions[0].blocks, 3);
    assert.equal(evidence.sessions[0].work_total_m, 3000);
    assert.equal(evidence.best_sustained_sec_km["5min"], null);
  }
  // At VMA 18 the 82% cutoff excludes both 4:10/km splits.
  const capped = runQualityEvidence([run], laps, today, { vma: 18 });
  assert.equal(capped.sessions[0].work_total_m, 1000);
  assert.equal(capped.sessions[0].work_sec_km, 230);
});

Deno.test("stationary recoveries cannot create a sustained best", () => {
  const laps = [[1000, 330], [1000, 230], [0, 60], [1000, 230], [1000, 330]].map(
    ([distance, moving_time], lap_index) => ({
      activity_id: dec27Run.id,
      lap_index,
      distance,
      moving_time,
    }),
  );
  const run = { ...dec27Run, duration_seconds: 1180, distance_meters: 4000 };
  const evidence = runQualityEvidence([run], laps, today, { vma: 18 });
  assert.equal(evidence.sessions[0].blocks, 2);
  assert.equal(evidence.best_sustained_sec_km["5min"], null);
});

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
  profile: { race_objective: "Olympic", vma: 18, preferred_hard_days: null },
  baseline_90_days: [{ sport: "run", workouts: 35 }],
  metrics: {
    as_of: today,
    run: { d7: { sessions: 2 } },
    recent7: [[today, "run", 45, 8]],
    anchors: {},
  },
};
const lib: Library = new Map();
for (
  const [template_id, sport, duration_minutes] of [
    ["RUN_Easy_02", "run", 45],
    ["BIKE_Easy_01", "bike", 60],
    ["RUN_Tempo_06", "run", 65],
    ["SWIM_Easy_01", "swim", 30],
    ["RACE_OLYMPIC", "race", 132],
    ["RACE_10K", "race", 45],
  ] as const
) {
  lib.set(template_id, {
    template_id,
    sport,
    duration_minutes,
    segments: sport === "race"
      ? [{ label: "work", distance_meters: 10000, rpe: 9 }]
      : [{ label: "work", duration_minutes }],
  });
}
const escalation = {
  escalate_to_planner: "create_plan",
  reply: "",
  proposal: null,
  profile_updates: profile,
};
const normal = {
  escalate_to_planner: null,
  reply: "A steady run.",
  proposal: null,
  profile_updates: null,
};
const prepared = {
  reply: "Voici ton plan pour le 10 km. Valide-le pour l'ajouter au calendrier.",
  summary: "10 km en moins de 37 min",
  weeks: Array.from({ length: 12 }, (_, i) => ({
    phase: i === 11 ? "Taper" : "Build",
    is_recovery: false,
    sessions: i === 11
      ? [{ d: 6, t: "RACE_10K", b: false, n: null }]
      : [{ d: 4, t: "RUN_Easy_02", b: false, n: null }],
  })),
};
const upcoming = {
  id: crypto.randomUUID(),
  day: "Friday",
  sport: "run",
  type: "Easy",
  template_id: "RUN_Easy_02",
  duration_minutes: 45,
  notes: null,
  matched_workout_id: null,
  completed: false,
};
const active = {
  ...context,
  profile,
  plan: {
    ...olympic,
    ...goal,
    start_date: today,
    total_weeks: 12,
    plan_weeks: [{ week_number: 1, start_date: today, plan_sessions: [upcoming] }, {
      week_number: 2,
      start_date: "2027-01-04",
      plan_sessions: [],
    }],
  },
};
const move = { op: "move", session_id: upcoming.id, to_day: "Sunday", to_week_number: 1 };
const edit = { kind: "modify_sessions", summary: "Move the run", operations: [move] };
const usage = {
  prompt_tokens: 1200,
  completion_tokens: 87,
  prompt_tokens_details: { cached_tokens: 512 },
};
const delta = (content: string) =>
  "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n";
const end = (counts: Record<string, unknown> = usage) =>
  'data: {"choices":[{"finish_reason":"stop"}]}\n\n' +
  "data: " + JSON.stringify({ choices: [], usage: counts }) + "\n\ndata: [DONE]\n\n";

function streamed(turn: unknown, counts?: Record<string, unknown>) {
  const raw = JSON.stringify(turn);
  return new Response(raw.match(/.{1,7}/gs)!.map(delta).join("") + end(counts));
}

type Input = Parameters<typeof coachTurn>[0];
type Save = Parameters<Input["db"]["rpc"]>[1];
type Call = {
  model: string;
  reasoning_effort: string;
  response_format: unknown;
  messages: Input["orderedHistory"];
  stream: boolean;
};
type Overrides = Partial<
  Pick<
    Input,
    "context" | "intake" | "orderedHistory" | "message" | "supportsStatus" | "protectedSessions"
  >
>;
function startTurn(responses: unknown[], overrides: Overrides = {}) {
  const calls: Call[] = [], saves: Save[] = [], logs: string[] = [], warnings: string[] = [];
  const signals: AbortSignal[] = [];
  const response = coachTurn({
    userId: "athlete",
    context,
    lib,
    signal: new AbortController().signal,
    message: "Je préfère le vendredi pour les séances intenses.",
    orderedHistory: history,
    intake: false,
    protectedSessions: new Set(),
    ...overrides,
    completion(options, signal) {
      signals.push(signal);
      calls.push(options as Call);
      const next = responses[calls.length - 1];
      if (next instanceof Error) throw next;
      return Promise.resolve(next instanceof Response ? next : streamed(next));
    },
    db: {
      rpc(name, args) {
        assert.equal(name, "save_coach_turn");
        saves.push(args);
        return Promise.resolve({
          data: { chat_message_id: "chat", proposal_id: args.p_proposal ? "card" : null },
          error: null,
        });
      },
    },
    logger: { log: (line) => logs.push(line), warn: (line) => warnings.push(line), error: assert.fail },
  });
  return { response, calls, signals, saves, logs, warnings };
}
async function runTurn(responses: unknown[], overrides: Overrides = {}) {
  const { response, calls, saves, logs, warnings } = startTurn(responses, overrides);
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
  return { calls, saved, cards, warnings, logs, output };
}

Deno.test("ordinary chat, first intake and follow-up questions stream through Luna alone", async () => {
  for (
    const [intake, message, reply] of [
      [false, "How was yesterday's workout?", normal.reply],
      [true, "", "What is your goal, availability, preferred hard day and any injuries?"],
      [
        false,
        "Je prépare un 10 km.",
        "Quelle date, quels jours et durées, quelles contraintes et quel jour pour les séances intenses ?",
      ],
    ] as const
  ) {
    const { calls, saved, cards, warnings, output } = await runTurn([{ ...normal, reply }], {
      intake,
      message,
      orderedHistory: intake ? [] : history,
      supportsStatus: true,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, "gpt-6-luna");
    assert.equal(calls[0].reasoning_effort, "none");
    assert.equal(calls[0].response_format, lunaResponseFormat);
    assert.match(calls[0].messages[0].content, /ONE concise message/);
    assert.equal(saved.p_message, intake ? null : message);
    assert.equal(saved.p_reply, reply);
    assert.equal(saved.p_proposal, null);
    assert.deepEqual(cards, []);
    assert.deepEqual(warnings, []);
    assert(!output.includes("event: status"));
  }
});

Deno.test("Luna escalation merges intake, streams Astra, saves a single replacement and negotiates status", async () => {
  for (const supportsStatus of [true, false]) {
    const { calls, saved, cards, warnings, logs, output } = await runTurn([
      { ...escalation, reply: "private routing text" },
      streamed(prepared, { ...usage, completion_tokens_details: { reasoning_tokens: 32 } }),
    ], { supportsStatus });
    assert.equal(calls.length, 2);
    const [luna, astra] = calls;
    assert.equal(luna.response_format, lunaResponseFormat);
    assert.equal(astra.model, "gpt-6.3-astra");
    assert.equal(astra.reasoning_effort, "medium");
    assert.equal(astra.response_format, astraCreatePlanFormat);
    assert(luna.stream && astra.stream);
    assert.match(astra.messages[0].content, /You are Astra/);
    assert.deepEqual(astra.messages.slice(2, -1), history);
    const data = JSON.parse(astra.messages[1].content);
    assert.equal(data.plan.status, "completed");
    assert.equal(data.plan.plan_weeks, undefined);
    assert.deepEqual(data.profile, { ...context.profile, ...profile });
    assert.equal(data.metrics.anchors.goal_pace_sec_km, 222);
    assert.equal(data.metrics.anchors.vma_paces_sec_km["75"], 267);
    assert.deepEqual(data.metrics.recent7, context.metrics.recent7);
    assert.equal(data.calendar_grid.weeks.length, 12);
    assert.equal(data.calendar_grid.weeks[1].start_date, "2027-01-04");
    assert.equal(data.calendar_grid.expected_race_template_id, "RACE_10K");
    assert(data.templates.includes("RACE_10K|45|R|10km@RPE9"));
    assert(!data.templates.join().includes("SWIM"));
    assert(!data.templates.join().includes("RACE_OLYMPIC"));
    assert.equal(data.templates_with_minutes, undefined);
    assert.equal(saved.p_proposal?.base_plan_updated_at, olympic.updated_at);
    assert.deepEqual(saved.p_profile, profile);
    assert.equal(saved.p_reply, prepared.reply);
    assert.equal(saved.p_proposal?.payload.weeks?.length, 12);
    const race = saved.p_proposal!.payload.weeks!.at(-1)!.sessions[0];
    assert.equal(race.type, "Race");
    assert.deepEqual(race.structure.segments[0].target, { type: "rpe", value: 9 });
    assert.equal(cards.length, 1);
    assert.equal(cards[0].proposal_id, "card");
    assert.equal(cards[0].kind, "create_plan");
    assert.deepEqual(warnings.map((w) => JSON.parse(w).code), [
      "subT_share",
      "volume_flat",
      "specificity_missing",
    ]);
    assert(!output.includes("private routing text"));
    assert(output.includes(": preparing plan\n\n"));
    assert.equal(output.match(/event: status/g)?.length ?? 0, supportsStatus ? 1 : 0);
    if (supportsStatus) {
      assert(output.startsWith('event: status\ndata: {"phase":"preparing_plan"}\n\n'));
    }
    const usageLogs = logs.map((l) => JSON.parse(l));
    assert.deepEqual(usageLogs.map((l) => l.model), ["gpt-6-luna", "gpt-6.3-astra"]);
    assert.deepEqual(usageLogs.map((l) => l.reasoning_tokens), [0, 32]);
    for (const entry of usageLogs) {
      assert(entry.ms >= 0);
      assert.equal(entry.cached_tokens, 512);
      assert.equal(entry.completion_tokens, 87);
    }
  }
});

const pushback = "c'est trop facile, j'ai déjà fait 3×2k à 3:49 dimanche dernier";
const revised = {
  ...prepared,
  reply: "J'ai ajusté les séances de seuil à tes allures récentes. Vérifie le plan proposé.",
  weeks: [{
    ...prepared.weeks[0],
    sessions: [{ d: 6, t: "RUN_Tempo_06", b: false, n: null }],
  }, ...prepared.weeks.slice(1)],
};

Deno.test("pushback on an active plan produces a full Astra replacement against the live version", async () => {
  const quality = runQualityEvidence([dec27Run], dec27Laps, today, { vma: 18 }, dec27Segments);
  const details = workoutDetails([dec27Run], dec27Laps, dec27Segments, { vma: 18 });
  const { calls, saved, cards, warnings, logs } = await runTurn([
    { ...escalation, profile_updates: null },
    revised,
  ], {
    context: {
      ...active,
      ...details,
      profile: { ...profile, vma: 18 },
      metrics: { ...context.metrics, run: { ...context.metrics.run, quality_28d: quality } },
    },
    message: pushback,
  });
  assert.deepEqual(warnings.map((w) => JSON.parse(w).code), [
    "subT_share",
    "quality_missing",
    "volume_flat",
    "specificity_missing",
  ]);
  const [luna, astra] = calls;
  assert.equal(luna.response_format, lunaResponseFormat);
  assert.match(luna.messages[0].content, /complete rebuilds or recalibrations of active plans/);
  assert.equal(astra.response_format, astraCreatePlanFormat);
  assert.equal(astra.messages.at(-1)?.content, pushback);
  const data = JSON.parse(astra.messages[1].content);
  assert.equal(data.task, "create_plan");
  assert.equal(data.plan.status, "active");
  assert.equal(data.calendar_grid.weeks.length, revised.weeks.length);
  const lunaData = JSON.parse(luna.messages[1].content);
  assert.deepEqual(lunaData.workout_segments, details.workout_segments);
  assert.deepEqual(lunaData.laps, []);
  assert.deepEqual(lunaData.metrics.run.quality_28d, quality);
  assert.doesNotMatch(logs.join(" "), /workout_segments|quality_28d|3:58|avg_hr|laps/);
  assert.deepEqual(data.metrics.run.quality_28d, quality);
  assert.equal(saved.p_reply, revised.reply);
  assert.equal(saved.p_proposal?.base_plan_updated_at, active.plan.updated_at);
  assert.equal(saved.p_proposal?.payload.weeks?.[0].sessions[0].template_id, "RUN_Tempo_06");
  assert.deepEqual(cards.map((card) => card.kind), ["create_plan"]);
});

Deno.test("pushback on a pending full plan revises the proposal before it is applied", async () => {
  const pending = { ...context, plan: null, profile };
  const first = await runTurn([escalation, prepared], { context: pending });
  assert.equal(first.saved.p_proposal?.kind, "create_plan");
  const orderedHistory = [
    ...history,
    { role: "user", content: first.saved.p_message! },
    { role: "assistant", content: first.saved.p_reply },
  ];
  const { calls, saved, cards, warnings } = await runTurn([
    { ...escalation, profile_updates: null },
    revised,
  ], { context: pending, orderedHistory, message: pushback });
  assert.deepEqual(warnings.map((w) => JSON.parse(w).code), [
    "subT_share",
    "volume_flat",
    "specificity_missing",
  ]);
  assert.match(calls[0].messages[0].content, /requested revisions to pending full-plan proposals/);
  assert.equal(calls[1].response_format, astraCreatePlanFormat);
  assert.deepEqual(calls[1].messages.slice(2, -1), orderedHistory);
  assert.equal(calls[1].messages.at(-1)?.content, pushback);
  assert.equal(saved.p_reply, revised.reply);
  assert.equal(saved.p_proposal?.base_plan_updated_at, null);
  assert.equal(saved.p_proposal?.payload.weeks?.[0].sessions[0].template_id, "RUN_Tempo_06");
  assert.deepEqual(cards.map((card) => card.kind), ["create_plan"]);
});

Deno.test("a final hard-day answer replaces a stale Olympic goal and starts the 10K plan today", async () => {
  const stale = { ...context.profile, race_date: olympic.race_date };
  const updates = {
    ...goal,
    run_days: ["Tuesday", "Friday", "Sunday"],
    tue_duration: 75,
    fri_duration: 60,
    sun_duration: 120,
    preferred_hard_days: ["Tuesday"],
  };
  const firstWeek = {
    ...prepared.weeks[0],
    sessions: [{ d: 1, t: "RUN_Tempo_06", b: false, n: null }],
  };
  // Keep the athlete's local time before the 20:00 next-day cutoff.
  mock.timers.enable({ apis: ["Date"], now: Date.parse(today + "T10:00:00Z") });
  try {
    const { calls, saved, cards, warnings } = await runTurn([
      { ...escalation, profile_updates: updates },
      { ...prepared, weeks: [firstWeek, ...prepared.weeks.slice(1)] },
    ], {
      context: { ...context, profile: stale },
      orderedHistory: [
        history[0],
        history[1],
        {
          role: "user",
          content: "Course mardi 75 min, vendredi 60 min, dimanche 120 min. Pas de blessure.",
        },
        history[3],
      ],
      message: "Je préfère le mardi pour les séances intenses.",
    });
    assert.deepEqual(calls.map((call) => call.model), ["gpt-6-luna", "gpt-6.3-astra"]);
    const data = JSON.parse(calls[1].messages[1].content);
    assert.equal(data.task, "create_plan");
    assert.equal(data.plan.status, "completed");
    assert.deepEqual(data.profile, { ...stale, ...updates });
    assert.deepEqual(data.calendar_grid.weeks[0], {
      week_number: 1,
      start_date: today,
      allowed_days: [1, 2, 3, 4, 5, 6],
    });
    assert.deepEqual(saved.p_profile, updates);
    const payload = saved.p_proposal?.payload;
    assert.equal(payload?.plan?.start_date, today);
    assert.equal(payload?.plan?.race_objective, goal.race_objective);
    assert.equal(payload?.plan?.race_date, goal.race_date);
    assert.equal(payload?.weeks?.[0].sessions[0].day, "Tuesday");
    assert.equal(cards[0].kind, "create_plan");
    assert.deepEqual(warnings.map((w) => JSON.parse(w).code), [
      "subT_share",
      "volume_flat",
      "specificity_missing",
    ]);
  } finally {
    mock.timers.reset();
  }
});

Deno.test("routing is visible before Luna finishes, with no premature persistence", async () => {
  let push!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const upstream = new Response(
    new ReadableStream({
      start(controller) {
        push = controller;
      },
    }),
  );
  const { response, calls, saves } = startTurn([upstream, prepared], { supportsStatus: true });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const raw = JSON.stringify(escalation);
  const split = raw.indexOf(",");
  push.enqueue(encoder.encode(delta(raw.slice(0, split))));
  assert.match((await reader.read()).value!, /event: status/);
  assert.equal(calls.length, 1);
  assert.equal(saves.length, 0);
  push.enqueue(encoder.encode(delta(raw.slice(split)) + end()));
  push.close();
  while (!(await reader.read()).done) { /* drain the stream */ }
  assert.equal(calls.length, 2);
  assert.equal(saves.length, 1);
});

Deno.test("readiness requires a future or current goal, availability, preferred days and volume or history", () => {
  const ready = (p: Record<string, unknown>) =>
    isPlanningReady(p, context.baseline_90_days, history, today);
  assert(ready(profile));
  assert(ready({ ...profile, preferred_hard_days: [] }));
  assert(!ready({ ...profile, preferred_hard_days: null }));
  assert(!ready({ ...profile, race_date: "2026-12-28" }));
  assert(!ready({ ...profile, race_objective: null }));
  assert(!ready({ ...profile, run_days: [], bike_days: [] }));
  assert(!isPlanningReady(profile, [], history, today));
  assert(isPlanningReady({ ...profile, current_weekly_hours: 0 }, [], history, today));
  assert(
    isPlanningReady({ ...profile, preferred_hard_days: null }, context.baseline_90_days, [...history, {
      role: "user",
      content: "Mardi",
    }], today),
  );
});

Deno.test("ready short retries and confirmations skip Luna while retries with facts go through Luna", async () => {
  const ready = { ...context, profile: { ...profile, race_date: goal.race_date + "T00:00:00+00:00" } };
  for (const message of ["Réessaye", "Try again please", "Fais-moi le plan.", "Oui"]) {
    const { calls, saved, output } = await runTurn([prepared], {
      context: ready,
      message,
      supportsStatus: true,
      orderedHistory: [...history, { role: "assistant", content: "Je prépare le plan ?" }],
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].response_format, astraCreatePlanFormat);
    assert.equal(calls[0].model, "gpt-6.3-astra");
    assert(output.startsWith("event: status"));
    assert.equal(saved.p_proposal?.payload.plan?.race_date, goal.race_date);
    assert.deepEqual(saved.p_profile, {});
  }
  const { calls, saved } = await runTurn([{
    ...escalation,
    profile_updates: { time_objective_minutes: 39 },
  }, prepared], { context: ready, message: "Réessaye avec 39 minutes, début demain." });
  assert.equal(calls.length, 2);
  assert.equal(saved.p_proposal?.payload.plan?.start_date, "2026-12-30");
  assert.deepEqual(saved.p_profile, { time_objective_minutes: 39 });
});

Deno.test("incomplete escalation asks for missing facts without a failed proposal", async () => {
  const { calls, saved, warnings } = await runTurn([{ ...escalation, profile_updates: goal }], {
    message: "Build the plan",
    context: { ...context, baseline_90_days: [] },
  });
  assert.equal(calls.length, 1);
  assert.equal(saved.p_proposal, null);
  assert.deepEqual(saved.p_profile, goal);
  assert.match(saved.p_reply, /hard-session days/);
  assert.match(saved.p_reply, /weekly training hours/);
  assert.match(saved.p_reply, /days per sport/);
  assert.deepEqual(warnings, []);
});

Deno.test("a promised but missing proposal or retry recovers in the same stream", async () => {
  for (
    const [message, reply] of [["Friday works.", "I'll build the plan."], ["Retry with bike.", "OK."]]
  ) {
    const { calls, saved, cards } = await runTurn([
      { ...normal, reply, profile_updates: profile },
      prepared,
    ], { message });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].response_format, astraCreatePlanFormat);
    assert.equal(saved.p_reply, reply + "\n\n" + prepared.reply);
    assert.equal(cards.length, 1);
  }
});

Deno.test("small edits are Luna-only and respect protected IDs and the four-operation limit", async () => {
  for (const locked of [false, true]) {
    const { calls, saved, cards } = await runTurn([{ ...normal, proposal: edit }], {
      context: active,
      message: "Move my run to Sunday.",
      protectedSessions: new Set(locked ? [upcoming.id] : []),
    });
    assert.equal(calls.length, 1);
    assert.equal(cards.length, locked ? 0 : 1);
    assert.equal(saved.p_proposal?.kind, locked ? undefined : "modify_sessions");
  }
  const five = {
    ...edit,
    operations: Array.from({ length: 5 }, () => ({
      op: "add",
      week_number: 2,
      day: "Friday",
      sport: "run",
      type: "Easy",
      template_id: "RUN_Easy_02",
      duration_minutes: 45,
      notes: null,
      is_brick: false,
    })),
  };
  const { saved } = await runTurn([{ ...normal, proposal: five }], { context: active });
  assert.equal(saved.p_proposal, null);
});

Deno.test("large live adjustments and live retries use the non-null Astra edit schema", async () => {
  for (const retry of [true, false]) {
    const { calls, cards, saved, warnings } = await runTurn([
      retry ? normal : {
        ...escalation,
        escalate_to_planner: "modify_sessions",
        profile_updates: { fri_duration: 45 },
      },
      { reply: "Review the schedule.", proposal: edit },
    ], {
      context: { ...active, profile: { ...profile, race_date: olympic.race_date } },
      message: retry ? "Try again" : "Rebuild the next two weeks.",
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].response_format, astraModifyFormat);
    const data = JSON.parse(calls[1].messages[1].content);
    assert.equal(data.profile.fri_duration, retry ? 60 : 45);
    assert.equal(data.profile.race_date, active.plan.race_date);
    assert.equal(data.calendar_grid.race_date, active.plan.race_date);
    assert.deepEqual(data.calendar_grid.weeks[0].allowed_days, [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(saved.p_proposal?.payload.operations, [move]);
    assert.equal(cards[0].kind, "modify_sessions");
    assert.deepEqual(warnings, []);
  }
});

Deno.test("Astra transport and validation failures retain validated answers and localize the notice", async () => {
  const secret = "private workout details";
  for (
    const failure of [
      new Response(secret, { status: 503 }),
      new Error(secret),
      new Response(delta(secret)),
      { ...prepared, weeks: prepared.weeks.slice(1) },
      { ...prepared, weeks: [] },
    ]
  ) {
    const { calls, saved, cards, warnings, logs } = await runTurn([escalation, failure, failure]);
    assert.equal(calls.length, "weeks" in failure ? 3 : 2);
    assert.equal(saved.p_proposal, null);
    assert.deepEqual(saved.p_profile, profile);
    assert.match(saved.p_reply, /Je n'ai pas pu préparer/);
    assert.deepEqual(cards, []);
    assert.equal(warnings.length, 1);
    assert(![...logs, ...warnings].join().includes(secret));
  }
  const { saved } = await runTurn([escalation, new Error(secret)], {
    message: "Please make the plan.",
  });
  assert.match(saved.p_reply, /I couldn't prepare/);
});

Deno.test("invalid intake updates cannot reach Astra or the profile", async () => {
  const { calls, saved } = await runTurn([{
    ...escalation,
    profile_updates: { ...profile, timezone: "UTC" },
  }]);
  assert.equal(calls.length, 1);
  assert.deepEqual(saved.p_profile, {});
  assert.equal(saved.p_proposal, null);
});

Deno.test("an empty Luna reply still recovers a required proposal with the extracted facts", async () => {
  const { calls, saved } = await runTurn(
    [{ ...normal, reply: "", profile_updates: profile }, prepared],
    {
      message: "Réessaye",
    },
  );
  assert.equal(calls.length, 2);
  assert.equal(saved.p_reply, prepared.reply);
  assert.deepEqual(saved.p_profile, profile);
  assert.equal(saved.p_proposal?.kind, "create_plan");
});

Deno.test("a silent planner gets ten-second heartbeats and aborts at the 115-second deadline", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  try {
    let upstreamCancelled = false;
    const hanging = new Response(
      new ReadableStream({
        cancel() {
          upstreamCancelled = true;
        },
      }),
    );
    const { response, signals, saves } = startTurn([hanging], {
      context: { ...context, profile },
      message: "Réessaye",
      supportsStatus: true,
    });
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    assert.match((await reader.read()).value!, /event: status/);
    assert.equal((await reader.read()).value, ": preparing plan\n\n");
    mock.timers.tick(10000);
    assert.equal((await reader.read()).value, ": preparing plan\n\n");
    mock.timers.tick(104999);
    assert(!signals[0].aborted);
    mock.timers.tick(1);
    assert(signals[0].aborted);
    let output = "";
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      output += result.value;
    }
    assert(upstreamCancelled);
    assert.equal(saves.length, 1);
    assert.equal(saves[0].p_proposal, null);
    assert.match(saves[0].p_reply, /Je n'ai pas pu/);
    assert(output.endsWith("data: [DONE]\n\n"));
    mock.timers.tick(10000);
  } finally {
    mock.timers.reset();
  }
});

Deno.test("disconnecting cancels the planner without committing an incomplete turn", async () => {
  const { response, signals, saves } = startTurn([new Response(new ReadableStream())], {
    context: { ...context, profile },
    message: "Réessaye",
    supportsStatus: true,
  });
  const reader = response.body!.getReader();
  await reader.read();
  await reader.cancel();
  assert(signals[0].aborted);
  assert.deepEqual(saves, []);
});

Deno.test("Astra edits count unchanged bookings against aggregate daily caps", async () => {
  const add = {
    op: "add",
    week_number: 1,
    day: "Friday",
    sport: "run",
    type: "Easy",
    template_id: "RUN_Easy_02",
    duration_minutes: 45,
    notes: null,
    is_brick: false,
  };
  for (const replace of [false, true]) {
    const operations = replace ? [add, { op: "remove", session_id: upcoming.id }] : [add];
    const { saved, warnings } = await runTurn([
      { ...escalation, escalate_to_planner: "modify_sessions", profile_updates: null },
      { reply: "Review the changes.", proposal: { ...edit, operations } },
      { reply: "Retry.", proposal: { ...edit, operations } },
    ], { context: active, message: "Rebuild the next two weeks." });
    assert.equal(!!saved.p_proposal, replace);
    if (!replace) {
      assert.deepEqual(JSON.parse(warnings[0]), {
        event: "coach-validation",
        reason: "Daily cap exceeded",
      });
    }
  }
});

const directPlan = { context: { ...context, profile: { ...profile, vma: 18 } }, message: "Réessaye" };
const reps = { r: 3, x: 2000, u: "m", q: "p228", g: 120 };
const prescription = {
  s: "run",
  k: "I",
  m: 52,
  a: [
    { l: "w", x: 900, u: "s", q: "v65" },
    reps,
    { l: "c", x: 600, u: "s", q: "v60" },
  ],
};
function customPlan(m: number) {
  return {
    ...prepared,
    weeks: prepared.weeks.map((w, i) =>
      i !== 1 ? w : {
        ...w,
        sessions: [{ d: 4, b: false, n: null, ...prescription, m }],
      }
    ),
  };
}

Deno.test("Emmanuel's Dec 27 recorded 3×2 km guides a comparable custom prescription after one repair", async () => {
  const quality = runQualityEvidence([dec27Run], dec27Laps, today, { vma: 18 }, dec27Segments);
  const bad = customPlan(32);
  const { calls, saved, cards, output, warnings } = await runTurn([
    bad,
    { ...customPlan(52), reply: "Hidden repair reply" },
  ], {
    ...directPlan,
    supportsStatus: true,
    context: { ...directPlan.context, metrics: { run: { quality_28d: quality } } },
  });
  assert.deepEqual(calls.map((c) => c.reasoning_effort), ["medium", "low"]);
  assert(
    calls.every((c) => c.model === "gpt-6.3-astra" && c.response_format === astraCreatePlanFormat),
  );
  assert.deepEqual(JSON.parse(calls[1].messages.at(-2)!.content), bad);
  assert.match(
    calls[1].messages.at(-1)!.content,
    /weeks\[1\].sessions\[0\]: Duration mismatch: m=32, computed 52 min/,
  );
  assert.equal(
    JSON.parse(calls[0].messages[1].content).metrics.run.quality_28d.sessions[0].recovery_sec,
    120,
  );
  assert.equal(cards.length, 1);
  assert.equal(output.match(/event: status/g)?.length, 1);
  assert.equal(saved.p_reply, prepared.reply);
  assert(!output.includes("Hidden repair"));
  assert.match(cards[0].changes[1].after, /3\u00a0×\u00a02\u00a0km @ 3:48\/km \(rec 2'\)/);
  assert.equal(saved.p_proposal?.payload.weeks?.[1].sessions[0].duration_minutes, 52);
  assert(!warnings.some((w) => w.includes("quality_regression")));
});

Deno.test("invalid repair stops after two Astra calls and emits just one fallback", async () => {
  const { calls, cards, saved, warnings } = await runTurn([customPlan(10), customPlan(15)], directPlan);
  assert.equal(calls.length, 2);
  assert.equal(cards.length, 0);
  assert.equal(saved.p_proposal, null);
  assert.equal(saved.p_reply.split(prepared.reply).length, 2);
  assert.equal(saved.p_reply.match(/Je n'ai pas pu/g)?.length, 1);
  assert.equal(warnings.length, 1);
});

Deno.test("Astra only repairs with at least 25 seconds left on the shared deadline", async () => {
  for (const elapsed of [90_000, 90_001]) {
    mock.timers.enable({ apis: ["Date"], now: Date.parse(today + "T10:00:00Z") });
    try {
      const { calls, response, saves, signals } = startTurn(
        [customPlan(15), customPlan(52)],
        directPlan,
      );
      mock.timers.tick(elapsed);
      await response.text();
      assert.equal(calls.length, elapsed === 90_000 ? 2 : 1);
      assert.equal(!!saves[0].p_proposal, elapsed === 90_000);
      assert(signals.every((s) => s === signals[0]));
    } finally {
      mock.timers.reset();
    }
  }
});

Deno.test("custom edits repair only the offending operation without streaming another reply", async () => {
  const change = (m: number) => ({
    reply: "Review the intervals.",
    proposal: {
      ...edit,
      operations: [{
        op: "update",
        session_id: upcoming.id,
        custom: { ...prescription, m },
        notes: null,
      }],
    },
  });
  const { calls, saved } = await runTurn([
    { ...escalation, escalate_to_planner: "modify_sessions", profile_updates: null },
    change(10),
    change(52),
  ], { context: active });
  assert.deepEqual(calls.map((c) => c.reasoning_effort), ["none", "medium", "low"]);
  assert.equal(calls[2].response_format, astraModifyFormat);
  assert.match(calls[2].messages.at(-1)!.content, /operations\[0\]: Duration mismatch/);
  assert.equal(saved.p_reply, change(52).reply);
  const op = saved.p_proposal?.payload.operations?.[0];
  assert(op?.op === "update");
  assert.match(op.template_id, /^CUSTOM_RUN_I_/);
});

Deno.test("quality frequency counts the whole 28-day window before limiting examples", () => {
  const runs = Array.from({ length: 10 }, (_, i) => ({
    ...dec27Run,
    id: String(i),
    start_date_local: "2026-12-" + String(i + 1).padStart(2, "0"),
  }));
  const rows = runs.flatMap((r) => dec27Segments.map((s) => ({ ...s, activity_id: r.id })));
  const evidence = runQualityEvidence(runs, [], today, { vma: 18 }, rows);
  assert.equal(evidence.total_count, 9);
  assert.equal(evidence.sessions.length, 5);
  assert.equal(evidence.sessions[0].date, "2026-12-10");
  assert(evidence.sessions.every((s) => s.recovery_sec === 120));
});
