"use server";

import { revalidatePath } from "next/cache";
import {
  AUTOMATION_RULE_LIMITS,
  DEFAULT_AUTOMATION_RULES,
  OTL_CHANNELS,
  SHAREABLE_CHANNELS,
  computeOfferToLikersPrice,
  computeScheduledMarkdown,
  findStaleListingsForRefresh,
  getOtlCooldownHours,
  isOfferToLikersDue,
  isOtlChannel,
  isShareDue,
  isShareableChannel,
  rowToAutomationRules,
  validateAutomationRulesPatch,
  type AutomationRules,
  type AutomationRulesPatch,
  type AutomationRulesRow,
  type AutomationRunKind,
  type AutomationRunStatus,
} from "@/lib/automation";
import { CHANNEL_LABEL, CHANNELS, isConsignment, type Channel } from "@/lib/fees";
import { supabaseAdmin, supabaseServer } from "@/lib/supabase/server";

/**
 * Listing Autopilot server actions.
 *
 * Security & money invariants:
 *   - Every exported action authenticates via `supabaseServer().auth.getUser()`
 *     and never accepts a caller-supplied `userId`.
 *   - `node_tasks` and `automation_runs` writes use `supabaseAdmin()` scoped
 *     explicitly to `user.id` (matching `app/vault-actions.ts` and `0039`).
 *   - Every Offer-to-Likers price and scheduled markdown passes through the
 *     pure deterministic math in `lib/automation.ts` and refuses to breach
 *     `items.floor_price`.
 */

export type AutomationRunView = {
  id: string;
  kind: AutomationRunKind;
  channel: Channel | null;
  itemId: string | null;
  listingId: string | null;
  status: AutomationRunStatus;
  summary: string;
  createdAt: string;
};

export type AutopilotStats = {
  liveCount: number;
  staleCount: number;
  eligibleForOffersCount: number;
  missingFloorCount: number;
  activeChannels: Channel[];
  shareableActiveChannels: Channel[];
  otlActiveChannels: Channel[];
  queuedTasksCount: number;
};

export type AutopilotWorkspace = {
  rules: AutomationRules;
  recentRuns: AutomationRunView[];
  stats: AutopilotStats;
  hasReadyNode: boolean;
  nodeStatus: string | null;
  nodeUrl: string | null;
};

type ActionErr = { ok: false; error: string };
const fail = (error: string): ActionErr => ({ ok: false, error });

const MAX_BURST_PER_ACTION = 25;

type LiveListingRow = {
  id: string;
  item_id: string;
  channel: Channel;
  url: string | null;
  title: string | null;
  price: number | string;
  status: string;
  posted_at: string | null;
  last_refreshed_at?: string | null;
  last_offer_sent_at?: string | null;
  items:
    | { id: string; title: string | null; floor_price: number | string | null; list_price: number | string | null }
    | Array<{ id: string; title: string | null; floor_price: number | string | null; list_price: number | string | null }>
    | null;
};

function unwrapItem(row: LiveListingRow) {
  if (!row.items) return null;
  return Array.isArray(row.items) ? row.items[0] ?? null : row.items;
}

function toNumber(v: number | string | null | undefined): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

async function currentAuthedUser() {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return { supabase, user };
}

async function fetchLiveListingsForUser(userId: string): Promise<LiveListingRow[]> {
  const admin = supabaseAdmin();
  const withAutopilotCols = await admin
    .from("listings")
    .select(
      "id, item_id, channel, url, title, price, status, posted_at, last_refreshed_at, last_offer_sent_at, items ( id, title, floor_price, list_price )"
    )
    .eq("user_id", userId)
    .eq("status", "live");

  if (!withAutopilotCols.error && withAutopilotCols.data) {
    return withAutopilotCols.data as unknown as LiveListingRow[];
  }

  // Graceful fallback if migration 0046 hasn't added last_refreshed_at / last_offer_sent_at yet.
  const fallback = await admin
    .from("listings")
    .select("id, item_id, channel, url, title, price, status, posted_at, items ( id, title, floor_price, list_price )")
    .eq("user_id", userId)
    .eq("status", "live");

  return ((fallback.data ?? []) as unknown as LiveListingRow[]).map((row) => ({
    ...row,
    last_refreshed_at: null,
    last_offer_sent_at: null,
  }));
}

