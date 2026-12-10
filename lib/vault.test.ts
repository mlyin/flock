import { describe, expect, it } from "vitest";
import {
  extractNodeSlugFromPath,
  extractOnboardingChannels,
  formatMarketplaceNames,
  maskLoginIdentifier,
  parseTotpSecret,
  VAULT_CHANNELS,
} from "./vault";
import {
  generateTotpCode,
  signNodeLaunchTicket,
  signWebLoginTicket,
  verifyNodeLaunchTicket,
  verifyWebLoginTicket,
} from "./vault-server";
import {
  generateSixDigitCode,
  hashPhoneAuthCode,
  maskPhoneDisplay,
  verifyPhoneAuthCodeHash,
} from "./phone-auth";

describe("maskLoginIdentifier", () => {
  it("masks email addresses while keeping domain readable", () => {
    expect(maskLoginIdentifier("matthew@gmail.com")).toBe("ma•••@gmail.com");
    expect(maskLoginIdentifier("a@b.co")).toBe("a•••@b.co");
  });

  it("masks plain handles", () => {
    expect(maskLoginIdentifier("flockshop")).toBe("fl•••p");
    expect(maskLoginIdentifier("ab")).toBe("a••");
  });
});

describe("TOTP parsing & RFC 6238 generation", () => {
  it("parses raw base32 secrets and otpauth URIs", () => {
    expect(parseTotpSecret("jbsw y3dp-ehpk 3pxp")).toBe("JBSWY3DPEHPK3PXP");
    expect(
      parseTotpSecret("otpauth://totp/Depop:matthew@gmail.com?secret=JBSWY3DPEHPK3PXP&issuer=Depop")
    ).toBe("JBSWY3DPEHPK3PXP");
    expect(parseTotpSecret("too-short")).toBeNull();
    expect(parseTotpSecret("")).toBeNull();
  });

  it("matches official RFC 6238 SHA-1 test vectors", () => {
    // RFC 6238 ASCII secret "12345678901234567890" -> Base32 "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    // At t = 59s, RFC 6238 8-digit SHA-1 value is 94287082 -> last 6 digits: 287082
    expect(generateTotpCode(secret, 59_000)).toBe("287082");
    // At t = 1111111109s, 8-digit value is 07081804 -> last 6 digits: 081804
    expect(generateTotpCode(secret, 1_111_111_109_000)).toBe("081804");
  });
});

describe("signed node launch tickets", () => {
  const secret = "test-provision-secret-32-chars-minimum";

  it("verifies a fresh ticket for the matching slug", () => {
    const ticket = signNodeLaunchTicket({
      slug: "house",
      userId: "user-123",
      secret,
      ttlSeconds: 300,
      nowSec: 1_700_000_000,
    });
    const res = verifyNodeLaunchTicket(ticket, "house", secret, 1_700_000_100);
    expect(res).toEqual({
      valid: true,
      slug: "house",
      userId: "user-123",
      exp: 1_700_000_300,
    });
  });

  it("rejects wrong slug, tampered signature, and expired tickets", () => {
    const ticket = signNodeLaunchTicket({
      slug: "house",
      userId: "user-123",
      secret,
      ttlSeconds: 60,
      nowSec: 1_700_000_000,
    });
    expect(verifyNodeLaunchTicket(ticket, "other1", secret, 1_700_000_010).valid).toBe(false);
    expect(verifyNodeLaunchTicket(`${ticket}x`, "house", secret, 1_700_000_010).valid).toBe(false);
    expect(verifyNodeLaunchTicket(ticket, "house", secret, 1_700_000_100).valid).toBe(false);
  });

  it("extracts valid node slugs from forwarded Caddy paths", () => {
    expect(extractNodeSlugFromPath("/n/house/")).toBe("house");
    expect(extractNodeSlugFromPath("/n/n1a2b3c4/websockify?token=1")).toBe("n1a2b3c4");
    expect(extractNodeSlugFromPath("/provision")).toBeNull();
    expect(extractNodeSlugFromPath("/n/bad-slug/")).toBeNull();
  });
});

describe("conversational onboarding channel extraction", () => {
  it("extracts natural marketplace lists including The RealReal", () => {
    expect(VAULT_CHANNELS).toContain("therealreal");
    expect(extractOnboardingChannels("depop, therealreal, mercari and vinted")).toEqual([
      "depop",
      "mercari",
      "vinted",
      "therealreal",
    ]);
    expect(extractOnboardingChannels("the real real + poshmark + fb")).toEqual([
      "poshmark",
      "facebook",
      "therealreal",
    ]);
    expect(extractOnboardingChannels("hey")).toEqual([]);
  });

  it("formats readable marketplace names", () => {
    expect(formatMarketplaceNames(["depop", "mercari", "therealreal"])).toBe(
      "Depop, Mercari and The RealReal"
    );
  });
});

describe("preview-proof web login tickets and SMS OTP hashing", () => {
  const secret = "test-web-login-secret-32-chars-min";

  it("signs and verifies a web login ticket with safe relative next path", () => {
    const ticket = signWebLoginTicket({
      userId: "user-abc",
      next: "/vault?connect=depop",
      secret,
      ttlSeconds: 900,
      nowSec: 1_700_000_000,
    });
    expect(verifyWebLoginTicket(ticket, secret, 1_700_000_100)).toEqual({
      valid: true,
      userId: "user-abc",
      next: "/vault?connect=depop",
      exp: 1_700_000_900,
    });
    expect(verifyWebLoginTicket(ticket, secret, 1_700_001_000).valid).toBe(false);
    expect(verifyWebLoginTicket(`${ticket}a`, secret, 1_700_000_100).valid).toBe(false);
  });

  it("rejects open-redirect next paths on web login tickets", () => {
    const ticket = signWebLoginTicket({
      userId: "user-abc",
      next: "https://evil.example/phish",
      secret,
      nowSec: 1_700_000_000,
    });
    const res = verifyWebLoginTicket(ticket, secret, 1_700_000_010);
    expect(res.valid).toBe(true);
    if (res.valid) expect(res.next).toBe("/");
  });

  it("generates and verifies 6-digit SMS auth codes bound to phone number", () => {
    const code = generateSixDigitCode();
    expect(code).toMatch(/^\d{6}$/);
    const hash = hashPhoneAuthCode("+16015948002", code, secret);
    expect(verifyPhoneAuthCodeHash("+16015948002", code, hash, secret)).toBe(true);
    expect(verifyPhoneAuthCodeHash("+16015948002", "000000", hash, secret)).toBe(false);
    expect(verifyPhoneAuthCodeHash("+19995551234", code, hash, secret)).toBe(false);
    expect(maskPhoneDisplay("+16015948002")).toBe("•••-•••-8002");
  });
});
