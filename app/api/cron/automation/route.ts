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
import { supabaseAdmin } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const MAX_TASKS_PER_USER_PER_TICK = 15;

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
  if (candidates.length === 0) {
    return NextResponse.json(
      {
        ok: true,
        usersProcessed: 0,
        totals: {
          refreshesQueued: 0,
          sharesQueued: 0,
          offersQueued: 0,
          priceDropsApplied: 0,
          skipped: 0,
        },
        ranAt: nowIso,
      },
      { headers: { "cache-control": "no-store" } }
    );
  }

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

  const totals = {
    refreshesQueued: 0,
    sharesQueued: 0,
    offersQueued: 0,
    priceDropsApplied: 0,
    skipped: 0,
  };
  let usersProcessed = 0;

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
    if (rules.autoPriceDropEnabled) {
      const dueForDrop = findStaleListingsForRefresh(
        liveListings.map((l) => ({
          ...l,
          postedAt: l.posted_at,
          lastRefreshedAt: l.last_refreshed_at,
        })),
        rules.priceDropEveryDays,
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

        droppedListingIds.add(listing.id);
        dropsThisUser++;
        totals.priceDropsApplied++;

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

        const { error: insErr } = await admin.from("node_tasks").insert({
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
        });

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
          summary: `Scheduled refresh on ${CHANNEL_LABEL[listing.channel]} for "${title}" ($${price.toFixed(2)}).`,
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

    await admin
      .from("automation_rules")
      .update({ last_run_at: nowIso, updated_at: nowIso })
      .eq("user_id", userId);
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