async function fetchRulesForUser(userId: string): Promise<AutomationRules> {
  const admin = supabaseAdmin();
  const { data, error } = await admin
    .from("automation_rules")
    .select(
      "auto_refresh_enabled, refresh_interval_days, auto_share_enabled, share_cadence_hours, auto_offer_likers_enabled, offer_discount_pct, offer_shipping_discount, auto_price_drop_enabled, price_drop_pct, price_drop_every_days, auto_negotiate_enabled, auto_accept_pct_of_ask, auto_delist_on_sale, last_run_at"
    )
    .eq("user_id", userId)
    .maybeSingle();

  if (error || !data) return { ...DEFAULT_AUTOMATION_RULES };
  return rowToAutomationRules(data as AutomationRulesRow);
}

async function logAutomationRuns(
  rows: Array<{
    user_id: string;
    kind: AutomationRunKind;
    channel?: Channel | null;
    item_id?: string | null;
    listing_id?: string | null;
    status: AutomationRunStatus;
    summary: string;
  }>
): Promise<void> {
  if (rows.length === 0) return;
  const admin = supabaseAdmin();
  await admin.from("automation_runs").insert(
    rows.map((r) => ({
      user_id: r.user_id,
      kind: r.kind,
      channel: r.channel ?? null,
      item_id: r.item_id ?? null,
      listing_id: r.listing_id ?? null,
      status: r.status,
      summary: r.summary,
    }))
  );
}

export async function getAutopilotWorkspace(): Promise<AutopilotWorkspace> {
  const empty: AutopilotWorkspace = {
    rules: { ...DEFAULT_AUTOMATION_RULES },
    recentRuns: [],
    stats: {
      liveCount: 0,
      staleCount: 0,
      eligibleForOffersCount: 0,
      missingFloorCount: 0,
      activeChannels: [],
      shareableActiveChannels: [],
      otlActiveChannels: [],
      queuedTasksCount: 0,
    },
    hasReadyNode: false,
    nodeStatus: null,
    nodeUrl: null,
  };

  const { supabase, user } = await currentAuthedUser();
  if (!user) return empty;

  const [rules, liveListings, runsRes, nodeRes, openTasksRes] = await Promise.all([
    fetchRulesForUser(user.id),
    fetchLiveListingsForUser(user.id),
    supabase
      .from("automation_runs")
      .select("id, kind, channel, item_id, listing_id, status, summary, created_at")
      .order("created_at", { ascending: false })
      .limit(30),
    supabase
      .from("nodes")
      .select("status, url, token_id, extension_tokens ( revoked_at )")
      .eq("user_id", user.id)
      .maybeSingle(),
    supabase
      .from("node_tasks")
      .select("id, kind")
      .in("status", ["queued", "running"]),
  ]);

  const nonConsignmentLive = liveListings.filter((l) => !isConsignment(l.channel));
  const stale = findStaleListingsForRefresh(
    nonConsignmentLive.map((l) => ({
      id: l.id,
      status: l.status,
      channel: l.channel,
      postedAt: l.posted_at,
      lastRefreshedAt: l.last_refreshed_at ?? null,
    })),
    rules.refreshIntervalDays
  );

  let eligibleForOffersCount = 0;
  let missingFloorCount = 0;
  const nowMs = Date.now();
  for (const l of nonConsignmentLive) {
    if (!isOtlChannel(l.channel)) continue;
    const item = unwrapItem(l);
    const floor = toNumber(item?.floor_price);
    const ask = toNumber(l.price);
    if (floor == null) {
      missingFloorCount++;
      continue;
    }
    if (ask == null) continue;
    if (!isOfferToLikersDue(l.last_offer_sent_at, getOtlCooldownHours(l.channel), nowMs)) {
      continue;
    }
    const calc = computeOfferToLikersPrice({
      askPrice: ask,
      floorPrice: floor,
      discountPct: rules.offerDiscountPct,
      channel: l.channel,
    });
    if (!calc.skipped && calc.offerPrice !== null) {
      eligibleForOffersCount++;
    }
  }

  const activeSet = new Set<Channel>(nonConsignmentLive.map((l) => l.channel));
  const activeChannels = CHANNELS.filter((ch) => activeSet.has(ch));

  const nodeData = nodeRes.data as unknown as {
    status: string;
    url: string | null;
    token_id: string | null;
    extension_tokens: { revoked_at: string | null } | null;
  } | null;
  const tokenRevoked = !nodeData?.token_id || Boolean(nodeData.extension_tokens?.revoked_at);
  const hasReadyNode = Boolean(nodeData && nodeData.status === "ready" && !tokenRevoked);

  const autopilotTaskKinds = new Set(["refresh_listing", "share_closet", "send_offers"]);
  const queuedTasksCount = ((openTasksRes.data ?? []) as Array<{ kind: string }>).filter((t) =>
    autopilotTaskKinds.has(t.kind)
  ).length;

  const recentRuns: AutomationRunView[] = (
    (runsRes.data ?? []) as unknown as Array<{
      id: string;
      kind: AutomationRunKind;
      channel: Channel | null;
      item_id: string | null;
      listing_id: string | null;
      status: AutomationRunStatus;
      summary: string;
      created_at: string;
    }>
  ).map((row) => ({
    id: row.id,
    kind: row.kind,
    channel: row.channel ?? null,
    itemId: row.item_id ?? null,
    listingId: row.listing_id ?? null,
    status: row.status,
    summary: row.summary,
    createdAt: row.created_at,
  }));

  return {
    rules,
    recentRuns,
    stats: {
      liveCount: nonConsignmentLive.length,
      staleCount: stale.length,
      eligibleForOffersCount,
      missingFloorCount,
      activeChannels,
      shareableActiveChannels: activeChannels.filter(isShareableChannel),
      otlActiveChannels: activeChannels.filter(isOtlChannel),
      queuedTasksCount,
    },
    hasReadyNode,
    nodeStatus: nodeData?.status ?? null,
    nodeUrl: nodeData?.url ?? null,
  };
}

