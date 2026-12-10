import type { Channel } from "./fees";

/**
 * Client-safe Marketplace Vault types, channel list, login URLs, and display
 * helpers. Server-only crypto (TOTP + HMAC node tickets) lives in `lib/vault-server.ts`.
 */

export type VaultSessionStatus = "saved" | "signing_in" | "connected" | "needs_2fa" | "failed";

export const VAULT_CHANNELS: Channel[] = [
  "depop",
  "poshmark",
  "ebay",
  "facebook",
  "mercari",
  "grailed",
  "vinted",
  "vestiaire",
  "stockx",
];

export const MARKETPLACE_LOGIN_URL: Record<Channel, string> = {
  depop: "https://www.depop.com/login/",
  poshmark: "https://poshmark.com/login",
  ebay: "https://signin.ebay.com/ws/eBayISAPI.dll?SignIn",
  facebook: "https://www.facebook.com/login/",
  mercari: "https://www.mercari.com/login/",
  grailed: "https://www.grailed.com/users/sign_in",
  vinted: "https://www.vinted.com/member/signup/select_type?ref_url=%2F",
  vestiaire: "https://us.vestiairecollective.com/login/",
  stockx: "https://stockx.com/login",
  therealreal: "https://www.therealreal.com/users/sign_in",
};

/** Mask an email or username for calm UI display (never exposes full address unnecessarily). */
export function maskLoginIdentifier(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  const at = s.indexOf("@");
  if (at > 0) {
    const local = s.slice(0, at);
    const domain = s.slice(at + 1);
    const shown = local.length <= 2 ? local[0] : local.slice(0, 2);
    return `${shown}•••@${domain}`;
  }
  if (s.length <= 3) return `${s[0]}••`;
  return `${s.slice(0, 2)}•••${s.slice(-1)}`;
}

/**
 * Accept either a raw Base32 TOTP secret (spaces/dashes allowed) or an
 * `otpauth://totp/...secret=XXXX` URI and return the clean uppercase Base32 secret.
 */
export function parseTotpSecret(raw: string | null | undefined): string | null {
  const input = (raw ?? "").trim();
  if (!input) return null;

  let candidate = input;
  if (/^otpauth:\/\//i.test(input)) {
    try {
      const parsed = new URL(input);
      candidate = parsed.searchParams.get("secret") ?? "";
    } catch {
      return null;
    }
  }

  const cleaned = candidate.toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
  if (cleaned.length < 16 || !/^[A-Z2-7]+$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/** Extract node slug from a Caddy forwarded path like `/n/house/` or `/n/n1a2b3c4/websockify`. */
export function extractNodeSlugFromPath(path: string | null | undefined): string | null {
  const m = (path ?? "").match(/^\/n\/([a-z0-9]{4,32})(?:\/|$)/);
  return m ? m[1] : null;
}
