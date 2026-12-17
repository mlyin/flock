import { describe, expect, it } from "vitest";
import {
  AUTOMATION_RULE_LIMITS,
  DEFAULT_AUTOMATION_RULES,
  OTL_CHANNELS,
  SHAREABLE_CHANNELS,
  channelMinOtlDiscountPct,
  computeOfferToLikersPrice,
  computeScheduledMarkdown,
  evaluateOfferForAutopilot,
  findStaleListingsForRefresh,
  getOtlCooldownHours,
  isOfferToLikersDue,
  isOtlChannel,
  isShareDue,
  isShareableChannel,
  rowToAutomationRules,
  validateAutomationRulesPatch,
} from "./automation";
import { CHANNELS, projectedNet } from "./fees";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

describe("channel capability lists", () => {
  it("lists expected shareable channels", () => {
    expect([...SHAREABLE_CHANNELS]).toEqual(["poshmark", "depop", "grailed", "mercari"]);
    expect(isShareableChannel("poshmark")).toBe(true);
    expect(isShareableChannel("depop")).toBe(true);
    expect(isShareableChannel("ebay")).toBe(false);
    expect(isShareableChannel("therealreal")).toBe(false);
  });

  it("lists expected Offer-to-Likers channels", () => {
    expect([...OTL_CHANNELS]).toEqual(["poshmark", "depop", "mercari", "ebay", "grailed"]);
    expect(isOtlChannel("ebay")).toBe(true);
    expect(isOtlChannel("poshmark")).toBe(true);
    expect(isOtlChannel("facebook")).toBe(false);
    expect(isOtlChannel("therealreal")).toBe(false);
  });
});

describe("findStaleListingsForRefresh", () => {
  const now = Date.parse("2026-12-10T18:00:00.000Z");
  const daysAgo = (d: number) => new Date(now - d * DAY_MS).toISOString();

  it("returns only live listings whose lastRefreshedAt ?? postedAt is >= intervalDays old, stalest first", () => {
    const listings = [
      { id: "fresh-posted", status: "live", channel: "depop" as const, postedAt: daysAgo(2), lastRefreshedAt: null },
      { id: "stale-posted-10d", status: "live", channel: "poshmark" as const, postedAt: daysAgo(10), lastRefreshedAt: null },
      { id: "stale-posted-15d", status: "live", channel: "ebay" as const, postedAt: daysAgo(15), lastRefreshedAt: null },
      { id: "exact-boundary-7d", status: "live", channel: "grailed" as const, postedAt: daysAgo(7), lastRefreshedAt: null },
      { id: "refreshed-recently", status: "live", channel: "mercari" as const, postedAt: daysAgo(30), lastRefreshedAt: daysAgo(1) },
      { id: "refreshed-stale", status: "live", channel: "depop" as const, postedAt: daysAgo(40), lastRefreshedAt: daysAgo(8) },
      { id: "draft-old", status: "draft", channel: "depop" as const, postedAt: daysAgo(30), lastRefreshedAt: null },
      { id: "sold-old", status: "sold", channel: "poshmark" as const, postedAt: daysAgo(30), lastRefreshedAt: null },
      { id: "ended-old", status: "ended", channel: "ebay" as const, postedAt: daysAgo(30), lastRefreshedAt: null },
      { id: "consignment-old", status: "live", channel: "therealreal" as const, postedAt: daysAgo(30), lastRefreshedAt: null },
      { id: "no-timestamp", status: "live", channel: "depop" as const, postedAt: null, lastRefreshedAt: null },
    ];

    const result = findStaleListingsForRefresh(listings, 7, now);
    expect(result.map((l) => l.id)).toEqual([
      "stale-posted-15d",
      "stale-posted-10d",
      "refreshed-stale",
      "exact-boundary-7d",
    ]);
  });

  it("returns empty array for invalid intervalDays", () => {
    const listings = [{ id: "a", status: "live", postedAt: daysAgo(20), lastRefreshedAt: null }];
    expect(findStaleListingsForRefresh(listings, 0, now)).toEqual([]);
    expect(findStaleListingsForRefresh(listings, -5, now)).toEqual([]);
    expect(findStaleListingsForRefresh(listings, Number.NaN, now)).toEqual([]);
  });
});

