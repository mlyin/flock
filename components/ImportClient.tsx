"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { adoptAllUnmatched, adoptExternalListing, type ExternalListingRow } from "@/app/actions";
import {
  queueCloudClosetImport,
  queueSyncAllConnectedPlatforms,
  type ClosetImportState,
  type ImportTaskStatus,
} from "@/app/import-actions";
import {
  IMPORTABLE_CHANNELS,
  IMPORT_CHANNEL_META,
  type ImportableChannel,
} from "@/lib/closet-import";
import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import { usd } from "@/lib/money";
import ChannelIcon from "./ChannelIcon";

const EMPTY_IMPORT_STATE: ClosetImportState = {
  hasReadyNode: false,
  nodeStatus: null,
  connectedChannels: [],
  tasks: [],
  countsByChannel: {},
  lastSyncByChannel: {},
};

const TASK_STATUS_LABEL: Record<ImportTaskStatus, string> = {
  queued: "Queued",
  running: "Reading closet…",
  done: "Imported",
  needs_seller: "Needs sign-in",
  failed: "Failed",
  cancelled: "Cancelled",
};

function taskBadgeProps(status: ImportTaskStatus): {
  className: string;
  style?: React.CSSProperties;
} {
  switch (status) {
    case "done":
      return { className: "badge badge-listed" };
    case "queued":
    case "running":
    case "needs_seller":
      return { className: "badge badge-aging" };
    case "failed":
      return {
        className: "badge",
        style: {
          background: "var(--brick-soft)",
          color: "var(--brick)",
          borderColor: "var(--brick)",
        },
      };
    case "cancelled":
    default:
      return { className: "badge badge-draft" };
  }
}

