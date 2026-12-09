"use client";

import { useState, type FormEvent } from "react";
import { supabaseBrowser } from "@/lib/supabase/client";

/**
 * Browser sign-in for sellonflock.com:
 *   - Primary: Email Magic Link (works out-of-the-box on Supabase, $0, zero OAuth setup)
 *   - Optional OAuth providers gated on NEXT_PUBLIC_GOOGLE_SIGNIN / NEXT_PUBLIC_APPLE_SIGNIN
 *     so we never show a button that fails with "Unsupported provider".
 */
export default function SignIn({ next }: { next: string }) {
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState<"email" | "google" | "apple" | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const googleReady = process.env.NEXT_PUBLIC_GOOGLE_SIGNIN === "on";
  const appleReady = process.env.NEXT_PUBLIC_APPLE_SIGNIN === "on";

  async function sendMagicLink(event: FormEvent) {
    event.preventDefault();
    const cleaned = email.trim().toLowerCase();
    if (!cleaned || !cleaned.includes("@")) {
      setError("Enter a valid email address.");
      return;
    }

    setPending("email");
    setError(null);
    setSentTo(null);

    const { error: otpError } = await supabaseBrowser().auth.signInWithOtp({
      email: cleaned,
      options: {
        emailRedirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}`,
      },
    });

    setPending(null);
    if (otpError) {
      setError(otpError.message);
      return;
    }
    setSentTo(cleaned);
  }

  async function signInOAuth(provider: "google" | "apple") {
    setPending(provider);
    setError(null);

    const { error: oauthErr } = await supabaseBrowser().auth.signInWithOAuth({
      provider,
      options: {
        redirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}`,
      },
    });

    if (oauthErr) {
      setError(oauthErr.message);
      setPending(null);
    }
  }

  return (
    <div className="signin-stack">
      {sentTo ? (
        <div className="signin-sent">
          <strong>Check your inbox</strong>
          <p>
            We emailed a 1-click sign-in link to <code>{sentTo}</code>. Open it on this device
            to enter your Flock closet.
          </p>
          <button
            type="button"
            className="button button-quiet"
            onClick={() => {
              setSentTo(null);
              setEmail("");
            }}
          >
            Use a different email
          </button>
        </div>
      ) : (
        <form onSubmit={sendMagicLink} className="signin-form">
          <label htmlFor="flock-login-email" className="sr-only">
            Email address
          </label>
          <input
            id="flock-login-email"
            type="email"
            inputMode="email"
            autoComplete="email"
            required
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={pending !== null}
            className="signin-input"
          />
          <button type="submit" className="button signin-submit" disabled={pending !== null}>
            {pending === "email" ? "Sending sign-in link…" : "Email me a sign-in link"}
          </button>
        </form>
      )}

      {(googleReady || appleReady) && (
        <div className="signin-divider">
          <span>or</span>
        </div>
      )}

      {googleReady && (
        <button
          type="button"
          className="google"
          onClick={() => signInOAuth("google")}
          disabled={pending !== null}
        >
          <svg viewBox="0 0 18 18" width="17" height="17" aria-hidden="true">
            <path
              fill="#4285F4"
              d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62Z"
            />
            <path
              fill="#34A853"
              d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18Z"
            />
            <path
              fill="#FBBC05"
              d="M3.97 10.72a5.4 5.4 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.01-2.33Z"
            />
            <path
              fill="#EA4335"
              d="M9 3.58c1.32 0 2.5.46 3.44 1.35l2.58-2.58C13.46.9 11.43 0 9 0A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58Z"
            />
          </svg>
          {pending === "google" ? "Redirecting to Google…" : "Continue with Google"}
        </button>
      )}

      {appleReady && (
        <button
          type="button"
          className="applebtn"
          onClick={() => signInOAuth("apple")}
          disabled={pending !== null}
        >
          <svg viewBox="0 0 384 512" width="16" height="16" aria-hidden="true" fill="currentColor">
            <path d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z" />
          </svg>
          {pending === "apple" ? "Redirecting to Apple…" : "Continue with Apple"}
        </button>
      )}

      {error && (
        <div className="notice notice-bad">
          <strong>Couldn&apos;t start sign-in</strong>
          <p>{error}</p>
        </div>
      )}
    </div>
  );
}
