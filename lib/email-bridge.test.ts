import { describe, expect, it } from "vitest";
import {
  buildSaleAlertSms,
  hasActionableListingUrl,
  matchSaleEmailToListing,
  normalizeMatchText,
  pricesCorroborate,
  selectCrossChannelDelists,
  shouldQueueInboxSync,
  type LiveChannelListing,
  type SiblingListing,
} from "./email-bridge";

describe("normalizeMatchText & pricesCorroborate", () => {
  it("normalizes diacritics, apostrophes, punctuation, and case", () => {
    expect(normalizeMatchText("Vintage Levi's 501® — Comme des Garçons")).toBe(
      "vintage levis 501 comme des garcons"
    );
  });

  it("corroborates exact and close prices while rejecting distant prices", () => {
    expect(pricesCorroborate(120, 120)).toBe(true);
    expect(pricesCorroborate(108, "120.00")).toBe(true); // 10% offer
    expect(pricesCorroborate(132, 120)).toBe(true); // +10% with shipping/tax
    expect(pricesCorroborate(19, 20)).toBe(true);
    expect(pricesCorroborate(45, 120)).toBe(false);
    expect(pricesCorroborate(null, 120)).toBe(false);
    expect(pricesCorroborate(120, null)).toBe(false);
    expect(pricesCorroborate(0, 120)).toBe(false);
  });
});

