/**
 * Pure multi-channel closet importer & inbox sync helpers.
 *
 * Zero Node-only imports so this module is safe across server actions, route
 * handlers, Vitest suites, and `"use client"` components.
 */

import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import { matchListingToItem, slugify } from "@/lib/reconcile";

export const IMPORTABLE_CHANNELS = [
  "depop",
  "ebay",
  "facebook",
  "poshmark",
  "mercari",
  "vinted",
  "grailed",
] as const;

export type ImportableChannel = (typeof IMPORTABLE_CHANNELS)[number];

export type ImportChannelMeta = {
  channel: ImportableChannel;
  label: string;
  usesHandle: boolean;
  handleLabel: string;
  handlePlaceholder: string;
  handleHint: string;
};

export const IMPORT_CHANNEL_META: Record<ImportableChannel, ImportChannelMeta> = {
  depop: {
    channel: "depop",
    label: CHANNEL_LABEL.depop,
    usesHandle: true,
    handleLabel: "Depop username (optional)",
    handlePlaceholder: "yumseller21",
    handleHint: "Leave blank to read your signed-in Selling Hub directly.",
  },
  ebay: {
    channel: "ebay",
    label: CHANNEL_LABEL.ebay,
    usesHandle: true,
    handleLabel: "eBay username (optional)",
    handlePlaceholder: "vintage_archive",
    handleHint: "Leave blank to read your signed-in Seller Hub Active Listings.",
  },
  facebook: {
    channel: "facebook",
    label: CHANNEL_LABEL.facebook,
    usesHandle: false,
    handleLabel: "Facebook Marketplace (signed-in)",
    handlePlaceholder: "optional",
    handleHint: "Reads your signed-in Facebook Marketplace Your Listings page automatically.",
  },
  poshmark: {
    channel: "poshmark",
    label: CHANNEL_LABEL.poshmark,
    usesHandle: true,
    handleLabel: "Poshmark closet handle (optional)",
    handlePlaceholder: "mycloset",
    handleHint: "Leave blank to open your signed-in Poshmark Closet.",
  },
  mercari: {
    channel: "mercari",
    label: CHANNEL_LABEL.mercari,
    usesHandle: false,
    handleLabel: "Mercari profile ID (optional)",
    handlePlaceholder: "optional",
    handleHint: "Reads your signed-in Mercari Selling page automatically.",
  },
  vinted: {
    channel: "vinted",
    label: CHANNEL_LABEL.vinted,
    usesHandle: false,
    handleLabel: "Vinted member ID (optional)",
    handlePlaceholder: "optional",
    handleHint: "Reads your signed-in Vinted wardrobe items automatically.",
  },
  grailed: {
    channel: "grailed",
    label: CHANNEL_LABEL.grailed,
    usesHandle: true,
    handleLabel: "Grailed username (optional)",
    handlePlaceholder: "archive_seller",
    handleHint: "Leave blank to read your signed-in Grailed My Items page.",
  },
};

export function isImportableChannel(value: unknown): value is ImportableChannel {
  return (
    typeof value === "string" &&
    (IMPORTABLE_CHANNELS as readonly string[]).includes(value)
  );
}

/**
 * Normalize an optional marketplace shop handle.
 * Strips leading `@`, whitespace, and surrounding slashes; rejects full URLs or
 * path-traversal tokens so URL builders stay safe.
 */
export function cleanShopHandle(handle?: string | null): string {
  if (typeof handle !== "string") return "";
  let s = handle.trim();
  if (!s) return "";

  // If the seller pasted their own shop URL, extract the handle segment cleanly.
  if (/^https?:\/\//i.test(s)) {
    try {
      const parsed = new URL(s);
      const ssn = parsed.searchParams.get("_ssn");
      if (ssn) {
        s = ssn.trim();
      } else {
        const segs = parsed.pathname.split("/").filter(Boolean);
        // Handle patterns like /closet/<handle>, /usr/<handle>, /u/<handle>, /member/<handle>, /<handle>
        const last = segs[segs.length - 1] ?? "";
        const skip = new Set(["selling", "sellinghub", "active", "closet", "myitems", "items", "listings"]);
        s = skip.has(last.toLowerCase()) ? "" : last;
      }
    } catch {
      return "";
    }
  }

  s = s.replace(/^@+/, "").replace(/^\/+|\/+$/g, "").trim();
  if (!s || s.includes("..") || s.includes("/") || s.includes("\\")) return "";
  return s.slice(0, 80);
}

