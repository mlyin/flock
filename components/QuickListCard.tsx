"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import ChannelIcon from "./ChannelIcon";
import { estimateItemMarketPrice, priceFromMarket } from "@/app/actions";
import { optIntoHouseSelling } from "@/app/identity-actions";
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

/**
 * Minimal above-the-fold pricing + 1-click List on all platforms card.
 * Keeps the entire item publish flow visible without scrolling.
 */
export default function QuickListCard({
  itemId,
  listPrice,
  floorPrice,
  comps,
  broadUrl,
  rows,
  hasNode,
  connectedChannels,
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
  hasNode: boolean;
  connectedChannels: Channel[];
  canOptInHouse: boolean;
  houseChannels: Channel[];
  sold?: boolean;
}) {
  const router = useRouter();
  const [listingBusy, startListing] = useTransition();
  const [priceBusy, startPricing] = useTransition();
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const fillableDrafts = useMemo(
    () =>
      rows.filter(
        (r): r is QuickListRow & { listingId: string } =>
          r.channel !== "therealreal" &&
          r.channel !== "stockx" &&
          Boolean(r.listingId) &&
          r.status === "draft" &&
          CHANNEL_ACCESS[r.channel] !== "manual" &&
          canFill(r.channel)
      ),
    [rows]
  );

  const liveRows = useMemo(
    () => rows.filter((r) => r.status === "live"),
    [rows]
  );

  const defaultSelected = useMemo(() => {
    const connectedSet = new Set(connectedChannels);
    const connected = fillableDrafts.filter((r) => connectedSet.has(r.channel));
    if (connected.length > 0) return connected.map((r) => r.channel);

    if (canOptInHouse && houseChannels.length > 0) {
      const houseSet = new Set(houseChannels);
      const house = fillableDrafts.filter((r) => houseSet.has(r.channel));
      if (house.length > 0) return house.map((r) => r.channel);
    }

    return fillableDrafts.map((r) => r.channel);
  }, [fillableDrafts, connectedChannels, canOptInHouse, houseChannels]);

  const [picked, setPicked] = useState<Channel[]>(defaultSelected);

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
  const useHouseOnClick =
    canOptInHouse &&
    connectedChannels.length === 0 &&
    selectedDrafts.length > 0 &&
    selectedDrafts.every((d) => houseChannels.includes(d.channel));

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
      if (useHouseOnClick) {
        const opted = await optIntoHouseSelling();
        if (!opted.ok) {
          setFeedback({ ok: false, text: opted.error });
          return;
        }
      }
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
    if (listingBusy) return useHouseOnClick ? "Starting Flock House…" : "Listing now…";
    if (selectedDrafts.length === 0) return "Pick at least 1 platform";
    if (selectedDrafts.length === fillableDrafts.length && fillableDrafts.length > 2) {
      return `List on all ${selectedDrafts.length} platforms →`;
    }
    const names = selectedDrafts.map((d) => CHANNEL_LABEL[d.channel]);
    const listText = names.length <= 2 ? names.join(" & ") : `${selectedDrafts.length} platforms`;
    return useHouseOnClick
      ? `1-click list on ${listText} (Flock House) →`
      : `List on ${listText} →`;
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

      {!sold && (liveRows.length > 0 || fillableDrafts.length > 0) && (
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

      {!sold && fillableDrafts.length > 0 && (hasNode || canOptInHouse) && (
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

      {feedback && (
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
