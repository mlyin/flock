"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { addItemReferencePhotos, removeItemPhoto } from "@/app/actions";
import "./item-photos-panel.css";

export type ItemPhotoEntry = {
  id: string;
  url: string;
  role: string;
  isReference: boolean;
};

/**
 * Interactive photo gallery for /items/[id] with 1-click official website
 * reference photo lookup (kept strictly AFTER the seller's real cover photo)
 * and per-photo removal.
 */
export default function ItemPhotosPanel({
  itemId,
  photos,
  fallbackSwatch,
}: {
  itemId: string;
  photos: ItemPhotoEntry[];
  fallbackSwatch?: string | null;
}) {
  const router = useRouter();
  const [busy, start] = useTransition();
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [showUrlInput, setShowUrlInput] = useState(false);
  const [sourceUrl, setSourceUrl] = useState("");
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const refCount = photos.filter((p) => p.isReference).length;
  const canAddMore = refCount < 4 && photos.length < 10;

  function handleFetchRefs(overrideUrl?: string) {
    setFeedback(null);
    start(async () => {
      const res = await addItemReferencePhotos(itemId, {
        count: 3,
        sourceUrl: overrideUrl ?? (sourceUrl.trim() || undefined),
      });
      if (!res.ok) {
        setFeedback({ ok: false, text: res.error });
        setShowUrlInput(true);
      } else {
        const where = res.sourceName || res.sourceDomain || "the product website";
        setFeedback({
          ok: true,
          text: `Added ${res.added} reference photo${res.added === 1 ? "" : "s"} from ${where} (your real photo stays cover #1).`,
        });
        setSourceUrl("");
        setShowUrlInput(false);
        router.refresh();
      }
    });
  }

  function handleRemove(photoId: string) {
    setFeedback(null);
    setRemovingId(photoId);
    start(async () => {
      const res = await removeItemPhoto(photoId);
      setRemovingId(null);
      if (!res.ok) {
        setFeedback({ ok: false, text: res.error });
      } else {
        router.refresh();
      }
    });
  }

  return (
    <div className="ip-wrap">
      {photos.length > 0 ? (
        <div className="shots shots-detail">
          {photos.map((photo, index) => (
            <div key={photo.id} className="shot ip-shot">
              <a href={photo.url} target="_blank" rel="noreferrer" className="ip-shot-link">
                <img src={photo.url} alt={photo.isReference ? "Website reference photo" : photo.role} />
              </a>
              <span className="shot-meta">
                <span className="shot-name">
                  {photo.isReference ? "reference" : index === 0 ? "cover" : photo.role}
                </span>
                {photos.length > 1 && (
                  <button
                    type="button"
                    className="ip-remove-btn"
                    disabled={busy || removingId === photo.id}
                    aria-label={`Remove ${photo.isReference ? "reference " : ""}photo`}
                    title="Remove photo"
                    onClick={() => handleRemove(photo.id)}
                  >
                    ×
                  </button>
                )}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <div className="hero" style={{ background: fallbackSwatch ?? "var(--surface)" }}>
          <span>No photo yet</span>
        </div>
      )}

      {canAddMore && (
        <div className="ip-ref-bar">
          <div className="ip-ref-actions">
            <button
              type="button"
              className="button button-quiet ip-ref-btn"
              disabled={busy}
              onClick={() => handleFetchRefs()}
            >
              {busy && !removingId
                ? "Finding website photos…"
                : refCount > 0
                  ? "Find more website photos"
                  : "Add website reference photos"}
            </button>
            <button
              type="button"
              className="ip-url-toggle"
              disabled={busy}
              onClick={() => setShowUrlInput((v) => !v)}
            >
              {showUrlInput ? "Hide URL" : "Paste product URL"}
            </button>
          </div>

          {showUrlInput && (
            <form
              className="ip-url-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (sourceUrl.trim()) handleFetchRefs(sourceUrl.trim());
              }}
            >
              <input
                type="url"
                value={sourceUrl}
                onChange={(e) => setSourceUrl(e.target.value)}
                placeholder="https://brand.com/products/..."
                disabled={busy}
                className="ip-url-input"
              />
              <button
                type="submit"
                className="button button-quiet"
                disabled={busy || !sourceUrl.trim()}
              >
                Pull photos
              </button>
            </form>
          )}
        </div>
      )}

      {feedback && (
        <p className={feedback.ok ? "ip-msg ip-msg-ok" : "ip-msg ip-msg-err"} role="status">
          {feedback.text}
        </p>
      )}
    </div>
  );
}
