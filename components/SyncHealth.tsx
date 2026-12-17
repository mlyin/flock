"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  startBrowserSessionSignIn,
  verifyBrowserSessionSignIn,
} from "@/app/vault-actions";
import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import type { ChannelHealth } from "@/lib/heartbeat";
import type { SessionAlert } from "@/lib/session-health";
import ChannelIcon from "./ChannelIcon";
import CloudBrowserModal from "./CloudBrowserModal";

/**
 * Says when the always-on node stopped reporting or a Vault marketplace
 * session needs human re-authentication.
 *
 * Clicking "Re-sign in" immediately queues `open_login` so the cloud browser
 * pre-loads that exact marketplace's login screen inside `CloudBrowserModal`,
 * detects sign-in automatically, and lets the seller keep connecting the rest.
 *
 * Renders nothing while everything is fine.
 */
export default function SyncHealth({
  health,
  sessionAlerts = [],
  hasReadyNode = false,
}: {
  health: ChannelHealth[];
  sessionAlerts?: SessionAlert[];
  hasReadyNode?: boolean;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [modalOpen, setModalOpen] = useState(false);
  const [modalChannels, setModalChannels] = useState<Channel[]>([]);
  const [activeChannel, setActiveChannel] = useState<Channel | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  const wrong = health.filter((h) => h.state === "silent" || h.state === "erroring");
  const needsReauth = sessionAlerts.filter((a) => a.state === "needs_reauth");
  if (!modalOpen && wrong.length === 0 && needsReauth.length === 0) return null;

  const reauthChannels = needsReauth.map((a) => a.channel);

  function openReauthModal(channel: Channel) {
    setError(null);
    setActiveChannel(channel);
    setModalChannels(
      reauthChannels.includes(channel) ? reauthChannels : [channel, ...reauthChannels]
    );
    start(async () => {
      const res = await startBrowserSessionSignIn(channel);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setModalOpen(true);
    });
  }

  return (
    <>
      {needsReauth.length > 0 && (
        <section
          className="delist delist-quiet"
          role="alert"
          aria-label="Marketplace sessions needing re-sign in"
        >
          <div className="delist-head">
            <strong>
              {needsReauth.length === 1
                ? `${needsReauth[0].label} needs you to re-sign in`
                : `${needsReauth.length} marketplaces need you to re-sign in`}
            </strong>
            <p>
              Offers, messages, and sale detection pause while a marketplace session is expired or
              waiting for 2FA. Sign in once and your cloud browser keeps it alive.
            </p>
            {hasReadyNode && needsReauth.length > 1 && (
              <div style={{ marginTop: 10 }}>
                <button
                  type="button"
                  className="button button-sm"
                  disabled={pending}
                  onClick={() => openReauthModal(needsReauth[0].channel)}
                >
                  {pending
                    ? "Loading login page…"
                    : `Sign in to all ${needsReauth.length} one by one →`}
                </button>
              </div>
            )}
          </div>

          {error && (
            <p className="muted" style={{ margin: "6px 0 0" }}>
              {error}
            </p>
          )}

          <ul className="delist-list">
            {needsReauth.map((alert) => (
              <li key={alert.channel}>
                <ChannelIcon channel={alert.channel} />
                <div className="delist-what">
                  <strong>{alert.label}</strong>
                  <span className="muted">{alert.reason}</span>
                </div>
                <div className="delist-actions">
                  {hasReadyNode ? (
                    <>
                      <button
                        type="button"
                        className="button button-sm"
                        disabled={pending}
                        onClick={() => openReauthModal(alert.channel)}
                      >
                        {pending && activeChannel === alert.channel ? "Opening…" : "Re-sign in"}
                      </button>
                      <Link href={alert.vaultUrl} className="pill">
                        Vault
                      </Link>
                    </>
                  ) : (
                    <Link href={alert.vaultUrl} className="button button-sm">
                      Re-sign in
                    </Link>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {wrong.length > 0 && (
        <section className="delist delist-quiet" aria-label="Channel sync health">
          <div className="delist-head">
            <strong>
              {wrong.length === 1
                ? `${wrong[0].label} has stopped syncing`
                : `${wrong.length} channels have stopped syncing`}
            </strong>
            <p>
              Offers, messages and sale detection all ride on these reads. While one is quiet,
              nothing from that marketplace reaches Flock — and it looks the same as a quiet week.
            </p>
          </div>

          <ul className="delist-list">
            {wrong.map((h) => (
              <li key={h.channel}>
                <ChannelIcon channel={h.channel} />
                <div className="delist-what">
                  <strong>{h.label}</strong>
                  <span className="muted">{h.detail}</span>
                </div>
                <div className="delist-actions">
                  <Link href="/connect" className="pill">
                    Check it
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <CloudBrowserModal
        open={modalOpen}
        channels={modalChannels.length > 0 ? modalChannels : reauthChannels}
        initialChannel={activeChannel}
        mode="sso"
        onClose={() => {
          setModalOpen(false);
          router.refresh();
        }}
        onActivateChannel={async (ch) => {
          const res = await startBrowserSessionSignIn(ch);
          if (!res.ok) return { ok: false, error: res.error };
          if (!res.hasReadyNode) {
            return {
              ok: false,
              error: `Cloud browser is offline — start it in Settings, then try ${CHANNEL_LABEL[ch]} again.`,
              hasReadyNode: false,
            };
          }
          return { ok: true, hasReadyNode: true };
        }}
        onVerifyChannel={async (ch) => {
          const res = await verifyBrowserSessionSignIn(ch);
          router.refresh();
          if (!res.ok) return { ok: false, error: res.error };
          return { ok: true, hasReadyNode: res.hasReadyNode };
        }}
      />
    </>
  );
}
