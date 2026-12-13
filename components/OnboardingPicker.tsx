"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import ChannelIcon from "@/components/ChannelIcon";
import CloudBrowserModal from "@/components/CloudBrowserModal";
import { optIntoHouseSelling, startBulkAssistedAccountCreation } from "@/app/identity-actions";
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
  const [houseResult, setHouseResult] = useState<{
    hasReadyHouseNode: boolean;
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

  function handleHouseSelling() {
    if (picked.length === 0) {
      setError("Pick at least one marketplace to list on.");
      return;
    }
    setError(null);
    setCreating(true);
    start(async () => {
      try {
        const saved = await savePreferredChannels(picked);
        if (!saved.ok) {
          setError(saved.error);
          return;
        }
        const res = await optIntoHouseSelling();
        if (!res.ok) {
          setError(res.error);
          return;
        }
        setHouseResult({ hasReadyHouseNode: res.hasReadyHouseNode });
        router.refresh();
      } finally {
        setCreating(false);
      }
    });
  }

  if (houseResult) {
    const names = formatMarketplaceNames(picked);
    return (
      <section className="onboard-card" aria-label="Managed house selling enabled">
        <div className="onboard-head">
          <h2>You&apos;re all set — list from a photo</h2>
          <p>
            Your {names} listings will go out through Flock&apos;s shared house accounts, so you skip
            signup and account setup entirely.{" "}
            {houseResult.hasReadyHouseNode
              ? "Upload your first photo now and Flock will draft, price and list it for you."
              : "Your listings will queue and go out as soon as the shared browser is back online."}{" "}
            If a site ever asks for a human check or a code, Flock pings you here.
          </p>
        </div>
        <div className="onboard-actions">
          <Link href="/add" className="button button-sm">
            Upload your first photo →
          </Link>
          <Link href="/identity" className="button button-sm button-quiet">
            Manage your setup
          </Link>
        </div>
      </section>
    );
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
        <h2>Ready to list — no signup needed</h2>
        <p>
          Flock can list on your behalf with shared house accounts, so you skip creating accounts,
          CAPTCHAs and verification codes. Or use your own accounts if you already have them. Pick
          platforms below — or upload a photo first so Flock can recommend the highest-converting
          marketplaces for your piece.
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
          onClick={handleHouseSelling}
        >
          {pending && creating
            ? "Setting up…"
            : `Use Flock's house accounts — no signup ✨`}
        </button>
        <button
          type="button"
          className="button button-sm button-quiet"
          disabled={pending}
          onClick={handleAutoCreate}
        >
          {pending && creating
            ? "Creating accounts…"
            : picked.length > 0
              ? `Create my own accounts (${picked.length}) →`
              : "Create my own accounts →"}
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
