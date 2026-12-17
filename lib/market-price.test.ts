import { describe, expect, it } from "vitest";
import {
  computeDefaultFloor,
  describeItemForMarketPricing,
  parseMarketPriceResponse,
} from "./market-price";

describe("parseMarketPriceResponse", () => {
  it("parses fenced JSON comps and computes trimmed stats", () => {
    const raw = [
      "```json",
      JSON.stringify({
        low: 42,
        suggested: 65,
        high: 100,
        prices: [42, 49, 59, 63, 75, 94, 100, 125],
        reasoning: "Pre-owned Cole Haan Signature coats range $42–$100 on eBay and Poshmark.",
      }),
      "```",
    ].join("\n");

    const parsed = parseMarketPriceResponse(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.suggested).toBe(65);
    expect(parsed!.low).toBe(42);
    expect(parsed!.high).toBe(100);
    expect(parsed!.source).toBe("web_comps");
    expect(parsed!.stats?.n).toBe(8);
    expect(parsed!.stats?.median).toBe(69);
  });

  it("derives suggested/low/high from prices array when omitted", () => {
    const raw = JSON.stringify({
      prices: [30, 35, 40, 45, 50, 55],
      reasoning: "Solid eBay comps.",
    });
    const parsed = parseMarketPriceResponse(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.suggested).toBe(43);
    expect(parsed!.low).toBeLessThanOrEqual(parsed!.suggested);
    expect(parsed!.high).toBeGreaterThanOrEqual(parsed!.suggested);
  });

  it("rejects empty or non-JSON responses cleanly", () => {
    expect(parseMarketPriceResponse("")).toBeNull();
    expect(parseMarketPriceResponse("Sorry, no results found.")).toBeNull();
  });
});

describe("computeDefaultFloor", () => {
  it("computes 80% floor by default and clamps safely", () => {
    expect(computeDefaultFloor(65)).toBe(52);
    expect(computeDefaultFloor(50, 70)).toBe(35);
    expect(computeDefaultFloor(6, 80)).toBe(5);
    expect(computeDefaultFloor(135, 0)).toBe(0);
  });
});

describe("describeItemForMarketPricing", () => {
  it("includes brand, title, size, condition, and flaws when present", () => {
    const desc = describeItemForMarketPricing({
      brand: "Cole Haan Signature",
      title: "Black Stand-Collar Coat",
      size: "M",
      condition: "good",
      flaws: ["small scuff on cuff"],
    });
    expect(desc).toContain("Brand: Cole Haan Signature");
    expect(desc).toContain("Size: M");
    expect(desc).toContain("Flaws: small scuff on cuff");
  });
});
