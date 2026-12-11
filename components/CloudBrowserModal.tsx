"use client";

import { useEffect, useState } from "react";
import ChannelIcon from "@/components/ChannelIcon";
import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import { VAULT_CHANNEL_SHORT } from "@/lib/vault";
import "./cloud-browser-modal.css";

export type CloudBrowserModalMode = "sso" | "create_account" | "watch";

export type CloudBrowserModalProps = {
  open: boolean;
  channels: Channel[];
  mode: CloudBrowserModalMode;
  onClose: () => void;
  /** Opens the given marketplace login/signup page inside the live cloud browser. */
  onActivateChannel?: (channel: Channel) => Promise<void> | void;
  /** Triggers session verification once the seller finishes signing in on this channel. */
  onVerifyChannel?: (channel: Channel) => Promise<void> | void;
};

/**
 * Plaid-style inline embedded cloud browser modal (`nodes.sellonflock.com`
 * framed strictly inside `sellonflock.com`).
 *
 * Lets a seller sign into Google or Apple ONCE inside their persistent cloud
 * Chrome and step through multiple marketplaces in ~45 seconds without ever
 * leaving Flock or typing passwords, and handles any one-time CAPTCHA or SMS
 * prompt cleanly in place.
 */
export default function CloudBrowserModal({
  open,
  channels,
  mode,
  onClose,
  onActivateChannel,
  onVerifyChannel,
}: CloudBrowserModalProps) {
  const [stepIdx, setStepIdx] = useState(0);
  const [completed, setCompleted] = useState<Channel[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);

  const channelKey = channels.join(",");

  useEffect(() => {
    if (!open) return;
    setStepIdx(0);
    setCompleted([]);
    setLoaded(false);
    setBusy(false);
  }, [open, channelKey, mode]);

  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  if (!open) return null;

  const current: Channel | null = channels[stepIdx] ?? channels[0] ?? null;
  const nextChannel: Channel | null = channels[stepIdx + 1] ?? null;
  const multi = channels.length > 1;

  const title = !current
    ? "Cloud browser"
    : mode === "create_account"
      ? `Finish ${CHANNEL_LABEL[current]} signup`
      : mode === "watch"
        ? `Cloud browser · ${CHANNEL_LABEL[current]}`
        : `Connect ${CHANNEL_LABEL[current]}`;

  const subtitle =
    mode === "create_account"
      ? "Complete any CAPTCHA or SMS check below — your dedicated email and encrypted Vault password are already pre-filled."
      : stepIdx === 0
        ? multi
          ? "Sign in with Google or Apple once below — your Google session stays signed in so the remaining marketplaces take one tap each."
          : "Sign in with Google or Apple once below — Flock keeps the browser session alive with zero passwords saved."
        : "Your Google session is already active in this browser — tap Continue with Google below, then move on.";

  async function handleJumpTo(idx: number) {
    const target = channels[idx];
    if (!target || busy) return;
    setStepIdx(idx);
    if (onActivateChannel) {
      setBusy(true);
      try {
        await onActivateChannel(target);
      } finally {
        setBusy(false);
      }
    }
  }

  async function handleConfirmStep() {
    if (!current || busy) return;
    setBusy(true);
    try {
      if (onVerifyChannel) {
        await onVerifyChannel(current);
      }
      setCompleted((prev) => (prev.includes(current) ? prev : [...prev, current]));
      if (nextChannel) {
        setStepIdx((i) => i + 1);
        if (onActivateChannel) {
          await onActivateChannel(nextChannel);
        }
      } else {
        onClose();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="cbm-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cbm-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="cbm-sheet">
        <header className="cbm-head">
          <div className="cbm-head-main">
            <div className="cbm-title-row">
              {current && <ChannelIcon channel={current} size={20} />}
              <h2 id="cbm-title" className="cbm-title">
                {title}
              </h2>
              {multi && (
                <span className="cbm-counter">
                  {stepIdx + 1} / {channels.length}
                </span>
              )}
            </div>
            <p className="cbm-sub">{subtitle}</p>
          </div>

          <div className="cbm-head-actions">
            {current && onVerifyChannel && (
              <button
                type="button"
                className="button button-sm"
                disabled={busy}
                onClick={handleConfirmStep}
              >
                {busy
                  ? "Verifying…"
                  : nextChannel
                    ? `I'm signed in · Next: ${VAULT_CHANNEL_SHORT[nextChannel]} →`
                    : "I'm signed in — verify ✓"}
              </button>
            )}
            <a
              href="/api/nodes/launch"
              target="_blank"
              rel="noreferrer"
              className="button button-sm button-quiet"
              title="Open in a full browser tab"
            >
              Pop out ↗
            </a>
            <button
              type="button"
              className="cbm-close"
              onClick={onClose}
              aria-label="Close cloud browser"
            >
              ✕
            </button>
          </div>
        </header>

        {multi && (
          <nav className="cbm-steps" aria-label="Marketplace onboarding steps">
            {channels.map((ch, idx) => {
              const isDone = completed.includes(ch);
              const isCurrent = idx === stepIdx;
              return (
                <button
                  key={ch}
                  type="button"
                  disabled={busy}
                  onClick={() => handleJumpTo(idx)}
                  className={
                    isCurrent
                      ? "cbm-step cbm-step-active"
                      : isDone
                        ? "cbm-step cbm-step-done"
                        : "cbm-step"
                  }
                  aria-current={isCurrent ? "step" : undefined}
                >
                  <span className="cbm-step-num" aria-hidden="true">
                    {isDone ? "✓" : idx + 1}
                  </span>
                  <ChannelIcon channel={ch} size={14} />
                  <span>{VAULT_CHANNEL_SHORT[ch]}</span>
                </button>
              );
            })}
          </nav>
        )}

        <div className="cbm-frame-wrap">
          {!loaded && (
            <div className="cbm-loading" role="status" aria-live="polite">
              <span>Connecting to your private cloud browser…</span>
            </div>
          )}
          <iframe
            src="/api/nodes/launch"
            title={title}
            className="cbm-iframe"
            allow="clipboard-read; clipboard-write"
            onLoad={() => setLoaded(true)}
          />
        </div>
      </div>
    </div>
  );
}
