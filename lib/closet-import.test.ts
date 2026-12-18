import { describe, expect, it } from "vitest";
import {
  IMPORTABLE_CHANNELS,
  IMPORT_CHANNEL_META,
  buildSellerClosetUrl,
  cleanShopHandle,
  deriveExternalIdFromUrl,
  findCrossPlatformMatch,
  getMarketplaceInboxUrl,
  isImportableChannel,
  normalizeImportedListings,
  normalizeListingStatus,
  normalizeSyncedMessages,
  parseListingPostedAt,
  parseMarketplacePrice,
} from "./closet-import";

describe("channel metadata & URL builders", () => {
  it("exposes all 7 importable channels including Facebook Marketplace with labels and handle metadata", () => {
    expect(IMPORTABLE_CHANNELS).toEqual([
      "depop",
      "ebay",
      "facebook",
      "poshmark",
      "mercari",
      "vinted",
      "grailed",
    ]);

    for (const ch of IMPORTABLE_CHANNELS) {
      expect(isImportableChannel(ch)).toBe(true);
      expect(IMPORT_CHANNEL_META[ch].label.length).toBeGreaterThan(0);
      expect(typeof IMPORT_CHANNEL_META[ch].usesHandle).toBe("boolean");
    }

    expect(isImportableChannel("stockx")).toBe(false);
    expect(isImportableChannel("unknown")).toBe(false);
    expect(isImportableChannel(null)).toBe(false);
  });

  it("cleans handles including @ prefixes and pasted shop URLs", () => {
    expect(cleanShopHandle("  @yumseller21 ")).toBe("yumseller21");
    expect(cleanShopHandle("https://poshmark.com/closet/alice_vintage/")).toBe("alice_vintage");
    expect(cleanShopHandle("https://www.ebay.com/sch/i.html?_ssn=archive_shop")).toBe("archive_shop");
    expect(cleanShopHandle("https://www.depop.com/sellinghub/selling/")).toBe("");
    expect(cleanShopHandle("../admin")).toBe("");
    expect(cleanShopHandle("a/b")).toBe("");
    expect(cleanShopHandle("")).toBe("");
    expect(cleanShopHandle(undefined)).toBe("");
  });

  it("builds signed-in active-listings URLs when handle is omitted", () => {
    expect(buildSellerClosetUrl("depop")).toBe("https://www.depop.com/sellinghub/selling/");
    expect(buildSellerClosetUrl("ebay")).toBe("https://www.ebay.com/sh/lst/active");
    expect(buildSellerClosetUrl("facebook")).toBe("https://www.facebook.com/marketplace/you/selling");
    expect(buildSellerClosetUrl("poshmark")).toBe("https://poshmark.com/feed");
    expect(buildSellerClosetUrl("mercari")).toBe("https://www.mercari.com/mypage/listings/listing/");
    expect(buildSellerClosetUrl("vinted")).toBe("https://www.vinted.com/");
    expect(buildSellerClosetUrl("grailed")).toBe("https://www.grailed.com/users/myitems");
  });

  it("builds seller-specific closet URLs when handle is provided", () => {
    expect(buildSellerClosetUrl("depop", "@yumseller21")).toBe("https://www.depop.com/yumseller21/");
    expect(buildSellerClosetUrl("ebay", "vintage_shop")).toBe(
      "https://www.ebay.com/sch/i.html?_ssn=vintage_shop"
    );
    expect(buildSellerClosetUrl("poshmark", "@closet_pro")).toBe(
      "https://poshmark.com/closet/closet_pro"
    );
    expect(buildSellerClosetUrl("mercari", "123456")).toBe("https://www.mercari.com/u/123456/");
    expect(buildSellerClosetUrl("vinted", "78910")).toBe("https://www.vinted.com/member/78910");
    expect(buildSellerClosetUrl("grailed", "archive_guy")).toBe(
      "https://www.grailed.com/archive_guy"
    );
  });

  it("returns marketplace inbox URLs for all 7 importable channels", () => {
    expect(getMarketplaceInboxUrl("depop")).toBe("https://www.depop.com/messages/");
    expect(getMarketplaceInboxUrl("ebay")).toBe("https://www.ebay.com/cnt/ViewMessage");
    expect(getMarketplaceInboxUrl("facebook")).toBe("https://www.facebook.com/messages/t/");
    expect(getMarketplaceInboxUrl("poshmark")).toBe("https://poshmark.com/news");
    expect(getMarketplaceInboxUrl("mercari")).toBe("https://www.mercari.com/mypage/");
    expect(getMarketplaceInboxUrl("vinted")).toBe("https://www.vinted.com/inbox");
    expect(getMarketplaceInboxUrl("grailed")).toBe("https://www.grailed.com/users/messages");
    expect(getMarketplaceInboxUrl("stockx")).toBeNull();
  });

  it("merges duplicate listings across platforms without false-merging distinct same-brand items", () => {
    const closet = [
      {
        id: "rf-device",
        title: "CurrentBody Skin Radio Frequency Device - Chrome Silver",
        brand: "CurrentBody",
        listPrice: 135,
        listingTitles: [
          "CurrentBody Skin Radio Frequency Device Chrome Silver w/ Gel & Eye Patches Good",
        ],
      },
      {
        id: "led-mask",
        title: "CurrentBody Skin LED Light Therapy Face Mask",
        brand: "CurrentBody",
        listPrice: 110,
        listingTitles: [
          "CurrentBody Skin LED Light Therapy Face Mask White Silicone Good Condition",
        ],
      },
      {
        id: "trek-bike",
        title: "Trek FX 1 Men's Step-Through Hybrid Bike + Panniers - Black",
        brand: "Trek",
        listPrice: 350,
      },
    ];

    // Facebook Marketplace / Poshmark variant of RF device merges onto rf-device
    expect(
      findCrossPlatformMatch(
        {
          title: "CurrentBody Skin Radio Frequency Device Chrome Silver",
          price: 130,
        },
        closet
      ).itemId
    ).toBe("rf-device");

    // Cross-listed Trek Bike with slightly different phrasing merges onto trek-bike
    expect(
      findCrossPlatformMatch(
        {
          title: "Trek FX 1 Hybrid Bike Black with Panniers",
          price: 340,
        },
        closet
      ).itemId
    ).toBe("trek-bike");

    // A brand-new CurrentBody neck device does NOT false-merge onto RF device or LED mask
    expect(
      findCrossPlatformMatch(
        {
          title: "CurrentBody Skin LED Neck and Dec Perfector",
          price: 160,
        },
        closet
      ).itemId
    ).toBeNull();

    // Huge price mismatch ($15 gel refill vs $135 device) does NOT merge
    expect(
      findCrossPlatformMatch(
        {
          title: "CurrentBody Skin Radio Frequency Conductive Gel Refill",
          price: 18,
        },
        closet
      ).itemId
    ).toBeNull();
  });
});

