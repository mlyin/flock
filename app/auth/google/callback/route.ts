import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import {
  saveGoogleCalendarConnection,
  syncUnsyncedPickupsForUser,
} from "@/lib/google-calendar";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const OAUTH_COOKIE = "flock_google_oauth";

type OAuthStateCookie = {
  state?: string;
  rawNonce?: string;
  next?: string;
  redirectUri?: string;
  calendar?: boolean;
};

function equalStrings(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * First-party Google OAuth callback (`https://www.sellonflock.com/auth/google/callback`).
 *
 * Verifies CSRF `state`, exchanges the authorization `code` with Google for an
 * OIDC `id_token`, and passes `id_token` + `rawNonce` into Supabase's
 * `signInWithIdToken` to establish the verified Flock session cookie.
 */
export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const rawCookie = request.cookies.get(OAUTH_COOKIE)?.value ?? "";

  let parsed: OAuthStateCookie = {};
  if (rawCookie) {
    try {
      parsed = JSON.parse(Buffer.from(rawCookie, "base64url").toString("utf8")) as OAuthStateCookie;
    } catch {
      parsed = {};
    }
  }

  const safeNext =
    typeof parsed.next === "string" && parsed.next.startsWith("/") && !parsed.next.startsWith("//")
      ? parsed.next
      : "/";

  const fail = (message: string) => {
    const login = new URL("/login", url.origin);
    login.searchParams.set("error", message);
    if (safeNext !== "/") login.searchParams.set("next", safeNext);
    const res = NextResponse.redirect(login, { headers: { "cache-control": "no-store" } });
    res.cookies.delete({ name: OAUTH_COOKIE, path: "/auth/google" });
    return res;
  };

  const oauthError = url.searchParams.get("error_description") ?? url.searchParams.get("error");
  if (oauthError) {
    return fail(
      oauthError === "access_denied"
        ? "Google sign-in was cancelled."
        : `Google sign-in failed: ${oauthError}`
    );
  }

  const code = url.searchParams.get("code") ?? "";
  const state = url.searchParams.get("state") ?? "";

  if (!code || !state || !parsed.state || !parsed.rawNonce || !equalStrings(state, parsed.state)) {
    return fail("Your Google sign-in session expired or didn't match. Please try again.");
  }

  const clientId = (process.env.GOOGLE_OAUTH_CLIENT_ID ?? "").trim();
  const clientSecret = (process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? "").trim();
  if (!clientId || !clientSecret) {
    return fail("Google sign-in is not configured on this server.");
  }

  const redirectUri = parsed.redirectUri || `${url.origin}/auth/google/callback`;

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }).toString(),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);

  if (!tokenRes || !tokenRes.ok) {
    const errBody = tokenRes ? await tokenRes.text().catch(() => "") : "network error";
    console.error("[flock/auth/google] token exchange failed:", errBody.slice(0, 300));
    return fail("Google sign-in couldn't be verified. Please try again.");
  }

  const tokenJson = (await tokenRes.json().catch(() => ({}))) as {
    id_token?: string;
    refresh_token?: string;
  };
  if (!tokenJson.id_token) {
    return fail("Google didn't return an identity token. Please try again.");
  }

  const supabase = await supabaseServer();
  const targetUrl = new URL(safeNext, url.origin);

  // When connecting Google Calendar from an already signed-in Flock session,
  // attach the chosen Google account (even if it uses a different Gmail like
  // stochasticmatt@gmail.com) to the CURRENT Flock user without switching accounts.
  if (parsed.calendar) {
    const { data: currentAuth } = await supabase.auth.getUser();
    let targetUserId = currentAuth?.user?.id ?? null;
    let calendarEmail: string | null = null;
    try {
      const jwtPart = tokenJson.id_token.split(".")[1];
      if (jwtPart) {
        const claims = JSON.parse(Buffer.from(jwtPart, "base64url").toString("utf8")) as {
          email?: string;
        };
        if (typeof claims.email === "string" && claims.email.trim()) {
          calendarEmail = claims.email.trim().toLowerCase();
        }
      }
    } catch {
      // fall back to signed-in email below
    }

    if (!targetUserId) {
      const { data: signedIn, error: signInErr } = await supabase.auth.signInWithIdToken({
        provider: "google",
        token: tokenJson.id_token,
        nonce: parsed.rawNonce,
      });
      if (signInErr) return fail(signInErr.message);
      targetUserId = signedIn?.user?.id ?? null;
      if (!calendarEmail) calendarEmail = signedIn?.user?.email ?? null;
    }

    if (targetUserId) {
      if (tokenJson.refresh_token) {
        const saved = await saveGoogleCalendarConnection({
          userId: targetUserId,
          email: calendarEmail ?? currentAuth?.user?.email ?? null,
          refreshToken: tokenJson.refresh_token,
        });
        if (saved.ok) {
          await syncUnsyncedPickupsForUser(targetUserId).catch(() => 0);
          targetUrl.searchParams.set("calendar", "connected");
        } else {
          targetUrl.searchParams.set("calendar", "error");
        }
      } else {
        targetUrl.searchParams.set("calendar", "no_refresh_token");
      }
    }
  } else {
    const { error: signInErr } = await supabase.auth.signInWithIdToken({
      provider: "google",
      token: tokenJson.id_token,
      nonce: parsed.rawNonce,
    });
    if (signInErr) {
      return fail(signInErr.message);
    }
  }

  const okRes = NextResponse.redirect(targetUrl, {
    status: 302,
    headers: { "cache-control": "no-store" },
  });
  okRes.cookies.delete({ name: OAUTH_COOKIE, path: "/auth/google" });
  return okRes;
}
