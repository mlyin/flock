"use client";

import { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  markAliasMessageRead,
  markAllAliasMessagesRead,
  provisionAllMarketplaceAliases,
  provisionMarketplaceAlias,
  saveSellerIdentity,
  startAssistedAccountCreation,
  toggleAliasSetting,
  type AliasInboxMessageView,
  type IdentityVaultStatusView,
  type MarketplaceAliasView,
  type SellerIdentityWorkspace,
} from "@/app/identity-actions";
import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import {
  buildMarketplaceAliasEmail,
  sanitizeHandle,
  type AliasEmailEventKind,
} from "@/lib/identity";
import { verifyBrowserSessionSignIn } from "@/app/vault-actions";
import { VAULT_CHANNEL_SHORT, VAULT_CHANNELS } from "@/lib/vault";
import ChannelIcon from "./ChannelIcon";
import CloudBrowserModal from "./CloudBrowserModal";

type CardStatusDisplay = {
  label: string;
  symbol: string;
  tone: "ok" | "warn" | "bad" | "muted";
};

function resolvePlatformStatus(
  alias: MarketplaceAliasView | undefined,
  vault: IdentityVaultStatusView | undefined
): CardStatusDisplay {
  if (alias?.status === "paused") {
    return { label: "Paused", symbol: "‖", tone: "muted" };
  }
  if (alias?.status === "disabled") {
    return { label: "Disabled", symbol: "○", tone: "muted" };
  }
  if (vault?.sessionStatus === "connected" || alias?.status === "active") {
    return { label: "Active", symbol: "✓", tone: "ok" };
  }
  if (alias?.status === "creating" || vault?.sessionStatus === "signing_in") {
    return { label: "Creating account…", symbol: "↻", tone: "warn" };
  }
  if (alias?.status === "awaiting_verification" || vault?.sessionStatus === "needs_2fa") {
    return { label: "Needs verification", symbol: "!", tone: "warn" };
  }
  if (vault?.sessionStatus === "failed") {
    return { label: "Action needed", symbol: "!", tone: "bad" };
  }
  if (alias) {
    return { label: "Ready to create", symbol: "●", tone: "muted" };
  }
  return { label: "No email yet", symbol: "○", tone: "muted" };
}

const EVENT_BADGE: Record<
  AliasEmailEventKind,
  { label: string; tone: "ok" | "warn" | "bad" | "muted" }
> = {
  verification: { label: "Verification code", tone: "ok" },
  sale: { label: "Sale alert", tone: "bad" },
  offer: { label: "Buyer offer", tone: "warn" },
  buyer_message: { label: "Buyer message", tone: "muted" },
  other: { label: "Mail", tone: "muted" },
};

