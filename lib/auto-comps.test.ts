import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_COMPS_FRESHNESS_MS,
  AUTO_COMPS_MAX_BATCH,
  buildAutoCompsQuery,
  isCompsFresh,
  planAutoCompsTasks,
  shouldAutoQueueComps,
  type AutoCompsCandidate,
} from "./auto-comps";

const mockDb = vi.hoisted(() => ({
  readyNode: { id: "node-1" } as { id: string } | null,
  nodeError: null as { message: string } | null,
  openTaskItemIds: [] as string[],
  openTaskError: null as { message: string } | null,
  itemsById: new Map<string, AutoCompsCandidate>(),
  itemsError: null as { message: string } | null,
  insertError: null as { message: string } | null,
  throwOnFrom: false,
  insertedRows: [] as Array<Record<string, unknown>>,
  nodeQueryFilters: [] as Array<[string, unknown, unknown?]>,
  openTaskFilters: [] as Array<[string, unknown, unknown?]>,
  itemQueryFilters: [] as Array<[string, unknown, unknown?]>,
}));

vi.mock("./supabase/server", () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (mockDb.throwOnFrom) {
        throw new Error("Simulated Supabase outage");
      }

      const filters: Array<[string, unknown, unknown?]> = [];
      const recordFilters = () => {
        if (table === "nodes") mockDb.nodeQueryFilters = [...filters];
        if (table === "node_tasks") mockDb.openTaskFilters = [...filters];
        if (table === "items") mockDb.itemQueryFilters = [...filters];
      };

      const chain = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          filters.push(["eq", col, val]);
          return chain;
        },
        not: (col: string, op: string, val: unknown) => {
          filters.push(["not", `${col}:${op}`, val]);
          return chain;
        },
        in: (col: string, vals: unknown[]) => {
          filters.push(["in", col, vals]);
          return chain;
        },
        limit: () => chain,
        maybeSingle: async () => {
          recordFilters();
          if (table === "nodes") {
            return { data: mockDb.readyNode, error: mockDb.nodeError };
          }
          return { data: null, error: null };
        },
        insert: async (rows: Array<Record<string, unknown>>) => {
          if (mockDb.insertError) return { error: mockDb.insertError };
          mockDb.insertedRows.push(...rows);
          return { error: null };
        },
        then: (
          resolve: (value: { data: unknown; error: { message: string } | null }) => void
        ) => {
          recordFilters();
          if (table === "node_tasks") {
            resolve({
              data: mockDb.openTaskItemIds.map((item_id) => ({ item_id })),
              error: mockDb.openTaskError,
            });
            return;
          }
          if (table === "items") {
            const inFilter = filters.find(([kind, col]) => kind === "in" && col === "id");
            const ids = (inFilter?.[2] as string[] | undefined) ?? [];
            const data = ids
              .map((id) => mockDb.itemsById.get(id))
              .filter((row): row is AutoCompsCandidate => Boolean(row));
            resolve({ data, error: mockDb.itemsError });
            return;
          }
          resolve({ data: [], error: null });
        },
      };

      return chain;
    },
  }),
}));

import { queueAutoCompsForItemIds, queueAutoCompsForItems } from "./auto-comps-server";

const NOW = Date.parse("2026-12-10T18:00:00.000Z");

function hoursAgo(hours: number): string {
  return new Date(NOW - hours * 60 * 60 * 1000).toISOString();
}

