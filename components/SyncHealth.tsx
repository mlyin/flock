import Link from "next/link";
import type { ChannelHealth } from "@/lib/heartbeat";
import type { SessionAlert } from "@/lib/session-health";
import ChannelIcon from "./ChannelIcon";

/**
 * Says when the always-on node stopped reporting or a Vault marketplace
 * session needs human re-authentication.
 *
 * The only thing on the dashboard whose job is to be noticed by its absence
 * elsewhere. Every failure of an unattended browser — an expired marketplace
 * session, a screen saver occluding Chrome, a macOS update that rebooted the
 * box, a revoked pairing token — presents as silence, and silence looks
 * exactly like a quiet week.
 *
 * Renders nothing while everything is fine. A panel that is always on screen
 * saying "all good" is one nobody reads on the day it says otherwise.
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
  const wrong = health.filter((h) => h.state === "silent" || h.state === "erroring");
  const needsReauth = sessionAlerts.filter((a) => a.state === "needs_reauth");
  if (wrong.length === 0 && needsReauth.length === 0) return null;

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
          </div>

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
                      <a
                        href={alert.launchUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="button button-sm"
                      >
                        Re-sign in ↗
                      </a>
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
    </>
  );
}
