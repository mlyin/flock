import { supabaseAdmin } from "@/lib/supabase/server";
import { CORS, json, unauthorized, verifyTokenDetailed } from "@/lib/exttoken";
import { CHANNEL_LABEL, CHANNELS, type Channel } from "@/lib/fees";
import { maybeQueuePostConnectClosetImport } from "@/lib/closet-sync-server";
import { sendSms } from "@/lib/twilio";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

/**
 * Auto-detect confirmation endpoint for verified cloud browser nodes.
 *
 * Called by `worker.mjs`'s non-blocking login watcher the moment a seller
 * finishes signing in inside their embedded cloud browser (without requiring
 * them to manually click "I'm signed in — verify ✓").
 *
 * Security invariants:
 *   1. Authenticated by node bearer token (`verifyTokenDetailed`) AND requires
 *      an active `ready` row in `nodes` owned by `who.userId`.
 *   2. Every read/write is explicitly scoped to `who.userId`.
 *   3. Never touches `password_enc` or `totp_secret_enc`.
 */
export async function POST(request: Request) {
  const who = await verifyTokenDetailed(request.headers.get("authorization"));
  if (!who) return unauthorized();

  const body = (await request.json().catch(() => null)) as {
    channel?: string;
    url?: string;
  } | null;

  const channel = body?.channel as Channel | undefined;
  if (!channel || !CHANNELS.includes(channel)) {
    return json({ error: "Valid marketplace channel is required." }, 400);
  }

  const admin = supabaseAdmin();
  const { data: node } = await admin
    .from("nodes")
    .select("id, status")
    .eq("user_id", who.userId)
    .eq("token_id", who.tokenId)
    .maybeSingle();

  if (!node || node.status !== "ready") {
    return json({ error: "Only a ready cloud browser node may confirm sessions." }, 403);
  }

  const now = new Date().toISOString();

  const { data: existing } = await admin
    .from("vault_credentials")
    .select("id, session_status")
    .eq("user_id", who.userId)
    .eq("channel", channel)
    .maybeSingle();

  const wasConnected = existing?.session_status === "connected";

  if (existing?.id) {
    const { error: updErr } = await admin
      .from("vault_credentials")
      .update({
        session_status: "connected",
        last_login_at: now,
        last_error: null,
        updated_at: now,
      })
      .eq("id", existing.id)
      .eq("user_id", who.userId);
    if (updErr) return json({ error: updErr.message }, 500);
  } else {
    const { error: insErr } = await admin.from("vault_credentials").insert({
      user_id: who.userId,
      channel,
      auth_method: "browser_session",
      login_identifier: `${CHANNEL_LABEL[channel]} browser session`,
      password_enc: null,
      totp_secret_enc: null,
      has_totp: false,
      session_status: "connected",
      last_login_at: now,
      last_error: null,
      updated_at: now,
    });
    if (insErr) return json({ error: insErr.message }, 500);
  }

  // Also mark matching managed alias active if present.
  await admin
    .from("marketplace_aliases")
    .update({ status: "active", last_error: null, updated_at: now })
    .eq("user_id", who.userId)
    .eq("channel", channel);

  // Cancel any stale open sign_in / create_account tasks for this channel.
  await admin
    .from("node_tasks")
    .update({ status: "done", error: null, finished_at: now })
    .eq("user_id", who.userId)
    .eq("channel", channel)
    .in("kind", ["sign_in", "create_account"])
    .in("status", ["queued", "running"]);

  // Auto-sync active listings from this freshly connected marketplace into Closet.
  await maybeQueuePostConnectClosetImport(admin, who.userId, channel).catch(() => false);

  // Instinct auto-resume: re-queue waiting listings from the last 24h for this channel.
  let resumedCount = 0;
  const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data: waiting } = await admin
    .from("fill_jobs")
    .select("id")
    .eq("user_id", who.userId)
    .eq("channel", channel)
    .in("status", ["needs_seller", "failed"])
    .gte("created_at", sinceIso)
    .limit(10);

  const waitingIds = (waiting ?? []).map((r) => r.id as string);
  if (waitingIds.length > 0) {
    const { error: resumeErr } = await admin
      .from("fill_jobs")
      .update({
        status: "queued",
        attempts: 0,
        error: null,
        finished_at: null,
      })
      .in("id", waitingIds)
      .eq("user_id", who.userId);
    if (!resumeErr) resumedCount = waitingIds.length;
  }

  if (!wasConnected) {
    try {
      const { data: contact } = await admin
        .from("sms_contacts")
        .select("phone")
        .eq("user_id", who.userId)
        .order("last_inbound_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (contact?.phone) {
        const resumeNote =
          resumedCount > 0
            ? ` Automatically resuming your ${resumedCount} waiting listing${resumedCount === 1 ? "" : "s"} now.`
            : "";
        await sendSms(
          contact.phone as string,
          `Connected ${CHANNEL_LABEL[channel]}! Your cloud browser session is saved.${resumeNote}`
        );
      }
    } catch {
      // Best-effort SMS notification.
    }
  }

  return json({ ok: true, channel, status: "connected", resumedCount });
}
