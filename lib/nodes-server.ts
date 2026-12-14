import { randomBytes } from "node:crypto";
import { issueTokenForUserAdmin } from "./exttoken";
import { encryptToken, tokenEncryptionReady } from "./secrets";
import { supabaseAdmin } from "./supabase/server";

/**
 * Server-only plumbing for browser nodes: the provisioner on the node host,
 * and the two writes that more than one caller needs. Not a "use server"
 * file on purpose — nothing here may be reachable from a browser as an
 * action; app/node-actions.ts is the seller-facing surface and does the
 * session checks before calling in.
 */

export function provisionerConfigured(): boolean {
  return Boolean(process.env.NODE_PROVISION_URL && process.env.NODE_PROVISION_SECRET);
}

/** Default residential/ISP proxy endpoint for newly provisioned browser nodes. */
export function defaultNodeProxy(): string | null {
  const raw = (process.env.FLOCK_DEFAULT_NODE_PROXY ?? "").trim();
  return raw || null;
}

/** Default IANA timezone for newly provisioned browser nodes. */
export function defaultNodeTz(): string {
  const raw = (process.env.FLOCK_DEFAULT_NODE_TZ ?? "").trim();
  return raw || "America/New_York";
}

function provisioner(path: string, init: RequestInit & { timeoutMs?: number } = {}) {
  const base = process.env.NODE_PROVISION_URL!.replace(/\/$/, "");
  const { timeoutMs = 30_000, ...rest } = init;
  return fetch(`${base}${path}`, {
    ...rest,
    headers: {
      ...(rest.headers ?? {}),
      authorization: `Bearer ${process.env.NODE_PROVISION_SECRET}`,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export type Provisioned = { url: string; host: string; port: number; password: string };

/** Ask the host for a container. Throws with a message a seller can read. */
export async function provisionNode(input: {
  slug: string;
  tz: string;
  proxy: string | null;
  token: string;
  apiBase: string;
}): Promise<Provisioned> {
  const response = await provisioner("/provision", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    timeoutMs: 120_000,
  });
  if (!response.ok) {
    throw new Error(`the node host answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  const body = (await response.json()) as Partial<Record<keyof Provisioned, unknown>>;
  const url = typeof body.url === "string" ? body.url : null;
  const host = typeof body.host === "string" ? body.host : null;
  const port = typeof body.port === "number" ? body.port : null;
  const password = typeof body.password === "string" ? body.password : null;
  if (!url || !url.startsWith("https://") || !host || port === null || !password) {
    throw new Error("the node host answered, but not with a browser (see ops/nodes/provisioner.py)");
  }
  return { url, host, port, password };
}

/**
 * Stop and remove a container. Best-effort by design: the caller decides
 * whether a failure here blocks what it was doing. Returns the error text,
 * or null on success.
 */
export async function retireNodeContainer(slug: string): Promise<string | null> {
  if (!provisionerConfigured()) return "browsers aren't configured on this deployment";
  try {
    const response = await provisioner(`/nodes/${encodeURIComponent(slug)}`, { method: "DELETE" });
    if (!response.ok) return `the node host answered ${response.status}`;
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function revokeTokenById(userId: string, tokenId: string): Promise<void> {
  await supabaseAdmin()
    .from("extension_tokens")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", tokenId)
    .eq("user_id", userId);
}

export type EnsureCloudNodeResult = {
  ready: boolean;
  nodeId?: string;
  slug?: string;
  provisionedNow?: boolean;
  reason?: string;
};

/**
 * Ensure `userId` has a live, ready cloud browser node before queueing
 * `create_account` or `sign_in` tasks.
 *
 * - If the seller already has a ready, non-revoked node, returns immediately.
 * - If paused or still provisioning, does not mint a duplicate container.
 * - If missing (or previous node is dead/revoked) and the seller's plan is
 *   eligible (`beta = true` or paid tier beyond `lamb`), provisions a fresh
 *   container using `FLOCK_DEFAULT_NODE_PROXY` so queued tasks actually run
 *   instead of hanging on "Checking..." forever.
 * - Every admin query and write is explicitly scoped to `userId`.
 */
export async function ensureCloudNodeForUser(userId: string): Promise<EnsureCloudNodeResult> {
  if (!userId) return { ready: false, reason: "Missing user id." };

  const admin = supabaseAdmin();
  const { data: existing } = await admin
    .from("nodes")
    .select("id, slug, status, token_id, extension_tokens ( revoked_at )")
    .eq("user_id", userId)
    .maybeSingle();

  const existingRow = existing as unknown as {
    id: string;
    slug: string;
    status: string;
    token_id: string | null;
    extension_tokens: { revoked_at: string | null } | null;
  } | null;

  const hasValidToken = Boolean(
    existingRow?.token_id && !existingRow.extension_tokens?.revoked_at
  );

  if (existingRow && hasValidToken) {
    if (existingRow.status === "ready") {
      return {
        ready: true,
        nodeId: existingRow.id,
        slug: existingRow.slug,
        provisionedNow: false,
      };
    }
    if (existingRow.status === "paused") {
      return {
        ready: false,
        nodeId: existingRow.id,
        slug: existingRow.slug,
        reason: "Your cloud browser is paused — resume it in Settings.",
      };
    }
    if (existingRow.status === "provisioning") {
      return {
        ready: false,
        nodeId: existingRow.id,
        slug: existingRow.slug,
        reason: "Your cloud browser is still starting up — retry in a moment.",
      };
    }
  }

  if (!provisionerConfigured()) {
    return {
      ready: false,
      reason: "Cloud browsers aren't switched on for this deployment yet — use Flock's house accounts instead.",
    };
  }
  if (!tokenEncryptionReady()) {
    return {
      ready: false,
      reason: "CHANNEL_TOKEN_KEY isn't configured on this deployment yet.",
    };
  }

  const { data: profile } = await admin
    .from("profiles")
    .select("plan, beta")
    .eq("id", userId)
    .maybeSingle();

  const planId = (profile?.plan as string | null) ?? "lamb";
  const isBeta = Boolean(profile?.beta);
  if (planId === "lamb" && !isBeta) {
    return {
      ready: false,
      reason:
        "A dedicated cloud browser comes with Hogget and Mutton — or use Flock's house accounts with zero signup.",
    };
  }

  if (existingRow) {
    await retireNodeContainer(existingRow.slug);
    if (existingRow.token_id) await revokeTokenById(userId, existingRow.token_id);
  }

  const slug = `n${randomBytes(4).toString("hex")}`;
  const apiBase = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com").replace(
    /\/$/,
    ""
  );
  const proxy = defaultNodeProxy();
  const tz = defaultNodeTz();

  let tokenId: string;
  let token: string;
  try {
    const minted = await issueTokenForUserAdmin(userId, "Flock browser node");
    token = minted.token;
    tokenId = minted.id;
  } catch (err) {
    return {
      ready: false,
      reason: err instanceof Error ? err.message : "Couldn't create a pairing code.",
    };
  }

  let provisioned: Provisioned;
  try {
    provisioned = await provisionNode({ slug, tz, proxy, token, apiBase });
  } catch (err) {
    await revokeTokenById(userId, tokenId);
    await retireNodeContainer(slug);
    return {
      ready: false,
      reason: `Couldn't start your cloud browser: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const row = {
    user_id: userId,
    host: provisioned.host,
    slug,
    url: provisioned.url,
    port: provisioned.port,
    proxy,
    password_enc: encryptToken(provisioned.password),
    token_id: tokenId,
    status: "ready",
    error: null,
  };

  const { data: saved, error } = existingRow
    ? await admin
        .from("nodes")
        .update(row)
        .eq("id", existingRow.id)
        .eq("user_id", userId)
        .select("id")
        .single()
    : await admin.from("nodes").insert(row).select("id").single();

  if (error || !saved) {
    await retireNodeContainer(slug);
    await revokeTokenById(userId, tokenId);
    return {
      ready: false,
      reason: error?.message ?? "Couldn't save your new cloud browser.",
    };
  }

  return {
    ready: true,
    nodeId: saved.id as string,
    slug,
    provisionedNow: true,
  };
}

/**
 * Close every open job for a listing.
 *
 * `published` is the marketplace's word (posted route) or the seller's own
 * (markListed / markListedWithUrl, which carry a URL they pasted). Both are
 * the listing going live; neither is a node saying it pressed a button.
 * `failed` is included: a slow auto-submit that timed out on the node and
 * then landed is a published listing, not a failed fill.
 *
 * Runs under the service role because 0038 grants the session no UPDATE on
 * fill_jobs; scoped by user_id by hand, like every admin write.
 */
export async function closeOpenJobsForListing(
  userId: string,
  listingId: string,
  to: "published" | "cancelled"
): Promise<void> {
  await supabaseAdmin()
    .from("fill_jobs")
    .update({ status: to, finished_at: new Date().toISOString() })
    .eq("listing_id", listingId)
    .eq("user_id", userId)
    .in("status", ["queued", "running", "filled", "needs_seller", "failed"]);
}

/**
 * Shut a seller's node down for good: the container, the pairing token, and
 * the row's status. Used before account deletion, where the cascade would
 * otherwise delete the row and leave a container holding their marketplace
 * sessions running on the host.
 */
export async function retireNodeForUser(userId: string): Promise<{ ok: boolean; error?: string }> {
  const admin = supabaseAdmin();
  const { data: node } = await admin
    .from("nodes")
    .select("id, slug, status, token_id")
    .eq("user_id", userId)
    .maybeSingle();
  if (!node || node.status === "retired") return { ok: true };

  const failure = await retireNodeContainer(node.slug as string);
  if (failure) return { ok: false, error: failure };

  if (node.token_id) await revokeTokenById(userId, node.token_id as string);
  await admin
    .from("nodes")
    .update({ status: "retired" })
    .eq("id", node.id)
    .eq("user_id", userId);
  return { ok: true };
}
