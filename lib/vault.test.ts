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
  verifyNodeLaunchTicket,
} from "./vault-server";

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
