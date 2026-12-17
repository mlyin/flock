"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  deleteVaultCredential,
  getVaultCredentials,
  saveVaultCredential,
  startBrowserSessionSignIn,
  triggerVaultSignIn,
  verifyBrowserSessionSignIn,
  type VaultCredentialView,
} from "@/app/vault-actions";
import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import { VAULT_CHANNELS, type VaultSessionStatus } from "@/lib/vault";
import ChannelIcon from "./ChannelIcon";
import CloudBrowserModal from "./CloudBrowserModal";

const STATUS_META: Record<
  VaultSessionStatus | "not_connected",
  { label: string; symbol: string; tone: "ok" | "warn" | "bad" | "muted" }
> = {
  connected: { label: "Connected", symbol: "✓", tone: "ok" },
  signing_in: { label: "Checking…", symbol: "↻", tone: "warn" },
  awaiting_browser: { label: "Finish in browser", symbol: "↗", tone: "warn" },
  needs_2fa: { label: "Needs 2FA code", symbol: "!", tone: "warn" },
  saved: { label: "Saved in Vault", symbol: "●", tone: "muted" },
  failed: { label: "Sign-in failed", symbol: "✕", tone: "bad" },
  not_connected: { label: "Not connected", symbol: "○", tone: "muted" },
};

const PRIMARY_CHANNELS: Channel[] = [
  "depop",
  "poshmark",
  "ebay",
  "facebook",
  "mercari",
  "grailed",
  "vinted",
];

