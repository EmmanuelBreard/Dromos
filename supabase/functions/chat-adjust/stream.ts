// Expose only complete, unescaped characters, even across a split surrogate pair.
// The strict response schemas put the reply first (after Luna's routing key).
const routeKey = /^\s*\{\s*"escalate_to_planner"\s*:\s*(null|"create_plan"|"modify_sessions")/;
const lunaReply = /^\s*\{\s*"escalate_to_planner"\s*:\s*null\s*,\s*"reply"\s*:\s*"/;
const astraReply = /^\s*\{\s*"reply"\s*:\s*"/;

function replyPrefix(raw: string, luna: boolean) {
  const start = (luna ? lunaReply : astraReply).exec(raw);
  if (!start) return;
  const rest = raw.slice(start[0].length);
  let i = 0;
  while (i < rest.length && rest[i] !== '"') {
    const size = rest[i] !== "\\" ? 1 : rest[i + 1] === "u" ? 6 : 2;
    if (i + size > rest.length) break;
    i += size;
  }
  const text = (JSON.parse('"' + rest.slice(0, i) + '"') as string).replace(/[\uD800-\uDBFF]$/, "");
  return { text, closed: rest[i] === '"' };
}

export async function readModelStream(body: ReadableStream<Uint8Array>, options: {
  signal: AbortSignal;
  onEscalate?: () => void;
  onText: (delta: string) => void;
  onUsage: (counts: Record<string, number>) => void;
}) {
  const { signal, onEscalate, onText, onUsage } = options;
  let buffer = "", raw = "", sent = "";
  let stopped = false, done = false, closed = false;
  let route: "create_plan" | "modify_sessions" | null | undefined;
  const reader = body.pipeThrough(new TextDecoderStream(), { signal });
  for await (const chunk of reader) {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") {
        done = true;
        break;
      }
      const event = JSON.parse(payload);
      if (event.error) throw new Error("Stream failed");
      if (event.usage) {
        const { prompt_tokens, completion_tokens, prompt_tokens_details } = event.usage;
        onUsage({
          prompt_tokens,
          completion_tokens,
          cached_tokens: prompt_tokens_details?.cached_tokens ?? 0,
          reasoning_tokens: event.usage.completion_tokens_details?.reasoning_tokens ?? 0,
        });
      }
      const choice = event.choices?.[0];
      if (choice?.finish_reason === "stop") stopped = true;
      const content = choice?.delta?.content;
      if (typeof content !== "string") continue;
      raw += content;
      if (onEscalate && route === undefined) {
        const key = routeKey.exec(raw);
        if (!key) continue;
        route = JSON.parse(key[1]);
        if (route !== null) {
          closed = true; // An escalation never exposes any Luna reply.
          onEscalate();
        }
      }
      if (!closed) {
        const prefix = replyPrefix(raw, !!onEscalate);
        if (!prefix) continue;
        if (prefix.text.length > sent.length) onText(prefix.text.slice(sent.length));
        sent = prefix.text;
        closed = prefix.closed;
      }
    }
    if (done) break;
  }
  if (!done || !stopped || !closed) throw new Error("Incomplete response");
  const turn: Record<string, unknown> = JSON.parse(raw);
  if (
    turn.escalate_to_planner !== route || typeof turn.reply !== "string" ||
    (!route && turn.reply !== sent)
  ) throw new Error("Invalid reply");
  if (!onEscalate && !turn.reply.trim()) throw new Error("Empty reply");
  return { raw: turn, reply: turn.reply, route };
}

export interface CoachOutput {
  signal: AbortSignal;
  text: (delta: string) => void;
  preparing: () => void;
}

export function coachStream(
  requestSignal: AbortSignal,
  supportsStatus: boolean,
  run: (output: CoachOutput) => Promise<unknown>,
) {
  const encoder = new TextEncoder();
  const cancel = new AbortController();
  const signal = AbortSignal.any([requestSignal, cancel.signal]);
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let timer: ReturnType<typeof setInterval> | undefined;
      const send = (frame: string) => {
        if (!signal.aborted) controller.enqueue(encoder.encode(frame + "\n\n"));
      };
      const heartbeat = () => send(": preparing plan");
      function preparing() {
        if (timer !== undefined) return;
        if (supportsStatus) send('event: status\ndata: {"phase":"preparing_plan"}');
        heartbeat();
        timer = setInterval(heartbeat, 10000);
      }
      function text(content: string) {
        if (content) send("data: " + JSON.stringify({ choices: [{ delta: { content } }] }));
      }
      try {
        const card = await run({ signal, text, preparing });
        signal.throwIfAborted();
        if (card) send("event: proposal\ndata: " + JSON.stringify(card));
        send("data: [DONE]");
        controller.close();
      } catch (error) {
        controller.error(error);
      } finally {
        clearInterval(timer);
      }
    },
    cancel() {
      cancel.abort();
    },
  });
}
