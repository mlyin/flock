"use server";

import { revalidatePath } from "next/cache";
import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import {
  buildSellerClosetUrl,
  cleanShopHandle,
  isImportableChannel,
  type ImportableChannel,
} from "@/lib/closet-import";
import { supabaseAdmin, supabaseServer } from "@/lib/supabase/server";

export type ImportTaskStatus =
  | "queued"
  | "running"
  | "done"
  | "needs_seller"
  | "failed"
  | "cancelled";

export type ImportTaskView = {
  id: string;
  channel: Channel;
  status: ImportTaskStatus;
  handle: string | null;
  url: string | null;
  importedCount: number | null;
  matchedCount: number | null;
  error: string | null;
  requestedAt: string;
  claimedAt: string | null;
  finishedAt: string | null;
};

export type ChannelImportCounts = {
  total: number;
  unmatched: number;
  matched: number;
};

export type ChannelSyncSummary = {
  lastSyncAt: string;
  found: number;
  error: string | null;
};

export type ClosetImportState = {
  hasReadyNode: boolean;
  nodeStatus: string | null;
  tasks: ImportTaskView[];
  countsByChannel: Partial<Record<Channel, ChannelImportCounts>>;
  lastSyncByChannel: Partial<Record<Channel, ChannelSyncSummary>>;
};

export type QueueClosetImportOutcome =
  | {
      ok: true;
      taskId: string;
      channel: ImportableChannel;
      url: string;
      alreadyQueued: boolean;
    }
  | { ok: false; error: string };

async function currentAuthedUser() {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return { supabase, user };
}

/**
 * Queue a read-only cloud browser closet import for one marketplace channel.
 *
 * Writes via `supabaseAdmin()` (scoped explicitly to `user.id`) because
 * migration 0039 revokes direct `node_tasks` inserts from `authenticated`.
 */
export async function queueCloudClosetImport(
  channelRaw: string,
  handle?: string
): Promise<QueueClosetImportOutcome> {
  const { user } = await currentAuthedUser();
  if (!user) {
    return { ok: false, error: "You're signed out. Sign in and try again." };
  }

  if (!isImportableChannel(channelRaw)) {
    return { ok: false, error: `Unsupported import channel: ${channelRaw}` };
  }
  const channel: ImportableChannel = channelRaw;
  const cleanHandle = cleanShopHandle(handle);
  const url = buildSellerClosetUrl(channel, cleanHandle);

  const admin = supabaseAdmin();

  const { data: nodeRaw } = await admin
    .from("nodes")
    .select("id, status, token_id, extension_tokens ( revoked_at )")
    .eq("user_id", user.id)
    .eq("status", "ready")
    .not("token_id", "is", null)
    .maybeSingle();

  const node = nodeRaw as unknown as {
    id: string;
    status: string;
    token_id: string | null;
    extension_tokens: { revoked_at: string | null } | null;
  } | null;

  if (!node || !node.token_id || node.extension_tokens?.revoked_at) {
    return {
      ok: false,
      error:
        "No ready cloud browser found. Start your cloud browser in Settings and connect your marketplace in Vault first.",
    };
  }

  // Deduplicate against any already-open import_closet task for (user_id, channel).
  const { data: openTask } = await admin
    .from("node_tasks")
    .select("id, status")
    .eq("user_id", user.id)
    .eq("kind", "import_closet")
    .eq("channel", channel)
    .in("status", ["queued", "running"])
    .order("requested_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (openTask?.id) {
    return {
      ok: true,
      taskId: openTask.id as string,
      channel,
      url,
      alreadyQueued: true,
    };
  }

  const { data: inserted, error } = await admin
    .from("node_tasks")
    .insert({
      user_id: user.id,
      kind: "import_closet",
      channel,
      payload: {
        url,
        handle: cleanHandle || null,
        source: "import_page",
      },
      status: "queued",
    })
    .select("id")
    .single();

  if (error || !inserted) {
    return {
      ok: false,
      error: error?.message ?? `Couldn't queue ${CHANNEL_LABEL[channel]} closet import.`,
    };
  }

  revalidatePath("/import");
  return {
    ok: true,
    taskId: inserted.id as string,
    channel,
    url,
    alreadyQueued: false,
  };
}

