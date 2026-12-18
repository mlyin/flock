import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import {
  SHAREABLE_CHANNELS,
  computeOfferToLikersPrice,
  computeScheduledMarkdown,
  findStaleListingsForRefresh,
  getOtlCooldownHours,
  isOfferToLikersDue,
  isOtlChannel,
  isShareDue,
  rowToAutomationRules,
  type AutomationRulesRow,
  type AutomationRunKind,
  type AutomationRunStatus,
} from "@/lib/automation";
import { CHANNEL_LABEL, isConsignment, type Channel } from "@/lib/fees";
import { AGING_DAYS } from "@/lib/inventory";
import { notify } from "@/lib/push";
import {
  DEFAULT_APP_URL,
  HOUR_MS,
  NODE_LAUNCH_PATH,
  SESSION_CHECK_COOLDOWN_HOURS,
  STALE_DELIST_THRESHOLD_HOURS,
  assessVaultSessions,
  buildReauthAlert,
  buildStaleDelistReminder,
  filterReauthAlerts,
  findLastReauthAlertAt,
  findStaleDelistGroups,
  hasSentStaleDelistAlertToday,
  pickChannelsDueForSessionCheck,
  shouldNotifyReauth,
  utcDateKey,
  type OpenDelistTaskRow,
  type OutboundAlertLog,
  type RecentSignInTaskRow,
  type VaultSessionRow,
} from "@/lib/session-health";
import {
  formatBatchedSessionAlert,
  sanitizeOutboundText,
  sendSellerNotification,
} from "@/lib/seller-notify";
import { supabaseAdmin } from "@/lib/supabase/server";
import type { VaultSessionStatus } from "@/lib/vault";

export const dynamic = "force-dynamic";

const MAX_TASKS_PER_USER_PER_TICK = 15;
const SESSION_ALERT_COOLDOWN_HOURS = 24;

