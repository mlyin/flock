import { describe, expect, it } from "vitest";
import {
  DEFAULT_SMS_CHANNELS,
  classifyJobBlockKind,
  computePriceDrop,
  extractPrices,
  formatIntakeReply,
  formatJobNotification,
  formatOfferSms,
  parseSmsCommand,
  suggestSmsPricing,
} from "./sms";
import { summarise } from "./comps";
import { coalesceInboundBurst } from "./sms-server";

describe("extractPrices", () => {
  it("extracts explicit ask and floor values", () => {
    expect(extractPrices("ask 120 floor 90")).toEqual({ ask: 120, floor: 90 });
    expect(extractPrices("list for $85 min $65")).toEqual({ ask: 85, floor: 65 });
    expect(extractPrices("floor 75")).toEqual({ ask: undefined, floor: 75 });
  });

  it("extracts slash shorthand with higher number as ask and lower as floor", () => {
    expect(extractPrices("95 / 70")).toEqual({ ask: 95, floor: 70 });
    expect(extractPrices("$70/$95")).toEqual({ ask: 95, floor: 70 });
  });
});

describe("parseSmsCommand", () => {
  it("parses confirm commands with and without price overrides", () => {
    expect(parseSmsCommand("YES")).toEqual({ kind: "confirm", ask: undefined, floor: undefined });
    expect(parseSmsCommand("post it")).toEqual({ kind: "confirm", ask: undefined, floor: undefined });
    expect(parseSmsCommand("yes ask 110 floor 85")).toEqual({ kind: "confirm", ask: 110, floor: 85 });
    expect(parseSmsCommand("go 95/75")).toEqual({ kind: "confirm", ask: 95, floor: 75 });
  });

  it("does not misread a long detail reply starting with 'yes' as premature confirm", () => {
    const cmd = parseSmsCommand("yes, it is size large and has a tiny stain on the sleeve");
    expect(cmd.kind).toBe("details");
  });

  it("parses price edits and channel filters", () => {
    expect(parseSmsCommand("ask 100 floor 80")).toEqual({ kind: "set_price", ask: 100, floor: 80 });
    expect(parseSmsCommand("only depop and fb")).toEqual({
      kind: "set_channels",
      channels: ["depop", "facebook"],
    });
    expect(parseSmsCommand("skip mercari vinted", { currentChannels: ["depop", "mercari", "vinted", "ebay"] })).toEqual({
      kind: "set_channels",
      channels: ["depop", "ebay"],
    });
  });

  it("parses offer decisions and disambiguates short yes/no when an offer is pending", () => {
    expect(parseSmsCommand("counter 72")).toEqual({ kind: "counter_offer", amount: 72 });
    expect(parseSmsCommand("ACCEPT")).toEqual({ kind: "accept_offer" });
    expect(parseSmsCommand("pass")).toEqual({ kind: "decline_offer" });
    expect(parseSmsCommand("yes", { hasPendingOffer: true })).toEqual({ kind: "accept_offer" });
    expect(parseSmsCommand("no", { hasPendingOffer: true })).toEqual({ kind: "decline_offer" });
  });

  it("parses sold, account switching, status, cancel, and help commands", () => {
    expect(parseSmsCommand("sold on depop for $80")).toEqual({
      kind: "mark_sold",
      channel: "depop",
      price: 80,
    });
    expect(parseSmsCommand("connect my accounts")).toEqual({ kind: "connect_own" });
    expect(parseSmsCommand("use house")).toEqual({ kind: "use_house" });
    expect(parseSmsCommand("status")).toEqual({ kind: "status" });
    expect(parseSmsCommand("cancel")).toEqual({ kind: "cancel" });
    expect(parseSmsCommand("help")).toEqual({ kind: "help" });
  });
});

describe("suggestSmsPricing", () => {
  it("prefers trustworthy eBay sold comps (n >= 8) over AI estimate", () => {
    const comps = summarise([70, 75, 80, 82, 85, 88, 90, 95, 100]);
    const pricing = suggestSmsPricing({ comps, draftSuggested: 40, channels: DEFAULT_SMS_CHANNELS });
    expect(pricing.source).toBe("comps");
    expect(pricing.ask).toBe(85);
    expect(pricing.floor).toBeLessThanOrEqual(pricing.ask);
    expect(pricing.bestNet).toBeGreaterThan(0);
  });

  it("falls back to AI estimate when fewer than MIN_COMPS sales exist", () => {
    const thin = summarise([70, 80, 90]);
    const pricing = suggestSmsPricing({ comps: thin, draftSuggested: 65, channels: ["depop", "ebay"] });
    expect(pricing.source).toBe("estimate");
    expect(pricing.ask).toBe(65);
    expect(pricing.floor).toBe(52);
    expect(pricing.bestChannel).toBe("depop");
  });

  it("clamps floor to ask if seller sets floor higher than ask", () => {
    const pricing = suggestSmsPricing({ existingAsk: 50, existingFloor: 75 });
    expect(pricing.ask).toBe(50);
    expect(pricing.floor).toBe(50);
  });
});