/**
 * Seller active-listings URL for the cloud browser to read.
 * When `handle` is omitted/empty, opens the authenticated seller dashboard for that channel.
 */
export function buildSellerClosetUrl(
  channel: ImportableChannel,
  handle?: string | null
): string {
  const clean = cleanShopHandle(handle);
  const enc = clean ? encodeURIComponent(clean) : "";

  switch (channel) {
    case "depop":
      return clean
        ? `https://www.depop.com/${enc}/`
        : "https://www.depop.com/sellinghub/selling/";
    case "ebay":
      return clean
        ? `https://www.ebay.com/sch/i.html?_ssn=${enc}`
        : "https://www.ebay.com/sh/lst/active";
    case "facebook":
      return "https://www.facebook.com/marketplace/you/selling";
    case "poshmark":
      return clean
        ? `https://poshmark.com/closet/${enc}`
        : "https://poshmark.com/feed";
    case "mercari":
      return clean
        ? `https://www.mercari.com/u/${enc}/`
        : "https://www.mercari.com/mypage/listings/listing/";
    case "vinted":
      return clean
        ? `https://www.vinted.com/member/${enc}`
        : "https://www.vinted.com/";
    case "grailed":
      return clean
        ? `https://www.grailed.com/${enc}`
        : "https://www.grailed.com/users/myitems";
  }
}

const MARKETPLACE_INBOX_URLS: Partial<Record<Channel, string>> = {
  depop: "https://www.depop.com/messages/",
  ebay: "https://www.ebay.com/cnt/ViewMessage",
  poshmark: "https://poshmark.com/news",
  mercari: "https://www.mercari.com/mypage/",
  vinted: "https://www.vinted.com/inbox",
  grailed: "https://www.grailed.com/users/messages",
  facebook: "https://www.facebook.com/messages/t/",
  vestiaire: "https://us.vestiairecollective.com/my-account/messages/",
};

export function getMarketplaceInboxUrl(channel: ImportableChannel): string;
export function getMarketplaceInboxUrl(channel: Channel): string | null;
export function getMarketplaceInboxUrl(channel: Channel): string | null {
  return MARKETPLACE_INBOX_URLS[channel] ?? null;
}

/**
 * Parse a marketplace price or offer amount without ever stopping at thousands
 * commas (e.g. `"$1,250.00"` -> `1250`, `"US $1,250.50 + shipping"` -> `1250.5`).
 * Zero, negative, non-finite, or unparseable values return `null`.
 */
export function parseMarketplacePrice(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;

  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return Math.round(raw * 100) / 100;
  }

  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Reject explicitly negative prices like "-50", "-$50", "$-50".
  if (/^-\s*(?:[A-Z]{2,3}\s*)?[$€£¥]?\s*\d/i.test(trimmed) || /^[$€£¥]\s*-\s*\d/.test(trimmed)) {
    return null;
  }

  // Prefer comma-grouped thousands first (e.g. 1,250.00 or 1,250,000),
  // then European comma-decimals (e.g. 45,50), then standard numbers (45.50 or 45).
  const match = trimmed.match(
    /(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+,\d{1,2}(?!\d)|\d+(?:\.\d+)?)/
  );
  if (!match) return null;

  const token = match[1];
  const numericStr = /^\d+,\d{1,2}$/.test(token)
    ? token.replace(",", ".")
    : token.replace(/,/g, "");

  const value = Number(numericStr);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 100) / 100;
}

/** Normalize marketplace listing status to Flock's 3-state external status. */
export function normalizeListingStatus(status: unknown): "active" | "sold" | "ended" {
  const s = typeof status === "string" ? status.toLowerCase().trim() : "";
  if (!s) return "active";
  if (/\bsold\b|sold/.test(s)) return "sold";
  if (
    /\b(ended|expired|deleted|removed|inactive|unlisted|archived|closed)\b|not\s+for\s+sale/.test(s)
  ) {
    return "ended";
  }
  return "active";
}

