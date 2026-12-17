import { CHANNEL_LABEL, isConsignment, projectedNet, type Channel } from "./fees";

/**
 * Listing Autopilot — deterministic scheduling and floor-safe pricing math.
 *
 * Mirrors lib/negotiate.ts and lib/fees.ts: no LLM ever touches money here.
 * Every offer-to-likers price, scheduled markdown, and counter-offer is pure
 * cent-rounded arithmetic with a hard floor guard so Autopilot can never
 * undercut the seller's bottom line.
 */

export type AutomationRunKind =
  | "refresh_listing"
  | "share_closet"
  | "send_offers"
  | "price_drop"
  | "auto_negotiate"
  | "auto_delist";

export type AutomationRunStatus = "queued" | "done" | "skipped" | "failed";

export const AUTOMATION_RUN_KINDS: readonly AutomationRunKind[] = [
  "refresh_listing",
  "share_closet",
  "send_offers",
  "price_drop",
  "auto_negotiate",
  "auto_delist",
];

export const AUTOMATION_KIND_LABEL: Record<AutomationRunKind, string> = {
  refresh_listing: "Refresh listing",
  share_closet: "Share & bump closet",
  send_offers: "Offer to likers",
  price_drop: "Scheduled markdown",
  auto_negotiate: "Smart negotiation",
  auto_delist: "Auto-delist",
};

/** Channels that support closet sharing or feed bumping. */
export const SHAREABLE_CHANNELS: readonly Channel[] = [
  "poshmark",
  "depop",
  "grailed",
  "mercari",
];

/** Channels that support Offer to Likers / Watchers. */
export const OTL_CHANNELS: readonly Channel[] = [
  "poshmark",
  "depop",
  "mercari",
  "ebay",
  "grailed",
];

export function isShareableChannel(channel: Channel): boolean {
  return SHAREABLE_CHANNELS.includes(channel);
}

export function isOtlChannel(channel: Channel): boolean {
  return OTL_CHANNELS.includes(channel);
}

/**
 * Real 2026 minimum Offer-to-Likers discount per marketplace.
 *
 * Poshmark, Mercari, and Grailed require >= 10% off list price; eBay Send Offer
 * requires >= 5% under $200 and >= 3% at $200+; Depop allows any lower price.
 */
export function channelMinOtlDiscountPct(channel: Channel, askPrice: number): number {
  switch (channel) {
    case "poshmark":
    case "mercari":
    case "grailed":
      return 10;
    case "ebay":
      return askPrice >= 200 ? 3 : 5;
    case "depop":
    default:
      return 1;
  }
}

/**
 * Per-channel Offer-to-Likers cooldown window (hours).
 *
 * Depop offers stay active for 14 days and cannot be cancelled once sent, so
 * Autopilot enforces a 14-day cooldown on Depop and a 24-hour cooldown elsewhere.
 */
export function getOtlCooldownHours(channel: Channel): number {
  return channel === "depop" ? 14 * 24 : 24;
}

export type AutomationRules = {
  autoRefreshEnabled: boolean;
  refreshIntervalDays: number;
  autoShareEnabled: boolean;
  shareCadenceHours: number;
  autoOfferLikersEnabled: boolean;
  offerDiscountPct: number;
  offerShippingDiscount: boolean;
  autoPriceDropEnabled: boolean;
  priceDropPct: number;
  priceDropEveryDays: number;
  autoNegotiateEnabled: boolean;
  autoAcceptPctOfAsk: number;
  autoDelistOnSale: boolean;
  lastRunAt: string | null;
};

export type AutomationRulesPatch = Partial<Omit<AutomationRules, "lastRunAt">>;

export const DEFAULT_AUTOMATION_RULES: AutomationRules = {
  autoRefreshEnabled: false,
  refreshIntervalDays: 7,
  autoShareEnabled: false,
  shareCadenceHours: 6,
  autoOfferLikersEnabled: false,
  offerDiscountPct: 10,
  offerShippingDiscount: false,
  autoPriceDropEnabled: false,
  priceDropPct: 5,
  priceDropEveryDays: 14,
  autoNegotiateEnabled: true,
  autoAcceptPctOfAsk: 92,
  autoDelistOnSale: true,
  lastRunAt: null,
};

