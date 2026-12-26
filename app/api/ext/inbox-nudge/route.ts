import { supabaseAdmin } from "@/lib/supabase/server";
import { CORS, json, unauthorized, verifyTokenDetailed } from "@/lib/exttoken";
import { CHANNELS, isConsignment, type Channel } from "@/lib/fees";

export const dynamic = "force-dynamic";

const FRESH_SYNC_DEDUP_MS = 3 * 60 * 1000;
const BILLING_ERROR_COOLDOWN_MS = 15 * 60 * 1000;

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

/**
 * Lightweight real-time inbox nudge endpoint called by the VPS pixel-worker's
 * background inbox watcher whenever it detects a new unread signal (Facebook
 * Messenger, eBay Messages, etc.) without burning any Gemini calls while idle.
 *
 * Enqueues a single deduplicated `sync_inbox` task so the worker claims it on
 * its next poll and routes new buyer messages/offers into Flock's responder.
 */
export async function POST(request: Request) {
  const who = await verifyTokenDetailed(request.headers.get("authorization"));
  if (!who) return unauthorized();

  const body = (await request.json().catch(() => null)) as {
    channel?: unknown;
    reason?: unknown;
    heartbeatOnly?: unknown;
    unreadCount?: unknown;
  } | null;

  const rawChannel =
    typeof body?.channel === "string" ? body.channel.trim().toLowerCase() : "";
  const channel = rawChannel as Channel;
  const heartbeatOnly = body?.heartbeatOnly === true;

  if (!rawChannel || !CHANNELS.includes(channel) || isConsignment(channel)) {
    return json({ error: "Valid non-consignment marketplace channel is required." }, 400);
  }

  const reason =
    typeof body?.reason === "string" && body.reason.trim()
      ? body.reason.trim().slice(0, 120)
      : "unread_detected";

  const admin = supabaseAdmin();
  const { data: node } = await admin
    .from("nodes")
    .select("id, status")
    .eq("user_id", who.userId)
    .eq("token_id", who.tokenId)
    .maybeSingle();

  if (!node || node.status !== "ready") {
    return json({ error: "Only a ready cloud browser node may nudge inbox syncs." }, 403);
  }

  // Zero-token liveness heartbeat from the Playwright tab watcher: updates
  // channel_syncs.last_sync_at without queueing any Gemini sync_inbox task.
  if (heartbeatOnly) {
    const now = new Date().toISOString();
    const found =
      typeof body?.unreadCount === "number" && Number.isFinite(body.unreadCount)
        ? Math.max(0, Math.floor(body.unreadCount))
        : 0;
    await admin.from("channel_syncs").upsert({
      user_id: who.userId,
      channel,
      last_sync_at: now,
      found,
      error: null,
    });
    return json({ ok: true, queued: false, heartbeat: true });
  }

  const freshCutoffIso = new Date(Date.now() - FRESH_SYNC_DEDUP_MS).toISOString();
  const billingCutoffIso = new Date(Date.now() - BILLING_ERROR_COOLDOWN_MS).toISOString();

  const [
    { data: activeSync },
    { data: recentFinishedSync },
    { data: recentBillingFail },
    { data: blockingSignIn },
  ] = await Promise.all([
      admin
        .from("node_tasks")
        .select("id")
        .eq("user_id", who.userId)
        .eq("kind", "sync_inbox")
        .eq("channel", channel)
        .in("status", ["queued", "running"])
        .limit(1),
      admin
        .from("node_tasks")
        .select("id")
        .eq("user_id", who.userId)
        .eq("kind", "sync_inbox")
        .eq("channel", channel)
        .gte("finished_at", freshCutoffIso)
        .limit(1),
      admin
        .from("node_tasks")
        .select("id, error")
        .eq("user_id", who.userId)
        .eq("kind", "sync_inbox")
        .eq("status", "failed")
        .gte("finished_at", billingCutoffIso)
        .ilike("error", "%402%")
        .limit(1),
      admin
        .from("node_tasks")
        .select("id")
        .eq("user_id", who.userId)
        .in("kind", ["sign_in", "create_account"])
        .in("status", ["queued", "running"])
        .limit(1),
    ]);

  if ((activeSync && activeSync.length > 0) || (recentFinishedSync && recentFinishedSync.length > 0)) {
    return json({ ok: true, queued: false, reason: "already_active" });
  }

  if (recentBillingFail && recentBillingFail.length > 0) {
    return json({ ok: true, queued: false, reason: "billing_backoff" });
  }

  if (blockingSignIn && blockingSignIn.length > 0) {
    return json({ ok: true, queued: false, reason: "signin_active" });
  }

  const { data: inserted, error: insErr } = await admin
    .from("node_tasks")
    .insert({
      user_id: who.userId,
      kind: "sync_inbox",
      channel,
      status: "queued",
      payload: { source: "realtime_watcher", reason },
    })
    .select("id")
    .single();

  if (insErr || !inserted?.id) {
    return json({ error: insErr?.message ?? "Failed to queue inbox sync." }, 500);
  }

  return json({ ok: true, queued: true, taskId: inserted.id as string });
}
