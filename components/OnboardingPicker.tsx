"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import ChannelIcon from "@/components/ChannelIcon";
import type { Channel } from "@/lib/fees";
import { VAULT_CHANNELS, VAULT_CHANNEL_SHORT } from "@/lib/vault";
import { savePreferredChannels } from "@/app/vault-actions";

/**
 * First-time conversational marketplace picker:
 *   "Hey — where do you want to sell clothes?"
 *
 * Saves the seller's preferred marketplaces (synced with iMessage) and takes
 * them straight into `/vault?connect=...` for a single guided one-time sign-in
 * flow — zero LOGIN or VAULT commands needed.
 */
export default function OnboardingPicker({
  initialChannels = [],
}: {
  initialChannels?: Channel[];
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [picked, setPicked] = useState<Channel[]>(initialChannels);
  const [error, setError] = useState<string | null>(null);

  function toggle(ch: Channel) {
    setError(null);
    setPicked((prev) =>
      prev.includes(ch)
        ? prev.filter((c) => c !== ch)
        : VAULT_CHANNELS.filter((c) => prev.includes(c) || c === ch)
    );
  }

  function handleContinue() {
    if (picked.length === 0) {
      setError("Pick at least one marketplace to connect, or skip for now.");
      return;
    }
    setError(null);
    start(async () => {
      const res = await savePreferredChannels(picked);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      router.push(`/vault?connect=${encodeURIComponent(picked.join(","))}`);
    });
  }

  function handleSkip() {
    setError(null);
    start(async () => {
      const res = await savePreferredChannels([]);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      router.refresh();
    });
  }

  return (
    <section className="onboard-card" aria-label="Choose selling marketplaces">
      <div className="onboard-head">
        <h2>Where do you want to sell clothes?</h2>
        <p>
          Pick the marketplaces you use and sign in once. After that, just text a photo — Flock
          keeps your sessions alive automatically.
        </p>
      </div>

      <div className="onboard-chips" role="group" aria-label="Marketplaces">
        {VAULT_CHANNELS.map((ch) => {
          const on = picked.includes(ch);
          return (
            <button
              key={ch}
              type="button"
              aria-pressed={on}
              disabled={pending}
              className={on ? "onboard-chip onboard-chip-on" : "onboard-chip"}
              onClick={() => toggle(ch)}
            >
              <ChannelIcon channel={ch} size={16} />
              <span>{VAULT_CHANNEL_SHORT[ch]}</span>
            </button>
          );
        })}
      </div>

      {error && <p className="onboard-err">{error}</p>}

      <div className="onboard-actions">
        <button
          type="button"
          className="button button-sm"
          disabled={pending}
          onClick={handleContinue}
        >
          {pending
            ? "Opening Vault…"
            : picked.length > 0
              ? `Sign in once (${picked.length}) →`
              : "Continue to one-time sign-in →"}
        </button>
        <button
          type="button"
          className="button button-sm button-quiet"
          disabled={pending}
          onClick={handleSkip}
        >
          Skip for now
        </button>
      </div>
    </section>
  );
}
