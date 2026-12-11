/**
 * Automatic eBay sold-comp query planning and eligibility rules for intake.
 *
 * Pure and side-effect free: given candidate garment records and any already-open
 * `comps` task item IDs, decide which garments should kick off a background eBay
 * completed-sales lookup on the seller's browser node.
 *
 * Reuses `compQuery` and `soldUrl` from `lib/comps.ts` so the search URL and
 * query construction stay identical across manual, SMS, and automatic intake.
 */
import { compQuery, soldUrl, type CompQuery } from "./comps";

/** Skip re-fetching comps when an item already has a read younger than 24 hours. */
export const AUTO_COMPS_FRESHNESS_MS = 24 * 60 * 60 * 1000;

/** Cap tasks queued per intake batch so bulk uploads never flood a single node. */
export const AUTO_COMPS_MAX_BATCH = 12;

export type AutoCompsCandidate = {
  id: string;
  brand?: string | null;
  title?: string | null;
  category?: string | null;
  department?: string | null;
  size?: string | null;
  style_code?: string | null;
  comps_at?: string | null;
};

export type PlannedCompsTask = {
  itemId: string;
  query: string;
  url: string;
};

export type AutoCompsEligibilityOpts = {
  openItemIds?: ReadonlySet<string> | readonly string[];
  now?: Date | number;
  freshnessMs?: number;
};

export type PlanAutoCompsOpts = {
  now?: Date | number;
  freshnessMs?: number;
  maxBatch?: number;
};

const PLACEHOLDER_BRANDS = new Set([
  "unknown",
  "unbranded",
  "no brand",
  "nobrand",
  "none",
  "n/a",
  "na",
  "null",
  "other",
  "generic",
  "vintage",
  "untitled",
  "tbd",
  "misc",
  "various",
]);

const PLACEHOLDER_STYLE_CODES = new Set([
  "none",
  "n/a",
  "na",
  "null",
  "unknown",
  "untitled",
  "unbranded",
  "other",
  "generic",
  "tbd",
  "draft",
  "item",
  "garment",
]);

const PLACEHOLDER_TITLE_RE =
  /^(?:untitled(?:\b.*)?|unknown(?:\s+(?:item|garment|piece|listing|clothing))?|new\s+(?:item|garment|listing)|draft(?:\s+(?:item|garment|listing))?|n\/?a|none|tbd|other|item|garment)$/i;

/**
 * Tokens that do not narrow an eBay search beyond the brand/department itself.
 * If every remaining query term belongs to this set or the brand/department,
 * the search is too sparse to yield trustworthy sold comps.
 */
const SPARSE_FILLER = new Set([
  "untitled",
  "unknown",
  "unbranded",
  "item",
  "garment",
  "clothing",
  "clothes",
  "apparel",
  "piece",
  "other",
  "misc",
  "mens",
  "womens",
  "unisex",
  "kids",
  "men",
  "women",
  "man",
  "woman",
]);

function normalizeText(value: string | null | undefined): string {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ");
}

