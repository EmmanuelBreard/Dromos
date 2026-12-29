// Strict schema orders reply first. Expose only complete, unescaped characters,
// even if a transport chunk ends inside a JSON escape or a surrogate pair.
export function replyPrefix(raw: string) {
  const start = /^\s*\{\s*"reply"\s*:\s*"/.exec(raw);
  if (!start) return "";
  const rest = raw.slice(start[0].length);
  let i = 0;
  while (i < rest.length && rest[i] !== '"') {
    const size = rest[i] !== "\\" ? 1 : rest[i + 1] === "u" ? 6 : 2;
    if (i + size > rest.length) break;
    i += size;
  }
  try {
    return (JSON.parse('"' + rest.slice(0, i) + '"') as string).replace(/[\uD800-\uDBFF]$/, "");
  } catch {
    return "";
  }
}

export function tokenCounts(usage: {
  prompt_tokens: number;
  completion_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number };
}) {
  return {
    prompt_tokens: usage.prompt_tokens,
    completion_tokens: usage.completion_tokens,
    cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
  };
}

export function coachStream(
  persist: (raw: string, reply: string) => Promise<{ reply: string; card?: unknown }>,
  usage: (counts: Record<string, number>) => void,
) {
  const decoder = new TextDecoder(), encoder = new TextEncoder();
  let heartbeat = Date.now();
  let buffer = "", raw = "", sent = "", done = false, stopped = false, replyClosed = false;
  function text(controller: TransformStreamDefaultController<Uint8Array>, reply: string) {
    if (!reply.startsWith(sent)) throw new Error("Invalid reply");
    if (reply.length === sent.length) return;
    const delta = { content: reply.slice(sent.length) };
    controller.enqueue(encoder.encode("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n"));
    sent = reply;
  }
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      // Large plans may take much longer than the visible reply.
      if (replyClosed && Date.now() - heartbeat > 10000) {
        controller.enqueue(encoder.encode(": preparing plan\n\n"));
        heartbeat = Date.now();
      }
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") {
          done = true;
          continue;
        }
        const event = JSON.parse(payload);
        if (event.error) throw new Error("Stream failed");
        if (event.usage) usage(tokenCounts(event.usage));
        const choice = event.choices?.[0];
        if (choice?.finish_reason === "stop") stopped = true;
        const content = choice?.delta?.content;
        if (typeof content !== "string") continue;
        raw += content;
        if (!replyClosed) {
          const prefix = replyPrefix(raw);
          if (prefix) text(controller, prefix);
          replyClosed = /"\s*,\s*"proposal"\s*:/.test(raw);
        }
      }
    },
    async flush(controller) {
      if (!done || !stopped) throw new Error("Incomplete response");
      const result = await persist(raw, sent);
      text(controller, result.reply);
      if (result.card) {
        controller.enqueue(
          encoder.encode("event: proposal\ndata: " + JSON.stringify(result.card) + "\n\n"),
        );
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
  });
}