describe("buildAutoCompsQuery", () => {
  it("builds a clean eBay sold/completed search URL reusing lib/comps helpers", () => {
    const q = buildAutoCompsQuery({
      brand: "Patagonia",
      title: "Vintage Patagonia Better Sweater Fleece, Gorgeous Condition",
      department: "mens",
      size: "M",
    });

    expect(q).not.toBeNull();
    expect(q!.query).toBe("patagonia better sweater fleece mens");
    expect(q!.narrow).toBe(false);

    const parsed = new URL(q!.url);
    expect(parsed.origin + parsed.pathname).toBe("https://www.ebay.com/sch/i.html");
    expect(parsed.searchParams.get("_nkw")).toBe("patagonia better sweater fleece mens");
    expect(parsed.searchParams.get("LH_Sold")).toBe("1");
    expect(parsed.searchParams.get("LH_Complete")).toBe("1");
    expect(parsed.searchParams.get("_sop")).toBe("13");
  });

  it("prefers a valid style_code over title/brand even when title is minimal", () => {
    const q = buildAutoCompsQuery({
      brand: "Patagonia",
      title: "Untitled",
      style_code: "25528",
    });
    expect(q).not.toBeNull();
    expect(q!.query).toBe("25528");
    expect(new URL(q!.url).searchParams.get("_nkw")).toBe("25528");
  });

  it("ignores placeholder style codes and falls back to brand + title", () => {
    for (const fakeCode of ["none", "N/A", "unknown", "untitled", "---", "12"]) {
      const q = buildAutoCompsQuery({
        brand: "Arc'teryx",
        title: "Atom LT Hoody",
        style_code: fakeCode,
      });
      expect(q).not.toBeNull();
      expect(q!.query).toBe("arc teryx atom lt hoody");
    }
  });

  it("accepts concise real garments like brand + model/noun", () => {
    expect(buildAutoCompsQuery({ brand: "Levi's", title: "501 Jeans" })?.query).toBe(
      "levi s 501 jeans"
    );
    expect(buildAutoCompsQuery({ brand: "Nike", title: "Hoodie" })?.query).toBe("nike hoodie");
  });

  it("skips placeholder titles like Untitled, Untitled garment, Untitled item, Draft", () => {
    const placeholders = [
      "Untitled",
      "untitled",
      "Untitled garment",
      "Untitled item",
      "Untitled listing",
      "Unknown item",
      "New garment",
      "Draft",
      "N/A",
      "   ",
      null,
    ];
    for (const title of placeholders) {
      expect(
        buildAutoCompsQuery({
          brand: "Carhartt",
          title,
          department: "mens",
        })
      ).toBeNull();
    }
  });

  it("skips missing or placeholder brands when there is no style code", () => {
    const badBrands = [null, "", "   ", "Unknown", "Unbranded", "No Brand", "N/A", "Other", "Vintage"];
    for (const brand of badBrands) {
      expect(
        buildAutoCompsQuery({
          brand,
          title: "Black Heavyweight Fleece Jacket",
          department: "mens",
        })
      ).toBeNull();
    }
  });

  it("skips sparse queries that collapse to only brand, department, or noise adjectives", () => {
    expect(
      buildAutoCompsQuery({
        brand: "Nike",
        title: "Nike",
        department: "mens",
      })
    ).toBeNull();

    expect(
      buildAutoCompsQuery({
        brand: "Patagonia",
        title: "Vintage Rare Gorgeous Excellent Condition",
        department: "womens",
      })
    ).toBeNull();

    expect(
      buildAutoCompsQuery({
        brand: "Nike",
        title: "Nike M",
      })
    ).toBeNull();
  });
});