/** Bounds matching the SQL CHECK constraints in 0046/0050 listing automation. */
export const AUTOMATION_RULE_LIMITS = {
  refreshIntervalDays: { min: 1, max: 90 },
  shareCadenceHours: { min: 1, max: 72 },
  offerDiscountPct: { min: 5, max: 50 },
  priceDropPct: { min: 1, max: 40 },
  priceDropEveryDays: { min: 1, max: 90 },
  autoAcceptPctOfAsk: { min: 50, max: 100 },
} as const;

export type AutomationRulesRow = {
  user_id?: string;
  auto_refresh_enabled?: boolean | null;
  refresh_interval_days?: number | null;
  auto_share_enabled?: boolean | null;
  share_cadence_hours?: number | null;
  auto_offer_likers_enabled?: boolean | null;
  offer_discount_pct?: number | null;
  offer_shipping_discount?: boolean | null;
  auto_price_drop_enabled?: boolean | null;
  price_drop_pct?: number | null;
  price_drop_every_days?: number | null;
  auto_negotiate_enabled?: boolean | null;
  auto_accept_pct_of_ask?: number | null;
  auto_delist_on_sale?: boolean | null;
  last_run_at?: string | null;
};

export function rowToAutomationRules(row: AutomationRulesRow | null | undefined): AutomationRules {
  if (!row) return { ...DEFAULT_AUTOMATION_RULES };
  return {
    autoRefreshEnabled: Boolean(row.auto_refresh_enabled ?? DEFAULT_AUTOMATION_RULES.autoRefreshEnabled),
    refreshIntervalDays: Number(row.refresh_interval_days ?? DEFAULT_AUTOMATION_RULES.refreshIntervalDays),
    autoShareEnabled: Boolean(row.auto_share_enabled ?? DEFAULT_AUTOMATION_RULES.autoShareEnabled),
    shareCadenceHours: Number(row.share_cadence_hours ?? DEFAULT_AUTOMATION_RULES.shareCadenceHours),
    autoOfferLikersEnabled: Boolean(
      row.auto_offer_likers_enabled ?? DEFAULT_AUTOMATION_RULES.autoOfferLikersEnabled
    ),
    offerDiscountPct: Number(row.offer_discount_pct ?? DEFAULT_AUTOMATION_RULES.offerDiscountPct),
    offerShippingDiscount: Boolean(
      row.offer_shipping_discount ?? DEFAULT_AUTOMATION_RULES.offerShippingDiscount
    ),
    autoPriceDropEnabled: Boolean(
      row.auto_price_drop_enabled ?? DEFAULT_AUTOMATION_RULES.autoPriceDropEnabled
    ),
    priceDropPct: Number(row.price_drop_pct ?? DEFAULT_AUTOMATION_RULES.priceDropPct),
    priceDropEveryDays: Number(
      row.price_drop_every_days ?? DEFAULT_AUTOMATION_RULES.priceDropEveryDays
    ),
    autoNegotiateEnabled: Boolean(
      row.auto_negotiate_enabled ?? DEFAULT_AUTOMATION_RULES.autoNegotiateEnabled
    ),
    autoAcceptPctOfAsk: Number(
      row.auto_accept_pct_of_ask ?? DEFAULT_AUTOMATION_RULES.autoAcceptPctOfAsk
    ),
    autoDelistOnSale: Boolean(row.auto_delist_on_sale ?? DEFAULT_AUTOMATION_RULES.autoDelistOnSale),
    lastRunAt: row.last_run_at ?? null,
  };
}

