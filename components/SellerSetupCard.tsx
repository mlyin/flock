"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  saveOneTimeSellerSetup,
  type OneTimeSellerSetupView,
} from "@/app/identity-actions";
import "./seller-setup-card.css";

/**
 * Compact one-time seller profile card reused across marketplace account
 * creation, shipping labels, default listing footers, and negotiation floors.
 */
export default function SellerSetupCard({
  initial,
}: {
  initial: OneTimeSellerSetupView;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(!initial.complete);
  const [fullName, setFullName] = useState(initial.fullName);
  const [handle, setHandle] = useState(initial.handle);
  const [email, setEmail] = useState(initial.email);
  const [phone, setPhone] = useState(initial.phone);
  const [street, setStreet] = useState(initial.street);
  const [city, setCity] = useState(initial.city);
  const [state, setState] = useState(initial.state);
  const [zip, setZip] = useState(initial.zip);
  const [defaultFloorPct, setDefaultFloorPct] = useState(String(initial.defaultFloorPct));
  const [shippingNote, setShippingNote] = useState(
    initial.shippingNote || "Ships next business day. Smoke-free home."
  );
  const [status, setStatus] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);

  function handleSave(e: React.FormEvent) {
    e.preventDefault();
    start(async () => {
      setStatus(null);
      const res = await saveOneTimeSellerSetup({
        fullName,
        handle,
        email,
        phone,
        street,
        city,
        state,
        zip,
        defaultFloorPct: Number(defaultFloorPct) || 80,
        shippingNote,
      });
      if (!res.ok) {
        setStatus({ tone: "bad", text: res.error });
        return;
      }
      setHandle(res.setup.handle);
      setStatus({
        tone: "ok",
        text: "Saved — Flock will reuse your profile across new marketplace signups, shipping labels, and auto-negotiation floors.",
      });
      if (res.setup.complete) setOpen(false);
      router.refresh();
    });
  }

  return (
    <section className="setup-card" aria-label="One-time seller setup">
      <div className="setup-head">
        <div>
          <strong className="setup-title">
            One-time seller basics{" "}
            {initial.complete ? (
              <span className="setup-badge setup-badge-ok">✓ Ready</span>
            ) : (
              <span className="setup-badge setup-badge-warn">
                Missing {initial.missing.join(", ")}
              </span>
            )}
          </strong>
          <p className="setup-sub">
            {initial.complete && !open
              ? `${fullName || `@${handle}`} · ${phone || email} · Ships from ${[city, state, zip].filter(Boolean).join(", ") || zip} · Default floor ${defaultFloorPct}%`
              : "Fill once — reused for new marketplace signups, prepaid shipping labels, listing footers, and negotiation floors. Never asks for bank or SSN info."}
          </p>
        </div>

        <button
          type="button"
          className="button button-sm button-quiet"
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "Collapse" : "Edit basics"}
        </button>
      </div>

      {status && (
        <div
          className={status.tone === "bad" ? "setup-banner setup-banner-bad" : "setup-banner setup-banner-ok"}
          role="status"
          aria-live="polite"
        >
          {status.tone === "bad" ? "✕ " : "✓ "}
          {status.text}
        </div>
      )}

      {open && (
        <form onSubmit={handleSave} className="setup-form">
          <div className="setup-grid">
            <label className="setup-field">
              <span>Full name</span>
              <input
                type="text"
                autoComplete="name"
                placeholder="Matthew Yin"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                required
              />
            </label>

            <label className="setup-field">
              <span>Shop handle</span>
              <input
                type="text"
                placeholder="mattycloset"
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
                required
              />
            </label>

            <label className="setup-field">
              <span>Phone number</span>
              <input
                type="tel"
                autoComplete="tel"
                placeholder="(555) 123-4567"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                required
              />
            </label>

            <label className="setup-field">
              <span>Email</span>
              <input
                type="email"
                autoComplete="email"
                placeholder="you@gmail.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </label>

            <label className="setup-field setup-field-wide">
              <span>Ship-from street address</span>
              <input
                type="text"
                autoComplete="street-address"
                placeholder="123 Mercer St, Apt 4B"
                value={street}
                onChange={(e) => setStreet(e.target.value)}
              />
            </label>

            <label className="setup-field">
              <span>City</span>
              <input
                type="text"
                autoComplete="address-level2"
                placeholder="New York"
                value={city}
                onChange={(e) => setCity(e.target.value)}
              />
            </label>

            <label className="setup-field">
              <span>State</span>
              <input
                type="text"
                autoComplete="address-level1"
                placeholder="NY"
                value={state}
                onChange={(e) => setState(e.target.value)}
              />
            </label>

            <label className="setup-field">
              <span>ZIP code</span>
              <input
                type="text"
                autoComplete="postal-code"
                inputMode="numeric"
                placeholder="10012"
                value={zip}
                onChange={(e) => setZip(e.target.value)}
                required
              />
            </label>

            <label className="setup-field">
              <span>Default negotiation floor (% of ask)</span>
              <input
                type="number"
                min={40}
                max={99}
                value={defaultFloorPct}
                onChange={(e) => setDefaultFloorPct(e.target.value)}
              />
            </label>

            <label className="setup-field setup-field-wide">
              <span>Default shipping / listing note</span>
              <input
                type="text"
                placeholder="Ships next business day. Smoke-free home."
                value={shippingNote}
                onChange={(e) => setShippingNote(e.target.value)}
              />
            </label>
          </div>

          <div className="setup-actions">
            <button type="submit" className="button button-sm" disabled={pending}>
              {pending ? "Saving…" : "Save one-time basics"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