describe("isCompsFresh & shouldAutoQueueComps", () => {
  const validItem: AutoCompsCandidate = {
    id: "item-1",
    brand: "Carhartt",
    title: "Detroit Jacket Blanket Lined",
    department: "mens",
    comps_at: null,
  };

  it("treats comps_at younger than 24h as fresh and skips queuing", () => {
    expect(isCompsFresh(hoursAgo(0.1), NOW)).toBe(true);
    expect(isCompsFresh(hoursAgo(23.99), NOW)).toBe(true);
    expect(
      shouldAutoQueueComps({ ...validItem, comps_at: hoursAgo(12) }, { now: NOW })
    ).toBe(false);
  });

  it("allows queuing when comps_at is 24h or older, null, or invalid", () => {
    expect(isCompsFresh(hoursAgo(24), NOW)).toBe(false);
    expect(isCompsFresh(hoursAgo(48), NOW)).toBe(false);
    expect(isCompsFresh(null, NOW)).toBe(false);
    expect(isCompsFresh("not-a-date", NOW)).toBe(false);

    expect(
      shouldAutoQueueComps({ ...validItem, comps_at: hoursAgo(24) }, { now: NOW })
    ).toBe(true);
    expect(
      shouldAutoQueueComps({ ...validItem, comps_at: null }, { now: NOW })
    ).toBe(true);
  });

  it("supports custom freshness window", () => {
    const oneHour = 60 * 60 * 1000;
    expect(
      shouldAutoQueueComps(
        { ...validItem, comps_at: hoursAgo(2) },
        { now: NOW, freshnessMs: oneHour }
      )
    ).toBe(true);
    expect(AUTO_COMPS_FRESHNESS_MS).toBe(24 * 60 * 60 * 1000);
  });

  it("returns false when an open comps task already exists for the item", () => {
    expect(
      shouldAutoQueueComps(validItem, { openItemIds: new Set(["item-1"]), now: NOW })
    ).toBe(false);
    expect(
      shouldAutoQueueComps(validItem, { openItemIds: ["item-1"], now: NOW })
    ).toBe(false);
    expect(
      shouldAutoQueueComps(validItem, { openItemIds: ["item-other"], now: NOW })
    ).toBe(true);
  });

  it("returns false for placeholder or empty-id items", () => {
    expect(shouldAutoQueueComps({ ...validItem, id: "" }, { now: NOW })).toBe(false);
    expect(
      shouldAutoQueueComps({ ...validItem, title: "Untitled" }, { now: NOW })
    ).toBe(false);
  });
});

describe("planAutoCompsTasks", () => {
  const makeItem = (idx: number, overrides: Partial<AutoCompsCandidate> = {}): AutoCompsCandidate => ({
    id: `item-${idx}`,
    brand: "Patagonia",
    title: `Better Sweater Model ${idx}`,
    department: "mens",
    comps_at: null,
    ...overrides,
  });

  it("deduplicates against existing open item IDs and duplicate candidate entries", () => {
    const candidates: AutoCompsCandidate[] = [
      makeItem(1),
      makeItem(2),
      makeItem(2), // duplicate in input batch
      makeItem(3),
    ];

    const tasks = planAutoCompsTasks(candidates, new Set(["item-1"]), { now: NOW });
    expect(tasks.map((t) => t.itemId)).toEqual(["item-2", "item-3"]);
  });

  it("skips fresh and placeholder items without consuming batch capacity", () => {
    const candidates: AutoCompsCandidate[] = [
      makeItem(1, { comps_at: hoursAgo(2) }), // fresh -> skip
      makeItem(2, { title: "Untitled garment" }), // placeholder -> skip
      makeItem(3, { brand: null }), // unbranded -> skip
      ...Array.from({ length: 15 }, (_, i) => makeItem(i + 4)),
    ];

    const tasks = planAutoCompsTasks(candidates, [], { now: NOW });
    expect(AUTO_COMPS_MAX_BATCH).toBe(12);
    expect(tasks).toHaveLength(12);
    expect(tasks[0].itemId).toBe("item-4");
    expect(tasks[11].itemId).toBe("item-15");
  });

  it("respects custom maxBatch including zero", () => {
    const candidates = [makeItem(1), makeItem(2), makeItem(3)];
    expect(planAutoCompsTasks(candidates, [], { now: NOW, maxBatch: 2 })).toHaveLength(2);
    expect(planAutoCompsTasks(candidates, [], { now: NOW, maxBatch: 0 })).toEqual([]);
  });
});

