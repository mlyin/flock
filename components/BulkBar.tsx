"use client";

import { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  bulkDeleteItems,
  bulkDropPrices,
  categorizeAndListItems,
  mergeAndListItems,
} from "@/app/actions";

type BusyAction = "merge-list" | "merge-only" | "list-all" | "drop" | "delete" | null;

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
  const [confirmingDrop, setConfirmingDrop] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState<"normal" | "force" | null>(null);
  const [liveBlockedIds, setLiveBlockedIds] = useState<string[]>([]);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [note, setNote] = useState<{ tone: "ok" | "bad"; text: string; itemId?: string } | null>(
    null
  );
  const [pending, start] = useTransition();
  const router = useRouter();

  // Reset pending confirmation whenever selection or percent changes.
  useEffect(() => {
    setConfirmingDrop(false);
    setConfirmingDelete(null);
    setLiveBlockedIds([]);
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
      if (outcome.floored > 0) parts.push(`${outcome.floored} stopped at their floor`);
      if (outcome.skipped > 0) parts.push(`${outcome.skipped} left alone`);
      setNote({ tone: "ok", text: parts.join(" · ") });
      router.refresh();
    });
  };

  const executeDelete = (force = false) => {
    const targetIds = force && liveBlockedIds.length > 0 ? liveBlockedIds : selected;
    if (targetIds.length === 0) return;
    setNote(null);
    setConfirmingDrop(false);
    setBusyAction("delete");
    start(async () => {
      const outcome = await bulkDeleteItems(targetIds, { force });
      setBusyAction(null);
      if (!outcome.ok) {
        if (!force && outcome.error.includes("Still live on")) {
          setLiveBlockedIds(targetIds);
          setConfirmingDelete("force");
        } else {
          setConfirmingDelete(null);
        }
        setNote({ tone: "bad", text: outcome.error });
        return;
      }

      if (outcome.skippedLive.length > 0) {
        const skippedChannels = Array.from(
          new Set(outcome.skippedLive.flatMap((s) => s.channels))
        ).join(", ");
        setLiveBlockedIds(outcome.skippedLive.map((s) => s.id));
        setConfirmingDelete("force");
        setNote({
          tone: "bad",
          text: `Deleted ${outcome.deleted} ${outcome.deleted === 1 ? "item" : "items"} · Skipped ${outcome.skippedLive.length} still live on ${skippedChannels} (deleting from Flock won't take down marketplace listings).`,
        });
        router.refresh();
        return;
      }

      setConfirmingDelete(null);
      setLiveBlockedIds([]);
      setNote({
        tone: "ok",
        text: `Deleted ${outcome.deleted} ${outcome.deleted === 1 ? "item" : "items"} and removed stored photos.`,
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
        if (e.key === "Escape" && (confirmingDrop || confirmingDelete)) {
          e.preventDefault();
          setConfirmingDrop(false);
          setConfirmingDelete(null);
        }
      }}
    >
      <strong className="bulkbar-count">{selected.length} selected</strong>

      {confirmingDrop ? (
        <div className="bulkbar-confirm" role="group" aria-label="Confirm bulk price drop">
          <span>
            Confirm: drop <strong>{selected.length}</strong>{" "}
            {selected.length === 1 ? "item" : "items"} by <strong>{pctNum}%</strong>? Floors are
            never breached.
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
      ) : confirmingDelete ? (
        <div
          className="bulkbar-confirm bulkbar-confirm-danger"
          role="group"
          aria-label="Confirm bulk delete"
        >
          {confirmingDelete === "force" ? (
            <>
              <span>
                <strong>
                  {liveBlockedIds.length || selected.length}{" "}
                  {(liveBlockedIds.length || selected.length) === 1 ? "item is" : "items are"} still
                  marked live.
                </strong>{" "}
                Remove from Flock anyway? (Marketplace listings will stay up until ended.)
              </span>
              <button
                type="button"
                className="button button-sm button-danger"
                disabled={pending}
                onClick={() => executeDelete(true)}
              >
                {busyAction === "delete"
                  ? "Removing…"
                  : `Remove ${liveBlockedIds.length || selected.length} anyway`}
              </button>
            </>
          ) : (
            <>
              <span>
                Permanently delete <strong>{selected.length}</strong>{" "}
                {selected.length === 1 ? "item" : "items"} and their photos? This cannot be undone.
              </span>
              <button
                type="button"
                className="button button-sm button-danger"
                disabled={pending}
                onClick={() => executeDelete(false)}
              >
                {busyAction === "delete"
                  ? "Deleting…"
                  : `Delete ${selected.length} ${selected.length === 1 ? "item" : "items"}`}
              </button>
            </>
          )}
          <button
            type="button"
            className="button button-sm button-quiet"
            disabled={pending}
            onClick={() => {
              setConfirmingDelete(null);
              setLiveBlockedIds([]);
            }}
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
              setConfirmingDelete(null);
              setConfirmingDrop(true);
            }}
          >
            {busyAction === "drop" ? "Dropping…" : "Drop price…"}
          </button>

          <button
            type="button"
            className="pill bulkbar-delete-btn"
            disabled={pending}
            onClick={() => {
              setNote(null);
              setConfirmingDrop(false);
              setConfirmingDelete("normal");
            }}
          >
            {busyAction === "delete" ? "Deleting…" : "Delete…"}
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
          ? "Same garment split across rows? Merge combines all photos, categorizes & prices with AI, and lists across every platform in one click."
          : "Categorizes, fills in a suggested ask & floor if blank, writes copy, and lists across all platforms in one click."}
      </span>
    </div>
  );
}
