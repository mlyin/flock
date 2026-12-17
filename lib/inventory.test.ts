import { describe, expect, it } from "vitest";
import {
  AGING_DAYS,
  agingBuckets,
  bestProjection,
  filterAndSortItems,
  isStaleItem,
  isUnlistedItem,
  shelfAge,
  summarize,
  type ItemFull,
} from "./inventory";

const NOW = Date.parse("2026-12-10T00:00:00Z");
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();

function makeItem(overrides: Partial<ItemFull> = {}): ItemFull {
  return {
    id: overrides.id ?? "item-1",
    sku: overrides.sku ?? "FLK-001",
    title: overrides.title ?? "Vintage Nike Hoodie",
    brand: overrides.brand ?? "Nike",
    category: overrides.category ?? "Hoodie",
    size: overrides.size ?? "L",
    color: overrides.color ?? "Navy",
    swatch: null,
    material: "Cotton",
    style_code: null,
    condition: "Good",
    flaws: [],
    cost_basis: overrides.cost_basis ?? 20,
    floor_price: overrides.floor_price ?? 55,
    list_price: overrides.list_price ?? 75,
    target_profit: null,
    package_size: null,
    acquired_at: null,
    source: null,
    status: overrides.status ?? "listed",
    review_state: overrides.review_state ?? "reviewed",
    notes: overrides.notes ?? null,
    created_at: daysAgo(10),
    custody: "hand",
    consigned_to: null,
    consigned_at: null,
    comps: null,
    comps_at: null,
    listings: overrides.listings ?? [],
    photos: [],
    sale: overrides.sale ?? null,
    askingPrice: overrides.askingPrice ?? null,
  };
}

