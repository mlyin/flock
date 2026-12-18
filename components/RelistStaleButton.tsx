"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { bulkRelistFresh } from "@/app/actions";

export default function RelistStaleButton({ itemId }: { itemId: string }) {
  const [doneText, setDoneText] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();

  const onClick = () => {
    setErrorText(null);
    start(async () => {
      const res = await bulkRelistFresh([itemId]);
      if (!res.ok) {
        setErrorText(res.error);
        return;
      }
      setDoneText(`Relisting (${res.queued})`);
      router.refresh();
    });
  };

  if (doneText) {
    return (
      <span className="relist-inline-done" title="Queued delete and fresh repost in your cloud browser">
        {doneText}
      </span>
    );
  }

  return (
    <button
      type="button"
      className="relist-inline-btn"
      disabled={pending}
      onClick={onClick}
      title={errorText || "Delete stale listings and repost fresh across live platforms"}
    >
      {pending ? "Relisting..." : "Relist"}
    </button>
  );
}