describe("SMS formatting", () => {
  it("formats a concise intake summary with questions", () => {
    const pricing = suggestSmsPricing({ draftSuggested: 80, channels: ["depop", "facebook", "ebay"] });
    const text = formatIntakeReply({
      title: "Alo Ivory Soho Pullover",
      size: "M",
      condition: "excellent",
      flaws: [],
      pricing,
      questions: ["Any stains or pilling?"],
      channels: ["depop", "facebook", "ebay"],
      checkingComps: true,
    });
    expect(text).toContain("Alo Ivory Soho Pullover (Size M, excellent)");
    expect(text).toContain("Ask $80 / floor $64");
    expect(text).toContain("checking eBay sold comps");
    expect(text).toContain("Any stains or pilling?");
    expect(text).toContain("Depop, FB, eBay");
  });

  it("formats publish and needs_seller updates cleanly", () => {
    expect(
      formatJobNotification({
        channel: "depop",
        title: "Alo Pullover",
        status: "published",
        url: "https://www.depop.com/products/alo-pullover/",
      })
    ).toContain("Live on Depop: Alo Pullover");

    expect(
      formatJobNotification({
        channel: "facebook",
        title: "Alo Pullover",
        status: "needs_seller",
        nodeUrl: "https://nodes.sellonflock.com/n/house/",
        detail: "Account verification required",
      })
    ).toContain("Facebook Marketplace blocked Alo Pullover: Account verification required");
    expect(
      formatJobNotification({
        channel: "facebook",
        title: "Alo Pullover",
        status: "needs_seller",
        nodeUrl: "https://nodes.sellonflock.com/n/house/",
      })
    ).toContain("Open cloud browser: https://nodes.sellonflock.com/n/house/");
  });

  it("formats buyer offer escalations with net math", () => {
    const msg = formatOfferSms({
      itemTitle: "Alo Pullover",
      channel: "depop",
      buyerHandle: "@alex",
      offerAmount: 55,
      net: 52.74,
      floor: 64,
      suggestedCounter: 68,
    });
    expect(msg).toContain("@alex offered $55 on Depop");
    expect(msg).toContain("nets $52.74 vs $64 floor");
    expect(msg).toContain("counter at $68");
  });

  it("parses WEB / LOGIN / DASHBOARD into web_login command", () => {
    expect(parseSmsCommand("WEB")).toEqual({ kind: "web_login" });
    expect(parseSmsCommand("login")).toEqual({ kind: "web_login" });
    expect(parseSmsCommand("open web")).toEqual({ kind: "web_login" });
  });

  it("parses VAULT setup and 2FA verification code commands", () => {
    expect(parseSmsCommand("VAULT")).toEqual({ kind: "vault_setup" });
    expect(parseSmsCommand("connect accounts")).toEqual({ kind: "vault_setup" });
    expect(parseSmsCommand("CODE 482910")).toEqual({
      kind: "verify_code",
      code: "482910",
      channel: undefined,
    });
    expect(parseSmsCommand("depop code 123456")).toEqual({
      kind: "verify_code",
      code: "123456",
      channel: "depop",
    });
    expect(parseSmsCommand("654321", { hasPending2fa: true })).toEqual({
      kind: "verify_code",
      code: "654321",
    });
  });

  it("parses DROP %, DROP $, and LIQUIDATE without breaking bare DROP cancel or channel removal", () => {
    expect(parseSmsCommand("DROP 10%")).toEqual({ kind: "drop_price", mode: "percent", amount: 10 });
    expect(parseSmsCommand("lower by 20%")).toEqual({ kind: "drop_price", mode: "percent", amount: 20 });
    expect(parseSmsCommand("drop $15")).toEqual({ kind: "drop_price", mode: "dollars", amount: 15 });
    expect(parseSmsCommand("LIQUIDATE")).toEqual({ kind: "liquidate" });
    expect(parseSmsCommand("fire sale")).toEqual({ kind: "liquidate" });
    expect(parseSmsCommand("drop")).toEqual({ kind: "cancel" });
    expect(parseSmsCommand("drop mercari")).toEqual({
      kind: "set_channels",
      channels: DEFAULT_SMS_CHANNELS.filter((c) => c !== "mercari"),
    });
  });

  it("never drops below floor in computePriceDrop", () => {
    expect(computePriceDrop({ currentAsk: 100, floor: 80, mode: "percent", amount: 10 })).toEqual({
      nextAsk: 90,
      hitFloor: false,
      delta: 10,
    });
    expect(computePriceDrop({ currentAsk: 100, floor: 80, mode: "percent", amount: 30 })).toEqual({
      nextAsk: 80,
      hitFloor: true,
      delta: 20,
    });
    expect(computePriceDrop({ currentAsk: 65, floor: 60, mode: "dollars", amount: 25 })).toEqual({
      nextAsk: 60,
      hitFloor: true,
      delta: 5,
    });
  });

  it("appends optional first-time vaultPrompt cleanly to intake reply", () => {
    const pricing = suggestSmsPricing({ draftSuggested: 80, channels: ["depop"] });
    const text = formatIntakeReply({
      title: "Carhartt Jacket",
      pricing,
      questions: [],
      channels: ["depop"],
      vaultPrompt: "First time? Text VAULT anytime.",
    });
    expect(text).toContain("First time? Text VAULT anytime.");
  });

  it("classifies job block reasons into needs_login, needs_2fa, and other", () => {
    expect(classifyJobBlockKind("No saved Vault login for depop")).toBe("needs_login");
    expect(classifyJobBlockKind("Redirected to sign in screen on Mercari")).toBe("needs_login");
    expect(classifyJobBlockKind("Session logged out — authentication required")).toBe("needs_login");
    expect(classifyJobBlockKind("2FA verification code required")).toBe("needs_2fa");
    expect(classifyJobBlockKind("Enter 6-digit OTP sent to phone")).toBe("needs_2fa");
    expect(classifyJobBlockKind("Authenticator app code needed")).toBe("needs_2fa");
    expect(classifyJobBlockKind("CAPTCHA challenge detected")).toBe("other");
    expect(classifyJobBlockKind("Mercari final publish button needs one click")).toBe("other");
    expect(classifyJobBlockKind(null)).toBe("other");
  });
});

