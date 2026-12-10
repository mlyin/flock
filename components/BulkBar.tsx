"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { bulkDraftListings, bulkDropPrices } from "@/app/actions";
import { queueFillsForItems } from "@/app/node-actions";

/**
 * Act on many garments at once with Bill.com-style action safety.
 *
 * Contextual bar that appears only when rows are selected, validates drop
 * percentages inline, requires an explicit summary confirmation before
 * bulk-repricing money values, and announces outcomes via aria-live.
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
  const [note, setNote] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();

  // Reset pending confirmation whenever selection or percent changes.
  useEffect(() => {
    setConfirmingDrop(false);
  }, [selected.length, percent]);

  if (selected.length === 0) return null;

  const pctNum = Number(percent);
  const pctValid = Number.isFinite(pctNum) && pctNum >= 1 && pctNum <= 89;

  const draft = () => {
    setNote(null);
    setConfirmingDrop(false);
    start(async () => {
      const outcome = await bulkDraftListings(selected);
      if (!outcome.ok) {
        setNote({ tone: "bad", text: outcome.error ?? "That did not work." });
        return;
      }
      setNote({
        tone: "ok",
        text:
          outcome.failed > 0
            ? `${outcome.drafted} drafted · ${outcome.failed} could not be`
            : `${outcome.drafted} drafted on every channel`,
      });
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
    start(async () => {
      const outcome = await bulkDropPrices(selected, pctNum);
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

  const sendToNode = () => {
    setNote(null);
    setConfirmingDrop(false);
    start(async () => {
      const outcome = await queueFillsForItems(selected);
      if (!outcome.ok) {
        setNote({ tone: "bad", text: outcome.error ?? "That did not work." });
        return;
      }
      const parts = [`${outcome.queued} sent to your browser`];
      if (outcome.skipped > 0) {
        parts.push(`${outcome.skipped} skipped (not a draft, already queued, or over your plan's cap)`);
      }
      setNote({ tone: "ok", text: parts.join(" · ") });
      router.refresh();
    });
  };

  return (
    <div
      className="bulkbar"
      role="region"
      aria-label="Bulk actions"
      onKeyDown={(e) => {
        if (e.key === "Escape" && confirmingDrop) {
          e.preventDefault();
          setConfirmingDrop(false);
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
            {pending ? "Dropping…" : `Confirm −${pctNum}%`}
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
      ) : (
        <>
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
            className="button button-sm"
            disabled={pending || !pctValid}
            onClick={() => setConfirmingDrop(true)}
          >
            {pending ? "Dropping…" : "Drop price…"}
          </button>

          <button type="button" className="pill" disabled={pending} onClick={draft}>
            {pending ? "Drafting…" : "Draft listing copy"}
          </button>

          {hasNode && (
            <button type="button" className="pill" disabled={pending} onClick={sendToNode}>
              {pending ? "Sending…" : "Fill in my browser"}
            </button>
          )}
        </>
      )}

      <button type="button" className="linkbtn" onClick={onClear}>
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
        </span>
      )}

      <span className="muted bulkbar-fine">
        Never goes below a garment&apos;s floor. Live listings are repriced here; the marketplace
        still needs the change made on its own form.
        {hasNode &&
          " Filling in your browser is not publishing: Facebook and Mercari wait for you to press their button, and the rest publish only if auto-submit is on."}
      </span>
    </div>
  );
}
