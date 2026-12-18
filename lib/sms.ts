import { CHANNEL_LABEL, CHANNELS, isConsignment, projectedNet, type Channel } from "./fees";
import { priceFromComps, trustworthy, type CompStats } from "./comps";
import type { FillJobStatus } from "./nodes";

/**
 * Pure Rid.me-style SMS conversation parser, pricing helper, and reply
 * formatter. Zero database or network dependencies so every branch is fast
 * to unit-test.
 */

/** Default cross-list channels for SMS intake (driven by the Gemini pixel-clicking worker). */
export const DEFAULT_SMS_CHANNELS: Channel[] = [
  "ebay",
  "facebook",
  "mercari",
  "depop",
  "poshmark",
  "vinted",
  "grailed",
];

export type SmsCommand =
  | { kind: "confirm"; ask?: number; floor?: number }
  | { kind: "set_price"; ask?: number; floor?: number }
  | { kind: "drop_price"; mode: "percent" | "dollars"; amount: number }
  | { kind: "liquidate" }
  | { kind: "set_channels"; channels: Channel[] }
  | { kind: "accept_offer" }
  | { kind: "counter_offer"; amount: number }
  | { kind: "decline_offer" }
  | { kind: "mark_sold"; channel?: Channel; price?: number }
  | { kind: "status" }
  | { kind: "web_login" }
  | { kind: "vault_setup" }
  | { kind: "verify_code"; code: string; channel?: Channel }
  | { kind: "connect_own" }
  | { kind: "use_house" }
  | { kind: "cancel" }
  | { kind: "help" }
  | { kind: "details"; text: string };

const CHANNEL_ALIASES: Array<[RegExp, Channel]> = [
  [/\bdepop\b/i, "depop"],
  [/\b(facebook|fb|fbm|marketplace)\b/i, "facebook"],
  [/\bebay\b/i, "ebay"],
  [/\bmercari\b/i, "mercari"],
  [/\bvinted\b/i, "vinted"],
  [/\bgrailed\b/i, "grailed"],
  [/\bposh(mark)?\b/i, "poshmark"],
  [/\bvestiaire\b/i, "vestiaire"],
  [/\b(trr|realreal|the\s*realreal)\b/i, "therealreal"],
  [/\bstockx\b/i, "stockx"],
];

function extractChannels(text: string): Channel[] {
  const found: Channel[] = [];
  for (const [re, ch] of CHANNEL_ALIASES) {
    if (re.test(text) && !found.includes(ch)) found.push(ch);
  }
  return found;
}

function parseMoneyNumber(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.replace(/[$,]/g, ""));
  if (!Number.isFinite(n) || n <= 0 || n >= 100_000) return undefined;
  return Math.round(n * 100) / 100;
}

/** Extract ask and floor prices from shorthand like "ask 120 floor 90" or "95 / 70". */
export function extractPrices(text: string): { ask?: number; floor?: number } {
  const askMatch = text.match(/\b(?:ask|list|price|for|at)\s*\$?\s*(\d+(?:\.\d{1,2})?)\b/i);
  const floorMatch = text.match(/\b(?:floor|min|minimum|lowest|take)\s*\$?\s*(\d+(?:\.\d{1,2})?)\b/i);

  let ask = parseMoneyNumber(askMatch?.[1]);
  let floor = parseMoneyNumber(floorMatch?.[1]);

  if (ask === undefined && floor === undefined) {
    const slash = text.match(/\$?\s*(\d+(?:\.\d{1,2})?)\s*\/\s*\$?\s*(\d+(?:\.\d{1,2})?)/);
    if (slash) {
      const a = parseMoneyNumber(slash[1]);
      const b = parseMoneyNumber(slash[2]);
      if (a !== undefined && b !== undefined) {
        ask = Math.max(a, b);
        floor = Math.min(a, b);
      }
    }
  }

  return { ask, floor };
}

/**
 * Parse an inbound text message into an explicit command or freeform details.
 *
 * `hasPendingOffer` disambiguates bare "yes" / "no" / "pass" when the bot just
 * escalated a buyer offer vs. when it is waiting for listing confirmation.
 * `hasPending2fa` lets a bare 6-digit code ("482910") route straight into Vault 2FA.
 */