describe("coalesceInboundBurst", () => {
  it("yields the first message and combines both in a rapid 2-message burst", () => {
    const rows = [
      { id: "msg-1", body: "don't tell me about replies", created_at: "2026-12-17T18:00:00.000Z" },
      { id: "msg-2", body: "only ping me when a deal is set", created_at: "2026-12-17T18:00:01.400Z" },
    ];

    expect(coalesceInboundBurst(rows, "msg-1")).toEqual({
      shouldYield: true,
      combinedBody: "",
    });
    expect(coalesceInboundBurst(rows, "msg-2")).toEqual({
      shouldYield: false,
      combinedBody: "don't tell me about replies\nonly ping me when a deal is set",
    });
  });

  it("does not yield for a single inbound message", () => {
    const rows = [
      { id: "msg-only", body: "it's a medium frame tag", created_at: "2026-12-17T18:00:00.000Z" },
    ];

    expect(coalesceInboundBurst(rows, "msg-only")).toEqual({
      shouldYield: false,
      combinedBody: "it's a medium frame tag",
    });
  });

  it("only combines the current burst when separated by an outbound message", () => {
    const rows = [
      {
        id: "msg-old",
        direction: "inbound" as const,
        body: "hey check facebook",
        created_at: "2026-12-17T18:00:00.000Z",
      },
      {
        id: "msg-out",
        direction: "outbound" as const,
        body: "Checking Facebook now.",
        created_at: "2026-12-17T18:00:02.000Z",
      },
      {
        id: "msg-new-1",
        direction: "inbound" as const,
        body: "actually mark the Trek pending",
        created_at: "2026-12-17T18:00:05.000Z",
      },
      {
        id: "msg-new-2",
        direction: "inbound" as const,
        body: "and save no em dashes as a rule",
        created_at: "2026-12-17T18:00:06.200Z",
      },
    ];

    expect(coalesceInboundBurst(rows, "msg-new-1")).toEqual({
      shouldYield: true,
      combinedBody: "",
    });
    expect(coalesceInboundBurst(rows, "msg-new-2")).toEqual({
      shouldYield: false,
      combinedBody: "actually mark the Trek pending\nand save no em dashes as a rule",
    });
  });

  it("breaks ties by id when timestamps match and respects windowMs", () => {
    const sameTs = [
      { id: "a", body: "first line", created_at: "2026-12-17T18:00:00.000Z" },
      { id: "b", body: "second line", created_at: "2026-12-17T18:00:00.000Z" },
    ];
    expect(coalesceInboundBurst(sameTs, "a")).toEqual({ shouldYield: true, combinedBody: "" });
    expect(coalesceInboundBurst(sameTs, "b")).toEqual({
      shouldYield: false,
      combinedBody: "first line\nsecond line",
    });

    const spaced = [
      { id: "early", body: "earlier thought", created_at: "2026-12-17T18:00:00.000Z" },
      { id: "late", body: "later thought", created_at: "2026-12-17T18:00:30.000Z" },
    ];
    expect(coalesceInboundBurst(spaced, "early", 15_000)).toEqual({
      shouldYield: false,
      combinedBody: "earlier thought",
    });
    expect(coalesceInboundBurst(spaced, "late", 15_000)).toEqual({
      shouldYield: false,
      combinedBody: "later thought",
    });
  });
});
