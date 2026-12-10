"use client";

import { useState, type FormEvent } from "react";
import { supabaseBrowser } from "@/lib/supabase/client";

/**
 * Lets a seller set or update a password for their Flock web login so Chrome,
 * Safari, iCloud Keychain, or 1Password can save and autofill it cleanly.
 */
export default function PasswordSettings({ email }: { email: string | null }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setSaved(false);
    setError(null);

    if (password.length < 8) {
      setError("Use at least 8 characters for your password.");
      return;
    }
    if (password !== confirm) {
      setError("Passwords don't match.");
      return;
    }

    setBusy(true);
    const { error: updateErr } = await supabaseBrowser().auth.updateUser({ password });
    setBusy(false);

    if (updateErr) {
      setError(updateErr.message);
      return;
    }

    setSaved(true);
    setPassword("");
    setConfirm("");
  }

  return (
    <form onSubmit={onSubmit} className="password-card">
      <div className="password-card-head">
        <strong>Flock login password</strong>
        <p>
          Set a password for {email ? <code>{email}</code> : "your account"} so your browser or
          iCloud Keychain can save it and sign you in without waiting for a link.
        </p>
      </div>

      <div className="password-card-fields">
        {email && (
          <input
            type="email"
            name="username"
            autoComplete="username"
            value={email}
            readOnly
            aria-label="Account email"
            className="signin-input password-readonly"
          />
        )}
        <input
          type="password"
          name="new-password"
          autoComplete="new-password"
          minLength={8}
          required
          placeholder="New password (8+ characters)"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          disabled={busy}
          className="signin-input"
        />
        <input
          type="password"
          name="confirm-password"
          autoComplete="new-password"
          minLength={8}
          required
          placeholder="Confirm new password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          disabled={busy}
          className="signin-input"
        />
      </div>

      <div className="password-card-actions">
        <button type="submit" className="button button-sm" disabled={busy}>
          {busy ? "Saving…" : "Save password"}
        </button>
        {saved && <span className="password-saved-note">Password saved — you can sign in with it anytime.</span>}
      </div>

      {error && (
        <div className="notice notice-bad" style={{ marginTop: 12 }}>
          <p>{error}</p>
        </div>
      )}
    </form>
  );
}
