import type { EmailOtpType } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";

/**
 * Auth callback for:
 *   1. PKCE OAuth / Email Magic Link (`?code=...`)
 *   2. Direct first-party Magic Link from iMessage `WEB` (`?token_hash=...&type=magiclink`)
 *
 * Trades the one-time token for a verified Supabase session cookie and
 * forwards to a same-origin path.
 */
export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const tokenHash = url.searchParams.get("token_hash");
  const type = (url.searchParams.get("type") ?? "magiclink") as EmailOtpType;

  // Only ever redirect to a path on this origin — never allow open redirects.
  const requested = url.searchParams.get("next") ?? "/";
  const next = requested.startsWith("/") && !requested.startsWith("//") ? requested : "/";

  const fail = (message: string) => {
    const login = new URL("/login", url.origin);
    login.searchParams.set("error", message);
    return NextResponse.redirect(login);
  };

  const oauthError = url.searchParams.get("error_description") ?? url.searchParams.get("error");
  if (oauthError) return fail(oauthError);

  const supabase = await supabaseServer();

  if (tokenHash) {
    const { error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type });
    if (error) return fail(error.message);
    return NextResponse.redirect(new URL(next, url.origin));
  }

  if (code) {
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (error) return fail(error.message);
    return NextResponse.redirect(new URL(next, url.origin));
  }

  return fail("That sign-in link was missing a verification token. Request a fresh link and try again.");
}
