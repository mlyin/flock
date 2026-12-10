import { describe, expect, it } from "vitest";
import {
  buildMarketplaceAliasEmail,
  DEFAULT_ALIAS_DOMAIN,
  defaultAliasDomain,
  extractEmailAddresses,
  generateStrongPassword,
  isValidHandle,
  normalizeEmailAddress,
  parseMarketplaceEmail,
  sanitizeHandle,
} from "./identity";

describe("sanitizeHandle & isValidHandle", () => {
  it("normalizes casing, diacritics, spaces, and punctuation to lowercase a-z0-9", () => {
    expect(sanitizeHandle("  @Matthew_Yin-99! ")).toBe("matthewyin99");
    expect(sanitizeHandle("Café Vintage Shop")).toBe("cafevintageshop");
  });

  it("derives handle from email local part when given an email address", () => {
    expect(sanitizeHandle("Matthew.Yin@gmail.com")).toBe("matthewyin");
    expect(sanitizeHandle("vintage.drop+test@icloud.com")).toBe("vintagedroptest");
  });

  it("enforces 3–24 char length bounds cleanly", () => {
    expect(sanitizeHandle("")).toBe("seller");
    expect(sanitizeHandle("!!!")).toBe("seller");
    expect(sanitizeHandle("a")).toBe("ashop");
    expect(sanitizeHandle("my")).toBe("myshop");
    const long = sanitizeHandle("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(long.length).toBe(24);
    expect(isValidHandle(long)).toBe(true);
  });

  it("validates handles strictly", () => {
    expect(isValidHandle("matthew")).toBe(true);
    expect(isValidHandle("ab")).toBe(false);
    expect(isValidHandle("Matthew")).toBe(false);
    expect(isValidHandle("matt-shop")).toBe(false);
    expect(isValidHandle("a".repeat(25))).toBe(false);
  });
});

describe("buildMarketplaceAliasEmail & domain resolution", () => {
  it("builds deterministic per-channel managed alias emails", () => {
    expect(buildMarketplaceAliasEmail("Matthew!", "depop")).toBe(
      `matthew.depop@${DEFAULT_ALIAS_DOMAIN}`
    );
    expect(buildMarketplaceAliasEmail("matthew", "therealreal", "mail.custom.shop")).toBe(
      "matthew.therealreal@mail.custom.shop"
    );
  });

  it("sanitizes custom domains and falls back on malformed values", () => {
    expect(defaultAliasDomain("https://Mail.SellOnFlock.com/")).toBe("mail.sellonflock.com");
    expect(defaultAliasDomain("@inbox.flock.io")).toBe("inbox.flock.io");
    expect(defaultAliasDomain("not a domain")).toBe(DEFAULT_ALIAS_DOMAIN);
  });
});

describe("normalizeEmailAddress & extractEmailAddresses", () => {
  it("extracts bare lowercase addresses from display-name and Postmark/Resend formats", () => {
    expect(normalizeEmailAddress("Matthew Depop <Matthew.Depop@Mail.SellOnFlock.com>")).toBe(
      "matthew.depop@mail.sellonflock.com"
    );
    expect(
      extractEmailAddresses([
        "One <a.depop@mail.sellonflock.com>, b.ebay@mail.sellonflock.com",
        { Email: "c.poshmark@mail.sellonflock.com" },
      ])
    ).toEqual([
      "a.depop@mail.sellonflock.com",
      "b.ebay@mail.sellonflock.com",
      "c.poshmark@mail.sellonflock.com",
    ]);
  });
});

describe("generateStrongPassword", () => {
  it("generates strong high-entropy passwords with all character classes", () => {
    const pw = generateStrongPassword(20);
    expect(pw.length).toBe(20);
    expect(/[A-Z]/.test(pw)).toBe(true);
    expect(/[a-z]/.test(pw)).toBe(true);
    expect(/[0-9]/.test(pw)).toBe(true);
    expect(/[!@#$%^&*\-_+=?]/.test(pw)).toBe(true);

    const pw2 = generateStrongPassword(20);
    expect(pw2).not.toBe(pw);
  });

  it("clamps requested length to 12..64", () => {
    expect(generateStrongPassword(4).length).toBe(12);
    expect(generateStrongPassword(100).length).toBe(64);
  });
});

describe("parseMarketplaceEmail", () => {
  it("extracts 6-digit verification codes and classifies as verification", () => {
    const res = parseMarketplaceEmail({
      to: "matthew.depop@mail.sellonflock.com",
      from: "Depop <no-reply@depop.com>",
      subject: "Your Depop verification code",
      text: "Hi Matthew,\n\nYour Depop verification code is 482910. It expires in 10 minutes.",
    });
    expect(res.eventKind).toBe("verification");
    expect(res.extractedCode).toBe("482910");
    expect(res.amountUsd).toBeNull();
    expect(res.channelHint).toBe("depop");
  });

  it("extracts dashed 6-digit codes and subject-first codes", () => {
    const res = parseMarketplaceEmail({
      to: "matthew.poshmark@mail.sellonflock.com",
      from: "Poshmark <support@poshmark.com>",
      subject: "482-910 is your Poshmark confirmation code",
      text: "Enter this code to confirm your account.",
    });
    expect(res.eventKind).toBe("verification");
    expect(res.extractedCode).toBe("482910");
    expect(res.channelHint).toBe("poshmark");
  });

  it("extracts standalone line code from HTML-only verification emails", () => {
    const res = parseMarketplaceEmail({
      to: "matthew.mercari@mail.sellonflock.com",
      from: "Mercari <noreply@mercari.com>",
      subject: "Verify your email address",
      html: "<div><p>Use the one-time passcode below to verify your email:</p><h2>938471</h2><p>Copyright 2026 Mercari</p></div>",
    });
    expect(res.eventKind).toBe("verification");
    expect(res.extractedCode).toBe("938471");
    expect(res.snippet).toContain("938471");
  });

  it("detects sales with dollar amounts without false verification codes", () => {
    const res = parseMarketplaceEmail({
      to: "matthew.ebay@mail.sellonflock.com",
      from: "eBay <ebay@ebay.com>",
      subject: "Congrats! Your item sold for $145.00",
      text: "You made a sale on Vintage Carhartt Detroit Jacket. Ship to San Francisco, CA 94107. Order #88392019.",
    });
    expect(res.eventKind).toBe("sale");
    expect(res.extractedCode).toBeNull();
    expect(res.amountUsd).toBe(145);
    expect(res.channelHint).toBe("ebay");
  });

  it("detects buyer offers with dollar amounts", () => {
    const res = parseMarketplaceEmail({
      to: "matthew.grailed@mail.sellonflock.com",
      from: "Grailed <no-reply@grailed.com>",
      subject: "Buyer sent you an offer of $85",
      text: "A buyer submitted an offer of $85.00 on your Maison Margiela Knit. Respond within 24 hours.",
    });
    expect(res.eventKind).toBe("offer");
    expect(res.extractedCode).toBeNull();
    expect(res.amountUsd).toBe(85);
    expect(res.channelHint).toBe("grailed");
  });

  it("detects buyer messages", () => {
    const res = parseMarketplaceEmail({
      to: "matthew.vinted@mail.sellonflock.com",
      from: "Vinted <no-reply@vinted.com>",
      subject: "New message from alex_vintage",
      text: "alex_vintage sent you a message: What is the pit-to-pit measurement?",
    });
    expect(res.eventKind).toBe("buyer_message");
    expect(res.extractedCode).toBeNull();
    expect(res.amountUsd).toBeNull();
  });

  it("detects eBay Best Offer and StockX/Vestiaire sales accurately", () => {
    const ebayOffer = parseMarketplaceEmail({
      to: "matthew.ebay@mail.sellonflock.com",
      from: "eBay <ebay@ebay.com>",
      subject: "You have a Best Offer of $92.50 on Arc'teryx Beta LT",
      text: "A buyer sent a Best Offer of $92.50. Review and respond within 48 hours.",
    });
    expect(ebayOffer.eventKind).toBe("offer");
    expect(ebayOffer.amountUsd).toBe(92.5);
    expect(ebayOffer.extractedCode).toBeNull();

    const stockxSale = parseMarketplaceEmail({
      to: "matthew.stockx@mail.sellonflock.com",
      from: "StockX <noreply@stockx.com>",
      subject: "Your Ask Sold! Ship by Friday ($240.00)",
      text: "Order confirmed for Nike SB Dunk Low. Ship within 2 business days.",
    });
    expect(stockxSale.eventKind).toBe("sale");
    expect(stockxSale.amountUsd).toBe(240);
    expect(stockxSale.extractedCode).toBeNull();

    const vestiaireSale = parseMarketplaceEmail({
      to: "matthew.vestiaire@mail.sellonflock.com",
      from: "Vestiaire Collective <no-reply@vestiairecollective.com>",
      subject: "Your item has been sold!",
      text: "Congrats! Your Celine Triomphe Bag sold for $1,450.00. Download your shipping label.",
    });
    expect(vestiaireSale.eventKind).toBe("sale");
    expect(vestiaireSale.amountUsd).toBe(1450);
  });

  it("does not misclassify marketing promo sales as item sales or extract years as codes", () => {
    const res = parseMarketplaceEmail({
      to: "matthew.depop@mail.sellonflock.com",
      from: "Depop <hello@depop.com>",
      subject: "20% off our 2026 Spring Flash Sale!",
      text: "Shop vintage finds starting at $25 today only. Sent from 10012 New York.",
    });
    expect(res.eventKind).toBe("other");
    expect(res.extractedCode).toBeNull();
    expect(res.amountUsd).toBeNull();
  });
});
