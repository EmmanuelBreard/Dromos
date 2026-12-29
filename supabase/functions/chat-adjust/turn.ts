import {
  ASTRA_MODEL,
  ASTRA_REASONING_EFFORT,
  ASTRA_REPAIR_REASONING_EFFORT,
  type completion,
  corsHeaders,
  localDate,
  LUNA_MODEL,
} from "../_shared/coach-api.ts";
import {
  astraCreatePlanFormat,
  astraModifyFormat,
  expandCompactPlan,
  isFrenchText,
  isPlanFinished,
  isShortConfirmation,
  type Library,
  lunaResponseFormat,
  normalizedText,
  type PlanContext,
  profileUpdates,
  proposalFallbackNotice,
  replyPromisesProposal,
  requiredProposalKind,
  sessionDate,
  validateProposal,
} from "../_shared/plan-validation.ts";
import {
  buildCalendarGrid,
  classifyTemplate,
  days,
  expectedRaceTemplateId,
  filterTemplates,
  planStartDate,
  type Profile,
  sportAvailability,
  summarizeTemplate,
  templateLegend,
} from "../_shared/planner-context.ts";
import { paceAnchors } from "../_shared/workouts.ts";
import core from "./prompts/coach-core-v1-prompt.ts";
import conversation from "./prompts/coach-conversation-v1-prompt.ts";
import builder from "./prompts/coach-plan-builder-v1-prompt.ts";
import { type CoachOutput, coachStream, readModelStream } from "./stream.ts";

type History = Array<{ role: string; content: string }>;
type Kind = "create_plan" | "modify_sessions";
type Proposal = ReturnType<typeof validateProposal>;
type SaveArgs = {
  p_user_id: string;
  p_message: string | null;
  p_reply: string;
  p_profile: Record<string, unknown>;
  p_proposal: Proposal | null;
};

interface CoachTurnInput {
  db: {
    rpc(name: "save_coach_turn", args: SaveArgs): PromiseLike<{
      data: { chat_message_id: string; proposal_id: string | null } | null;
      error: unknown;
    }>;
  };
  completion: typeof completion;
  signal: AbortSignal;
  userId: string;
  intake: boolean;
  message: string;
  orderedHistory: History;
  supportsStatus?: boolean;
  context: {
    today: string;
    profile: Record<string, unknown>;
    plan: (PlanContext & { race_objective: string | null; total_weeks: number }) | null;
    baseline_90_days: unknown[];
    metrics?: Record<string, unknown>;
    [key: string]: unknown;
  };
  lib: Library;
  protectedSessions: Set<string>;
  logger?: Pick<Console, "log" | "warn" | "error">;
}