function hasRecentSessionAlertSms(
  outboundLogs: readonly OutboundAlertLog[],
  now: Date,
  cooldownHours: number = SESSION_ALERT_COOLDOWN_HOURS
): boolean {
  const nowMs = now.getTime();
  const cutoffMs = cooldownHours * HOUR_MS;
  for (const log of outboundLogs) {
    const bodyLower = (log.body ?? "").toLowerCase();
    if (!bodyLower) continue;
    const isSessionAlert =
      bodyLower.includes("/api/nodes/launch") ||
      bodyLower.includes("/vault?connect=") ||
      (bodyLower.includes("reconnect ") && bodyLower.includes("live listings")) ||
      bodyLower.includes("1-tap re-sign in") ||
      bodyLower.includes("stay signed in");
    if (!isSessionAlert) continue;
    const tsMs = Date.parse(log.created_at);
    if (!Number.isFinite(tsMs)) continue;
    if (nowMs - tsMs < cutoffMs) return true;
  }
  return false;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time Bearer verification against `CRON_SECRET` (with
 * `NODE_PROVISION_SECRET` fallback). Fails closed if no secret is configured.
 */
function isAuthorizedCron(request: NextRequest): boolean {
  const auth = request.headers.get("authorization") ?? "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const presented = match[1].trim();
  if (!presented) return false;

  const candidates = [process.env.CRON_SECRET, process.env.NODE_PROVISION_SECRET]
    .map((s) => (s ?? "").trim())
    .filter((s) => s.length > 0);

  if (candidates.length === 0) return false;

  const presentedDigest = sha256(presented);
  return candidates.some((secret) => timingSafeEqual(presentedDigest, sha256(secret)));
}

type LiveListingRow = {
  id: string;
  item_id: string;
  channel: Channel;
  url: string | null;
  title: string | null;
  price: number | string;
  status: string;
  posted_at: string | null;
  last_refreshed_at: string | null;
  last_offer_sent_at: string | null;
  items:
    | { id: string; title: string | null; floor_price: number | string | null }
    | Array<{ id: string; title: string | null; floor_price: number | string | null }>
    | null;
};

function unwrapItem(row: LiveListingRow) {
  if (!row.items) return null;
  return Array.isArray(row.items) ? row.items[0] ?? null : row.items;
}

type RawDelistTaskRow = {
  id: string;
  user_id: string;
  item_id: string;
  listing_id: string;
  channel: Channel;
  sold_on: Channel;
  created_at: string;
  items: { title: string | null } | Array<{ title: string | null }> | null;
  listings: { url: string | null } | Array<{ url: string | null }> | null;
};

function unwrapSingle<T>(value: T | T[] | null | undefined): T | null {
  if (!value) return null;
  return Array.isArray(value) ? value[0] ?? null : value;
}

function toNum(v: number | string | null | undefined): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

async function runScheduledAutomation(request: NextRequest) {
  if (!isAuthorizedCron(request)) {
    return NextResponse.json(
      { ok: false, error: "Unauthorized" },
      { status: 401, headers: { "cache-control": "no-store" } }
    );
  }

  const admin = supabaseAdmin();
  const now = new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();

  const { data: ruleRows, error: rulesErr } = await admin
    .from("automation_rules")
    .select(
      "user_id, auto_refresh_enabled, refresh_interval_days, auto_share_enabled, share_cadence_hours, auto_offer_likers_enabled, offer_discount_pct, offer_shipping_discount, auto_price_drop_enabled, price_drop_pct, price_drop_every_days, auto_negotiate_enabled, auto_accept_pct_of_ask, auto_delist_on_sale, last_run_at"
    )
    .or(
      "auto_refresh_enabled.eq.true,auto_share_enabled.eq.true,auto_offer_likers_enabled.eq.true,auto_price_drop_enabled.eq.true"
    );

  if (rulesErr) {
    return NextResponse.json(
      { ok: false, error: rulesErr.message },
      { status: 500, headers: { "cache-control": "no-store" } }
    );
  }

  const candidates = (ruleRows ?? []) as Array<AutomationRulesRow & { user_id: string }>;
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? DEFAULT_APP_URL).replace(/\/+$/, "");

  const totals = {
    refreshesQueued: 0,
    sharesQueued: 0,
    offersQueued: 0,
    priceDropsApplied: 0,
    priceDropAlertsSent: 0,
    skipped: 0,
    sessionChecksQueued: 0,
    reauthAlertsSent: 0,
    staleDelistRemindersSent: 0,
  };
  let usersProcessed = 0;

  if (candidates.length > 0) {
    // Only queue unattended browser work for sellers who have a ready cloud browser node.
    const userIds = candidates.map((r) => r.user_id);
    const { data: readyNodes } = await admin
      .from("nodes")
      .select("user_id, token_id")
      .in("user_id", userIds)
      .eq("status", "ready")
      .not("token_id", "is", null);

    const readyUserIds = new Set(
      ((readyNodes ?? []) as Array<{ user_id: string }>).map((n) => n.user_id)
    );

    for (const row of candidates) {
    const userId = row.user_id;
    if (!readyUserIds.has(userId)) continue;
    usersProcessed++;

    const rules = rowToAutomationRules(row);

    const [listingsRes, openTasksRes, recentSharesRes] = await Promise.all([
      admin
        .from("listings")
        .select(
          "id, item_id, channel, url, title, price, status, posted_at, last_refreshed_at, last_offer_sent_at, items ( id, title, floor_price )"
        )
        .eq("user_id", userId)
        .eq("status", "live"),
      admin
        .from("node_tasks")
        .select("kind, channel, listing_id")
        .eq("user_id", userId)
        .in("status", ["queued", "running"]),
      admin
        .from("automation_runs")
        .select("channel, created_at")
        .eq("user_id", userId)
        .eq("kind", "share_closet")
        .order("created_at", { ascending: false })
        .limit(40),
    ]);

    const liveListings = ((listingsRes.data ?? []) as unknown as LiveListingRow[]).filter(
      (l) => !isConsignment(l.channel)
    );
    const openTasks = (openTasksRes.data ?? []) as Array<{
      kind: string;
      channel: string | null;
      listing_id: string | null;
    }>;

    const busyRefreshIds = new Set(
      openTasks
        .filter((t) => t.kind === "refresh_listing" && t.listing_id)
        .map((t) => t.listing_id as string)
    );
    const busyOfferIds = new Set(
      openTasks
        .filter((t) => t.kind === "send_offers" && t.listing_id)
        .map((t) => t.listing_id as string)
    );
    const busyShareChannels = new Set(
      openTasks
        .filter((t) => t.kind === "share_closet" && t.channel)
        .map((t) => t.channel as string)
    );

    const runLogs: Array<{
      user_id: string;
      kind: AutomationRunKind;
      channel: Channel | null;
      item_id: string | null;
      listing_id: string | null;
      status: AutomationRunStatus;
      summary: string;
    }> = [];

    // 1. Scheduled floor-safe price drops (runs before refresh so updated price is reflected).
    const droppedListingIds = new Set<string>();
    const droppedByItem = new Map<
      string,
      {
        title: string;
        oldPrice: number;
        nextPrice: number;
        floorPrice: number;
        clampedToFloor: boolean;
        channels: Channel[];
      }
    >();
    if (rules.autoPriceDropEnabled) {
      // Allow a 2-hour cron jitter grace window for daily (1-day) drops so a
      // 14:00 UTC daily run never skips a listing updated at 14:01 yesterday.
      const effectiveDropDays =
        rules.priceDropEveryDays === 1 ? 22 / 24 : rules.priceDropEveryDays;
      const dueForDrop = findStaleListingsForRefresh(
        liveListings.map((l) => ({
          ...l,
          postedAt: l.posted_at,
          lastRefreshedAt: l.last_refreshed_at,
        })),
        effectiveDropDays,
        nowMs
      );

      let dropsThisUser = 0;
      for (const listing of dueForDrop) {
        if (dropsThisUser >= MAX_TASKS_PER_USER_PER_TICK) {
          totals.skipped++;
          continue;
        }
        const item = unwrapItem(listing);
        const askPrice = toNum(listing.price);
        const floorPrice = toNum(item?.floor_price);
        const title = listing.title ?? item?.title ?? "Untitled listing";

        if (askPrice == null || floorPrice == null) {
          totals.skipped++;
          continue;
        }

        const drop = computeScheduledMarkdown({
          askPrice,
          floorPrice,
          dropPct: rules.priceDropPct,
        });
        if (drop.skipped || drop.nextPrice === null || drop.nextPrice < floorPrice) {
          totals.skipped++;
          continue;
        }

        const { error: upErr } = await admin
          .from("listings")
          .update({ price: drop.nextPrice, last_refreshed_at: nowIso })
          .eq("id", listing.id)
          .eq("user_id", userId);

        if (upErr) {
          totals.skipped++;
          continue;
        }

        await admin
          .from("items")
          .update({ list_price: drop.nextPrice })
          .eq("id", listing.item_id)
          .eq("user_id", userId);

        droppedListingIds.add(listing.id);
        dropsThisUser++;
        totals.priceDropsApplied++;

        const prevSummary = droppedByItem.get(listing.item_id);
        if (prevSummary) {
          if (!prevSummary.channels.includes(listing.channel)) {
            prevSummary.channels.push(listing.channel);
          }
          prevSummary.nextPrice = Math.min(prevSummary.nextPrice, drop.nextPrice);
          prevSummary.clampedToFloor = prevSummary.clampedToFloor || drop.clampedToFloor;
        } else {
          droppedByItem.set(listing.item_id, {
            title,
            oldPrice: askPrice,
            nextPrice: drop.nextPrice,
            floorPrice,
            clampedToFloor: drop.clampedToFloor,
            channels: [listing.channel],
          });
        }

        if (!busyRefreshIds.has(listing.id)) {
          await admin.from("node_tasks").insert({
            user_id: userId,
            kind: "refresh_listing",
            channel: listing.channel,
            item_id: listing.item_id,
            listing_id: listing.id,
            payload: {
              url: listing.url ?? null,
              title,
              price: drop.nextPrice,
              priceDropFrom: askPrice,
            },
            status: "queued",
          });
          busyRefreshIds.add(listing.id);
        }

        runLogs.push({
          user_id: userId,
          kind: "price_drop",
          channel: listing.channel,
          item_id: listing.item_id,
          listing_id: listing.id,
          status: "done",
          summary: `Scheduled markdown on ${CHANNEL_LABEL[listing.channel]} for "${title}": $${askPrice.toFixed(2)} → $${drop.nextPrice.toFixed(2)}${drop.clampedToFloor ? ` (held at $${floorPrice.toFixed(2)} floor)` : ""}.`,
        });
      }
    }

    // 2. Auto-refresh / relist stale listings.
    if (rules.autoRefreshEnabled) {
      const stale = findStaleListingsForRefresh(
        liveListings
          .filter((l) => !droppedListingIds.has(l.id))
          .map((l) => ({
            ...l,
            postedAt: l.posted_at,
            lastRefreshedAt: l.last_refreshed_at,
          })),
        rules.refreshIntervalDays,
        nowMs
      );

      let queuedThisUser = 0;
      for (const listing of stale) {
        if (queuedThisUser >= MAX_TASKS_PER_USER_PER_TICK || busyRefreshIds.has(listing.id)) {
          totals.skipped++;
          continue;
        }
        const item = unwrapItem(listing);
        const title = listing.title ?? item?.title ?? "Untitled listing";
        const price = toNum(listing.price) ?? 0;
        const postedMs = listing.posted_at ? Date.parse(listing.posted_at) : Number.NaN;
        const isAgingStale =
          Number.isFinite(postedMs) && nowMs - postedMs >= AGING_DAYS * 86_400_000;

        const { error: insErr } = await admin.from("node_tasks").insert(
          isAgingStale
            ? {
                user_id: userId,
                kind: "delist",
                channel: listing.channel,
                item_id: listing.item_id,
                listing_id: listing.id,
                payload: {
                  url: listing.url ?? null,
                  title,
                  price,
                  reason: "stale_relist",
                  allowAutoDelist: true,
                  relistAfter: true,
                  relistListingId: listing.id,
                },
                status: "queued",
              }
            : {
                user_id: userId,
                kind: "refresh_listing",
                channel: listing.channel,
                item_id: listing.item_id,
                listing_id: listing.id,
                payload: {
                  url: listing.url ?? null,
                  title,
                  price,
                },
                status: "queued",
              }
        );

        if (insErr) {
          totals.skipped++;
          continue;
        }

        await admin
          .from("listings")
          .update({ last_refreshed_at: nowIso })
          .eq("id", listing.id)
          .eq("user_id", userId);

        busyRefreshIds.add(listing.id);
        queuedThisUser++;
        totals.refreshesQueued++;
        runLogs.push({
          user_id: userId,
          kind: "refresh_listing",
          channel: listing.channel,
          item_id: listing.item_id,
          listing_id: listing.id,
          status: "queued",
          summary: isAgingStale
            ? `Scheduled stale delete & fresh repost on ${CHANNEL_LABEL[listing.channel]} for "${title}" ($${price.toFixed(2)}).`
            : `Scheduled refresh on ${CHANNEL_LABEL[listing.channel]} for "${title}" ($${price.toFixed(2)}).`,
        });
      }
    }

    // 3. Closet sharing & bumping on shareable active channels.
    if (rules.autoShareEnabled) {
      const lastSharedByChannel = new Map<Channel, string>();
      for (const r of (recentSharesRes.data ?? []) as Array<{
        channel: Channel | null;
        created_at: string;
      }>) {
        if (r.channel && !lastSharedByChannel.has(r.channel)) {
          lastSharedByChannel.set(r.channel, r.created_at);
        }
      }

      const activeShareable = SHAREABLE_CHANNELS.filter((ch) =>
        liveListings.some((l) => l.channel === ch)
      );

      for (const ch of activeShareable) {
        if (
          busyShareChannels.has(ch) ||
          !isShareDue(lastSharedByChannel.get(ch) ?? null, rules.shareCadenceHours, nowMs)
        ) {
          totals.skipped++;
          continue;
        }

        const { error: insErr } = await admin.from("node_tasks").insert({
          user_id: userId,
          kind: "share_closet",
          channel: ch,
          payload: {
            maxItems: 10,
            cadenceHours: rules.shareCadenceHours,
          },
          status: "queued",
        });

        if (insErr) {
          totals.skipped++;
          continue;
        }

        busyShareChannels.add(ch);
        totals.sharesQueued++;
        runLogs.push({
          user_id: userId,
          kind: "share_closet",
          channel: ch,
          item_id: null,
          listing_id: null,
          status: "queued",
          summary: `Scheduled closet share & bump on ${CHANNEL_LABEL[ch]} (up to 10 listings).`,
        });
      }
    }

    // 4. Floor-protected Offer to Likers.
    if (rules.autoOfferLikersEnabled) {
      let queuedThisUser = 0;
      for (const listing of liveListings) {
        if (!isOtlChannel(listing.channel)) continue;
        if (
          queuedThisUser >= MAX_TASKS_PER_USER_PER_TICK ||
          busyOfferIds.has(listing.id) ||
          !isOfferToLikersDue(
            listing.last_offer_sent_at,
            getOtlCooldownHours(listing.channel),
            nowMs
          )
        ) {
          totals.skipped++;
          continue;
        }

        const item = unwrapItem(listing);
        const askPrice = toNum(listing.price);
        const floorPrice = toNum(item?.floor_price);
        const title = listing.title ?? item?.title ?? "Untitled listing";

        if (askPrice == null || floorPrice == null) {
          totals.skipped++;
          continue;
        }

        const offer = computeOfferToLikersPrice({
          askPrice,
          floorPrice,
          discountPct: rules.offerDiscountPct,
          channel: listing.channel,
        });
        if (offer.skipped || offer.offerPrice === null || offer.offerPrice < floorPrice) {
          totals.skipped++;
          continue;
        }

        const { error: insErr } = await admin.from("node_tasks").insert({
          user_id: userId,
          kind: "send_offers",
          channel: listing.channel,
          item_id: listing.item_id,
          listing_id: listing.id,
          payload: {
            url: listing.url ?? null,
            title,
            askPrice,
            offerPrice: offer.offerPrice,
            discountPct: rules.offerDiscountPct,
            shippingDiscount: rules.offerShippingDiscount,
          },
          status: "queued",
        });

        if (insErr) {
          totals.skipped++;
          continue;
        }

        await admin
          .from("listings")
          .update({ last_offer_sent_at: nowIso })
          .eq("id", listing.id)
          .eq("user_id", userId);

        busyOfferIds.add(listing.id);
        queuedThisUser++;
        totals.offersQueued++;
        runLogs.push({
          user_id: userId,
          kind: "send_offers",
          channel: listing.channel,
          item_id: listing.item_id,
          listing_id: listing.id,
          status: "queued",
          summary: `Scheduled $${offer.offerPrice.toFixed(2)} Offer to Likers on ${CHANNEL_LABEL[listing.channel]} for "${title}"${offer.clampedToFloor ? ` (clamped to $${floorPrice.toFixed(2)} floor)` : ""}${rules.offerShippingDiscount ? " + shipping discount" : ""}.`,
        });
      }
    }

    if (runLogs.length > 0) {
      await admin.from("automation_runs").insert(runLogs);
    }

    // Daily iMessage/SMS ping whenever scheduled auto-markdowns lowered any prices.
    if (droppedByItem.size > 0) {
      try {
        const { data: contacts } = await admin
          .from("sms_contacts")
          .select("phone, last_inbound_at")
          .eq("user_id", userId)
          .order("last_inbound_at", { ascending: false })
          .limit(1);
        const phone = (contacts?.[0] as { phone?: string } | undefined)?.phone;
        if (phone) {
          const lines = [...droppedByItem.values()].slice(0, 8).map((d) => {
            const chNames = d.channels
              .map((c) => (c === "facebook" ? "FB" : CHANNEL_LABEL[c]))
              .join(", ");
            const floorNote = d.clampedToFloor ? " (at floor)" : ` (floor $${Math.round(d.floorPrice)})`;
            return `- ${d.title} (${chNames}): $${Math.round(d.oldPrice)} -> $${Math.round(d.nextPrice)}${floorNote}`;
          });
          const smsBody = sanitizeOutboundText(
            [
              `Flock ${rules.priceDropEveryDays === 1 ? "daily " : ""}price drop update (-${rules.priceDropPct}%):`,
              ...lines,
              "Your cloud browser is updating the live listings now.",
            ].join("\n")
          );
          const sent = await sendSellerNotification({
            userId,
            phone,
            category: "daily_drop",
            body: smsBody,
          });
          if (sent.ok && !sent.suppressed) {
            totals.priceDropAlertsSent++;
          }
        }
      } catch (err) {
        console.warn(
          "[flock/cron/automation] daily price drop SMS ping warning:",
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    await admin
      .from("automation_rules")
      .update({ last_run_at: nowIso, updated_at: nowIso })
      .eq("user_id", userId);
    }
  }

  // Pass A — Proactive Session Health & 1-Tap Re-auth Alerts.
  // Scoped to sellers with a ready cloud browser node; never selects Vault
  // secret columns (`password_enc` / `totp_secret_enc`).
  try {
    const { data: sessionReadyNodes, error: nodesErr } = await admin
      .from("nodes")
      .select("user_id, token_id")
      .eq("status", "ready")
      .not("token_id", "is", null);

    const readySessionUserIds = nodesErr
      ? []
      : [
          ...new Set(
            ((sessionReadyNodes ?? []) as Array<{ user_id: string }>)
              .map((n) => n.user_id)
              .filter(Boolean)
          ),
        ];

    if (readySessionUserIds.length > 0) {
      const cutoff24hIso = new Date(
        nowMs - SESSION_CHECK_COOLDOWN_HOURS * HOUR_MS
      ).toISOString();

      const [credsRes, signInTasksRes, contactsRes, recentSmsRes, liveListingsRes] =
        await Promise.all([
          admin
            .from("vault_credentials")
            .select("user_id, channel, session_status, last_login_at, last_error, updated_at")
            .in("user_id", readySessionUserIds),
          admin
            .from("node_tasks")
            .select("user_id, channel, status, requested_at, finished_at, payload")
            .in("user_id", readySessionUserIds)
            .eq("kind", "sign_in")
            .or(
              `status.in.(queued,running),requested_at.gte.${cutoff24hIso},finished_at.gte.${cutoff24hIso}`
            ),
          admin
            .from("sms_contacts")
            .select("user_id, phone, last_inbound_at")
            .in("user_id", readySessionUserIds)
            .order("last_inbound_at", { ascending: false }),
          admin
            .from("sms_messages")
            .select("user_id, body, created_at")
            .in("user_id", readySessionUserIds)
            .eq("direction", "outbound")
            .gte("created_at", cutoff24hIso)
            .order("created_at", { ascending: false }),
          admin
            .from("listings")
            .select("user_id, channel")
            .in("user_id", readySessionUserIds)
            .eq("status", "live"),
        ]);

      const credsByUser = new Map<string, VaultSessionRow[]>();
      for (const row of (credsRes.data ?? []) as Array<{
        user_id: string;
        channel: Channel;
        session_status: VaultSessionStatus;
        last_login_at: string | null;
        last_error: string | null;
        updated_at: string;
      }>) {
        const list = credsByUser.get(row.user_id) ?? [];
        list.push({
          channel: row.channel,
          session_status: row.session_status,
          last_login_at: row.last_login_at,
          last_error: row.last_error,
          updated_at: row.updated_at,
        });
        credsByUser.set(row.user_id, list);
      }

      const tasksByUser = new Map<string, RecentSignInTaskRow[]>();
      for (const row of (signInTasksRes.data ?? []) as Array<
        RecentSignInTaskRow & { user_id: string }
      >) {
        const list = tasksByUser.get(row.user_id) ?? [];
        list.push(row);
        tasksByUser.set(row.user_id, list);
      }

      const phoneByUser = new Map<string, string>();
      for (const row of (contactsRes.data ?? []) as Array<{
        user_id: string;
        phone: string | null;
      }>) {
        if (row.phone && !phoneByUser.has(row.user_id)) {
          phoneByUser.set(row.user_id, row.phone);
        }
      }

      const outboundLogsByUser = new Map<string, OutboundAlertLog[]>();
      for (const row of (recentSmsRes.data ?? []) as Array<
        OutboundAlertLog & { user_id: string }
      >) {
        const list = outboundLogsByUser.get(row.user_id) ?? [];
        list.push({ body: row.body, created_at: row.created_at });
        outboundLogsByUser.set(row.user_id, list);
      }

      const liveChannelsByUser = new Map<string, Set<Channel>>();
      for (const row of (liveListingsRes.data ?? []) as Array<{
        user_id: string;
        channel: Channel;
      }>) {
        if (!row.user_id || !row.channel) continue;
        let set = liveChannelsByUser.get(row.user_id);
        if (!set) {
          set = new Set<Channel>();
          liveChannelsByUser.set(row.user_id, set);
        }
        set.add(row.channel);
      }

      const canQueueSessionChecks = !credsRes.error && !signInTasksRes.error;
      const canSendReauthAlerts =
        !credsRes.error && !recentSmsRes.error && !liveListingsRes.error;

      for (const userId of readySessionUserIds) {
        const userCreds = credsByUser.get(userId) ?? [];
        if (userCreds.length === 0) continue;

        const assessed = assessVaultSessions(userCreds, now);

        // 1. Queue throttled proactive `verify_session` checks for stale connected channels.
        if (canQueueSessionChecks) {
          const channelsToCheck = pickChannelsDueForSessionCheck({
            sessions: assessed,
            recentSignInTasks: tasksByUser.get(userId) ?? [],
            now,
          });

          for (const channel of channelsToCheck) {
            const { error: insErr } = await admin.from("node_tasks").insert({
              user_id: userId,
              kind: "sign_in",
              channel,
              payload: {
                mode: "verify_session",
                source: "session_health_cron",
              },
              status: "queued",
            });
            // Safely ignore unique-index collisions (`node_tasks_one_open_signin_per_channel`).
            if (!insErr) {
              totals.sessionChecksQueued++;
            }
          }
        }

        // 2. Send 1-tap re-auth alerts ONLY for broken/stuck channels that currently have
        // at least 1 `status = 'live'` listing, batching all due live channels into ONE SMS
        // per 24h via `formatBatchedSessionAlert`.
        if (!canSendReauthAlerts) continue;
        const liveChannels = liveChannelsByUser.get(userId);
        if (!liveChannels || liveChannels.size === 0) continue;

        const reauthAlerts = filterReauthAlerts(assessed).filter((a) =>
          liveChannels.has(a.channel)
        );
        if (reauthAlerts.length === 0) continue;

        const userLogs = outboundLogsByUser.get(userId) ?? [];
        const userPhone = phoneByUser.get(userId) ?? null;

        const dueAlerts = reauthAlerts.filter((sessionAlert) => {
          const lastAlertedAt = findLastReauthAlertAt(userLogs, sessionAlert.channel);
          return shouldNotifyReauth(lastAlertedAt, now, SESSION_ALERT_COOLDOWN_HOURS);
        });
        if (dueAlerts.length === 0) continue;

        let deliveredAny = false;
        for (const sessionAlert of dueAlerts) {
          const alert = buildReauthAlert(sessionAlert, {
            hasReadyNode: true,
            appUrl: siteUrl,
          });
          try {
            const pushDelivered = await notify(userId, alert.push);
            if (pushDelivered > 0) deliveredAny = true;
          } catch {
            // Best-effort Web Push; never abort SMS or remaining channels.
          }
        }

        if (
          userPhone &&
          !hasRecentSessionAlertSms(userLogs, now, SESSION_ALERT_COOLDOWN_HOURS)
        ) {
          const launchFullUrl = `${siteUrl}${NODE_LAUNCH_PATH}`;
          const batchedSms = formatBatchedSessionAlert(
            dueAlerts.map((a) => a.channel),
            launchFullUrl
          );
          if (batchedSms) {
            const cleanSmsBody = sanitizeOutboundText(batchedSms);
            try {
              const smsRes = await sendSellerNotification({
                userId,
                phone: userPhone,
                category: "session_alert",
                body: cleanSmsBody,
              });
              if (smsRes.ok && !smsRes.suppressed) {
                deliveredAny = true;
                userLogs.push({ body: cleanSmsBody, created_at: nowIso });
              }
            } catch {
              // Best-effort SMS; never abort the cron tick.
            }
          }
        }

        if (deliveredAny) {
          totals.reauthAlertsSent++;
        }
      }
    }
  } catch (err) {
    console.warn("[flock/cron/automation] session health pass warning:", err);
  }

  // Pass B — Stale Delist Queue Reminders (>= 6 hours open).
  try {
    const delistCutoffIso = new Date(
      nowMs - STALE_DELIST_THRESHOLD_HOURS * HOUR_MS
    ).toISOString();

    const { data: rawDelistRows, error: delistErr } = await admin
      .from("delist_tasks")
      .select(
        "id, user_id, item_id, listing_id, channel, sold_on, created_at, items ( title ), listings ( url )"
      )
      .eq("state", "open")
      .lte("created_at", delistCutoffIso)
      .order("created_at", { ascending: true });

    if (!delistErr && rawDelistRows && rawDelistRows.length > 0) {
      const delistByUser = new Map<string, OpenDelistTaskRow[]>();
      for (const raw of rawDelistRows as unknown as RawDelistTaskRow[]) {
        if (!raw.user_id) continue;
        const item = unwrapSingle(raw.items);
        const listing = unwrapSingle(raw.listings);
        const list = delistByUser.get(raw.user_id) ?? [];
        list.push({
          id: raw.id,
          item_id: raw.item_id,
          listing_id: raw.listing_id,
          channel: raw.channel,
          created_at: raw.created_at,
          item_title: item?.title ?? null,
          sold_on: raw.sold_on,
          url: listing?.url ?? null,
        });
        delistByUser.set(raw.user_id, list);
      }

      const delistUserIds = [...delistByUser.keys()];
      if (delistUserIds.length > 0) {
        const utcDayStartIso = `${utcDateKey(now)}T00:00:00.000Z`;
        const [delistContactsRes, todaySmsRes] = await Promise.all([
          admin
            .from("sms_contacts")
            .select("user_id, phone, last_inbound_at")
            .in("user_id", delistUserIds)
            .order("last_inbound_at", { ascending: false }),
          admin
            .from("sms_messages")
            .select("user_id, body, created_at")
            .in("user_id", delistUserIds)
            .eq("direction", "outbound")
            .gte("created_at", utcDayStartIso),
        ]);

        const phoneByUser = new Map<string, string>();
        for (const row of (delistContactsRes.data ?? []) as Array<{
          user_id: string;
          phone: string | null;
        }>) {
          if (row.phone && !phoneByUser.has(row.user_id)) {
            phoneByUser.set(row.user_id, row.phone);
          }
        }

        const todayLogsByUser = new Map<string, OutboundAlertLog[]>();
        for (const row of (todaySmsRes.data ?? []) as Array<
          OutboundAlertLog & { user_id: string }
        >) {
          const list = todayLogsByUser.get(row.user_id) ?? [];
          list.push({ body: row.body, created_at: row.created_at });
          todayLogsByUser.set(row.user_id, list);
        }

        for (const [userId, rows] of delistByUser) {
          const groups = findStaleDelistGroups(rows, now, STALE_DELIST_THRESHOLD_HOURS);
          const reminder = buildStaleDelistReminder(groups, now, { appUrl: siteUrl });
          if (!reminder) continue;

          let deliveredAny = false;
          try {
            const pushDelivered = await notify(userId, reminder.push);
            if (pushDelivered > 0) deliveredAny = true;
          } catch {
            // Best-effort Web Push.
          }

          const userPhone = phoneByUser.get(userId) ?? null;
          const alreadySentSms =
            Boolean(todaySmsRes.error) ||
            hasSentStaleDelistAlertToday(todayLogsByUser.get(userId) ?? [], now);

          if (userPhone && !alreadySentSms) {
            const cleanSmsBody = sanitizeOutboundText(reminder.smsBody);
            try {
              const smsRes = await sendSellerNotification({
                userId,
                phone: userPhone,
                category: "system_alert",
                body: cleanSmsBody,
              });
              if (smsRes.ok && !smsRes.suppressed) {
                deliveredAny = true;
              }
            } catch {
              // Best-effort SMS.
            }
          }

          if (deliveredAny) {
            totals.staleDelistRemindersSent++;
          }
        }
      }
    }
  } catch (err) {
    console.warn("[flock/cron/automation] stale delist pass warning:", err);
  }

  return NextResponse.json(
    {
      ok: true,
      usersProcessed,
      totals,
      ranAt: nowIso,
    },
    { headers: { "cache-control": "no-store" } }
  );
}

export async function GET(request: NextRequest) {
  return runScheduledAutomation(request);
}

export async function POST(request: NextRequest) {
  return runScheduledAutomation(request);
}
