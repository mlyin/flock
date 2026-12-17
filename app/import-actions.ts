"use server";

import { revalidatePath } from "next/cache";
import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import {
  IMPORTABLE_CHANNELS,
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
  adoptedCount: number | null;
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
  connectedChannels: ImportableChannel[];
  tasks: ImportTaskView[];
  countsByChannel: Partial<Record<Channel, ChannelImportCounts>>;
  lastSyncByChannel: Partial<Record<Channel, ChannelSyncSummary>>;
};

export type QueueSyncAllOutcome =
  | {
      ok: true;
      queued: ImportableChannel[];
      alreadyQueued: ImportableChannel[];
    }
  | { ok: false; error: string };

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
        autoAdopt: true,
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
  revalidatePath("/");
  return {
    ok: true,
    taskId: inserted.id as string,
    channel,
    url,
    alreadyQueued: false,
  };
}

/**
 * One-click sync across every connected marketplace (eBay, Facebook Marketplace,
 * Depop, Poshmark, Mercari, Vinted, Grailed). Pulls active listings, merges
 * cross-platform duplicates onto the same Closet row, fetches photos, and
 * auto-adopts everything into the main Closet table.
 */
export async function queueSyncAllConnectedPlatforms(): Promise<QueueSyncAllOutcome> {
  const { user } = await currentAuthedUser();
  if (!user) {
    return { ok: false, error: "You're signed out. Sign in and try again." };
  }

  const admin = supabaseAdmin();
  const [{ data: nodeRaw }, { data: vaultRows }, { data: liveRows }, { data: openTasks }] =
    await Promise.all([
      admin
        .from("nodes")
        .select("id, status, token_id, extension_tokens ( revoked_at )")
        .eq("user_id", user.id)
        .eq("status", "ready")
        .not("token_id", "is", null)
        .maybeSingle(),
      admin
        .from("vault_credentials")
        .select("channel, session_status")
        .eq("user_id", user.id)
        .eq("session_status", "connected"),
      admin
        .from("listings")
        .select("channel")
        .eq("user_id", user.id)
        .eq("status", "live"),
      admin
        .from("node_tasks")
        .select("channel")
        .eq("user_id", user.id)
        .eq("kind", "import_closet")
        .in("status", ["queued", "running"]),
    ]);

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
        "Your cloud browser is offline. Start it in Settings and connect your marketplaces in Vault first.",
    };
  }

  const connectedSet = new Set<ImportableChannel>();
  for (const row of (vaultRows ?? []) as Array<{ channel: string }>) {
    if (isImportableChannel(row.channel)) connectedSet.add(row.channel);
  }
  for (const row of (liveRows ?? []) as Array<{ channel: string }>) {
    if (isImportableChannel(row.channel)) connectedSet.add(row.channel);
  }

  const targets = IMPORTABLE_CHANNELS.filter((ch) => connectedSet.has(ch));
  if (targets.length === 0) {
    return {
      ok: false,
      error: "No connected marketplaces found yet. Connect at least one platform in Vault first.",
    };
  }

  const openSet = new Set<string>(
    ((openTasks ?? []) as Array<{ channel: string | null }>)
      .map((t) => t.channel)
      .filter((c): c is string => Boolean(c))
  );

  const queued: ImportableChannel[] = [];
  const alreadyQueued: ImportableChannel[] = [];

  for (const ch of targets) {
    if (openSet.has(ch)) {
      alreadyQueued.push(ch);
      continue;
    }
    const { error } = await admin.from("node_tasks").insert({
      user_id: user.id,
      kind: "import_closet",
      channel: ch,
      payload: {
        url: buildSellerClosetUrl(ch),
        handle: null,
        autoAdopt: true,
        source: "sync_all",
      },
      status: "queued",
    });
    if (!error) queued.push(ch);
  }

  if (queued.length === 0 && alreadyQueued.length === 0) {
    return { ok: false, error: "Couldn't queue closet sync right now. Try again in a moment." };
  }

  revalidatePath("/import");
  revalidatePath("/");
  return { ok: true, queued, alreadyQueued };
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
      connectedChannels: [],
      tasks: [],
      countsByChannel: {},
      lastSyncByChannel: {},
    };
  }

  const [nodeRes, tasksRes, extRes, syncsRes, vaultRes, liveRes] = await Promise.all([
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
      .limit(12),
    supabase
      .from("external_listings")
      .select("channel, item_id, status")
      .eq("user_id", user.id),
    supabase
      .from("channel_syncs")
      .select("channel, last_sync_at, found, error")
      .eq("user_id", user.id),
    supabase
      .from("vault_credentials")
      .select("channel, session_status")
      .eq("user_id", user.id)
      .eq("session_status", "connected"),
    supabase
      .from("listings")
      .select("channel")
      .eq("user_id", user.id)
      .eq("status", "live"),
  ]);

  const connectedSet = new Set<ImportableChannel>();
  for (const row of (vaultRes.data ?? []) as Array<{ channel: string }>) {
    if (isImportableChannel(row.channel)) connectedSet.add(row.channel);
  }
  for (const row of (liveRes.data ?? []) as Array<{ channel: string }>) {
    if (isImportableChannel(row.channel)) connectedSet.add(row.channel);
  }
  const connectedChannels = IMPORTABLE_CHANNELS.filter((ch) => connectedSet.has(ch));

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
    result: { imported?: number; matched?: number; adopted?: number; listings?: unknown[] } | null;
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
      const adoptedCount = typeof t.result?.adopted === "number" ? t.result.adopted : null;
      return {
        id: t.id,
        channel: t.channel,
        status: t.status,
        handle: typeof t.payload?.handle === "string" ? t.payload.handle : null,
        url: typeof t.payload?.url === "string" ? t.payload.url : null,
        importedCount,
        matchedCount,
        adoptedCount,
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
    connectedChannels,
    tasks,
    countsByChannel,
    lastSyncByChannel,
  };
}
