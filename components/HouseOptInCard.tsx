"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { optIntoHouseSelling } from "@/app/identity-actions";

/**
 * Compact 1-click switch into Managed House Selling shown when a seller
 * started personal account/Vault setup without a connected marketplace yet.
 */
export default function HouseOptInCard() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function handleSwitch() {
    setError(null);
    start(async () => {
      const res = await optIntoHouseSelling();
      if (!res.ok) {
        setError(res.error);
        return;
      }
      router.refresh();
    });
  }

  return (
    <section className="onboard-card" style={{ marginBottom: 14 }} aria-label="Use Flock house accounts">
      <div className="onboard-head">
        <h2>Skip marketplace signups — use Flock&apos;s house accounts</h2>
        <p>
          List straight through Flock&apos;s already-connected house accounts with zero CAPTCHAs,
          passwords, or browser setup. Your closet, net payouts, and earnings stay in your own
          account.
        </p>
      </div>
      {error && (
        <p className="onboard-error" role="alert">
          {error}
        </p>
      )}
      <div className="onboard-actions">
        <button
          type="button"
          className="button button-sm"
          disabled={pending}
          onClick={handleSwitch}
        >
          {pending ? "Enabling…" : "Use Flock's house accounts — no signup ✨"}
        </button>
      </div>
    </section>
  );
}
