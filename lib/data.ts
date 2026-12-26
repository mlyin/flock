import { supabaseServer } from "./supabase/server";
import { computeFees, projectedNet, type Channel } from "./fees";
import { detectDrift } from "./drift";
import { assessAll, type ChannelHealth, type SyncRow } from "./heartbeat";
import {
  AGING_DAYS,
  agingBuckets,
  bestProjection,
  daysListedFor,
  filterAndSortItems,
  isStaleItem,
  isUnlistedItem,
  shelfAge,
  summarize,
  type AgingBuckets,
  type Fee,
  type Item,
  type ItemFilter,
  type ItemFull,
  type Listing,
  type Photo,
  type Sale,
  type Summary,
} from "./inventory";

export {
  AGING_DAYS,
  agingBuckets,
  bestProjection,
  daysListedFor,
  filterAndSortItems,
  isStaleItem,
  isUnlistedItem,
  shelfAge,
  summarize,
  type AgingBuckets,
  type Fee,
  type Item,
  type ItemFilter,
  type ItemFull,
  type Listing,
  type Photo,
  type Sale,
  type Summary,
};

/**
 * All reads and writes go through the request-scoped Supabase client, so every
 * query runs as the signed-in user and row-level security does the filtering.
 * You will not find a `where user_id = ...` below — that's deliberate. Postgres
 * enforces it, which means forgetting one here returns nothing rather than
 * leaking someone else's inventory.
 *
 * Inserts are the exception: RLS checks `auth.uid() = user_id`, so writes must
 * set user_id explicitly or they're rejected.
 */

/** PostgREST can hand numeric back as a string depending on the driver path. */
const num = (v: unknown) => (typeof v === "number" ? v : Number(v ?? 0));
const round = (n: number) => Math.round(n * 100) / 100;
const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);

function shapeItem(row: Record<string, unknown>): Item {
  return {
    ...(row as unknown as Item),
    cost_basis: num(row.cost_basis),
    floor_price: row.floor_price == null ? null : num(row.floor_price),
    list_price: row.list_price == null ? null : num(row.list_price),
    target_profit: row.target_profit == null ? null : num(row.target_profit),
    flaws: Array.isArray(row.flaws) ? (row.flaws as string[]) : [],
  };
}

export async function getItems(filter: ItemFilter = {}): Promise<ItemFull[]> {
  const supabase = await supabaseServer();

  // One round trip instead of five. PostgREST resolves the foreign keys.
  const { data, error } = await supabase
    .from("items")
    .select(
      `*,
       photos (*),
       listings (*, sales (*, fees (*)))`
    )
    .order("sku");

  if (error) throw new Error(`Loading inventory failed: ${error.message}`);

  const rows: ItemFull[] = (data ?? []).map((raw) => {
    const item = shapeItem(raw);
    const listings: Listing[] = (raw.listings ?? []).map((l: Record<string, unknown>) => ({
      ...(l as unknown as Listing),
      price: num(l.price),
      shipping_price: num(l.shipping_price),
    }));

    const photos: Photo[] = (raw.photos ?? [])
      .map((p: Record<string, unknown>) => p as unknown as Photo)
      .sort((a: Photo, b: Photo) => a.sort_order - b.sort_order);

    // A garment sells once, on one channel. Find whichever listing carries it.
    let sale: ItemFull["sale"] = null;
    for (const listing of raw.listings ?? []) {
      const rawSale = (listing.sales ?? [])[0];
      if (!rawSale) continue;

      const fees: Fee[] = (rawSale.fees ?? []).map((f: Record<string, unknown>) => ({
        ...(f as unknown as Fee),
        amount: num(f.amount),
      }));
      const feeTotal = round(sum(fees.map((f) => f.amount)));
      const soldPrice = num(rawSale.sold_price);
      const collected = num(rawSale.shipping_collected);
      const shipCost = num(rawSale.shipping_cost);
      const net = round(soldPrice + collected - feeTotal - shipCost);

      sale = {
        ...(rawSale as unknown as Sale),
        sold_price: soldPrice,
        shipping_collected: collected,
        shipping_cost: shipCost,
        channel: listing.channel as Channel,
        fees,
        feeTotal,
        net,
        profit: round(net - item.cost_basis),
      };
      break;
    }

    const live = listings.filter((l) => l.status === "live").map((l) => l.price);
    return { ...item, listings, photos, sale, askingPrice: live.length ? Math.min(...live) : null };
  });

  return filterAndSortItems(rows, filter);
}

export async function getItem(id: string): Promise<ItemFull | null> {
  return (await getItems()).find((i) => i.id === id) ?? null;
}

/* ------------------------------------------------------------------ photos */

/** Photos uploaded but not yet identified — the inbox is a query now, not a folder. */
export async function getUnassignedPhotos(): Promise<Photo[]> {
  const supabase = await supabaseServer();
  const { data, error } = await supabase
    .from("photos")
    .select("*")
    .is("item_id", null)
    .order("created_at");

  if (error) throw new Error(`Loading the inbox failed: ${error.message}`);
  return (data ?? []) as Photo[];
}

/**
 * The bucket is private, so images are reached through short-lived signed URLs
 * rather than public links. One hour is plenty for a page view.
 */
export async function signPhotos(paths: string[]): Promise<Record<string, string>> {
  if (paths.length === 0) return {};
  const supabase = await supabaseServer();
  const { data, error } = await supabase.storage.from("photos").createSignedUrls(paths, 3600);
  if (error) throw new Error(`Signing photo URLs failed: ${error.message}`);

  const map: Record<string, string> = {};
  for (const entry of data ?? []) {
    if (entry.path && entry.signedUrl) map[entry.path] = entry.signedUrl;
  }
  return map;
}

