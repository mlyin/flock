"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  cancelPickupEvent,
  createCalendarFeed,
  disconnectGoogleCalendar,
  revokeCalendarFeed,
  type CalendarFeedRow,
  type GoogleCalendarStatus,
  type PickupEventRow,
} from "@/app/actions";
import { CHANNEL_LABEL } from "@/lib/fees";
import { shortDate } from "@/lib/money";

function formatPickupTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return d.toLocaleString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return d.toISOString();
  }
}

export default function CalendarFeed({
  feeds,
  googleCalendar,
  pickups = [],
  calendarNotice,
}: {
  feeds: CalendarFeedRow[];
  googleCalendar?: GoogleCalendarStatus;
  pickups?: PickupEventRow[];
  calendarNotice?: string | null;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();

  const create = () =>
    start(async () => {
      setError(null);
      const outcome = await createCalendarFeed();
      if (outcome.ok) setUrl(outcome.url);
      else setError(outcome.error);
      router.refresh();
    });

  const disconnectGoogle = () =>
    start(async () => {
      setError(null);
      const outcome = await disconnectGoogleCalendar();
      if (!outcome.ok) setError(outcome.error ?? "Couldn't disconnect Google Calendar.");
      router.refresh();
    });

  const copy = async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard is blocked in some contexts; the input is selectable anyway.
      setError("Couldn't copy. Select the URL and copy it by hand.");
    }
  };

  return (
    <>
      {calendarNotice === "connected" && (
        <div className="notice notice-good">
          <strong>Google Calendar connected</strong>
          <p>
            Whenever a buyer confirms a pickup time, Flock will book it onto your Google Calendar
            automatically and text you a quick heads-up.
          </p>
        </div>
      )}
      {calendarNotice === "error" && (
        <div className="notice notice-bad">
          <strong>Google Calendar connection failed</strong>
          <p>Please try connecting Google Calendar again.</p>
        </div>
      )}
      {calendarNotice === "no_refresh_token" && (
        <div className="notice notice-bad">
          <strong>Google didn&apos;t grant offline calendar access</strong>
          <p>
            Try clicking Connect Google Calendar again and make sure calendar permission is checked.
          </p>
        </div>
      )}

      <div className="imsg-settings-card" style={{ marginBottom: 14 }}>
        <div>
          <strong>
            {googleCalendar?.connected
              ? `Google Calendar connected${googleCalendar.email ? ` (${googleCalendar.email})` : ""}`
              : "Auto-book pickups to Google Calendar"}
          </strong>
          <p>
            {googleCalendar?.connected
              ? "Finalized local pickups from Facebook Marketplace and other buyers are booked directly onto your primary Google Calendar with your street address only."
              : "Connect once so Flock automatically puts finalized buyer pickups onto your Google Calendar the moment a buyer confirms a time."}
          </p>
          {googleCalendar?.lastError && (
            <p className="muted" style={{ color: "var(--bad)", marginTop: 6 }}>
              Last sync issue: {googleCalendar.lastError}
            </p>
          )}
        </div>
        <div className="syncbar-actions">
          {googleCalendar?.connected ? (
            <>
              <a
                href="/auth/google?calendar=1&next=/settings"
                className="button button-sm button-quiet"
              >
                Reconnect
              </a>
              <button
                type="button"
                className="button button-sm button-quiet"
                disabled={pending}
                onClick={disconnectGoogle}
              >
                Disconnect
              </button>
            </>
          ) : (
            <a href="/auth/google?calendar=1&next=/settings" className="button button-sm">
              Connect Google Calendar
            </a>
          )}
        </div>
      </div>

      {pickups.length > 0 && (
        <div className="qlist" style={{ marginBottom: 14 }}>
          {pickups.map((p) => (
            <div key={p.id} className="qrow">
              <div className="qrow-what">
                <strong>
                  Pickup: {p.item_title} ({p.buyer_handle})
                </strong>
                <span className="qrow-meta">
                  {formatPickupTime(p.scheduled_at)} · {p.pickup_address} ·{" "}
                  {CHANNEL_LABEL[p.channel] ?? p.channel}
                </span>
              </div>
              <div className="qrow-actions">
                {p.google_event_link && (
                  <a
                    href={p.google_event_link}
                    target="_blank"
                    rel="noreferrer"
                    className="pill"
                  >
                    Open in Google Calendar
                  </a>
                )}
                <button
                  type="button"
                  className="pill"
                  disabled={pending}
                  onClick={() =>
                    start(async () => {
                      const out = await cancelPickupEvent(p.id);
                      if (!out.ok) setError(out.error ?? "Couldn't cancel pickup.");
                      router.refresh();
                    })
                  }
                >
                  Remove
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="notice">
        <strong>Subscribable ICS feed (Mac, iPhone, or Google)</strong>
        <p>
          Includes finalized local pickups, shipping deadlines after a sale, expiring offers, and
          consignment end dates. Lands as its own separate calendar that refreshes automatically.
        </p>
      </div>

      {url && (
        <div className="notice notice-good">
          <strong>Your feed URL, copy it now</strong>
          <p>
            This is shown once. Only a hash is stored, so it can&apos;t be shown again. If you lose
            it, revoke it and make another.
          </p>
          <label className="field">
            <input
              readOnly
              value={url}
              onFocus={(e) => e.currentTarget.select()}
              style={{ fontFamily: "var(--mono)", fontSize: 12 }}
            />
          </label>
          <div className="qrow-actions" style={{ marginTop: 8 }}>
            <button type="button" className="button button-sm" onClick={copy}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <p className="muted" style={{ marginTop: 10 }}>
            <strong>On a Mac:</strong> Calendar → File → New Calendar Subscription, paste,
            set Auto-refresh to Every hour.
            <br />
            <strong>On iPhone:</strong> Settings → Apps → Calendar → Calendar Accounts → Add
            Account → Other → Add Subscribed Calendar.
            <br />
            <strong>Google Calendar:</strong> Other calendars → From URL.
          </p>
        </div>
      )}

      {error && (
        <div className="notice notice-bad">
          <strong>Couldn&apos;t do that</strong>
          <p>{error}</p>
        </div>
      )}

      {feeds.length > 0 && (
        <div className="qlist">
          {feeds.map((feed) => (
            <div key={feed.id} className="qrow">
              <div className="qrow-what">
                <strong>{feed.label ?? "Calendar"}</strong>
                <span className="qrow-meta">
                  made {shortDate(feed.created_at)}
                  {feed.last_used_at
                    ? ` · last fetched ${shortDate(feed.last_used_at)}`
                    : " · never fetched"}
                </span>
              </div>
              <button
                type="button"
                className="pill"
                disabled={pending}
                onClick={() =>
                  start(async () => {
                    const outcome = await revokeCalendarFeed(feed.id);
                    if (!outcome.ok) setError(outcome.error ?? "Couldn't revoke it.");
                    setUrl(null);
                    router.refresh();
                  })
                }
              >
                Revoke
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="qrow-actions" style={{ marginTop: 12 }}>
        <button type="button" className="button" disabled={pending} onClick={create}>
          {pending ? "Working…" : feeds.length > 0 ? "Make another URL" : "Create the feed URL"}
        </button>
        {feeds.length > 0 && (
          <span className="muted">
            Anyone with the URL can read these dates. Revoke and remake it if it gets out.
          </span>
        )}
      </div>
    </>
  );
}