export function validateAutomationRulesPatch(
  patch: AutomationRulesPatch
): { ok: true; dbPatch: Record<string, unknown> } | { ok: false; error: string } {
  const dbPatch: Record<string, unknown> = {};

  const checkBool = (val: unknown, col: string, label: string): string | null => {
    if (val === undefined) return null;
    if (typeof val !== "boolean") return `${label} must be true or false.`;
    dbPatch[col] = val;
    return null;
  };

  const checkInt = (
    val: unknown,
    col: string,
    label: string,
    bounds: { min: number; max: number }
  ): string | null => {
    if (val === undefined) return null;
    const n = typeof val === "number" ? val : Number(val);
    if (!Number.isFinite(n) || !Number.isInteger(n)) {
      return `${label} must be a whole number.`;
    }
    if (n < bounds.min || n > bounds.max) {
      return `${label} must be between ${bounds.min} and ${bounds.max}.`;
    }
    dbPatch[col] = n;
    return null;
  };

  const err =
    checkBool(patch.autoRefreshEnabled, "auto_refresh_enabled", "Auto-refresh") ??
    checkInt(
      patch.refreshIntervalDays,
      "refresh_interval_days",
      "Refresh interval",
      AUTOMATION_RULE_LIMITS.refreshIntervalDays
    ) ??
    checkBool(patch.autoShareEnabled, "auto_share_enabled", "Auto-share") ??
    checkInt(
      patch.shareCadenceHours,
      "share_cadence_hours",
      "Share cadence",
      AUTOMATION_RULE_LIMITS.shareCadenceHours
    ) ??
    checkBool(patch.autoOfferLikersEnabled, "auto_offer_likers_enabled", "Offer to likers") ??
    checkInt(
      patch.offerDiscountPct,
      "offer_discount_pct",
      "Offer discount",
      AUTOMATION_RULE_LIMITS.offerDiscountPct
    ) ??
    checkBool(
      patch.offerShippingDiscount,
      "offer_shipping_discount",
      "Shipping discount"
    ) ??
    checkBool(patch.autoPriceDropEnabled, "auto_price_drop_enabled", "Scheduled price drops") ??
    checkInt(
      patch.priceDropPct,
      "price_drop_pct",
      "Markdown percentage",
      AUTOMATION_RULE_LIMITS.priceDropPct
    ) ??
    checkInt(
      patch.priceDropEveryDays,
      "price_drop_every_days",
      "Markdown interval",
      AUTOMATION_RULE_LIMITS.priceDropEveryDays
    ) ??
    checkBool(patch.autoNegotiateEnabled, "auto_negotiate_enabled", "Smart negotiation") ??
    checkInt(
      patch.autoAcceptPctOfAsk,
      "auto_accept_pct_of_ask",
      "Auto-accept threshold",
      AUTOMATION_RULE_LIMITS.autoAcceptPctOfAsk
    ) ??
    checkBool(patch.autoDelistOnSale, "auto_delist_on_sale", "Auto-delist on sale");

  if (err) return { ok: false, error: err };
  return { ok: true, dbPatch };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

const cents = (n: number) => Math.round(n * 100) / 100;
const money = (n: number) => `$${n.toFixed(2)}`;

export type RefreshListingInput = {
  id: string;
  status: string;
  channel?: Channel;
  lastRefreshedAt?: string | null;
  postedAt?: string | null;
};

/**
 * Return live, non-consignment listings whose `lastRefreshedAt ?? postedAt` is
 * at least `intervalDays` old as of `nowMs`, sorted stalest first.
 */
export function findStaleListingsForRefresh<T extends RefreshListingInput>(
  listings: readonly T[],
  intervalDays: number,
  nowMs: number = Date.now()
): T[] {
  if (!Number.isFinite(intervalDays) || intervalDays <= 0 || !Number.isFinite(nowMs)) {
    return [];
  }
  const thresholdMs = intervalDays * DAY_MS;

  const stale: Array<{ listing: T; anchorMs: number }> = [];
  for (const listing of listings) {
    if (listing.status !== "live") continue;
    if (listing.channel && isConsignment(listing.channel)) continue;

    const anchorIso = listing.lastRefreshedAt ?? listing.postedAt ?? null;
    if (!anchorIso) continue;

    const anchorMs = Date.parse(anchorIso);
    if (!Number.isFinite(anchorMs)) continue;

    if (nowMs - anchorMs >= thresholdMs) {
      stale.push({ listing, anchorMs });
    }
  }

  stale.sort((a, b) => a.anchorMs - b.anchorMs);
  return stale.map((entry) => entry.listing);
}

export type OfferToLikersInput = {
  askPrice: number;
  floorPrice: number | null | undefined;
  discountPct: number;
  /** Optional channel enforces real 2026 platform minimum discount rules (e.g. Poshmark >= 10%). */
  channel?: Channel;
};

export type OfferToLikersResult = {
  offerPrice: number | null;
  clampedToFloor: boolean;
  skipped: boolean;
  reason?: string;
};

/**
 * Compute a deterministic, floor-protected Offer-to-Likers price.
 *
 * Guarantees:
 *   - Never returns a price below `floorPrice`.
 *   - Never discounts more than the seller's requested `discountPct`.
 *   - Skips when `floorPrice` is unset, `askPrice <= floorPrice`, the discount
 *     wouldn't reduce the price, or (when `channel` is provided) the platform's
 *     minimum discount cannot be met without breaching `floorPrice` or
 *     exceeding `discountPct`.
 */
export function computeOfferToLikersPrice(input: OfferToLikersInput): OfferToLikersResult {
  const { askPrice, floorPrice, discountPct, channel } = input;

  if (!Number.isFinite(askPrice) || askPrice <= 0) {
    return { offerPrice: null, clampedToFloor: false, skipped: true, reason: "Invalid ask price." };
  }
  if (floorPrice == null || !Number.isFinite(floorPrice) || floorPrice < 0) {
    return {
      offerPrice: null,
      clampedToFloor: false,
      skipped: true,
      reason: "No floor price set on this garment.",
    };
  }
  if (!Number.isFinite(discountPct) || discountPct <= 0 || discountPct >= 100) {
    return {
      offerPrice: null,
      clampedToFloor: false,
      skipped: true,
      reason: "Discount percentage must be between 1% and 99%.",
    };
  }

  const ask = cents(askPrice);
  const floor = cents(floorPrice);
  const noFloor = floor === 0;
  const effectiveFloor = noFloor ? 1 : floor;

  if (ask <= effectiveFloor) {
    return {
      offerPrice: null,
      clampedToFloor: false,
      skipped: true,
      reason: noFloor
        ? `Ask (${money(ask)}) is already at the $1.00 marketplace minimum.`
        : `Ask (${money(ask)}) is already at or below floor (${money(floor)}).`,
    };
  }

  if (channel) {
    const minPct = channelMinOtlDiscountPct(channel, ask);
    if (discountPct < minPct) {
      return {
        offerPrice: null,
        clampedToFloor: false,
        skipped: true,
        reason: `${CHANNEL_LABEL[channel]} requires at least ${minPct}% off (rule is set to ${discountPct}%).`,
      };
    }
    const maxPlatformPrice = cents(ask * (1 - minPct / 100));
    if (effectiveFloor > maxPlatformPrice) {
      return {
        offerPrice: null,
        clampedToFloor: false,
        skipped: true,
        reason: `${CHANNEL_LABEL[channel]} minimum ${minPct}% off (${money(maxPlatformPrice)}) would breach your ${money(effectiveFloor)} floor.`,
      };
    }
  }

  const rawDiscounted = cents(ask * (1 - discountPct / 100));
  const clampedToFloor = !noFloor && rawDiscounted < floor;
  const offerPrice = rawDiscounted < effectiveFloor ? effectiveFloor : rawDiscounted;

  if (offerPrice >= ask || offerPrice <= 0) {
    return {
      offerPrice: null,
      clampedToFloor: false,
      skipped: true,
      reason: "Discount does not lower the asking price.",
    };
  }

  return {
    offerPrice,
    clampedToFloor,
    skipped: false,
  };
}

export type ScheduledMarkdownInput = {
  askPrice: number;
  floorPrice: number | null | undefined;
  dropPct: number;
};

export type ScheduledMarkdownResult = {
  nextPrice: number | null;
  dropAmount: number;
  clampedToFloor: boolean;
  skipped: boolean;
  reason?: string;
};

/**
 * Floor-safe scheduled price drop math for aging listings.
 *
 * Guarantees `nextPrice >= floorPrice` and `nextPrice < askPrice` whenever
 * `skipped === false`.
 */
export function computeScheduledMarkdown(
  input: ScheduledMarkdownInput
): ScheduledMarkdownResult {
  const { askPrice, floorPrice, dropPct } = input;

  if (!Number.isFinite(askPrice) || askPrice <= 0) {
    return {
      nextPrice: null,
      dropAmount: 0,
      clampedToFloor: false,
      skipped: true,
      reason: "Invalid ask price.",
    };
  }
  if (floorPrice == null || !Number.isFinite(floorPrice) || floorPrice < 0) {
    return {
      nextPrice: null,
      dropAmount: 0,
      clampedToFloor: false,
      skipped: true,
      reason: "No floor price set on this garment.",
    };
  }
  if (!Number.isFinite(dropPct) || dropPct <= 0 || dropPct >= 100) {
    return {
      nextPrice: null,
      dropAmount: 0,
      clampedToFloor: false,
      skipped: true,
      reason: "Markdown percentage must be between 1% and 99%.",
    };
  }

  const ask = cents(askPrice);
  const floor = cents(floorPrice);
  const noFloor = floor === 0;
  const effectiveFloor = noFloor ? 1 : floor;

  if (ask <= effectiveFloor) {
    return {
      nextPrice: null,
      dropAmount: 0,
      clampedToFloor: false,
      skipped: true,
      reason: noFloor
        ? `Ask (${money(ask)}) is already at the $1.00 marketplace minimum.`
        : `Ask (${money(ask)}) is already at or below floor (${money(floor)}).`,
    };
  }

  const rawNext = cents(ask * (1 - dropPct / 100));
  const clampedToFloor = !noFloor && rawNext < floor;
  const nextPrice = rawNext < effectiveFloor ? effectiveFloor : rawNext;

  if (nextPrice >= ask || nextPrice <= 0) {
    return {
      nextPrice: null,
      dropAmount: 0,
      clampedToFloor: false,
      skipped: true,
      reason: "Markdown does not lower the asking price.",
    };
  }

  return {
    nextPrice,
    dropAmount: cents(ask - nextPrice),
    clampedToFloor,
    skipped: false,
  };
}

export type AutopilotOfferInput = {
  offerAmount: number;
  askPrice: number | null | undefined;
  floorPrice: number | null | undefined;
  autoAcceptPct: number;
  channel?: Channel;
};

export type AutopilotOfferAction = "accept" | "counter" | "escalate";

export type AutopilotOfferDecision = {
  action: AutopilotOfferAction;
  counterPrice: number | null;
  reason: string;
  projectedNetAtAction: number | null;
};

/** Offers below 50% of floor escalate to the seller rather than auto-countering. */
const LOWBALL_FLOOR_RATIO = 0.5;

/**
 * Deterministic Autopilot evaluation for an incoming buyer offer.
 *
 * Guarantees:
 *   - Never accepts without a floor or below `floorPrice`.
 *   - Never accepts below `autoAcceptPct`% of `askPrice`.
 *   - Every counter price satisfies `floorPrice <= counterPrice <= askPrice`
 *     and `counterPrice > offerAmount`.
 *   - Missing floor/ask, inverted pricing (`ask < floor`), or extreme lowballs
 *     (< 50% of floor) escalate cleanly to the seller.
 */
export function evaluateOfferForAutopilot(
  input: AutopilotOfferInput
): AutopilotOfferDecision {
  const { offerAmount, askPrice, floorPrice, autoAcceptPct, channel } = input;
  const netOf = (price: number) => (channel ? projectedNet(channel, price) : null);

  if (!Number.isFinite(offerAmount) || offerAmount <= 0) {
    return {
      action: "escalate",
      counterPrice: null,
      reason: "Invalid offer amount — needs seller review.",
      projectedNetAtAction: null,
    };
  }

  const offer = cents(offerAmount);

  if (floorPrice == null || !Number.isFinite(floorPrice) || floorPrice <= 0) {
    return {
      action: "escalate",
      counterPrice: null,
      reason: "No floor price set — escalate to seller.",
      projectedNetAtAction: netOf(offer),
    };
  }

  if (askPrice == null || !Number.isFinite(askPrice) || askPrice <= 0) {
    return {
      action: "escalate",
      counterPrice: null,
      reason: "No asking price set — escalate to seller.",
      projectedNetAtAction: netOf(offer),
    };
  }

  const floor = cents(floorPrice);
  const ask = cents(askPrice);

  if (ask < floor) {
    return {
      action: "escalate",
      counterPrice: null,
      reason: `Ask (${money(ask)}) is below floor (${money(floor)}) — escalate to seller.`,
      projectedNetAtAction: netOf(offer),
    };
  }

  if (!Number.isFinite(autoAcceptPct) || autoAcceptPct < 50 || autoAcceptPct > 100) {
    return {
      action: "escalate",
      counterPrice: null,
      reason: "Invalid auto-accept threshold — escalate to seller.",
      projectedNetAtAction: netOf(offer),
    };
  }

  const pctThreshold = cents(ask * (autoAcceptPct / 100));
  const effectiveAcceptThreshold = Math.max(floor, pctThreshold);

  if (offer >= effectiveAcceptThreshold) {
    // Guard piecewise fee cliffs (e.g. Poshmark $15 boundary) when channel is known.
    if (channel && projectedNet(channel, offer) < projectedNet(channel, floor)) {
      return {
        action: "escalate",
        counterPrice: null,
        reason: `Offer (${money(offer)}) crosses a channel fee step and nets below your floor.`,
        projectedNetAtAction: projectedNet(channel, offer),
      };
    }
    return {
      action: "accept",
      counterPrice: null,
      reason: `Offer (${money(offer)}) clears both your ${money(floor)} floor and ${autoAcceptPct}% auto-accept target (${money(effectiveAcceptThreshold)}).`,
      projectedNetAtAction: netOf(offer),
    };
  }

  // Severe lowballs escalate rather than rewarding anchor-low fishing.
  if (offer < cents(floor * LOWBALL_FLOOR_RATIO)) {
    return {
      action: "escalate",
      counterPrice: null,
      reason: `Offer (${money(offer)}) is far below your ${money(floor)} floor — escalated for seller decision.`,
      projectedNetAtAction: netOf(offer),
    };
  }

  // Split the gap toward ask, clamped strictly into [floor, ask].
  if (offer < ask) {
    const midpoint = cents(offer + (ask - offer) * 0.5);
    const counterPrice = Math.min(ask, Math.max(floor, midpoint));
    if (counterPrice > offer) {
      return {
        action: "counter",
        counterPrice,
        reason: `Below ${autoAcceptPct}% target (${money(effectiveAcceptThreshold)}); countering at ${money(counterPrice)} while staying at or above your ${money(floor)} floor.`,
        projectedNetAtAction: netOf(counterPrice),
      };
    }
  }

  return {
    action: "escalate",
    counterPrice: null,
    reason: `Offer (${money(offer)}) has no valid counter range between floor (${money(floor)}) and ask (${money(ask)}).`,
    projectedNetAtAction: netOf(offer),
  };
}

/** True when enough hours have elapsed since the last share run (or never shared). */
export function isShareDue(
  lastSharedAt: string | null | undefined,
  cadenceHours: number,
  nowMs: number = Date.now()
): boolean {
  if (!Number.isFinite(cadenceHours) || cadenceHours <= 0 || !Number.isFinite(nowMs)) {
    return false;
  }
  if (!lastSharedAt) return true;
  const lastMs = Date.parse(lastSharedAt);
  if (!Number.isFinite(lastMs)) return true;
  return nowMs - lastMs >= cadenceHours * HOUR_MS;
}

/** True when a listing is outside its Offer-to-Likers cooldown window (default 24h). */
export function isOfferToLikersDue(
  lastOfferSentAt: string | null | undefined,
  cooldownHours: number = 24,
  nowMs: number = Date.now()
): boolean {
  if (!Number.isFinite(cooldownHours) || cooldownHours <= 0 || !Number.isFinite(nowMs)) {
    return false;
  }
  if (!lastOfferSentAt) return true;
  const lastMs = Date.parse(lastOfferSentAt);
  if (!Number.isFinite(lastMs)) return true;
  return nowMs - lastMs >= cooldownHours * HOUR_MS;
}
