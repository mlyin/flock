import { supabaseAdmin } from "@/lib/supabase/server";
import { CORS, json, unauthorized, verifyTokenDetailed } from "@/lib/exttoken";
import { CHANNELS, type Channel } from "@/lib/fees";
import { decryptToken, tokenEncryptionReady } from "@/lib/secrets";
import { generateTotpCode } from "@/lib/vault-server";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

/**
 * Blind-fill Vault broker endpoint for verified cloud browser nodes.
 *
 * Security invariants:
 *   1. Authenticated by node bearer token (`verifyTokenDetailed`) AND verified
 *      against an active `ready` row in `nodes`. Laptop extension installs get 403.
 *   2. Requires an active `running` `fill_jobs` or `node_tasks` row owned by the
 *      same user and targeting the requested `channel` — a node cannot dump all
 *      credentials arbitrarily.
 *   3. Returns `{ identifier, password, totpCode }` strictly in memory to the
 *      pixel worker so `worker.mjs` can type directly into the browser input via
 *      CDP `page.keyboard.type` without ever exposing the password to Gemini's
 *      prompt, chat history, or logs.
 */
export async function POST(request: Request) {
  const who = await verifyTokenDetailed(request.headers.get("authorization"));
  if (!who) return unauthorized();

  if (!tokenEncryptionReady()) {
    return json({ error: "Vault encryption is not configured." }, 503);
  }

  const body = (await request.json().catch(() => null)) as { channel?: string } | null;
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
    return json({ error: "Only a ready cloud browser node may request Vault blind-fill." }, 403);
  }

  // Scope check: require an active running job or task for this exact channel.
  const [{ data: runningJob }, { data: runningTask }] = await Promise.all([
    admin
      .from("fill_jobs")
      .select("id")
      .eq("user_id", who.userId)
      .eq("channel", channel)
      .eq("status", "running")
      .limit(1)
      .maybeSingle(),
    admin
      .from("node_tasks")
      .select("id")
      .eq("user_id", who.userId)
      .eq("channel", channel)
      .eq("status", "running")
      .limit(1)
      .maybeSingle(),
  ]);

  if (!runningJob && !runningTask) {
    return json({ error: "No active running job or sign-in task for this channel." }, 403);
  }

  const { data: cred } = await admin
    .from("vault_credentials")
    .select("login_identifier, password_enc, totp_secret_enc")
    .eq("user_id", who.userId)
    .eq("channel", channel)
    .maybeSingle();

  if (!cred || !cred.password_enc) {
    return json({ available: false }, 404);
  }

  try {
    const password = decryptToken(cred.password_enc as string);
    let totpCode: string | null = null;
    if (cred.totp_secret_enc) {
      const secret = decryptToken(cred.totp_secret_enc as string);
      totpCode = generateTotpCode(secret);
    }

    return new Response(
      JSON.stringify({
        available: true,
        identifier: cred.login_identifier as string,
        password,
        totpCode,
      }),
      {
        status: 200,
        headers: {
          ...CORS,
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      }
    );
  } catch {
    return json({ error: "Could not decrypt stored Vault credential." }, 500);
  }
}
