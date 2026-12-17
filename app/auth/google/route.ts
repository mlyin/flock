import { createHash, randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

export const dynamic = "force-dynamic";

const OAUTH_COOKIE = "flock_google_oauth";

/**
 * First-party Google OAuth start route (`https://www.sellonflock.com/auth/google`).
 *
 * Uses `https://www.sellonflock.com/auth/google/callback` as the Google
 * `redirect_uri` (instead of `*.supabase.co/auth/v1/callback`) so Google's
 * consent screen displays `sellonflock.com` instead of a raw Supabase hostname,
 * at $0 with no custom-domain add-on required.
 */
export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const requested = url.searchParams.get("next") ?? "/";
  const safeNext = requested.startsWith("/") && !requested.startsWith("//") ? requested : "/";
  const connectCalendar = url.searchParams.get("calendar") === "1";

  const clientId = (process.env.GOOGLE_OAUTH_CLIENT_ID ?? "").trim();
  const clientSecret = (process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? "").trim();

  if (!clientId || !clientSecret) {
    const login = new URL("/login", url.origin);
    login.searchParams.set("error", "Google sign-in is not configured on this server yet.");
    if (safeNext !== "/") login.searchParams.set("next", safeNext);
    return NextResponse.redirect(login, { headers: { "cache-control": "no-store" } });
  }

  const state = randomBytes(24).toString("base64url");
  const rawNonce = randomBytes(24).toString("hex");
  const hashedNonce = createHash("sha256").update(rawNonce, "utf8").digest("hex");

  // Match the exact origin that sets the CSRF state cookie (both www and apex
  // callbacks are registered in Google Cloud Console).
  const redirectUri = `${url.origin}/auth/google/callback`;

  const googleUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  googleUrl.searchParams.set("client_id", clientId);
  googleUrl.searchParams.set("redirect_uri", redirectUri);
  googleUrl.searchParams.set("response_type", "code");
  googleUrl.searchParams.set(
    "scope",
    connectCalendar
      ? "openid email profile https://www.googleapis.com/auth/calendar.events"
      : "openid email profile"
  );
  if (connectCalendar) {
    googleUrl.searchParams.set("access_type", "offline");
    googleUrl.searchParams.set("include_granted_scopes", "true");
    googleUrl.searchParams.set("prompt", "consent select_account");
  } else {
    googleUrl.searchParams.set("prompt", "select_account");
  }
  googleUrl.searchParams.set("state", state);
  googleUrl.searchParams.set("nonce", hashedNonce);

  const cookiePayload = Buffer.from(
    JSON.stringify({ state, rawNonce, next: safeNext, redirectUri, calendar: connectCalendar }),
    "utf8"
  ).toString("base64url");

  const response = NextResponse.redirect(googleUrl, {
    status: 302,
    headers: { "cache-control": "no-store" },
  });

  response.cookies.set(OAUTH_COOKIE, cookiePayload, {
    httpOnly: true,
    secure: url.protocol === "https:",
    sameSite: "lax",
    path: "/auth/google",
    maxAge: 600,
  });

  return response;
}