function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function cleanText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.replace(/\s+/g, " ").trim();
  if (!s) return null;
  return s.slice(0, maxLen);
}

/** Deterministic, runtime-independent 64-bit FNV-1a hex digest (browser + Node safe). */
function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

const GENERIC_URL_SEGMENTS = new Set([
  "item",
  "items",
  "itm",
  "listing",
  "listings",
  "product",
  "products",
  "view",
  "detail",
  "details",
  "index",
  "us",
  "shop",
]);

/**
 * Derive a deterministic fallback `external_id` from a listing URL's slug or ID.
 * Returns `null` when the URL is missing, invalid, or has no meaningful slug/ID.
 */
export function deriveExternalIdFromUrl(url: string | null | undefined, channel?: Channel): string | null {
  const safe = sanitizeHttpUrl(url);
  if (!safe) return null;

  try {
    const parsed = new URL(safe);

    // eBay canonical item URLs: /itm/<optional-title>/<digits> or /itm/<digits>
    if (channel === "ebay" || /(^|\.)ebay\./i.test(parsed.hostname)) {
      const itmMatch = parsed.pathname.match(/\/itm\/(?:[^/]+\/)?(\d{6,20})(?:\/|$)/i);
      if (itmMatch) return itmMatch[1];
    }

    const rawSegments = parsed.pathname
      .split("/")
      .map((seg) => {
        try {
          return decodeURIComponent(seg);
        } catch {
          return seg;
        }
      })
      .map((seg) => seg.replace(/\.(s?html?|php)$/i, "").trim())
      .filter(Boolean);

    // Walk from the end to find the first meaningful slug/ID segment.
    for (let i = rawSegments.length - 1; i >= 0; i--) {
      const seg = rawSegments[i];
      if (GENERIC_URL_SEGMENTS.has(seg.toLowerCase())) continue;
      const normalized = seg
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 160);
      if (normalized) return normalized;
    }

    // Fallback to common listing query params (?itemId=..., ?id=..., ?itm=...).
    for (const key of ["itemId", "item_id", "itm", "listingId", "id"]) {
      const val = parsed.searchParams.get(key)?.trim();
      if (val) {
        const normalized = val
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 160);
        if (normalized) return normalized;
      }
    }

    return null;
  } catch {
    return null;
  }
}

const MONTH_NAME_TO_INDEX: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

const MIN_LISTING_MS = Date.UTC(2010, 0, 1);

function clampListingDateMs(ms: number, nowMs: number): string | null {
  if (!Number.isFinite(ms)) return null;
  if (ms < MIN_LISTING_MS) return null;
  // Reject wildly future dates, but clamp minor timezone skew (up to 36h ahead) to now.
  if (ms > nowMs + 36 * 3_600_000) return null;
  return new Date(Math.min(ms, nowMs)).toISOString();
}

function resolveMonthDayMs(monthIdx: number, day: number, nowMs: number): number | null {
  if (monthIdx < 0 || monthIdx > 11 || day < 1 || day > 31) return null;
  const nowDate = new Date(nowMs);
  let year = nowDate.getUTCFullYear();
  let candidate = Date.UTC(year, monthIdx, day, 12, 0, 0);
  // Check month/day didn't overflow (e.g. Feb 31).
  const check = new Date(candidate);
  if (check.getUTCMonth() !== monthIdx || check.getUTCDate() !== day) return null;
  // If that calendar date is more than 1 day ahead of now, it belongs to the previous year.
  if (candidate > nowMs + 86_400_000) {
    year -= 1;
    candidate = Date.UTC(year, monthIdx, day, 12, 0, 0);
  }
  return candidate;
}

/**
 * Parse a marketplace listing creation/start timestamp into ISO-8601.
 * Handles ISO timestamps, epoch seconds/ms, calendar dates (`"Nov 12, 2026"`, `"10/10"`,
 * `"Listed on 10/10"`), and relative phrases (`"3 days ago"`, `"2 weeks ago"`, `"Uploaded 1 month ago"`).
 */