describe("matchSaleEmailToListing", () => {
  const levis: LiveChannelListing = {
    id: "lst-1",
    item_id: "item-1",
    title: "Vintage Levi's 501 Jeans",
    item_title: "Vintage Levi's 501 Jeans",
    brand: "Levi's",
    sku: "CL-0001",
    price: 120,
    url: "https://www.ebay.com/itm/111111",
  };

  const carharttBlack: LiveChannelListing = {
    id: "lst-2",
    item_id: "item-2",
    title: "Carhartt Detroit Jacket Black L",
    item_title: "Carhartt Detroit Jacket Black L",
    brand: "Carhartt",
    sku: "FLK-101",
    price: 160,
    url: "https://www.depop.com/products/carhartt-black",
  };

  const carharttTan: LiveChannelListing = {
    id: "lst-3",
    item_id: "item-3",
    title: "Carhartt Detroit Jacket Tan M",
    item_title: "Carhartt Detroit Jacket Tan M",
    brand: "Carhartt",
    sku: "FLK-102",
    price: 160,
    url: "https://www.depop.com/products/carhartt-tan",
  };

  it("returns reason: none when listings or email text are empty", () => {
    expect(
      matchSaleEmailToListing({ subject: "You sold an item!", snippet: "" }, [])
    ).toMatchObject({ matched: false, reason: "none" });

    expect(
      matchSaleEmailToListing({ subject: "", snippet: "" }, [levis])
    ).toMatchObject({ matched: false, reason: "none" });
  });

  it("matches unambiguously on exact SKU mention even without the item title", () => {
    const res = matchSaleEmailToListing(
      {
        subject: "Order confirmed for flk-102",
        snippet: "Your item sold for $145.00. Print your shipping label.",
        amountUsd: 145,
      },
      [carharttBlack, carharttTan]
    );

    expect(res.matched).toBe(true);
    if (res.matched) {
      expect(res.listing.id).toBe("lst-3");
      expect(res.confidence).toBe("sku");
    }
  });

  it("does not falsely match SKU prefixes, plain words, short numbers, or dollar amounts", () => {
    const listings: LiveChannelListing[] = [
      { id: "a", item_id: "ia", title: "Red Cashmere Cardigan", sku: "FLK-10", price: 90 },
      { id: "b", item_id: "ib", title: "Blue Wool Trousers", sku: "JACKET", price: 80 },
      { id: "c", item_id: "ic", title: "Green Linen Shirt", sku: "2026", price: 60 },
      { id: "d", item_id: "id", title: "Black Leather Belt", sku: "12345", price: 12345 },
    ];

    // FLK-100 must not match FLK-10; JACKET has no digits; 2026 is 4-digit year; $12345 is a dollar amount.
    const res = matchSaleEmailToListing(
      {
        subject: "You made a sale in 2026 for $12345",
        snippet: "Reference FLK-100 for a jacket.",
        amountUsd: 12345,
      },
      listings
    );

    expect(res).toMatchObject({ matched: false, reason: "none" });
  });

  it("returns ambiguous when two live listings share the same SKU/style code", () => {
    const size10: LiveChannelListing = {
      id: "s10",
      item_id: "i10",
      title: "Jordan 1 Chicago Size 10",
      sku: "DZ5485-612",
      price: 420,
    };
    const size11: LiveChannelListing = {
      id: "s11",
      item_id: "i11",
      title: "Jordan 1 Chicago Size 11",
      sku: "DZ5485-612",
      price: 420,
    };

    const res = matchSaleEmailToListing(
      {
        subject: "Your ask sold: DZ5485-612",
        snippet: "Ship your sneakers within 2 business days.",
        amountUsd: 420,
      },
      [size10, size11]
    );

    expect(res).toMatchObject({ matched: false, reason: "ambiguous" });
  });

  it("returns ambiguous on bundle emails matching one listing by SKU and another by title", () => {
    const res = matchSaleEmailToListing(
      {
        subject: "Bundle order confirmed!",
        snippet: "Buyer purchased FLK-101 and Vintage Levi's 501 Jeans.",
        amountUsd: 280,
      },
      [levis, carharttBlack]
    );

    expect(res).toMatchObject({ matched: false, reason: "ambiguous" });

    // Bundle email with one exact title and a second distinct listing's partial title
    const patagonia: LiveChannelListing = {
      id: "lst-pata-long",
      item_id: "item-pata-long",
      title: "Patagonia Synchilla Fleece Pullover",
      price: 90,
    };
    const bundlePartial = matchSaleEmailToListing(
      {
        subject: "Bundle order confirmed!",
        snippet: "Buyer purchased Vintage Levi's 501 Jeans and Patagonia Synchilla Fleece.",
        amountUsd: 210,
      },
      [levis, patagonia]
    );

    expect(bundlePartial).toMatchObject({ matched: false, reason: "ambiguous" });
  });

  it("matches exact normalized title with apostrophe/accent normalization and item_title fallback", () => {
    const cdg: LiveChannelListing = {
      id: "lst-cdg",
      item_id: "item-cdg",
      title: null,
      item_title: "Comme des Garçons Play Striped Tee",
      brand: "Comme des Garçons",
      sku: null,
      price: 95,
    };

    const res = matchSaleEmailToListing(
      {
        subject: "Congrats! Your item sold for $95.00",
        snippet: "Buyer bought Comme des Garcons Play Striped Tee.",
        amountUsd: 95,
      },
      [levis, cdg]
    );

    expect(res.matched).toBe(true);
    if (res.matched) {
      expect(res.listing.id).toBe("lst-cdg");
      expect(res.confidence).toBe("exact_title");
    }
  });

  it("matches brand + title when brand is not repeated in listing title", () => {
    const fleece: LiveChannelListing = {
      id: "lst-pata",
      item_id: "item-pata",
      title: "Synchilla Snap-T Fleece",
      item_title: "Synchilla Snap-T Fleece",
      brand: "Patagonia",
      price: 85,
    };

    const res = matchSaleEmailToListing(
      {
        subject: "You sold Patagonia Synchilla Snap-T Fleece",
        snippet: "Buyer paid $85.00.",
        amountUsd: 85,
      },
      [levis, fleece]
    );

    expect(res.matched).toBe(true);
    if (res.matched) {
      expect(res.listing.id).toBe("lst-pata");
      expect(res.confidence).toBe("exact_title");
    }
  });

  it("matches truncated sale titles via strong token overlap (>=70%, >=3 tokens) even without price", () => {
    const jacket: LiveChannelListing = {
      id: "lst-arc",
      item_id: "item-arc",
      title: "Arc'teryx Beta LT Gore-Tex Shell Jacket Black Medium",
      price: 340,
    };

    const res = matchSaleEmailToListing(
      {
        subject: "You made a sale: Arc'teryx Beta LT Gore-Tex Shell Jacket...",
        snippet: "Print your shipping label in the app.",
        amountUsd: null,
      },
      [levis, jacket]
    );

    expect(res.matched).toBe(true);
    if (res.matched) {
      expect(res.listing.id).toBe("lst-arc");
      expect(res.confidence).toBe("title_tokens");
    }
  });

  it("uses price corroboration for moderate (50%-69%) title overlap and rejects without matching price", () => {
    const longTitleListing: LiveChannelListing = {
      id: "lst-nb",
      item_id: "item-nb",
      title: "New Balance 990v5 Made in USA Grey Suede Mens 10",
      price: 150,
    };

    // Matched tokens: new, balance, 990v5, grey (4/8 = 50% meaningful tokens)
    const corroborated = matchSaleEmailToListing(
      {
        subject: "Congrats! Your New Balance 990v5 Grey sold for $140.00",
        snippet: "Buyer accepted your offer.",
        amountUsd: 140,
      },
      [levis, longTitleListing]
    );

    expect(corroborated.matched).toBe(true);
    if (corroborated.matched) {
      expect(corroborated.listing.id).toBe("lst-nb");
      expect(corroborated.confidence).toBe("title_and_price");
    }

    // Same moderate overlap with wildly different price -> refuse to guess!
    const uncorroborated = matchSaleEmailToListing(
      {
        subject: "Congrats! Your New Balance 990v5 Grey sold for $40.00",
        snippet: "Buyer paid $40.00.",
        amountUsd: 40,
      },
      [levis, longTitleListing]
    );

    expect(uncorroborated).toMatchObject({ matched: false, reason: "none" });
  });

  it("never matches generic sale emails on price alone or single-word titles", () => {
    const genericListing: LiveChannelListing = {
      id: "lst-gen",
      item_id: "item-gen",
      title: "Jacket",
      price: 50,
    };

    expect(
      matchSaleEmailToListing(
        {
          subject: "Congrats! You made a sale for $50.00!",
          snippet: "You sold a jacket for $50.00. Ship soon.",
          amountUsd: 50,
        },
        [genericListing]
      )
    ).toMatchObject({ matched: false, reason: "none" });

    expect(
      matchSaleEmailToListing(
        {
          subject: "Congrats! Your item sold for $120.00",
          snippet: "Print your shipping label within 3 days.",
          amountUsd: 120,
        },
        [levis]
      )
    ).toMatchObject({ matched: false, reason: "none" });
  });

  it("returns ambiguous when two sibling listings match an omitted-variant email, and matches when variant is explicit", () => {
    // Email omits Black L vs Tan M -> MUST NOT guess!
    const ambiguous = matchSaleEmailToListing(
      {
        subject: "You sold Carhartt Detroit Jacket for $160.00",
        snippet: "Ship your Carhartt Detroit Jacket soon.",
        amountUsd: 160,
      },
      [carharttBlack, carharttTan]
    );
    expect(ambiguous).toMatchObject({ matched: false, reason: "ambiguous" });

    // Email explicitly specifies Black L -> exact match with distinguishing tokens!
    const clear = matchSaleEmailToListing(
      {
        subject: "You sold Carhartt Detroit Jacket Black L for $160.00",
        snippet: "Buyer paid $160.00.",
        amountUsd: 160,
      },
      [carharttBlack, carharttTan]
    );
    expect(clear.matched).toBe(true);
    if (clear.matched) {
      expect(clear.listing.id).toBe("lst-2");
      expect(clear.confidence).toBe("exact_title");
    }
  });

  it("returns ambiguous when the matched title is a strict prefix/subset of another live listing", () => {
    const shortAirForce: LiveChannelListing = {
      id: "af-1",
      item_id: "i-af-1",
      title: "Nike Air Force 1",
      price: 90,
    };
    const longAirForce: LiveChannelListing = {
      id: "af-2",
      item_id: "i-af-2",
      title: "Nike Air Force 1 Shadow White",
      price: 110,
    };

    const res = matchSaleEmailToListing(
      {
        subject: "You sold Nike Air Force 1!",
        snippet: "Print your shipping label.",
        amountUsd: 90,
      },
      [shortAirForce, longAirForce]
    );

    expect(res).toMatchObject({ matched: false, reason: "ambiguous" });
  });

  it("never uses price to break a tie between two title-matching listings", () => {
    const cheap: LiveChannelListing = {
      id: "c1",
      item_id: "i1",
      title: "Off-White Industrial Belt Yellow",
      price: 95,
    };
    const pricey: LiveChannelListing = {
      id: "c2",
      item_id: "i2",
      title: "Off-White Industrial Belt Black",
      price: 150,
    };

    const res = matchSaleEmailToListing(
      {
        subject: "You sold Off-White Industrial Belt for $95.00",
        snippet: "Buyer paid $95.00.",
        amountUsd: 95,
      },
      [cheap, pricey]
    );

    expect(res).toMatchObject({ matched: false, reason: "ambiguous" });
  });
});

