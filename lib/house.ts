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
 * Strict single-tenant scope: shared Flock House accounts are disabled, so
 * every bearer caller may act ONLY on their own `callerUserId`.
 */
export async function callerScopeUserIds(callerUserId: string): Promise<string[]> {
  return [callerUserId];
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
 * Shared Flock House selling is disabled — every seller strictly uses their
 * own dedicated cloud browser and marketplace accounts.
 */
export async function houseSellingForUser(_userId: string): Promise<HouseSellingState> {
  return {
    enabled: false,
    hasReadyHouseNode: false,
    canOptIn: false,
    connectedHouseChannels: [],
  };
}
