import { createGeminiClient, GEMINI_FAST_MODEL, geminiConfigured } from "./ai";
import { summarise, type CompStats } from "./comps";

/**
 * Live server-side resale market price estimation via Gemini Google Search
 * grounding (zero Chrome extension or browser tab required).
 *
 * Searches live sold and active resale listings across eBay, Poshmark, Depop,
 * Grailed, and Mercari and returns a structured, trimmed price band plus
 * reasoning so every uploaded garment gets an instant SellRaze-style ask &
 * floor price automatically at intake.
 */

export type MarketPriceItemInput = {
  title: string;
  brand?: string | null;
  category?: string | null;
  size?: string | null;
  color?: string | null;
  material?: string | null;
  condition?: string | null;
  department?: string | null;
  styleCode?: string | null;
  flaws?: string[] | null;
};

export type MarketPriceEstimate = {
  low: number;
  suggested: number;
  high: number;
  prices: number[];
  reasoning: string;
  stats: CompStats | null;
  source: "web_comps";
};

function clampDollar(n: unknown): number | null {
  const num = typeof n === "number" ? n : Number(n);
  if (!Number.isFinite(num) || num <= 0 || num >= 50_000) return null;
  return Math.max(5, Math.round(num));
}

/** Pure parser for Gemini grounded JSON output (tolerates fenced code blocks & prose). */
export function parseMarketPriceResponse(raw: string): MarketPriceEstimate | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }

  const prices = Array.isArray(parsed.prices)
    ? parsed.prices
        .map((v) => (typeof v === "number" ? v : Number(v)))
        .filter((v) => Number.isFinite(v) && v > 0 && v < 50_000)
    : [];

  const stats = prices.length > 0 ? summarise(prices) : null;

  const rawLow = clampDollar(parsed.low) ?? (stats ? Math.max(5, Math.round(stats.p25)) : null);
  const rawHigh = clampDollar(parsed.high) ?? (stats ? Math.max(5, Math.round(stats.p75)) : null);
  const rawSuggested =
    clampDollar(parsed.suggested) ??
    (stats ? Math.max(5, Math.round(stats.median)) : null) ??
    (rawLow && rawHigh ? Math.round((rawLow + rawHigh) / 2) : null);

  if (!rawSuggested) return null;

  const low = Math.min(rawLow ?? Math.max(5, Math.round(rawSuggested * 0.75)), rawSuggested);
  const high = Math.max(rawHigh ?? Math.round(rawSuggested * 1.3), rawSuggested);
  const reasoning =
    typeof parsed.reasoning === "string" && parsed.reasoning.trim()
      ? parsed.reasoning.trim().slice(0, 420)
      : `Estimated from live resale listings (${prices.length || "comparable"} comps across eBay, Poshmark, and Depop).`;

  return {
    low,
    suggested: rawSuggested,
    high,
    prices,
    reasoning,
    stats,
    source: "web_comps",
  };
}

/** Build a clean, concise resale market query description from item fields. */
export function describeItemForMarketPricing(item: MarketPriceItemInput): string {
  const parts = [
    item.brand ? `Brand: ${item.brand}` : null,
    `Title: ${item.title}`,
    item.category ? `Category: ${item.category}` : null,
    item.department ? `Department: ${item.department}` : null,
    item.size ? `Size: ${item.size}` : null,
    item.color ? `Color: ${item.color}` : null,
    item.material ? `Material: ${item.material}` : null,
    item.styleCode ? `Style code: ${item.styleCode}` : null,
    item.condition ? `Condition: ${item.condition}` : "Condition: pre-owned good",
    item.flaws && item.flaws.length > 0 ? `Flaws: ${item.flaws.join("; ")}` : null,
  ].filter(Boolean);
  return parts.join(" | ");
}

/**
 * Compute default floor price from a suggested asking price and floor % (default 80%).
 * Returns `0` when the seller explicitly configured `floorPct = 0` ("no floor").
 * Otherwise keeps floor strictly <= suggested and >= $5.
 */
export function computeDefaultFloor(suggested: number, floorPct = 80): number {
  if (floorPct === 0) return 0;
  const pct = Math.min(95, Math.max(40, Math.round(floorPct || 80)));
  const floor = Math.max(5, Math.round((suggested * pct) / 100));
  return Math.min(floor, Math.max(5, Math.round(suggested)));
}

/**
 * Look up live resale market comps via Gemini Google Search grounding.
 * Best-effort: returns null on timeout, missing API key, or transient error so
 * upload/intake never breaks.
 */
export async function estimateMarketPrice(
  item: MarketPriceItemInput,
  opts: { timeoutMs?: number } = {}
): Promise<MarketPriceEstimate | null> {
  if (!geminiConfigured()) return null;
  if (!item.title?.trim() && !item.brand?.trim()) return null;

  const timeoutMs = opts.timeoutMs ?? 18_000;
  const ai = createGeminiClient();
  const itemSummary = describeItemForMarketPricing(item);

  const prompt = [
    "Search real secondhand resale sold and active listing prices across eBay, Facebook Marketplace, Mercari, Poshmark, Depop, and Grailed for this item:",
    itemSummary,
    "",
    "Return ONLY valid compact JSON (no extra commentary outside JSON):",
    '{"low":number,"suggested":number,"high":number,"prices":[number],"reasoning":string}',
    "",
    "Rules:",
    "- `prices`: 4 to 12 real USD resale prices found in search results for comparable items in similar condition.",
    "- `low`: realistic quick-sale price in USD (integer).",
    "- `suggested`: realistic asking price in USD to list at today (integer), accounting for condition, included accessories, and any flaws.",
    "- `high`: top-end asking price in USD for clean comps (integer).",
    "- `reasoning`: 1–2 concise sentences summarizing the real comps found across platforms.",
  ].join("\n");

  try {
    const call = ai.interactions.create({
      model: GEMINI_FAST_MODEL,
      input: prompt,
      tools: [{ type: "google_search" }],
      store: false,
      generation_config: {
        thinking_level: "low",
        max_output_tokens: 1024,
        temperature: 0.1,
      },
    });

    const interaction = await Promise.race([
      call,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
    if (!interaction) return null;

    const raw = interaction.output_text?.trim() ?? "";
    return parseMarketPriceResponse(raw);
  } catch (err) {
    console.warn(
      "[flock/market-price] live comp lookup failed:",
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}
