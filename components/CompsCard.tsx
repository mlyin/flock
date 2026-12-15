"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { usd } from "@/lib/money";
import { MIN_COMPS, type CompStats } from "@/lib/comps";
import { estimateItemMarketPrice, priceFromMarket } from "@/app/actions";

export type StoredComps = CompStats & {
  query?: string;
  reportedTotal?: string | null;
  suggested?: number;
  reasoning?: string;
  source?: "web_comps" | "vision_estimate" | "ebay";
};

/**
 * Automatic server-side resale market price estimate (SellRaze-style).
 *
 * Uses live server-side Google Search resale comps across eBay, Poshmark,
 * Depop, and Grailed (plus completed eBay sales when available) — zero browser
 * extension required.
 */
export default function CompsCard({
  itemId,
  broadUrl,
  stored,
  storedAt,
  currentListPrice = null,
}: {
  itemId: string;
  narrowUrl?: string | null;
  broadUrl?: string | null;
  query?: string | null;
  stored: StoredComps | null;
  storedAt: string | null;
  currentListPrice?: number | null;
}) {
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [estimating, startEstimate] = useTransition();
  const [applying, startApply] = useTransition();
  const router = useRouter();

  const isWebEstimate = Boolean(stored && typeof stored.suggested === "number" && stored.suggested > 0);
  const hasSoldBand = Boolean(stored && stored.n >= MIN_COMPS);
  const hasPrice = isWebEstimate || hasSoldBand;

  const suggestedPrice = isWebEstimate
    ? Math.round(stored!.suggested!)
    : hasSoldBand
      ? Math.round(stored!.median)
      : null;

  const rangeLow = stored ? Math.round(stored.p25 || stored.low) : null;
  const rangeHigh = stored ? Math.round(stored.p75 || stored.high) : null;
  const alreadyMatches =
    suggestedPrice !== null &&
    currentListPrice !== null &&
    Math.round(currentListPrice) === suggestedPrice;

  const handleRefresh = () => {
    setError(null);
    setNote(null);
    startEstimate(async () => {
      const outcome = await estimateItemMarketPrice(itemId, {
        applyPrice: !currentListPrice || currentListPrice <= 0,
      });
      if (!outcome.ok) {
        setError(outcome.error ?? "Couldn't estimate market price right now.");
      } else {
        setNote("Updated from live resale comps.");
      }
      router.refresh();
    });
  };

  const handleApply = () => {
    setError(null);
    setNote(null);
    startApply(async () => {
      const outcome = await priceFromMarket(itemId);
      if (!outcome.ok) {
        setError(outcome.error ?? "Couldn't apply market price.");
      } else if (outcome.price) {
        setNote(`Set asking price to ${usd(outcome.price)}.`);
      }
      router.refresh();
    });
  };

  return (
    <div className={hasPrice ? "notice notice-good" : "notice"}>
      <strong>
        {hasPrice && suggestedPrice !== null
          ? `Suggested list price: ${usd(suggestedPrice)}`
          : "Market price estimate"}
      </strong>

      {hasPrice && suggestedPrice !== null ? (
        <p>
          {rangeLow !== null && rangeHigh !== null && rangeHigh > rangeLow
            ? `Typical resale range ${usd(rangeLow)}–${usd(rangeHigh)}`
            : `Estimated around ${usd(suggestedPrice)}`}
          {stored!.n > 0 ? ` across ${stored!.n} comparable listings` : ""}
          {storedAt ? ` · updated ${storedAt}` : ""}.
          {stored!.reasoning ? ` ${stored!.reasoning}` : ""}
        </p>
      ) : (
        <p>
          Get an instant resale price estimate from live eBay, Poshmark, and Depop comps — no
          browser extension needed.
        </p>
      )}

      {error && <p className="num-neg">{error}</p>}
      {note && <p className="muted">{note}</p>}

      <div className="qrow-actions">
        {hasPrice && suggestedPrice !== null && !alreadyMatches && (
          <button
            type="button"
            className="button button-sm"
            disabled={applying || estimating}
            onClick={handleApply}
          >
            {applying ? "Setting price…" : `Use ${usd(suggestedPrice)}`}
          </button>
        )}

        <button
          type="button"
          className={hasPrice && !alreadyMatches ? "button button-sm button-quiet" : "button button-sm"}
          disabled={estimating || applying}
          onClick={handleRefresh}
        >
          {estimating
            ? "Checking live comps…"
            : hasPrice
              ? "Refresh market comps"
              : "Estimate market price"}
        </button>

        {broadUrl && (
          <a className="linkbtn" href={broadUrl} target="_blank" rel="noreferrer">
            view eBay sold comps ↗
          </a>
        )}
      </div>
    </div>
  );
}
