import { CHANNELS, projectedNet, type Channel } from "./fees";
import type { Custody } from "./custody";

/**
 * Pure inventory domain helpers — filtering, search, sorting, shelf-age
 * bucketing, and closet financial summaries.
 *
 * Kept free of Supabase / Next.js server imports so unit tests run directly
 * without database or request-context mocking.
 */

export const AGING_DAYS = 45;

export type Item = {
  id: string;
  sku: string;
  title: string;
  brand: string | null;
  category: string;
  size: string | null;
  color: string | null;
  swatch: string | null;
  material: string | null;
  /** Manufacturer's style/model code from the inner tag. The catalog join key for StockX. */
  style_code: string | null;
  condition: string;
  flaws: string[];
  cost_basis: number;
  floor_price: number | null;
  list_price: number | null;
  /** Profit wanted over cost_basis. Null when the seller hasn't set one. */
  target_profit: number | null;
  package_size: string | null;
  acquired_at: string | null;
  source: string | null;
  status: string;
  review_state: string;
  notes: string | null;
  created_at: string;
  /** Where the garment physically is. See lib/custody.ts. */
  custody: Custody;
  /** The consignor holding it, or null. Only meaningful while consigned. */
  consigned_to: Channel | null;
  consigned_at: string | null;
  /** Completed-sale summary from lib/comps.ts. Null means nobody has looked. */
  comps: Record<string, unknown> | null;
  comps_at: string | null;
};

export type Listing = {
  id: string;
  item_id: string;
  channel: Channel;
  url: string | null;
  title: string | null;
  description: string | null;
  price: number;
  shipping_price: number;
  status: string;
  posted_at: string | null;
  /** Channel-specific extras: eBay specifics and category, Depop tags, price band. */
  draft: {
    category?: string;
    specifics?: Record<string, string>;
    tags?: string[];
    price?: { low: number; suggested: number; high: number; reasoning: string };
  } | null;
  drafted_by: string | null;
};

export type Photo = {
  id: string;
  item_id: string | null;
  storage_path: string;
  role: string;
  sort_order: number;
  bytes: number | null;
  created_at: string;
};

export type Sale = {
  id: string;
  listing_id: string;
  sold_price: number;
  shipping_collected: number;
  shipping_cost: number;
  sold_at: string;
};

export type Fee = { id: string; sale_id: string; kind: string; label: string; amount: number };

export type ItemFull = Item & {
  listings: Listing[];
  photos: Photo[];
  sale: (Sale & { channel: Channel; fees: Fee[]; feeTotal: number; net: number; profit: number }) | null;
  askingPrice: number | null;
};

export type ItemFilter = {
  status?: string;
  channel?: string;
  sort?: string;
  q?: string;
};

const round = (n: number) => Math.round(n * 100) / 100;
const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);

/** Earliest valid listing timestamp across all marketplaces for an item. */
export function earliestPostedMs(item: ItemFull): number | null {
  let earliest = Number.POSITIVE_INFINITY;
  for (const l of item.listings) {
    if (!l.posted_at) continue;
    const ms = Date.parse(l.posted_at);
    if (Number.isFinite(ms) && ms < earliest) earliest = ms;
  }
  return Number.isFinite(earliest) ? earliest : null;
}

export function daysListedFor(item: ItemFull, nowMs = Date.now()): number | null {
  const firstMs = earliestPostedMs(item);
  if (firstMs === null) return null;
  return Math.max(0, Math.floor((nowMs - firstMs) / 86_400_000));
}

/** Live age from the first listing across all platforms, or days-to-sell for a sold item. */
export function shelfAge(
  item: ItemFull,
  nowMs = Date.now()
): { days: number; kind: "listed" | "to-sell" } | null {
  if (item.sale) {
    const firstMs = earliestPostedMs(item);
    const soldMs = Date.parse(item.sale.sold_at);
    if (firstMs === null || !Number.isFinite(soldMs)) return null;
    const days = Math.round((soldMs - firstMs) / 86_400_000);
    return { days: Math.max(0, days), kind: "to-sell" };
  }
  const listed = daysListedFor(item, nowMs);
  return listed === null ? null : { days: listed, kind: "listed" };
}

/** Best net across the channels an item is actually live on. */
export function bestProjection(item: ItemFull): { net: number; channel: Channel } | null {
  const live = item.listings.filter((l) => l.status === "live");
  if (!live.length) return null;
  return live
    .map((l) => ({
      channel: l.channel,
      net: projectedNet(l.channel, l.price, {
        shippingCollected: l.shipping_price,
        shippingCost: l.shipping_price,
      }),
    }))
    .reduce((best, cur) => (cur.net > best.net ? cur : best));
}

export function isStaleItem(item: ItemFull, nowMs = Date.now(), agingDays = AGING_DAYS): boolean {
  if (item.status !== "listed" || item.sale) return false;
  const shelf = shelfAge(item, nowMs);
  return shelf !== null && shelf.days >= agingDays;
}

export function isUnlistedItem(item: ItemFull): boolean {
  return item.review_state !== "unreviewed" && item.listings.length === 0 && item.status !== "sold";
}

