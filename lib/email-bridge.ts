import { CHANNEL_LABEL, type Channel } from "./fees";
import type { AliasEmailEventKind } from "./identity";

/**
 * Pure, deterministic helpers bridging inbound marketplace alias emails
 * (`/api/inbound/email`) to Flock's cross-channel Auto-Delist and 10-Channel
 * Inbox Sync pipelines.
 *
 * Design boundary:
 *   - NEVER guess on a sale match. A wrong auto-delist takes down a live
 *     garment that did not sell. Every match must be unambiguous: either a
 *     unique exact SKU match or a high-confidence title match that no sibling
 *     live listing on the same channel shares.
 *   - Only queue pixel-worker `delist` tasks for sibling live listings that
 *     carry an actionable `http(s)` URL (matching `worker.mjs`
 *     `task.kind === 'delist' && task.payload?.url`) and have no already-open
 *     `queued`/`running` delist task.
 *   - Deduplicate `sync_inbox` node tasks per `(user_id, channel)`.
 */

export type LiveChannelListing = {
  id: string;
  item_id: string;
  title?: string | null;
  item_title?: string | null;
  brand?: string | null;
  sku?: string | null;
  price?: number | string | null;
  url?: string | null;
};

export type SaleEmailMatchInput = {
  subject: string;
  snippet?: string | null;
  amountUsd?: number | null;
};

export type SaleEmailMatchConfidence =
  | "sku"
  | "exact_title"
  | "title_tokens"
  | "title_and_price";

export type SaleEmailMatchResult =
  | {
      matched: true;
      listing: LiveChannelListing;
      confidence: SaleEmailMatchConfidence;
      reason: string;
    }
  | {
      matched: false;
      reason: "none" | "ambiguous";
      candidates?: LiveChannelListing[];
      detail?: string;
    };

const STOP_WORDS = new Set([
  // Common English function words
  "the",
  "and",
  "for",
  "with",
  "from",
  "this",
  "that",
  "your",
  "you",
  "our",
  "are",
  "was",
  "were",
  "has",
  "have",
  "had",
  "been",
  "will",
  "just",
  "now",
  "on",
  "in",
  "of",
  "to",
  "by",
  "at",
  "is",
  "it",
  "as",
  "or",
  "an",
  "be",
  // Marketplace sale-email boilerplate & non-identifying words
  "item",
  "items",
  "listing",
  "listings",
  "order",
  "orders",
  "sale",
  "sold",
  "buyer",
  "seller",
  "congrats",
  "congratulations",
  "shipping",
  "label",
  "ship",
  "paid",
  "payment",
  "confirmed",
  "purchase",
  "purchased",
  "bought",
  "made",
  "print",
  "please",
  "thank",
  "thanks",
  "usd",
  "size",
]);

