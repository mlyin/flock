import { describe, expect, it } from "vitest";
import {
  buildCompsPixelPrompt,
  buildDelistPixelPrompt,
  buildListingPixelPrompt,
  buildReplyPixelPrompt,
  denormalizePoint,
  isPublishedListingUrl,
  normalizeComputerUseCall,
  parseTerminalSignal,
  PIXEL_VIEWPORT,
} from "./pixel-agent";

describe("denormalizePoint", () => {
  it("maps 0..999 normalized coordinates cleanly onto 1440x900 pixels", () => {
    expect(denormalizePoint(0, 0)).toEqual({ x: 0, y: 0 });
    expect(denormalizePoint(999, 999)).toEqual({ x: 1440, y: 900 });
    expect(denormalizePoint(500, 500)).toEqual({ x: 721, y: 450 });
  });

  it("clamps out-of-range coordinates safely", () => {
    expect(denormalizePoint(-50, 2000, PIXEL_VIEWPORT)).toEqual({ x: 0, y: 900 });
  });
});

describe("normalizeComputerUseCall", () => {
  it("translates click_at and type_text_at to pixel coordinates", () => {
    expect(normalizeComputerUseCall("click_at", { x: 500, y: 500 })).toEqual({
      type: "click",
      x: 721,
      y: 450,
    });
    expect(
      normalizeComputerUseCall("type_text_at", {
        x: 250,
        y: 300,
        text: "Alo Pullover",
        press_enter: true,
      })
    ).toEqual({
      type: "type",
      x: 360,
      y: 270,
      text: "Alo Pullover",
      pressEnter: true,
      clearBeforeTyping: true,
    });
  });

  it("refuses non-http navigate URLs", () => {
    expect(normalizeComputerUseCall("navigate", { url: "javascript:alert(1)" }).type).toBe("noop");
    expect(normalizeComputerUseCall("navigate", { url: "https://www.depop.com/products/create/" })).toEqual({
      type: "navigate",
      url: "https://www.depop.com/products/create/",
    });
  });
});

describe("isPublishedListingUrl", () => {
  it("distinguishes live listing URLs from create/edit forms", () => {
    expect(isPublishedListingUrl("depop", "https://www.depop.com/products/alo-pullover-123/")).toBe(true);
    expect(isPublishedListingUrl("depop", "https://www.depop.com/products/create/")).toBe(false);
    expect(isPublishedListingUrl("facebook", "https://www.facebook.com/marketplace/item/1234567890")).toBe(true);
    expect(isPublishedListingUrl("facebook", "https://www.facebook.com/marketplace/create/item")).toBe(false);
    expect(isPublishedListingUrl("poshmark", "https://poshmark.com/listing/Alo-Pullover-abc123")).toBe(true);
    expect(isPublishedListingUrl("ebay", "https://www.ebay.com/itm/296789123456")).toBe(true);
  });
});

describe("parseTerminalSignal", () => {
  it("extracts PUBLISHED, BLOCKED, READY_FOR_REVIEW, and DONE", () => {
    expect(parseTerminalSignal("PUBLISHED: https://www.depop.com/products/abc123/")).toEqual({
      kind: "published",
      url: "https://www.depop.com/products/abc123/",
    });
    expect(parseTerminalSignal("BLOCKED: Facebook requires phone 2FA approval")).toEqual({
      kind: "blocked",
      reason: "Facebook requires phone 2FA approval",
    });
    expect(parseTerminalSignal("READY_FOR_REVIEW: All fields filled.")).toEqual({
      kind: "ready_for_review",
      summary: "All fields filled.",
    });
    expect(parseTerminalSignal('DONE: {"prices":[40,55,60]}')).toEqual({
      kind: "done",
      summary: '{"prices":[40,55,60]}',
    });
  });
});

describe("pixel prompt builders", () => {
  it("builds truthful listing, reply, delist, and comps prompts", () => {
    const listing = buildListingPixelPrompt({
      channel: "poshmark",
      title: "Alo Soho Pullover",
      description: "Clean condition.",
      price: 80,
      photoCount: 3,
      autoSubmit: true,
      item: { brand: "Alo Yoga", size: "M", condition: "excellent" },
    });
    expect(listing).toContain("Poshmark");
    expect(listing).toContain("Alo Yoga");
    expect(listing).toContain("3 photo file(s)");
    expect(listing).toContain("PUBLISHED:");

    expect(buildReplyPixelPrompt({ channel: "depop", buyerHandle: "@alex", replyText: "Can do $70!" })).toContain("Can do $70!");
    expect(buildDelistPixelPrompt({ channel: "ebay", title: "Alo Soho Pullover", listingUrl: "https://www.ebay.com/itm/123" })).toContain("DONE: delisted");
    expect(buildCompsPixelPrompt("alo yoga pullover")).toContain('DONE: {"prices":[45,52,60]}');
  });
});
