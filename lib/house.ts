import { CHANNELS, type Channel } from "./fees";
import { supabaseAdmin } from "./supabase/server";

/**
 * Managed House Selling: a seller opts into having their listings filled by
 * the shared house browser node (FLOCK_HOUSE_USER_ID / nodes.is_house)
 * instead of creating their own marketplace accounts, so they never hit
 * signup CAPTCHAs or OTPs.
 *
 * Design decision (mirrors the SMS house flow's INTENT, not its row placement):
 *   * items, listings and fill_jobs stay under the seller's OWN user_id, so
 *     tenant isolation, the seller's own closet, and the sales/fees
 *     net-proceeds math keep working unchanged. Re-homing rows under the house
 *     user (what the SMS path does) is deliberately NOT used for the web: a
 *     web seller's dashboard is scoped by auth.uid(), so house-owned rows
 *     would either be invisible to them or visible to every other house seller.
 *   * The house node is granted a narrow, opt-in cross-claim (claim_fill_jobs
 *     in 0049) of only those users' fill_jobs.
 *   * Seller attribution for payout/reconciliation is profiles.seller_contact.
 *
 * Only import from here in server contexts (route handlers and "use server"
 * actions) — it reads process.env and talks to Supabase as the service role.
 */

/**
 * Find the Flock user_id owning the house account / house browser node.
 *
 * Kept in sync with the SMS path: same FLOCK_HOUSE_USER_ID -> nodes.is_house
 * -> single-ready-node fallback resolution. `lib/sms-server.ts` re-imports
 * this instead of defining its own copy.
 */
export async function resolveHouseUserId(): Promise<string | null> {
  const envId = (process.env.FLOCK_HOUSE_USER_ID ?? "").trim();
  if (envId) return envId;

  const admin = supabaseAdmin();
  const { data: houseNode } = await admin
    .from("nodes")
    .select("user_id")
    .eq("is_house", true)
    .in("status", ["ready", "paused", "provisioning"])
    .limit(1)
    .maybeSingle();

  if (houseNode?.user_id) return houseNode.user_id as string;

  // Fallback for single-owner dogfooding before is_house is flipped: if there
  // is exactly one ready node in the deployment, use its owner.
  const { data: single } = await admin
    .from("nodes")
    .select("user_id")
    .eq("status", "ready")
    .limit(2);
  if (single && single.length === 1) return single[0].user_id as string;

  return null;
}

/**
 * The set of user_ids a bearer caller may act on. For every node but the house
 * node's owner this is just the caller themself. The house node's owner may
 * also act on users who opted into Managed House Selling — exactly the users
 * claim_fill_jobs hands their jobs to.
 *
 * Degrades to `[callerUserId]` before 0049 has run (profiles.house_selling
 * won't exist yet), so pre-migration deployments behave exactly as before.
 */
export async function callerScopeUserIds(callerUserId: string): Promise<string[]> {
  const houseId = await resolveHouseUserId();
  if (!houseId || houseId !== callerUserId) return [callerUserId];

  const admin = supabaseAdmin();
  let houseUsers: Array<{ id: string }> = [];
  try {
    const { data } = await admin
      .from("profiles")
      .select("id")
      .eq("house_selling", true);
    houseUsers = (data ?? []) as Array<{ id: string }>;
  } catch {
    // profiles.house_selling does not exist until 0049 is applied.
    houseUsers = [];
  }

  const ids = [callerUserId];
  for (const row of houseUsers) {
    if (row.id && !ids.includes(row.id)) ids.push(row.id);
  }
  return ids;
}

export type HouseSellingState = {
  enabled: boolean;
  hasReadyHouseNode: boolean;
  /** Whether a ready house node exists owned by someone other than this user. */
  canOptIn: boolean;
  /** Connected marketplace channels on the shared house account (non-secret metadata). */
  connectedHouseChannels: Channel[];
};

/**
 * Whether `userId` is opted into Managed House Selling and the shared house
 * node is currently able to take their fills. Used by `queueFills`, `/`,
 * `/add`, and `/items/[id]` so house-opted sellers get the full zero-signup
 * listing experience without needing their own browser container.
 */
export async function houseSellingForUser(userId: string): Promise<HouseSellingState> {
  const admin = supabaseAdmin();
  let enabled = false;
  try {
    const { data } = await admin
      .from("profiles")
      .select("house_selling")
      .eq("id", userId)
      .maybeSingle();
    enabled = Boolean(data?.house_selling);
  } catch {
    // Pre-0049: no house_selling column.
    enabled = false;
  }

  const houseId = await resolveHouseUserId();
  if (!houseId) {
    return {
      enabled,
      hasReadyHouseNode: false,
      canOptIn: false,
      connectedHouseChannels: [],
    };
  }

  const isHouseOwner = houseId === userId;

  const { data: node } = await admin
    .from("nodes")
    .select("id, status, token_id, extension_tokens ( revoked_at )")
    .eq("user_id", houseId)
    .eq("is_house", true)
    .in("status", ["ready", "paused"])
    .maybeSingle();

  const houseNode = node as unknown as {
    id: string;
    status: string;
    token_id: string | null;
    extension_tokens: { revoked_at: string | null } | null;
  } | null;

  const hasReadyHouseNode = Boolean(
    houseNode &&
      houseNode.status === "ready" &&
      houseNode.token_id &&
      !houseNode.extension_tokens?.revoked_at
  );

  const canOptIn = !isHouseOwner && !enabled && hasReadyHouseNode;

  if (!enabled && !canOptIn) {
    return {
      enabled: false,
      hasReadyHouseNode: false,
      canOptIn: false,
      connectedHouseChannels: [],
    };
  }

  // Strictly non-secret channel metadata from the house owner's connected sessions.
  const { data: houseVault } = await admin
    .from("vault_credentials")
    .select("channel")
    .eq("user_id", houseId)
    .eq("session_status", "connected");

  const connectedHouseChannels = (houseVault ?? [])
    .map((r) => r.channel as Channel)
    .filter((ch): ch is Channel => CHANNELS.includes(ch));

  return {
    enabled,
    hasReadyHouseNode: enabled ? hasReadyHouseNode : false,
    canOptIn,
    connectedHouseChannels,
  };
}
