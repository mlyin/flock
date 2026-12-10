import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Server-only Vault cryptography:
 *   - RFC 6238 SHA-1 TOTP 6-digit code generation
 *   - Short-lived HMAC-SHA256 signed launch tickets for passwordless cloud-browser access
 *
 * Never import from `"use client"` components.
 */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(base32: string): Buffer {
  const cleaned = base32.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];

  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error("Invalid Base32 character in TOTP secret.");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Generate a standard 6-digit RFC 6238 SHA-1 TOTP code (30s period). */
export function generateTotpCode(base32Secret: string, nowMs = Date.now(), periodSec = 30): string {
  const key = decodeBase32(base32Secret);
  const counter = Math.floor(nowMs / 1000 / periodSec);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);

  const digest = createHmac("sha1", key).update(buf).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);

  return String(binary % 1_000_000).padStart(6, "0");
}

/**
 * Mint a short-lived HMAC-SHA256 launch ticket so a signed-in seller can open
 * `https://nodes.sellonflock.com/n/<slug>/` without hitting a raw HTTP Basic Auth popup.
 */
export function signNodeLaunchTicket(input: {
  slug: string;
  userId: string;
  secret: string;
  ttlSeconds?: number;
  nowSec?: number;
}): string {
  const now = input.nowSec ?? Math.floor(Date.now() / 1000);
  const exp = now + (input.ttlSeconds ?? 600);
  const payload = Buffer.from(
    JSON.stringify({ s: input.slug, u: input.userId, e: exp }),
    "utf8"
  ).toString("base64url");
  const sig = createHmac("sha256", input.secret).update(payload, "utf8").digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyNodeLaunchTicket(
  ticket: string | null | undefined,
  expectedSlug: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000)
): { valid: true; slug: string; userId: string; exp: number } | { valid: false; reason: string } {
  const raw = (ticket ?? "").trim();
  if (!raw || !secret) return { valid: false, reason: "missing ticket or secret" };

  const dot = raw.indexOf(".");
  if (dot <= 0) return { valid: false, reason: "malformed ticket" };
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);

  const expectedSig = createHmac("sha256", secret).update(payload, "utf8").digest("base64url");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, reason: "bad signature" };
  }

  let parsed: { s?: string; u?: string; e?: number };
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      s?: string;
      u?: string;
      e?: number;
    };
  } catch {
    return { valid: false, reason: "bad payload" };
  }

  if (!parsed.s || !parsed.u || typeof parsed.e !== "number") {
    return { valid: false, reason: "incomplete payload" };
  }
  if (parsed.s !== expectedSlug) {
    return { valid: false, reason: "slug mismatch" };
  }
  if (parsed.e < nowSec) {
    return { valid: false, reason: "expired" };
  }

  return { valid: true, slug: parsed.s, userId: parsed.u, exp: parsed.e };
}

/** Derive the HMAC signing secret for node launch tickets from server-only env vars. */
export function nodeTicketSigningSecret(): string | null {
  const s = (
    process.env.NODE_TICKET_SECRET ??
    process.env.NODE_PROVISION_SECRET ??
    process.env.CHANNEL_TOKEN_KEY ??
    ""
  ).trim();
  return s || null;
}

/**
 * Mint a short-lived HMAC-SHA256 web sign-in ticket for iMessage / SMS links.
 *
 * Unlike a raw Supabase `token_hash` URL, a GET to `/auth/go?t=<ticket>` does
 * NOT consume the login — so Apple iMessage rich link previews can't burn the
 * link before the seller taps it. The real browser POSTs the ticket to exchange
 * it for a fresh Supabase session cookie.
 */
export function signWebLoginTicket(input: {
  userId: string;
  next?: string;
  secret: string;
  ttlSeconds?: number;
  nowSec?: number;
}): string {
  const now = input.nowSec ?? Math.floor(Date.now() / 1000);
  const exp = now + (input.ttlSeconds ?? 900);
  const rawNext = input.next ?? "/";
  const safeNext = rawNext.startsWith("/") && !rawNext.startsWith("//") ? rawNext : "/";
  const payload = Buffer.from(
    JSON.stringify({ k: "web", u: input.userId, n: safeNext, e: exp }),
    "utf8"
  ).toString("base64url");
  const sig = createHmac("sha256", input.secret).update(payload, "utf8").digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyWebLoginTicket(
  ticket: string | null | undefined,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000)
): { valid: true; userId: string; next: string; exp: number } | { valid: false; reason: string } {
  const raw = (ticket ?? "").trim();
  if (!raw || !secret) return { valid: false, reason: "missing ticket or secret" };

  const dot = raw.indexOf(".");
  if (dot <= 0) return { valid: false, reason: "malformed ticket" };
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);

  const expectedSig = createHmac("sha256", secret).update(payload, "utf8").digest("base64url");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, reason: "bad signature" };
  }

  let parsed: { k?: string; u?: string; n?: string; e?: number };
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      k?: string;
      u?: string;
      n?: string;
      e?: number;
    };
  } catch {
    return { valid: false, reason: "bad payload" };
  }

  if (parsed.k !== "web" || !parsed.u || typeof parsed.e !== "number") {
    return { valid: false, reason: "incomplete payload" };
  }
  if (parsed.e < nowSec) {
    return { valid: false, reason: "expired" };
  }
  const safeNext =
    typeof parsed.n === "string" && parsed.n.startsWith("/") && !parsed.n.startsWith("//")
      ? parsed.n
      : "/";

  return { valid: true, userId: parsed.u, next: safeNext, exp: parsed.e };
}
