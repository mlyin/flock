"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import ChannelIcon from "@/components/ChannelIcon";
import { getVaultCredentials } from "@/app/vault-actions";
import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import { VAULT_CHANNEL_SHORT } from "@/lib/vault";
import "./cloud-browser-modal.css";

export type CloudBrowserModalMode = "sso" | "create_account" | "watch";

export type ActivateChannelResult = {
  ok: boolean;
  error?: string;
  hasReadyNode?: boolean;
};

export type CloudBrowserModalProps = {
  open: boolean;
  channels: Channel[];
  /** Optional channel to start on when opening a multi-channel list. */
  initialChannel?: Channel;
  mode: CloudBrowserModalMode;
  onClose: () => void;
  /** Opens the given marketplace login/signup page inside the live cloud browser. */
  onActivateChannel?: (channel: Channel) => Promise<ActivateChannelResult | void> | void;
  /** Triggers session verification once the seller finishes signing in on this channel. */
  onVerifyChannel?: (channel: Channel) => Promise<ActivateChannelResult | void> | void;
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
  initialChannel,
  mode,
  onClose,
  onActivateChannel,
  onVerifyChannel,
}: CloudBrowserModalProps) {
  const router = useRouter();
  const [stepIdx, setStepIdx] = useState(0);
  const [completed, setCompleted] = useState<Channel[]>([]);
  const [connectedSet, setConnectedSet] = useState<Set<Channel>>(new Set());
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const channelKey = channels.join(",");
  const wasOpenRef = useRef(false);

  // Only initialize step state when opening the modal (false -> true), so
  // background revalidatePath() refreshes never reset the user's active tab.
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;
    const startIdx = initialChannel ? Math.max(0, channels.indexOf(initialChannel)) : 0;
    setStepIdx(startIdx);
    setCompleted([]);
    setConnectedSet(new Set());
    setLoaded(false);
    setBusy(false);
    setActionError(null);
  }, [open, channelKey, initialChannel, mode, channels]);

  // Poll vault_credentials every 2.5s while the modal is open so the instant
  // worker.mjs auto-detects a completed sign-in, the modal flips to green and
  // invites the seller to keep connecting the next marketplace.
  useEffect(() => {
    if (!open || channels.length === 0) return;
    let alive = true;

    const poll = async () => {
      try {
        const creds = await getVaultCredentials();
        if (!alive) return;
        const nextConnected = new Set<Channel>(
          creds
            .filter((c) => c.sessionStatus === "connected")
            .map((c) => c.channel)
        );
        setConnectedSet(nextConnected);
        setCompleted((prev) => {
          const merged = new Set(prev);
          for (const ch of channels) {
            if (nextConnected.has(ch)) merged.add(ch);
          }
          return merged.size === prev.length ? prev : [...merged];
        });
      } catch {
        // Ignore transient network hiccups while polling.
      }
    };

    void poll();
    const timer = setInterval(() => {
      void poll();
    }, 2_500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [open, channelKey]);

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
  const currentConnected = Boolean(current && connectedSet.has(current));
  const nextUnconnectedIdx = channels.findIndex(
    (ch, idx) => idx !== stepIdx && !connectedSet.has(ch) && !completed.includes(ch)
  );
  const nextChannel: Channel | null =
    nextUnconnectedIdx >= 0
      ? channels[nextUnconnectedIdx]
      : channels[stepIdx + 1] ?? null;
  const multi = channels.length > 1;
  const allDone = channels.length > 0 && channels.every((ch) => connectedSet.has(ch));

  const title = !current
    ? "Cloud browser"
    : mode === "create_account"
      ? `Finish ${CHANNEL_LABEL[current]} signup`
      : mode === "watch"
        ? `Cloud browser · ${CHANNEL_LABEL[current]}`
        : `Connect ${CHANNEL_LABEL[current]}`;

  const subtitle =
    mode === "create_account"
      ? "Complete any CAPTCHA or SMS check below — Flock detects completion automatically so you can keep connecting."
      : stepIdx === 0
        ? multi
          ? "Sign in below — Flock detects login automatically and lets you step through the remaining marketplaces one by one."
          : "Sign in below — Flock detects login automatically and keeps your session alive with zero passwords saved."
        : "Your Google session stays active in this browser — sign in below and Flock will detect it automatically.";

  async function activateAndCheck(target: Channel) {
    if (!onActivateChannel) return;
    setActionError(null);
    const res = await onActivateChannel(target);
    if (res && typeof res === "object") {
      if (!res.ok) {
        setActionError(res.error || `Couldn't open ${CHANNEL_LABEL[target]} in your cloud browser.`);
      } else if (res.hasReadyNode === false) {
        setActionError(
          `Your cloud browser is offline — start it in Settings, then click ${CHANNEL_LABEL[target]} again.`
        );
      }
    }
  }

  async function handleJumpTo(idx: number) {
    const target = channels[idx];
    if (!target || busy) return;
    setStepIdx(idx);
    if (onActivateChannel) {
      setBusy(true);
      try {
        await activateAndCheck(target);
      } finally {
        setBusy(false);
      }
    }
  }

  async function handleAdvanceNext() {
    if (busy) return;
    if (nextUnconnectedIdx >= 0) {
      await handleJumpTo(nextUnconnectedIdx);
      return;
    }
    if (stepIdx + 1 < channels.length) {
      await handleJumpTo(stepIdx + 1);
      return;
    }
    router.refresh();
    onClose();
  }

  async function handleConfirmStep() {
    if (!current || busy) return;
    if (currentConnected) {
      await handleAdvanceNext();
      return;
    }
    setBusy(true);
    setActionError(null);
    try {
      if (onVerifyChannel) {
        const res = await onVerifyChannel(current);
        if (res && typeof res === "object" && !res.ok) {
          setActionError(res.error || `Couldn't verify ${CHANNEL_LABEL[current]} right now.`);
          return;
        }
      }
      setCompleted((prev) => (prev.includes(current) ? prev : [...prev, current]));
      if (nextUnconnectedIdx >= 0) {
        setStepIdx(nextUnconnectedIdx);
        await activateAndCheck(channels[nextUnconnectedIdx]);
      } else if (nextChannel) {
        setStepIdx((i) => i + 1);
        await activateAndCheck(nextChannel);
      } else {
        router.refresh();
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
            {current && (onVerifyChannel || currentConnected) && (
              <button
                type="button"
                className="button button-sm"
                disabled={busy}
                onClick={handleConfirmStep}
              >
                {busy
                  ? "Loading…"
                  : currentConnected
                    ? nextUnconnectedIdx >= 0
                      ? `Keep connecting · ${VAULT_CHANNEL_SHORT[channels[nextUnconnectedIdx]]} →`
                      : "All set — Done ✓"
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

        {actionError && (
          <div className="cbm-live-bar cbm-live-bar-bad" role="alert">
            <span>
              <strong>✕ {actionError}</strong>
            </span>
            {current && onActivateChannel && (
              <button
                type="button"
                className="button button-sm button-quiet"
                disabled={busy}
                onClick={() => handleJumpTo(stepIdx)}
              >
                Retry {VAULT_CHANNEL_SHORT[current]}
              </button>
            )}
          </div>
        )}

        {current && (
          <div
            className={currentConnected ? "cbm-live-bar cbm-live-bar-ok" : "cbm-live-bar"}
            role="status"
            aria-live="polite"
          >
            {currentConnected ? (
              <>
                <span>
                  <strong>✓ {CHANNEL_LABEL[current]} is connected!</strong>{" "}
                  {allDone
                    ? "Every selected marketplace is ready."
                    : nextUnconnectedIdx >= 0
                      ? `Want to keep connecting ${VAULT_CHANNEL_SHORT[channels[nextUnconnectedIdx]]} next?`
                      : "You're ready to upload and list."}
                </span>
                <div className="cbm-live-actions">
                  {nextUnconnectedIdx >= 0 ? (
                    <button
                      type="button"
                      className="button button-sm"
                      disabled={busy}
                      onClick={handleAdvanceNext}
                    >
                      Keep connecting · {VAULT_CHANNEL_SHORT[channels[nextUnconnectedIdx]]} →
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="button button-sm button-quiet"
                    onClick={() => {
                      router.refresh();
                      onClose();
                    }}
                  >
                    {allDone ? "Done ✓" : "Finish for now"}
                  </button>
                </div>
              </>
            ) : (
              <span>
                <span className="cbm-dot" aria-hidden="true" />
                Waiting for you to sign in to <strong>{CHANNEL_LABEL[current]}</strong> — Flock
                detects login automatically once you land inside your account.
              </span>
            )}
          </div>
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