describe("parseMarketplacePrice", () => {
  it("parses comma-separated prices without stopping at the comma", () => {
    expect(parseMarketplacePrice("$1,250.00")).toBe(1250);
    expect(parseMarketplacePrice("$1,250.75")).toBe(1250.75);
    expect(parseMarketplacePrice("1,250")).toBe(1250);
    expect(parseMarketplacePrice("US $12,345.67 + $10.00 shipping")).toBe(12345.67);
    expect(parseMarketplacePrice("$1,234,567.89")).toBe(1234567.89);
  });

  it("handles standard decimals, numbers, and European comma decimals", () => {
    expect(parseMarketplacePrice(85)).toBe(85);
    expect(parseMarketplacePrice(85.456)).toBe(85.46);
    expect(parseMarketplacePrice("$42")).toBe(42);
    expect(parseMarketplacePrice("£19.99")).toBe(19.99);
    expect(parseMarketplacePrice("€45,50")).toBe(45.5);
  });

  it("returns null for empty, zero, negative, or unparseable values", () => {
    expect(parseMarketplacePrice(0)).toBeNull();
    expect(parseMarketplacePrice(-50)).toBeNull();
    expect(parseMarketplacePrice(Number.NaN)).toBeNull();
    expect(parseMarketplacePrice(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseMarketplacePrice("$0.00")).toBeNull();
    expect(parseMarketplacePrice("-$1,250.00")).toBeNull();
    expect(parseMarketplacePrice("$-25")).toBeNull();
    expect(parseMarketplacePrice("-40")).toBeNull();
    expect(parseMarketplacePrice("Free")).toBeNull();
    expect(parseMarketplacePrice("")).toBeNull();
    expect(parseMarketplacePrice(null)).toBeNull();
    expect(parseMarketplacePrice(undefined)).toBeNull();
  });
});

describe("normalizeListingStatus", () => {
  it("maps marketplace wording onto active, sold, or ended", () => {
    expect(normalizeListingStatus("active")).toBe("active");
    expect(normalizeListingStatus("Live")).toBe("active");
    expect(normalizeListingStatus(undefined)).toBe("active");
    expect(normalizeListingStatus("SOLD")).toBe("sold");
    expect(normalizeListingStatus("Sold out")).toBe("sold");
    expect(normalizeListingStatus("Ended")).toBe("ended");
    expect(normalizeListingStatus("Not For Sale")).toBe("ended");
    expect(normalizeListingStatus("deleted")).toBe("ended");
    expect(normalizeListingStatus("inactive")).toBe("ended");
  });
});

describe("deriveExternalIdFromUrl", () => {
  it("extracts deterministic IDs/slugs across marketplace URL formats", () => {
    expect(
      deriveExternalIdFromUrl(
        "https://www.depop.com/products/yumseller21-ivory-soho-pullover-ab33/?utm_source=web",
        "depop"
      )
    ).toBe("yumseller21-ivory-soho-pullover-ab33");

    expect(
      deriveExternalIdFromUrl(
        "https://www.ebay.com/itm/Vintage-Carhartt-Detroit-Jacket/285912345678?hash=item123",
        "ebay"
      )
    ).toBe("285912345678");

    expect(
      deriveExternalIdFromUrl(
        "https://poshmark.com/listing/Vintage-Carhartt-Jacket-65a1b2c3d4e5f6a7",
        "poshmark"
      )
    ).toBe("vintage-carhartt-jacket-65a1b2c3d4e5f6a7");

    expect(
      deriveExternalIdFromUrl("https://www.mercari.com/us/item/m98765432101/", "mercari")
    ).toBe("m98765432101");

    expect(
      deriveExternalIdFromUrl("https://www.vinted.com/items/4567890-wool-coat", "vinted")
    ).toBe("4567890-wool-coat");

    expect(
      deriveExternalIdFromUrl("https://www.grailed.com/listings/77889900-rick-owens-ramones", "grailed")
    ).toBe("77889900-rick-owens-ramones");

    expect(
      deriveExternalIdFromUrl("https://example.com/listing?itemId=SKU_42", "ebay")
    ).toBe("sku_42");
  });

  it("produces identical IDs regardless of trailing slashes or tracking params", () => {
    const a = deriveExternalIdFromUrl("https://www.depop.com/products/Cool-Jacket-123/", "depop");
    const b = deriveExternalIdFromUrl("https://www.depop.com/products/cool-jacket-123?ref=shop", "depop");
    expect(a).toBe("cool-jacket-123");
    expect(a).toBe(b);
  });

  it("rejects non-http URLs and bare homepages", () => {
    expect(deriveExternalIdFromUrl("javascript:alert(1)", "depop")).toBeNull();
    expect(deriveExternalIdFromUrl("https://poshmark.com/", "poshmark")).toBeNull();
    expect(deriveExternalIdFromUrl("not a url", "ebay")).toBeNull();
  });
});

describe("normalizeImportedListings", () => {
  it("normalizes prices, URLs, statuses, and derives deterministic fallback IDs", () => {
    const result = normalizeImportedListings(
      [
        {
          url: "https://www.grailed.com/listings/654321-chrome-hearts-hoodie?ref=closet",
          title: "  Chrome Hearts Zip Hoodie  ",
          price: "$1,250.00",
          photo_url: "https://media-assets.grailed.com/prd/listing/1.jpg",
          status: "Available",
        },
        {
          external_id: "explicit-99",
          url: "javascript:alert(1)",
          title: "Archive Bomber",
          price: "US $2,400.50",
          photo_url: "ftp://bad.example/img.jpg",
          status: "SOLD",
        },
        {
          // Visual scrape without link or explicit ID falls back deterministically from title.
          title: "Carhartt Detroit Jacket",
          price: "$185",
          status: "Not For Sale",
        },
      ],
      "grailed"
    );

    expect(result).toHaveLength(3);

    expect(result[0]).toMatchObject({
      external_id: "654321-chrome-hearts-hoodie",
      url: "https://www.grailed.com/listings/654321-chrome-hearts-hoodie?ref=closet",
      title: "Chrome Hearts Zip Hoodie",
      price: 1250,
      photo_url: "https://media-assets.grailed.com/prd/listing/1.jpg",
      status: "active",
    });

    expect(result[1]).toMatchObject({
      external_id: "explicit-99",
      url: null,
      title: "Archive Bomber",
      price: 2400.5,
      photo_url: null,
      status: "sold",
    });

    expect(result[2]).toMatchObject({
      external_id: "grailed-carhartt-detroit-jacket",
      url: null,
      title: "Carhartt Detroit Jacket",
      price: 185,
      status: "ended",
    });
  });

  it("drops invalid empty rows and handles non-array input", () => {
    expect(normalizeImportedListings(null, "depop")).toEqual([]);
    expect(normalizeImportedListings("bad", "depop")).toEqual([]);

    const result = normalizeImportedListings(
      [
        null,
        undefined,
        "string",
        {},
        { external_id: "   ", title: "   ", url: "" },
        { price: "$45.00" },
        { url: "https://www.depop.com/" },
        { url: "https://www.depop.com/products/valid-tee-1/", title: "Valid Tee", price: "$30" },
      ],
      "depop"
    );

    expect(result).toHaveLength(1);
    expect(result[0].external_id).toBe("valid-tee-1");
  });

  it("deduplicates by external_id while merging missing fields from duplicate scrapes", () => {
    const result = normalizeImportedListings(
      [
        {
          url: "https://poshmark.com/listing/Ivory-Sweater-abc123",
          title: "Ivory Sweater",
          price: null,
          status: "active",
        },
        {
          url: "https://poshmark.com/listing/ivory-sweater-abc123?utm=scroll",
          title: "Ivory Sweater",
          price: "$1,250.00",
          photo_url: "https://di2ponv0v5otw.cloudfront.net/img.jpg",
          status: "sold",
        },
      ],
      "poshmark"
    );

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      external_id: "ivory-sweater-abc123",
      title: "Ivory Sweater",
      price: 1250,
      photo_url: "https://di2ponv0v5otw.cloudfront.net/img.jpg",
      status: "sold",
    });
  });
});

