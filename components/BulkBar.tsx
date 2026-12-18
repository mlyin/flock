"use client";

import { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  bulkDeleteItems,
  bulkDropPrices,
  bulkMarkSold,
  bulkRelistFresh,
  bulkSetPrice,
  categorizeAndListItems,
  mergeAndListItems,
} from "@/app/actions";
import { CHANNEL_LABEL, type Channel } from "@/lib/fees";

type BusyAction =
  | "merge-list"
  | "merge-only"
  | "list-all"
  | "set-price"
  | "drop"
  | "relist"
  | "sold"
  | "delete"
  | null;

const SOLD_CHANNEL_OPTIONS: Channel[] = [
  "facebook",
  "ebay",
  "depop",
  "poshmark",
  "mercari",
  "vinted",
  "grailed",
  "vestiaire",
  "stockx",
];

/**
 * Contextual bulk bar when 1+ garments are checked in the closet table.
 *
 * Designed for the two real-world reseller workflows:
 *   1. Selected 2+ photos of the same garment -> Merge, categorize & list everywhere (1 click)
 *   2. Selected 1+ garments -> Categorize, price & list everywhere on all platforms (1 click)
 *   3. Safe floor-respecting bulk price drop with inline confirmation
 */
export default function BulkBar({
  selected,
  onClear,
  hasNode = false,
}: {
  selected: string[];
  onClear: () => void;
  /** The seller has an always-on browser to hand fills to (docs/NODES.md). */
  hasNode?: boolean;
}) {
  const [percent, setPercent] = useState("10");
  const [confirmingSetPrice, setConfirmingSetPrice] = useState(false);
  const [targetPrice, setTargetPrice] = useState("");
  const [confirmingDrop, setConfirmingDrop] = useState(false);
  const [confirmingRelist, setConfirmingRelist] = useState(false);
  const [confirmingSold, setConfirmingSold] = useState(false);
  const [soldChannel, setSoldChannel] = useState<Channel>("facebook");
  const [soldPrice, setSoldPrice] = useState("");
  const [delistFacebookToo, setDelistFacebookToo] = useState(true);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [note, setNote] = useState<{ tone: "ok" | "bad"; text: string; itemId?: string } | null>(
    null
  );
  const [pending, start] = useTransition();
  const router = useRouter();

  // Reset pending confirmation whenever selection or percent changes.
  useEffect(() => {
    setConfirmingSetPrice(false);
    setConfirmingDrop(false);
    setConfirmingRelist(false);
    setConfirmingSold(false);
    setConfirmingDelete(false);
  }, [selected.length, percent]);

  if (selected.length === 0 && !note) return null;

  if (selected.length === 0 && note) {
    return (
      <div className="bulkbar" role="region" aria-label="Bulk action result">
        <span
          className={note.tone === "bad" ? "bulkbar-note bulkbar-note-bad" : "bulkbar-note"}
          role="status"
          aria-live="polite"
        >
          {note.tone === "bad" ? "✕ " : "✓ "}
          {note.text}
          {note.itemId && (
            <>
              {" "}
              <Link href={`/items/${note.itemId}`} className="linkbtn">
                Open item →
              </Link>
            </>
          )}
        </span>
        <button type="button" className="linkbtn" onClick={() => setNote(null)}>
          Dismiss
        </button>
      </div>
    );
  }

  const pctNum = Number(percent);
  const pctValid = Number.isFinite(pctNum) && pctNum >= 1 && pctNum <= 89;
  const canMerge = selected.length >= 2;

  const runMerge = (listEverywhere: boolean) => {
    setNote(null);
    setConfirmingDrop(false);
    setBusyAction(listEverywhere ? "merge-list" : "merge-only");
    start(async () => {
      const outcome = await mergeAndListItems(selected, { listEverywhere });
      setBusyAction(null);
      if (!outcome.ok) {
        setNote({ tone: "bad", text: outcome.error });
        return;
      }
      const priceLabel = outcome.askPrice ? ` · $${outcome.askPrice}` : "";
      const parts = [
        `Merged ${outcome.mergedCount} items into "${outcome.title}" (${outcome.category}${priceLabel})`,
      ];
      if (listEverywhere) {
        if (outcome.queued > 0) {
          parts.push(`listing across ${outcome.queued} platforms now`);
        } else if (outcome.queueError) {
          parts.push(`drafted everywhere (${outcome.queueError})`);
        } else {
          parts.push("drafted everywhere");
        }
      } else {
        parts.push("categorized & drafted on every platform");
      }
      setNote({ tone: "ok", text: parts.join(" · "), itemId: outcome.itemId });
      onClear();
      router.refresh();
    });
  };

  const runCategorizeAndList = () => {
    setNote(null);
    setConfirmingDrop(false);
    setBusyAction("list-all");
    start(async () => {
      const outcome = await categorizeAndListItems(selected);
      setBusyAction(null);
      if (!outcome.ok) {
        setNote({ tone: "bad", text: outcome.error });
        return;
      }
      const parts = [
        `${outcome.categorized} ${outcome.categorized === 1 ? "item" : "items"} categorized & drafted`,
      ];
      if (outcome.queued > 0) {
        parts.push(`listing across ${outcome.queued} platform slots now`);
      } else if (outcome.queueError) {
        parts.push(outcome.queueError);
      } else if (outcome.skipped > 0) {
        parts.push(`${outcome.skipped} already queued or live`);
      }
      setNote({ tone: "ok", text: parts.join(" · ") });
      router.refresh();
    });
  };

  const executeSetPrice = () => {
    const parsed = Number(targetPrice.trim());
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 100_000) {
      setNote({ tone: "bad", text: "Enter a valid asking price ($1 to $100,000)." });
      return;
    }
    setNote(null);
    setConfirmingSetPrice(false);
    setBusyAction("set-price");
    start(async () => {
      const outcome = await bulkSetPrice(selected, parsed);
      setBusyAction(null);
      if (!outcome.ok) {
        setNote({ tone: "bad", text: outcome.error });
        return;
      }
      setTargetPrice("");
      const syncMsg =
        outcome.syncedQueued > 0
          ? ` and updating live on ${outcome.syncedChannels.join(", ")} in your cloud browser.`
          : ".";
      setNote({
        tone: "ok",
        text: `Updated ${outcome.changed} ${outcome.changed === 1 ? "item" : "items"} to $${parsed}${syncMsg}`,
      });
      onClear();
      router.refresh();
    });
  };

  const executeDrop = () => {
    if (!pctValid) {
      setNote({ tone: "bad", text: "Enter a drop percentage between 1% and 89%." });
      return;
    }
    setNote(null);
    setConfirmingDrop(false);
    setBusyAction("drop");
    start(async () => {
      const outcome = await bulkDropPrices(selected, pctNum);
      setBusyAction(null);
      if (!outcome.ok) {
        setNote({ tone: "bad", text: outcome.error });
        return;
      }
      const parts = [`${outcome.changed} repriced`];
      if (outcome.syncedQueued > 0) {
        parts.push(`updating live on ${outcome.syncedChannels.join(", ")}`);
      }
      if (outcome.floored > 0) parts.push(`${outcome.floored} stopped at their floor`);
      if (outcome.skipped > 0) parts.push(`${outcome.skipped} left alone`);
      setNote({ tone: "ok", text: parts.join(" · ") });
      router.refresh();
    });
  };

  const executeRelistFresh = () => {
    if (selected.length === 0) return;
    setNote(null);
    setConfirmingRelist(false);
    setBusyAction("relist");
    start(async () => {
      const outcome = await bulkRelistFresh(selected);
      setBusyAction(null);
      if (!outcome.ok) {
        setNote({ tone: "bad", text: outcome.error });
        return;
      }
      setNote({
        tone: "ok",
        text: `Queued delete & fresh repost for ${outcome.items} ${outcome.items === 1 ? "item" : "items"} across ${outcome.channels.join(", ")} (${outcome.queued} ${outcome.queued === 1 ? "listing" : "listings"}).`,
      });
      onClear();
      router.refresh();
    });
  };

  const executeMarkSold = () => {
    if (selected.length === 0) return;
    const trimmedPrice = soldPrice.trim();
    const parsedPrice = trimmedPrice ? Number(trimmedPrice) : null;
    if (trimmedPrice && (!Number.isFinite(parsedPrice) || (parsedPrice ?? 0) <= 0)) {
      setNote({ tone: "bad", text: "Enter a valid sold price (or leave blank to use ask price)." });
      return;
    }
    setNote(null);
    setConfirmingDrop(false);
    setConfirmingDelete(false);
    setBusyAction("sold");
    start(async () => {
      const outcome = await bulkMarkSold(selected, {
        channel: soldChannel,
        soldPrice: parsedPrice,
        delistSoldPlatform: soldChannel === "facebook" && delistFacebookToo,
      });
      setBusyAction(null);
      if (!outcome.ok) {
        setNote({ tone: "bad", text: outcome.error });
        return;
      }
      setConfirmingSold(false);
      setSoldPrice("");
      const chLabel = CHANNEL_LABEL[soldChannel] ?? soldChannel;
      const delistMsg =
        outcome.delistQueued > 0
          ? ` and queued automatic delist on ${outcome.delistChannels.join(", ")} in your cloud browser.`
          : ".";
      setNote({
        tone: "ok",
        text: `Marked ${outcome.soldCount} ${outcome.soldCount === 1 ? "item" : "items"} sold on ${chLabel}${delistMsg}`,
      });
      onClear();
      router.refresh();
    });
  };

  const executeDelete = () => {
    if (selected.length === 0) return;
    setNote(null);
    setConfirmingDrop(false);
    setBusyAction("delete");
    start(async () => {
      const outcome = await bulkDeleteItems(selected, { delistLive: true });
      setBusyAction(null);
      if (!outcome.ok) {
        setConfirmingDelete(false);
        setNote({ tone: "bad", text: outcome.error });
        return;
      }

      setConfirmingDelete(false);
      const delistNote =
        outcome.delistQueued > 0
          ? ` and queued automatic delist on ${outcome.delistChannels.join(", ")} in your cloud browser.`
          : " and removed stored photos.";
      setNote({
        tone: "ok",
        text: `Removed ${outcome.deleted} ${outcome.deleted === 1 ? "item" : "items"}${delistNote}`,
      });
      onClear();
      router.refresh();
    });
  };

  return (
    <div
      className="bulkbar"
      role="region"
      aria-label="Bulk actions"
      onKeyDown={(e) => {
        if (
          e.key === "Escape" &&
          (confirmingSetPrice || confirmingDrop || confirmingRelist || confirmingSold || confirmingDelete)
        ) {
          e.preventDefault();
          setConfirmingSetPrice(false);
          setConfirmingDrop(false);
          setConfirmingRelist(false);
          setConfirmingSold(false);
          setConfirmingDelete(false);
        }
      }}
    >
      <strong className="bulkbar-count">{selected.length} selected</strong>

      {confirmingSetPrice ? (
        <div className="bulkbar-confirm" role="group" aria-label="Set asking price across all platforms">
          <span>
            Set ask price for <strong>{selected.length}</strong>{" "}
            {selected.length === 1 ? "item" : "items"} to
          </span>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "13px" }}>
            <span>$</span>
            <input
              type="number"
              min="1"
              step="0.01"
              placeholder="e.g. 55"
              value={targetPrice}
              aria-label="New asking price"
              onChange={(e) => setTargetPrice(e.target.value)}
              style={{
                width: "90px",
                height: "30px",
                padding: "0 8px",
                borderRadius: "8px",
                border: "1px solid var(--rule)",
                background: "var(--raised)",
                color: "var(--ink)",
                fontSize: "13px",
              }}
            />
          </label>
          <button
            type="button"
            className="button button-sm"
            disabled={pending || !targetPrice.trim()}
            onClick={executeSetPrice}
          >
            {busyAction === "set-price" ? "Updating…" : "Update & sync all platforms"}
          </button>
          <button
            type="button"
            className="button button-sm button-quiet"
            disabled={pending}
            onClick={() => setConfirmingSetPrice(false)}
          >
            Cancel
          </button>
        </div>
      ) : confirmingDrop ? (
        <div className="bulkbar-confirm" role="group" aria-label="Confirm bulk price drop">
          <span>
            Confirm: drop <strong>{selected.length}</strong>{" "}
            {selected.length === 1 ? "item" : "items"} by <strong>{pctNum}%</strong>?
          </span>
          <button type="button" className="button button-sm" disabled={pending} onClick={executeDrop}>
            {busyAction === "drop" ? "Dropping…" : `Confirm −${pctNum}%`}
          </button>
          <button
            type="button"
            className="button button-sm button-quiet"
            disabled={pending}
            onClick={() => setConfirmingDrop(false)}
          >
            Cancel
          </button>
        </div>
      ) : confirmingRelist ? (
        <div className="bulkbar-confirm" role="group" aria-label="Confirm delete and fresh repost">
          <span>
            Delete &amp; repost <strong>{selected.length}</strong>{" "}
            {selected.length === 1 ? "item" : "items"} fresh across live platforms? Resets listing age
            to 0d.
          </span>
          <button
            type="button"
            className="button button-sm"
            disabled={pending}
            onClick={executeRelistFresh}
          >
            {busyAction === "relist" ? "Relisting..." : "Delete & repost fresh"}
          </button>
          <button
            type="button"
            className="button button-sm button-quiet"
            disabled={pending}
            onClick={() => setConfirmingRelist(false)}
          >
            Cancel
          </button>
        </div>
      ) : confirmingSold ? (
        <div className="bulkbar-confirm" role="group" aria-label="Mark selected sold and auto-delist">
          <span>
            Mark <strong>{selected.length}</strong> sold on
          </span>
          <select
            aria-label="Sold platform"
            value={soldChannel}
            onChange={(e) => setSoldChannel(e.target.value as Channel)}
            style={{
              height: "30px",
              padding: "0 8px",
              borderRadius: "8px",
              border: "1px solid var(--rule)",
              background: "var(--raised)",
              color: "var(--ink)",
              fontSize: "13px",
            }}
          >
            {SOLD_CHANNEL_OPTIONS.map((ch) => (
              <option key={ch} value={ch}>
                {CHANNEL_LABEL[ch]}
              </option>
            ))}
          </select>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "13px" }}>
            <span>$</span>
            <input
              type="number"
              min="1"
              step="0.01"
              placeholder="Ask price"
              value={soldPrice}
              aria-label="Sold price (optional)"
              onChange={(e) => setSoldPrice(e.target.value)}
              style={{
                width: "84px",
                height: "30px",
                padding: "0 8px",
                borderRadius: "8px",
                border: "1px solid var(--rule)",
                background: "var(--raised)",
                color: "var(--ink)",
                fontSize: "13px",
              }}
            />
          </label>
          {soldChannel === "facebook" && (
            <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", opacity: 0.9 }}>
              <input
                type="checkbox"
                checked={delistFacebookToo}
                onChange={(e) => setDelistFacebookToo(e.target.checked)}
              />
              <span>Also close FB listing</span>
            </label>
          )}
          <button
            type="button"
            className="button button-sm"
            disabled={pending}
            onClick={executeMarkSold}
          >
            {busyAction === "sold" ? "Marking sold…" : "Mark sold & auto-delist"}
          </button>
          <button
            type="button"
            className="button button-sm button-quiet"
            disabled={pending}
            onClick={() => setConfirmingSold(false)}
          >
            Cancel
          </button>
        </div>
      ) : confirmingDelete ? (
        <div
          className="bulkbar-confirm bulkbar-confirm-danger"
          role="group"
          aria-label="Confirm bulk delete and delist"
        >
          <span>
            Delist &amp; delete <strong>{selected.length}</strong>{" "}
            {selected.length === 1 ? "item" : "items"}? Any live marketplace listings will be ended
            automatically in your cloud browser so everything stays in sync.
          </span>
          <button
            type="button"
            className="button button-sm button-danger"
            disabled={pending}
            onClick={executeDelete}
          >
            {busyAction === "delete"
              ? "Delisting & deleting…"
              : `Delist & delete ${selected.length}`}
          </button>
          <button
            type="button"
            className="button button-sm button-quiet"
            disabled={pending}
            onClick={() => setConfirmingDelete(false)}
          >
            Cancel
          </button>
        </div>
      ) : (
        <>
          {canMerge ? (
            <>
              <button
                type="button"
                className="button button-sm"
                disabled={pending}
                onClick={() => runMerge(true)}
              >
                {busyAction === "merge-list"
                  ? "Merging & listing…"
                  : hasNode
                    ? "Merge, categorize & list everywhere"
                    : "Merge, categorize & draft everywhere"}
              </button>

              <button
                type="button"
                className="pill"
                disabled={pending}
                onClick={() => runMerge(false)}
              >
                {busyAction === "merge-only" ? "Merging…" : "Merge into 1 item"}
              </button>

              <button
                type="button"
                className="pill"
                disabled={pending}
                onClick={runCategorizeAndList}
              >
                {busyAction === "list-all" ? "Categorizing…" : "List separately everywhere"}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="button button-sm"
              disabled={pending}
              onClick={runCategorizeAndList}
            >
              {busyAction === "list-all"
                ? "Categorizing & listing…"
                : hasNode
                  ? "Categorize & list everywhere"
                  : "Categorize & draft everywhere"}
            </button>
          )}

          <button
            type="button"
            className="pill"
            disabled={pending}
            onClick={() => {
              setNote(null);
              setConfirmingDrop(false);
              setConfirmingSold(false);
              setConfirmingDelete(false);
              setConfirmingSetPrice(true);
            }}
          >
            {busyAction === "set-price" ? "Updating…" : "Set price…"}
          </button>

          <label className="bulkbar-drop">
            <span>Drop</span>
            <input
              type="number"
              min="1"
              max="89"
              value={percent}
              aria-label="Price drop percentage"
              onChange={(e) => setPercent(e.target.value)}
            />
            <span>%</span>
          </label>

          <button
            type="button"
            className="pill"
            disabled={pending || !pctValid}
            onClick={() => {
              setConfirmingSetPrice(false);
              setConfirmingSold(false);
              setConfirmingDelete(false);
              setConfirmingDrop(true);
            }}
          >
            {busyAction === "drop" ? "Dropping…" : "Drop price…"}
          </button>

          <button
            type="button"
            className="pill"
            disabled={pending}
            onClick={() => {
              setNote(null);
              setConfirmingSetPrice(false);
              setConfirmingDrop(false);
              setConfirmingSold(false);
              setConfirmingDelete(false);
              setConfirmingRelist(true);
            }}
          >
            {busyAction === "relist" ? "Relisting..." : "Relist fresh…"}
          </button>

          <button
            type="button"
            className="pill"
            disabled={pending}
            onClick={() => {
              setNote(null);
              setConfirmingSetPrice(false);
              setConfirmingDrop(false);
              setConfirmingRelist(false);
              setConfirmingDelete(false);
              setConfirmingSold(true);
            }}
          >
            {busyAction === "sold" ? "Marking sold…" : "Mark sold…"}
          </button>

          <button
            type="button"
            className="pill bulkbar-delete-btn"
            disabled={pending}
            onClick={() => {
              setNote(null);
              setConfirmingSetPrice(false);
              setConfirmingDrop(false);
              setConfirmingSold(false);
              setConfirmingDelete(true);
            }}
          >
            {busyAction === "delete" ? "Deleting…" : "Delist & delete…"}
          </button>
        </>
      )}

      <button type="button" className="linkbtn" onClick={onClear} disabled={pending}>
        Clear selection
      </button>

      {note && (
        <span
          className={note.tone === "bad" ? "bulkbar-note bulkbar-note-bad" : "bulkbar-note"}
          role="status"
          aria-live="polite"
        >
          {note.tone === "bad" ? "✕ " : "✓ "}
          {note.text}
          {note.itemId && (
            <>
              {" "}
              <Link href={`/items/${note.itemId}`} className="linkbtn">
                Open item →
              </Link>
            </>
          )}
        </span>
      )}

      <span className="muted bulkbar-fine">
        {canMerge
          ? "Same item split across rows? Merge combines all photos, categorizes & prices with AI, and lists across every platform in one click."
          : "Categorizes, fills in a suggested ask if blank, writes copy, and lists across all platforms in one click. Deleting automatically ends live marketplace listings."}
      </span>
    </div>
  );
}