describe("selectCrossChannelDelists & hasActionableListingUrl", () => {
  it("validates http(s) URLs strictly", () => {
    expect(hasActionableListingUrl("https://www.depop.com/products/abc")).toBe(true);
    expect(hasActionableListingUrl("http://poshmark.com/listing/abc")).toBe(true);
    expect(hasActionableListingUrl("")).toBe(false);
    expect(hasActionableListingUrl("   ")).toBe(false);
    expect(hasActionableListingUrl(null)).toBe(false);
    expect(hasActionableListingUrl("javascript:alert(1)")).toBe(false);
    expect(hasActionableListingUrl("not-a-url")).toBe(false);
  });

  it("selects only live cross-channel listings, skips URL-less and already-queued rows for pixel worker", () => {
    const siblings: SiblingListing[] = [
      // Sold listing itself -> excluded
      { id: "l-ebay", item_id: "item-1", channel: "ebay", status: "live", url: "https://ebay.com/itm/1" },
      // Valid live cross-listing -> delist_tasks + node_tasks
      { id: "l-depop", item_id: "item-1", channel: "depop", status: "live", url: "https://www.depop.com/products/a" },
      // Missing URL -> delist_tasks ONLY (never dead-letter pixel worker)
      { id: "l-posh", item_id: "item-1", channel: "poshmark", status: "live", url: null },
      // Already open delist task -> delist_tasks + alreadyQueuedListings (deduped)
      { id: "l-merc", item_id: "item-1", channel: "mercari", status: "live", url: "https://www.mercari.com/us/item/m1" },
      // Draft / ended -> excluded completely
      { id: "l-grailed", item_id: "item-1", channel: "grailed", status: "draft", url: "https://www.grailed.com/listings/9" },
      { id: "l-vinted", item_id: "item-1", channel: "vinted", status: "ended", url: "https://www.vinted.com/items/8" },
      // Different item -> excluded
      { id: "l-other-item", item_id: "item-2", channel: "facebook", status: "live", url: "https://facebook.com/marketplace/item/7" },
    ];

    const plan = selectCrossChannelDelists({
      soldListingId: "l-ebay",
      soldChannel: "ebay",
      itemId: "item-1",
      siblingListings: siblings,
      openDelistListingIds: ["l-merc"],
      hasReadyNode: true,
    });

    expect(plan.delistTaskListings.map((l) => l.id)).toEqual(["l-depop", "l-posh", "l-merc"]);
    expect(plan.nodeTaskListings.map((l) => l.id)).toEqual(["l-depop"]);
    expect(plan.missingUrlListings.map((l) => l.id)).toEqual(["l-posh"]);
    expect(plan.alreadyQueuedListings.map((l) => l.id)).toEqual(["l-merc"]);
  });

  it("keeps delist_tasks populated while queueing zero node_tasks when no ready node exists", () => {
    const plan = selectCrossChannelDelists({
      soldListingId: "l-ebay",
      soldChannel: "ebay",
      itemId: "item-1",
      siblingListings: [
        { id: "l-depop", item_id: "item-1", channel: "depop", status: "live", url: "https://www.depop.com/products/a" },
      ],
      hasReadyNode: false,
    });

    expect(plan.delistTaskListings.map((l) => l.id)).toEqual(["l-depop"]);
    expect(plan.nodeTaskListings).toEqual([]);
  });
});

