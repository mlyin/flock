import Link from "next/link";
import { CHANNEL_LABEL, unverifiedChannels } from "@/lib/fees";
import { pct, usdShort } from "@/lib/money";
import type { Summary } from "@/lib/inventory";

/**
 * Calm Stripe/Mercury-style Seller Analytics & Shelf-Age Breakdown.
 *
 * Surfaces data Flock already computes (shelf-aging health, realized channel
 * net margin, actual platform take rate) via progressive disclosure so the main
 * inventory stays calm while resellers get instant operational visibility.
 */
export default function ClosetAnalytics({ summary }: { summary: Summary }) {
  const unverifiedRates = unverifiedChannels();
  const { fresh, active, stale, totalListed } = summary.aging;
  const freshPct = totalListed > 0 ? Math.round((fresh / totalListed) * 100) : 0;
  const activePct = totalListed > 0 ? Math.round((active / totalListed) * 100) : 0;
  const stalePct = totalListed > 0 ? Math.max(0, 100 - freshPct - activePct) : 0;

  return (
    <details className="disclose analytics-panel">
      <summary className="analytics-summary">
        <span>Analytics &amp; take rate by channel</span>
        <span className="analytics-summary-meta">
          {totalListed > 0
            ? `${stale} stale · ${fresh} fresh · ${summary.liveCount} live`
            : "Channel breakdown"}
        </span>
      </summary>

      {totalListed > 0 && (
        <div className="aging-card">
          <div className="aging-head">
            <div>
              <strong>Shelf-age health</strong>
              <span className="muted">
                {" "}
                · {totalListed} active {totalListed === 1 ? "listing" : "listings"}
              </span>
            </div>
            {stale > 0 && (
              <Link href="/?status=stale" className="link aging-cta">
                Review {stale} stale (45d+) →
              </Link>
            )}
          </div>

          <div
            className="aging-bar"
            role="img"
            aria-label={`Shelf age breakdown: ${fresh} fresh (0 to 14 days), ${active} active (15 to 44 days), ${stale} stale (45 or more days)`}
          >
            {fresh > 0 && (
              <span className="aging-seg aging-seg-fresh" style={{ width: `${freshPct}%` }} />
            )}
            {active > 0 && (
              <span className="aging-seg aging-seg-active" style={{ width: `${activePct}%` }} />
            )}
            {stale > 0 && (
              <span className="aging-seg aging-seg-stale" style={{ width: `${stalePct}%` }} />
            )}
          </div>

          <div className="aging-legend">
            <span className="aging-legend-item">
              <i className="aging-swatch aging-seg-fresh" aria-hidden="true" />
              <span>Fresh 0–14d:</span> <strong>{fresh}</strong>
            </span>
            <span className="aging-legend-item">
              <i className="aging-swatch aging-seg-active" aria-hidden="true" />
              <span>Active 15–44d:</span> <strong>{active}</strong>
            </span>
            <span className="aging-legend-item">
              <i className="aging-swatch aging-seg-stale" aria-hidden="true" />
              <span>Stale 45d+:</span> <strong>{stale}</strong>
            </span>
          </div>
        </div>
      )}

      <div className="channels">
        {summary.byChannel.map((c) => (
          <div key={c.channel} className="channelcard">
            <div className="channelcard-head">
              <span className="channelcard-name">{CHANNEL_LABEL[c.channel]}</span>
              <span className="channelcard-net">{usdShort(c.net)}</span>
            </div>
            <div className="takebar" aria-hidden="true">
              <i style={{ width: `${Math.min(100, Math.round(c.takeRate * 100 * 3))}%` }} />
            </div>
            <div className="channelcard-meta">
              <span>
                {c.sold} sold · {c.live} live
              </span>
              <span>{c.gross > 0 ? `${pct(c.takeRate)} take` : "—"}</span>
            </div>
          </div>
        ))}
      </div>

      <p className="prose-fine">
        Take rate is what the platform actually kept, not what it advertises.{" "}
        {unverifiedRates.length > 0 && (
          <>
            {unverifiedRates.length} of these{" "}
            {unverifiedRates.length === 1 ? "rate is" : "rates are"} unverified —{" "}
          </>
        )}
        see{" "}
        <Link href="/fees" className="link">
          the fee table
        </Link>
        .
      </p>
    </details>
  );
}
