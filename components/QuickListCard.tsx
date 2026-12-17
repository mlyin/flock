"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import ChannelIcon from "./ChannelIcon";
import { estimateItemMarketPrice, priceFromMarket } from "@/app/actions";
import { queueFills } from "@/app/node-actions";
import { CHANNEL_ACCESS, CHANNEL_LABEL, canFill, type Channel } from "@/lib/fees";
import { usd } from "@/lib/money";
import type { StoredComps } from "./CompsCard";
import "./quick-list-card.css";

export type QuickListRow = {
  channel: Channel;
  listingId: string | null;
  status: string | null;
  url: string | null;
  price: number | null;
};

export type QuickListJob = {
  id: string;
  channel: Channel;
  status: "queued" | "running" | "filled" | "needs_seller" | "failed";
  error: string | null;
};

/**
 * Minimal above-the-fold pricing + 1-click List on all platforms card.
 * Persists live queued/running job state across refreshes and auto-polls
 * every 5s until every active listing finishes.
 */
export default function QuickListCard({
  itemId,
  listPrice,
  floorPrice,
  comps,
  broadUrl,
  rows,
  activeJobs = [],
  hasNode,
  connectedChannels,
  recommendedChannels = [],
  isGeneralItem = false,
  canOptInHouse,
  houseChannels,
  sold = false,
}: {
  itemId: string;
  listPrice: number | null;
  floorPrice: number | null;
  comps: StoredComps | null;
  broadUrl?: string | null;
  rows: QuickListRow[];
  activeJobs?: QuickListJob[];
  hasNode: boolean;
  connectedChannels: Channel[];
  recommendedChannels?: Channel[];
  isGeneralItem?: boolean;
  canOptInHouse: boolean;
  houseChannels: Channel[];
  sold?: boolean;
}) {
  const router = useRouter();
  const [listingBusy, startListing] = useTransition();
  const [priceBusy, startPricing] = useTransition();
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const inFlightJobs = useMemo(
    () => activeJobs.filter((j) => j.status === "queued" || j.status === "running" || j.status === "filled"),
    [activeJobs]
  );
  const attentionJobs = useMemo(
    () => activeJobs.filter((j) => j.status === "needs_seller" || j.status === "failed"),
    [activeJobs]
  );
  const inFlightByChannel = useMemo(() => {
    const m = new Map<Channel, QuickListJob>();
    for (const j of inFlightJobs) m.set(j.channel, j);
    return m;
  }, [inFlightJobs]);

  // Auto-refresh every 5s while any platform is actively queuing or listing.
  useEffect(() => {
    if (inFlightJobs.length === 0) return;
    const timer = setInterval(() => {
      router.refresh();
    }, 5_000);
    return () => clearInterval(timer);
  }, [inFlightJobs.length, router]);

  const fillableDrafts = useMemo(() => {
    const filtered = rows.filter(
      (r): r is QuickListRow & { listingId: string } =>
        r.channel !== "therealreal" &&
        r.channel !== "stockx" &&
        Boolean(r.listingId) &&
        r.status === "draft" &&
        !inFlightByChannel.has(r.channel) &&
        CHANNEL_ACCESS[r.channel] !== "manual" &&
        canFill(r.channel)
    );
    const rank = new Map<Channel, number>();
    recommendedChannels.forEach((ch, idx) => rank.set(ch, idx));
    return [...filtered].sort((a, b) => {
      const ra = rank.get(a.channel) ?? 99;
      const rb = rank.get(b.channel) ?? 99;
      if (ra !== rb) return ra - rb;
      return 0;
    });
  }, [rows, inFlightByChannel, recommendedChannels]);

  const liveRows = useMemo(
    () => rows.filter((r) => r.status === "live"),
    [rows]
  );

  const defaultSelected = useMemo(() => {
    const connectedSet = new Set(connectedChannels);
    const recSet = new Set(recommendedChannels);
    if (isGeneralItem && recommendedChannels.length > 0) {
      const connectedRec = fillableDrafts.filter(
        (r) => connectedSet.has(r.channel) && recSet.has(r.channel)
      );
      if (connectedRec.length > 0) return connectedRec.map((r) => r.channel);
      const topGeneral = fillableDrafts.filter(
        (r) => r.channel === "ebay" || r.channel === "facebook"
      );
      if (topGeneral.length > 0) return topGeneral.map((r) => r.channel);
    }
    const connected = fillableDrafts.filter((r) => connectedSet.has(r.channel));
    if (connected.length > 0) return connected.map((r) => r.channel);
    return fillableDrafts.map((r) => r.channel);
  }, [fillableDrafts, connectedChannels, recommendedChannels, isGeneralItem]);

  const [picked, setPicked] = useState<Channel[]>(defaultSelected);

  const missingPriorityChannels = useMemo(() => {
    const connectedSet = new Set(connectedChannels);
    const liveSet = new Set(liveRows.map((r) => r.channel));
    const priority: Channel[] = isGeneralItem
      ? ["ebay", "facebook"]
      : recommendedChannels.slice(0, 2);
    return priority.filter(
      (ch) =>
        !connectedSet.has(ch) &&
        !liveSet.has(ch) &&
        ch !== "therealreal" &&
        ch !== "stockx"
    );
  }, [connectedChannels, liveRows, isGeneralItem, recommendedChannels]);

  const suggestedPrice =
    comps && typeof comps.suggested === "number" && comps.suggested > 0
      ? Math.round(comps.suggested)
      : comps && comps.n >= 4 && comps.median > 0
        ? Math.round(comps.median)
        : null;

  const displayPrice = listPrice && listPrice > 0 ? listPrice : suggestedPrice;
  const rangeLow = comps ? Math.round(comps.p25 || comps.low) : null;
  const rangeHigh = comps ? Math.round(comps.p75 || comps.high) : null;
  const showApplySuggested =
    suggestedPrice !== null &&
    (!listPrice || Math.round(listPrice) !== suggestedPrice);

  const selectedDrafts = fillableDrafts.filter((r) => picked.includes(r.channel));
  const needsAccountConnect = connectedChannels.length === 0;

  function toggleChannel(ch: Channel) {
    setFeedback(null);
    setPicked((prev) => (prev.includes(ch) ? prev.filter((c) => c !== ch) : [...prev, ch]));
  }

  function selectAllDrafts() {
    setFeedback(null);
    setPicked(fillableDrafts.map((d) => d.channel));
  }

  function handleRefreshPrice() {
    setFeedback(null);
    startPricing(async () => {
      const res = await estimateItemMarketPrice(itemId, {
        applyPrice: !listPrice || listPrice <= 0,
      });
      if (!res.ok) {
        setFeedback({ ok: false, text: res.error ?? "Couldn't refresh market price." });
      } else if (res.suggested) {
        setFeedback({
          ok: true,
          text: `Updated market estimate to ${usd(res.suggested)}${res.low && res.high ? ` (${usd(res.low)}–${usd(res.high)})` : ""}.`,
        });
      }
      router.refresh();
    });
  }

  function handleApplySuggested() {
    setFeedback(null);
    startPricing(async () => {
      const res = await priceFromMarket(itemId);
      if (!res.ok) {
        setFeedback({ ok: false, text: res.error ?? "Couldn't apply suggested price." });
      } else if (res.price) {
        setFeedback({ ok: true, text: `Set asking price to ${usd(res.price)}.` });
      }
      router.refresh();
    });
  }

  function handleListNow() {
    if (selectedDrafts.length === 0) return;
    setFeedback(null);
    startListing(async () => {
      const res = await queueFills(selectedDrafts.map((d) => d.listingId));
      if (!res.ok) {
        setFeedback({ ok: false, text: res.error ?? "Couldn't queue listings." });
      } else if (res.queued > 0) {
        const names = selectedDrafts.map((d) => CHANNEL_LABEL[d.channel]);
        const label = names.length <= 3 ? names.join(" & ") : `${res.queued} platforms`;
        setFeedback({
          ok: true,
          text: `Queued on ${label} — Flock is listing your item now.`,
        });
      } else {
        setFeedback({ ok: true, text: "Already queued or live on those platforms." });
      }
      router.refresh();
    });
  }

  const ctaLabel = (() => {
    if (listingBusy) return "Listing now…";
    if (selectedDrafts.length === 0) return "Pick at least 1 platform";
    if (selectedDrafts.length === fillableDrafts.length && fillableDrafts.length > 2) {
      return `List on all ${selectedDrafts.length} platforms →`;
    }
    const names = selectedDrafts.map((d) => CHANNEL_LABEL[d.channel]);
    const listText = names.length <= 2 ? names.join(" & ") : `${selectedDrafts.length} platforms`;
    return `List on ${listText} →`;
  })();

  return (
    <section className="ql-card" aria-label="Quick price and 1-click list">
      <div className="ql-price-row">
        <div className="ql-price-main">
          <span className="ql-price-num">
            {displayPrice ? usd(displayPrice) : "Needs price"}
          </span>
          {floorPrice && floorPrice > 0 ? (
            <span className="ql-price-meta">Floor {usd(floorPrice)}</span>
          ) : null}
          {rangeLow && rangeHigh && rangeHigh > rangeLow ? (
            <span className="ql-price-meta">
              Market {usd(rangeLow)}–{usd(rangeHigh)}
            </span>
          ) : null}
        </div>

        <div className="ql-price-actions">
          {showApplySuggested && suggestedPrice !== null && (
            <button
              type="button"
              className="ql-link-btn"
              disabled={priceBusy}
              onClick={handleApplySuggested}
            >
              Use {usd(suggestedPrice)}
            </button>
          )}
          <button
            type="button"
            className="ql-link-btn"
            disabled={priceBusy}
            onClick={handleRefreshPrice}
          >
            {priceBusy ? "Estimating…" : displayPrice ? "Refresh price" : "Estimate price"}
          </button>
          {broadUrl && (
            <a className="ql-link-btn" href={broadUrl} target="_blank" rel="noreferrer">
              eBay comps ↗
            </a>
          )}
        </div>
      </div>

      {comps?.reasoning && <p className="ql-reason">{comps.reasoning}</p>}

      {!sold && (liveRows.length > 0 || inFlightJobs.length > 0 || fillableDrafts.length > 0) && (
        <div className="ql-pills" role="group" aria-label="Select platforms to list on">
          {liveRows.map((r) => (
            <a
              key={`live-${r.channel}`}
              href={r.url || "#"}
              target={r.url ? "_blank" : undefined}
              rel={r.url ? "noreferrer" : undefined}
              className="ql-pill ql-pill-live"
            >
              <ChannelIcon channel={r.channel} size={14} />
              <span>✓ {CHANNEL_LABEL[r.channel]} live</span>
            </a>
          ))}

          {inFlightJobs.map((j) => (
            <span key={`busy-${j.id}`} className="ql-pill ql-pill-busy" role="status">
              <ChannelIcon channel={j.channel} size={14} />
              <span>
                {j.status === "running"
                  ? `Listing ${CHANNEL_LABEL[j.channel]}…`
                  : j.status === "filled"
                    ? `Publishing ${CHANNEL_LABEL[j.channel]}…`
                    : `Queued · ${CHANNEL_LABEL[j.channel]}`}
              </span>
            </span>
          ))}

          {fillableDrafts.map((d) => {
            const on = picked.includes(d.channel);
            return (
              <button
                key={d.channel}
                type="button"
                aria-pressed={on}
                className={on ? "ql-pill ql-pill-on" : "ql-pill"}
                disabled={listingBusy}
                onClick={() => toggleChannel(d.channel)}
              >
                <ChannelIcon channel={d.channel} size={14} />
                <span>{CHANNEL_LABEL[d.channel]}</span>
              </button>
            );
          })}
        </div>
      )}

      {!sold && inFlightJobs.length > 0 && (
        <p className="ql-status ql-status-ok" role="status">
          Actively posting{" "}
          <strong>
            {inFlightJobs.map((j) => CHANNEL_LABEL[j.channel]).join(" & ")}
          </strong>{" "}
          now — this page updates automatically once each listing goes live (usually 2–4 min).
        </p>
      )}

      {!sold &&
        attentionJobs.map((j) => (
          <p key={`attn-${j.id}`} className="ql-status ql-status-err" role="status">
            <strong>{CHANNEL_LABEL[j.channel]}:</strong>{" "}
            {j.error || "Paused — select it above to retry or check your cloud browser."}
          </p>
        ))}

      {!sold && needsAccountConnect && liveRows.length === 0 && inFlightJobs.length === 0 && (
        <div className="ql-cta-row">
          <Link href="/vault?wizard=1" className="button ql-cta-btn">
            Connect your accounts once to 1-click list →
          </Link>
        </div>
      )}

      {!sold &&
        !needsAccountConnect &&
        fillableDrafts.length > 0 &&
        hasNode &&
        (selectedDrafts.length > 0 || inFlightJobs.length === 0) && (
        <div className="ql-cta-row">
          <button
            type="button"
            className="button ql-cta-btn"
            disabled={listingBusy || selectedDrafts.length === 0}
            onClick={handleListNow}
          >
            {ctaLabel}
          </button>
          {fillableDrafts.length > selectedDrafts.length && (
            <button
              type="button"
              className="button button-quiet"
              disabled={listingBusy}
              onClick={selectAllDrafts}
            >
              Select all ({fillableDrafts.length})
            </button>
          )}
        </div>
      )}

      {!sold &&
        !needsAccountConnect &&
        missingPriorityChannels.length > 0 && (
          <div className="ql-connect-nudge">
            <span>
              {isGeneralItem
                ? "General item — best sold on eBay & Facebook Marketplace."
                : "Top recommended marketplace not connected yet."}
            </span>
            <Link
              href={`/vault?connect=${missingPriorityChannels.join(",")}&wizard=1`}
              className="ql-link-btn"
            >
              Connect {missingPriorityChannels.map((c) => CHANNEL_LABEL[c]).join(" & ")} →
            </Link>
          </div>
        )}

      {feedback && inFlightJobs.length === 0 && (
        <p
          className={feedback.ok ? "ql-status ql-status-ok" : "ql-status ql-status-err"}
          role="status"
        >
          {feedback.text}
        </p>
      )}
    </section>
  );
}
