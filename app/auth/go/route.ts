import { NextResponse, type NextRequest } from "next/server";
import { supabaseAdmin, supabaseServer } from "@/lib/supabase/server";
import { nodeTicketSigningSecret, verifyWebLoginTicket } from "@/lib/vault-server";

export const dynamic = "force-dynamic";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function requestOrigin(request: NextRequest): string {
  const url = new URL(request.url);
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  const proto = request.headers.get("x-forwarded-proto") ?? url.protocol.replace(/:$/, "");
  if (host) return `${proto}://${host}`;
  return url.origin;
}

function redirectToLogin(origin: string, message: string, next = "/") {
  const login = new URL("/login", origin);
  login.searchParams.set("error", message);
  if (next && next !== "/") login.searchParams.set("next", next);
  return NextResponse.redirect(login, {
    status: 303,
    headers: { "cache-control": "no-store" },
  });
}

/**
 * Preview-proof iMessage / SMS sign-in landing page.
 *
 * GET never mints or consumes a Supabase session token, so Apple iMessage
 * rich-link previews and email/SMS link scanners cannot burn the link.
 * A real browser auto-submits the POST form below (or taps the button).
 */
export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const origin = requestOrigin(request);
  const ticket = url.searchParams.get("t") ?? "";
  const secret = nodeTicketSigningSecret();

  if (!secret) {
    return redirectToLogin(origin, "Sign-in links are not configured on this server.");
  }

  const check = verifyWebLoginTicket(ticket, secret);
  if (!check.valid) {
    const msg =
      check.reason === "expired"
        ? "That sign-in link expired. Text Flock for a fresh link or sign in with a 6-digit text code below."
        : "That sign-in link isn't valid. Text Flock for a fresh link or sign in with a 6-digit text code below.";
    return redirectToLogin(origin, msg);
  }

  const label = check.next.startsWith("/vault")
    ? "Opening your Marketplace Vault…"
    : "Opening your Flock closet…";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="robots" content="noindex,nofollow" />
  <meta property="og:title" content="Flock — Open your closet" />
  <meta property="og:description" content="Tap to sign in securely to your Flock account." />
  <title>Flock — Signing in</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#FAFAF8;color:#111111;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;padding:24px}
    .card{width:100%;max-width:360px;background:#FFFFFF;border:1px solid #E6E6E0;border-radius:16px;padding:28px;text-align:center}
    h1{margin:0 0 8px;font-size:20px;font-weight:600;letter-spacing:-0.02em}
    p{margin:0 0 20px;font-size:14px;line-height:1.5;color:#5C5C57}
    button{width:100%;padding:12px 16px;border-radius:10px;border:1px solid #111111;background:#111111;color:#FFFFFF;font:inherit;font-size:15px;font-weight:550;cursor:pointer}
    button:hover{background:#272724}
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(label)}</h1>
    <p>One moment while we verify your secure sign-in.</p>
    <form id="flock-go" method="POST" action="/auth/go">
      <input type="hidden" name="t" value="${escapeHtml(ticket)}" />
      <button type="submit">Continue to Flock →</button>
    </form>
  </div>
  <script>document.getElementById("flock-go").submit();</script>
</body>
</html>`;

  return new NextResponse(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

/**
 * Exchange a verified web-login ticket for a real Supabase browser session.
 */
export async function POST(request: NextRequest) {
  const origin = requestOrigin(request);
  const secret = nodeTicketSigningSecret();
  if (!secret) {
    return redirectToLogin(origin, "Sign-in links are not configured on this server.");
  }

  let ticket = "";
  const ct = request.headers.get("content-type") ?? "";
  if (ct.includes("application/json")) {
    const body = (await request.json().catch(() => ({}))) as { t?: string };
    ticket = typeof body.t === "string" ? body.t : "";
  } else {
    const form = await request.formData().catch(() => null);
    const val = form?.get("t");
    ticket = typeof val === "string" ? val : "";
  }

  const check = verifyWebLoginTicket(ticket, secret);
  if (!check.valid) {
    const msg =
      check.reason === "expired"
        ? "That sign-in link expired. Sign in with a 6-digit text code or ask Flock for a fresh link."
        : "That sign-in link isn't valid. Sign in with a 6-digit text code or ask Flock for a fresh link.";
    return redirectToLogin(origin, msg);
  }

  const admin = supabaseAdmin();
  const { data: userRes, error: userErr } = await admin.auth.admin.getUserById(check.userId);
  const email = userRes?.user?.email;
  if (userErr || !email) {
    return redirectToLogin(origin, "Could not find your Flock account.", check.next);
  }

  const { data: linkData, error: linkErr } = await admin.auth.admin.generateLink({
    type: "magiclink",
    email,
  });
  const tokenHash = linkData?.properties?.hashed_token;
  if (linkErr || !tokenHash) {
    return redirectToLogin(
      origin,
      linkErr?.message ?? "Could not create a sign-in session. Try again.",
      check.next
    );
  }

  const supabase = await supabaseServer();
  const { error: verifyErr } = await supabase.auth.verifyOtp({
    token_hash: tokenHash,
    type: "magiclink",
  });
  if (verifyErr) {
    return redirectToLogin(origin, verifyErr.message, check.next);
  }

  return NextResponse.redirect(new URL(check.next, origin), {
    status: 303,
    headers: { "cache-control": "no-store" },
  });
}