export function parseSmsCommand(
  rawText: string,
  opts: { hasPendingOffer?: boolean; hasPending2fa?: boolean; currentChannels?: Channel[] } = {}
): SmsCommand {
  const text = rawText.trim();
  const lower = text.toLowerCase();

  if (!text) return { kind: "help" };

  // Explicit 2FA verification code relay ("CODE 482910", "depop code 482910", or bare 6 digits while awaiting 2FA)
  const explicitCode = text.match(/\b(?:code|2fa|otp|pin)\s*[:#-]?\s*(\d{4,8})\b/i);
  if (explicitCode) {
    const channels = extractChannels(text);
    return { kind: "verify_code", code: explicitCode[1], channel: channels[0] };
  }
  if (opts.hasPending2fa && /^\d{4,8}$/.test(text)) {
    return { kind: "verify_code", code: text };
  }

  // Explicit help / status / web login / vault setup / account-mode switches
  if (/^(help|\?|commands|how|hi|hey|hello|start)$/i.test(lower)) return { kind: "help" };
  if (/^(status|items|listings|active|what'?s live|update)$/i.test(lower)) return { kind: "status" };
  if (/^(vault|accounts?|passwords?|setup|connect|connect\s+accounts?|link\s+accounts?)$/i.test(lower)) {
    return { kind: "vault_setup" };
  }
  if (/^(web|login|sign\s*in|dashboard|app|open\s+web|browser)$/i.test(lower)) return { kind: "web_login" };
  if (/^(connect|link|setup|use)\s+(my|own)\s+(accounts?|browser|node)|^personal\s+node$/i.test(lower)) {
    return { kind: "connect_own" };
  }
  if (/^(use\s+)?house(\s+accounts?|\s+node)?$/i.test(lower)) {
    return { kind: "use_house" };
  }

  // Cancel / reset current draft
  if (/^(cancel|nevermind|nvm|drop|scratch|reset|new item|start over)$/i.test(lower)) {
    return { kind: "cancel" };
  }

  // Offer responses — explicit keywords always parse even without a pending offer flag
  const counterMatch = text.match(/^counter(?:\s+at)?\s+\$?(\d+(?:\.\d{1,2})?)$/i);
  if (counterMatch) {
    const amount = parseMoneyNumber(counterMatch[1]);
    if (amount !== undefined) return { kind: "counter_offer", amount };
  }
  if (/^(accept|take it|deal|accept offer)$/i.test(lower)) {
    return { kind: "accept_offer" };
  }
  if (/^(decline|reject|pass|no thanks)$/i.test(lower)) {
    return { kind: "decline_offer" };
  }

  // Pending offer disambiguation for short yes/no
  if (opts.hasPendingOffer) {
    if (/^(y|yes|yep|yeah|ok|sure)$/i.test(lower)) return { kind: "accept_offer" };
    if (/^(n|no|nope)$/i.test(lower)) return { kind: "decline_offer" };
  }

  // Quick Liquidation Mode ("liquidate", "fire sale", "move fast")
  if (/^(liquidate|liquidation|fire\s*sale|clear\s*out|move\s*fast)$/i.test(lower)) {
    return { kind: "liquidate" };
  }

  // Price markdowns ("drop 10%", "lower 15%", "discount 20%", "drop $15", "cut $10")
  const dropPct = text.match(/^(?:drop|lower|discount|cut|reduce)(?:\s+(?:price|by))?\s+(\d{1,2})\s*%$/i);
  if (dropPct) {
    const pct = Number(dropPct[1]);
    if (Number.isFinite(pct) && pct >= 1 && pct <= 89) {
      return { kind: "drop_price", mode: "percent", amount: pct };
    }
  }
  const dropDollars = text.match(/^(?:drop|lower|discount|cut|reduce)(?:\s+(?:price|by))?\s+\$\s*(\d+(?:\.\d{1,2})?)$/i);
  if (dropDollars) {
    const amt = parseMoneyNumber(dropDollars[1]);
    if (amt !== undefined) {
      return { kind: "drop_price", mode: "dollars", amount: amt };
    }
  }

  // Mark sold ("sold", "sold on depop for 80", "sold $75")
  if (/^sold\b/i.test(lower)) {
    const channels = extractChannels(text);
    const priceMatch = text.match(/(?:for|at|\$)\s*(\d+(?:\.\d{1,2})?)/i);
    return {
      kind: "mark_sold",
      channel: channels[0],
      price: parseMoneyNumber(priceMatch?.[1]),
    };
  }

  // Channel selection ("only depop and ebay", "channels depop, fb, poshmark", "skip mercari")
  if (/^(only|channels?|list on|post on)\b/i.test(lower)) {
    const picked = extractChannels(text).filter((c) => CHANNELS.includes(c) && !isConsignment(c));
    if (picked.length > 0) return { kind: "set_channels", channels: picked };
  }
  if (/^(skip|no|without|drop)\s+/i.test(lower)) {
    const drop = extractChannels(text);
    if (drop.length > 0) {
      const base = opts.currentChannels?.length ? opts.currentChannels : DEFAULT_SMS_CHANNELS;
      const next = base.filter((c) => !drop.includes(c));
      if (next.length > 0) return { kind: "set_channels", channels: next };
    }
  }

  // Confirmation to publish ("yes", "y", "go", "post", "list it", "yes 95 / 70", "post at 100 floor 80")
  if (/^(y|yes|yep|yeah|go|post|list|list it|post it|publish|ship it|send it|looks good|ok|okay|confirm)\b/i.test(lower)) {
    const { ask, floor } = extractPrices(text);
    // If someone wrote a long sentence starting with "yes, it's size large and has a small stain",
    // treat it as details unless it's short or only specifies prices.
    const stripped = text
      .replace(/^(y|yes|yep|yeah|go|post|list|list it|post it|publish|ship it|send it|looks good|ok|okay|confirm)\b/i, "")
      .replace(/\b(?:ask|list|price|for|at|floor|min|minimum|lowest|take)\s*\$?\s*\d+(?:\.\d{1,2})?\b/gi, "")
      .replace(/\$?\s*\d+(?:\.\d{1,2})?\s*\/\s*\$?\s*\d+(?:\.\d{1,2})?/g, "")
      .replace(/[^a-z0-9]/gi, "");
    if (stripped.length <= 4) {
      return { kind: "confirm", ask, floor };
    }
  }

  // Pure price edit ("ask 120 floor 90", "floor 75", "$90 / $70", "price 85")
  const { ask, floor } = extractPrices(text);
  if (ask !== undefined || floor !== undefined) {
    const stripped = text
      .replace(/\b(?:ask|list|price|for|at|floor|min|minimum|lowest|take|set|change|make|it|to|and)\b/gi, "")
      .replace(/\$?\s*\d+(?:\.\d{1,2})?/g, "")
      .replace(/[^a-z]/gi, "");
    if (stripped.length <= 3) {
      return { kind: "set_price", ask, floor };
    }
  }

  return { kind: "details", text };
}

export type SmsPricing = {
  ask: number;
  floor: number;
  source: "comps" | "estimate";
  compCount: number;
  bestChannel: Channel;
  bestNet: number;
};

const roundDollar = (n: number) => Math.max(1, Math.round(n));

/**
 * Compute suggested ask & floor for SMS intake.
 * Real eBay sold comps always beat a model guess once MIN_COMPS is met.
 */
export function suggestSmsPricing(input: {
  existingAsk?: number | null;
  existingFloor?: number | null;
  comps?: CompStats | null;
  draftSuggested?: number | null;
  channels?: Channel[];
  defaultFloorPct?: number | null;
}): SmsPricing {
  const channels = (input.channels?.length ? input.channels : DEFAULT_SMS_CHANNELS).filter(
    (c) => !isConsignment(c)
  );
  const useComps = trustworthy(input.comps ?? null);
  const compBand = useComps && input.comps ? priceFromComps(input.comps) : null;

  const baseAsk =
    input.existingAsk && input.existingAsk > 0
      ? input.existingAsk
      : compBand?.suggested ?? (input.draftSuggested && input.draftSuggested > 0 ? input.draftSuggested : 40);

  const ask = roundDollar(baseAsk);
  const noFloor = input.existingFloor === 0 || input.defaultFloorPct === 0;
  const floorRatio =
    typeof input.defaultFloorPct === "number" &&
    input.defaultFloorPct >= 40 &&
    input.defaultFloorPct <= 99
      ? input.defaultFloorPct / 100
      : 0.8;
  const rawFloor = noFloor
    ? 0
    : input.existingFloor && input.existingFloor > 0
      ? input.existingFloor
      : compBand
        ? Math.min(ask, Math.max(compBand.low, ask * Math.min(floorRatio, 0.78)))
        : ask * floorRatio;
  const floor = noFloor ? 0 : Math.min(ask, roundDollar(rawFloor));

  let bestChannel: Channel = channels[0] ?? "depop";
  let bestNet = -Infinity;
  for (const ch of channels) {
    const net = projectedNet(ch, ask);
    if (net > bestNet) {
      bestNet = net;
      bestChannel = ch;
    }
  }
  if (!Number.isFinite(bestNet)) bestNet = projectedNet(bestChannel, ask);

  return {
    ask,
    floor,
    source: useComps ? "comps" : "estimate",
    compCount: input.comps?.n ?? 0,
    bestChannel,
    bestNet,
  };
}

/**
 * Floor-safe price markdown calculation for SMS DROP / LIQUIDATE commands.
 * Guarantees the resulting ask NEVER drops below `floor` (or $1).
 */
export function computePriceDrop(input: {
  currentAsk: number;
  floor: number | null;
  mode: "percent" | "dollars";
  amount: number;
}): { nextAsk: number; hitFloor: boolean; delta: number } {
  const safeAsk = Math.max(1, Math.round(input.currentAsk));
  const safeFloor = input.floor != null && input.floor > 0 ? Math.min(safeAsk, Math.round(input.floor)) : 1;
  const rawNext =
    input.mode === "percent"
      ? Math.round(safeAsk * (1 - input.amount / 100))
      : Math.round(safeAsk - input.amount);
  const clamped = Math.max(safeFloor, Math.min(safeAsk, rawNext));
  return {
    nextAsk: clamped,
    hitFloor: clamped === safeFloor && rawNext <= safeFloor && safeFloor > 1,
    delta: safeAsk - clamped,
  };
}

export function formatChannelList(channels: Channel[]): string {
  return channels
    .map((c) => {
      if (c === "facebook") return "FB";
      return CHANNEL_LABEL[c] ?? c;
    })
    .join(", ");
}

/** Crisp Rid.me-style SMS reply after photo intake or detail updates. */
export function formatIntakeReply(input: {
  title: string;
  brand?: string | null;
  size?: string | null;
  condition?: string | null;
  flaws?: string[];
  pricing: SmsPricing;
  questions: string[];
  channels: Channel[];
  checkingComps?: boolean;
  vaultPrompt?: string | null;
}): string {
  const bits = [input.size && `Size ${input.size}`, input.condition].filter(Boolean).join(", ");
  const header = bits ? `${input.title} (${bits})` : input.title;
  const flawLine =
    input.flaws && input.flaws.length > 0 ? `Flaws: ${input.flaws.slice(0, 2).join("; ")}.` : null;

  const priceNote =
    input.pricing.source === "comps"
      ? `${input.pricing.compCount} eBay sold comps`
      : input.checkingComps
        ? "AI est — checking eBay sold comps"
        : "AI est";

  const floorBit = input.pricing.floor > 0 ? ` / floor $${input.pricing.floor}` : " (no floor)";
  const priceLine = `Ask $${input.pricing.ask}${floorBit} (${priceNote}; nets ~$${input.pricing.bestNet.toFixed(0)} on ${CHANNEL_LABEL[input.pricing.bestChannel]}).`;

  const qs = input.questions.filter(Boolean).slice(0, 2);
  const qBlock = qs.length > 0 ? `Quick check:\n${qs.map((q) => `- ${q}`).join("\n")}` : null;

  const cta =
    qs.length > 0
      ? `Just let me know on those, or say the word if you want me to put it up on ${formatChannelList(input.channels)}.`
      : `Want me to put it up on ${formatChannelList(input.channels)}, or tweak the price or channels?`;

  return [header, flawLine, priceLine, qBlock, cta, input.vaultPrompt || null]
    .filter(Boolean)
    .join("\n");
}

export type JobBlockKind = "needs_login" | "needs_2fa" | "other";

/** Classify why a browser-node fill job paused so iMessage routes to Vault, 2FA relay, or live browser. */
export function classifyJobBlockKind(detail?: string | null): JobBlockKind {
  const s = (detail ?? "").trim();
  if (!s) return "other";
  if (/\b(2fa|two[\s-]?factor|verification\s+code|otp|one[\s-]?time\s+(?:code|passcode)|authenticator)\b/i.test(s)) {
    return "needs_2fa";
  }
  if (
    /\b(no saved vault|vault login|sign[\s-]?in|log[\s-]?in|logged out|not signed in|unauthenticated|authentication required|invalid password|wrong password|credentials|not connected)\b/i.test(
      s
    )
  ) {
    return "needs_login";
  }
  return "other";
}

/** Outbound SMS when a listing goes live or needs one tap in the browser node. */
export function formatJobNotification(input: {
  channel: Channel;
  title: string;
  status: FillJobStatus;
  url?: string | null;
  nodeUrl?: string | null;
  detail?: string | null;
}): string {
  const label = CHANNEL_LABEL[input.channel] ?? input.channel;
  if (input.status === "published") {
    return input.url
      ? `Live on ${label}: ${input.title}\n${input.url}`
      : `Live on ${label}: ${input.title}.`;
  }
  if (input.status === "needs_seller") {
    const detail = input.detail?.trim() || "";
    if (detail) {
      const link = input.nodeUrl ? `\nOpen cloud browser: ${input.nodeUrl}` : "";
      return `${label} blocked ${input.title}: ${detail}${link}`;
    }
    const link = input.nodeUrl ? ` Open cloud browser: ${input.nodeUrl}` : "";
    return `${label} needs your attention for ${input.title}.${link}`;
  }
  if (input.status === "failed") {
    return `Couldn't fill ${label} for ${input.title}${input.detail ? `: ${input.detail}` : ""}.`;
  }
  return `${label} update for ${input.title}: ${input.status}.`;
}

/** Outbound SMS when a buyer sends an offer or question that needs the seller. */
export function formatOfferSms(input: {
  itemTitle: string;
  channel: Channel;
  buyerHandle: string;
  offerAmount?: number | null;
  net?: number | null;
  floor?: number | null;
  suggestedCounter?: number | null;
  body?: string | null;
  autoAction?: string | null;
}): string {
  const label = CHANNEL_LABEL[input.channel] ?? input.channel;
  if (input.autoAction) {
    return `${input.autoAction} (${label} · ${input.itemTitle}).`;
  }
  if (input.offerAmount != null) {
    const netText = input.net != null ? `nets $${input.net.toFixed(2)}` : "";
    const floorText = input.floor != null ? ` vs $${input.floor.toFixed(0)} floor` : "";
    const econ = netText ? ` (${netText}${floorText})` : "";
    const counterHint =
      input.suggestedCounter != null
        ? `counter at $${Math.round(input.suggestedCounter)}`
        : "send a counter";
    return `${input.buyerHandle} offered $${input.offerAmount.toFixed(0)} on ${label} for ${input.itemTitle}${econ}. Want me to ${counterHint}, take it, or pass?`;
  }
  const snippet = (input.body ?? "").trim().slice(0, 180);
  return `${input.buyerHandle} on ${label} (${input.itemTitle}): "${snippet}" (auto-reply is off, tell me if you want me to send a reply).`;
}

export function formatOnboardingPrompt(): string {
  return "Hey! Welcome to Flock — are you starting from scratch with no resale accounts yet, or do you already sell on a few apps? Text a photo of anything you want to sell and I'll recommend the best marketplaces for it and get you set up.";
}

export function formatHelpSms(opts: { vaultUrl?: string | null; connectedCount?: number } = {}): string {
  if (!opts.connectedCount && opts.vaultUrl) {
    return `Hey! Just text me photos of anything you want to sell, or tell me which marketplaces you use so I can get them linked up in your encrypted Vault:\n${opts.vaultUrl}`;
  }
  return "Just text me like normal — send photos of anything you want to sell, ask to change prices or check what's live, or let me know when something sells.";
}