export default function VaultPanel({
  credentials,
  hasReadyNode,
  compact = false,
  initialConnectChannels = [],
  autoOpenWizard = false,
}: {
  credentials: VaultCredentialView[];
  hasReadyNode: boolean;
  compact?: boolean;
  initialConnectChannels?: Channel[];
  autoOpenWizard?: boolean;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const initialQueue = initialConnectChannels.filter(
    (ch, idx, arr) => arr.indexOf(ch) === idx
  );
  const [connectQueue, setConnectQueue] = useState<Channel[]>(initialQueue);
  const [editing, setEditing] = useState<Channel | null>(
    autoOpenWizard ? null : (initialQueue[0] ?? null)
  );
  const [confirmRemove, setConfirmRemove] = useState<Channel | null>(null);
  const [identifier, setIdentifier] = useState(() => {
    const first = initialQueue[0];
    return first ? credentials.find((c) => c.channel === first)?.loginIdentifier ?? "" : "";
  });
  const [password, setPassword] = useState("");
  const [totpSecret, setTotpSecret] = useState("");
  const [clearTotp, setClearTotp] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(() => {
    const first = initialQueue[0];
    return Boolean(first && credentials.find((c) => c.channel === first)?.hasTotp);
  });
  const [codeInputs, setCodeInputs] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const [modalChannels, setModalChannels] = useState<Channel[]>([]);
  const [liveCredentials, setLiveCredentials] = useState<VaultCredentialView[]>(credentials);
  const [watchingVerify, setWatchingVerify] = useState<{
    channel: Channel;
    startedAt: number;
  } | null>(null);
  const wizardAutoOpenedRef = useRef(false);

  useEffect(() => {
    setLiveCredentials(credentials);
  }, [credentials]);

  const byChannel = new Map(liveCredentials.map((c) => [c.channel, c]));
  const baseChannels = compact ? PRIMARY_CHANNELS : VAULT_CHANNELS;
  const channelsToShow = [
    ...connectQueue.filter((ch) => baseChannels.includes(ch)),
    ...baseChannels.filter((ch) => !connectQueue.includes(ch)),
  ];
  const connectedCount = liveCredentials.filter((c) => c.sessionStatus === "connected").length;
  const signingInCount = liveCredentials.filter((c) => c.sessionStatus === "signing_in").length;
  const awaitingCount = liveCredentials.filter((c) => c.sessionStatus === "awaiting_browser").length;
  const savedCount = liveCredentials.length;

  // Auto-open the inline Google/Apple connect modal when deep-linked from iMessage (?wizard=1).
  useEffect(() => {
    if (!autoOpenWizard || !hasReadyNode || wizardAutoOpenedRef.current) return;
    wizardAutoOpenedRef.current = true;
    const targetQueue =
      initialQueue.length > 0
        ? initialQueue
        : PRIMARY_CHANNELS.filter((ch) => byChannel.get(ch)?.sessionStatus !== "connected");
    if (targetQueue.length === 0) return;
    setEditing(null);
    setModalChannels(targetQueue);
    const first = targetQueue[0];
    start(async () => {
      setBanner(null);
      const res = await startBrowserSessionSignIn(first);
      if (!res.ok) {
        setModalChannels([]);
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      if (!res.hasReadyNode) {
        setModalChannels([]);
        setBanner({
          tone: "bad",
          text: `Couldn't open ${CHANNEL_LABEL[first]} — your cloud browser is offline. Start it in Settings and try again.`,
        });
        return;
      }
      router.refresh();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoOpenWizard, hasReadyNode]);

  // Live-poll `getVaultCredentials()` directly every 2.5s whenever any channel is
  // checking or awaiting browser sign-in, so cards and banners flip out of
  // "Checking..." immediately without waiting on Next.js router.refresh().
  useEffect(() => {
    const shouldPoll =
      signingInCount > 0 ||
      awaitingCount > 0 ||
      watchingVerify !== null ||
      modalChannels.length > 0;
    if (!shouldPoll) return;

    let alive = true;
    let polls = 0;

    const pollNow = async () => {
      if (document.visibilityState !== "visible") return;
      polls += 1;
      try {
        const fresh = await getVaultCredentials();
        if (!alive) return;
        setLiveCredentials(fresh);

        if (watchingVerify) {
          const match = fresh.find((c) => c.channel === watchingVerify.channel);
          const chName = CHANNEL_LABEL[watchingVerify.channel];
          if (match?.sessionStatus === "connected") {
            setWatchingVerify(null);
            setBanner({
              tone: "ok",
              text: `${chName} is connected and ready.`,
            });
            router.refresh();
          } else if (
            match &&
            (match.sessionStatus === "failed" ||
              (match.sessionStatus === "awaiting_browser" &&
                Date.now() - watchingVerify.startedAt > 2500))
          ) {
            setWatchingVerify(null);
            setBanner({
              tone: "bad",
              text:
                match.lastError ||
                `Still not signed in on ${chName}. Open the cloud browser, finish signing in, then click Verify again.`,
            });
            router.refresh();
          }
        }
      } catch {
        // Ignore transient network hiccups while polling.
      }
      if (polls >= 72) {
        setWatchingVerify(null);
      }
    };

    const id = window.setInterval(() => {
      void pollNow();
    }, 2500);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [signingInCount, awaitingCount, watchingVerify, modalChannels.length, router]);

  const openEditor = (ch: Channel) => {
    const existing = byChannel.get(ch);
    setEditing(ch);
    setConfirmRemove(null);
    setIdentifier(
      existing && existing.authMethod !== "browser_session" ? existing.loginIdentifier : ""
    );
    setPassword("");
    setTotpSecret("");
    setClearTotp(false);
    setShowAdvanced(Boolean(existing?.hasTotp));
    setBanner(null);
  };

  const handleBrowserSso = (ch: Channel) => {
    if (hasReadyNode) {
      setModalChannels([ch]);
    }
    start(async () => {
      setBanner(null);
      const res = await startBrowserSessionSignIn(ch);
      if (!res.ok) {
        setModalChannels([]);
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      setEditing(null);
      setBanner({
        tone: "ok",
        text: res.hasReadyNode
          ? `Opened ${CHANNEL_LABEL[ch]} in your cloud browser — sign in once with Google or Apple, then click "I'm signed in — verify". No password is stored.`
          : `Saved ${CHANNEL_LABEL[ch]} for browser sign-in. Bring your cloud browser online first, then sign in once with Google or Apple.`,
      });
      router.refresh();
    });
  };

  const unconnectedPrimary = PRIMARY_CHANNELS.filter(
    (ch) => byChannel.get(ch)?.sessionStatus !== "connected"
  );

  const handleRapidGoogleWizard = () => {
    const queue =
      connectQueue.length > 0
        ? connectQueue
        : unconnectedPrimary.length > 0
          ? unconnectedPrimary
          : PRIMARY_CHANNELS;
    if (queue.length === 0) return;
    setEditing(null);
    if (hasReadyNode) {
      setModalChannels(queue);
    }
    const first = queue[0];
    start(async () => {
      setBanner(null);
      const res = await startBrowserSessionSignIn(first);
      if (!res.ok) {
        setModalChannels([]);
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      if (!res.hasReadyNode) {
        setModalChannels([]);
        setBanner({
          tone: "bad",
          text: `Couldn't open ${CHANNEL_LABEL[first]} — your cloud browser is offline. Start it in Settings and try again.`,
        });
        return;
      }
      router.refresh();
    });
  };

  const handleVerifySso = (ch: Channel) => {
    start(async () => {
      setBanner(null);
      const res = await verifyBrowserSessionSignIn(ch);
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      const remainingQueue = connectQueue.filter((q) => q !== ch);
      setConnectQueue(remainingQueue);
      setWatchingVerify({ channel: ch, startedAt: Date.now() });
      setLiveCredentials((prev) =>
        prev.map((c) =>
          c.channel === ch ? { ...c, sessionStatus: res.status, lastError: null } : c
        )
      );
      setBanner({
        tone: "ok",
        text: `Checking your ${CHANNEL_LABEL[ch]} session in the cloud browser now...`,
      });
      router.refresh();
    });
  };

  const handleSave = (e: React.FormEvent, ch: Channel) => {
    e.preventDefault();
    start(async () => {
      setBanner(null);
      const res = await saveVaultCredential({
        channel: ch,
        loginIdentifier: identifier,
        password: password || undefined,
        totpSecret: totpSecret.trim() || undefined,
        clearTotp,
      });
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      const remainingQueue = connectQueue.filter((q) => q !== ch);
      setConnectQueue(remainingQueue);
      const nextChannel = remainingQueue[0] ?? null;
      if (nextChannel) {
        const nextExisting = byChannel.get(nextChannel);
        setEditing(nextChannel);
        setIdentifier(nextExisting?.loginIdentifier ?? "");
        setShowAdvanced(Boolean(nextExisting?.hasTotp));
      } else {
        setEditing(null);
      }
      setPassword("");
      setTotpSecret("");
      setClearTotp(false);
      setBanner({
        tone: "ok",
        text: res.hasReadyNode
          ? `${CHANNEL_LABEL[ch]} saved in Vault — your agent is signing in now${nextChannel ? `. Next up: ${CHANNEL_LABEL[nextChannel]}.` : " and will resume any waiting listings automatically."}`
          : `${CHANNEL_LABEL[ch]} saved encrypted in Vault. Your agent will sign in automatically as soon as your cloud browser is online.`,
      });
      router.refresh();
    });
  };

  const handleVerify2fa = (e: React.FormEvent, ch: Channel) => {
    e.preventDefault();
    const code = (codeInputs[ch] ?? "").trim();
    start(async () => {
      setBanner(null);
      const res = await triggerVaultSignIn(ch, code);
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      setCodeInputs((prev) => ({ ...prev, [ch]: "" }));
      setBanner({
        tone: "ok",
        text: `Sent verification code for ${CHANNEL_LABEL[ch]} — finishing sign-in now.`,
      });
      router.refresh();
    });
  };

  const handleRetrySignIn = (ch: Channel) => {
    start(async () => {
      setBanner(null);
      const res = await triggerVaultSignIn(ch);
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      setBanner({
        tone: "ok",
        text: `Queued one-time sign-in for ${CHANNEL_LABEL[ch]}.`,
      });
      router.refresh();
    });
  };

  const handleDelete = (ch: Channel) => {
    start(async () => {
      setBanner(null);
      const res = await deleteVaultCredential(ch);
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      setConfirmRemove(null);
      if (editing === ch) setEditing(null);
      setBanner({ tone: "ok", text: `Removed ${CHANNEL_LABEL[ch]} from your Vault.` });
      router.refresh();
    });
  };

  return (
    <section className="vault-shell" aria-label="Marketplace Login Vault">
      <div className="vault-summary">
        <div>
          <strong className="vault-summary-title">
            Encrypted Vault ·{" "}
            <span className="vault-tabular">
              {connectedCount} connected / {savedCount} saved
            </span>
          </strong>
          <p className="vault-summary-sub">
            Connect each marketplace once — either with a 1-time Google / Apple sign-in directly in
            your cloud browser (zero passwords stored), or by saving an email &amp; password
            encrypted with AES-256-GCM outside Postgres.
          </p>
        </div>
        {signingInCount > 0 ? (
          <span className="vault-pill vault-pill-warn" role="status" aria-live="polite">
            <span aria-hidden="true">↻</span> Checking cloud browser ({signingInCount})…
          </span>
        ) : !hasReadyNode ? (
          <span className="vault-pill vault-pill-muted" role="status">
            <span aria-hidden="true">○</span> Cloud browser offline — logins queued
          </span>
        ) : unconnectedPrimary.length >= 2 ? (
          <button
            type="button"
            className="button button-sm"
            disabled={pending}
            onClick={handleRapidGoogleWizard}
          >
            Connect {unconnectedPrimary.length} with Google →
          </button>
        ) : null}
      </div>

      {banner ? (
        <div
          className={`vault-banner ${banner.tone === "bad" ? "vault-banner-bad" : "vault-banner-ok"}`}
          role="status"
          aria-live="polite"
        >
          <span aria-hidden="true">{banner.tone === "bad" ? "✕" : "✓"}</span>
          <span>{banner.text}</span>
        </div>
      ) : connectQueue.length > 0 ? (
        <div className="vault-banner vault-banner-ok" role="status" aria-live="polite">
          <span aria-hidden="true">→</span>
          <span>
            Save{" "}
            {connectQueue.map((c) => CHANNEL_LABEL[c]).join(", ")}{" "}
            below — your agent will sign in once, cache the session, and finish your waiting listing automatically.
          </span>
        </div>
      ) : null}

      <div className="vault-grid">
        {channelsToShow.map((ch) => {
          const cred = byChannel.get(ch);
          const statusKey = cred?.sessionStatus ?? "not_connected";
          const meta = STATUS_META[statusKey];
          const isEditing = editing === ch;
          const isConfirmingRemove = confirmRemove === ch;

          return (
            <div key={ch} className="vault-card">
              <div className="vault-card-head">
                <div className="vault-card-id">
                  <ChannelIcon channel={ch} size={22} />
                  <div>
                    <strong className="vault-card-name">{CHANNEL_LABEL[ch]}</strong>
                    <span className="vault-card-sub">
                      {cred
                        ? `${cred.maskedLogin}${cred.hasTotp ? " · 2FA key saved" : ""}`
                        : "Save login once to auto-list"}
                    </span>
                  </div>
                </div>
                <span className={`vault-pill vault-pill-${meta.tone}`}>
                  <span aria-hidden="true">{meta.symbol}</span> {meta.label}
                </span>
              </div>

              {cred?.lastError && !isEditing && (
                <p className="vault-error-note" role="alert">
                  {cred.lastError}
                </p>
              )}

              {cred?.sessionStatus === "needs_2fa" && !isEditing && (
                <form className="vault-2fa-form" onSubmit={(e) => handleVerify2fa(e, ch)}>
                  <label className="vault-field-label" htmlFor={`vault-2fa-${ch}`}>
                    Enter 6-digit verification code from {CHANNEL_LABEL[ch]}
                  </label>
                  <div className="vault-2fa-row">
                    <input
                      id={`vault-2fa-${ch}`}
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      placeholder="123456"
                      maxLength={8}
                      value={codeInputs[ch] ?? ""}
                      onChange={(e) =>
                        setCodeInputs((prev) => ({ ...prev, [ch]: e.target.value }))
                      }
                      className="vault-input vault-tabular"
                      required
                    />
                    <button type="submit" className="button vault-btn" disabled={pending}>
                      Verify
                    </button>
                  </div>
                </form>
              )}

              {cred?.sessionStatus === "awaiting_browser" && !isEditing && (
                <div className="vault-sso-box">
                  <p className="vault-sso-note">
                    Finish signing in to {CHANNEL_LABEL[ch]} with Google or Apple in your cloud
                    browser tab, then tap Verify — your session stays cached with zero password
                    stored.
                  </p>
                  <div className="vault-actions">
                    <button
                      type="button"
                      className="button vault-btn"
                      disabled={pending}
                      onClick={() => handleVerifySso(ch)}
                    >
                      I&apos;m signed in — verify ✓
                    </button>
                    {hasReadyNode && (
                      <button
                        type="button"
                        className="button button-quiet vault-btn"
                        disabled={pending}
                        onClick={() => handleBrowserSso(ch)}
                      >
                        Open cloud browser
                      </button>
                    )}
                  </div>
                </div>
              )}

              {isEditing ? (
                <div className="vault-form">
                  <div className="vault-sso-box">
                    <p className="vault-sso-note">
                      <strong>Use Google or Apple to sign in?</strong> Sign in once directly inside
                      your cloud browser — Flock never asks for your Google or Apple password.
                    </p>
                    <button
                      type="button"
                      className="button vault-btn"
                      disabled={pending}
                      onClick={() => handleBrowserSso(ch)}
                    >
                      Continue with Google / Apple in browser ↗
                    </button>
                  </div>

                  <div className="vault-sso-divider" aria-hidden="true">
                    <span>or save email &amp; password</span>
                  </div>

                  <form className="vault-form-inner" onSubmit={(e) => handleSave(e, ch)}>
                    <div className="vault-field">
                      <label className="vault-field-label" htmlFor={`vault-id-${ch}`}>
                        Email or username
                      </label>
                      <input
                        id={`vault-id-${ch}`}
                        type="text"
                        autoComplete="username"
                        placeholder={`Your ${CHANNEL_LABEL[ch]} email or handle`}
                        value={identifier}
                        onChange={(e) => setIdentifier(e.target.value)}
                        className="vault-input"
                        required
                      />
                    </div>

                    <div className="vault-field">
                      <label className="vault-field-label" htmlFor={`vault-pw-${ch}`}>
                        Password{" "}
                        {cred && cred.authMethod === "password"
                          ? "(leave blank to keep current)"
                          : ""}
                      </label>
                      <input
                        id={`vault-pw-${ch}`}
                        type="password"
                        autoComplete="current-password"
                        placeholder={
                          cred && cred.authMethod === "password"
                            ? "Leave blank to keep saved password"
                            : "••••••••••••"
                        }
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        className="vault-input"
                        required={!cred || cred.authMethod !== "password"}
                      />
                    </div>

                    <div className="vault-adv-toggle">
                      <button
                        type="button"
                        className="vault-link-btn"
                        onClick={() => setShowAdvanced((v) => !v)}
                        aria-expanded={showAdvanced}
                      >
                        {showAdvanced
                          ? "− Hide 2FA authenticator key"
                          : "+ Optional: add 2FA authenticator key"}
                      </button>
                    </div>

                    {showAdvanced && (
                      <div className="vault-field">
                        <label className="vault-field-label" htmlFor={`vault-totp-${ch}`}>
                          Authenticator key or otpauth:// URI{" "}
                          {cred?.hasTotp ? "(leave blank to keep saved key)" : "(optional)"}
                        </label>
                        <input
                          id={`vault-totp-${ch}`}
                          type="password"
                          autoComplete="off"
                          placeholder={
                            cred?.hasTotp
                              ? "Saved in Vault — paste new key to replace"
                              : "JBSWY3DPEHPK3PXP or otpauth://totp/..."
                          }
                          value={totpSecret}
                          disabled={clearTotp}
                          onChange={(e) => setTotpSecret(e.target.value)}
                          className="vault-input"
                        />
                        {cred?.hasTotp && (
                          <label className="checkline" style={{ marginTop: 4 }}>
                            <input
                              type="checkbox"
                              checked={clearTotp}
                              onChange={(e) => {
                                setClearTotp(e.target.checked);
                                if (e.target.checked) setTotpSecret("");
                              }}
                            />
                            <span>Remove saved 2FA authenticator key</span>
                          </label>
                        )}
                      </div>
                    )}

                    <div className="vault-actions">
                      <button type="submit" className="button button-quiet vault-btn" disabled={pending}>
                        {pending ? "Encrypting & signing in…" : "Save password & sign in"}
                      </button>
                      <button
                        type="button"
                        className="vault-link-btn"
                        disabled={pending}
                        onClick={() => setEditing(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                </div>
              ) : (
                <div className="vault-actions">
                  {!cred ? (
                    <>
                      <button
                        type="button"
                        className="button vault-btn"
                        disabled={pending}
                        onClick={() => handleBrowserSso(ch)}
                      >
                        Google / Apple ↗
                      </button>
                      <button
                        type="button"
                        className="button button-quiet vault-btn"
                        disabled={pending}
                        onClick={() => openEditor(ch)}
                      >
                        Email &amp; password
                      </button>
                      <Link href="/identity" className="vault-link-btn">
                        Create account →
                      </Link>
                    </>
                  ) : (
                    <>
                      {cred.authMethod === "browser_session" ? (
                        <>
                          {cred.sessionStatus !== "awaiting_browser" && (
                            <button
                              type="button"
                              className="button button-quiet vault-btn"
                              disabled={pending}
                              onClick={() => handleBrowserSso(ch)}
                            >
                              Reconnect in browser ↗
                            </button>
                          )}
                          {cred.sessionStatus !== "signing_in" &&
                            cred.sessionStatus !== "awaiting_browser" && (
                              <button
                                type="button"
                                className="button button-quiet vault-btn"
                                disabled={pending}
                                onClick={() => handleVerifySso(ch)}
                              >
                                Verify session
                              </button>
                            )}
                          <button
                            type="button"
                            className="vault-link-btn"
                            disabled={pending}
                            onClick={() => openEditor(ch)}
                          >
                            Use password instead
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="button button-quiet vault-btn"
                            disabled={pending}
                            onClick={() => openEditor(ch)}
                          >
                            Update login
                          </button>
                          {cred.sessionStatus !== "signing_in" && (
                            <button
                              type="button"
                              className="button button-quiet vault-btn"
                              disabled={pending}
                              onClick={() => handleRetrySignIn(ch)}
                            >
                              {cred.sessionStatus === "connected" ? "Re-verify" : "Sign in now"}
                            </button>
                          )}
                        </>
                      )}

                      {!isConfirmingRemove && (
                        <button
                          type="button"
                          className="vault-danger-btn"
                          disabled={pending}
                          onClick={() => setConfirmRemove(ch)}
                        >
                          Remove
                        </button>
                      )}

                      {isConfirmingRemove && (
                        <div
                          className="vault-confirm-row"
                          role="group"
                          aria-label={`Confirm removing ${CHANNEL_LABEL[ch]}`}
                        >
                          <button
                            type="button"
                            className="vault-danger-confirm"
                            disabled={pending}
                            onClick={() => handleDelete(ch)}
                          >
                            Confirm remove
                          </button>
                          <button
                            type="button"
                            className="vault-link-btn"
                            disabled={pending}
                            onClick={() => setConfirmRemove(null)}
                          >
                            Keep
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <CloudBrowserModal
        open={modalChannels.length > 0}
        channels={modalChannels}
        mode="sso"
        onClose={() => {
          setModalChannels([]);
          router.refresh();
        }}
        onActivateChannel={async (ch) => {
          const res = await startBrowserSessionSignIn(ch);
          if (!res.ok) {
            setBanner({ tone: "bad", text: res.error });
            return { ok: false, error: res.error };
          }
          if (!res.hasReadyNode) {
            const msg = `${CHANNEL_LABEL[ch]} couldn't open because your cloud browser is offline. Start it in Settings and try again.`;
            setBanner({ tone: "bad", text: msg });
            return { ok: false, error: msg, hasReadyNode: false };
          }
          setBanner(null);
          return { ok: true, hasReadyNode: true };
        }}
        onVerifyChannel={async (ch) => {
          const res = await verifyBrowserSessionSignIn(ch);
          if (res.ok) {
            setConnectQueue((prev) => prev.filter((q) => q !== ch));
            if (res.hasReadyNode) {
              setWatchingVerify({ channel: ch, startedAt: Date.now() });
              setLiveCredentials((prev) =>
                prev.map((c) =>
                  c.channel === ch ? { ...c, sessionStatus: res.status, lastError: null } : c
                )
              );
            }
            setBanner({
              tone: "ok",
              text: res.hasReadyNode
                ? `Checking your ${CHANNEL_LABEL[ch]} session in the cloud browser now...`
                : `Your cloud browser is offline. Bring it online in Settings to finish verifying ${CHANNEL_LABEL[ch]}.`,
            });
            router.refresh();
            return res.hasReadyNode
              ? { ok: true, hasReadyNode: true }
              : {
                  ok: false,
                  error: `Cloud browser is offline. Start it in Settings to verify ${CHANNEL_LABEL[ch]}.`,
                  hasReadyNode: false,
                };
          } else {
            setBanner({ tone: "bad", text: res.error });
            router.refresh();
            return { ok: false, error: res.error };
          }
        }}
      />
    </section>
  );
}