export function parseListingPostedAt(raw: unknown, nowMs = Date.now()): string | null {
  if (raw === null || raw === undefined) return null;

  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 1e11 ? raw : raw > 1e8 ? raw * 1000 : Number.NaN;
    return clampListingDateMs(ms, nowMs);
  }

  if (typeof raw !== "string") return null;
  let s = raw.replace(/\s+/g, " ").trim();
  if (!s) return null;

  // Strip common marketplace labels ("Listed on 10/10", "Uploaded 3 days ago", "Start date: Nov 12, 2026").
  s = s
    .replace(
      /^(?:listed(?:\s+on)?|uploaded(?:\s+on)?|posted(?:\s+on)?|started(?:\s+on)?|start\s+date|created(?:\s+on)?|added(?:\s+on)?)\s*:?\s*/i,
      ""
    )
    .trim();
  if (!s) return null;

  // Pure numeric epoch string.
  if (/^\d{9,13}$/.test(s)) {
    const n = Number(s);
    return parseListingPostedAt(n, nowMs);
  }

  const lower = s.toLowerCase();
  if (/^(?:just\s+now|today|moments?\s+ago)$/.test(lower)) {
    return new Date(nowMs).toISOString();
  }
  if (/^yesterday$/.test(lower)) {
    return new Date(nowMs - 86_400_000).toISOString();
  }
  if (/^over\s+a\s+year\s+ago$/.test(lower)) {
    return new Date(nowMs - 365 * 86_400_000).toISOString();
  }

  // Relative phrases: "3 days ago", "a week ago", "2mo ago", "5h ago", "1 month ago".
  const rel = lower.match(
    /^(?:about\s+|almost\s+|over\s+)?(\d+|a|an)\s*(min(?:ute)?s?|h(?:ou)?rs?|h|days?|d|weeks?|wks?|w|months?|mos?|mo|years?|yrs?|y)\s+ago$/
  );
  if (rel) {
    const qty = rel[1] === "a" || rel[1] === "an" ? 1 : Number(rel[1]);
    if (!Number.isFinite(qty) || qty < 0) return null;
    const unit = rel[2];
    let unitMs = 0;
    if (unit.startsWith("min")) unitMs = 60_000;
    else if (unit === "h" || unit.startsWith("h")) unitMs = 3_600_000;
    else if (unit === "d" || unit.startsWith("day")) unitMs = 86_400_000;
    else if (unit === "w" || unit.startsWith("w")) unitMs = 7 * 86_400_000;
    else if (unit.startsWith("mo")) unitMs = 30 * 86_400_000;
    else if (unit === "y" || unit.startsWith("y")) unitMs = 365 * 86_400_000;
    if (unitMs > 0) {
      return clampListingDateMs(nowMs - qty * unitMs, nowMs);
    }
  }

  // ISO date-only `YYYY-MM-DD` -> normalize to 12:00 UTC so timezone offsets don't shift the day.
  const isoDateOnly = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoDateOnly) {
    const ms = Date.UTC(Number(isoDateOnly[1]), Number(isoDateOnly[2]) - 1, Number(isoDateOnly[3]), 12, 0, 0);
    return clampListingDateMs(ms, nowMs);
  }

  // Numeric M/D or M/D/YY(YY) (e.g. Facebook "10/10" or eBay "11/12/26" / "11/12/2026").
  const slashDate = s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?:\b|$)/);
  if (slashDate) {
    const monthIdx = Number(slashDate[1]) - 1;
    const day = Number(slashDate[2]);
    if (slashDate[3]) {
      const rawYear = Number(slashDate[3]);
      const year = rawYear < 100 ? 2000 + rawYear : rawYear;
      const ms = Date.UTC(year, monthIdx, day, 12, 0, 0);
      const check = new Date(ms);
      if (check.getUTCMonth() === monthIdx && check.getUTCDate() === day) {
        return clampListingDateMs(ms, nowMs);
      }
      return null;
    }
    const ms = resolveMonthDayMs(monthIdx, day, nowMs);
    return ms === null ? null : clampListingDateMs(ms, nowMs);
  }

  // Named month without year: "Nov 12", "Oct 10", "12 Nov".
  const monthDay = s.match(/^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?$/i);
  if (monthDay) {
    const mIdx = MONTH_NAME_TO_INDEX[monthDay[1].toLowerCase()];
    if (mIdx !== undefined) {
      const ms = resolveMonthDayMs(mIdx, Number(monthDay[2]), nowMs);
      return ms === null ? null : clampListingDateMs(ms, nowMs);
    }
  }
  const dayMonth = s.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})\.?$/i);
  if (dayMonth) {
    const mIdx = MONTH_NAME_TO_INDEX[dayMonth[2].toLowerCase()];
    if (mIdx !== undefined) {
      const ms = resolveMonthDayMs(mIdx, Number(dayMonth[1]), nowMs);
      return ms === null ? null : clampListingDateMs(ms, nowMs);
    }
  }

  // Named month with year (optionally with trailing time/tz, e.g. eBay "Nov 12, 2026 09:41:00 PST").
  const monthDayYear = s.match(/^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i);
  if (monthDayYear) {
    const mIdx = MONTH_NAME_TO_INDEX[monthDayYear[1].toLowerCase()];
    if (mIdx !== undefined) {
      const parsedFull = Date.parse(s);
      if (Number.isFinite(parsedFull)) {
        return clampListingDateMs(parsedFull, nowMs);
      }
      const ms = Date.UTC(Number(monthDayYear[3]), mIdx, Number(monthDayYear[2]), 12, 0, 0);
      return clampListingDateMs(ms, nowMs);
    }
  }

  // General ISO-8601 / RFC-2822 fallback (requires a 4-digit year so Date.parse doesn't guess year 2001).
  if (/\b20\d{2}\b/.test(s)) {
    const parsed = Date.parse(s);
    if (Number.isFinite(parsed)) {
      return clampListingDateMs(parsed, nowMs);
    }
  }

  return null;
}

