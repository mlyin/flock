import { supabaseAdmin } from "@/lib/supabase/server";
import { CORS, json, unauthorized, verifyTokenDetailed } from "@/lib/exttoken";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

const PER_POLL = 1;

/**
 * Node poll for non-fill tasks: eBay sold-comp lookups, marketplace buyer
 * replies, cross-channel delist tasks, and on-demand inbox syncs.
 *
 * Uses the exact same node-token gate as /api/ext/jobs so laptop installs
 * receive an empty list and only registered ready browser nodes claim work.
 */
export async function GET(request: Request) {
  const who = await verifyTokenDetailed(request.headers.get("authorization"));
  if (!who) return unauthorized();

  const admin = supabaseAdmin();
  const { data: node } = await admin
    .from("nodes")
    .select("id, status")
    .eq("user_id", who.userId)
    .eq("token_id", who.tokenId)
    .maybeSingle();

  if (!node || node.status !== "ready") return json({ tasks: [] });

  const { data, error } = await admin.rpc("claim_node_tasks", {
    p_user: who.userId,
    p_node: node.id,
    p_limit: PER_POLL,
  });
  if (error) return json({ error: error.message }, 500);

  const rows = (data ?? []) as Array<{
    id: string;
    kind: string;
    channel: string | null;
    item_id: string | null;
    listing_id: string | null;
    message_id: string | null;
    payload: Record<string, unknown> | null;
    attempts: number;
  }>;

  return json({
    tasks: rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      channel: row.channel,
      itemId: row.item_id,
      listingId: row.listing_id,
      messageId: row.message_id,
      payload: row.payload ?? {},
      attempt: row.attempts,
    })),
  });
}