describe("shouldQueueInboxSync", () => {
  it("queues sync_inbox for offer and buyer_message when node is ready and no open task exists", () => {
    const offerDecision = shouldQueueInboxSync({
      eventKind: "offer",
      channel: "poshmark",
      subject: "Buyer sent you an offer of $64",
      hasReadyNode: true,
      openTasks: [
        { channel: "depop", status: "queued", kind: "sync_inbox" },
        { channel: "poshmark", status: "done", kind: "sync_inbox" },
        { channel: "poshmark", status: "queued", kind: "delist" },
      ],
    });

    expect(offerDecision).toEqual({
      shouldQueue: true,
      reason: "eligible",
      taskPayload: {
        source: "alias_email",
        eventKind: "offer",
        subject: "Buyer sent you an offer of $64",
      },
    });

    const msgDecision = shouldQueueInboxSync({
      eventKind: "buyer_message",
      channel: "depop",
      subject: "A".repeat(200),
      hasReadyNode: true,
      openTasks: [],
    });

    expect(msgDecision.shouldQueue).toBe(true);
    if (msgDecision.shouldQueue) {
      expect(msgDecision.taskPayload.eventKind).toBe("buyer_message");
      expect(msgDecision.taskPayload.subject).toHaveLength(160);
    }
  });

  it("deduplicates against queued or running sync_inbox tasks on the same channel", () => {
    expect(
      shouldQueueInboxSync({
        eventKind: "offer",
        channel: "poshmark",
        subject: "Offer $64",
        hasReadyNode: true,
        openTasks: [{ channel: "poshmark", status: "queued", kind: "sync_inbox" }],
      })
    ).toEqual({ shouldQueue: false, reason: "already_open" });

    expect(
      shouldQueueInboxSync({
        eventKind: "buyer_message",
        channel: "poshmark",
        subject: "Question about sizing",
        hasReadyNode: true,
        openTasks: [{ channel: "poshmark", status: "running", kind: "sync_inbox" }],
      })
    ).toEqual({ shouldQueue: false, reason: "already_open" });
  });

  it("skips unsupported events and sellers without a ready node", () => {
    expect(
      shouldQueueInboxSync({
        eventKind: "sale",
        channel: "ebay",
        subject: "You made a sale",
        hasReadyNode: true,
        openTasks: [],
      })
    ).toEqual({ shouldQueue: false, reason: "unsupported_event" });

    expect(
      shouldQueueInboxSync({
        eventKind: "offer",
        channel: "ebay",
        subject: "New offer",
        hasReadyNode: false,
        openTasks: [],
      })
    ).toEqual({ shouldQueue: false, reason: "no_ready_node" });
  });
});

