import { type completion, corsHeaders, json, MODEL } from "../_shared/coach-api.ts";
import {
  coachResponseFormat,
  isPlanFinished,
  type Library,
  type PlanContext,
  profileUpdates,
  proposalFallbackNotice,
  replyPromisesProposal,
  requiredProposalKind,
  validateProposal,
} from "../_shared/plan-validation.ts";
import prompt from "./prompts/coach-chat-v0-prompt.ts";
import { coachStream, tokenCounts } from "./stream.ts";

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
  orderedHistory: Array<{ role: string; content: string }>;
  context: {
    today: string;
    profile: Record<string, unknown>;
    plan: (PlanContext & { race_objective: string | null; total_weeks: number }) | null;
    baseline_90_days: unknown[];
    [key: string]: unknown;
  };
  lib: Library;
  protectedSessions: Set<string>;
  logger?: Pick<Console, "log" | "warn" | "error">;
}

export async function coachTurn({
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
  logger = console,
}: CoachTurnInput) {
  const { today, plan: current } = context;
  const planFinished = isPlanFinished(current, today);
  const hasLivePlan = current?.status === "active" && !planFinished;
  const requiredKind = requiredProposalKind({ intake, hasLivePlan, message, history: orderedHistory });
  const plan = planFinished && current
    ? {
      status: "completed",
      start_date: current.start_date,
      race_date: current.race_date,
      race_objective: current.race_objective,
      total_weeks: current.total_weeks,
    }
    : current;
  const messages = [
    { role: "system", content: prompt },
    { role: "user", content: JSON.stringify({ ...context, plan }) },
    ...orderedHistory,
  ];
  if (requiredKind) {
    messages.push({
      role: "system",
      content:
        `Use all details already provided in this conversation. Return the complete ${requiredKind} in proposal now. Never return proposal: null.`,
    });
  }
  messages.push({ role: "user", content: intake ? "Open the first-plan intake." : message });

  const upstream = await completion({
    max_completion_tokens: 32768,
    stream: true,
    stream_options: { include_usage: true },
    response_format: coachResponseFormat(requiredKind ?? undefined),
    messages,
  }, signal);
  if (!upstream.ok || !upstream.body) {
    logger.error("Coach unavailable", MODEL, upstream.status);
    return json({ error: "Coach unavailable. Please try again." }, 502);
  }

  function logUsage(counts: Record<string, number>) {
    logger.log(
      JSON.stringify({ event: "chat-adjust-tokens", model: MODEL, user_id: userId, ...counts }),
    );
  }

  async function recoverProposal(reply: string) {
    const kind = hasLivePlan ? "modify_sessions" : "create_plan";
    let response: Response;
    try {
      response = await completion({
        max_completion_tokens: 32768,
        stream: false,
        response_format: coachResponseFormat(kind),
        messages: [
          ...messages,
          { role: "assistant", content: reply },
          {
            role: "system",
            content:
              `Return the complete ${kind} in proposal now, matching the conversation and reply. For create_plan include the stated objective, date and availability in profile_updates.`,
          },
        ],
      }, signal);
    } catch {
      throw new Error("Proposal recovery failed");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Proposal recovery HTTP ${response.status}`);
    }
    const result = await response.json();
    if (result?.usage) logUsage(tokenCounts(result.usage));
    const choice = result?.choices?.[0];
    if (choice?.finish_reason && choice.finish_reason !== "stop") {
      throw new Error("Incomplete recovery response");
    }
    const content = choice?.message?.content;
    if (typeof content !== "string") throw new Error("Invalid recovery response");
    const recovered = JSON.parse(content);
    if (recovered?.proposal == null) throw new Error("Missing proposal");
    return recovered;
  }

  async function persist(raw: string, sent: string) {
    let reply = sent, proposal: Proposal | null = null;
    let updates: Record<string, unknown> = {};
    try {
      const turn = JSON.parse(raw);
      if (typeof turn.reply !== "string" || !turn.reply.trim() || !turn.reply.startsWith(sent)) {
        throw new Error("Invalid reply");
      }
      reply = turn.reply;
      if (!hasLivePlan && !intake) updates = profileUpdates(turn.profile_updates, today);

      // The reply is already visible. Recover only the missing card and intake answers.
      let candidate = turn.proposal;
      if (candidate === null && !intake && (requiredKind !== null || replyPromisesProposal(reply))) {
        const recovered = await recoverProposal(reply);
        candidate = recovered.proposal;
        if (!hasLivePlan) {
          updates = { ...updates, ...profileUpdates(recovered.profile_updates, today) };
        }
      }
      if (candidate !== null) {
        if (intake) throw new Error("Unexpected proposal");
        proposal = validateProposal(candidate, current, today, lib, protectedSessions);
        if (proposal.payload.plan) {
          const answers = { ...context.profile, ...updates };
          const availability = [answers.swim_days, answers.bike_days, answers.run_days];
          if (
            !availability.some((d) => Array.isArray(d) && d.length) ||
            (!context.baseline_90_days.length && answers.current_weekly_hours == null)
          ) {
            throw new Error("Missing intake information");
          }
        }
      }
    } catch (error) {
      proposal = null;
      // Model output can contain health data. Log only the failure category.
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
      reply += (reply ? "\n\n" : "") + proposalFallbackNotice(message, reply);
    }
    const saved = await db.rpc("save_coach_turn", {
      p_user_id: userId,
      p_message: intake ? null : message,
      p_reply: reply,
      p_profile: updates,
      p_proposal: proposal,
    });
    if (saved.error || !saved.data) throw new Error("Unable to save turn");
    return {
      reply,
      card: proposal
        ? { ...saved.data, kind: proposal.kind, summary: proposal.summary, changes: proposal.changes }
        : undefined,
    };
  }

  return new Response(upstream.body.pipeThrough(coachStream(persist, logUsage)), {
    headers: {
      ...corsHeaders,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });
}