export { computeFees, projectedNet };

export type FillReport = {
  id: string;
  channel: Channel;
  created_at: string;
  filled: string[];
  missing: string[];
  blocked: string[];
  errors: string[];
  controls: { id?: string; label?: string; value?: string; required?: boolean; error?: string }[];
  url: string | null;
};

/**
 * The most recent fill attempt per channel for one garment.
 *
 * Exists so a broken fill can be read rather than described. Before this, the
 * validation text a marketplace showed reached anyone who could act on it only
 * as a photograph of a red message.
 */
export async function fillReportsFor(itemId: string): Promise<FillReport[]> {
  const supabase = await supabaseServer();

  const { data } = await supabase
    .from("fill_reports")
    .select("id, channel, created_at, filled, missing, blocked, errors, controls, url, listing_id, listings!inner(item_id)")
    .eq("listings.item_id", itemId)
    .order("created_at", { ascending: false })
    .limit(40);

  const newest = new Map<Channel, FillReport>();
  for (const row of (data ?? []) as unknown as FillReport[]) {
    if (!newest.has(row.channel)) newest.set(row.channel, row);
  }
  return [...newest.values()];
}

export type DelistTask = {
  id: string;
  channel: Channel;
  sold_on: Channel;
  created_at: string;
  listing: { id: string; url: string | null; title: string | null } | null;
  item: { id: string; sku: string; title: string } | null;
};

/**
 * Listings that are still up for something already sold.
 *
 * Newest first: the sale that just happened is the one whose other listings a
 * buyer is most likely to be looking at right now.
 */
export async function openDelistTasks(): Promise<DelistTask[]> {
  const supabase = await supabaseServer();

  const { data } = await supabase
    .from("delist_tasks")
    .select(
      "id, channel, sold_on, created_at, listings (id, url, title), items (id, sku, title)"
    )
    .eq("state", "open")
    .order("created_at", { ascending: false });

  return ((data ?? []) as unknown as Record<string, unknown>[]).map((row) => ({
    id: row.id as string,
    channel: row.channel as Channel,
    sold_on: row.sold_on as Channel,
    created_at: row.created_at as string,
    listing: (row.listings ?? null) as DelistTask["listing"],
    item: (row.items ?? null) as DelistTask["item"],
  }));
}

export type PriceDriftView = {
  listingId: string;
  channel: Channel;
  url: string | null;
  ours: number;
  theirs: number;
  delta: number;
  seenAt: string | null;
  item: { id: string; sku: string; title: string; brand: string | null } | null;
};

/**
 * Live listings whose price on the marketplace is not the price Flock has.
 *
 * The comparison itself lives in lib/drift.ts so it can be tested without a
 * database; this only fetches. Restricted to live listings: a draft has never
 * been on a marketplace, and a sold or ended one keeps the price it went for.
 */
export async function priceDrift(): Promise<PriceDriftView[]> {
  const supabase = await supabaseServer();

  const { data } = await supabase
    .from("listings")
    .select(
      "id, item_id, channel, price, market_price, market_price_at, price_drift_ack, url, items (id, sku, title, brand)"
    )
    .eq("status", "live")
    .not("market_price", "is", null);

  const rows = (data ?? []) as unknown as Record<string, unknown>[];

  // num() folds null to 0, which drift.ts reads as a failed price read rather
  // than "never set". Same outcome here, but keep the distinction honest.
  const maybe = (v: unknown) => (v === null || v === undefined ? null : num(v));

  const drifts = detectDrift(
    rows.map((r) => ({
      id: r.id as string,
      item_id: r.item_id as string,
      channel: r.channel as string,
      price: maybe(r.price),
      market_price: maybe(r.market_price),
      price_drift_ack: maybe(r.price_drift_ack),
    }))
  );

  const byId = new Map(rows.map((r) => [r.id as string, r]));

  return drifts.map((d) => {
    const row = byId.get(d.listing.id)!;
    return {
      listingId: d.listing.id,
      channel: d.listing.channel as Channel,
      url: (row.url ?? null) as string | null,
      ours: d.ours,
      theirs: d.theirs,
      delta: d.delta,
      seenAt: (row.market_price_at ?? null) as string | null,
      item: (row.items ?? null) as PriceDriftView["item"],
    };
  });
}

/**
 * When each channel last reported in.
 *
 * `channel_syncs` has been written on every sync since March and read by
 * nothing. This is the reader — see lib/heartbeat.ts for why silence is the
 * failure mode worth surfacing.
 */
export async function syncHealth(): Promise<ChannelHealth[]> {
  const supabase = await supabaseServer();
  const [{ data: syncRows }, { data: liveListings }] = await Promise.all([
    supabase.from("channel_syncs").select("channel, last_sync_at, found, error"),
    supabase.from("listings").select("channel").eq("status", "live"),
  ]);

  const liveChannels = new Set(
    ((liveListings ?? []) as Array<{ channel: string }>).map((r) => r.channel)
  );
  // Only alert on channels that currently have live listings (or reported an explicit error),
  // so draft-only channels that auto-sync intentionally skips don't permanently show as silent.
  const relevant = ((syncRows ?? []) as SyncRow[]).filter(
    (row) => liveChannels.has(row.channel) || Boolean(row.error)
  );

  return assessAll(relevant, new Date());
}