function formatShortTime(iso: string | null): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * Bring a closet that already exists into Flock.
 *
 * Supports two complementary read paths:
 *   1. Cloud Browser Import across Depop, eBay, Poshmark, Mercari, Vinted & Grailed
 *      (read-only pixel-worker task running in the seller's persistent cloud browser).
 *   2. Depop Chrome Extension direct reader (when the browser extension is installed).
 */
export default function ImportClient({
  listings,
  importState = EMPTY_IMPORT_STATE,
  depopUsername = "",
}: {
  listings: ExternalListingRow[];
  importState?: ClosetImportState;
  depopUsername?: string;
}) {
  const [installed, setInstalled] = useState(false);
  const [username, setUsername] = useState(depopUsername);
  const [syncing, setSyncing] = useState(false);

  const [selectedChannel, setSelectedChannel] = useState<ImportableChannel>("depop");
  const [cloudHandle, setCloudHandle] = useState(depopUsername);
  const [channelFilter, setChannelFilter] = useState<Channel | "all">("all");

  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  const hasActiveCloudTask = importState.tasks.some(
    (t) => t.status === "queued" || t.status === "running"
  );
  const selectedChannelActive = importState.tasks.some(
    (t) =>
      t.channel === selectedChannel &&
      (t.status === "queued" || t.status === "running")
  );
  const selectedMeta = IMPORT_CHANNEL_META[selectedChannel];

  // Keep existing Depop Chrome-extension postMessage bridge intact.
  useEffect(() => {
    setInstalled(document.documentElement.hasAttribute("data-threader-extension"));

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const d = event.data;
      if (!d || d.source !== "threader-extension") return;

      if (d.type === "ready") setInstalled(true);
      if (d.type === "shop-synced") {
        setSyncing(false);
        if (d.ok) {
          setError(null);
          setStatus(
            `Read ${d.found} listing${d.found === 1 ? "" : "s"}` +
              (d.matched ? ` · ${d.matched} tied to garments you already have` : "")
          );
          router.refresh();
        } else {
          setError(d.error ?? "The read didn't complete.");
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [router]);

  // Live poll while any cloud browser import_closet task is queued or running.
  useEffect(() => {
    if (!hasActiveCloudTask) return;
    let polls = 0;
    const id = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      polls += 1;
      router.refresh();
      if (polls >= 60) window.clearInterval(id);
    }, 4000);
    return () => window.clearInterval(id);
  }, [hasActiveCloudTask, router]);

  const startCloudImport = () => {
    setError(null);
    setStatus(null);
    startTransition(async () => {
      const res = await queueCloudClosetImport(selectedChannel, cloudHandle);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setStatus(
        res.alreadyQueued
          ? `Already syncing your ${CHANNEL_LABEL[res.channel]} closet in your cloud browser — listings auto-merge into Closet as they arrive.`
          : `Queued ${CHANNEL_LABEL[res.channel]} closet sync. Active listings will merge onto existing Closet items and auto-adopt with photos.`
      );
      router.refresh();
    });
  };

  const startSyncAllConnected = () => {
    setError(null);
    setStatus(null);
    startTransition(async () => {
      const res = await queueSyncAllConnectedPlatforms();
      if (!res.ok) {
        setError(res.error);
        return;
      }
      const names = [...res.queued, ...res.alreadyQueued].map((c) => CHANNEL_LABEL[c]).join(", ");
      setStatus(
        res.queued.length > 0
          ? `Syncing all connected platforms (${names}). Duplicates across platforms will merge onto one Closet row and new listings will appear automatically in your Closet.`
          : `Already syncing ${names} in your cloud browser — refreshing automatically as listings arrive.`
      );
      router.refresh();
    });
  };

  const syncWithExtension = () => {
    if (!username.trim()) {
      setError("Which Depop shop? Enter your username.");
      return;
    }
    setSyncing(true);
    setError(null);
    setStatus(null);
    window.postMessage(
      { source: "threader-page", type: "sync-shop", channel: "depop", username: username.trim() },
      window.location.origin
    );
  };

  const allUnmatched = listings.filter((l) => !l.item_id && l.status !== "ended");
  const allMatched = listings.filter((l) => l.item_id);

  const channelsPresent = Array.from(new Set(listings.map((l) => l.channel))).sort((a, b) => {
    const ia = (IMPORTABLE_CHANNELS as readonly string[]).indexOf(a);
    const ib = (IMPORTABLE_CHANNELS as readonly string[]).indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });

  const activeFilter: Channel | "all" =
    channelFilter === "all" || channelsPresent.includes(channelFilter)
      ? channelFilter
      : "all";

  const unmatched =
    activeFilter === "all"
      ? allUnmatched
      : allUnmatched.filter((l) => l.channel === activeFilter);
  const matched =
    activeFilter === "all"
      ? allMatched
      : allMatched.filter((l) => l.channel === activeFilter);

  return (
    <>
      <section aria-labelledby="cloud-import-heading" className="uploader" style={{ display: "block" }}>
        <div
          style={{
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: 14,
            flexWrap: "wrap",
            marginBottom: 16,
          }}
        >
          <div>
            <strong id="cloud-import-heading">Sync all connected platforms</strong>
            <p style={{ maxWidth: "66ch", marginBottom: 0 }}>
              Reads active listings directly from your signed-in cloud browser across eBay,
              Facebook Marketplace, Depop, Poshmark, Mercari, Vinted, and Grailed. Matching items
              across platforms merge onto one Closet row with photos pulled automatically —
              read-only, nothing is edited or deleted on any marketplace.
            </p>
          </div>
          {importState.hasReadyNode && (
            <button
              type="button"
              className="button"
              onClick={startSyncAllConnected}
              disabled={pending || importState.connectedChannels.length === 0}
            >
              {pending
                ? "Queueing sync…"
                : importState.connectedChannels.length > 0
                  ? `Sync all connected (${importState.connectedChannels.length})`
                  : "Connect a platform in Vault first"}
            </button>
          )}
        </div>

        {importState.connectedChannels.length > 0 && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              flexWrap: "wrap",
              marginBottom: 16,
              fontSize: 12.5,
              color: "var(--ink-2)",
            }}
          >
            <span>Ready to sync:</span>
            {importState.connectedChannels.map((ch) => (
              <span
                key={ch}
                className="pill"
                style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "default" }}
              >
                <ChannelIcon channel={ch} size={13} />
                <span>{CHANNEL_LABEL[ch]}</span>
              </span>
            ))}
          </div>
        )}

        <div
          className="filtergroup"
          role="group"
          aria-label="Choose single marketplace to sync"
          style={{ marginBottom: 16 }}
        >
          <span>Single marketplace</span>
          {IMPORTABLE_CHANNELS.map((ch) => {
            const count = importState.countsByChannel[ch]?.total ?? 0;
            const active = selectedChannel === ch;
            return (
              <button
                key={ch}
                type="button"
                className={active ? "pill pill-on" : "pill"}
                aria-pressed={active}
                onClick={() => {
                  setSelectedChannel(ch);
                  setError(null);
                }}
                style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
              >
                <ChannelIcon channel={ch} size={14} />
                <span>{CHANNEL_LABEL[ch]}</span>
                {count > 0 && <span aria-label={`${count} imported`}>({count})</span>}
              </button>
            );
          })}
        </div>

        {importState.hasReadyNode ? (
          <div>
            <div className="qrow-actions" style={{ alignItems: "flex-end", gap: 12 }}>
              {selectedMeta.usesHandle && (
                <label className="field" htmlFor="cloud-import-handle" style={{ minWidth: 240 }}>
                  <span className="field-label">{selectedMeta.handleLabel}</span>
                  <input
                    id="cloud-import-handle"
                    value={cloudHandle}
                    onChange={(e) => setCloudHandle(e.target.value)}
                    placeholder={selectedMeta.handlePlaceholder}
                    spellCheck={false}
                    autoComplete="off"
                  />
                </label>
              )}
              <button
                type="button"
                className="button button-quiet"
                onClick={startCloudImport}
                disabled={pending || selectedChannelActive}
              >
                {selectedChannelActive
                  ? `Syncing ${selectedMeta.label}…`
                  : pending
                    ? "Queueing…"
                    : `Sync ${selectedMeta.label} only`}
              </button>
            </div>
            <p className="muted" style={{ margin: "8px 0 0", fontSize: 12.5 }}>
              {selectedMeta.handleHint} Make sure your {selectedMeta.label} session is connected in{" "}
              <Link href="/vault" className="link">
                Vault
              </Link>
              .
            </p>
          </div>
        ) : (
          <div className="notice notice-warn" style={{ margin: "4px 0 0", maxWidth: "none" }}>
            <strong>Cloud Browser isn&apos;t running yet</strong>
            <p>
              Multi-channel closet import runs inside your persistent cloud browser using your
              saved marketplace sessions.{" "}
              <Link href="/settings" className="link">
                Set up your cloud browser in Settings
              </Link>{" "}
              and{" "}
              <Link href="/vault" className="link">
                connect your marketplaces in Vault
              </Link>
              .
              {!installed && (
                <>
                  {" "}
                  For Depop only, you can also{" "}
                  <Link href="/install" className="link">
                    install the Chrome extension
                  </Link>
                  .
                </>
              )}
            </p>
          </div>
        )}
      </section>

      {installed && (
        <section aria-labelledby="depop-ext-heading" className="uploader">
          <div>
            <strong id="depop-ext-heading">Read your Depop shop (Chrome extension)</strong>
            <p>
              Opens your shop in a background tab in this browser and reads what is live. Nothing
              is changed on Depop.
            </p>
          </div>
          <div className="qrow-actions">
            <label className="field" htmlFor="depop-username">
              <span className="field-label">Depop username</span>
              <input
                id="depop-username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="yumseller21"
                spellCheck={false}
              />
            </label>
            <button
              type="button"
              className="button"
              onClick={syncWithExtension}
              disabled={syncing}
            >
              {syncing ? "Reading…" : "Read my shop"}
            </button>
          </div>
        </section>
      )}

      {error && (
        <div className="notice notice-bad" role="alert">
          <strong>Couldn&apos;t read the shop</strong>
          <p>{error}</p>
        </div>
      )}
      {status && (
        <div className="notice notice-good" role="status" aria-live="polite">
          <strong>{status}</strong>
        </div>
      )}

      {importState.tasks.length > 0 && (
        <section aria-labelledby="recent-imports-heading">
          <div className="sectionhead">
            <h2 id="recent-imports-heading">Recent cloud imports</h2>
            <p aria-live="polite">
              {hasActiveCloudTask
                ? "Checking for updates automatically…"
                : `Last ${importState.tasks.length} run${importState.tasks.length === 1 ? "" : "s"}`}
            </p>
          </div>
          <div className="qlist">
            {importState.tasks.map((task) => {
              const badge = taskBadgeProps(task.status);
              const tsLabel = formatShortTime(task.finishedAt ?? task.claimedAt ?? task.requestedAt);
              return (
                <div key={task.id} className="qrow">
                  <div className="qrow-what">
                    <strong style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                      <ChannelIcon channel={task.channel} size={16} />
                      <span>
                        {CHANNEL_LABEL[task.channel]}
                        {task.handle ? ` · @${task.handle}` : ""}
                      </span>
                    </strong>
                    <span className="qrow-meta">
                      {tsLabel && `${tsLabel}`}
                      {task.status === "done" && task.importedCount !== null
                        ? ` · ${task.importedCount} listing${task.importedCount === 1 ? "" : "s"} read`
                        : ""}
                      {task.status === "done" && task.matchedCount
                        ? ` · ${task.matchedCount} matched`
                        : ""}
                      {task.status === "done" && task.adoptedCount
                        ? ` · ${task.adoptedCount} added to Closet`
                        : ""}
                      {task.error ? ` · ${task.error}` : ""}
                    </span>
                  </div>
                  <div className="qrow-actions" style={{ alignItems: "center" }}>
                    <span className={badge.className} style={badge.style}>
                      {TASK_STATUS_LABEL[task.status]}
                    </span>
                    {task.status === "needs_seller" && (
                      <Link href="/vault" className="pill">
                        Reconnect in Vault
                      </Link>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {listings.length > 0 && (
        <div className="filters" role="region" aria-label="Filter imported listings by marketplace">
          <div className="filtergroup" role="group" aria-label="Channel filter">
            <span>Filter channel</span>
            <button
              type="button"
              className={activeFilter === "all" ? "pill pill-on" : "pill"}
              aria-pressed={activeFilter === "all"}
              onClick={() => setChannelFilter("all")}
            >
              All ({listings.length})
            </button>
            {channelsPresent.map((ch) => {
              const count = listings.filter((l) => l.channel === ch).length;
              const isOn = activeFilter === ch;
              return (
                <button
                  key={ch}
                  type="button"
                  className={isOn ? "pill pill-on" : "pill"}
                  aria-pressed={isOn}
                  onClick={() => setChannelFilter(ch)}
                  style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                >
                  <ChannelIcon channel={ch} size={14} />
                  <span>
                    {CHANNEL_LABEL[ch]} ({count})
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {unmatched.length > 0 && (
        <>
          <div className="sectionhead">
            <h2>Not in Flock yet</h2>
            <p>
              {unmatched.length} listing{unmatched.length === 1 ? "" : "s"}
              {activeFilter !== "all" ? ` on ${CHANNEL_LABEL[activeFilter]}` : ""} · adopting one
              creates the garment with its real URL already attached
            </p>
          </div>

          <div className="review-actions" style={{ marginBottom: 14 }}>
            <button
              type="button"
              className="button"
              disabled={pending}
              onClick={() =>
                startTransition(async () => {
                  const result = await adoptAllUnmatched();
                  setStatus(
                    `Adopted ${result.adopted}. They land unreviewed — the marketplace never told us brand, size or what you paid.`
                  );
                  router.refresh();
                })
              }
            >
              {pending
                ? "Adopting…"
                : activeFilter === "all"
                  ? `Adopt all ${allUnmatched.length}`
                  : `Adopt all ${allUnmatched.length} unmatched`}
            </button>
            <span className="muted">
              Each lands unreviewed. A marketplace gives a title and a price, never brand, size
              or cost basis.
            </span>
          </div>

          <div className="qlist">
            {unmatched.map((l) => (
              <div key={l.id} className="qrow">
                <div className="qrow-what">
                  <strong>{l.title ?? l.external_id}</strong>
                  <span
                    className="qrow-meta"
                    style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
                  >
                    <ChannelIcon channel={l.channel} size={13} />
                    <span>{CHANNEL_LABEL[l.channel]}</span>
                    {l.price !== null && <span>· {usd(l.price)}</span>}
                    {l.status !== "active" && <span>· {l.status}</span>}
                    {l.url && (
                      <>
                        <span>·</span>
                        <a href={l.url} target="_blank" rel="noreferrer" className="link">
                          view
                        </a>
                      </>
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  className="pill"
                  disabled={pending}
                  onClick={() =>
                    startTransition(async () => {
                      const result = await adoptExternalListing(l.id);
                      if (!result.ok) setError(result.error ?? "Couldn't adopt it.");
                      router.refresh();
                    })
                  }
                >
                  Adopt
                </button>
              </div>
            ))}
          </div>
        </>
      )}

      {matched.length > 0 && (
        <>
          <div className="sectionhead">
            <h2>Already in Flock</h2>
            <p>
              {matched.length} tied to a garment
              {activeFilter !== "all" ? ` on ${CHANNEL_LABEL[activeFilter]}` : ""}
            </p>
          </div>
          <div className="qlist">
            {matched.map((l) => (
              <div key={l.id} className="qrow">
                <div className="qrow-what">
                  <strong>{l.title ?? l.external_id}</strong>
                  <span
                    className="qrow-meta"
                    style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
                  >
                    <ChannelIcon channel={l.channel} size={13} />
                    <span>{CHANNEL_LABEL[l.channel]}</span>
                    {l.price !== null && <span>· {usd(l.price)}</span>}
                  </span>
                </div>
                <Link href={`/items/${l.item_id}`} className="pill">
                  Open garment
                </Link>
              </div>
            ))}
          </div>
        </>
      )}

      {listings.length === 0 && (importState.hasReadyNode || installed) && (
        <div className="notice">
          <strong>Nothing read yet</strong>
          <p>
            Pick a marketplace above and press Import via Cloud Browser
            {installed ? " (or enter your Depop username in the extension reader)" : ""}.
            Everything live there appears here, ready to become garments.
          </p>
        </div>
      )}
    </>
  );
}