describe("computeOfferToLikersPrice", () => {
  it("computes exact percentage discount when safely above floor", () => {
    const res = computeOfferToLikersPrice({ askPrice: 100, floorPrice: 70, discountPct: 10 });
    expect(res).toEqual({
      offerPrice: 90,
      clampedToFloor: false,
      skipped: false,
    });
  });

  it("clamps to floorPrice and NEVER drops below floor", () => {
    const res = computeOfferToLikersPrice({ askPrice: 100, floorPrice: 95, discountPct: 15 });
    expect(res).toEqual({
      offerPrice: 95,
      clampedToFloor: true,
      skipped: false,
    });
  });

  it("skips when askPrice is at or below floorPrice", () => {
    const atFloor = computeOfferToLikersPrice({ askPrice: 80, floorPrice: 80, discountPct: 10 });
    expect(atFloor.skipped).toBe(true);
    expect(atFloor.offerPrice).toBeNull();

    const belowFloor = computeOfferToLikersPrice({ askPrice: 72, floorPrice: 80, discountPct: 10 });
    expect(belowFloor.skipped).toBe(true);
    expect(belowFloor.offerPrice).toBeNull();
  });

  it("skips when floorPrice is unset so no unprotected offer can ever be queued", () => {
    const res = computeOfferToLikersPrice({ askPrice: 100, floorPrice: null, discountPct: 10 });
    expect(res.skipped).toBe(true);
    expect(res.offerPrice).toBeNull();
  });

  it("skips when discount would not move the price", () => {
    const res = computeOfferToLikersPrice({ askPrice: 0.5, floorPrice: 0.1, discountPct: 0.1 });
    expect(res.skipped).toBe(true);
    expect(res.offerPrice).toBeNull();
  });

  it("enforces 2026 per-channel OTL minimums without ever breaching floor", () => {
    // Poshmark & Mercari require >= 10% off; if 10% breaches floor ($90 < $95), skip cleanly.
    const poshFloorBlocked = computeOfferToLikersPrice({
      askPrice: 100,
      floorPrice: 95,
      discountPct: 10,
      channel: "poshmark",
    });
    expect(poshFloorBlocked.skipped).toBe(true);
    expect(poshFloorBlocked.offerPrice).toBeNull();
    expect(poshFloorBlocked.reason).toMatch(/10%/);

    // Poshmark skips when rule discount < 10% (never discounts more than seller authorized).
    const poshLowRule = computeOfferToLikersPrice({
      askPrice: 100,
      floorPrice: 70,
      discountPct: 5,
      channel: "poshmark",
    });
    expect(poshLowRule.skipped).toBe(true);

    // Poshmark passes at >= 10% when floor allows.
    const poshOk = computeOfferToLikersPrice({
      askPrice: 100,
      floorPrice: 85,
      discountPct: 10,
      channel: "poshmark",
    });
    expect(poshOk).toEqual({ offerPrice: 90, clampedToFloor: false, skipped: false });

    // Mercari requires >= 10%; eBay requires >= 5% under $200 and >= 3% at $200+.
    expect(channelMinOtlDiscountPct("mercari", 80)).toBe(10);
    expect(channelMinOtlDiscountPct("ebay", 150)).toBe(5);
    expect(channelMinOtlDiscountPct("ebay", 250)).toBe(3);

    const ebayHigh = computeOfferToLikersPrice({
      askPrice: 300,
      floorPrice: 280,
      discountPct: 5,
      channel: "ebay",
    });
    expect(ebayHigh).toEqual({ offerPrice: 285, clampedToFloor: false, skipped: false });

    // Depop allows clamping to floor above 1%, and enforces a 14-day cooldown.
    const depopClamped = computeOfferToLikersPrice({
      askPrice: 100,
      floorPrice: 95,
      discountPct: 10,
      channel: "depop",
    });
    expect(depopClamped).toEqual({ offerPrice: 95, clampedToFloor: true, skipped: false });
    expect(getOtlCooldownHours("depop")).toBe(336);
    expect(getOtlCooldownHours("poshmark")).toBe(24);
    expect(getOtlCooldownHours("mercari")).toBe(24);
    expect(getOtlCooldownHours("ebay")).toBe(24);
  });

  it("satisfies floor-safety across a sweep of asks, floors, and discount rates", () => {
    for (const askPrice of [15, 29.99, 65, 149.5, 420]) {
      for (const floorPrice of [10, 25, 60, 140, 420, 500]) {
        for (const discountPct of [5, 10, 20, 35, 50]) {
          const res = computeOfferToLikersPrice({ askPrice, floorPrice, discountPct });
          if (res.skipped) {
            expect(res.offerPrice).toBeNull();
          } else {
            expect(res.offerPrice).not.toBeNull();
            expect(res.offerPrice!).toBeGreaterThanOrEqual(floorPrice);
            expect(res.offerPrice!).toBeLessThan(askPrice);
          }
        }
      }
    }
  });
});

