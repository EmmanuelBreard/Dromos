import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.90.1";

export const LUNA_MODEL = "gpt-6-luna";
export const MODEL = LUNA_MODEL;
export const ASTRA_MODEL = "gpt-6.3-astra";
export const ASTRA_REASONING_EFFORT = "medium";
export const ASTRA_REPAIR_REASONING_EFFORT = "low";
export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-dromos-stream-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
export function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: corsHeaders });
}

type Context = { db: SupabaseClient; userId: string; url: string };
export function serve(handler: (req: Request, ctx: Context) => Promise<Response>) {
  Deno.serve(async (req) => {
    if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const url = Deno.env.get("SUPABASE_URL");
    const anon = Deno.env.get("SUPABASE_ANON_KEY");
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !anon || !key) return json({ error: "Service unavailable" }, 500);
    const bearer = req.headers.get("Authorization")?.match(/^Bearer (\S+)$/i);
    if (!bearer) return json({ error: "Sign in again." }, 401);
    try {
      const { data: { user }, error } = await createClient(url, anon).auth.getUser(bearer[1]);
      if (error || !user) return json({ error: "Sign in again." }, 401);
      return await handler(req, { db: createClient(url, key), userId: user.id, url });
    } catch (error) {
      console.error("Request failed", error instanceof Error ? error.name : "database");
      return json({ error: "Please try again." }, 500);
    }
  });
}

function limit(name: string, fallback: number) {
  const value = Number(Deno.env.get(name));
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export async function rateLimit(db: SupabaseClient, userId: string, kind: "coach" | "feedback") {
  const { data, error } = await db.rpc("consume_ai_usage", {
    p_user_id: userId,
    p_kind: kind,
    p_daily: kind === "coach" ? limit("COACH_DAILY_LIMIT", 50) : limit("FEEDBACK_DAILY_LIMIT", 30),
    p_burst: limit("COACH_TEN_MINUTE_LIMIT", 10),
  });
  if (error || !data) throw new Error("Usage check failed");
  if (data === "ok") return null;
  const message = data === "burst"
    ? "Please wait a few minutes before messaging your Coach again."
    : `You've reached today's ${kind === "coach" ? "Coach" : "feedback"} limit. Try again tomorrow.`;
  return json({ error: message }, 429);
}

export function localDate(timezone?: string | null) {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone || "Europe/Paris" }).format(new Date());
  } catch {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Paris" }).format(new Date());
  }
}

export function completion(options: Record<string, unknown>, signal: AbortSignal) {
  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key) throw new Error("Model unavailable");
  return fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: MODEL, reasoning_effort: "none", store: false, ...options }),
  });
}
