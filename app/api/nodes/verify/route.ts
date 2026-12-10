import { NextResponse, type NextRequest } from "next/server";
import { decryptToken, tokenEncryptionReady } from "@/lib/secrets";
import { supabaseAdmin } from "@/lib/supabase/server";
import { extractNodeSlugFromPath } from "@/lib/vault";
import {
  nodeTicketSigningSecret,
  signNodeLaunchTicket,
  verifyNodeLaunchTicket,
} from "@/lib/vault-server";

export const dynamic = "force-dynamic";

const COOKIE_NAME = "flock_node_session";

function parseCookieHeader(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

/**
 * Caddy `forward_auth` verifier for `nodes.sellonflock.com/n/<slug>/*`.
 *
 * Eliminates the raw HTTP Basic Auth popup in the browser while keeping
 * Selkies password-protected behind Caddy:
 *   1. Reads `X-Forwarded-Uri` (set automatically by Caddy `forward_auth`).
 *   2. Validates either `?flock_ticket=<hmac>` (from `/api/nodes/launch`) OR the
 *      `flock_node_session` HttpOnly cookie previously set on `nodes.sellonflock.com`.
 *   3. Confirms the verified user owns the active node `<slug>`, decrypts
 *      `nodes.password_enc` server-side, and returns `X-Flock-Node-Auth: Basic ...`
 *      so Caddy copies it into Selkies' upstream `Authorization` header.
 */
export async function GET(request: NextRequest) {
  const secret = nodeTicketSigningSecret();
  if (!secret || !tokenEncryptionReady()) {
    return NextResponse.json({ error: "Node auth verifier not configured." }, { status: 503 });
  }

  const forwardedUri =
    request.headers.get("x-forwarded-uri") ??
    request.nextUrl.searchParams.get("uri") ??
    "";

  let parsedUri: URL;
  try {
    parsedUri = new URL(forwardedUri, "https://nodes.sellonflock.com");
  } catch {
    return new NextResponse("Invalid forwarded URI", { status: 400 });
  }

  const slug = extractNodeSlugFromPath(parsedUri.pathname);
  if (!slug) {
    return new NextResponse("Unknown node path", { status: 403 });
  }

  const queryTicket = parsedUri.searchParams.get("flock_ticket");
  const cookieTicket = parseCookieHeader(request.headers.get("cookie"), COOKIE_NAME);

  const check =
    (queryTicket ? verifyNodeLaunchTicket(queryTicket, slug, secret) : null) ??
    verifyNodeLaunchTicket(cookieTicket, slug, secret);

  const verified = check.valid
    ? check
    : cookieTicket && queryTicket
      ? verifyNodeLaunchTicket(cookieTicket, slug, secret)
      : check;

  if (!verified.valid) {
    const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com").replace(/\/$/, "");
    return NextResponse.redirect(`${siteUrl}/api/nodes/launch`, {
      status: 302,
      headers: { "cache-control": "no-store" },
    });
  }

  const admin = supabaseAdmin();
  const { data: node } = await admin
    .from("nodes")
    .select("slug, password_enc, status")
    .eq("slug", slug)
    .eq("user_id", verified.userId)
    .in("status", ["ready", "paused"])
    .maybeSingle();

  if (!node?.password_enc) {
    return new NextResponse("Node not active for this account", { status: 403 });
  }

  // Exchange a one-time URL ticket for a 12-hour scoped HttpOnly cookie on the
  // node host via a 302 redirect. Caddy's `forward_auth` only forwards
  // `Set-Cookie` to the browser on non-2xx responses; redirecting to the clean
  // relative path also removes `flock_ticket` from browser history/referrers.
  if (queryTicket) {
    const cleanParams = new URLSearchParams(parsedUri.searchParams);
    cleanParams.delete("flock_ticket");
    const qs = cleanParams.toString();
    const cleanLocation = `${parsedUri.pathname}${qs ? `?${qs}` : ""}`;
    const sessionToken = signNodeLaunchTicket({
      slug,
      userId: verified.userId,
      secret,
      ttlSeconds: 43_200,
    });
    return new NextResponse(null, {
      status: 302,
      headers: {
        location: cleanLocation,
        "cache-control": "no-store",
        "set-cookie": `${COOKIE_NAME}=${encodeURIComponent(sessionToken)}; Path=/n/${slug}/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200`,
      },
    });
  }

  let password: string;
  try {
    password = decryptToken(node.password_enc as string);
  } catch {
    return new NextResponse("Node credential unreadable", { status: 500 });
  }

  const basicHeader = `Basic ${Buffer.from(`${slug}:${password}`, "utf8").toString("base64")}`;
  return new NextResponse(null, {
    status: 200,
    headers: {
      "cache-control": "no-store",
      "x-flock-node-auth": basicHeader,
    },
  });
}