describe("buildSaleAlertSms", () => {
  it("formats unmatched fallback, auto-queued, mixed, manual-only, already-queued, and single-channel variants", () => {
    expect(
      buildSaleAlertSms({
        soldChannel: "ebay",
        amountUsd: 120,
        subject: "Congrats! Your item sold for $120.00",
      })
    ).toContain("SALE ALERT on eBay ($120.00)");

    const autoQueued = buildSaleAlertSms({
      soldChannel: "ebay",
      amountUsd: 120,
      subject: "Sold",
      matchedTitle: "Vintage Levi's 501 Jeans",
      queuedChannels: ["depop", "mercari"],
    });
    expect(autoQueued).toContain("Auto-queued delist on Depop and Mercari");

    const mixed = buildSaleAlertSms({
      soldChannel: "ebay",
      amountUsd: 120,
      subject: "Sold",
      matchedTitle: "Vintage Levi's 501 Jeans",
      queuedChannels: ["depop"],
      manualChannels: ["poshmark"],
    });
    expect(mixed).toContain("Auto-queued delist on Depop");
    expect(mixed).toContain("take down Poshmark manually");

    const manualOnly = buildSaleAlertSms({
      soldChannel: "ebay",
      amountUsd: null,
      subject: "Sold",
      matchedTitle: "Vintage Levi's 501 Jeans",
      manualChannels: ["poshmark", "grailed"],
    });
    expect(manualOnly).toContain("Still live on Poshmark and Grailed");

    const alreadyQueued = buildSaleAlertSms({
      soldChannel: "ebay",
      amountUsd: 120,
      subject: "Sold",
      matchedTitle: "Vintage Levi's 501 Jeans",
      alreadyQueuedChannels: ["depop"],
    });
    expect(alreadyQueued).toContain("already queued on Depop");

    const singleChannel = buildSaleAlertSms({
      soldChannel: "ebay",
      amountUsd: 120,
      subject: "Sold",
      matchedTitle: "Vintage Levi's 501 Jeans",
    });
    expect(singleChannel).toContain("No other live cross-listings found");
  });
});