describe("computeScheduledMarkdown", () => {
  it("drops price by percentage when room above floor exists", () => {
    const res = computeScheduledMarkdown({ askPrice: 120, floorPrice: 80, dropPct: 5 });
    expect(res).toEqual({
      nextPrice: 114,
      dropAmount: 6,
      clampedToFloor: false,
      skipped: false,
    });
  });

  it("clamps markdown to floorPrice and skips on subsequent cycles", () => {
    let price = 100;
    const floor = 88;

    for (let i = 0; i < 20; i++) {
      const step = computeScheduledMarkdown({ askPrice: price, floorPrice: floor, dropPct: 5 });
      if (step.skipped) {
        expect(price).toBe(floor);
        break;
      }
      expect(step.nextPrice!).toBeGreaterThanOrEqual(floor);
      expect(step.nextPrice!).toBeLessThan(price);
      expect(step.dropAmount).toBeCloseTo(price - step.nextPrice!, 2);
      price = step.nextPrice!;
    }

    expect(price).toBe(floor);
    const afterFloor = computeScheduledMarkdown({ askPrice: price, floorPrice: floor, dropPct: 5 });
    expect(afterFloor.skipped).toBe(true);
    expect(afterFloor.nextPrice).toBeNull();
    expect(afterFloor.dropAmount).toBe(0);
  });

  it("skips when floor is missing or ask is invalid", () => {
    expect(computeScheduledMarkdown({ askPrice: 80, floorPrice: null, dropPct: 5 }).skipped).toBe(true);
    expect(computeScheduledMarkdown({ askPrice: 0, floorPrice: 10, dropPct: 5 }).skipped).toBe(true);
    expect(computeScheduledMarkdown({ askPrice: 80, floorPrice: 40, dropPct: 0 }).skipped).toBe(true);
  });

  it("drops freely down to $1 when floorPrice is 0 (no-floor mode)", () => {
    const d1 = computeScheduledMarkdown({ askPrice: 135, floorPrice: 0, dropPct: 10 });
    expect(d1).toEqual({
      nextPrice: 121.5,
      dropAmount: 13.5,
      clampedToFloor: false,
      skipped: false,
    });
    const d2 = computeScheduledMarkdown({ askPrice: 121.5, floorPrice: 0, dropPct: 10 });
    expect(d2.nextPrice).toBe(109.35);
    expect(d2.clampedToFloor).toBe(false);

    const nearBottom = computeScheduledMarkdown({ askPrice: 1.05, floorPrice: 0, dropPct: 10 });
    expect(nearBottom.nextPrice).toBe(1);
    expect(nearBottom.clampedToFloor).toBe(false);

    const atMin = computeScheduledMarkdown({ askPrice: 1, floorPrice: 0, dropPct: 10 });
    expect(atMin.skipped).toBe(true);
  });
});

