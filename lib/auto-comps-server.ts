/**
 * Server-side automatic eBay sold-comp task queuing for intake flows.
 *
 * Runs strictly under `supabaseAdmin()` (since `node_tasks` inserts are
 * service_role-only — migration 0039 revokes INSERT from authenticated users),
 * so every query and write is explicitly scoped to `userId`.
 *
 * Best-effort by design: intake (web `/add`, closet categorize/merge, and SMS/MMS)
 * must NEVER fail because background comp queuing hit a snag.
 */
import { supabaseAdmin } from "./supabase/server";
import {
  planAutoCompsTasks,
  type AutoCompsCandidate,
} from "./auto-comps";

export type AutoCompsSource =
  | "web_add"
  | "web_categorize"
  | "web_merge"
  | "sms_intake"
  | "sms_update"
  | (string & {});

export type QueueAutoCompsOpts = {
  source?: AutoCompsSource;
  now?: Date | number;
  maxBatch?: number;
};

export type QueueAutoCompsResult = {
  queued: number;
  skipped: number;
  reason?: "empty" | "no_ready_node" | "none_eligible" | "error";
  itemIds?: string[];
};

/**
 * Queue background `comps` `node_tasks` for eligible candidate items owned by `userId`.
 *
 * Guarantees:
 *   1. No-op with `{ queued: 0, reason: "no_ready_node" }` when the user has no
 *      ready cloud browser node (`nodes.status = 'ready'` and `token_id is not null`).
 *   2. Deduplicates against open (`queued` / `running`) `comps` tasks for the same items.
 *   3. Respects 24h freshness (`comps_at`), query quality, and batch cap (12) via `planAutoCompsTasks`.
 *   4. Never throws — any DB/network error is caught and returned as `{ queued: 0, reason: "error" }`.
 */
export async function queueAutoCompsForItems(
  userId: string,
  items: readonly AutoCompsCandidate[],
  opts: QueueAutoCompsOpts = {}
): Promise<QueueAutoCompsResult> {
  try {
    if (!userId || items.length === 0) {
      return { queued: 0, skipped: 0, reason: "empty" };
    }

    const admin = supabaseAdmin();

    const { data: readyNode, error: nodeErr } = await admin
      .from("nodes")
      .select("id")
      .eq("user_id", userId)
      .eq("status", "ready")
      .not("token_id", "is", null)
      .limit(1)
      .maybeSingle();

    if (nodeErr) {
      console.warn("[flock/auto-comps] ready node check failed:", nodeErr.message);
      return { queued: 0, skipped: items.length, reason: "error" };
    }

    if (!readyNode) {
      return { queued: 0, skipped: items.length, reason: "no_ready_node" };
    }

    const uniqueItemIds = Array.from(new Set(items.map((it) => it.id).filter(Boolean)));
    if (uniqueItemIds.length === 0) {
      return { queued: 0, skipped: items.length, reason: "none_eligible" };
    }

    const { data: openTasks, error: openErr } = await admin
      .from("node_tasks")
      .select("item_id")
      .eq("user_id", userId)
      .eq("kind", "comps")
      .in("status", ["queued", "running"])
      .in("item_id", uniqueItemIds);

    if (openErr) {
      console.warn("[flock/auto-comps] open task lookup failed:", openErr.message);
      return { queued: 0, skipped: uniqueItemIds.length, reason: "error" };
    }

    const openItemIds = new Set(
      ((openTasks ?? []) as Array<{ item_id: string | null }>)
        .map((row) => row.item_id)
        .filter((id): id is string => Boolean(id))
    );

    const planned = planAutoCompsTasks(items, openItemIds, {
      now: opts.now,
      maxBatch: opts.maxBatch,
    });

    if (planned.length === 0) {
      return { queued: 0, skipped: uniqueItemIds.length, reason: "none_eligible" };
    }

    const source = opts.source ?? "intake";
    const rows = planned.map((task) => ({
      user_id: userId,
      kind: "comps" as const,
      channel: "ebay" as const,
      item_id: task.itemId,
      payload: {
        url: task.url,
        query: task.query,
        source,
      },
      status: "queued" as const,
    }));

    const { error: insertErr } = await admin.from("node_tasks").insert(rows);
    if (insertErr) {
      console.warn("[flock/auto-comps] node_tasks insert failed:", insertErr.message);
      return { queued: 0, skipped: uniqueItemIds.length, reason: "error" };
    }

    return {
      queued: planned.length,
      skipped: Math.max(0, uniqueItemIds.length - planned.length),
      itemIds: planned.map((t) => t.itemId),
    };
  } catch (err) {
    console.warn("[flock/auto-comps] unexpected error:", err);
    return { queued: 0, skipped: items.length, reason: "error" };
  }
}

/**
 * Convenience wrapper for callers that only hold item IDs (e.g., server actions
 * after creating/categorizing/merging garments). Fetches the item metadata
 * scoped strictly by `userId` and delegates to `queueAutoCompsForItems`.
 */
export async function queueAutoCompsForItemIds(
  userId: string,
  itemIds: readonly string[],
  opts: QueueAutoCompsOpts = {}
): Promise<QueueAutoCompsResult> {
  try {
    const uniqueIds = Array.from(new Set(itemIds.filter(Boolean)));
    if (!userId || uniqueIds.length === 0) {
      return { queued: 0, skipped: 0, reason: "empty" };
    }

    const admin = supabaseAdmin();
    const { data: rows, error } = await admin
      .from("items")
      .select("id, brand, title, category, department, size, style_code, comps_at")
      .eq("user_id", userId)
      .in("id", uniqueIds);

    if (error) {
      console.warn("[flock/auto-comps] item lookup failed:", error.message);
      return { queued: 0, skipped: uniqueIds.length, reason: "error" };
    }

    const byId = new Map<string, AutoCompsCandidate>();
    for (const row of (rows ?? []) as AutoCompsCandidate[]) {
      if (row.id) byId.set(row.id, row);
    }

    const ordered = uniqueIds
      .map((id) => byId.get(id))
      .filter((item): item is AutoCompsCandidate => Boolean(item));

    if (ordered.length === 0) {
      return { queued: 0, skipped: uniqueIds.length, reason: "none_eligible" };
    }

    return queueAutoCompsForItems(userId, ordered, opts);
  } catch (err) {
    console.warn("[flock/auto-comps] item-id lookup unexpected error:", err);
    return { queued: 0, skipped: itemIds.length, reason: "error" };
  }
}