export type RawScrapedListing = {
  external_id?: unknown;
  url?: unknown;
  title?: unknown;
  price?: unknown;
  photo_url?: unknown;
  status?: unknown;
  posted_at?: unknown;
  listed_at?: unknown;
  start_date?: unknown;
  created_at?: unknown;
  raw?: unknown;
};

export type NormalizedImportedListing = {
  external_id: string;
  url: string | null;
  title: string | null;
  price: number | null;
  photo_url: string | null;
  status: "active" | "sold" | "ended";
  posted_at: string | null;
  raw: Record<string, unknown> | null;
};

/**
 * Clean, normalize, and deduplicate scraped marketplace listings.
 *
 * - Parses comma-formatted prices (`"$1,250.00"` -> `1250`) cleanly.
 * - Derives deterministic fallback `external_id` from URL slug (or slugified title
 *   when visual scraping couldn't read a link).
 * - Parses original listing dates (`posted_at`) when provided.
 * - Normalizes status to `active` | `sold` | `ended`.
 * - Drops empty/invalid rows.
 * - Deduplicates by `external_id` (merging missing fields onto the first row so
 *   batch upserts never collide on `(user_id, channel, external_id)`).
 */
export function normalizeImportedListings(
  rawListings: unknown,
  channel: Channel,
  nowMs = Date.now()
): NormalizedImportedListing[] {
  if (!Array.isArray(rawListings)) return [];

  const byId = new Map<string, NormalizedImportedListing>();

  for (const entry of rawListings) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as RawScrapedListing;

    const url = sanitizeHttpUrl(raw.url);
    const title = cleanText(raw.title, 280);
    const photoUrl = sanitizeHttpUrl(raw.photo_url);
    const price = parseMarketplacePrice(raw.price);
    const status = normalizeListingStatus(raw.status);
    const postedAt = parseListingPostedAt(
      raw.posted_at ?? raw.listed_at ?? raw.start_date ?? raw.created_at,
      nowMs
    );

    let externalId: string | null = null;
    if (typeof raw.external_id === "string" && raw.external_id.trim()) {
      externalId = raw.external_id.trim().slice(0, 160);
    } else if (typeof raw.external_id === "number" && Number.isFinite(raw.external_id)) {
      externalId = String(raw.external_id);
    }

    if (!externalId && url) {
      externalId = deriveExternalIdFromUrl(url, channel);
    }
    if (!externalId && title) {
      const titleSlug = slugify(title).slice(0, 100);
      if (titleSlug) {
        externalId = `${channel}-${titleSlug}`;
      }
    }

    // Drop invalid empty rows that have no identity and no usable title/URL.
    if (!externalId) continue;

    const rawRecord =
      raw.raw && typeof raw.raw === "object" && !Array.isArray(raw.raw)
        ? (raw.raw as Record<string, unknown>)
        : (entry as Record<string, unknown>);

    const existing = byId.get(externalId);
    if (existing) {
      if (!existing.url && url) existing.url = url;
      if (!existing.title && title) existing.title = title;
      if (existing.price === null && price !== null) existing.price = price;
      if (!existing.photo_url && photoUrl) existing.photo_url = photoUrl;
      if (existing.status === "active" && status !== "active") existing.status = status;
      if (
        postedAt &&
        (!existing.posted_at || Date.parse(postedAt) < Date.parse(existing.posted_at))
      ) {
        existing.posted_at = postedAt;
      }
      continue;
    }

    byId.set(externalId, {
      external_id: externalId,
      url,
      title,
      price,
      photo_url: photoUrl,
      status,
      posted_at: postedAt,
      raw: rawRecord,
    });
  }

  return [...byId.values()];
}

