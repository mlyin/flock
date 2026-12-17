"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { queueSyncAllConnectedPlatforms } from "@/app/import-actions";
import { CHANNEL_LABEL } from "@/lib/fees";

export default function SyncAllPlatformsButton({
  connectedCount,
  disabled = false,
  compact = false,
}: {
  connectedCount: number;
  disabled?: boolean;
  compact?: boolean;
}) {
  const [pending, start] = useTransition();
  const [feedback, setFeedback] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const router = useRouter();

  const onClick = () => {
    setFeedback(null);
    start(async () => {
      const res = await queueSyncAllConnectedPlatforms();
      if (!res.ok) {
        setFeedback({ tone: "bad", text: res.error });
        return;
      }
      const all = [...res.queued, ...res.alreadyQueued];
      const names = all.map((c) => CHANNEL_LABEL[c]).join(", ");
      setFeedback({
        tone: "ok",
        text:
          res.queued.length > 0
            ? `Syncing ${names} — new listings auto-merge & appear in Closet.`
            : `Already syncing ${names} in your cloud browser.`,
      });
      router.refresh();
    });
  };

  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      <button
        type="button"
        className={compact ? "button button-sm button-quiet" : "button"}
        disabled={pending || disabled}
        onClick={onClick}
        title="Pull active listings from all connected marketplaces into your Closet"
      >
        {pending
          ? "Syncing…"
          : connectedCount > 0
            ? `Sync all connected (${connectedCount})`
            : "Sync all platforms"}
      </button>
      {feedback && (
        <span
          role="status"
          aria-live="polite"
          style={{
            fontSize: 12.5,
            color: feedback.tone === "bad" ? "var(--brick)" : "var(--sage)",
          }}
        >
          {feedback.text}{" "}
          {feedback.tone === "ok" && compact ? (
            <Link href="/import" className="link">
              View sync →
            </Link>
          ) : null}
        </span>
      )}
    </span>
  );
}
