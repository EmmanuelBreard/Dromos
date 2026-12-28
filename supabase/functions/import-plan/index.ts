import { json, serve } from "../_shared/coach-api.ts";
import { library, preparePlan } from "../_shared/plan-validation.ts";

serve(async (req, { db, userId, url }) => {
  const maxBytes = 512 * 1024;
  if (Number(req.headers.get("content-length")) > maxBytes) {
    return json({ error: "Payload too large" }, 413);
  }
  const bytes = await req.arrayBuffer();
  if (bytes.byteLength > maxBytes) return json({ error: "Payload too large" }, 413);
  const templates = await library(url);
  let body;
  try {
    body = preparePlan(JSON.parse(new TextDecoder().decode(bytes)), templates);
  } catch {
    return json({ error: "Invalid plan, profile or workout template." }, 400);
  }
  const { data: existing, error } = await db.from("training_plans").select("id")
    .eq("user_id", userId).eq("status", "active").maybeSingle();
  if (error) throw error;
  if (existing && body.replace !== true) {
    return json({ error: "An active plan exists. Set replace to true to overwrite." }, 409);
  }
  const result = await db.rpc("import_plan_atomic", {
    p_user_id: userId,
    p_plan: body.plan,
    p_weeks: body.weeks,
    p_profile_updates: body.profile_updates ?? null,
  });
  if (result.error) throw result.error;
  console.log(
    JSON.stringify({ event: "import-plan-success", user_id: userId, plan_id: result.data.plan_id }),
  );
  return json({ success: true, ...result.data });
});