/**
 * Snapshot of the seller's cloud browser readiness, recent `import_closet`
 * tasks (last 10), and per-channel external listing counts for `/import`.
 */
export async function getClosetImportState(): Promise<ClosetImportState> {
  const { supabase, user } = await currentAuthedUser();
  if (!user) {
    return {
      hasReadyNode: false,
      nodeStatus: null,
      tasks: [],
      countsByChannel: {},
      lastSyncByChannel: {},
    };
  }

  const [nodeRes, tasksRes, extRes, syncsRes] = await Promise.all([
    supabase
      .from("nodes")
      .select("id, status, token_id, extension_tokens ( revoked_at )")
      .eq("user_id", user.id)
      .maybeSingle(),
    supabase
      .from("node_tasks")
      .select("id, channel, status, payload, result, error, requested_at, claimed_at, finished_at")
      .eq("user_id", user.id)
      .eq("kind", "import_closet")
      .order("requested_at", { ascending: false })
      .limit(10),
    supabase
      .from("external_listings")
      .select("channel, item_id, status")
      .eq("user_id", user.id),
    supabase
      .from("channel_syncs")
      .select("channel, last_sync_at, found, error")
      .eq("user_id", user.id),
  ]);

  const node = nodeRes.data as unknown as {
    id: string;
    status: string;
    token_id: string | null;
    extension_tokens: { revoked_at: string | null } | null;
  } | null;

  const hasReadyNode = Boolean(
    node && node.status === "ready" && node.token_id && !node.extension_tokens?.revoked_at
  );

  const rawTasks = (tasksRes.data ?? []) as unknown as Array<{
    id: string;
    channel: Channel | null;
    status: ImportTaskStatus;
    payload: { handle?: string | null; url?: string | null } | null;
    result: { imported?: number; matched?: number; listings?: unknown[] } | null;
    error: string | null;
    requested_at: string;
    claimed_at: string | null;
    finished_at: string | null;
  }>;

  const tasks: ImportTaskView[] = rawTasks
    .filter((t): t is typeof t & { channel: Channel } => Boolean(t.channel))
    .map((t) => {
      const importedCount =
        typeof t.result?.imported === "number"
          ? t.result.imported
          : Array.isArray(t.result?.listings)
            ? t.result.listings.length
            : null;
      const matchedCount = typeof t.result?.matched === "number" ? t.result.matched : null;
      return {
        id: t.id,
        channel: t.channel,
        status: t.status,
        handle: typeof t.payload?.handle === "string" ? t.payload.handle : null,
        url: typeof t.payload?.url === "string" ? t.payload.url : null,
        importedCount,
        matchedCount,
        error: t.error ?? null,
        requestedAt: t.requested_at,
        claimedAt: t.claimed_at ?? null,
        finishedAt: t.finished_at ?? null,
      };
    });

  const countsByChannel: Partial<Record<Channel, ChannelImportCounts>> = {};
  for (const row of (extRes.data ?? []) as Array<{
    channel: Channel;
    item_id: string | null;
    status: string;
  }>) {
    const entry = countsByChannel[row.channel] ?? { total: 0, unmatched: 0, matched: 0 };
    entry.total += 1;
    if (row.item_id) {
      entry.matched += 1;
    } else if (row.status !== "ended") {
      entry.unmatched += 1;
    }
    countsByChannel[row.channel] = entry;
  }

  const lastSyncByChannel: Partial<Record<Channel, ChannelSyncSummary>> = {};
  for (const row of (syncsRes.data ?? []) as Array<{
    channel: Channel;
    last_sync_at: string;
    found: number;
    error: string | null;
  }>) {
    lastSyncByChannel[row.channel] = {
      lastSyncAt: row.last_sync_at,
      found: Number(row.found ?? 0),
      error: row.error ?? null,
    };
  }

  return {
    hasReadyNode,
    nodeStatus: node?.status ?? null,
    tasks,
    countsByChannel,
    lastSyncByChannel,
  };
}