function formatShortTime(iso: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffMin = Math.floor((Date.now() - ms) / 60_000);
  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export default function IdentityManager({
  initial,
}: {
  initial: SellerIdentityWorkspace;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();

  const [editingProfile, setEditingProfile] = useState(false);
  const [handleInput, setHandleInput] = useState(
    initial.identity?.handle ?? sanitizeHandle(initial.userEmail ?? initial.profileName ?? "seller")
  );
  const [displayNameInput, setDisplayNameInput] = useState(
    initial.identity?.displayName ?? initial.profileName ?? ""
  );
  const [forwardEmailInput, setForwardEmailInput] = useState(
    initial.identity?.forwardEmail ?? initial.userEmail ?? ""
  );
  const [shipFromZipInput, setShipFromZipInput] = useState(initial.identity?.shipFromZip ?? "");
  const [bioInput, setBioInput] = useState(initial.identity?.bio ?? "");
  const [autoForwardInput, setAutoForwardInput] = useState(
    initial.identity?.autoForwardMail ?? true
  );

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [inboxChannel, setInboxChannel] = useState<Channel | "all">("all");
  const [alertsOnly, setAlertsOnly] = useState(false);
  const [banner, setBanner] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const [modalChannel, setModalChannel] = useState<Channel | null>(null);

  const aliasByChannel = new Map<Channel, MarketplaceAliasView>(
    initial.aliases.map((a) => [a.channel, a])
  );
  const vaultByChannel = new Map<Channel, IdentityVaultStatusView>(
    initial.vault.map((v) => [v.channel, v])
  );

  const activeCreatingCount =
    initial.aliases.filter(
      (a) => a.status === "creating" || a.status === "awaiting_verification"
    ).length +
    initial.vault.filter((v) => v.sessionStatus === "signing_in").length;

  // Poll gently while any account creation or verification is in flight.
  useEffect(() => {
    if (activeCreatingCount === 0) return;
    let polls = 0;
    const id = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      polls += 1;
      router.refresh();
      if (polls >= 45) window.clearInterval(id);
    }, 4000);
    return () => window.clearInterval(id);
  }, [activeCreatingCount, router]);

  const copyText = async (key: string, value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setBanner({ tone: "ok", text: `Copied ${label}: ${value}` });
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2000);
    } catch {
      setBanner({ tone: "bad", text: `Couldn't access clipboard. Value: ${value}` });
    }
  };

  const handleSaveIdentity = (e: React.FormEvent) => {
    e.preventDefault();
    start(async () => {
      setBanner(null);
      const res = await saveSellerIdentity({
        handle: handleInput,
        displayName: displayNameInput,
        forwardEmail: forwardEmailInput,
        shipFromZip: shipFromZipInput,
        bio: bioInput,
        autoForwardMail: autoForwardInput,
      });
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      setHandleInput(res.identity.handle);
      setEditingProfile(false);
      setBanner({
        tone: "ok",
        text: `Saved seller identity @${res.identity.handle}.`,
      });
      router.refresh();
    });
  };

  const handleProvisionAll = () => {
    start(async () => {
      setBanner(null);
      const res = await provisionAllMarketplaceAliases();
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      setHandleInput(res.identity.handle);
      setBanner({
        tone: "ok",
        text:
          res.createdCount > 0
            ? `Provisioned ${res.createdCount} new managed marketplace email${res.createdCount === 1 ? "" : "s"} under @${res.identity.handle} (${res.totalCount} total ready).`
            : `All ${res.totalCount} managed marketplace emails are already provisioned under @${res.identity.handle}.`,
      });
      router.refresh();
    });
  };

  const handleProvisionOne = (channel: Channel) => {
    start(async () => {
      setBanner(null);
      const res = await provisionMarketplaceAlias(channel);
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      setBanner({
        tone: "ok",
        text: `Generated ${CHANNEL_LABEL[channel]} email: ${res.alias.aliasEmail}`,
      });
      router.refresh();
    });
  };

  const handleAssistedCreate = (channel: Channel, alreadyInFlight = false) => {
    if (initial.hasReadyNode) {
      setModalChannel(channel);
    }
    if (alreadyInFlight) return;
    start(async () => {
      setBanner(null);
      const res = await startAssistedAccountCreation(channel);
      if (!res.ok) {
        setModalChannel(null);
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      setBanner({
        tone: "ok",
        text: res.hasReadyNode
          ? `Started ${CHANNEL_LABEL[channel]} signup with ${res.aliasEmail} and a new encrypted Vault password. Complete any CAPTCHA, phone SMS, or payout prompt right inside the browser modal.`
          : `Provisioned ${res.aliasEmail} and encrypted a new Vault password for ${CHANNEL_LABEL[channel]}. Bring your cloud browser online in Settings to run signup.`,
      });
      router.refresh();
    });
  };

  const handleToggleSetting = (
    channel: Channel,
    patch: { forwardEnabled?: boolean; autoExtractCodes?: boolean; paused?: boolean }
  ) => {
    start(async () => {
      setBanner(null);
      const res = await toggleAliasSetting(channel, patch);
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      router.refresh();
    });
  };

  const handleMarkRead = (id: string) => {
    start(async () => {
      const res = await markAliasMessageRead(id);
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      router.refresh();
    });
  };

  const handleMarkAllRead = () => {
    start(async () => {
      const res = await markAllAliasMessagesRead(inboxChannel);
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      router.refresh();
    });
  };

  const provisionedCount = initial.aliases.length;
  const remainingCount = VAULT_CHANNELS.length - provisionedCount;
  const connectedCount = initial.vault.filter((v) => v.sessionStatus === "connected").length;
  const unreadTotal = initial.messages.filter((m) => !m.readAt).length;

  const previewHandle = sanitizeHandle(handleInput || initial.userEmail || "seller");
  const currentHandle = initial.identity?.handle ?? previewHandle;
  const currentDomain = initial.identity?.aliasDomain ?? initial.defaultDomain;

  const unreadByChannel = new Map<Channel, number>();
  for (const m of initial.messages) {
    if (!m.readAt) {
      unreadByChannel.set(m.channel, (unreadByChannel.get(m.channel) ?? 0) + 1);
    }
  }

  const visibleMessages: AliasInboxMessageView[] = initial.messages.filter((msg) => {
    if (inboxChannel !== "all" && msg.channel !== inboxChannel) return false;
    if (alertsOnly) {
      return (
        Boolean(msg.extractedCode) ||
        msg.eventKind === "verification" ||
        msg.eventKind === "sale" ||
        msg.eventKind === "offer"
      );
    }
    return true;
  });

  const visibleUnreadCount = visibleMessages.filter((m) => !m.readAt).length;

  return (
    <div className="id-shell">
      {/* Top Identity Header Card */}
      <section className="id-hero" aria-label="Seller identity profile">
        <div className="id-hero-top">
          <div className="id-hero-profile">
            <div className="id-handle-row">
              <span className="id-handle">@{currentHandle}</span>
              <button
                type="button"
                className="id-copy-btn"
                onClick={() => copyText("handle", currentHandle, "seller handle")}
              >
                {copiedKey === "handle" ? "Copied ✓" : "Copy handle"}
              </button>
              {initial.identity?.displayName ? (
                <span className="id-display-name">{initial.identity.displayName}</span>
              ) : null}
            </div>
            <div className="id-hero-meta">
              <span>
                Forwarding:{" "}
                <strong>
                  {initial.identity?.forwardEmail ?? initial.userEmail ?? "Not set"}
                </strong>
                {initial.identity && !initial.identity.autoForwardMail ? " (paused globally)" : ""}
              </span>
              <span>
                Alias domain: <strong>{currentDomain}</strong>
              </span>
              {initial.identity?.shipFromZip ? (
                <span>
                  Ship-from ZIP: <strong className="id-tabular">{initial.identity.shipFromZip}</strong>
                </span>
              ) : null}
            </div>
          </div>

          <div className="id-hero-actions">
            {remainingCount > 0 ? (
              <button
                type="button"
                className="button button-sm"
                disabled={pending}
                onClick={handleProvisionAll}
              >
                {pending
                  ? "Generating…"
                  : provisionedCount === 0
                    ? `Generate emails for all ${VAULT_CHANNELS.length} marketplaces`
                    : `Generate remaining ${remainingCount} email${remainingCount === 1 ? "" : "s"}`}
              </button>
            ) : (
              <span className="id-pill id-pill-ok">
                <span aria-hidden="true">✓</span> All {VAULT_CHANNELS.length} emails ready
              </span>
            )}
            <button
              type="button"
              className="button button-sm button-quiet"
              aria-expanded={editingProfile}
              onClick={() => setEditingProfile((v) => !v)}
            >
              {editingProfile ? "Close editor" : "Edit identity"}
            </button>
          </div>
        </div>

        <div className="id-hero-stats">
          <span className="id-stat">
            <span className="id-stat-value">
              {provisionedCount} / {VAULT_CHANNELS.length}
            </span>{" "}
            managed emails provisioned
          </span>
          <span className="id-stat">
            <span className="id-stat-value">{connectedCount}</span> accounts active in Vault
          </span>
          <span className="id-stat">
            <span className="id-stat-value">{unreadTotal}</span> unread inbox alert
            {unreadTotal === 1 ? "" : "s"}
          </span>
          {!initial.hasReadyNode ? (
            <span className="id-pill id-pill-muted">
              Cloud browser offline ·{" "}
              <Link href="/settings" className="id-text-link">
                Set up in Settings
              </Link>
            </span>
          ) : null}
        </div>

        {editingProfile && (
          <form className="id-edit-form" onSubmit={handleSaveIdentity}>
            <div className="id-form-grid">
              <div className="id-field">
                <label className="id-field-label" htmlFor="id-handle-input">
                  Seller handle
                </label>
                <input
                  id="id-handle-input"
                  type="text"
                  className="id-input"
                  value={handleInput}
                  onChange={(e) => setHandleInput(e.target.value)}
                  placeholder="matthew"
                  maxLength={24}
                />
                <span className="id-field-hint">
                  New aliases preview:{" "}
                  <strong>{buildMarketplaceAliasEmail(previewHandle, "depop", currentDomain)}</strong>
                </span>
              </div>

              <div className="id-field">
                <label className="id-field-label" htmlFor="id-display-name-input">
                  Display name
                </label>
                <input
                  id="id-display-name-input"
                  type="text"
                  className="id-input"
                  value={displayNameInput}
                  onChange={(e) => setDisplayNameInput(e.target.value)}
                  placeholder="Matthew Yin"
                  maxLength={80}
                />
                <span className="id-field-hint">
                  Used when Flock pre-fills new marketplace signup forms for you.
                </span>
              </div>

              <div className="id-field">
                <label className="id-field-label" htmlFor="id-forward-email-input">
                  Forwarding email
                </label>
                <input
                  id="id-forward-email-input"
                  type="email"
                  className="id-input"
                  value={forwardEmailInput}
                  onChange={(e) => setForwardEmailInput(e.target.value)}
                  placeholder="you@example.com"
                />
                <span className="id-field-hint">
                  Where Cloudflare Email Routing forwards marketplace receipts &amp; alerts.
                </span>
              </div>

              <div className="id-field">
                <label className="id-field-label" htmlFor="id-zip-input">
                  Ship-from ZIP / postal code
                </label>
                <input
                  id="id-zip-input"
                  type="text"
                  className="id-input id-tabular"
                  value={shipFromZipInput}
                  onChange={(e) => setShipFromZipInput(e.target.value)}
                  placeholder="94107"
                  maxLength={16}
                />
                <span className="id-field-hint">
                  Optional — pre-fills shipping origin during seller onboarding.
                </span>
              </div>

              <div className="id-field id-field-full">
                <label className="id-field-label" htmlFor="id-bio-input">
                  Shop bio
                </label>
                <textarea
                  id="id-bio-input"
                  className="id-textarea"
                  value={bioInput}
                  onChange={(e) => setBioInput(e.target.value)}
                  placeholder="Curated vintage & everyday archive pieces. Ships within 1 business day."
                  maxLength={500}
                />
              </div>

              <div className="id-field id-field-full">
                <label className="id-checkline">
                  <input
                    type="checkbox"
                    checked={autoForwardInput}
                    onChange={(e) => setAutoForwardInput(e.target.checked)}
                  />
                  <span>Forward incoming marketplace emails to my personal inbox by default</span>
                </label>
              </div>
            </div>

            <div className="id-form-actions">
              <button type="submit" className="button button-sm" disabled={pending}>
                {pending ? "Saving…" : "Save identity"}
              </button>
              <button
                type="button"
                className="id-text-link"
                disabled={pending}
                onClick={() => setEditingProfile(false)}
              >
                Cancel
              </button>
            </div>
          </form>
        )}
      </section>

      {banner ? (
        <div
          className={`id-banner ${banner.tone === "bad" ? "id-banner-bad" : "id-banner-ok"}`}
          role="status"
          aria-live="polite"
        >
          <span aria-hidden="true">{banner.tone === "bad" ? "✕" : "✓"}</span>
          <span>{banner.text}</span>
        </div>
      ) : null}

      {/* Per-Marketplace Identity Grid */}
      <div className="id-section-head">
        <div>
          <h2 className="id-section-title">Per-marketplace emails &amp; accounts</h2>
          <p className="id-section-sub">
            Every platform gets its own isolated alias email, forwarding switch, 2FA code capture,
            and encrypted Vault credential.
          </p>
        </div>
      </div>

      <section className="id-grid" aria-label="Marketplace alias cards">
        {VAULT_CHANNELS.map((ch) => {
          const alias = aliasByChannel.get(ch);
          const vault = vaultByChannel.get(ch);
          const status = resolvePlatformStatus(alias, vault);
          const isPaused = alias?.status === "paused";
          const isCreating = alias?.status === "creating" || vault?.sessionStatus === "signing_in";
          const isConnected = vault?.sessionStatus === "connected" || alias?.status === "active";

          const latestCodeMsg = initial.messages.find(
            (m) => m.channel === ch && m.extractedCode && !m.readAt
          );

          return (
            <article key={ch} className="id-card">
              <div className="id-card-head">
                <div className="id-card-brand">
                  <ChannelIcon channel={ch} size={22} />
                  <div>
                    <strong className="id-card-name">{CHANNEL_LABEL[ch]}</strong>
                    <span className="id-card-sub">
                      {vault
                        ? `Vault: ${vault.maskedLogin}`
                        : alias?.lastEmailAt
                          ? `Last email ${formatShortTime(alias.lastEmailAt)}`
                          : "Managed separately"}
                    </span>
                  </div>
                </div>
                <span className={`id-pill id-pill-${status.tone}`}>
                  <span aria-hidden="true">{status.symbol}</span> {status.label}
                </span>
              </div>

              {alias ? (
                <div className="id-alias-box">
                  <span className="id-alias-email">{alias.aliasEmail}</span>
                  <button
                    type="button"
                    className="id-copy-btn"
                    onClick={() =>
                      copyText(`alias-${ch}`, alias.aliasEmail, `${CHANNEL_LABEL[ch]} email`)
                    }
                  >
                    {copiedKey === `alias-${ch}` ? "Copied ✓" : "Copy"}
                  </button>
                </div>
              ) : (
                <div className="id-alias-box">
                  <span className="id-alias-placeholder">
                    {buildMarketplaceAliasEmail(currentHandle, ch, currentDomain)}
                  </span>
                  <button
                    type="button"
                    className="id-copy-btn"
                    disabled={pending}
                    onClick={() => handleProvisionOne(ch)}
                  >
                    Generate email
                  </button>
                </div>
              )}

              {latestCodeMsg?.extractedCode ? (
                <div className="id-code-chip" role="status">
                  <span>Unread code</span>
                  <span className="id-code-digits">{latestCodeMsg.extractedCode}</span>
                  <button
                    type="button"
                    className="id-copy-btn"
                    onClick={() =>
                      copyText(
                        `card-code-${ch}`,
                        latestCodeMsg.extractedCode!,
                        `${CHANNEL_LABEL[ch]} code`
                      )
                    }
                  >
                    {copiedKey === `card-code-${ch}` ? "Copied ✓" : "Copy code"}
                  </button>
                </div>
              ) : null}

              {alias ? (
                <div className="id-toggles">
                  <label className="id-switch">
                    <input
                      type="checkbox"
                      checked={alias.forwardEnabled}
                      disabled={pending}
                      onChange={(e) =>
                        handleToggleSetting(ch, { forwardEnabled: e.target.checked })
                      }
                    />
                    <span>Forward mail</span>
                  </label>
                  <label className="id-switch">
                    <input
                      type="checkbox"
                      checked={alias.autoExtractCodes}
                      disabled={pending}
                      onChange={(e) =>
                        handleToggleSetting(ch, { autoExtractCodes: e.target.checked })
                      }
                    />
                    <span>Auto-extract 2FA codes</span>
                  </label>
                  <button
                    type="button"
                    className="id-text-link"
                    disabled={pending}
                    onClick={() => handleToggleSetting(ch, { paused: !isPaused })}
                  >
                    {isPaused ? "Resume alias" : "Pause alias"}
                  </button>
                </div>
              ) : null}

              {(alias?.lastError || vault?.lastError) ? (
                <p className="id-error-note" role="alert">
                  {alias?.lastError ?? vault?.lastError}
                </p>
              ) : null}

              <p className="id-preflight">
                Assisted signup fills your profile &amp; encrypted password in your cloud Chrome
                and pauses cleanly if {VAULT_CHANNEL_SHORT[ch]} asks for a CAPTCHA, phone SMS, or
                payout check.
              </p>

              <div className="id-card-actions">
                <div className="id-card-actions-left">
                  {!isConnected ? (
                    <button
                      type="button"
                      className="button button-sm"
                      disabled={pending}
                      onClick={() => handleAssistedCreate(ch, isCreating)}
                    >
                      {isCreating ? "Finish in cloud browser" : "Create account for me ✨"}
                    </button>
                  ) : (
                    <Link href={`/vault?connect=${ch}`} className="button button-sm button-quiet">
                      Manage in Vault
                    </Link>
                  )}
                </div>

                <Link href={`/vault?connect=${ch}`} className="id-text-link">
                  Already have one? Connect
                </Link>
              </div>
            </article>
          );
        })}
      </section>

      {/* Per-Platform Email Inbox */}
      <div className="id-section-head">
        <div>
          <h2 className="id-section-title">Marketplace email inbox</h2>
          <p className="id-section-sub">
            Verification codes, instant sale alerts, and buyer offers separated by platform.
          </p>
        </div>
      </div>

      <section className="id-inbox-panel" aria-label="Per-platform managed email inbox">
        <div className="id-inbox-bar">
          <div className="id-tabs" role="tablist" aria-label="Filter inbox by marketplace">
            <button
              type="button"
              role="tab"
              aria-selected={inboxChannel === "all"}
              className={`id-tab ${inboxChannel === "all" ? "id-tab-active" : ""}`}
              onClick={() => setInboxChannel("all")}
            >
              <span>All</span>
              {unreadTotal > 0 ? <span className="id-tab-count">{unreadTotal}</span> : null}
            </button>

            {VAULT_CHANNELS.map((ch) => {
              const unread = unreadByChannel.get(ch) ?? 0;
              const isSelected = inboxChannel === ch;
              return (
                <button
                  key={ch}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`id-tab ${isSelected ? "id-tab-active" : ""}`}
                  onClick={() => setInboxChannel(ch)}
                >
                  <ChannelIcon channel={ch} size={14} />
                  <span>{VAULT_CHANNEL_SHORT[ch]}</span>
                  {unread > 0 ? <span className="id-tab-count">{unread}</span> : null}
                </button>
              );
            })}
          </div>

          <div className="id-inbox-controls">
            <label className="id-switch">
              <input
                type="checkbox"
                checked={alertsOnly}
                onChange={(e) => setAlertsOnly(e.target.checked)}
              />
              <span>Codes &amp; alerts only</span>
            </label>
            {visibleUnreadCount > 0 ? (
              <button
                type="button"
                className="id-text-link"
                disabled={pending}
                onClick={handleMarkAllRead}
              >
                Mark all read
              </button>
            ) : null}
          </div>
        </div>

        {visibleMessages.length === 0 ? (
          <div className="id-inbox-empty">
            <strong>
              {inboxChannel === "all"
                ? "No marketplace emails captured yet"
                : `No emails for ${CHANNEL_LABEL[inboxChannel]} yet`}
            </strong>
            Verification codes, sale notifications, and buyer offers sent to your{" "}
            <code>@{currentDomain}</code> addresses appear here automatically with 1-click code
            copy and instant SMS alerts.
          </div>
        ) : (
          <div className="id-msg-list">
            {visibleMessages.map((msg) => {
              const badge = EVENT_BADGE[msg.eventKind];
              const isUnread = !msg.readAt;
              return (
                <div
                  key={msg.id}
                  className={`id-msg-row ${isUnread ? "id-msg-unread" : ""}`}
                >
                  <div className="id-msg-main">
                    <div className="id-msg-meta">
                      {isUnread ? <span className="id-unread-dot" aria-label="Unread" /> : null}
                      <span className="id-msg-channel">
                        <ChannelIcon channel={msg.channel} size={15} />
                        {VAULT_CHANNEL_SHORT[msg.channel]}
                      </span>
                      <span className={`id-pill id-pill-${badge.tone}`}>{badge.label}</span>
                      <span>{msg.fromAddress}</span>
                      <span className="id-tabular">{formatShortTime(msg.receivedAt)}</span>
                    </div>
                    <div className="id-msg-subject">{msg.subject}</div>
                    {msg.snippet ? <p className="id-msg-snippet">{msg.snippet}</p> : null}
                  </div>

                  <div className="id-msg-side">
                    {msg.extractedCode ? (
                      <div className="id-code-chip">
                        <span className="id-code-digits">{msg.extractedCode}</span>
                        <button
                          type="button"
                          className="id-copy-btn"
                          onClick={() =>
                            copyText(
                              `msg-code-${msg.id}`,
                              msg.extractedCode!,
                              `${VAULT_CHANNEL_SHORT[msg.channel]} verification code`
                            )
                          }
                        >
                          {copiedKey === `msg-code-${msg.id}` ? "Copied ✓" : "Copy code"}
                        </button>
                      </div>
                    ) : null}
                    {isUnread ? (
                      <button
                        type="button"
                        className="id-text-link"
                        disabled={pending}
                        onClick={() => handleMarkRead(msg.id)}
                      >
                        Mark read
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <CloudBrowserModal
        open={modalChannel !== null}
        channels={modalChannel ? [modalChannel] : []}
        mode="create_account"
        onClose={() => {
          setModalChannel(null);
          router.refresh();
        }}
        onVerifyChannel={async (ch) => {
          const res = await verifyBrowserSessionSignIn(ch);
          if (res.ok) {
            setBanner({
              tone: "ok",
              text: `Checking your ${CHANNEL_LABEL[ch]} session in the cloud browser now…`,
            });
          } else {
            setBanner({ tone: "bad", text: res.error });
          }
          router.refresh();
        }}
      />
    </div>
  );
}
