import { json, serve } from "../_shared/coach-api.ts";
import { z } from "npm:zod@4.3.6";

const request = z.strictObject({ proposal_id: z.uuid(), action: z.enum(["apply", "dismiss", "undo"]) });

serve(async (req, { db, userId }) => {
  const parsed = request.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return json({ error: "Invalid proposal or action." }, 400);
  const { proposal_id, action } = parsed.data;
  const { data, error } = await db.rpc("apply_plan_proposal", {
    p_user_id: userId,
    p_proposal_id: proposal_id,
    p_action: action,
  });
  console.log(
    JSON.stringify({
      event: "plan-proposal",
      user_id: userId,
      action,
      status: error?.code ?? data?.status,
    }),
  );
  if (error?.code === "PT409") return json({ error: "Plan changed. Ask the Coach again." }, 409);
  if (error) throw error;
  return json(data);
});