describe("queueAutoCompsForItems & queueAutoCompsForItemIds (server helper)", () => {
  beforeEach(() => {
    mockDb.readyNode = { id: "node-1" };
    mockDb.nodeError = null;
    mockDb.openTaskItemIds = [];
    mockDb.openTaskError = null;
    mockDb.itemsById = new Map();
    mockDb.itemsError = null;
    mockDb.insertError = null;
    mockDb.throwOnFrom = false;
    mockDb.insertedRows = [];
    mockDb.nodeQueryFilters = [];
    mockDb.openTaskFilters = [];
    mockDb.itemQueryFilters = [];
  });

  it("returns no_ready_node cleanly without inserting when user has no ready node", async () => {
    mockDb.readyNode = null;
    const res = await queueAutoCompsForItems(
      "user-1",
      [{ id: "item-1", brand: "Patagonia", title: "Better Sweater Fleece" }],
      { source: "web_add", now: NOW }
    );

    expect(res).toEqual({ queued: 0, skipped: 1, reason: "no_ready_node" });
    expect(mockDb.insertedRows).toHaveLength(0);
    expect(mockDb.nodeQueryFilters).toContainEqual(["eq", "user_id", "user-1"]);
    expect(mockDb.nodeQueryFilters).toContainEqual(["eq", "status", "ready"]);
    expect(mockDb.nodeQueryFilters).toContainEqual(["not", "token_id:is", null]);
  });

  it("deduplicates open tasks and inserts exact pixel-worker payload format", async () => {
    mockDb.openTaskItemIds = ["item-open"];

    const res = await queueAutoCompsForItems(
      "user-42",
      [
        { id: "item-open", brand: "Nike", title: "Tech Fleece Hoodie" },
        { id: "item-fresh", brand: "Nike", title: "Windrunner Jacket", comps_at: hoursAgo(3) },
        { id: "item-placeholder", brand: "Nike", title: "Untitled" },
        {
          id: "item-ready",
          brand: "Carhartt",
          title: "Vintage Detroit Jacket",
          department: "mens",
          comps_at: hoursAgo(30),
        },
      ],
      { source: "sms_intake", now: NOW }
    );

    expect(res).toEqual({
      queued: 1,
      skipped: 3,
      itemIds: ["item-ready"],
    });
    expect(mockDb.openTaskFilters).toContainEqual(["eq", "user_id", "user-42"]);
    expect(mockDb.openTaskFilters).toContainEqual(["eq", "kind", "comps"]);
    expect(mockDb.openTaskFilters).toContainEqual(["in", "status", ["queued", "running"]]);

    expect(mockDb.insertedRows).toHaveLength(1);
    const inserted = mockDb.insertedRows[0];
    expect(inserted.user_id).toBe("user-42");
    expect(inserted.kind).toBe("comps");
    expect(inserted.channel).toBe("ebay");
    expect(inserted.item_id).toBe("item-ready");
    expect(inserted.status).toBe("queued");

    const payload = inserted.payload as { url: string; query: string; source: string };
    expect(payload.query).toBe("carhartt detroit jacket mens");
    expect(payload.source).toBe("sms_intake");
    expect(payload.url).toContain("LH_Sold=1");
    expect(payload.url).toContain("LH_Complete=1");
  });

  it("never throws when Supabase fails (best-effort guarantee)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mockDb.throwOnFrom = true;
      const res = await queueAutoCompsForItems(
        "user-1",
        [{ id: "item-1", brand: "Patagonia", title: "Better Sweater" }],
        { source: "web_add", now: NOW }
      );
      expect(res).toEqual({ queued: 0, skipped: 1, reason: "error" });
    } finally {
      warn.mockRestore();
    }
  });

  it("returns error reason cleanly if node_tasks insert fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mockDb.insertError = { message: "db write timeout" };
      const res = await queueAutoCompsForItems(
        "user-1",
        [{ id: "item-1", brand: "Patagonia", title: "Better Sweater" }],
        { source: "web_categorize", now: NOW }
      );
      expect(res).toEqual({ queued: 0, skipped: 1, reason: "error" });
    } finally {
      warn.mockRestore();
    }
  });

  it("queueAutoCompsForItemIds scopes items query by user_id and preserves batch order", async () => {
    mockDb.itemsById.set("a", { id: "a", brand: "Levi's", title: "501 Jeans", comps_at: null });
    mockDb.itemsById.set("b", { id: "b", brand: "Patagonia", title: "Synchilla Fleece", comps_at: null });

    const res = await queueAutoCompsForItemIds("user-7", ["b", "a", "b"], {
      source: "web_merge",
      now: NOW,
    });

    expect(res).toEqual({ queued: 2, skipped: 0, itemIds: ["b", "a"] });
    expect(mockDb.itemQueryFilters).toContainEqual(["eq", "user_id", "user-7"]);
    expect(mockDb.insertedRows.map((r) => r.item_id)).toEqual(["b", "a"]);
  });
});