describe("normalizeSyncedMessages", () => {
  const NOW = "2026-08-20T15:00:00.000Z";

  it("cleans messages and comma-formatted offers and preserves item_title in raw", () => {
    const result = normalizeSyncedMessages(
      [
        {
          external_id: "m-1",
          thread_id: "t-1",
          buyer_handle: "collector99",
          body: "Would you take $1,250 for the jacket?",
          kind: "message",
          offer_amount: "$1,250.00",
          item_title: "Chrome Hearts Leather Jacket",
          received_at: "2026-08-20T14:30:00Z",
        },
        {
          external_id: "m-2",
          buyer_handle: "buyer_two",
          body: "What is the pit to pit measurement?",
          kind: "message",
          offer_amount: "$0.00",
          received_at: "not-a-date",
        },
      ],
      "grailed",
      NOW
    );

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      external_id: "m-1",
      thread_id: "t-1",
      buyer_handle: "collector99",
      sender: "collector99",
      kind: "offer",
      offer_amount: 1250,
      item_title: "Chrome Hearts Leather Jacket",
      received_at: "2026-08-20T14:30:00.000Z",
    });
    expect(result[0].raw.item_title).toBe("Chrome Hearts Leather Jacket");

    expect(result[1]).toMatchObject({
      external_id: "m-2",
      buyer_handle: "buyer_two",
      kind: "message",
      offer_amount: null,
      received_at: NOW,
    });
  });

  it("extracts explicit buyer price offers from message text when offer_amount is omitted", () => {
    const result = normalizeSyncedMessages(
      [
        {
          buyer_handle: "Taylor",
          body: "Hi, would you take $350.",
          kind: "message",
          item_title: "Trek FX 1 Hybrid Bike",
        },
        {
          buyer_handle: "lerroyjakers",
          body: "Hi! Would you sell this for $100.00?",
          item_title: "HUK Pro Series Jacket",
        },
      ],
      "facebook",
      NOW
    );

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ kind: "offer", offer_amount: 350 });
    expect(result[1]).toMatchObject({ kind: "offer", offer_amount: 100 });
  });

  it("generates deterministic fallback external_id independent of fallback timestamp and deduplicates", () => {
    const payload = [
      {
        buyer_handle: "retrofan",
        body: "Still available?",
        item_title: "Levi's 501",
      },
      {
        buyer_handle: "retrofan",
        body: "Still available?",
        item_title: "Levi's 501",
      },
      {},
      { body: "   ", offer_amount: "" },
    ];

    const first = normalizeSyncedMessages(payload, "depop", "2026-08-20T10:00:00.000Z");
    const second = normalizeSyncedMessages(payload, "depop", "2026-08-20T18:00:00.000Z");

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0].external_id).toMatch(/^depop-msg-[0-9a-f]{16}$/);
    expect(first[0].external_id).toBe(second[0].external_id);
  });

  it("never reuses thread_id as external_id so follow-up buyer messages get distinct IDs", () => {
    const firstMsg = normalizeSyncedMessages(
      [
        {
          external_id: "1639085910797612",
          thread_id: "1639085910797612",
          buyer_handle: "Ef",
          item_title: "Trek FX 1 Hybrid Bike",
          body: "Hi, is this available?",
        },
      ],
      "facebook",
      NOW
    );
    const followUp = normalizeSyncedMessages(
      [
        {
          external_id: "1639085910797612",
          thread_id: "1639085910797612",
          buyer_handle: "Ef",
          item_title: "Trek FX 1 Hybrid Bike",
          body: "This is fit for 5'3 ?",
        },
      ],
      "facebook",
      NOW
    );

    expect(firstMsg).toHaveLength(1);
    expect(followUp).toHaveLength(1);
    expect(firstMsg[0].external_id).not.toBe("1639085910797612");
    expect(followUp[0].external_id).not.toBe("1639085910797612");
    expect(firstMsg[0].external_id).not.toBe(followUp[0].external_id);
  });
});

