import { CHANNELS, type Channel } from "./fees";

/**
 * Client-safe Seller Identity, Per-Marketplace Managed Alias Email, and
 * Inbound Marketplace Email Parsing helpers.
 *
 * Zero `node:*` imports so `"use client"` components can import types,
 * handle validation, and alias preview helpers cleanly alongside server
 * actions and webhook routes.
 */

export const DEFAULT_ALIAS_DOMAIN = "mail.sellonflock.com";

export const ALIAS_STATUSES = [
  "provisioned",
  "creating",
  "awaiting_verification",
  "active",
  "paused",
  "disabled",
] as const;

export type MarketplaceAliasStatus = (typeof ALIAS_STATUSES)[number];

export const ALIAS_EVENT_KINDS = [
  "verification",
  "offer",
  "sale",
  "buyer_message",
  "other",
] as const;

export type AliasEmailEventKind = (typeof ALIAS_EVENT_KINDS)[number];

export const MARKETPLACE_SIGNUP_URL: Record<Channel, string> = {
  depop: "https://www.depop.com/signup/",
  poshmark: "https://poshmark.com/signup",
  ebay: "https://signup.ebay.com/pa/crte",
  facebook: "https://www.facebook.com/reg/",
  mercari: "https://www.mercari.com/signup/",
  grailed: "https://www.grailed.com/users/sign_up",
  vinted: "https://www.vinted.com/member/signup/select_type",
  vestiaire: "https://us.vestiairecollective.com/signup/",
  stockx: "https://stockx.com/signup",
  therealreal: "https://www.therealreal.com/users/sign_up",
};

const HANDLE_MIN = 3;
const HANDLE_MAX = 24;
const HANDLE_REGEX = /^[a-z0-9]{3,24}$/;

/** Resolve the alias email domain (defaults to `FLOCK_ALIAS_DOMAIN` or `mail.sellonflock.com`). */
export function defaultAliasDomain(override?: string | null): string {
  const envDomain =
    typeof process !== "undefined" && process.env ? process.env.FLOCK_ALIAS_DOMAIN : undefined;
  const candidate = (override ?? envDomain ?? DEFAULT_ALIAS_DOMAIN)
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^@+/, "")
    .split("/")[0]
    .trim();

  if (
    candidate.length >= 4 &&
    candidate.length <= 253 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(candidate)
  ) {
    return candidate;
  }
  return DEFAULT_ALIAS_DOMAIN;
}

/** True when a handle is strictly lowercase alphanumeric and 3–24 chars. */
export function isValidHandle(handle: string | null | undefined): boolean {
  return typeof handle === "string" && HANDLE_REGEX.test(handle);
}

/**
 * Sanitize arbitrary user input (name, email, handle) into a clean lowercase
 * `a-z0-9` handle between 3 and 24 characters.
 */
export function sanitizeHandle(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  // If passed a full email address ("Matthew.Yin@gmail.com"), derive from local part.
  const localPart = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(trimmed)
    ? trimmed.slice(0, trimmed.indexOf("@"))
    : trimmed;

  const ascii = localPart
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, HANDLE_MAX);

  if (ascii.length >= HANDLE_MIN) {
    return ascii;
  }
  if (ascii.length === 0) {
    return "seller";
  }
  return `${ascii}shop`.slice(0, HANDLE_MAX);
}

/** Build a deterministic per-marketplace managed alias email: `<handle>.<channel>@<domain>`. */
export function buildMarketplaceAliasEmail(
  handle: string,
  channel: Channel,
  domain?: string | null
): string {
  if (!CHANNELS.includes(channel)) {
    throw new Error(`Unsupported marketplace channel: ${String(channel)}`);
  }
  const cleanHandle = sanitizeHandle(handle);
  const cleanDomain = defaultAliasDomain(domain);
  return `${cleanHandle}.${channel}@${cleanDomain}`;
}

/** Extract a single normalized lowercase email address from raw header or plain input. */
export function normalizeEmailAddress(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;

  // Match angle-bracketed form first: "Name <user@domain.com>"
  const bracketed = s.match(/<([^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)>/);
  const candidate = (bracketed ? bracketed[1] : s).trim().toLowerCase();

  if (
    candidate.length > 254 ||
    !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(
      candidate
    )
  ) {
    return null;
  }
  return candidate;
}

/** Extract all unique normalized email addresses from string, comma list, array, or Postmark-style objects. */
export function extractEmailAddresses(raw: unknown): string[] {
  const seen = new Set<string>();
  const add = (val: unknown) => {
    if (typeof val === "string") {
      for (const part of val.split(",")) {
        const email = normalizeEmailAddress(part);
        if (email) seen.add(email);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) add(item);
      return;
    }
    if (val && typeof val === "object") {
      const obj = val as Record<string, unknown>;
      for (const key of ["email", "Email", "address", "Address"]) {
        if (typeof obj[key] === "string") add(obj[key]);
      }
    }
  };
  add(raw);
  return [...seen];
}

const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER = "abcdefghijkmnopqrstuvwxyz";
const DIGITS = "23456789";
const SYMBOLS = "!@#$%^&*-_+=?";
const ALL_CHARS = UPPER + LOWER + DIGITS + SYMBOLS;

function randomIndex(max: number): number {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== "function") {
    throw new Error("Secure Web Crypto CSPRNG is unavailable in this runtime.");
  }
  const limit = Math.floor(0x100000000 / max) * max;
  const buf = new Uint32Array(1);
  while (true) {
    cryptoApi.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % max;
  }
}

