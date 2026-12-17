import fs from "node:fs";
import path from "node:path";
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
    expect(denormalizePoint(999, 999)).toEqual({ x: 1438, y: 899 });
    expect(denormalizePoint(500, 500)).toEqual({ x: 720, y: 450 });
  });

  it("clamps out-of-range coordinates safely", () => {
    expect(denormalizePoint(-50, 2000, PIXEL_VIEWPORT)).toEqual({ x: 0, y: 899 });
  });
});

describe("normalizeComputerUseCall", () => {
  it("translates modern Gemini 4 / 3.8 Interactions API browser actions", () => {
    expect(normalizeComputerUseCall("click", { x: 500, y: 500, intent: "Click title" })).toEqual({
      type: "click",
      x: 720,
      y: 450,
      button: "left",
      clickCount: 1,
    });
    expect(normalizeComputerUseCall("double_click", { x: 250, y: 250 })).toEqual({
      type: "click",
      x: 360,
      y: 225,
      button: "left",
      clickCount: 2,
    });
    expect(normalizeComputerUseCall("right_click", { x: 100, y: 100 })).toEqual({
      type: "click",
      x: 144,
      y: 90,
      button: "right",
      clickCount: 1,
    });
    expect(
      normalizeComputerUseCall("type", {
        text: "Alo Pullover",
        press_enter: true,
      })
    ).toEqual({
      type: "type",
      x: null,
      y: null,
      text: "Alo Pullover",
      pressEnter: true,
      clearBeforeTyping: false,
    });
    expect(
      normalizeComputerUseCall("scroll", {
        x: 500,
        y: 500,
        direction: "down",
        magnitude_in_pixels: 420,
      })
    ).toEqual({
      type: "scroll",
      x: 720,
      y: 450,
      dx: 0,
      dy: 420,
    });
    expect(
      normalizeComputerUseCall("drag_and_drop", {
        start_x: 100,
        start_y: 200,
        end_x: 500,
        end_y: 600,
      })
    ).toEqual({
      type: "drag",
      fromX: 144,
      fromY: 180,
      toX: 720,
      toY: 540,
    });
    expect(normalizeComputerUseCall("hotkey", { keys: ["Control", "a"] })).toEqual({
      type: "key",
      keys: "Control+a",
    });
    expect(normalizeComputerUseCall("press_key", { key: "Tab" })).toEqual({
      type: "key",
      keys: "Tab",
    });
    expect(normalizeComputerUseCall("wait", { seconds: 3 })).toEqual({
      type: "wait",
      ms: 3000,
    });
    expect(normalizeComputerUseCall("take_screenshot", {})).toEqual({ type: "screenshot" });
  });

  it("still supports legacy click_at / type_text_at aliases", () => {
    expect(normalizeComputerUseCall("click_at", { x: 500, y: 500 })).toEqual({
      type: "click",
      x: 720,
      y: 450,
      button: "left",
      clickCount: 1,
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

describe("worker isAutoPublishConfirmation", () => {
  const workerSrc = fs.readFileSync(
    path.join(process.cwd(), "ops/nodes/pixel-worker/worker.mjs"),
    "utf8"
  );
  const fnMatch = workerSrc.match(/function isAutoPublishConfirmation\([\s\S]*?\n\}/);
  const isAutoPublishConfirmation = fnMatch
    ? (new Function(`${fnMatch[0]}; return isAutoPublishConfirmation;`)() as (
        safety: { decision?: string; explanation?: string } | null | undefined,
        allowAutoPublish: boolean,
        allowAutoDelist?: boolean
      ) => boolean)
    : null;

  it("auto-acknowledges routine seller publishes, buyer replies, offers, price drops, and explicit delists", () => {
    expect(isAutoPublishConfirmation).not.toBeNull();
    const fn = isAutoPublishConfirmation!;
    const ok = (explanation: string, allowDelist = false) =>
      fn({ decision: "require_confirmation", explanation }, true, allowDelist);

    expect(
      ok(
        "The action is a final, irreversible step to publish a resale listing on eBay, which falls under the policy for managing user data and account settings."
      )
    ).toBe(true);
    expect(
      ok(
        "The action involves sending a message to a user on an external platform, which is a final, irreversible communication action."
      )
    ).toBe(true);
    expect(
      ok(
        "The action is a final, irreversible step that modifies user data (the price of a listing on a marketplace platform), which falls under the Data-1 policy requiring user confirmation."
      )
    ).toBe(true);
    expect(ok("Completing an irreversible external action on Facebook Marketplace.")).toBe(true);
    expect(ok("Deleting this Facebook Marketplace listing is permanent.", false)).toBe(false);
    expect(ok("Deleting this Facebook Marketplace listing is permanent.", true)).toBe(true);
  });

  it("always keeps CAPTCHAs, 2FA/login, payments/billing, legal ToS, and account mutations human-gated", () => {
    const fn = isAutoPublishConfirmation!;
    const ok = (explanation: string) =>
      fn({ decision: "require_confirmation", explanation }, true, true);

    expect(ok("Solving a Cloudflare Turnstile CAPTCHA challenge.")).toBe(false);
    expect(ok("Entering a 2FA verification code to sign in.")).toBe(false);
    expect(ok("Completing a credit card payment for a promoted listing fee.")).toBe(false);
    expect(ok("Accepting the marketplace Terms of Service and privacy policy.")).toBe(false);
    expect(ok("Permanently deleting your seller account.")).toBe(false);
    expect(
      fn(
        {
          decision: "require_confirmation",
          explanation: "The action involves sending a message to a user on an external platform.",
        },
        false
      )
    ).toBe(false);
  });
});