describe("evaluateOfferForAutopilot", () => {
  it("accepts offers that clear both floor and autoAcceptPct of ask", () => {
    const res = evaluateOfferForAutopilot({
      offerAmount: 92,
      askPrice: 100,
      floorPrice: 75,
      autoAcceptPct: 92,
      channel: "depop",
    });
    expect(res.action).toBe("accept");
    expect(res.counterPrice).toBeNull();
    expect(res.projectedNetAtAction).toBeCloseTo(projectedNet("depop", 92), 2);
  });

  it("NEVER accepts below floorPrice even if offer meets autoAcceptPct of ask", () => {
    const res = evaluateOfferForAutopilot({
      offerAmount: 93,
      askPrice: 100,
      floorPrice: 95,
      autoAcceptPct: 90,
    });
    expect(res.action).toBe("counter");
    expect(res.counterPrice).toBeGreaterThanOrEqual(95);
    expect(res.counterPrice).toBeLessThanOrEqual(100);
  });

  it("counters deterministically at midpoint clamped to [floorPrice, askPrice]", () => {
    const aboveFloor = evaluateOfferForAutopilot({
      offerAmount: 84,
      askPrice: 100,
      floorPrice: 75,
      autoAcceptPct: 92,
    });
    expect(aboveFloor.action).toBe("counter");
    expect(aboveFloor.counterPrice).toBe(92);

    const belowFloorClamped = evaluateOfferForAutopilot({
      offerAmount: 45,
      askPrice: 100,
      floorPrice: 80,
      autoAcceptPct: 92,
    });
    expect(belowFloorClamped.action).toBe("counter");
    expect(belowFloorClamped.counterPrice).toBe(80);
  });

  it("escalates extreme lowballs (< 50% of floor), missing floor/ask, and inverted pricing", () => {
    expect(
      evaluateOfferForAutopilot({
        offerAmount: 30,
        askPrice: 100,
        floorPrice: 80,
        autoAcceptPct: 92,
      }).action
    ).toBe("escalate");

    expect(
      evaluateOfferForAutopilot({
        offerAmount: 95,
        askPrice: 100,
        floorPrice: null,
        autoAcceptPct: 92,
      }).action
    ).toBe("escalate");

    expect(
      evaluateOfferForAutopilot({
        offerAmount: 95,
        askPrice: null,
        floorPrice: 80,
        autoAcceptPct: 92,
      }).action
    ).toBe("escalate");

    expect(
      evaluateOfferForAutopilot({
        offerAmount: 85,
        askPrice: 70,
        floorPrice: 80,
        autoAcceptPct: 92,
      }).action
    ).toBe("escalate");
  });

  it("holds floor & ask counter invariants across all channels and prices", () => {
    for (const channel of CHANNELS) {
      for (const offerAmount of [10, 40, 65, 79, 85, 92, 100, 115]) {
        const res = evaluateOfferForAutopilot({
          offerAmount,
          askPrice: 100,
          floorPrice: 75,
          autoAcceptPct: 92,
          channel,
        });
        if (res.action === "accept") {
          expect(offerAmount).toBeGreaterThanOrEqual(75);
          expect(offerAmount).toBeGreaterThanOrEqual(92);
          expect(res.counterPrice).toBeNull();
        } else if (res.action === "counter") {
          expect(res.counterPrice).not.toBeNull();
          expect(res.counterPrice!).toBeGreaterThanOrEqual(75);
          expect(res.counterPrice!).toBeLessThanOrEqual(100);
          expect(res.counterPrice!).toBeGreaterThan(offerAmount);
        } else {
          expect(res.counterPrice).toBeNull();
        }
      }
    }
  });
});

describe("rule validation, mapping, and due helpers", () => {
  it("hydrates defaults when row is null", () => {
    expect(rowToAutomationRules(null)).toEqual(DEFAULT_AUTOMATION_RULES);
  });

  it("validates bounds matching SQL CHECK constraints", () => {
    const valid = validateAutomationRulesPatch({
      autoRefreshEnabled: true,
      refreshIntervalDays: AUTOMATION_RULE_LIMITS.refreshIntervalDays.min,
      shareCadenceHours: AUTOMATION_RULE_LIMITS.shareCadenceHours.max,
      offerDiscountPct: 15,
      offerShippingDiscount: true,
      priceDropPct: 10,
      priceDropEveryDays: 14,
      autoAcceptPctOfAsk: 90,
      autoDelistOnSale: true,
    });
    expect(valid.ok).toBe(true);

    expect(validateAutomationRulesPatch({ refreshIntervalDays: 0 }).ok).toBe(false);
    expect(validateAutomationRulesPatch({ refreshIntervalDays: 91 }).ok).toBe(false);
    expect(validateAutomationRulesPatch({ shareCadenceHours: 73 }).ok).toBe(false);
    expect(validateAutomationRulesPatch({ offerDiscountPct: 4 }).ok).toBe(false);
    expect(validateAutomationRulesPatch({ priceDropPct: 41 }).ok).toBe(false);
    expect(validateAutomationRulesPatch({ priceDropEveryDays: 0 }).ok).toBe(false);
    expect(validateAutomationRulesPatch({ priceDropEveryDays: 1 }).ok).toBe(true);
    expect(validateAutomationRulesPatch({ autoAcceptPctOfAsk: 49 }).ok).toBe(false);
    expect(validateAutomationRulesPatch({ offerDiscountPct: 10.5 }).ok).toBe(false);
  });

  it("computes share & OTL cooldown readiness cleanly", () => {
    const now = Date.parse("2026-12-10T18:00:00.000Z");
    expect(isShareDue(null, 6, now)).toBe(true);
    expect(isShareDue(new Date(now - 5 * HOUR_MS).toISOString(), 6, now)).toBe(false);
    expect(isShareDue(new Date(now - 6 * HOUR_MS).toISOString(), 6, now)).toBe(true);

    expect(isOfferToLikersDue(null, 24, now)).toBe(true);
    expect(isOfferToLikersDue(new Date(now - 12 * HOUR_MS).toISOString(), 24, now)).toBe(false);
    expect(isOfferToLikersDue(new Date(now - 24 * HOUR_MS).toISOString(), 24, now)).toBe(true);
  });
});