/** Normalize text to lowercase ASCII alphanumeric tokens separated by single spaces. */
export function normalizeMatchText(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokenizeAll(normalized: string): string[] {
  return normalized ? normalized.split(" ").filter(Boolean) : [];
}

function tokenizeMeaningful(normalized: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of tokenizeAll(normalized)) {
    if (token.length < 2) continue;
    if (STOP_WORDS.has(token)) continue;
    if (!seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

function containsNormalizedPhrase(normalizedHaystack: string, normalizedNeedle: string): boolean {
  if (!normalizedHaystack || !normalizedNeedle) return false;
  return ` ${normalizedHaystack} `.includes(` ${normalizedNeedle} `);
}

function parsePositiveNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Check whether an email sale amount plausibly corroborates a listing's ask
 * price (within $1 or 15% — covering typical 10% offers and tax/shipping).
 */
export function pricesCorroborate(
  amountUsd: number | null | undefined,
  listingPrice: number | string | null | undefined
): boolean {
  const sale = parsePositiveNumber(amountUsd);
  const ask = parsePositiveNumber(listingPrice);
  if (sale === null || ask === null) return false;
  const tolerance = Math.max(1, ask * 0.15);
  return Math.abs(sale - ask) <= tolerance;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Only treat a SKU as matchable when it carries real identifier signal:
 *   - at least 4 characters
 *   - contains at least one digit (avoids plain words like "JACKET")
 *   - if purely numeric, at least 5 digits (avoids years like 2026 and prices like 120)
 */
function normalizeMatchableSku(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length < 4) return null;
  if (!/\d/.test(trimmed)) return null;
  if (/^\d+$/.test(trimmed) && trimmed.length < 5) return null;
  return trimmed;
}

function containsExactSku(rawEmailText: string, sku: string): boolean {
  const isPureDigits = /^\d+$/.test(sku);
  const escaped = escapeRegex(sku);
  const before = isPureDigits ? "(?:^|[^a-z0-9$.])" : "(?:^|[^a-z0-9$])";
  const after = isPureDigits ? "(?:[^a-z0-9.]|$)" : "(?:[^a-z0-9]|$)";
  return new RegExp(`${before}${escaped}${after}`, "i").test(rawEmailText);
}

type TitleTier = "exact_title" | "title_tokens" | "title_and_price";

const TIER_RANK: Record<TitleTier, number> = {
  exact_title: 3,
  title_tokens: 2,
  title_and_price: 1,
};

type EvaluatedListing = {
  listing: LiveChannelListing;
  allTitleTokens: Set<string>;
  bestMatch: {
    tier: TitleTier;
    matchedMeaningfulCount: number;
    overlapRatio: number;
    matchedAllTokens: string[];
    matchedTitle: string;
  } | null;
};

function candidateTitleStrings(listing: LiveChannelListing): string[] {
  const raw: string[] = [];
  const primary = listing.title?.trim() || listing.item_title?.trim() || "";
  if (listing.title?.trim()) raw.push(listing.title.trim());
  if (listing.item_title?.trim()) raw.push(listing.item_title.trim());

  const brand = listing.brand?.trim() || "";
  if (brand && primary) {
    const normBrand = normalizeMatchText(brand);
    const normPrimary = normalizeMatchText(primary);
    if (normBrand && !containsNormalizedPhrase(normPrimary, normBrand)) {
      raw.push(`${brand} ${primary}`);
    }
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of raw) {
    const norm = normalizeMatchText(s);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(s);
    }
  }
  return out;
}

function evaluateListingTitle(
  listing: LiveChannelListing,
  normalizedEmail: string,
  emailTokenSet: Set<string>,
  amountUsd: number | null | undefined
): EvaluatedListing {
  const candidates = candidateTitleStrings(listing);
  const allTitleTokens = new Set<string>();
  const priceOk = pricesCorroborate(amountUsd, listing.price);

  let bestMatch: EvaluatedListing["bestMatch"] = null;

  for (const rawTitle of candidates) {
    const normTitle = normalizeMatchText(rawTitle);
    const allTokens = tokenizeAll(normTitle);
    for (const t of allTokens) allTitleTokens.add(t);

    const meaningful = tokenizeMeaningful(normTitle);
    const compactLen = normTitle.replace(/\s+/g, "").length;
    if (meaningful.length < 2 || compactLen < 6) continue;

    const matchedMeaningful = meaningful.filter((t) => emailTokenSet.has(t));
    if (matchedMeaningful.length < 2) continue;

    const overlapRatio = matchedMeaningful.length / meaningful.length;
    const matchedAllTokens = [...new Set(allTokens.filter((t) => emailTokenSet.has(t)))];

    const isExactPhrase = containsNormalizedPhrase(normalizedEmail, normTitle);
    const isFullTokenMatch =
      meaningful.length >= 3 &&
      matchedMeaningful.length === meaningful.length &&
      allTokens.every((t) => STOP_WORDS.has(t) || emailTokenSet.has(t));

    let tier: TitleTier | null = null;
    if (isExactPhrase || isFullTokenMatch) {
      tier = "exact_title";
    } else if (matchedMeaningful.length >= 3 && overlapRatio >= 0.7) {
      tier = "title_tokens";
    } else if (
      priceOk &&
      ((matchedMeaningful.length >= 3 && overlapRatio >= 0.5) ||
        (meaningful.length === 2 && matchedMeaningful.length === 2))
    ) {
      tier = "title_and_price";
    }

    if (!tier) continue;

    if (
      !bestMatch ||
      TIER_RANK[tier] > TIER_RANK[bestMatch.tier] ||
      (TIER_RANK[tier] === TIER_RANK[bestMatch.tier] &&
        (matchedMeaningful.length > bestMatch.matchedMeaningfulCount ||
          (matchedMeaningful.length === bestMatch.matchedMeaningfulCount &&
            overlapRatio > bestMatch.overlapRatio)))
    ) {
      bestMatch = {
        tier,
        matchedMeaningfulCount: matchedMeaningful.length,
        overlapRatio,
        matchedAllTokens,
        matchedTitle: rawTitle,
      };
    }
  }

  return { listing, allTitleTokens, bestMatch };
}

/**
 * Conservatively match an inbound sale email to a single live listing on that
 * channel.
 *
 * Returns `{ matched: true, ... }` ONLY when exactly ONE live listing matches
 * with high confidence and cannot be confused with any sibling live listing.
 * Returns `{ matched: false, reason: 'none' | 'ambiguous' }` otherwise.
 */
export function matchSaleEmailToListing(
  email: SaleEmailMatchInput,
  listings: LiveChannelListing[]
): SaleEmailMatchResult {
  if (!listings.length) {
    return { matched: false, reason: "none", detail: "No live listings on this channel." };
  }

  const rawEmailText = [email.subject, email.snippet ?? ""].filter(Boolean).join("\n").trim();
  if (!rawEmailText) {
    return { matched: false, reason: "none", detail: "Sale email had no matchable text." };
  }

  const normalizedEmail = normalizeMatchText(rawEmailText);
  const emailTokenSet = new Set(tokenizeAll(normalizedEmail));

  const evaluated = listings.map((listing) =>
    evaluateListingTitle(listing, normalizedEmail, emailTokenSet, email.amountUsd)
  );

  // 1. Exact SKU match (highest signal).
  const skuHits: LiveChannelListing[] = [];
  for (const listing of listings) {
    const sku = normalizeMatchableSku(listing.sku);
    if (sku && containsExactSku(rawEmailText, sku)) {
      skuHits.push(listing);
    }
  }

  if (skuHits.length > 1) {
    return {
      matched: false,
      reason: "ambiguous",
      candidates: skuHits,
      detail: `${skuHits.length} live listings matched a SKU mentioned in the sale email.`,
    };
  }

  if (skuHits.length === 1) {
    const skuWinner = skuHits[0];
    const skuWinnerEval = evaluated.find((ev) => ev.listing.id === skuWinner.id);
    const skuWinnerTokens = skuWinnerEval?.allTitleTokens ?? new Set<string>();
    // Guard against bundle emails naming one item by SKU and another distinct item by title.
    const conflictingOther = evaluated.filter((ev) => {
      if (ev.listing.id === skuWinner.id || !ev.bestMatch) return false;
      if (ev.bestMatch.tier === "exact_title") return true;
      const independentTokens = ev.bestMatch.matchedAllTokens.filter(
        (t) => !STOP_WORDS.has(t) && !skuWinnerTokens.has(t)
      );
      return independentTokens.length > 0;
    });
    if (conflictingOther.length > 0) {
      return {
        matched: false,
        reason: "ambiguous",
        candidates: [skuWinner, ...conflictingOther.map((c) => c.listing)],
        detail: "Sale email matched one listing by SKU and another distinct listing by title.",
      };
    }
    return {
      matched: true,
      listing: skuWinner,
      confidence: "sku",
      reason: `Exact SKU "${skuWinner.sku?.trim()}" appeared in the sale email.`,
    };
  }

  // 2. High-confidence title matches.
  const qualified = evaluated.filter((ev) => ev.bestMatch !== null);
  if (qualified.length === 0) {
    return {
      matched: false,
      reason: "none",
      detail: "No live listing matched the sale email with high confidence.",
    };
  }

  const exactMatches = qualified.filter((ev) => ev.bestMatch?.tier === "exact_title");
  if (exactMatches.length > 1) {
    return {
      matched: false,
      reason: "ambiguous",
      candidates: exactMatches.map((ev) => ev.listing),
      detail: `${exactMatches.length} live listings had exact title matches in the sale email.`,
    };
  }

  const winner =
    exactMatches.length === 1
      ? exactMatches[0]
      : qualified.length === 1
        ? qualified[0]
        : null;

  if (!winner || !winner.bestMatch) {
    return {
      matched: false,
      reason: "ambiguous",
      candidates: qualified.map((ev) => ev.listing),
      detail: `${qualified.length} live listings matched the sale email.`,
    };
  }

  // Subset / truncation ambiguity guard: never pick a listing if every token it
  // matched in the email also belongs to another live listing on this channel
  // (e.g. "Nike Air Force 1" vs "Nike Air Force 1 White" when the email omits
  // the distinguishing token or truncates the title).
  const distinguishingMatchedTokens = winner.bestMatch.matchedAllTokens.filter(
    (t) => !STOP_WORDS.has(t)
  );
  const ambiguousSiblings = evaluated.filter(
    (other) =>
      other.listing.id !== winner.listing.id &&
      distinguishingMatchedTokens.length > 0 &&
      distinguishingMatchedTokens.every((t) => other.allTitleTokens.has(t))
  );

  if (ambiguousSiblings.length > 0) {
    return {
      matched: false,
      reason: "ambiguous",
      candidates: [winner.listing, ...ambiguousSiblings.map((s) => s.listing)],
      detail:
        "Matched tokens are a subset of another live listing on this channel; skipping auto-delist to prevent taking down the wrong garment.",
    };
  }

  // Independent-match (bundle) guard: if another listing also qualified on
  // tokens NOT already explained by the winner's matched tokens, the email
  // references a second distinct garment (e.g. a bundle order).
  const winnerMatchedSet = new Set(winner.bestMatch.matchedAllTokens);
  const independentOthers = qualified.filter((other) => {
    if (other.listing.id === winner.listing.id || !other.bestMatch) return false;
    return other.bestMatch.matchedAllTokens.some(
      (t) => !STOP_WORDS.has(t) && !winnerMatchedSet.has(t)
    );
  });

  if (independentOthers.length > 0) {
    return {
      matched: false,
      reason: "ambiguous",
      candidates: [winner.listing, ...independentOthers.map((o) => o.listing)],
      detail:
        "Sale email matched multiple distinct live listings (possible bundle); skipping auto-delist.",
    };
  }

  const pct = Math.round(winner.bestMatch.overlapRatio * 100);
  const reason =
    winner.bestMatch.tier === "exact_title"
      ? `Exact title "${winner.bestMatch.matchedTitle}" matched in the sale email.`
      : winner.bestMatch.tier === "title_and_price"
        ? `Matched "${winner.bestMatch.matchedTitle}" (${pct}% token overlap corroborated by sale price).`
        : `Matched "${winner.bestMatch.matchedTitle}" (${pct}% title token overlap).`;

  return {
    matched: true,
    listing: winner.listing,
    confidence: winner.bestMatch.tier,
    reason,
  };
}

export type SiblingListing = {
  id: string;
  item_id: string;
  channel: Channel;
  status: string;
  url?: string | null;
  title?: string | null;
  external_id?: string | null;
};

export type CrossChannelDelistPlan = {
  /** Every other live listing on another channel — each gets an open `delist_tasks` row. */
  delistTaskListings: SiblingListing[];
  /** Subset eligible for pixel-worker `node_tasks` (`kind: 'delist'`): ready node + valid URL + not already open. */
  nodeTaskListings: SiblingListing[];
  /** Other live listings that lack an actionable URL and therefore require manual takedown. */
  missingUrlListings: SiblingListing[];
  /** Other live listings skipped from `node_tasks` because an open `queued`/`running` delist task already exists. */
  alreadyQueuedListings: SiblingListing[];
};

export function hasActionableListingUrl(url: string | null | undefined): boolean {
  const trimmed = (url ?? "").trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Select which sibling listings of a sold item belong in `delist_tasks` and
 * which can be auto-queued to the cloud browser pixel worker (`node_tasks`).
 *
 * Matches `ops/nodes/pixel-worker/worker.mjs` (`task.kind === 'delist' && task.payload?.url`):
 * listings without a valid URL still receive a `delist_tasks` row for manual
 * takedown, but never receive a dead-letter pixel-worker `delist` task.
 */
export function selectCrossChannelDelists(input: {
  soldListingId: string;
  soldChannel: Channel;
  itemId?: string;
  siblingListings: SiblingListing[];
  openDelistListingIds?: Iterable<string>;
  hasReadyNode?: boolean;
}): CrossChannelDelistPlan {
  const openSet = new Set(input.openDelistListingIds ?? []);
  const hasReadyNode = input.hasReadyNode ?? true;
  const seenIds = new Set<string>();

  const delistTaskListings: SiblingListing[] = [];
  const nodeTaskListings: SiblingListing[] = [];
  const missingUrlListings: SiblingListing[] = [];
  const alreadyQueuedListings: SiblingListing[] = [];

  for (const listing of input.siblingListings) {
    if (listing.status !== "live") continue;
    if (listing.id === input.soldListingId) continue;
    if (listing.channel === input.soldChannel) continue;
    if (input.itemId && listing.item_id !== input.itemId) continue;
    if (seenIds.has(listing.id)) continue;
    seenIds.add(listing.id);

    delistTaskListings.push(listing);

    if (!hasActionableListingUrl(listing.url)) {
      missingUrlListings.push(listing);
      continue;
    }

    if (openSet.has(listing.id)) {
      alreadyQueuedListings.push(listing);
      continue;
    }

    if (hasReadyNode) {
      nodeTaskListings.push(listing);
    }
  }

  return {
    delistTaskListings,
    nodeTaskListings,
    missingUrlListings,
    alreadyQueuedListings,
  };
}

export type OpenInboxSyncTask = {
  id?: string;
  channel: string | null;
  status: string;
  kind?: string | null;
};

export type InboxSyncDecision =
  | {
      shouldQueue: true;
      reason: "eligible";
      taskPayload: {
        source: "alias_email";
        eventKind: "offer" | "buyer_message";
        subject: string;
      };
    }
  | {
      shouldQueue: false;
      reason: "unsupported_event" | "no_ready_node" | "already_open";
    };

/**
 * Decide whether an inbound `offer` or `buyer_message` email should enqueue a
 * cloud-browser `sync_inbox` task for `(user_id, channel)`, deduplicating
 * against any already-open (`queued` or `running`) `sync_inbox` task.
 */
export function shouldQueueInboxSync(input: {
  eventKind: AliasEmailEventKind;
  channel: Channel;
  subject: string;
  hasReadyNode: boolean;
  openTasks: OpenInboxSyncTask[];
}): InboxSyncDecision {
  if (input.eventKind !== "offer" && input.eventKind !== "buyer_message") {
    return { shouldQueue: false, reason: "unsupported_event" };
  }

  if (!input.hasReadyNode) {
    return { shouldQueue: false, reason: "no_ready_node" };
  }

  const alreadyOpen = input.openTasks.some(
    (task) =>
      task.channel === input.channel &&
      (task.status === "queued" || task.status === "running") &&
      (task.kind === undefined || task.kind === null || task.kind === "sync_inbox")
  );

  if (alreadyOpen) {
    return { shouldQueue: false, reason: "already_open" };
  }

  return {
    shouldQueue: true,
    reason: "eligible",
    taskPayload: {
      source: "alias_email",
      eventKind: input.eventKind,
      subject: input.subject.trim().slice(0, 160),
    },
  };
}

function formatChannelNames(channels: Channel[]): string {
  const unique = [...new Set(channels)];
  const labels = unique.map((ch) => CHANNEL_LABEL[ch] ?? ch);
  if (labels.length === 0) return "";
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
}

/**
 * Build an actionable SMS alert for an inbound sale email.
 *
 * Always includes `SALE ALERT` and the formatted USD price when known, and
 * clearly reports whether cross-channel delists were auto-queued or still need
 * manual takedown.
 */
export function buildSaleAlertSms(input: {
  soldChannel: Channel;
  amountUsd: number | null;
  subject: string;
  matchedTitle?: string | null;
  queuedChannels?: Channel[];
  manualChannels?: Channel[];
  alreadyQueuedChannels?: Channel[];
}): string {
  const channelLabel = CHANNEL_LABEL[input.soldChannel] ?? input.soldChannel;
  const priceNote =
    input.amountUsd !== null && Number.isFinite(input.amountUsd)
      ? ` ($${input.amountUsd.toFixed(2)})`
      : "";

  const matchedTitle = input.matchedTitle?.trim();
  if (!matchedTitle) {
    return `SALE ALERT on ${channelLabel}${priceNote}: ${input.subject.slice(0, 120)}. Check Flock right away so cross-listed copies come down and nothing double-sells.`;
  }

  const shortTitle = matchedTitle.slice(0, 90);
  const queued = [...new Set(input.queuedChannels ?? [])];
  const manual = [...new Set(input.manualChannels ?? [])];
  const alreadyQueued = [...new Set(input.alreadyQueuedChannels ?? [])];

  if (queued.length > 0 && manual.length > 0) {
    return `SALE ALERT on ${channelLabel}${priceNote}: ${shortTitle}. Auto-queued delist on ${formatChannelNames(queued)}; take down ${formatChannelNames(manual)} manually in Flock so nothing double-sells.`;
  }

  if (queued.length > 0) {
    return `SALE ALERT on ${channelLabel}${priceNote}: ${shortTitle}. Auto-queued delist on ${formatChannelNames(queued)} in your cloud browser so nothing double-sells.`;
  }

  if (manual.length > 0) {
    return `SALE ALERT on ${channelLabel}${priceNote}: ${shortTitle}. Still live on ${formatChannelNames(manual)} — take down manually in Flock so nothing double-sells.`;
  }

  if (alreadyQueued.length > 0) {
    return `SALE ALERT on ${channelLabel}${priceNote}: ${shortTitle}. Cross-channel delist is already queued on ${formatChannelNames(alreadyQueued)} in your cloud browser.`;
  }

  return `SALE ALERT on ${channelLabel}${priceNote}: ${shortTitle}. No other live cross-listings found — confirm the sale in Flock.`;
}