export type RawSyncedMessage = {
  external_id?: unknown;
  thread_id?: unknown;
  buyer_handle?: unknown;
  sender?: unknown;
  body?: unknown;
  kind?: unknown;
  offer_amount?: unknown;
  item_title?: unknown;
  product_url?: unknown;
  listing_url?: unknown;
  received_at?: unknown;
  raw?: unknown;
};

export type NormalizedSyncedMessage = {
  external_id: string;
  thread_id: string | null;
  buyer_handle: string | null;
  sender: string | null;
  body: string | null;
  kind: "message" | "offer";
  offer_amount: number | null;
  item_title: string | null;
  product_url: string | null;
  received_at: string;
  raw: Record<string, unknown>;
};

function normalizeTimestamp(raw: unknown, fallbackIso: string): string {
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  } else if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    if (Number.isFinite(d.getTime())) return d.toISOString();
  }
  return fallbackIso;
}

/**
 * Clean, normalize, and deduplicate scraped inbox messages & buyer offers from
 * `sync_inbox` pixel-worker tasks.
 *
 * - Parses comma-formatted offer amounts (`"$1,250.00"` -> `1250`).
 * - Forces `kind = "offer"` whenever a positive `offer_amount` is present.
 * - Derives a deterministic fallback `external_id` when the marketplace didn't
 *   expose a message ID, keeping repeated inbox syncs idempotent.
 * - Drops empty/invalid rows and deduplicates by `external_id`.
 */
