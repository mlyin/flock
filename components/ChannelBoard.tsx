"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { CHANNELS, CHANNEL_ACCESS, CHANNEL_LABEL, canFill, stockxSearchUrl, type Channel } from "@/lib/fees";
import ChannelIcon from "./ChannelIcon";
import { usd } from "@/lib/money";
import { markListedWithUrl, recordSale, saveListingUrl, unmarkListed } from "@/app/actions";
import { optIntoHouseSelling } from "@/app/identity-actions";
import { queueFills } from "@/app/node-actions";

export type ChannelRow = {
  channel: Channel;
  listingId: string | null;
  status: string | null;
  url: string | null;
  price: number | null;
  net: number | null;
};

/**
 * One row per channel, with the marketplace named rather than abbreviated.
 *
 * This replaces six two-letter chips on the item page. The chips are fine for
 * scanning a table; on the item itself the questions are "where is this live",
 * "what's the link", and "how do I get it onto eBay" — none of which "EB" answers.
 *
 * It also closes the hole that left items stuck at draft: the extension fills a
 * form and stops, the seller publishes on the marketplace, and until now nothing
 * came back to say so.
 */
export default function ChannelBoard({
  item,
  rows,
  catalog,
  hasNode = false,
  connectedChannels = [],
  canOptInHouse = false,
  houseChannels = [],
}: {
  item: string;
  rows: ChannelRow[];
  /** Just enough of the garment to look it up in StockX's catalog. */
  catalog?: { style_code?: string | null; brand?: string | null; title?: string | null };
  /** The seller has an always-on browser (own or Flock House) that can take fills. */
  hasNode?: boolean;
  /** Channels already connected on the seller's active browser (own Vault or Flock House). */
  connectedChannels?: Channel[];
  /** Non-house seller who can 1-click opt into Flock House right from this page. */
  canOptInHouse?: boolean;
  /** Connected channels available on Flock House for 1-click House listing. */
  houseChannels?: Channel[];
}) {
  const [installed, setInstalled] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ channel: Channel; text: string; ok: boolean } | null>(null);
  const [bulkNote, setBulkNote] = useState<{ text: string; ok: boolean } | null>(null);
  const [sending, startSending] = useTransition();
  const router = useRouter();

  // Hand the fill to the cloud browser. The wording is "queued", never "posted":
  // the dashboard's pending panel reports what the worker did, and only the
  // marketplace's own navigation makes it live.
  const sendToNode = (listingId: string, channel: Channel) =>
    startSending(async () => {
      setNote(null);
      setBulkNote(null);
      const outcome = await queueFills([listingId]);
      setNote({
        channel,
        ok: outcome.ok && outcome.queued > 0,
        text: !outcome.ok
          ? outcome.error ?? "That did not work."
          : outcome.queued > 0
            ? `Queued for ${CHANNEL_LABEL[channel]} — your cloud browser will fill and publish it shortly.`
            : "Already queued, or not a draft any more.",
      });
      router.refresh();
    });

  const sendBulkToNode = (listingIds: string[], label: string, enableHouseFirst = false) =>
    startSending(async () => {
      setNote(null);
      setBulkNote(null);
      if (enableHouseFirst) {
        const opted = await optIntoHouseSelling();
        if (!opted.ok) {
          setBulkNote({ ok: false, text: opted.error });
          return;
        }
      }
      const outcome = await queueFills(listingIds);
      setBulkNote({
        ok: outcome.ok && outcome.queued > 0,
        text: !outcome.ok
          ? outcome.error ?? "Couldn't queue those listings."
          : outcome.queued > 0
            ? `Queued ${outcome.queued} listing${outcome.queued === 1 ? "" : "s"} (${label}) — Flock is posting them now.`
            : "Already queued, or no draft listings left to send.",
      });
      router.refresh();
    });

  useEffect(() => {
    const check = () =>
      setInstalled(document.documentElement.hasAttribute("data-threader-extension"));
    check();

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data;
      if (data?.source !== "threader-extension") return;
      if (data.type === "ready") check();

      if (data.type === "filled") {
        setBusy(null);
        const row = rows.find((r) => r.listingId === data.listingId);
        if (!row) return;

        const problems = [...(data.missing ?? []), ...(data.blocked ?? [])];
        setNote({
          channel: row.channel,
          ok: Boolean(data.ok),
          text: data.error
            ? data.error
            : problems.length
              ? `Left for you: ${problems.slice(0, 4).join(", ")}.`
              : "Everything went in — review it there and hit publish.",
        });
        // No prompt here any more: background.js watches this tab and records
        // the URL itself as soon as the marketplace navigates to the listing.
        router.refresh();
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [rows, router]);

  const fill = (listingId: string) => {
    setNote(null);
    setBusy(listingId);
    window.postMessage({ source: "threader-page", type: "fill", listingId }, window.location.origin);
  };

  const byChannel = new Map(rows.map((r) => [r.channel, r]));

  // Hide consignment-only The RealReal unless already live on it.
  const visibleChannels = CHANNELS.filter(
    (ch) => ch !== "therealreal" || byChannel.get(ch)?.status === "live"
  );

  const fillableDrafts = visibleChannels
    .map((ch) => byChannel.get(ch))
    .filter(
      (r): r is ChannelRow & { listingId: string } =>
        Boolean(r?.listingId) &&
        r?.status === "draft" &&
        r.channel !== "stockx" &&
        CHANNEL_ACCESS[r.channel] !== "manual" &&
        canFill(r.channel)
    );

  const connectedSet = new Set(connectedChannels);
  const connectedDrafts = fillableDrafts.filter((r) => connectedSet.has(r.channel));
  const houseSet = new Set(houseChannels);
  const houseDrafts = fillableDrafts.filter((r) => houseSet.has(r.channel));

  const formatListLabel = (list: Array<{ channel: Channel }>) => {
    const names = list.map((r) => CHANNEL_LABEL[r.channel]);
    if (names.length <= 3) return names.join(" & ");
    return `${names.length} marketplaces`;
  };

  const showOneClickBar =
    fillableDrafts.length > 0 && (hasNode || (canOptInHouse && houseDrafts.length > 0));

  return (
    <div className="board">
      {showOneClickBar && (
        <div
          className="boardrow"
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            paddingBottom: 14,
          }}
        >
          <div>
            <strong>1-click list</strong>
            <div className="muted" style={{ fontSize: 13 }}>
              {connectedDrafts.length > 0
                ? `Ready to post automatically to ${formatListLabel(connectedDrafts)}.`
                : canOptInHouse && houseDrafts.length > 0
                  ? `Post right away through Flock's connected house accounts (${formatListLabel(houseDrafts)}) — zero signup.`
                  : "Send your drafts straight to your cloud browser to list."}
            </div>
          </div>
          <div className="boardrow-act">
            {hasNode && connectedDrafts.length > 0 ? (
              <>
                <button
                  type="button"
                  className="button button-sm"
                  disabled={sending}
                  onClick={() =>
                    sendBulkToNode(
                      connectedDrafts.map((d) => d.listingId),
                      formatListLabel(connectedDrafts)
                    )
                  }
                >
                  {sending
                    ? "Queuing…"
                    : `List on ${formatListLabel(connectedDrafts)} →`}
                </button>
                {fillableDrafts.length > connectedDrafts.length && (
                  <button
                    type="button"
                    className="button button-sm button-quiet"
                    disabled={sending}
                    onClick={() =>
                      sendBulkToNode(
                        fillableDrafts.map((d) => d.listingId),
                        `all ${fillableDrafts.length} marketplaces`
                      )
                    }
                  >
                    List all ({fillableDrafts.length})
                  </button>
                )}
              </>
            ) : canOptInHouse && houseDrafts.length > 0 ? (
              <>
                <button
                  type="button"
                  className="button button-sm"
                  disabled={sending}
                  onClick={() =>
                    sendBulkToNode(
                      houseDrafts.map((d) => d.listingId),
                      formatListLabel(houseDrafts),
                      true
                    )
                  }
                >
                  {sending
                    ? "Starting Flock House…"
                    : `List on ${formatListLabel(houseDrafts)} with Flock House →`}
                </button>
                {hasNode && (
                  <button
                    type="button"
                    className="button button-sm button-quiet"
                    disabled={sending}
                    onClick={() =>
                      sendBulkToNode(
                        fillableDrafts.map((d) => d.listingId),
                        `all ${fillableDrafts.length} marketplaces`
                      )
                    }
                  >
                    Use my browser ({fillableDrafts.length})
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                className="button button-sm"
                disabled={sending}
                onClick={() =>
                  sendBulkToNode(
                    fillableDrafts.map((d) => d.listingId),
                    `all ${fillableDrafts.length} marketplaces`
                  )
                }
              >
                {sending ? "Queuing…" : `List everywhere (${fillableDrafts.length}) →`}
              </button>
            )}
          </div>
          {bulkNote && (
            <div
              className={bulkNote.ok ? "chipnote chipnote-ok" : "chipnote chipnote-bad"}
              style={{ flexBasis: "100%" }}
            >
              {bulkNote.text}
            </div>
          )}
        </div>
      )}

      {visibleChannels.map((channel) => {
        const row = byChannel.get(channel);
        const live = row?.status === "live";
        const drafted = Boolean(row?.listingId);
        // Only a draft is fillable. A sold or ended listing still shows its
        // manual controls, but the extension now refuses to fill anything
        // that is not a draft (a second listing for a sold garment is the
        // double-sale), so the buttons must not offer it.
        const fillable = row?.status === "draft";
        const isBusy = busy && busy === row?.listingId;

        return (
          <div key={channel} className={`boardrow ${live ? "boardrow-live" : ""}`}>
            <div className="boardrow-id">
              {/* One mark per row, and it's the marketplace's own. There used
                  to be a hand-coloured letter square here AND the real logo
                  beside the name — two competing marks for the same channel,
                  where the invented one ("D", "P") was the harder to read. */}
              <ChannelIcon channel={channel} size={22} />
              <div>
                <span className="boardrow-name">{CHANNEL_LABEL[channel]}</span>
                <span className="boardrow-sub">
                  {live
                    ? "live"
                    : drafted
                      ? "drafted, not posted"
                      : CHANNEL_ACCESS[channel] === "api"
                        ? "no draft yet"
                        : "no draft yet"}
                </span>
              </div>
            </div>

            <div className="boardrow-money">
              {row?.price != null && (
                <>
                  <span className="boardrow-price">{usd(row.price)}</span>
                  {row.net != null && <span className="boardrow-net">nets {usd(row.net)}</span>}
                </>
              )}
            </div>

            <div className="boardrow-act">
              {live && row?.url && (
                <a className="button button-sm" href={row.url} target="_blank" rel="noreferrer">
                  View listing →
                </a>
              )}

              {/* Recording the sale here is what starts the takedown queue for
                  every other channel. Putting it anywhere else would mean the
                  seller marks it sold in one place and the double-sale risk
                  begins somewhere they aren't looking. */}
              {live && row?.listingId && <SoldBox listingId={row.listingId} channel={channel} />}

              {live && !row?.url && row?.listingId && (
                <UrlBox listingId={row.listingId} mode="save" label="Add the link" />
              )}

              {/* StockX is neither fillable nor manual — it's catalog-matched.
                  There's nothing to fill because there's nothing to write: the
                  listing is (product, size, ask), and the product has to be
                  found in their catalog first. So the useful button is the
                  search, and the seller confirms the match. A "Fill" here would
                  be a button whose only outcome is an error, which is the
                  mistake The RealReal already taught us. */}
              {!live && channel === "stockx" && catalog && stockxSearchUrl(catalog) && (
                <a
                  className="button button-sm button-quiet"
                  href={stockxSearchUrl(catalog)!}
                  target="_blank"
                  rel="noreferrer"
                  title={
                    catalog.style_code
                      ? `Search StockX for style code ${catalog.style_code}`
                      : "No style code on this garment, so this searches the brand and title — expect a lot of results"
                  }
                >
                  Find on StockX →
                </a>
              )}

              {!live && drafted && channel !== "stockx" && (
                <>
                  {hasNode && fillable && CHANNEL_ACCESS[channel] !== "manual" && canFill(channel) ? (
                    <>
                      <button
                        type="button"
                        className="button button-sm"
                        onClick={() => sendToNode(row!.listingId!, channel)}
                        disabled={sending}
                        title="Queue this listing on your cloud browser."
                      >
                        {sending ? "Queuing…" : "List →"}
                      </button>
                      <Link href={`/post/${row!.listingId}`} className="button button-sm button-quiet">
                        Copy
                      </Link>
                    </>
                  ) : CHANNEL_ACCESS[channel] === "manual" ? (
                    <Link href={`/post/${row!.listingId}`} className="button button-sm button-quiet">
                      Intake copy
                    </Link>
                  ) : installed && canFill(channel) && fillable ? (
                    <button
                      type="button"
                      className="button button-sm"
                      onClick={() => fill(row!.listingId!)}
                      disabled={Boolean(busy)}
                    >
                      {isBusy ? "Filling…" : `Fill on ${CHANNEL_LABEL[channel]}`}
                    </button>
                  ) : (
                    <Link href={`/post/${row!.listingId}`} className="button button-sm button-quiet">
                      Post step by step
                    </Link>
                  )}
                  {/* Fallback only. The extension watches the tab it filled and
                      records the URL the moment the marketplace navigates to the
                      new listing, so this is for the cases it can't see: a
                      listing published from another tab, another device, or
                      before the watcher was added. */}
                  <UrlBox
                    listingId={row!.listingId!}
                    mode="publish"
                    label="Mark live by hand"
                    subtle
                  />
                </>
              )}

              {live && row?.listingId && <EndedButton listingId={row.listingId} />}
            </div>

            {note?.channel === channel && (
              <div className={note.ok ? "chipnote chipnote-ok" : "chipnote chipnote-bad"}>
                {note.text}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Paste the URL the listing ended up at, and optionally flip it to live. */
function UrlBox({
  listingId,
  mode,
  label,
  open: initiallyOpen,
  subtle,
}: {
  listingId: string;
  mode: "publish" | "save";
  label: string;
  open?: boolean;
  subtle?: boolean;
}) {
  const [open, setOpen] = useState(Boolean(initiallyOpen));
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();

  useEffect(() => {
    if (initiallyOpen) setOpen(true);
  }, [initiallyOpen]);

  if (!open) {
    return (
      <button
        type="button"
        className={subtle ? "linkish" : "button button-sm button-quiet"}
        onClick={() => setOpen(true)}
      >
        {label}
      </button>
    );
  }

  const submit = () =>
    start(async () => {
      setError(null);
      const result =
        mode === "publish"
          ? await markListedWithUrl(listingId, url)
          : await saveListingUrl(listingId, url);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setOpen(false);
      router.refresh();
    });

  return (
    <div className="urlbox">
      <input
        className="field"
        placeholder="Paste the listing link (optional)"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && submit()}
      />
      <button type="button" className="button button-sm" disabled={pending} onClick={submit}>
        {pending ? "Saving…" : mode === "publish" ? "Mark live" : "Save"}
      </button>
      <button type="button" className="button button-sm button-quiet" onClick={() => setOpen(false)}>
        Cancel
      </button>
      {error && <p className="offercard-error">{error}</p>}
    </div>
  );
}

function EndedButton({ listingId }: { listingId: string }) {
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <button
      type="button"
      className="button button-sm button-quiet"
      disabled={pending}
      onClick={() =>
        start(async () => {
          await unmarkListed(listingId);
          router.refresh();
        })
      }
    >
      {pending ? "…" : "Ended"}
    </button>
  );
}

/**
 * "It sold" — the moment the delist queue exists.
 *
 * Asks for the price because the fee maths is worthless without it, and
 * because "what did it actually go for" is a different number from the ask on
 * every channel that allows offers.
 */
function SoldBox({ listingId, channel }: { listingId: string; channel: Channel }) {
  const [open, setOpen] = useState(false);
  const [price, setPrice] = useState("");
  const [shipping, setShipping] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();

  if (!open) {
    return (
      <button type="button" className="button button-sm button-quiet" onClick={() => setOpen(true)}>
        It sold
      </button>
    );
  }

  const save = () => {
    setNote(null);
    start(async () => {
      const outcome = await recordSale(listingId, {
        soldPrice: Number(price),
        shippingCollected: Number(shipping) || 0,
      });
      if (!outcome.ok) {
        setNote(outcome.error);
        return;
      }
      setOpen(false);
      setNote(null);
      router.refresh();
    });
  };

  return (
    <div className="soldbox">
      <label>
        <span>Sold for</span>
        <input
          type="number"
          step="0.01"
          min="0"
          autoFocus
          value={price}
          placeholder="0.00"
          onChange={(e) => setPrice(e.target.value)}
        />
      </label>
      <label>
        <span>Postage they paid</span>
        <input
          type="number"
          step="0.01"
          min="0"
          value={shipping}
          placeholder="0.00"
          onChange={(e) => setShipping(e.target.value)}
        />
      </label>
      <button type="button" className="button button-sm" disabled={pending || !price} onClick={save}>
        {pending ? "Saving…" : `Sold on ${CHANNEL_LABEL[channel]}`}
      </button>
      <button type="button" className="linkbtn" onClick={() => setOpen(false)}>
        cancel
      </button>
      {note && <p className="soldbox-error">{note}</p>}
    </div>
  );
}
