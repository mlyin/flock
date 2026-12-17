import { describe, expect, it } from "vitest";
import { isGeneralGoodsItem, recommendChannelsForGarment } from "./channel-recommend";

describe("recommendChannelsForGarment", () => {
  it("routes general wellness/electronics like a Therabody Mask strictly to eBay, Facebook Marketplace & Mercari", () => {
    const res = recommendChannelsForGarment({
      brand: "Therabody",
      title: "Therabody TheraFace Mask LED Light Therapy Device",
      category: "Beauty & Wellness",
      condition: "excellent",
      estimatedPrice: 380,
    });
    expect(isGeneralGoodsItem({ title: "Therabody TheraFace Mask", category: "Accessories" })).toBe(true);
    expect(res.tier).toBe("general_goods");
    expect(res.recommended).toEqual(["ebay", "facebook", "mercari"]);
    expect(res.recommended).not.toContain("depop");
    expect(res.recommended).not.toContain("poshmark");
    expect(res.recommended).not.toContain("grailed");
  });

  it("routes electronics and home appliances to eBay + Facebook Marketplace first", () => {
    const res = recommendChannelsForGarment({
      brand: "Sony",
      title: "Sony WH-1000XM5 Wireless Noise Canceling Headphones",
      category: "Electronics",
      condition: "good",
      estimatedPrice: 210,
    });
    expect(res.tier).toBe("general_goods");
    expect(res.recommended.slice(0, 2)).toEqual(["ebay", "facebook"]);
  });

  it("recommends luxury channels for high-value designer items", () => {
    const res = recommendChannelsForGarment({
      brand: "Prada",
      title: "Prada Re-Nylon Shoulder Bag",
      category: "Bags",
      department: "Women",
      estimatedPrice: 650,
    });
    expect(res.tier).toBe("luxury");
    expect(res.recommended).toEqual(
      expect.arrayContaining(["vestiaire", "poshmark", "ebay", "therealreal"])
    );
    expect(res.listableRecommended).not.toContain("therealreal");
  });

  it("recommends StockX + eBay + Grailed for deadstock hype sneakers", () => {
    const res = recommendChannelsForGarment({
      brand: "Nike",
      title: "Air Jordan 1 Retro High OG",
      category: "Sneakers",
      condition: "new with tags",
      estimatedPrice: 220,
    });
    expect(res.tier).toBe("sneakers_hype");
    expect(res.recommended[0]).toBe("stockx");
    expect(res.recommended).toEqual(expect.arrayContaining(["ebay", "grailed", "depop"]));
  });

  it("recommends Depop, Grailed, eBay & Vinted for washed black wide-leg denim / streetwear", () => {
    const res = recommendChannelsForGarment({
      brand: null,
      title: "Washed Black Wide-Leg Cropped Denim Jeans",
      category: "Jeans",
      condition: "good",
      estimatedPrice: 50,
    });
    expect(res.tier).toBe("streetwear_vintage");
    expect(res.recommended).toEqual(expect.arrayContaining(["depop", "grailed", "ebay", "vinted"]));
    expect(res.headline).toContain("0% seller fees");
  });

  it("recommends Poshmark first for contemporary womenswear like Lululemon / Aritzia", () => {
    const res = recommendChannelsForGarment({
      brand: "Lululemon",
      title: "Align High-Rise Leggings 25 inch",
      category: "Activewear",
      department: "Women",
      estimatedPrice: 58,
    });
    expect(res.tier).toBe("womens_contemporary");
    expect(res.recommended[0]).toBe("poshmark");
    expect(res.recommended).toEqual(expect.arrayContaining(["depop", "mercari", "vinted"]));
  });

  it("includes Facebook Marketplace for bulky coats or low-price items", () => {
    const res = recommendChannelsForGarment({
      brand: "Gap",
      title: "Heavy Wool Overcoat",
      category: "Coats",
      condition: "good",
      estimatedPrice: 45,
    });
    expect(res.recommended).toContain("facebook");
  });
});