// Older conversations may predate the preference column. Only interpret an
// unambiguous answer to a hard-day question here. Luna extracts free-form facts.
function historicalPreference(history: History) {
  const names = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"];
  for (let i = history.length - 1; i > 0; i--) {
    const question = history[i - 1], answer = history[i];
    if (
      answer.role !== "user" || question.role !== "assistant" ||
      !/\b(hard|quality|intens\w*|difficiles?|qualite|dures?)\b/.test(normalizedText(question.content))
    ) continue;
    const text = normalizedText(answer.content).replace(/[.!]/g, "").trim();
    if (
      /^(flexible|any day|no preference|peu importe|pas de preference|n'importe quel jour)$/.test(text)
    ) return [];
    const result = text.split(/(?:,\s*| and | et )/).map((word) =>
      days.find((d, index) => d.toLowerCase() === word || names[index] === word)
    );
    if (result.every((d) => d !== undefined)) return [...new Set(result)];
  }
}

function missingEssentials(
  profile: Profile,
  baseline: unknown[],
  history: History,
  today: string,
  french: boolean,
) {
  const missing = [];
  if (!expectedRaceTemplateId(String(profile.race_objective))) {
    missing.push(french ? "ton objectif" : "your event");
  }
  if (typeof profile.race_date !== "string" || profile.race_date.slice(0, 10) < today) {
    missing.push(french ? "la date de la course" : "the race date");
  }
  if (!sportAvailability(profile).sports.length) {
    missing.push(
      french
        ? "tes jours par sport et le temps disponible par jour"
        : "days per sport and daily time limits",
    );
  }
  const preferred = profile.preferred_hard_days;
  if (
    (!Array.isArray(preferred) || !preferred.every((d) => days.includes(d))) &&
    !historicalPreference(history)
  ) {
    missing.push(
      french
        ? "tes jours préférés pour les séances intenses (ou si tu es flexible)"
        : "preferred hard-session days (or whether you're flexible)",
    );
  }
  if (!baseline.length && profile.current_weekly_hours == null) {
    missing.push(french ? "ton volume actuel en heures par semaine" : "current weekly training hours");
  }
  return missing;
}

export function isPlanningReady(
  profile: Profile,
  baseline: unknown[],
  history: History,
  today = localDate(String(profile.timezone ?? "Europe/Paris")),
) {
  return !missingEssentials(profile, baseline, history, today, false).length;
}

function editGrid(plan: PlanContext, today: string, raceDate: string, raceObjective: string) {
  // Retain original week numbers, including for legacy midweek plans.
  const weeks = plan.plan_weeks.map(({ week_number, start_date }) => ({
    week_number,
    start_date,
    allowed_days: days.flatMap((day, i) => {
      const date = sessionDate(start_date, day);
      return date >= today && date >= (plan.start_date ?? today) && (!raceDate || date <= raceDate)
        ? [i]
        : [];
    }),
  })).filter((w) => w.allowed_days.length).sort((a, b) => a.week_number - b.week_number);
  const raceDay = raceDate ? (new Date(raceDate).getUTCDay() + 6) % 7 : undefined;
  return {
    weeks,
    race_date: raceDate || undefined,
    race_day_index: raceDay,
    race_week_number: raceDay === undefined
      ? undefined
      : weeks.find((w) => sessionDate(w.start_date, days[raceDay]) === raceDate)?.week_number,
    expected_race_template_id: expectedRaceTemplateId(raceObjective),
  };
}

export function coachTurn({
  db,
  completion,
  signal,
  userId,
  intake,
  message,
  orderedHistory,
  context,
  lib,
  protectedSessions,
  supportsStatus = false,
  logger = console,
}: CoachTurnInput) {
  const { today, plan: current, baseline_90_days: baseline } = context;
  const finished = isPlanFinished(current, today);
  const active = current?.status === "active" && !finished ? current : null;
  const requiredKind = requiredProposalKind({
    intake,
    hasLivePlan: !!active,
    message,
    history: orderedHistory,
  });
  const direct = !intake && !active && requiredKind === "create_plan" && isShortConfirmation(message) &&
    isPlanningReady(context.profile, baseline, orderedHistory, today);
  const plan = finished && current
    ? {
      status: "completed",
      start_date: current.start_date,
      race_date: current.race_date,
      race_objective: current.race_objective,
      total_weeks: current.total_weeks,
    }
    : current;

  async function run(output: CoachOutput) {
    const deadline = new AbortController();
    const budgetMs = 115_000;
    const expires = Date.now() + budgetMs;
    const timeout = setTimeout(() => deadline.abort(), budgetMs);
    const modelSignal = AbortSignal.any([output.signal, deadline.signal]);
    let updates: Profile = {};
    let proposal: Proposal | null = null;
    let reply = "";
    function emit(delta: string) {
      reply += delta;
      output.text(delta);
    }

    async function model(kind: Kind | null, data: Profile, repair?: History) {
      try {
        return await streamModel(kind, data, repair);
      } catch (error) {
        // Transport and stream errors may contain private upstream text.
        if (error instanceof Error && error.name === "Error") throw new Error("Coach unavailable");
        throw error;
      }
    }

    async function streamModel(kind: Kind | null, data: Profile, repair?: History) {
      const name = kind ? ASTRA_MODEL : LUNA_MODEL;
      const start = Date.now();
      const response = await completion({
        model: name,
        reasoning_effort: repair
          ? ASTRA_REPAIR_REASONING_EFFORT
          : kind ? ASTRA_REASONING_EFFORT : "none",
        max_completion_tokens: kind ? 32768 : 4096,
        stream: true,
        stream_options: { include_usage: true },
        response_format: !kind
          ? lunaResponseFormat
          : kind === "create_plan"
          ? astraCreatePlanFormat
          : astraModifyFormat,
        messages: [
          { role: "system", content: core + "\n\n" + (kind ? builder : conversation) },
          { role: "user", content: JSON.stringify(data) },
          ...orderedHistory,
          { role: "user", content: intake ? "Open the first-plan intake." : message },
          ...(repair ?? []),
        ],
      }, modelSignal);
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error("Coach unavailable");
      }
      let separator = reply ? "\n\n" : "";
      return await readModelStream(response.body, {
        signal: modelSignal,
        onEscalate: kind ? undefined : output.preparing,
        onText(delta) {
          if (repair) return; // The first reply has already streamed.
          emit(separator + delta);
          separator = "";
        },
        onUsage(counts) {
          logger.log(
            JSON.stringify({
              event: "chat-adjust-tokens",
              model: name,
              user_id: userId,
              ms: Date.now() - start,
              ...counts,
            }),
          );
        },
      });
    }

    async function planWithAstra(kind: Kind) {
      if (intake) throw new Error("Unexpected escalation");
      // An unapplied proposal has no persisted sessions to edit.
      const editPlan = kind === "modify_sessions" ? active : null;
      const resolvedKind: Kind = editPlan ? "modify_sessions" : "create_plan";
      const profile = { ...context.profile, ...updates };
      if (profile.preferred_hard_days == null) {
        const answer = historicalPreference([...orderedHistory, { role: "user", content: message }]);
        if (answer) profile.preferred_hard_days = updates.preferred_hard_days = answer;
      }
      // Edits keep the scheduled race. Rebuilds can use a newly confirmed goal.
      const raceObjective = String(
        editPlan?.race_objective ?? profile.race_objective ?? active?.race_objective ?? "",
      );
      const raceDate = String(
        editPlan?.race_date ?? profile.race_date ?? active?.race_date ?? "",
      ).slice(0, 10);
      if (raceObjective) profile.race_objective = raceObjective;
      if (raceDate) profile.race_date = raceDate;
      if (!editPlan && (!active || !raceObjective || !raceDate)) {
        const french = isFrenchText(message || reply);
        const missing = missingEssentials(profile, baseline, orderedHistory, today, french);
        if (missing.length) {
          if (!reply.trim().endsWith("?")) {
            emit(
              (reply ? "\n\n" : "") + (french ? "Peux-tu préciser " : "Could you share ") +
                missing.join(", ") + (french ? " ?" : "?"),
            );
          }
          return;
        }
      }
      output.preparing();
      const grid = editPlan ? undefined : buildCalendarGrid(
        planStartDate(today, String(profile.timezone ?? "Europe/Paris"), { raceDate, message }),
        raceDate,
        raceObjective,
      );
      const { sports, maxDurationBySport } = sportAvailability(profile);
      const existing = active?.plan_weeks.flatMap((w) => w.plan_sessions) ?? [];
      if (active && !sports.length) sports.push(...new Set(existing.map((s) => s.sport)));
      const templates = filterTemplates(lib, {
        raceObjective,
        sports,
        maxDurationBySport,
        referencedIds: existing.map((s) => s.template_id),
      });
      const data = {
        task: resolvedKind,
        today,
        profile,
        plan,
        baseline_90_days: baseline,
        metrics: { ...context.metrics, anchors: paceAnchors(profile) },
        calendar_grid: editPlan ? editGrid(editPlan, today, raceDate, raceObjective) : grid,
        template_legend: templateLegend,
        templates: templates.map(summarizeTemplate),
      };
      const catalog = new Map(templates.map((t) => [t.template_id, t]));
      const options = {
        availability: profile,
        metrics: data.metrics,
        warn: (line: string) => logger.warn(line),
      };
      function validate(raw: Profile) {
        if (!grid) {
          if ((raw.proposal as { kind?: string } | null)?.kind !== "modify_sessions") {
            throw new Error("Expected modify_sessions");
          }
          return validateProposal(raw.proposal, active, today, catalog, protectedSessions, options);
        }
        return expandCompactPlan(raw, {
          grid,
          raceDate,
          raceObjective,
          current,
          today,
          lib: catalog,
          ...options,
        });
      }
      const result = await model(resolvedKind, data);
      try {
        proposal = validate(result.raw);
      } catch (error) {
        if (modelSignal.aborted || expires - Date.now() < 25_000 || !(error instanceof Error)) {
          throw error;
        }
        const path = typeof error.cause === "string" ? error.cause + ": " : "";
        const repaired = await model(resolvedKind, data, [
          { role: "assistant", content: JSON.stringify(result.raw) },
          {
            role: "user",
            content:
              "Repair this validation error (zero-based indices). Return complete corrected JSON, keeping the reply unchanged.\n" +
              path + error.message,
          },
        ]);
        proposal = validate(repaired.raw);
      }
    }

    try {
      if (direct) {
        await planWithAstra("create_plan");
      } else {
        const luna = await model(null, {
          ...context,
          plan,
          requested_proposal: requiredKind,
          templates_with_minutes: active
            ? [...lib.values()].map((
              { template_id, duration_minutes, sport },
            ) => [template_id, duration_minutes, classifyTemplate(template_id, sport)])
            : undefined,
        });
        if (!intake) updates = profileUpdates(luna.raw.profile_updates, today);
        if (luna.route) {
          await planWithAstra(luna.route);
        } else if (luna.raw.proposal != null && reply.trim()) {
          if (!active || intake) throw new Error("Unexpected proposal");
          proposal = validateProposal(luna.raw.proposal, active, today, lib, protectedSessions, {
            luna: true,
            availability: { ...context.profile, ...updates },
            warn: (line) => logger.warn(line),
          });
        } else if (!intake && (requiredKind || replyPromisesProposal(reply))) {
          await planWithAstra(active ? "modify_sessions" : "create_plan");
        } else if (!reply.trim()) {
          throw new Error("Empty reply");
        }
      }
    } catch (error) {
      output.signal.throwIfAborted();
      // Local validators use static messages. Parser errors can include the input.
      logger.warn(
        JSON.stringify({
          event: "coach-validation",
          reason: error instanceof Error && error.name === "Error"
            ? error.message
            : error instanceof Error
            ? error.name
            : "invalid",
        }),
      );
      proposal = null;
      emit((reply ? "\n\n" : "") + proposalFallbackNotice(message, reply));
    } finally {
      clearTimeout(timeout);
    }

    output.signal.throwIfAborted();
    const saved = await db.rpc("save_coach_turn", {
      p_user_id: userId,
      p_message: intake ? null : message,
      p_reply: reply,
      p_profile: updates,
      p_proposal: proposal,
    });
    if (saved.error || !saved.data) throw new Error("Unable to save turn");
    return proposal
      ? {
        ...saved.data,
        kind: proposal.kind,
        summary: proposal.summary,
        changes: proposal.changes,
      }
      : undefined;
  }

  return new Response(coachStream(signal, supportsStatus, run), {
    headers: {
      ...corsHeaders,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });
}