export async function saveAutomationRules(
  patch: AutomationRulesPatch
): Promise<{ ok: true; rules: AutomationRules } | ActionErr> {
  const { supabase, user } = await currentAuthedUser();
  if (!user) return fail("You're signed out. Sign in and try again.");

  const validated = validateAutomationRulesPatch(patch);
  if (!validated.ok) return fail(validated.error);

  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("automation_rules")
    .upsert(
      {
        user_id: user.id,
        ...validated.dbPatch,
        updated_at: now,
      },
      { onConflict: "user_id" }
    )
    .select(
      "auto_refresh_enabled, refresh_interval_days, auto_share_enabled, share_cadence_hours, auto_offer_likers_enabled, offer_discount_pct, offer_shipping_discount, auto_price_drop_enabled, price_drop_pct, price_drop_every_days, auto_negotiate_enabled, auto_accept_pct_of_ask, auto_delist_on_sale, last_run_at"
    )
    .single();

  if (error) {
    return fail(
      /relation .* does not exist/i.test(error.message)
        ? "Autopilot tables aren't migrated yet — ask your admin to run `npm run migrate`."
        : error.message
    );
  }

  revalidatePath("/autopilot");
  revalidatePath("/");
  return { ok: true, rules: rowToAutomationRules(data as AutomationRulesRow) };
}

