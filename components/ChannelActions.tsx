"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { quickDelistItemFromChannel, quickListItemOnChannel } from "@/app/actions";
import { CHANNELS, CHANNEL_LABEL, isConsignment, type Channel } from "@/lib/fees";
import { canList, type Custody } from "@/lib/custody";
import ChannelIcon from "./ChannelIcon";

export type ChannelState = {
  channel: Channel;
  listingId: string | null;
  status: string | null;
  url: string | null;
};

/**
 * Interactive marketplace channel chips on every Closet row:
 *   - Unlisted / draft / ended -> 1 click drafts copy and queues auto-post in cloud browser.
 *   - Live -> click to open the live listing or 1-click delist it in sync.
 */
export default function ChannelActions({
  itemId,
  states,
  custody = "hand",
  consignedTo = null,
}: {
  itemId: string;
  states: ChannelState[];
  custody?: Custody;
  consignedTo?: Channel | null;
}) {
  const [busyChannel, setBusyChannel] = useState<Channel | null>(null);
  const [queuedChannels, setQueuedChannels] = useState<Set<Channel>>(new Set());
  const [liveMenu, setLiveMenu] = useState<ChannelState | null>(null);
  const [note, setNote] = useState<{ channel: Channel; text: string; ok: boolean } | null>(null);
  const [, start] = useTransition();
  const router = useRouter();

  const byChannel = new Map(states.map((s) => [s.channel, s]));

  const label2 = (channel: Channel) => (
    <>
      <span className="mchip-abbr">
        <ChannelIcon channel={channel} />
      </span>
      <span className="mchip-full">{CHANNEL_LABEL[channel]}</span>
    </>
  );

  const handleQuickList = (channel: Channel) => {
    if (busyChannel) return;
    setNote(null);
    setLiveMenu(null);
    setBusyChannel(channel);
    start(async () => {
      try {
        const res = await quickListItemOnChannel(itemId, channel);
        if (!res.ok) {
          setNote({ channel, ok: false, text: res.error });
          return;
        }
        if (res.queued) {
          setQueuedChannels((prev) => new Set(prev).add(channel));
        }
        setNote({ channel, ok: true, text: res.message });
        router.refresh();
      } finally {
        setBusyChannel(null);
      }
    });
  };

  const handleQuickDelist = (state: ChannelState) => {
    if (busyChannel || !state.listingId) return;
    setNote(null);
    setBusyChannel(state.channel);
    start(async () => {
      try {
        const res = await quickDelistItemFromChannel(itemId, state.listingId!, state.channel);
        setLiveMenu(null);
        if (!res.ok) {
          setNote({ channel: state.channel, ok: false, text: res.error });
          return;
        }
        setNote({ channel: state.channel, ok: true, text: res.message });
        router.refresh();
      } finally {
        setBusyChannel(null);
      }
    });
  };

  return (
    <>
      <div className="matrix">
        {CHANNELS.map((channel) => {
          const state = byChannel.get(channel);
          const label = CHANNEL_LABEL[channel];
          const isBusy = busyChannel === channel;
          const isQueued = queuedChannels.has(channel);

          if (state?.status === "live") {
            return (
              <button
                key={channel}
                type="button"
                className={isBusy ? "mchip mchip-busy" : "mchip mchip-live"}
                disabled={Boolean(busyChannel)}
                onClick={() =>
                  setLiveMenu((prev) => (prev?.channel === channel ? null : state))
                }
                title={`Live on ${label} - click to open or delist`}
              >
                {isBusy ? "…" : label2(channel)}
              </button>
            );
          }

          if (state?.status === "sold") {
            return (
              <span key={channel} className="mchip mchip-sold" title={`Sold on ${label}`}>
                {label2(channel)}
              </span>
            );
          }

          const verdict = canList({ custody, consigned_to: consignedTo }, channel);
          if (!verdict.allowed) {
            return (
              <span key={channel} className="mchip mchip-blocked" title={verdict.reason}>
                {label2(channel)}
              </span>
            );
          }

          if (isConsignment(channel)) {
            return (
              <span
                key={channel}
                className="mchip mchip-off"
                title={`${label} (consignment - manage inside item page)`}
              >
                {label2(channel)}
              </span>
            );
          }

          return (
            <button
              key={channel}
              type="button"
              className={
                isBusy || isQueued
                  ? "mchip mchip-busy"
                  : state?.listingId && state.status === "draft"
                    ? "mchip mchip-draft"
                    : "mchip mchip-off"
              }
              disabled={Boolean(busyChannel)}
              onClick={() => handleQuickList(channel)}
              title={
                isQueued
                  ? `Queued to post on ${label}`
                  : `1-click post to ${label}`
              }
            >
              {isBusy ? "…" : label2(channel)}
            </button>
          );
        })}
      </div>

      {liveMenu && (
        <div className="chipnote" role="group" aria-label={`${CHANNEL_LABEL[liveMenu.channel]} actions`}>
          <strong>{CHANNEL_LABEL[liveMenu.channel]}</strong>{" "}
          {liveMenu.url && (
            <>
              <a
                href={liveMenu.url}
                target="_blank"
                rel="noreferrer"
                className="linkish"
              >
                Open listing ↗
              </a>
              {" · "}
            </>
          )}
          <button
            type="button"
            className="linkish linkish-danger"
            disabled={Boolean(busyChannel)}
            onClick={() => handleQuickDelist(liveMenu)}
          >
            Delist from {CHANNEL_LABEL[liveMenu.channel]}
          </button>
          {" · "}
          <button
            type="button"
            className="linkish"
            onClick={() => setLiveMenu(null)}
          >
            Cancel
          </button>
        </div>
      )}

      {note && (
        <div className={note.ok ? "chipnote chipnote-ok" : "chipnote chipnote-bad"}>
          <strong>{CHANNEL_LABEL[note.channel]}</strong> {note.text}
        </div>
      )}
    </>
  );
}
