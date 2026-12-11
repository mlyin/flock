"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import ChannelIcon from "@/components/ChannelIcon";
import CloudBrowserModal from "@/components/CloudBrowserModal";
import { startBulkAssistedAccountCreation } from "@/app/identity-actions";
import type { AutoOnboardQueuedAccount } from "@/lib/auto-onboard";
import type { Channel } from "@/lib/fees";
import { VAULT_CHANNELS, VAULT_CHANNEL_SHORT, formatMarketplaceNames } from "@/lib/vault";
import { savePreferredChannels, verifyBrowserSessionSignIn } from "@/app/vault-actions";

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
  const [creating, setCreating] = useState(false);
  const [picked, setPicked] = useState<Channel[]>(initialChannels);
  const [error, setError] = useState<string | null>(null);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [createdResult, setCreatedResult] = useState<{
    handle: string;
    aliasDomain: string;
    queued: AutoOnboardQueuedAccount[];
    alreadyConnected: Channel[];
    hasReadyNode: boolean;
    launchUrl: string;
  } | null>(null);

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
      router.push(`/vault?connect=${encodeURIComponent(picked.join(","))}&wizard=1`);
    });
  }

  function handleAutoCreate() {
    if (picked.length === 0) {
      setError("Pick at least one marketplace to create accounts for.");
      return;
    }
    setError(null);
    setCreating(true);
    start(async () => {
      try {
        const res = await startBulkAssistedAccountCreation(picked);
        if (!res.ok) {
          setError(res.error);
          return;
        }
        setCreatedResult({
          handle: res.handle,
          aliasDomain: res.aliasDomain,
          queued: res.queued,
          alreadyConnected: res.alreadyConnected,
          hasReadyNode: res.hasReadyNode,
          launchUrl: res.launchUrl,
        });
        router.refresh();
      } finally {
        setCreating(false);
      }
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

  if (createdResult) {
    const queuedNames = formatMarketplaceNames(createdResult.queued.map((q) => q.channel));
    return (
      <section className="onboard-card" aria-label="Marketplace accounts queued">
        <div className="onboard-head">
          <h2>
            {createdResult.queued.length > 0
              ? `Creating ${createdResult.queued.length} marketplace account${createdResult.queued.length === 1 ? "" : "s"}`
              : "You're already connected"}
          </h2>
          <p>
            {createdResult.queued.length > 0 ? (
              <>
                Provisioned dedicated emails under{" "}
                <code>
                  {createdResult.handle}.*@{createdResult.aliasDomain}
                </code>{" "}
                and queued signup for <strong>{queuedNames}</strong>. Upload your first photo now —
                listings will auto-resume as soon as each account finishes. If any site asks for a
                CAPTCHA or SMS code, Flock pauses and pings you.
              </>
            ) : (
              "Your selected marketplaces are already connected — upload a photo to start listing."
            )}
          </p>
        </div>

        <div className="onboard-actions">
          <Link href="/add" className="button button-sm">
            Upload your first photo →
          </Link>
          {createdResult.hasReadyNode && createdResult.queued.length > 0 ? (
            <button
              type="button"
              className="button button-sm button-quiet"
              onClick={() => setBrowserOpen(true)}
            >
              Finish in cloud browser
            </button>
          ) : null}
          <Link href="/identity" className="button button-sm button-quiet">
            Manage aliases &amp; setup
          </Link>
        </div>

        <CloudBrowserModal
          open={browserOpen}
          channels={createdResult.queued.map((q) => q.channel)}
          mode="create_account"
          onClose={() => {
            setBrowserOpen(false);
            router.refresh();
          }}
          onVerifyChannel={async (ch) => {
            await verifyBrowserSessionSignIn(ch);
            router.refresh();
          }}
        />
      </section>
    );
  }

  return (
    <section className="onboard-card" aria-label="Choose selling marketplaces">
      <div className="onboard-head">
        <h2>Starting from scratch, or already have accounts?</h2>
        <p>
          We assume you&apos;re starting fresh unless you already sell on a few apps. Pick platforms
          below — or upload a photo first so Flock can recommend the highest-converting marketplaces
          for your piece.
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
          onClick={handleAutoCreate}
        >
          {pending && creating
            ? "Creating accounts…"
            : picked.length > 0
              ? `Create accounts for me (${picked.length}) →`
              : "Create accounts for me →"}
        </button>
        <button
          type="button"
          className="button button-sm button-quiet"
          disabled={pending}
          onClick={handleContinue}
        >
          {pending && !creating
            ? "Opening Vault…"
            : picked.length > 0
              ? `Sign in to existing (${picked.length})`
              : "Sign in to existing"}
        </button>
        <Link href="/add" className="button button-sm button-quiet">
          Upload a photo first →
        </Link>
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