function tokenize(value: string | null | undefined): string[] {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function toEpochMs(now: Date | number | undefined): number {
  if (typeof now === "number" && Number.isFinite(now)) return now;
  if (now instanceof Date && Number.isFinite(now.getTime())) return now.getTime();
  return Date.now();
}

function sanitizeStyleCode(raw: string | null | undefined): string | null {
  const trimmed = normalizeText(raw);
  if (!trimmed) return null;
  if (PLACEHOLDER_STYLE_CODES.has(trimmed.toLowerCase())) return null;
  const alnumCount = (trimmed.match(/[a-z0-9]/gi) ?? []).length;
  if (alnumCount < 4) return null;
  return trimmed;
}

function isPlaceholderBrand(raw: string | null | undefined): boolean {
  const normalized = normalizeText(raw).toLowerCase();
  return !normalized || PLACEHOLDER_BRANDS.has(normalized);
}

function isPlaceholderTitle(raw: string | null | undefined): boolean {
  const normalized = normalizeText(raw);
  return !normalized || PLACEHOLDER_TITLE_RE.test(normalized);
}

/** True when `comps_at` is valid and strictly younger than `freshnessMs` (default 24h). */
export function isCompsFresh(
  compsAt: string | null | undefined,
  now?: Date | number,
  freshnessMs: number = AUTO_COMPS_FRESHNESS_MS
): boolean {
  if (!compsAt) return false;
  const recordedMs = Date.parse(compsAt);
  if (!Number.isFinite(recordedMs)) return false;
  const ageMs = toEpochMs(now) - recordedMs;
  return ageMs < freshnessMs;
}

/**
 * Build a clean eBay completed/sold search query & URL for automatic intake comps.
 *
 * Returns `null` when the garment lacks enough real identifying signal (placeholder
 * title like "Untitled", missing/placeholder brand without a real style code, or a
 * query that collapses to brand/department alone).
 */
export function buildAutoCompsQuery(
  item: Pick<
    AutoCompsCandidate,
    "brand" | "title" | "category" | "department" | "size" | "style_code"
  >
): CompQuery | null {
  const cleanStyleCode = sanitizeStyleCode(item.style_code);
  if (cleanStyleCode) {
    const q = compQuery({ ...item, style_code: cleanStyleCode }, { narrow: false });
    if (!q || !q.query.trim()) return null;
    return { ...q, url: soldUrl(q.query) };
  }

  if (isPlaceholderBrand(item.brand) || isPlaceholderTitle(item.title)) {
    return null;
  }

  const q = compQuery({ ...item, style_code: null }, { narrow: false });
  if (!q) return null;

  const query = normalizeText(q.query);
  const tokens = query.split(" ").filter(Boolean);
  if (tokens.length < 2) return null;

  // Require at least one concrete descriptor beyond brand + department + filler
  // so searches like "nike mens" or "patagonia" don't return noisy market-wide prices.
  const anchorTokens = new Set<string>([
    ...tokenize(item.brand),
    ...tokenize(item.department),
    ...SPARSE_FILLER,
  ]);
  const hasDescriptor = tokens.some((token) => !anchorTokens.has(token) && token.length >= 2);
  if (!hasDescriptor) return null;

  return { query, url: soldUrl(query), narrow: q.narrow };
}

/**
 * Determine whether a single garment is eligible for an automatic sold-comps lookup.
 */
export function shouldAutoQueueComps(
  item: AutoCompsCandidate,
  opts: AutoCompsEligibilityOpts = {}
): boolean {
  if (!item.id) return false;

  const openSet =
    opts.openItemIds instanceof Set
      ? opts.openItemIds
      : new Set(opts.openItemIds ?? []);
  if (openSet.has(item.id)) return false;

  const freshnessMs = opts.freshnessMs ?? AUTO_COMPS_FRESHNESS_MS;
  if (isCompsFresh(item.comps_at, opts.now, freshnessMs)) return false;

  return buildAutoCompsQuery(item) !== null;
}

/**
 * Map candidate items and existing open `comps` item IDs into a deduplicated,
 * batch-capped list of `{ itemId, query, url }` tasks ready for `node_tasks`.
 */
export function planAutoCompsTasks(
  candidates: readonly AutoCompsCandidate[],
  existingOpenItemIds: ReadonlySet<string> | readonly string[] = [],
  opts: PlanAutoCompsOpts = {}
): PlannedCompsTask[] {
  const cap = Math.max(0, Math.floor(opts.maxBatch ?? AUTO_COMPS_MAX_BATCH));
  if (cap === 0 || candidates.length === 0) return [];

  const seen = new Set<string>(
    existingOpenItemIds instanceof Set ? existingOpenItemIds : existingOpenItemIds
  );
  const nowMs = toEpochMs(opts.now);
  const freshnessMs = opts.freshnessMs ?? AUTO_COMPS_FRESHNESS_MS;

  const planned: PlannedCompsTask[] = [];
  for (const item of candidates) {
    if (planned.length >= cap) break;
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);

    if (isCompsFresh(item.comps_at, nowMs, freshnessMs)) continue;
    const built = buildAutoCompsQuery(item);
    if (!built) continue;

    planned.push({
      itemId: item.id,
      query: built.query,
      url: built.url,
    });
  }

  return planned;
}