export function normalizeSyncedMessages(
  rawMessages: unknown,
  channel: Channel,
  nowIso: string = new Date().toISOString()
): NormalizedSyncedMessage[] {
  if (!Array.isArray(rawMessages)) return [];

  const byId = new Map<string, NormalizedSyncedMessage>();

  for (const entry of rawMessages) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as RawSyncedMessage;

    const threadId = cleanText(raw.thread_id, 160);
    const buyerHandle = cleanText(raw.buyer_handle, 120) ?? cleanText(raw.sender, 120);
    const sender = cleanText(raw.sender, 120) ?? buyerHandle;
    const body = cleanText(raw.body, 4000);
    const itemTitle = cleanText(raw.item_title, 280);
    const productUrl = sanitizeHttpUrl(raw.product_url) ?? sanitizeHttpUrl(raw.listing_url);
    let offerAmount = parseMarketplacePrice(raw.offer_amount);
    if (offerAmount === null && body) {
      const offerPhrase = body.match(
        /(?:would\s+you\s+(?:take|accept|sell\s+(?:this|it)\s+for)|can\s+you\s+do|will\s+you\s+take|offer(?:ing)?\s+(?:you\s+)?)\s*\$\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/i
      );
      if (offerPhrase) {
        offerAmount = parseMarketplacePrice(offerPhrase[1]);
      }
    }
    const rawKind = typeof raw.kind === "string" ? raw.kind.toLowerCase().trim() : "";
    const kind: "message" | "offer" =
      offerAmount !== null || rawKind === "offer" ? "offer" : "message";

    let externalId: string | null = null;
    if (typeof raw.external_id === "string" && raw.external_id.trim()) {
      externalId = raw.external_id.trim().slice(0, 160);
    } else if (typeof raw.external_id === "number" && Number.isFinite(raw.external_id)) {
      externalId = String(raw.external_id);
    }

    // Never reuse a thread_id as a message's external_id! Marketplaces like
    // Facebook Messenger expose one thread URL per conversation, so copying
    // thread_id into external_id causes follow-up buyer messages in the same
    // thread to overwrite the first message row and inherit its old responded_at.
    if (externalId && threadId) {
      const extLow = externalId.toLowerCase().replace(/\/+$/, "");
      const threadLow = threadId.toLowerCase().replace(/\/+$/, "");
      if (extLow === threadLow || extLow.endsWith(`/${threadLow}`)) {
        externalId = null;
      }
    }

    // Must have at least an explicit ID, message body, or offer amount.
    if (!externalId && !body && offerAmount === null) continue;

    if (!externalId) {
      const fingerprint = [
        channel,
        threadId ?? "",
        (buyerHandle ?? "").toLowerCase(),
        kind,
        offerAmount !== null ? offerAmount.toFixed(2) : "",
        (itemTitle ?? "").toLowerCase(),
        (body ?? "").toLowerCase(),
      ].join("|");
      externalId = `${channel}-msg-${fnv1aHex(fingerprint)}`;
    }

    const receivedAt = normalizeTimestamp(raw.received_at, nowIso);
    const rawObj: Record<string, unknown> = {
      ...(raw.raw && typeof raw.raw === "object" && !Array.isArray(raw.raw)
        ? (raw.raw as Record<string, unknown>)
        : (entry as Record<string, unknown>)),
      ...(itemTitle ? { item_title: itemTitle } : {}),
    };

    if (byId.has(externalId)) continue;

    byId.set(externalId, {
      external_id: externalId,
      thread_id: threadId,
      buyer_handle: buyerHandle,
      sender,
      body,
      kind,
      offer_amount: offerAmount,
      item_title: itemTitle,
      product_url: productUrl,
      received_at: receivedAt,
      raw: rawObj,
    });
  }

  return [...byId.values()];
}

const MATCH_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "the",
  "for",
  "with",
  "w",
  "in",
  "of",
  "on",
  "to",
  "by",
  "or",
  "at",
  "good",
  "great",
  "excellent",
  "mint",
  "fair",
  "condition",
  "used",
  "preowned",
  "pre",
  "owned",
  "new",
  "tag",
  "tags",
  "bnwt",
  "nwt",
  "nwot",
  "nib",
  "brand",
  "authentic",
  "genuine",
  "original",
  "rare",
  "vintage",
  "free",
  "ship",
  "shipping",
  "fast",
  "size",
  "sz",
  "men",
  "mens",
  "women",
  "womens",
  "unisex",
  "item",
  "listing",
]);