export async function refreshStaleListingsNow(opts?: {
  listingIds?: string[];
  forceAll?: boolean;
}): Promise<{ ok: true; queued: number; skipped: number } | ActionErr> {
  const { user } = await currentAuthedUser();
  if (!user) return fail("You're signed out.");

  const [rules, liveListings] = await Promise.all([
    fetchRulesForUser(user.id),
    fetchLiveListingsForUser(user.id),
  ]);

  const nonConsignment = liveListings.filter((l) => !isConsignment(l.channel));

  let candidates: LiveListingRow[];
  if (opts?.listingIds && opts.listingIds.length > 0) {
    const idSet = new Set(opts.listingIds);
    candidates = nonConsignment.filter((l) => idSet.has(l.id));
  } else if (opts?.forceAll) {
    candidates = nonConsignment;
  } else {
    const staleIds = new Set(
      findStaleListingsForRefresh(
        nonConsignment.map((l) => ({
          id: l.id,
          status: l.status,
          channel: l.channel,
          postedAt: l.posted_at,
          lastRefreshedAt: l.last_refreshed_at ?? null,
        })),
        rules.refreshIntervalDays
      ).map((l) => l.id)
    );
    candidates = nonConsignment.filter((l) => staleIds.has(l.id));
  }

  if (candidates.length === 0) {
    return { ok: true, queued: 0, skipped: nonConsignment.length };
  }

  const admin = supabaseAdmin();
  const { data: existingTasks } = await admin
    .from("node_tasks")
    .select("listing_id")
    .eq("user_id", user.id)
    .eq("kind", "refresh_listing")
    .in("status", ["queued", "running"]);

  const alreadyQueued = new Set(
    ((existingTasks ?? []) as Array<{ listing_id: string | null }>)
      .map((t) => t.listing_id)
      .filter((id): id is string => Boolean(id))
  );

  const now = new Date().toISOString();
  let queued = 0;
  let skipped = 0;
  const runLogs: Parameters<typeof logAutomationRuns>[0] = [];

  for (const listing of candidates.slice(0, MAX_BURST_PER_ACTION)) {
    if (alreadyQueued.has(listing.id)) {
      skipped++;
      continue;
    }
    const item = unwrapItem(listing);
    const title = listing.title ?? item?.title ?? "Untitled listing";
    const price = toNumber(listing.price) ?? 0;

    const { error } = await admin.from("node_tasks").insert({
      user_id: user.id,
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

    if (error) {
      return fail(`Couldn't queue refresh task: ${error.message}`);
    }

    await admin
      .from("listings")
      .update({ last_refreshed_at: now })
      .eq("id", listing.id)
      .eq("user_id", user.id);

    queued++;
    runLogs.push({
      user_id: user.id,
      kind: "refresh_listing",
      channel: listing.channel,
      item_id: listing.item_id,
      listing_id: listing.id,
      status: "queued",
      summary: `Queued refresh on ${CHANNEL_LABEL[listing.channel]} for "${title}" ($${price.toFixed(2)}).`,
    });
  }

  if (candidates.length > MAX_BURST_PER_ACTION) {
    skipped += candidates.length - MAX_BURST_PER_ACTION;
  }

  await logAutomationRuns(runLogs);
  revalidatePath("/autopilot");
  revalidatePath("/");
  return { ok: true, queued, skipped };
}

export async function shareClosetNow(
  channels?: Channel[]
): Promise<{ ok: true; queued: number; skipped: number; channels: Channel[] } | ActionErr> {
  const { user } = await currentAuthedUser();
  if (!user) return fail("You're signed out.");

  const [rules, liveListings] = await Promise.all([
    fetchRulesForUser(user.id),
    fetchLiveListingsForUser(user.id),
  ]);

  let targetChannels: Channel[];
  if (channels && channels.length > 0) {
    targetChannels = channels.filter(
      (ch, idx, arr) => isShareableChannel(ch) && arr.indexOf(ch) === idx
    );
  } else {
    const liveChannels = new Set<Channel>(liveListings.map((l) => l.channel));
    targetChannels = SHAREABLE_CHANNELS.filter((ch) => liveChannels.has(ch));

    // If no live listings are tracked yet, fall back to connected Vault shareable accounts.
    if (targetChannels.length === 0) {
      const admin = supabaseAdmin();
      const { data: creds } = await admin
        .from("vault_credentials")
        .select("channel")
        .eq("user_id", user.id)
        .eq("session_status", "connected");
      const connected = new Set<Channel>(
        ((creds ?? []) as Array<{ channel: Channel }>).map((c) => c.channel)
      );
      targetChannels = SHAREABLE_CHANNELS.filter((ch) => connected.has(ch));
    }
  }

  if (targetChannels.length === 0) {
    return { ok: true, queued: 0, skipped: 0, channels: [] };
  }

  const admin = supabaseAdmin();
  const { data: openShareTasks } = await admin
    .from("node_tasks")
    .select("channel")
    .eq("user_id", user.id)
    .eq("kind", "share_closet")
    .in("status", ["queued", "running"]);

  const busyChannels = new Set<string>(
    ((openShareTasks ?? []) as Array<{ channel: string | null }>)
      .map((t) => t.channel)
      .filter((c): c is string => Boolean(c))
  );

  let queued = 0;
  let skipped = 0;
  const queuedChannels: Channel[] = [];
  const runLogs: Parameters<typeof logAutomationRuns>[0] = [];

  for (const ch of targetChannels) {
    if (busyChannels.has(ch)) {
      skipped++;
      continue;
    }

    const { error } = await admin.from("node_tasks").insert({
      user_id: user.id,
      kind: "share_closet",
      channel: ch,
      payload: {
        maxItems: 10,
        cadenceHours: rules.shareCadenceHours,
      },
      status: "queued",
    });

    if (error) {
      return fail(`Couldn't queue closet share on ${CHANNEL_LABEL[ch]}: ${error.message}`);
    }

    queued++;
    queuedChannels.push(ch);
    runLogs.push({
      user_id: user.id,
      kind: "share_closet",
      channel: ch,
      status: "queued",
      summary: `Queued closet share & bump on ${CHANNEL_LABEL[ch]} (up to 10 active listings).`,
    });
  }

  await logAutomationRuns(runLogs);
  revalidatePath("/autopilot");
  return { ok: true, queued, skipped, channels: queuedChannels };
}

export async function sendOffersToLikersNow(opts?: {
  discountPct?: number;
  shippingDiscount?: boolean;
}): Promise<{ ok: true; queued: number; skipped: number; clampedCount: number } | ActionErr> {
  const { user } = await currentAuthedUser();
  if (!user) return fail("You're signed out.");

  const [rules, liveListings] = await Promise.all([
    fetchRulesForUser(user.id),
    fetchLiveListingsForUser(user.id),
  ]);

  const discountPct = opts?.discountPct ?? rules.offerDiscountPct;
  const shippingDiscount = opts?.shippingDiscount ?? rules.offerShippingDiscount;

  if (
    !Number.isInteger(discountPct) ||
    discountPct < AUTOMATION_RULE_LIMITS.offerDiscountPct.min ||
    discountPct > AUTOMATION_RULE_LIMITS.offerDiscountPct.max
  ) {
    return fail(
      `Offer discount must be a whole number between ${AUTOMATION_RULE_LIMITS.offerDiscountPct.min}% and ${AUTOMATION_RULE_LIMITS.offerDiscountPct.max}%.`
    );
  }

  const otlListings = liveListings.filter(
    (l) => !isConsignment(l.channel) && isOtlChannel(l.channel)
  );
  if (otlListings.length === 0) {
    return { ok: true, queued: 0, skipped: 0, clampedCount: 0 };
  }

  const admin = supabaseAdmin();
  const { data: existingTasks } = await admin
    .from("node_tasks")
    .select("listing_id")
    .eq("user_id", user.id)
    .eq("kind", "send_offers")
    .in("status", ["queued", "running"]);

  const busyListings = new Set(
    ((existingTasks ?? []) as Array<{ listing_id: string | null }>)
      .map((t) => t.listing_id)
      .filter((id): id is string => Boolean(id))
  );

  const now = new Date().toISOString();
  const nowMs = Date.now();
  let queued = 0;
  let skipped = 0;
  let clampedCount = 0;
  const runLogs: Parameters<typeof logAutomationRuns>[0] = [];

  for (const listing of otlListings) {
    if (queued >= MAX_BURST_PER_ACTION) {
      skipped++;
      continue;
    }
    if (busyListings.has(listing.id)) {
      skipped++;
      continue;
    }
    if (!isOfferToLikersDue(listing.last_offer_sent_at, getOtlCooldownHours(listing.channel), nowMs)) {
      skipped++;
      continue;
    }

    const item = unwrapItem(listing);
    const askPrice = toNumber(listing.price);
    const floorPrice = toNumber(item?.floor_price);
    const title = listing.title ?? item?.title ?? "Untitled listing";

    if (askPrice == null || floorPrice == null) {
      skipped++;
      continue;
    }

    const offer = computeOfferToLikersPrice({
      askPrice,
      floorPrice,
      discountPct,
      channel: listing.channel,
    });
    if (offer.skipped || offer.offerPrice === null || offer.offerPrice < floorPrice) {
      skipped++;
      continue;
    }

    const { error } = await admin.from("node_tasks").insert({
      user_id: user.id,
      kind: "send_offers",
      channel: listing.channel,
      item_id: listing.item_id,
      listing_id: listing.id,
      payload: {
        url: listing.url ?? null,
        title,
        askPrice,
        offerPrice: offer.offerPrice,
        discountPct,
        shippingDiscount,
      },
      status: "queued",
    });

    if (error) {
      return fail(`Couldn't queue Offer to Likers: ${error.message}`);
    }

    await admin
      .from("listings")
      .update({ last_offer_sent_at: now })
      .eq("id", listing.id)
      .eq("user_id", user.id);

    queued++;
    if (offer.clampedToFloor) clampedCount++;
    const clampNote = offer.clampedToFloor
      ? ` (clamped to $${floorPrice.toFixed(2)} floor)`
      : ` (${discountPct}% off $${askPrice.toFixed(2)})`;
    const shipNote = shippingDiscount ? " + shipping discount" : "";

    runLogs.push({
      user_id: user.id,
      kind: "send_offers",
      channel: listing.channel,
      item_id: listing.item_id,
      listing_id: listing.id,
      status: "queued",
      summary: `Queued $${offer.offerPrice.toFixed(2)} offer to likers on ${CHANNEL_LABEL[listing.channel]} for "${title}"${clampNote}${shipNote}.`,
    });
  }

  await logAutomationRuns(runLogs);
  revalidatePath("/autopilot");
  revalidatePath("/");
  return { ok: true, queued, skipped, clampedCount };
}

export async function runAutopilotCycleNow(): Promise<
  | {
      ok: true;
      refreshesQueued: number;
      sharesQueued: number;
      offersQueued: number;
      priceDropsApplied: number;
      skipped: number;
      summary: string;
    }
  | ActionErr
> {
  const { user } = await currentAuthedUser();
  if (!user) return fail("You're signed out.");

  const rules = await fetchRulesForUser(user.id);
  const admin = supabaseAdmin();
  const now = new Date().toISOString();
  const nowMs = Date.now();

  // If the seller hasn't toggled any individual scheduled switch on yet, clicking
  // "Run full autopilot cycle" still runs non-destructive refresh + share + floor-safe OTL,
  // while keeping price drops strictly gated behind `autoPriceDropEnabled`.
  const anyScheduleOn =
    rules.autoRefreshEnabled ||
    rules.autoShareEnabled ||
    rules.autoOfferLikersEnabled ||
    rules.autoPriceDropEnabled;

  let refreshesQueued = 0;
  let sharesQueued = 0;
  let offersQueued = 0;
  let priceDropsApplied = 0;
  let skipped = 0;

  if (rules.autoRefreshEnabled || !anyScheduleOn) {
    const r = await refreshStaleListingsNow();
    if (!r.ok) return r;
    refreshesQueued += r.queued;
    skipped += r.skipped;
  }

  if (rules.autoShareEnabled || !anyScheduleOn) {
    // Respect cadence against recent share_closet runs per channel.
    const { data: recentShares } = await admin
      .from("automation_runs")
      .select("channel, created_at")
      .eq("user_id", user.id)
      .eq("kind", "share_closet")
      .order("created_at", { ascending: false })
      .limit(40);

    const lastSharedByChannel = new Map<Channel, string>();
    for (const row of (recentShares ?? []) as Array<{ channel: Channel | null; created_at: string }>) {
      if (row.channel && !lastSharedByChannel.has(row.channel)) {
        lastSharedByChannel.set(row.channel, row.created_at);
      }
    }

    const liveListings = await fetchLiveListingsForUser(user.id);
    const activeShareable = SHAREABLE_CHANNELS.filter((ch) =>
      liveListings.some((l) => l.channel === ch)
    );
    const dueChannels = activeShareable.filter((ch) =>
      isShareDue(lastSharedByChannel.get(ch) ?? null, rules.shareCadenceHours, nowMs)
    );

    if (dueChannels.length > 0) {
      const s = await shareClosetNow(dueChannels);
      if (!s.ok) return s;
      sharesQueued += s.queued;
      skipped += s.skipped;
    } else {
      skipped += activeShareable.length;
    }
  }

  if (rules.autoOfferLikersEnabled || !anyScheduleOn) {
    const o = await sendOffersToLikersNow({
      discountPct: rules.offerDiscountPct,
      shippingDiscount: rules.offerShippingDiscount,
    });
    if (!o.ok) return o;
    offersQueued += o.queued;
    skipped += o.skipped;
  }

  if (rules.autoPriceDropEnabled) {
    const liveListings = await fetchLiveListingsForUser(user.id);
    const dueForDrop = findStaleListingsForRefresh(
      liveListings
        .filter((l) => !isConsignment(l.channel))
        .map((l) => ({
          ...l,
          postedAt: l.posted_at,
          lastRefreshedAt: l.last_refreshed_at ?? null,
        })),
      rules.priceDropEveryDays,
      nowMs
    );

    const runLogs: Parameters<typeof logAutomationRuns>[0] = [];
    for (const listing of dueForDrop.slice(0, MAX_BURST_PER_ACTION)) {
      const item = unwrapItem(listing);
      const askPrice = toNumber(listing.price);
      const floorPrice = toNumber(item?.floor_price);
      const title = listing.title ?? item?.title ?? "Untitled listing";

      if (askPrice == null || floorPrice == null) {
        skipped++;
        continue;
      }

      const drop = computeScheduledMarkdown({
        askPrice,
        floorPrice,
        dropPct: rules.priceDropPct,
      });

      if (drop.skipped || drop.nextPrice === null || drop.nextPrice < floorPrice) {
        skipped++;
        continue;
      }

      const { error: upErr } = await admin
        .from("listings")
        .update({ price: drop.nextPrice, last_refreshed_at: now })
        .eq("id", listing.id)
        .eq("user_id", user.id);

      if (upErr) {
        skipped++;
        continue;
      }

      await admin.from("node_tasks").insert({
        user_id: user.id,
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

      priceDropsApplied++;
      runLogs.push({
        user_id: user.id,
        kind: "price_drop",
        channel: listing.channel,
        item_id: listing.item_id,
        listing_id: listing.id,
        status: "done",
        summary: `Dropped "${title}" on ${CHANNEL_LABEL[listing.channel]} from $${askPrice.toFixed(2)} to $${drop.nextPrice.toFixed(2)}${drop.clampedToFloor ? ` (stopped at $${floorPrice.toFixed(2)} floor)` : ""}.`,
      });
    }

    await logAutomationRuns(runLogs);
  }

  await admin.from("automation_rules").upsert(
    {
      user_id: user.id,
      last_run_at: now,
      updated_at: now,
    },
    { onConflict: "user_id" }
  );

  const parts: string[] = [];
  if (refreshesQueued > 0) parts.push(`${refreshesQueued} refresh${refreshesQueued === 1 ? "" : "es"} queued`);
  if (sharesQueued > 0) parts.push(`${sharesQueued} closet share${sharesQueued === 1 ? "" : "s"} queued`);
  if (offersQueued > 0) parts.push(`${offersQueued} floor-safe offer${offersQueued === 1 ? "" : "s"} queued`);
  if (priceDropsApplied > 0) parts.push(`${priceDropsApplied} markdown${priceDropsApplied === 1 ? "" : "s"} applied`);

  const summary =
    parts.length > 0
      ? `Autopilot cycle complete: ${parts.join(" · ")}.`
      : "Everything is fresh and up to date — nothing due right now.";

  revalidatePath("/autopilot");
  revalidatePath("/");
  return {
    ok: true,
    refreshesQueued,
    sharesQueued,
    offersQueued,
    priceDropsApplied,
    skipped,
    summary,
  };
}