/**
 * Cryptographically secure strong password generator (CSPRNG via Web Crypto,
 * zero modulo bias). Always includes uppercase, lowercase, digits, and safe
 * symbols. Only call server-side before encrypting with `encryptToken`.
 */
export function generateStrongPassword(length = 20): string {
  const targetLen = Math.min(64, Math.max(12, Math.floor(length)));
  const chars: string[] = [
    UPPER[randomIndex(UPPER.length)],
    UPPER[randomIndex(UPPER.length)],
    LOWER[randomIndex(LOWER.length)],
    LOWER[randomIndex(LOWER.length)],
    DIGITS[randomIndex(DIGITS.length)],
    DIGITS[randomIndex(DIGITS.length)],
    SYMBOLS[randomIndex(SYMBOLS.length)],
    SYMBOLS[randomIndex(SYMBOLS.length)],
  ];

  while (chars.length < targetLen) {
    chars.push(ALL_CHARS[randomIndex(ALL_CHARS.length)]);
  }

  // CSPRNG Fisher-Yates shuffle
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

export type ParsedMarketplaceEmail = {
  eventKind: AliasEmailEventKind;
  extractedCode: string | null;
  amountUsd: number | null;
  snippet: string;
  channelHint: Channel | null;
};

const FROM_DOMAIN_CHANNELS: Array<[RegExp, Channel]> = [
  [/depop\.com/i, "depop"],
  [/poshmark\.com/i, "poshmark"],
  [/ebay\.(?:com|co\.uk|ca)/i, "ebay"],
  [/(?:facebookmail|facebook|meta)\.com/i, "facebook"],
  [/mercari\.com/i, "mercari"],
  [/grailed\.com/i, "grailed"],
  [/vinted\.(?:com|co\.uk|fr|de)/i, "vinted"],
  [/vestiairecollective\.com/i, "vestiaire"],
  [/stockx\.com/i, "stockx"],
  [/therealreal\.com/i, "therealreal"],
];

function stripHtmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function detectChannelHint(to: string | null, from: string | null): Channel | null {
  if (to) {
    const normalizedTo = normalizeEmailAddress(to);
    if (normalizedTo) {
      const local = normalizedTo.split("@")[0] ?? "";
      const parts = local.split(".");
      const suffix = parts[parts.length - 1] as Channel;
      if (parts.length >= 2 && CHANNELS.includes(suffix)) {
        return suffix;
      }
    }
  }
  if (from) {
    for (const [re, ch] of FROM_DOMAIN_CHANNELS) {
      if (re.test(from)) return ch;
    }
  }
  return null;
}

const VERIFY_INTENT_RE =
  /\b(?:verification|verify(?:\s+your)?|security\s+code|confirmation\s+code|confirm\s+your\s+(?:email|account|login)|one[- ]?time\s+(?:code|passcode|password|pin)|otp\b|passcode|two[- ]?factor|2fa|authentication\s+code|login\s+code|sign[- ]?in\s+code|access\s+code)\b/i;

const EXPLICIT_CODE_PATTERNS: RegExp[] = [
  // "Your verification code is 482910" / "Security code: 482-910" / "OTP #7391"
  /\b(?:verification|security|confirmation|login|sign[- ]?in|auth(?:entication)?|access|one[- ]?time|pass|otp|2fa)\s*(?:code|pin|passcode|number)?(?:\s+is|\s*[:#-]|\s+to\s+\w+)*\s*[:#-]?\s*(\d{4,8}|\d{3}[-\s]\d{3})\b/i,
  // "482910 is your Depop verification code" / "482-910 is your security code"
  /\b(\d{4,8}|\d{3}[-\s]\d{3})\s+is\s+your\s+(?:[\w-]+\s+){0,3}(?:verification|security|confirmation|login|sign[- ]?in|one[- ]?time|otp|pass)?\s*(?:code|pin|passcode)\b/i,
  // "Code: 482910" when explicitly labeled
  /\bcode\s*(?:is|:|#)\s*(\d{4,8}|\d{3}[-\s]\d{3})\b/i,
];

const CONTEXTUAL_CODE_PATTERNS: RegExp[] = [
  // Only used when VERIFY_INTENT_RE matched subject/body
  /\b(?:enter|use|type|input|submit)\s+(?:this\s+|the\s+)?(?:code\s+)?[:#-]?\s*(\d{4,8}|\d{3}[-\s]\d{3})\b/i,
  // Standalone code on its own line in a verification email
  /(?:^|\n)[ \t]*(\d{4,8}|\d{3}[-\s]\d{3})[ \t]*(?:\n|$)/,
];

function cleanCandidateCode(raw: string, strictYearGuard: boolean): string | null {
  const digits = raw.replace(/[\s-]/g, "");
  if (!/^\d{4,8}$/.test(digits)) return null;
  if (strictYearGuard && digits.length === 4) {
    const n = Number(digits);
    if (n >= 1990 && n <= 2035) return null;
  }
  return digits;
}

function extractVerificationCode(subject: string, body: string): {
  code: string | null;
  hasVerifyIntent: boolean;
} {
  const combined = `${subject}\n${body}`;
  const hasVerifyIntent = VERIFY_INTENT_RE.test(combined);

  // Check explicit patterns on subject first, then body.
  for (const text of [subject, body]) {
    for (const re of EXPLICIT_CODE_PATTERNS) {
      const m = text.match(re);
      if (m?.[1]) {
        const cleaned = cleanCandidateCode(m[1], false);
        if (cleaned) return { code: cleaned, hasVerifyIntent: true };
      }
    }
  }

  if (hasVerifyIntent) {
    for (const text of [subject, body]) {
      for (const re of CONTEXTUAL_CODE_PATTERNS) {
        const m = text.match(re);
        if (m?.[1]) {
          const cleaned = cleanCandidateCode(m[1], true);
          if (cleaned) return { code: cleaned, hasVerifyIntent: true };
        }
      }
    }
  }

  return { code: null, hasVerifyIntent };
}

const SALE_RE =
  /\b(?:you\s+made\s+a\s+sale|you\s+(?:just\s+)?sold\b|your\s+(?:item|listing|order|ask)\s+(?:has\s+)?(?:been\s+)?sold|congrat(?:s|ulations)[,!]*\s+[\s\S]{0,60}?\bsold\b|item\s+sold\b|ask\s+sold\b|new\s+sale\b|new\s+order\b|order\s+confirmed|buyer\s+(?:just\s+)?(?:bought|purchased)|payment\s+received\s+for|print\s+your\s+shipping\s+label|shipping\s+label\s+(?:is\s+)?ready|time\s+to\s+ship\s+your\s+sale)\b/i;

const OFFER_RE =
  /\b(?:sent\s+you\s+an?\s+(?:counter)?offer|made\s+an?\s+(?:counter)?offer|new\s+(?:binding\s+|best\s+)?offer\b|best\s+offer\b|counter[- ]?offer\b|offer\s+received|buyer\s+offered|submitted\s+an?\s+offer|you\s+(?:have|received)\s+an?\s+(?:best\s+)?offer|respond\s+to\s+(?:this\s+)?offer)\b/i;

const BUYER_MSG_RE =
  /\b(?:sent\s+you\s+a\s+(?:new\s+)?message|new\s+message\s+from|messaged\s+you|replied\s+to\s+your\s+message|commented\s+on\s+your\s+(?:listing|item)|new\s+comment\s+on|asked\s+a\s+question\s+(?:about|on)|buyer\s+(?:question|inquiry))\b/i;

function extractDollarAmount(subject: string, body: string): number | null {
  for (const text of [subject, body]) {
    const m =
      text.match(/\$\s*([0-9]{1,5}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/) ??
      text.match(/\bUSD\s*([0-9]{1,5}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/i);
    if (m?.[1]) {
      const parsed = Number(m[1].replace(/,/g, ""));
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.round(parsed * 100) / 100;
      }
    }
  }
  return null;
}

/**
 * Classify an inbound marketplace email, extract any 4–8 digit verification
 * code, extract offer/sale USD amount if present, and build a clean snippet.
 */
export function parseMarketplaceEmail(input: {
  to?: string | null;
  from?: string | null;
  subject?: string | null;
  text?: string | null;
  html?: string | null;
}): ParsedMarketplaceEmail {
  const subject = (input.subject ?? "").trim();
  const rawBody = (input.text ?? "").trim() || (input.html ? stripHtmlToText(input.html) : "");
  const normalizedBody = rawBody.replace(/\r\n/g, "\n").trim();
  const combined = `${subject}\n${normalizedBody}`;

  const channelHint = detectChannelHint(input.to ?? null, input.from ?? null);
  const { code: extractedCode, hasVerifyIntent } = extractVerificationCode(subject, normalizedBody);

  let eventKind: AliasEmailEventKind = "other";
  if (extractedCode || hasVerifyIntent) {
    eventKind = "verification";
  } else if (SALE_RE.test(combined)) {
    eventKind = "sale";
  } else if (OFFER_RE.test(combined)) {
    eventKind = "offer";
  } else if (BUYER_MSG_RE.test(combined)) {
    eventKind = "buyer_message";
  }

  const amountUsd =
    eventKind === "sale" || eventKind === "offer"
      ? extractDollarAmount(subject, normalizedBody)
      : null;

  const snippetSource = normalizedBody || subject;
  const collapsed = snippetSource.replace(/\s+/g, " ").trim();
  const snippet = collapsed.length > 240 ? `${collapsed.slice(0, 237).trimEnd()}…` : collapsed;

  return {
    eventKind,
    extractedCode,
    amountUsd,
    snippet,
    channelHint,
  };
}