function matchesSearch(item: ItemFull, query: string): boolean {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return true;

  const haystack = [
    item.sku,
    item.title,
    item.brand,
    item.category,
    item.size,
    item.color,
    item.material,
    item.style_code,
    item.notes,
    item.status,
    item.review_state,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return tokens.every((tok) => haystack.includes(tok));
}

/**
 * Filter and sort an already-loaded inventory list without hitting Postgres a
 * second time. Handles `status=unreviewed`, `status=unlisted`, `status=stale`,
 * standard statuses (`listed`, `sold`, `draft`), `channel`, and multi-token
 * search `q`.
 */
export function filterAndSortItems(
  items: ItemFull[],
  filter: ItemFilter = {},
  nowMs = Date.now()
): ItemFull[] {
  let rows = [...items];

  if (filter.status && filter.status !== "all") {
    switch (filter.status) {
      case "unreviewed":
        rows = rows.filter((r) => r.review_state === "unreviewed");
        break;
      case "unlisted":
        rows = rows.filter((r) => isUnlistedItem(r));
        break;
      case "stale":
        rows = rows.filter((r) => isStaleItem(r, nowMs));
        break;
      default:
        rows = rows.filter((r) => r.status === filter.status);
        break;
    }
  }

  if (filter.channel && filter.channel !== "all") {
    rows = rows.filter((r) =>
      r.listings.some((l) => l.channel === filter.channel && l.status !== "draft")
    );
  }

  if (filter.q && filter.q.trim()) {
    rows = rows.filter((r) => matchesSearch(r, filter.q!));
  }

  const daysListed = (r: ItemFull) => {
    if (r.sale) return -1; // sold stock isn't stale stock
    const d = daysListedFor(r, nowMs);
    return d === null ? -1 : d;
  };

  switch (filter.sort) {
    case "aging":
      rows.sort((a, b) => daysListed(b) - daysListed(a));
      break;
    case "profit":
      rows.sort((a, b) => (b.sale?.profit ?? -Infinity) - (a.sale?.profit ?? -Infinity));
      break;
    case "price":
      rows.sort((a, b) => (b.askingPrice ?? 0) - (a.askingPrice ?? 0));
      break;
    default:
      rows.sort((a, b) => a.sku.localeCompare(b.sku, undefined, { numeric: true }));
      break;
  }

  return rows;
}

export type AgingBuckets = {
  fresh: number; // 0-14 days listed
  active: number; // 15-44 days listed
  stale: number; // 45+ days listed
  totalListed: number;
};

export function agingBuckets(items: ItemFull[], nowMs = Date.now()): AgingBuckets {
  let fresh = 0;
  let active = 0;
  let stale = 0;
  for (const item of items) {
    if (item.status !== "listed" || item.sale) continue;
    const days = daysListedFor(item, nowMs);
    if (days === null || days < 15) fresh++;
    else if (days < AGING_DAYS) active++;
    else stale++;
  }
  return { fresh, active, stale, totalListed: fresh + active + stale };
}

export type Summary = ReturnType<typeof summarize>;

export function summarize(items: ItemFull[], nowMs = Date.now()) {
  const sold = items.filter((i) => i.sale);

  const byStatus: Record<string, number> = {};
  for (const i of items) byStatus[i.status] = (byStatus[i.status] ?? 0) + 1;

  const grossRevenue = round(sum(sold.map((i) => i.sale!.sold_price + i.sale!.shipping_collected)));
  const feesPaid = round(sum(sold.map((i) => i.sale!.feeTotal)));
  const shippingPaid = round(sum(sold.map((i) => i.sale!.shipping_cost)));
  const netProceeds = round(grossRevenue - feesPaid - shippingPaid);
  const costOfGoodsSold = round(sum(sold.map((i) => i.cost_basis)));
  const listedOrSold = items.filter((i) => i.status === "listed" || i.status === "sold").length;

  const liveItems = items.filter((i) => !i.sale && i.status === "listed");
  const potentialLiveNet = round(
    sum(liveItems.map((i) => bestProjection(i)?.net ?? 0))
  );
  const potentialLiveProfit = round(
    sum(
      liveItems.map((i) => {
        const proj = bestProjection(i);
        return proj ? proj.net - i.cost_basis : 0;
      })
    )
  );

  return {
    itemsTotal: items.length,
    byStatus,
    inventoryAtCost: round(
      sum(items.filter((i) => i.status !== "sold" && i.status !== "donated").map((i) => i.cost_basis))
    ),
    grossRevenue,
    feesPaid,
    shippingPaid,
    netProceeds,
    costOfGoodsSold,
    profit: round(netProceeds - costOfGoodsSold),
    potentialLiveNet,
    potentialLiveProfit,
    liveCount: liveItems.length,
    sellThrough: listedOrSold > 0 ? sold.length / listedOrSold : 0,
    aging: agingBuckets(items, nowMs),
    byChannel: CHANNELS.map((channel) => {
      const here = sold.filter((i) => i.sale!.channel === channel);
      const gross = round(sum(here.map((i) => i.sale!.sold_price + i.sale!.shipping_collected)));
      const fees = round(sum(here.map((i) => i.sale!.feeTotal)));
      return {
        channel,
        live: items.filter((i) => i.listings.some((l) => l.channel === channel && l.status === "live")).length,
        sold: here.length,
        gross,
        fees,
        net: round(sum(here.map((i) => i.sale!.net))),
        takeRate: gross > 0 ? fees / gross : 0,
      };
    }),
  };
}