describe("inventory filtering, search, sorting, and analytics", () => {
  const unreviewed = makeItem({
    id: "i-unrev",
    sku: "FLK-001",
    title: "Unreviewed Arc'teryx Shell",
    brand: "Arc'teryx",
    color: "Black",
    status: "draft",
    review_state: "unreviewed",
    listings: [],
  });

  const unlisted = makeItem({
    id: "i-unlisted",
    sku: "FLK-002",
    title: "Carhartt Detroit Jacket",
    brand: "Carhartt",
    color: "Brown",
    status: "draft",
    review_state: "reviewed",
    listings: [],
  });

  const freshListed = makeItem({
    id: "i-fresh",
    sku: "FLK-003",
    title: "Stussy Graphic Tee",
    brand: "Stussy",
    status: "listed",
    askingPrice: 60,
    cost_basis: 15,
    listings: [
      {
        id: "l-1",
        item_id: "i-fresh",
        channel: "depop",
        url: "https://www.depop.com/products/abc/",
        title: "Stussy Tee",
        description: null,
        price: 60,
        shipping_price: 0,
        status: "live",
        posted_at: daysAgo(5),
        draft: null,
        drafted_by: null,
      },
    ],
  });

  const staleListed = makeItem({
    id: "i-stale",
    sku: "FLK-010",
    title: "Levi's 501 Jeans",
    brand: "Levi's",
    status: "listed",
    askingPrice: 90,
    cost_basis: 25,
    listings: [
      {
        id: "l-2",
        item_id: "i-stale",
        channel: "ebay",
        url: "https://www.ebay.com/itm/123",
        title: "Levi's 501",
        description: null,
        price: 90,
        shipping_price: 0,
        status: "live",
        posted_at: daysAgo(AGING_DAYS + 10),
        draft: null,
        drafted_by: null,
      },
    ],
  });

  const soldItem = makeItem({
    id: "i-sold",
    sku: "FLK-004",
    title: "Patagonia Synchilla Fleece",
    brand: "Patagonia",
    status: "sold",
    cost_basis: 20,
    listings: [
      {
        id: "l-3",
        item_id: "i-sold",
        channel: "depop",
        url: null,
        title: "Patagonia Fleece",
        description: null,
        price: 100,
        shipping_price: 0,
        status: "sold",
        posted_at: daysAgo(20),
        draft: null,
        drafted_by: null,
      },
    ],
    sale: {
      id: "s-1",
      listing_id: "l-3",
      sold_price: 100,
      shipping_collected: 0,
      shipping_cost: 0,
      sold_at: daysAgo(8),
      channel: "depop",
      fees: [{ id: "f-1", sale_id: "s-1", kind: "processing", label: "Payment", amount: 3.75 }],
      feeTotal: 3.75,
      net: 96.25,
      profit: 76.25,
    },
  });

  const all = [staleListed, unreviewed, soldItem, freshListed, unlisted];

  it("filters unreviewed items by review_state rather than status", () => {
    const res = filterAndSortItems(all, { status: "unreviewed" }, NOW);
    expect(res.map((i) => i.id)).toEqual(["i-unrev"]);
  });

  it("filters unlisted reviewed drafts cleanly", () => {
    expect(isUnlistedItem(unlisted)).toBe(true);
    expect(isUnlistedItem(unreviewed)).toBe(false);
    const res = filterAndSortItems(all, { status: "unlisted" }, NOW);
    expect(res.map((i) => i.id)).toEqual(["i-unlisted"]);
  });

  it("filters stale items listed >= AGING_DAYS and excludes sold items", () => {
    expect(isStaleItem(staleListed, NOW)).toBe(true);
    expect(isStaleItem(freshListed, NOW)).toBe(false);
    expect(isStaleItem(soldItem, NOW)).toBe(false);
    const res = filterAndSortItems(all, { status: "stale" }, NOW);
    expect(res.map((i) => i.id)).toEqual(["i-stale"]);
  });

  it("supports multi-token case-insensitive search across SKU, title, brand, and color", () => {
    expect(filterAndSortItems(all, { q: "arc black" }, NOW).map((i) => i.id)).toEqual(["i-unrev"]);
    expect(filterAndSortItems(all, { q: "flk-010" }, NOW).map((i) => i.id)).toEqual(["i-stale"]);
    expect(filterAndSortItems(all, { q: "carhartt brown" }, NOW).map((i) => i.id)).toEqual(["i-unlisted"]);
    expect(filterAndSortItems(all, { q: "nonexistent" }, NOW)).toEqual([]);
  });

  it("sorts naturally by SKU, aging, profit, and highest ask", () => {
    expect(filterAndSortItems(all, { sort: "sku" }, NOW).map((i) => i.sku)).toEqual([
      "FLK-001",
      "FLK-002",
      "FLK-003",
      "FLK-004",
      "FLK-010",
    ]);
    expect(filterAndSortItems(all, { sort: "aging" }, NOW)[0].id).toBe("i-stale");
    expect(filterAndSortItems(all, { sort: "profit" }, NOW)[0].id).toBe("i-sold");
    expect(filterAndSortItems(all, { sort: "price" }, NOW)[0].id).toBe("i-stale");
  });

  it("computes shelfAge, bestProjection, agingBuckets, and potentialLiveNet", () => {
    expect(shelfAge(soldItem, NOW)).toEqual({ days: 12, kind: "to-sell" });
    expect(shelfAge(staleListed, NOW)).toEqual({ days: AGING_DAYS + 10, kind: "listed" });
    expect(bestProjection(freshListed)?.channel).toBe("depop");

    const buckets = agingBuckets(all, NOW);
    expect(buckets).toEqual({ fresh: 1, active: 0, stale: 1, totalListed: 2 });

    const summary = summarize(all, NOW);
    expect(summary.profit).toBe(76.25);
    expect(summary.liveCount).toBe(2);
    expect(summary.potentialLiveNet).toBeGreaterThan(100);
    expect(summary.aging).toEqual(buckets);
  });

  it("computes Age from the earliest listing across all platforms for both live and sold items", () => {
    const crossListed = makeItem({
      id: "i-cross",
      sku: "FLK-020",
      status: "listed",
      listings: [
        {
          id: "l-depop",
          item_id: "i-cross",
          channel: "depop",
          url: null,
          title: "Coat",
          description: null,
          price: 90,
          shipping_price: 0,
          status: "live",
          posted_at: daysAgo(2),
          draft: null,
          drafted_by: null,
        },
        {
          id: "l-vinted",
          item_id: "i-cross",
          channel: "vinted",
          url: null,
          title: "Coat",
          description: null,
          price: 90,
          shipping_price: 0,
          status: "live",
          posted_at: daysAgo(56),
          draft: null,
          drafted_by: null,
        },
        {
          id: "l-bad",
          item_id: "i-cross",
          channel: "ebay",
          url: null,
          title: "Coat",
          description: null,
          price: 90,
          shipping_price: 0,
          status: "live",
          posted_at: "not-a-date",
          draft: null,
          drafted_by: null,
        },
      ],
    });
    expect(shelfAge(crossListed, NOW)).toEqual({ days: 56, kind: "listed" });

    const crossSold = makeItem({
      id: "i-cross-sold",
      sku: "FLK-021",
      status: "sold",
      listings: [
        {
          id: "l-orig",
          item_id: "i-cross-sold",
          channel: "vinted",
          url: null,
          title: "Jacket",
          description: null,
          price: 150,
          shipping_price: 0,
          status: "ended",
          posted_at: daysAgo(40),
          draft: null,
          drafted_by: null,
        },
        {
          id: "l-sold-ebay",
          item_id: "i-cross-sold",
          channel: "ebay",
          url: null,
          title: "Jacket",
          description: null,
          price: 150,
          shipping_price: 0,
          status: "sold",
          posted_at: daysAgo(3),
          draft: null,
          drafted_by: null,
        },
      ],
      sale: {
        id: "s-2",
        listing_id: "l-sold-ebay",
        sold_price: 150,
        shipping_collected: 0,
        shipping_cost: 0,
        sold_at: daysAgo(1),
        channel: "ebay",
        fees: [],
        feeTotal: 0,
        net: 150,
        profit: 130,
      },
    });
    // Sold 1 day ago after first listing on Vinted 40 days ago -> 39 days to sell (not 2).
    expect(shelfAge(crossSold, NOW)).toEqual({ days: 39, kind: "to-sell" });
  });
});
