"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  addItemByHand,
  analyzePhotos,
  categorizeAndListItems,
  deleteInboxPhoto,
} from "@/app/actions";
import type { IdentifyOutcome } from "@/lib/intake";

export type InboxPhoto = {
  id: string;
  url: string;
  bytes: number | null;
  createdAt: string;
};

const kb = (bytes: number | null) =>
  bytes ? `${Math.round(bytes / 1024).toLocaleString()} KB` : "";

/**
 * Photos taken close together are OFFERED as one garment, never assumed to be.
 * Pre-selects the first tight burst; nothing is created until the seller confirms.
 */
const GAP_MS = 90_000;

function suggestFirstGarment(photos: InboxPhoto[]): string[] {
  const sorted = [...photos].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const picked: string[] = [];

  for (const photo of sorted) {
    const previous = sorted[picked.length - 1];
    if (!previous) {
      picked.push(photo.id);
      continue;
    }
    const apart = new Date(photo.createdAt).getTime() - new Date(previous.createdAt).getTime();
    if (apart > GAP_MS) break;
    picked.push(photo.id);
  }

  return picked;
}

type BatchResult =
  | {
      ok: true;
      itemId: string;
      sku: string;
      mode: "everywhere" | "review" | "manual";
      queued?: number;
      skipped?: number;
      queueError?: string;
    }
  | { ok: false; error: string };