function normalizeTitleTokens(text: string): string[] {
  const expanded = text.replace(/\b(eu|us|uk|it|fr|jp)(\d{1,3})\b/gi, "$1 $2");
  const parts = slugify(expanded).split("-").filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    if (p.length < 2 && !/^\d$/.test(p)) continue;
    if (MATCH_STOP_WORDS.has(p)) continue;
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

export type CrossPlatformCandidateItem = {
  id: string;
  title: string;
  brand: string | null;
  listPrice?: number | null;
  /** Live/draft marketplace listing titles already attached to this item. */
  listingTitles?: string[];
};

/**
 * High-precision cross-platform duplicate matcher for multi-marketplace closet sync.
 *
 * Merges the same real-world item listed with slightly different marketplace titles
 * (e.g. eBay `"CurrentBody Skin Radio Frequency Device Chrome Silver w/ Gel Good"`
 * vs Facebook `"CurrentBody Skin Radio Frequency Device - Chrome Silver"`) onto a
 * single Closet row, while refusing to merge distinct items from the same brand
 * (e.g. RF Device vs LED Face Mask).
 */
export function findCrossPlatformMatch(
  candidate: {
    external_id?: string | null;
    title?: string | null;
    price?: number | null;
  },
  items: CrossPlatformCandidateItem[]
): { itemId: string | null; reason: string } {
  if (items.length === 0) return { itemId: null, reason: "No existing items." };

  const matchable = items.map((it) => ({ id: it.id, title: it.title, brand: it.brand }));

  // 1. Strict slug/title match first (checks item titles and existing listing titles).
  if (candidate.external_id) {
    const byId = matchListingToItem(candidate.external_id, matchable);
    if (byId.itemId) return { itemId: byId.itemId, reason: byId.reason };
  }

  const rawTitle = (candidate.title ?? "").trim();
  if (!rawTitle) return { itemId: null, reason: "No title to match." };

  const strict = matchListingToItem(rawTitle, matchable);
  if (strict.itemId) return { itemId: strict.itemId, reason: strict.reason };

  // Also check exact slugified equality against any attached marketplace listing title.
  const candSlug = slugify(rawTitle);
  if (candSlug.length >= 6) {
    const exactListingHits = items.filter((it) =>
      (it.listingTitles ?? []).some((lt) => {
        const s = slugify(lt);
        return s.length >= 6 && (s === candSlug || s.includes(candSlug) || candSlug.includes(s));
      })
    );
    if (exactListingHits.length === 1) {
      return {
        itemId: exactListingHits[0].id,
        reason: "Matches an attached listing title on another marketplace.",
      };
    }
  }

  // 2. High-precision token overlap across item title + attached listing titles.
  const candTokens = normalizeTitleTokens(rawTitle);
  if (candTokens.length < 3) {
    return { itemId: null, reason: "Too few distinctive title tokens for cross-platform merge." };
  }
  const candSet = new Set(candTokens);

  const scored: Array<{ itemId: string; score: number; overlap: number; jaccard: number }> = [];

  for (const it of items) {
    // Reject obvious price mismatches (e.g. $15 accessory vs $150 device).
    if (
      candidate.price &&
      candidate.price > 0 &&
      it.listPrice &&
      it.listPrice > 0
    ) {
      const ratio = Math.max(candidate.price, it.listPrice) / Math.min(candidate.price, it.listPrice);
      if (ratio > 2.5) continue;
    }

    const titlesToCheck = [it.title, ...(it.listingTitles ?? [])].filter(Boolean);
    let bestItemScore = 0;
    let bestOverlap = 0;
    let bestJaccard = 0;

    for (const t of titlesToCheck) {
      const targetTokens = normalizeTitleTokens(t);
      if (targetTokens.length < 3) continue;

      let shared = 0;
      for (const tok of targetTokens) {
        if (candSet.has(tok)) shared += 1;
      }
      if (shared < 3) continue;

      const minLen = Math.min(candTokens.length, targetTokens.length);
      const unionLen = candTokens.length + targetTokens.length - shared;
      const overlap = shared / minLen;
      const jaccard = shared / unionLen;

      if (overlap >= 0.72 || jaccard >= 0.58) {
        const score = overlap * 0.6 + jaccard * 0.4;
        if (score > bestItemScore) {
          bestItemScore = score;
          bestOverlap = overlap;
          bestJaccard = jaccard;
        }
      }
    }

    if (bestItemScore > 0) {
      scored.push({
        itemId: it.id,
        score: bestItemScore,
        overlap: bestOverlap,
        jaccard: bestJaccard,
      });
    }
  }

  if (scored.length === 0) {
    return { itemId: null, reason: "No cross-platform title match." };
  }

  scored.sort((a, b) => b.score - a.score);
  if (scored.length > 1 && scored[0].score - scored[1].score < 0.15) {
    return {
      itemId: null,
      reason: "Multiple Closet items look similarly close — keeping separate rather than guessing.",
    };
  }

  return {
    itemId: scored[0].itemId,
    reason: `Cross-platform title match (${Math.round(scored[0].overlap * 100)}% overlap).`,
  };
}
