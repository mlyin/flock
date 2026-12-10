"use client";

import { useState, type FormEvent } from "react";
import { supabaseBrowser } from "@/lib/supabase/client";

type AuthTab = "sms" | "password" | "email-link";
type PasswordMode = "signin" | "signup";

/**
 * Browser sign-in for sellonflock.com:
 *   1. Continue with Google (top CTA when enabled in Supabase — signs in or registers in 1 click)
 *   2. Text code: 6-digit one-time code texted via iMessage/SMS
 *   3. Email & password: sign in OR create account (Chrome / iCloud Keychain friendly)
 *   4. Email magic link fallback (works for any Gmail/email with zero password)
 */
export default function SignIn({ next }: { next: string }) {
  const safeNext = next.startsWith("/") && !next.startsWith("//") ? next : "/";

  const [tab, setTab] = useState<AuthTab>("sms");
  const [passwordMode, setPasswordMode] = useState<PasswordMode>("signin");

  // SMS OTP state
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [maskedPhone, setMaskedPhone] = useState<string | null>(null);

  // Email / password state
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [emailSentNotice, setEmailSentNotice] = useState<{
    title: string;
    email: string;
    detail: string;
  } | null>(null);

  const [pending, setPending] = useState<
    "sms-send" | "sms-verify" | "password" | "email-link" | "google" | "apple" | null
  >(null);
  const [error, setError] = useState<string | null>(null);

  const googleReady = process.env.NEXT_PUBLIC_GOOGLE_SIGNIN === "on";
  const appleReady = process.env.NEXT_PUBLIC_APPLE_SIGNIN === "on";

  function switchTab(nextTab: AuthTab) {
    setTab(nextTab);
    setError(null);
    setEmailSentNotice(null);
  }

  async function requestSmsCode(event: FormEvent) {
    event.preventDefault();
    const cleaned = phone.trim();
    if (!cleaned) {
      setError("Enter your phone number.");
      return;
    }

    setPending("sms-send");
    setError(null);

    try {
      const res = await fetch("/api/auth/phone-otp/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ phone: cleaned }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        maskedPhone?: string;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setError(data.error ?? "Couldn't send a verification code. Try again.");
        setPending(null);
        return;
      }
      setMaskedPhone(data.maskedPhone ?? cleaned);
      setCode("");
    } catch {
      setError("Network error while sending code. Please try again.");
    } finally {
      setPending(null);
    }
  }

  async function verifySmsCode(event: FormEvent) {
    event.preventDefault();
    const digits = code.replace(/\D/g, "");
    if (digits.length !== 6) {
      setError("Enter the 6-digit code we texted you.");
      return;
    }

    setPending("sms-verify");
    setError(null);

    try {
      const res = await fetch("/api/auth/phone-otp/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ phone: phone.trim(), code: digits, next: safeNext }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        redirectTo?: string;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setError(data.error ?? "Invalid or expired code.");
        setPending(null);
        return;
      }
      window.location.assign(data.redirectTo ?? safeNext);
    } catch {
      setError("Network error while verifying code. Please try again.");
      setPending(null);
    }
  }

  async function submitPasswordForm(event: FormEvent) {
    event.preventDefault();
    const cleaned = email.trim().toLowerCase();
    if (!cleaned || !cleaned.includes("@")) {
      setError("Enter a valid email address.");
      return;
    }
    if (passwordMode === "signup" && password.length < 8) {
      setError("Use at least 8 characters for your password.");
      return;
    }
    if (!password) {
      setError("Enter your password.");
      return;
    }

    setPending("password");
    setError(null);
    setEmailSentNotice(null);

    if (passwordMode === "signup") {
      const { data, error: signUpErr } = await supabaseBrowser().auth.signUp({
        email: cleaned,
        password,
        options: {
          emailRedirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(safeNext)}`,
        },
      });
      if (signUpErr) {
        setError(signUpErr.message);
        setPending(null);
        return;
      }
      if (data.session) {
        window.location.assign(safeNext);
        return;
      }
      setPending(null);
      setEmailSentNotice({
        title: "Confirm your email",
        email: cleaned,
        detail: "Open the confirmation link we just emailed you to finish creating your Flock account.",
      });
      return;
    }

    const { error: authErr } = await supabaseBrowser().auth.signInWithPassword({
      email: cleaned,
      password,
    });

    if (authErr) {
      setError(authErr.message);
      setPending(null);
      return;
    }

    window.location.assign(safeNext);
  }

  async function sendMagicLink(event: FormEvent) {
    event.preventDefault();
    const cleaned = email.trim().toLowerCase();
    if (!cleaned || !cleaned.includes("@")) {
      setError("Enter a valid email address.");
      return;
    }

    setPending("email-link");
    setError(null);
    setEmailSentNotice(null);

    const { error: otpError } = await supabaseBrowser().auth.signInWithOtp({
      email: cleaned,
      options: {
        emailRedirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(safeNext)}`,
      },
    });

    setPending(null);
    if (otpError) {
      setError(otpError.message);
      return;
    }
    setEmailSentNotice({
      title: "Check your inbox",
      email: cleaned,
      detail: "Open the 1-click sign-in link on this device to enter your Flock closet.",
    });
  }

  async function signInOAuth(provider: "google" | "apple") {
    setPending(provider);
    setError(null);

    if (provider === "google") {
      window.location.assign(`/auth/google?next=${encodeURIComponent(safeNext)}`);
      return;
    }

    const { error: oauthErr } = await supabaseBrowser().auth.signInWithOAuth({
      provider,
      options: {
        redirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(safeNext)}`,
      },
    });

    if (oauthErr) {
      setError(oauthErr.message);
      setPending(null);
    }
  }

  return (
    <div className="signin-stack">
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

      {(googleReady || appleReady) && (
        <div className="signin-divider">
          <span>or</span>
        </div>
      )}

      <div className="signin-tabs" role="tablist" aria-label="Sign-in method">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "sms"}
          className={`signin-tab${tab === "sms" ? " is-active" : ""}`}
          onClick={() => switchTab("sms")}
          disabled={pending !== null}
        >
          Text code
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "password" || tab === "email-link"}
          className={`signin-tab${tab === "password" || tab === "email-link" ? " is-active" : ""}`}
          onClick={() => switchTab("password")}
          disabled={pending !== null}
        >
          Email &amp; password
        </button>
      </div>

      {tab === "sms" &&
        (maskedPhone ? (
          <form onSubmit={verifySmsCode} className="signin-form">
            <p className="signin-hint">
              Enter the 6-digit code texted to <strong>{maskedPhone}</strong>.
            </p>
            <label htmlFor="flock-login-otp" className="sr-only">
              6-digit verification code
            </label>
            <input
              id="flock-login-otp"
              name="one-time-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              required
              autoFocus
              placeholder="123456"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              disabled={pending !== null}
              className="signin-input signin-code-input"
            />
            <button type="submit" className="button signin-submit" disabled={pending !== null}>
              {pending === "sms-verify" ? "Verifying…" : "Verify & sign in"}
            </button>
            <div className="signin-aux-row">
              <button
                type="button"
                className="signin-link-btn"
                onClick={() => {
                  setMaskedPhone(null);
                  setCode("");
                  setError(null);
                }}
                disabled={pending !== null}
              >
                Change number
              </button>
              <button
                type="button"
                className="signin-link-btn"
                onClick={requestSmsCode}
                disabled={pending !== null}
              >
                {pending === "sms-send" ? "Sending…" : "Resend code"}
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={requestSmsCode} className="signin-form">
            <label htmlFor="flock-login-phone" className="sr-only">
              Phone number
            </label>
            <input
              id="flock-login-phone"
              name="tel"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              required
              placeholder="(555) 123-4567"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              disabled={pending !== null}
              className="signin-input"
            />
            <button type="submit" className="button signin-submit" disabled={pending !== null}>
              {pending === "sms-send" ? "Texting code…" : "Text me a 6-digit code"}
            </button>
          </form>
        ))}

      {tab === "password" &&
        (emailSentNotice ? (
          <div className="signin-sent">
            <strong>{emailSentNotice.title}</strong>
            <p>
              We sent a link to <code>{emailSentNotice.email}</code>. {emailSentNotice.detail}
            </p>
            <button
              type="button"
              className="button button-quiet"
              onClick={() => {
                setEmailSentNotice(null);
                setPassword("");
              }}
            >
              Back to sign in
            </button>
          </div>
        ) : (
          <form onSubmit={submitPasswordForm} className="signin-form">
            <label htmlFor="flock-login-email" className="sr-only">
              Email address
            </label>
            <input
              id="flock-login-email"
              name="email"
              type="email"
              inputMode="email"
              autoComplete="email"
              required
              placeholder="you@gmail.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={pending !== null}
              className="signin-input"
            />
            <label htmlFor="flock-login-password" className="sr-only">
              Password
            </label>
            <input
              id="flock-login-password"
              name="password"
              type="password"
              autoComplete={passwordMode === "signup" ? "new-password" : "current-password"}
              minLength={passwordMode === "signup" ? 8 : undefined}
              required
              placeholder={passwordMode === "signup" ? "Create a password (8+ chars)" : "Password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={pending !== null}
              className="signin-input"
            />
            <button type="submit" className="button signin-submit" disabled={pending !== null}>
              {pending === "password"
                ? passwordMode === "signup"
                  ? "Creating account…"
                  : "Signing in…"
                : passwordMode === "signup"
                  ? "Create account"
                  : "Sign in"}
            </button>
            <div className="signin-aux-row">
              <button
                type="button"
                className="signin-link-btn"
                onClick={() => {
                  setPasswordMode((m) => (m === "signin" ? "signup" : "signin"));
                  setError(null);
                }}
                disabled={pending !== null}
              >
                {passwordMode === "signin" ? "Create account" : "Have an account? Sign in"}
              </button>
              <button
                type="button"
                className="signin-link-btn"
                onClick={() => switchTab("email-link")}
                disabled={pending !== null}
              >
                Email me a sign-in link
              </button>
            </div>
          </form>
        ))}

      {tab === "email-link" &&
        (emailSentNotice ? (
          <div className="signin-sent">
            <strong>{emailSentNotice.title}</strong>
            <p>
              We emailed a 1-click sign-in link to <code>{emailSentNotice.email}</code>.{" "}
              {emailSentNotice.detail}
            </p>
            <button
              type="button"
              className="button button-quiet"
              onClick={() => {
                setEmailSentNotice(null);
                setEmail("");
              }}
            >
              Use a different email
            </button>
          </div>
        ) : (
          <form onSubmit={sendMagicLink} className="signin-form">
            <label htmlFor="flock-magic-email" className="sr-only">
              Email address
            </label>
            <input
              id="flock-magic-email"
              name="email"
              type="email"
              inputMode="email"
              autoComplete="email"
              required
              placeholder="you@gmail.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={pending !== null}
              className="signin-input"
            />
            <button type="submit" className="button signin-submit" disabled={pending !== null}>
              {pending === "email-link" ? "Sending sign-in link…" : "Email me a sign-in link"}
            </button>
            <div className="signin-aux-row">
              <button
                type="button"
                className="signin-link-btn"
                onClick={() => switchTab("password")}
                disabled={pending !== null}
              >
                ← Back to password sign-in
              </button>
            </div>
          </form>
        ))}

      {error && (
        <div className="notice notice-bad">
          <strong>Couldn&apos;t sign in</strong>
          <p>{error}</p>
        </div>
      )}
    </div>
  );
}