export default function InboxClient({
  photos,
  hasReadyNode = false,
}: {
  photos: InboxPhoto[];
  hasReadyNode?: boolean;
}) {
  const ordered = useMemo(
    () => [...photos].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [photos]
  );
  const suggestion = useMemo(() => suggestFirstGarment(ordered), [ordered]);
  const [selected, setSelected] = useState<string[]>(suggestion);
  const [result, setResult] = useState<BatchResult | null>(null);
  const [reading, setReading] = useState(0);
  const [phase, setPhase] = useState<"idle" | "identifying" | "listing" | "manual">("idle");
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  // Keep selection valid as photos are filed into garments or discarded.
  useEffect(() => {
    const available = new Set(ordered.map((p) => p.id));
    setSelected((current) => {
      const pruned = current.filter((id) => available.has(id));
      if (pruned.length > 0) return pruned;
      return current.length === 0 ? [] : suggestFirstGarment(ordered);
    });
  }, [ordered]);

  const toggle = (id: string) =>
    setSelected((current) =>
      current.includes(id) ? current.filter((x) => x !== id) : [...current, id]
    );

  const runIdentifyOnly = (
    action: (ids: string[]) => Promise<IdentifyOutcome>,
    mode: "review" | "manual"
  ) => {
    if (selected.length === 0) return;
    const ids = [...selected];
    setResult(null);
    setReading(ids.length);
    setPhase(mode === "manual" ? "manual" : "identifying");

    startTransition(async () => {
      const outcome = await action(ids);
      setPhase("idle");
      if (outcome.ok) {
        setResult({ ok: true, itemId: outcome.itemId, sku: outcome.sku, mode });
        setSelected([]);
        router.refresh();
      } else {
        setResult({ ok: false, error: outcome.error });
      }
    });
  };

  const runGroupAndListEverywhere = () => {
    if (selected.length === 0) return;
    const ids = [...selected];
    setResult(null);
    setReading(ids.length);
    setPhase("identifying");

    startTransition(async () => {
      const analyzed = await analyzePhotos(ids);
      if (!analyzed.ok) {
        setPhase("idle");
        setResult({ ok: false, error: analyzed.error });
        return;
      }

      setPhase("listing");
      const listed = await categorizeAndListItems([analyzed.itemId]);
      setPhase("idle");
      setSelected([]);
      router.refresh();

      if (!listed.ok) {
        setResult({
          ok: true,
          itemId: analyzed.itemId,
          sku: analyzed.sku,
          mode: "everywhere",
          queued: 0,
          queueError: listed.error,
        });
        return;
      }

      setResult({
        ok: true,
        itemId: analyzed.itemId,
        sku: analyzed.sku,
        mode: "everywhere",
        queued: listed.queued,
        skipped: listed.skipped,
        queueError: listed.queueError,
      });
    });
  };

  const discard = (id: string) =>
    startTransition(async () => {
      await deleteInboxPhoto(id);
      setSelected((current) => current.filter((x) => x !== id));
      router.refresh();
    });

  if (ordered.length === 0) {
    return (
      <div className="studio-empty">
        <strong>No photos waiting to be grouped</strong>
        <p>
          Upload a batch of photos across multiple garments above, then pick the shots that belong
          together to create each garment.
        </p>
      </div>
    );
  }

  return (
    <div className="studio-batch">
      <div className="studio-selectbar">
        <div className="studio-selectbar-info">
          <span className="studio-count">{selected.length}</span>
          <span>
            {selected.length === 1 ? "photo selected" : "photos selected"}
            {selected.length > 0 && (
              <span className="studio-muted"> — grouped into one garment</span>
            )}
          </span>
        </div>

        <div className="studio-selectbar-actions">
          <button
            type="button"
            className="studio-chip-btn"
            onClick={() => setSelected(ordered.map((p) => p.id))}
            disabled={pending}
          >
            Select all ({ordered.length})
          </button>
          {selected.length > 0 && (
            <button
              type="button"
              className="studio-chip-btn"
              onClick={() => setSelected([])}
              disabled={pending}
            >
              Clear
            </button>
          )}
          <button
            type="button"
            className="studio-btn studio-btn-ghost"
            onClick={() => runIdentifyOnly(addItemByHand, "manual")}
            disabled={pending || selected.length === 0}
          >
            Add without AI
          </button>
          <button
            type="button"
            className="studio-btn studio-btn-secondary"
            onClick={() => runIdentifyOnly(analyzePhotos, "review")}
            disabled={pending || selected.length === 0}
          >
            Group &amp; review
          </button>
          <button
            type="button"
            className="studio-btn studio-btn-primary"
            onClick={runGroupAndListEverywhere}
            disabled={pending || selected.length === 0}
          >
            {phase === "identifying"
              ? "Reading photos…"
              : phase === "listing"
                ? "Listing everywhere…"
                : "Group & list everywhere ✨"}
          </button>
        </div>
      </div>

      {pending && phase !== "idle" && (
        <div className="studio-progress" role="status" aria-live="polite">
          <img src="/brand/loader.svg" alt="" width={44} height={44} />
          <div className="studio-progress-copy">
            <strong>
              {phase === "listing"
                ? "Pricing, drafting copy & queueing across marketplaces…"
                : phase === "manual"
                  ? `Grouping ${reading} photo${reading === 1 ? "" : "s"}…`
                  : `Reading ${reading === 1 ? "the photo" : `${reading} photos`}…`}
            </strong>
            <span className="studio-muted">
              {phase === "listing"
                ? "Generating channel-tailored listings and queueing fills on your cloud browser."
                : "Extracting brand, category, size, material, and condition from the garment and tag."}
            </span>
          </div>
        </div>
      )}

      {!pending && result && (
        <div
          className={result.ok ? "studio-result studio-result-ok" : "studio-result studio-result-bad"}
          role="status"
          aria-live="polite"
        >
          {result.ok ? (
            <>
              <div className="studio-result-main">
                <span className="studio-result-tick" aria-hidden>
                  ✓
                </span>
                <div>
                  <strong>
                    {result.sku}{" "}
                    {result.mode === "everywhere" && (result.queued ?? 0) > 0
                      ? `queued across ${result.queued} marketplace${result.queued === 1 ? "" : "s"}`
                      : result.mode === "everywhere"
                        ? "identified, priced & drafted for every marketplace"
                        : "grouped & drafted"}
                  </strong>
                  <p className="studio-muted">
                    {result.queueError
                      ? result.queueError
                      : result.mode === "everywhere" && (result.queued ?? 0) > 0
                        ? "Your cloud browser is filling your connected marketplaces now."
                        : "Open the garment to adjust price or details, or keep grouping the remaining photos."}
                  </p>
                </div>
              </div>
              <div className="studio-result-actions">
                <Link className="studio-btn studio-btn-primary" href={`/items/${result.itemId}`}>
                  Open garment →
                </Link>
                {hasReadyNode && result.mode === "everywhere" && (result.queued ?? 0) > 0 && (
                  <a
                    className="studio-btn studio-btn-secondary"
                    href="/api/nodes/launch"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Watch browser ↗
                  </a>
                )}
              </div>
            </>
          ) : (
            <p className="studio-result-error">{result.error}</p>
          )}
        </div>
      )}

      <div className="studio-batch-grid">
        {ordered.map((photo) => {
          const orderIndex = selected.indexOf(photo.id);
          const on = orderIndex !== -1;
          return (
            <div key={photo.id} className={`studio-pick ${on ? "studio-pick-on" : ""}`}>
              <button
                type="button"
                className="studio-pick-hit"
                onClick={() => toggle(photo.id)}
                aria-pressed={on}
                aria-label={on ? `Deselect photo ${orderIndex + 1}` : "Select photo"}
              >
                <img src={photo.url} alt="" loading="lazy" />
                <span className="studio-pick-badge" aria-hidden>
                  {on ? (orderIndex === 0 ? "Cover" : `${orderIndex + 1}`) : ""}
                </span>
              </button>
              <div className="studio-pick-meta">
                <span className="studio-num studio-muted">{kb(photo.bytes)}</span>
                <button
                  type="button"
                  className="studio-link-quiet"
                  onClick={() => discard(photo.id)}
                  disabled={pending}
                >
                  Discard
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