describe("findCrossPlatformMatch", () => {
  it("merges Cold Culture EU 42 New with Tags and EU42 NWT across eBay and Vinted", () => {
    const match = findCrossPlatformMatch(
      {
        external_id: "10479630354",
        title: "Cold Culture Needle Punch Shorts White EU42 NWT",
        price: 40,
      },
      [
        {
          id: "item-shorts",
          title: "Cold Culture Shorts Mens White EU 42 New with Tags",
          brand: "Cold Culture",
          listPrice: 40,
        },
        {
          id: "item-coat",
          title: "Cole Haan Wool Coat Mens M Black Excellent Condition",
          brand: "Cole Haan",
          listPrice: 90,
        },
      ]
    );
    expect(match.itemId).toBe("item-shorts");
  });
});

describe("parseListingPostedAt", () => {
  const NOW = Date.parse("2026-12-17T22:00:00.000Z");

  it("parses ISO timestamps, Facebook 'Listed on M/D', eBay calendar dates, and Vinted relative phrases", () => {
    expect(parseListingPostedAt("2026-08-19T00:37:07.028218Z", NOW)).toBe(
      "2026-08-19T00:37:07.028Z"
    );
    expect(parseListingPostedAt("Listed on 10/10", NOW)).toBe("2026-10-10T12:00:00.000Z");
    expect(parseListingPostedAt("9/11", NOW)).toBe("2026-09-11T12:00:00.000Z");
    // A month/day later than Dec 17 rolls back to the previous year.
    expect(parseListingPostedAt("Listed on 12/25", NOW)).toBe("2025-12-25T12:00:00.000Z");
    expect(parseListingPostedAt("Start date: Nov 12, 2026", NOW)).toMatch(/^2026-11-12T/);
    expect(parseListingPostedAt("Uploaded 8 weeks ago", NOW)).toBe(
      new Date(NOW - 56 * 86_400_000).toISOString()
    );
    expect(parseListingPostedAt("3 days ago", NOW)).toBe(
      new Date(NOW - 3 * 86_400_000).toISOString()
    );
    expect(parseListingPostedAt("yesterday", NOW)).toBe(
      new Date(NOW - 86_400_000).toISOString()
    );
    expect(parseListingPostedAt("not a date", NOW)).toBeNull();
    expect(parseListingPostedAt("2035-01-01", NOW)).toBeNull();
  });

  it("keeps the earliest posted_at when deduplicating imported listings", () => {
    const out = normalizeImportedListings(
      [
        {
          external_id: "coat-1",
          title: "Cole Haan Coat",
          price: 90,
          posted_at: "2026-12-15T04:43:18Z",
        },
        {
          external_id: "coat-1",
          title: "Cole Haan Coat",
          price: 90,
          posted_at: "Uploaded 8 weeks ago",
        },
      ],
      "vinted",
      NOW
    );
    expect(out).toHaveLength(1);
    expect(out[0].posted_at).toBe(new Date(NOW - 56 * 86_400_000).toISOString());
  });
});
