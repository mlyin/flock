import { supabaseAdmin } from "@/lib/supabase/server";
import { CORS, json, unauthorized, verifyTokenDetailed } from "@/lib/exttoken";
import { isConsignment, type Channel } from "@/lib/fees";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

const PER_POLL = 1;
const AUTO_INBOX_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const INTERACTIVE_BROWSER_QUIET_MS = 10 * 60 * 1000;
const AUTO_INBOX_PRIORITY: Channel[] = [
  "ebay",
  "facebook",
  "depop",
  "poshmark",
  "mercari",
  "grailed",
  "vinted",
  "vestiaire",
];

/**
 * When the node is otherwise idle, check whether any marketplace with live
 * listings hasn't had its inbox synced in the last 5 minutes and enqueue one
 * automatic read-only `sync_inbox` task so buyer questions & offers arrive
 * over iMessage promptly without manual prompting.
 *
 * Pauses automatically while the seller is actively interacting with the live
 * CloudBrowserModal (`nodes.last_opened_at` within 10 minutes) or while any
 * `sign_in` / `create_account` / `import_closet` task is open so background
 * inbox polling never steals focus or blocks login tabs.
 */
async function maybeQueuePeriodicInboxSync(
  admin: ReturnType<typeof supabaseAdmin>,
  userId: string,
  nodeLastOpenedAt: string | null
): Promise<boolean> {
  if (nodeLastOpenedAt) {
    const openedMs = Date.parse(nodeLastOpenedAt);
    if (Number.isFinite(openedMs) && Date.now() - openedMs < INTERACTIVE_BROWSER_QUIET_MS) {
      return false;
    }
  }

  const { data: blockingTasks } = await admin
    .from("node_tasks")
    .select("id")
    .eq("user_id", userId)
    .in("kind", ["sign_in", "create_account", "import_closet"])
    .in("status", ["queued", "running"])
    .limit(1);

  if (blockingTasks && blockingTasks.length > 0) {
    return false;
  }

  const { data: liveRows } = await admin
    .from("listings")
    .select("channel")
    .eq("user_id", userId)
    .eq("status", "live");

  const liveChannels = Array.from(
    new Set(
      ((liveRows ?? []) as Array<{ channel: Channel }>)
        .map((r) => r.channel)
        .filter((c) => !isConsignment(c) && AUTO_INBOX_PRIORITY.includes(c))
    )
  ).sort((a, b) => AUTO_INBOX_PRIORITY.indexOf(a) - AUTO_INBOX_PRIORITY.indexOf(b));

  if (liveChannels.length === 0) return false;

  const cutoffIso = new Date(Date.now() - AUTO_INBOX_SYNC_INTERVAL_MS).toISOString();
  const [{ data: syncRows }, { data: recentTasks }] = await Promise.all([
    admin
      .from("channel_syncs")
      .select("channel, last_sync_at")
      .eq("user_id", userId)
      .in("channel", liveChannels),
    admin
      .from("node_tasks")
      .select("channel, status, requested_at")
      .eq("user_id", userId)
      .eq("kind", "sync_inbox")
      .gte("requested_at", cutoffIso),
  ]);

  const syncedRecently = new Set<string>();
  const cutoffMs = Date.now() - AUTO_INBOX_SYNC_INTERVAL_MS;
  for (const row of syncRows ?? []) {
    const ts = Date.parse(String(row.last_sync_at ?? ""));
    if (Number.isFinite(ts) && ts >= cutoffMs) {
      syncedRecently.add(row.channel as string);
    }
  }
  for (const row of recentTasks ?? []) {
    if (row.channel) syncedRecently.add(row.channel as string);
  }

  const dueChannel = liveChannels.find((ch) => !syncedRecently.has(ch));
  if (!dueChannel) return false;

  const { error } = await admin.from("node_tasks").insert({
    user_id: userId,
    kind: "sync_inbox",
    channel: dueChannel,
    payload: { source: "auto_poll" },
    status: "queued",
  });
  return !error;
}

/**
 * Node poll for non-fill tasks: eBay sold-comp lookups, marketplace buyer
 * replies, cross-channel delist tasks, and periodic/on-demand inbox syncs.
 *
 * Uses the exact same node-token gate as /api/ext/jobs so laptop installs
 * receive an empty list and only registered ready browser nodes claim work.
 */
export async function GET(request: Request) {
  const who = await verifyTokenDetailed(request.headers.get("authorization"));
  if (!who) return unauthorized();

  const url = new URL(request.url);
  const fastSignInOnly = url.searchParams.get("fast") === "1";

  const admin = supabaseAdmin();
  const { data: node } = await admin
    .from("nodes")
    .select("id, status, last_opened_at")
    .eq("user_id", who.userId)
    .eq("token_id", who.tokenId)
    .maybeSingle();

  if (!node || node.status !== "ready") return json({ tasks: [] });

  if (fastSignInOnly) {
    const { data: fastData, error: fastErr } = await admin.rpc("claim_signin_tasks", {
      p_user: who.userId,
      p_node: node.id,
      p_limit: 2,
    });
    if (fastErr) {
      // Graceful fallback if migration 0051 hasn't been applied yet: return empty
      // so the main poll loop still claims sign_in tasks without erroring.
      return json({ tasks: [] });
    }
    const fastRows = (fastData ?? []) as Array<{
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
      tasks: fastRows.map((row) => ({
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

  let { data, error } = await admin.rpc("claim_node_tasks", {
    p_user: who.userId,
    p_node: node.id,
    p_limit: PER_POLL,
  });
  if (error) return json({ error: error.message }, 500);

  if (!data || (Array.isArray(data) && data.length === 0)) {
    // Only run background inbox sync if there are no open fill jobs waiting.
    const { data: openFills } = await admin
      .from("fill_jobs")
      .select("id")
      .eq("user_id", who.userId)
      .in("status", ["queued", "running"])
      .limit(1);

    if (!openFills?.length) {
      const queued = await maybeQueuePeriodicInboxSync(
        admin,
        who.userId,
        (node.last_opened_at as string | null) ?? null
      ).catch(() => false);
      if (queued) {
        const claimed = await admin.rpc("claim_node_tasks", {
          p_user: who.userId,
          p_node: node.id,
          p_limit: PER_POLL,
        });
        if (!claimed.error && claimed.data) data = claimed.data;
      }
    }
  }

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
