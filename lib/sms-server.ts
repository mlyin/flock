import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { supabaseAdmin } from "./supabase/server";
import { GEMINI_FAST_MODEL, geminiConfigured, generateGeminiJson } from "./ai";
import {
  CATEGORIES,
  CONDITIONS,
  DEPARTMENTS,
  identifyGarment,
  type GarmentPhoto,
} from "./inference";
import { draftListings, type ListingDraft } from "./listing";
import { BUCKET, inboxKey } from "./intake";
import { applyDefaults, parseDefaults } from "./defaults";
import {
  CHANNEL_LABEL,
  computeFees,
  isConsignment,
  projectedNet,
  type Channel,
} from "./fees";
import { priceFromComps, trustworthy, type CompStats } from "./comps";
import {
  buildAutoOnboardSmsSummary,
  DEFAULT_AUTO_ONBOARD_CHANNELS,
} from "./auto-onboard";
import {
  rowToAutomationRules,
  validateAutomationRulesPatch,
  type AutomationRulesRow,
} from "./automation";
import { autoCreateMarketplaceAccountsForUser } from "./auto-onboard-server";
import { queueAutoCompsForItems } from "./auto-comps-server";
import { recommendChannelsForGarment } from "./channel-recommend";
import { defaultAliasDomain, sanitizeHandle } from "./identity";
import { judgeOffer, type Verdict } from "./negotiate";
import { draftReply } from "./negotiate-reply";
import { scoreOffer, type MessageRow } from "./offers";
import { provisionNode, provisionerConfigured } from "./nodes-server";
import { encryptToken, tokenEncryptionReady } from "./secrets";
import type { FillJobStatus } from "./nodes";
import {
  DEFAULT_SMS_CHANNELS,
  classifyJobBlockKind,
  computePriceDrop,
  extractPrices,
  formatChannelList,
  formatHelpSms,
  formatIntakeReply,
  formatJobNotification,
  formatOfferSms,
  formatOnboardingPrompt,
  parseSmsCommand,
  suggestSmsPricing,
} from "./sms";
import { extractOnboardingChannels, formatMarketplaceNames } from "./vault";
import { resolveHouseUserId } from "./house";
import { nodeTicketSigningSecret, signWebLoginTicket } from "./vault-server";
import {
  runConversationalSmsAgent,
  summarizeNetForChannels,
  type AgentHistoryMessage,
  type AgentStateSnapshot,
  type AgentToolExecutors,
} from "./sms-agent";
import {
  downloadTwilioMedia,
  isImageMedia,
  isPhoneAllowed,
  normalizePhone,
  sendSms,
  type InboundTwilioSms,
} from "./twilio";
import { normalizeImageUpload } from "./heic";
import { attachReferencePhotosForItem } from "./reference-photos-server";
import { recordFinalizedPickup, stripAptFromAddress } from "./google-calendar";
import { flockContactCardUrl, sendSendblueMessage, sendblueConfigured } from "./sendblue";
import {
  sanitizeMarketplaceReplyText,
  sanitizeOutboundText,
  type SellerNotifyMode,
} from "./seller-notify";

/**
 * Server-side Rid.me-style SMS/MMS orchestrator.
 *
 * Runs strictly under supabaseAdmin() (Twilio webhooks and node callbacks carry
 * no Supabase user session), so EVERY read and write scopes explicitly by
 * user_id / phone. Never import this from client components.
 */

type ContactRow = {
  id: string;
  phone: string;
  user_id: string;
  display_name: string | null;
  use_house_node: boolean;
  default_channels: Channel[];
  auto_negotiate: boolean;
  onboarding_stage?: "ask_channels" | "done" | null;
  notify_mode?: SellerNotifyMode | null;
  notify_on_replies?: boolean | null;
  saved_rules?: string[] | null;
};

const CONTACT_SELECT_BASE =
  "id, phone, user_id, display_name, use_house_node, default_channels, auto_negotiate, onboarding_stage";
const CONTACT_SELECT_FULL = `${CONTACT_SELECT_BASE}, notify_mode, notify_on_replies, saved_rules`;

function isMissingColumnError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return err.code === "42703" || /column .* does not exist/i.test(err.message ?? "");
}

function normalizeSellerPreferences(row: {
  notify_mode?: unknown;
  notify_on_replies?: unknown;
  saved_rules?: unknown;
} | null | undefined): {
  notifyMode: SellerNotifyMode;
  notifyOnReplies: boolean;
  savedRules: string[];
} {
  const notifyMode: SellerNotifyMode = row?.notify_mode === "deals_only" ? "deals_only" : "all";
  const notifyOnReplies =
    typeof row?.notify_on_replies === "boolean" ? row.notify_on_replies : true;
  const savedRules = Array.isArray(row?.saved_rules)
    ? row.saved_rules
        .filter((r): r is string => typeof r === "string")
        .map((r) => r.trim())
        .filter(Boolean)
        .slice(0, 25)
    : [];
  return { notifyMode, notifyOnReplies, savedRules };
}

function normalizeContactRow(raw: Record<string, unknown>): ContactRow {
  const prefs = normalizeSellerPreferences(raw);
  const rawChannels = Array.isArray(raw.default_channels)
    ? (raw.default_channels as Channel[])
    : [];
  return {
    ...(raw as unknown as ContactRow),
    default_channels: rawChannels.length > 0 ? rawChannels : DEFAULT_SMS_CHANNELS,
    notify_mode: prefs.notifyMode,
    notify_on_replies: prefs.notifyOnReplies,
    saved_rules: prefs.savedRules,
  };
}

type SessionRow = {
  id: string;
  phone: string;
  user_id: string;
  item_id: string | null;
  stage: string;
  pending_photo_ids: string[];
  pending_questions: string[];
  suggested_price: number | string | null;
  floor_price: number | string | null;
  channels: Channel[];
  last_offer_message_id: string | null;
};

type ItemRow = {
  id: string;
  user_id: string;
  sku: string;
  title: string;
  brand: string | null;
  category: string;
  size: string | null;
  sizes: Record<string, string> | null;
  style_code: string | null;
  fit: string | null;
  color: string | null;
  material: string | null;
  department: string | null;
  condition: string;
  flaws: string[] | null;
  measurements: Record<string, unknown> | null;
  notes: string | null;
  list_price: number | string | null;
  floor_price: number | string | null;
  cost_basis: number | string | null;
  comps: CompStats | null;
  comps_at?: string | null;
  sms_seller_phone: string | null;
  status: string;
};

const num = (v: number | string | null | undefined): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

function generatePairingToken(): string {
  const raw = randomBytes(18).toString("base64url").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return (raw + randomBytes(9).toString("hex").toUpperCase())
    .slice(0, 24)
    .match(/.{1,6}/g)!
    .join("-");
}

/** Look up or auto-register a phone contact under the house Flock account. */
export async function resolveSmsContact(phone: string): Promise<ContactRow | null> {
  const normalized = normalizePhone(phone);
  if (!normalized) return null;

  const admin = supabaseAdmin();
  let existingRes = await admin
    .from("sms_contacts")
    .select(CONTACT_SELECT_FULL)
    .eq("phone", normalized)
    .maybeSingle();

  if (existingRes.error && isMissingColumnError(existingRes.error)) {
    existingRes = await admin
      .from("sms_contacts")
      .select(CONTACT_SELECT_BASE)
      .eq("phone", normalized)
      .maybeSingle();
  }

  const existing = existingRes.data as Record<string, unknown> | null;
  if (existing) {
    await admin
      .from("sms_contacts")
      .update({ last_inbound_at: new Date().toISOString() })
      .eq("id", existing.id as string);
    return normalizeContactRow(existing);
  }

  const houseUserId = await resolveHouseUserId();
  if (!houseUserId) return null;

  let createdRes = await admin
    .from("sms_contacts")
    .insert({
      phone: normalized,
      user_id: houseUserId,
      use_house_node: true,
      default_channels: DEFAULT_SMS_CHANNELS,
      auto_negotiate: true,
      onboarding_stage: "ask_channels",
      last_inbound_at: new Date().toISOString(),
    })
    .select(CONTACT_SELECT_FULL)
    .single();

  if (createdRes.error && isMissingColumnError(createdRes.error)) {
    createdRes = await admin
      .from("sms_contacts")
      .select(CONTACT_SELECT_BASE)
      .eq("phone", normalized)
      .single();
  }

  if (createdRes.error || !createdRes.data) return null;
  return normalizeContactRow(createdRes.data as unknown as Record<string, unknown>);
}

async function logSms(input: {
  userId: string;
  sessionId?: string | null;
  phone: string;
  direction: "inbound" | "outbound";
  twilioSid?: string | null;
  body: string;
  mediaUrls?: string[];
}): Promise<{ id: string | null; duplicate: boolean }> {
  const { data, error } = await supabaseAdmin()
    .from("sms_messages")
    .insert({
      user_id: input.userId,
      session_id: input.sessionId ?? null,
      phone: input.phone,
      direction: input.direction,
      twilio_sid: input.twilioSid ?? null,
      body: input.body,
      media_urls: input.mediaUrls ?? [],
    })
    .select("id")
    .single();

  if (error) {
    // Unique constraint on sms_messages.twilio_sid (23505) means a concurrent
    // Sendblue/Twilio webhook delivery already claimed this message.
    if (error.code === "23505" || /duplicate key/i.test(error.message ?? "")) {
      return { id: null, duplicate: true };
    }
    console.warn("[flock/sms] logSms insert warning:", error.message);
    return { id: null, duplicate: false };
  }
  return { id: (data?.id as string) ?? null, duplicate: false };
}

/**
 * Inspect the last 60s of inbound photo messages for this phone so:
 *   1. Exact duplicate media_url re-deliveries (with a new Sendblue message_handle)
 *      are dropped outright — never double-acking or creating duplicate items.
 *   2. Multi-photo iMessage bursts (iOS sends each photo as a separate webhook
 *      1–3s apart) suppress the second "Got your photo..." ack and attach to the
 *      in-flight item instead of creating two items.
 */
async function checkRecentPhotoBurst(
  phone: string,
  excludeMessageId: string | null,
  incomingUrls: string[]
): Promise<{ exactDuplicateMedia: boolean; recentBurst: boolean }> {
  if (incomingUrls.length === 0) {
    return { exactDuplicateMedia: false, recentBurst: false };
  }
  const admin = supabaseAdmin();
  const since60s = new Date(Date.now() - 60_000).toISOString();
  const cutoff15s = Date.now() - 15_000;

  let query = admin
    .from("sms_messages")
    .select("id, media_urls, created_at")
    .eq("phone", phone)
    .eq("direction", "inbound")
    .gte("created_at", since60s)
    .order("created_at", { ascending: false })
    .limit(10);

  if (excludeMessageId) {
    query = query.neq("id", excludeMessageId);
  }

  const { data: recent } = await query;
  if (!recent?.length) return { exactDuplicateMedia: false, recentBurst: false };

  const incomingSet = new Set(incomingUrls);
  let exactDuplicateMedia = false;
  let recentBurst = false;

  for (const row of recent) {
    const urls = Array.isArray(row.media_urls) ? (row.media_urls as string[]) : [];
    if (urls.length === 0) continue;
    if (urls.some((u) => incomingSet.has(u))) {
      exactDuplicateMedia = true;
    }
    const ts = Date.parse(String(row.created_at ?? ""));
    if (Number.isFinite(ts) && ts >= cutoff15s) {
      recentBurst = true;
    }
  }

  return { exactDuplicateMedia, recentBurst };
}

export type InboundBurstRow = {
  id: string;
  body: string | null;
  created_at: string;
  direction?: "inbound" | "outbound";
};

const DEFAULT_INBOUND_COALESCE_MS = 2500;
const DEFAULT_INBOUND_COALESCE_WINDOW_MS = 15_000;

function getInboundCoalesceMs(): number {
  const raw = process.env.FLOCK_SMS_COALESCE_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(15_000, Math.round(parsed));
    }
  }
  return DEFAULT_INBOUND_COALESCE_MS;
}

/**
 * Pure helper to debounce rapid multi-text inbound SMS/iMessage bursts.
 *
 * Given recent rows for a phone (optionally including outbound boundaries)
 * around `currentId` within `windowMs` (default 15_000ms):
 *   - If ANY inbound row exists after `currentId` (later `created_at`, or same
 *     `created_at` with lexicographically larger `id`) within `windowMs` before
 *     an outbound message, returns `{ shouldYield: true, combinedBody: "" }` so
 *     the earlier webhook yields silently.
 *   - Otherwise combines all consecutive inbound rows in the burst (since the
 *     last outbound message, within `windowMs`) joined by "\n".
 */
export function coalesceInboundBurst(
  rows: Array<InboundBurstRow>,
  currentId: string,
  windowMs = DEFAULT_INBOUND_COALESCE_WINDOW_MS
): { shouldYield: boolean; combinedBody: string } {
  if (!rows.length || !currentId) {
    return { shouldYield: false, combinedBody: "" };
  }

  const parseTs = (iso: string): number => {
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : 0;
  };

  const sorted = [...rows].sort((a, b) => {
    const diff = parseTs(a.created_at) - parseTs(b.created_at);
    if (diff !== 0) return diff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const currentIdx = sorted.findIndex((r) => r.id === currentId);
  if (currentIdx === -1) {
    return { shouldYield: false, combinedBody: "" };
  }

  const currentRow = sorted[currentIdx];
  const currentTs = parseTs(currentRow.created_at);

  for (let i = currentIdx + 1; i < sorted.length; i++) {
    const next = sorted[i];
    if (next.direction === "outbound") break;
    const nextTs = parseTs(next.created_at);
    if (nextTs - currentTs > windowMs) break;
    if ((next.body ?? "").trim().length > 0) {
      return { shouldYield: true, combinedBody: "" };
    }
  }

  const burst: InboundBurstRow[] = [currentRow];
  for (let i = currentIdx - 1; i >= 0; i--) {
    const prev = sorted[i];
    if (prev.direction === "outbound") break;
    const prevTs = parseTs(prev.created_at);
    if (currentTs - prevTs > windowMs) break;
    burst.unshift(prev);
  }

  const combinedBody = burst
    .map((r) => (r.body ?? "").trim())
    .filter(Boolean)
    .join("\n");

  return { shouldYield: false, combinedBody };
}

const webChatDeliveryCtx = new AsyncLocalStorage<{ skipSmsPush: boolean }>();

async function sendAndLogSms(
  userId: string,
  phone: string,
  body: string,
  sessionId?: string | null
) {
  const cleanBody = sanitizeOutboundText(body);
  const skipPush =
    Boolean(webChatDeliveryCtx.getStore()?.skipSmsPush) || phone.startsWith("web:");
  const sent = skipPush
    ? { ok: true as const, sid: null }
    : await sendSms(phone, cleanBody);
  await logSms({
    userId,
    sessionId,
    phone,
    direction: "outbound",
    twilioSid: sent.ok && sent.sid ? sent.sid : null,
    body: cleanBody,
  });
  return sent;
}

async function getLatestActiveSession(phone: string, userId: string): Promise<SessionRow | null> {
  const { data } = await supabaseAdmin()
    .from("sms_sessions")
    .select(
      "id, phone, user_id, item_id, stage, pending_photo_ids, pending_questions, suggested_price, floor_price, channels, last_offer_message_id"
    )
    .eq("phone", phone)
    .eq("user_id", userId)
    .not("stage", "in", "(sold,cancelled)")
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  return (data as unknown as SessionRow | null) ?? null;
}

async function getItemById(userId: string, itemId: string): Promise<ItemRow | null> {
  const { data } = await supabaseAdmin()
    .from("items")
    .select(
      "id, user_id, sku, title, brand, category, size, sizes, style_code, fit, color, material, department, condition, flaws, measurements, notes, list_price, floor_price, cost_basis, comps, comps_at, sms_seller_phone, status"
    )
    .eq("id", itemId)
    .eq("user_id", userId)
    .maybeSingle();

  return (data as unknown as ItemRow | null) ?? null;
}

/**
 * Apply freeform seller answers ("size L, minor pilling on cuffs, ask 85")
 * onto a draft item using strict JSON extraction. Never invents unstated fields.
 */
async function extractSellerCorrections(
  item: ItemRow,
  questions: string[],
  sellerText: string
): Promise<{
  brand?: string;
  size?: string;
  condition?: (typeof CONDITIONS)[number];
  department?: (typeof DEPARTMENTS)[number];
  category?: (typeof CATEGORIES)[number];
  color?: string;
  material?: string;
  addFlaws?: string[];
  clearFlaws?: boolean;
  notes?: string;
  askPrice?: number;
  floorPrice?: number;
}> {
  const prices = extractPrices(sellerText);

  if (!geminiConfigured()) {
    return {
      notes: sellerText,
      askPrice: prices.ask,
      floorPrice: prices.floor,
    };
  }

  const schema = {
    type: "object",
    additionalProperties: false,
    required: [
      "brand",
      "size",
      "condition",
      "department",
      "category",
      "color",
      "material",
      "addFlaws",
      "clearFlaws",
      "notes",
      "askPrice",
      "floorPrice",
    ],
    properties: {
      brand: { type: "string", description: "Only if seller explicitly stated/corrected brand, else empty string." },
      size: { type: "string", description: "Only if seller explicitly stated size, else empty string." },
      condition: { type: "string", enum: [...CONDITIONS, ""], description: "Only if seller explicitly stated condition." },
      department: { type: "string", enum: [...DEPARTMENTS, ""], description: "Only if seller stated men/women/unisex/kids." },
      category: { type: "string", enum: [...CATEGORIES, ""], description: "Only if seller corrected item category." },
      color: { type: "string", description: "Only if seller stated color, else empty string." },
      material: { type: "string", description: "Only if seller stated material, else empty string." },
      addFlaws: {
        type: "array",
        items: { type: "string" },
        description: "Specific flaws seller disclosed. Empty array if none mentioned.",
      },
      clearFlaws: {
        type: "boolean",
        description: "True ONLY if seller explicitly said 'no flaws' / 'mint' / 'clean'.",
      },
      notes: { type: "string", description: "Extra factual details seller gave (measurements, purchase context) not fitting another field." },
      askPrice: { type: "number", description: "Asking/list price if seller stated one, else 0." },
      floorPrice: { type: "number", description: "Minimum/floor price if seller stated one, else 0." },
    },
  } as const;

  try {
    const out = await generateGeminiJson<{
      brand: string;
      size: string;
      condition: string;
      department: string;
      category: string;
      color: string;
      material: string;
      addFlaws: string[];
      clearFlaws: boolean;
      notes: string;
      askPrice: number;
      floorPrice: number;
    }>({
      model: GEMINI_FAST_MODEL,
      system:
        "Extract ONLY facts explicitly stated in the seller's text message to update a resale listing. Leave every unmentioned field empty or 0. Never guess or invent facts.",
      parts: [
        {
          text: [
            `Current item: ${item.title} | brand: ${item.brand ?? "unknown"} | size: ${item.size ?? "unknown"} | condition: ${item.condition}`,
            questions.length ? `Questions asked: ${questions.join(" ; ")}` : null,
            `Seller replied: "${sellerText}"`,
          ]
            .filter(Boolean)
            .join("\n"),
        },
      ],
      schema: schema as unknown as Record<string, unknown>,
      maxOutputTokens: 600,
      temperature: 0.1,
    });
    const parsed = out.data;
    return {
      brand: parsed.brand.trim() || undefined,
      size: parsed.size.trim() || undefined,
      condition: CONDITIONS.includes(parsed.condition as (typeof CONDITIONS)[number])
        ? (parsed.condition as (typeof CONDITIONS)[number])
        : undefined,
      department: DEPARTMENTS.includes(parsed.department as (typeof DEPARTMENTS)[number])
        ? (parsed.department as (typeof DEPARTMENTS)[number])
        : undefined,
      category: CATEGORIES.includes(parsed.category as (typeof CATEGORIES)[number])
        ? (parsed.category as (typeof CATEGORIES)[number])
        : undefined,
      color: parsed.color.trim() || undefined,
      material: parsed.material.trim() || undefined,
      addFlaws: parsed.addFlaws.filter((f) => f && f.trim().length > 0),
      clearFlaws: parsed.clearFlaws,
      notes: parsed.notes.trim() || undefined,
      askPrice: prices.ask ?? (parsed.askPrice > 0 ? parsed.askPrice : undefined),
      floorPrice: prices.floor ?? (parsed.floorPrice > 0 ? parsed.floorPrice : undefined),
    };
  } catch {
    return { notes: sellerText, askPrice: prices.ask, floorPrice: prices.floor };
  }
}

/** Build plain-spoken Facebook Marketplace copy from the item record (no hashtags). */
function buildFacebookCopy(item: ItemRow): { title: string; description: string } {
  const alreadyNamed =
    item.brand && item.title
      ? item.title.toLowerCase().includes(item.brand.toLowerCase())
      : false;
  const titleParts = [
    !alreadyNamed ? item.brand : null,
    item.title,
    item.size ? `Size ${item.size}` : null,
  ].filter(Boolean);
  const title = titleParts.join(" ").replace(/\s+/g, " ").trim().slice(0, 95) || item.title;
  const flaws = (item.flaws ?? []).filter(Boolean);
  const lines = [
    `${title} - ${item.condition} condition.`,
    item.color ? `Color: ${item.color}` : null,
    item.material ? `Material: ${item.material}` : null,
    flaws.length ? `Flaws: ${flaws.join("; ")}.` : null,
    item.notes ? item.notes : null,
  ].filter(Boolean);
  return { title, description: lines.join("\n") };
}

/** Draft listings across all selected fillable channels and enqueue fill_jobs. */
async function draftAndQueueChannels(
  userId: string,
  item: ItemRow,
  channels: Channel[],
  askPrice: number
): Promise<{ queued: Channel[]; skipped: Channel[]; hasNode: boolean }> {
  const admin = supabaseAdmin();
  const targetChannels = channels.filter((c) => !isConsignment(c));
  const finalChannels = targetChannels.length > 0 ? targetChannels : DEFAULT_SMS_CHANNELS;

  let draft: ListingDraft | null = null;
  let model = "sms-template";
  try {
    const out = await draftListings({
      title: item.title,
      brand: item.brand,
      category: item.category,
      size: item.size,
      color: item.color,
      material: item.material,
      condition: item.condition,
      flaws: Array.isArray(item.flaws) ? item.flaws : [],
      notes: item.notes,
    });
    draft = out.draft;
    model = out.model;
  } catch {
    // Graceful fallback if model call fails — still produce honest factual copy.
    draft = null;
  }

  const { data: defaultsRow } = await admin
    .from("listing_defaults")
    .select("footer, preamble, per_channel")
    .eq("user_id", userId)
    .maybeSingle();
  const defaults = parseDefaults(defaultsRow);

  const fb = buildFacebookCopy(item);
  const now = new Date().toISOString();

  // Read existing listings so we never overwrite a live/sold listing's status or price.
  const { data: existingListings } = await admin
    .from("listings")
    .select("id, channel, status")
    .eq("user_id", userId)
    .eq("item_id", item.id);

  const byChannel = new Map<string, { id: string; status: string }>();
  for (const row of existingListings ?? []) {
    byChannel.set(row.channel as string, { id: row.id as string, status: row.status as string });
  }

  const draftListingIds: Array<{ id: string; channel: Channel }> = [];
  const skipped: Channel[] = [];

  for (const channel of finalChannels) {
    const existing = byChannel.get(channel);
    if (existing && existing.status !== "draft") {
      skipped.push(channel);
      continue;
    }

    let title = fb.title;
    let description = fb.description;
    let draftMeta: Record<string, unknown> = {};

    if (draft) {
      if (channel === "ebay") {
        title = draft.ebay.title;
        description = draft.ebay.description;
        draftMeta = { category: draft.ebay.category, specifics: draft.ebay.specifics, price: draft.price };
      } else if (channel === "depop") {
        title = draft.depop.title;
        description = draft.depop.description;
        draftMeta = { tags: draft.depop.tags, price: draft.price };
      } else if (channel === "grailed") {
        title = draft.grailed.title;
        description = draft.grailed.description;
        draftMeta = { price: draft.price };
      } else if (channel === "poshmark") {
        title = draft.poshmark.title;
        description = draft.poshmark.description;
        draftMeta = { price: draft.price };
      } else if (channel === "vinted" || channel === "mercari") {
        title = draft.vinted.title;
        description = draft.vinted.description;
        draftMeta = { price: draft.price };
      } else if (channel === "facebook") {
        title = draft.facebook.title;
        description = draft.facebook.description;
        draftMeta = { price: draft.price };
      }
    }

    const row = {
      user_id: userId,
      item_id: item.id,
      channel,
      title,
      description: applyDefaults(description, defaults, channel),
      price: askPrice,
      status: "draft" as const,
      draft: draftMeta,
      drafted_by: model,
      drafted_at: now,
    };

    if (existing) {
      await admin.from("listings").update(row).eq("id", existing.id).eq("user_id", userId);
      draftListingIds.push({ id: existing.id, channel });
    } else {
      const { data: inserted } = await admin
        .from("listings")
        .insert(row)
        .select("id")
        .single();
      if (inserted?.id) draftListingIds.push({ id: inserted.id as string, channel });
    }
  }

  // Check if there is an active browser node ready to claim jobs.
  const { data: node } = await admin
    .from("nodes")
    .select("id, status")
    .eq("user_id", userId)
    .in("status", ["ready", "paused"])
    .maybeSingle();

  const queued: Channel[] = [];
  for (const { id: listingId, channel } of draftListingIds) {
    const { error } = await admin.from("fill_jobs").insert({
      user_id: userId,
      listing_id: listingId,
      channel,
    });
    if (!error) {
      queued.push(channel);
    } else if (error.code === "23505") {
      // Unique partial index rejects a second open job. If the existing job is
      // paused in `needs_seller` or `failed`, re-queue it so texting "retry"
      // actually runs it again instead of silently sitting paused.
      await admin
        .from("fill_jobs")
        .update({
          status: "queued",
          node_id: null,
          error: null,
          outcome: null,
          report_id: null,
          claimed_at: null,
          finished_at: null,
        })
        .eq("listing_id", listingId)
        .eq("user_id", userId)
        .in("status", ["needs_seller", "failed"]);
      queued.push(channel);
    } else {
      skipped.push(channel);
    }
  }

  return { queued, skipped, hasNode: Boolean(node && node.status === "ready") };
}

/**
 * Synchronous fast-path check vs. async media pipeline.
 *
 * Returns { immediateReply, asyncWork } so /api/sms/inbound can reply to Twilio
 * inside 1 second and let Next.js `after()` complete MMS vision + drafting
 * without tripping Twilio's 15-second webhook timeout.
 */
export async function prepareInboundSms(inbound: InboundTwilioSms): Promise<{
  immediateReply: string | null;
  asyncWork?: () => Promise<void>;
}> {
  if (!isPhoneAllowed(inbound.from)) {
    return {
      immediateReply: "Flock SMS is currently in private beta. Ask Matthew to add your number.",
    };
  }

  const contact = await resolveSmsContact(inbound.from);
  if (!contact) {
    return {
      immediateReply:
        "Flock SMS isn't connected to a house account yet (FLOCK_HOUSE_USER_ID / house node missing).",
    };
  }

  const admin = supabaseAdmin();

  const activeSession = await getLatestActiveSession(contact.phone, contact.user_id);

  // Atomically claim this inbound message via the unique index on sms_messages.twilio_sid.
  // Concurrent webhook retries race cleanly on 23505 instead of passing a SELECT check twice.
  const claim = await logSms({
    userId: contact.user_id,
    sessionId: activeSession?.id ?? null,
    phone: contact.phone,
    direction: "inbound",
    twilioSid: inbound.sid,
    body: inbound.body,
    mediaUrls: inbound.media.map((m) => m.url),
  });
  if (claim.duplicate) {
    return { immediateReply: null };
  }

  // 1. Photo(s) attached -> kick off vision intake asynchronously so webhooks never time out.
  const imageMedia = inbound.media.filter((m) => isImageMedia(m.contentType));
  if (imageMedia.length > 0) {
    if (contact.onboarding_stage === "ask_channels") {
      await admin
        .from("sms_contacts")
        .update({ onboarding_stage: "done" })
        .eq("id", contact.id);
    }
    const burst = await checkRecentPhotoBurst(
      contact.phone,
      claim.id,
      imageMedia.map((m) => m.url)
    );
    if (burst.exactDuplicateMedia) {
      return { immediateReply: null };
    }

    const ackText = burst.recentBurst
      ? null
      : imageMedia.length === 1
        ? "Got your photo - identifying the item and checking prices now..."
        : `Got your ${imageMedia.length} photos - identifying the item and checking prices now...`;

    if (ackText) {
      await logSms({
        userId: contact.user_id,
        sessionId: activeSession?.id ?? null,
        phone: contact.phone,
        direction: "outbound",
        body: ackText,
      });
    }

    return {
      immediateReply: ackText,
      asyncWork: async () => {
        await processMediaIntake(contact, activeSession, imageMedia, inbound.body, {
          fromBurst: burst.recentBurst,
        });
      },
    };
  }

  // Check if any Vault account is currently waiting on a 2FA code so a bare
  // 6-digit reply ("482910") routes cleanly to Vault verification.
  let hasPending2fa = false;
  try {
    const { count } = await admin
      .from("vault_credentials")
      .select("id", { count: "exact", head: true })
      .eq("user_id", contact.user_id)
      .eq("session_status", "needs_2fa");
    hasPending2fa = (count ?? 0) > 0;
  } catch {
    // Migration 0041 may not be applied yet; stay backwards-compatible.
  }

  // 2. Text-only message -> parse intent.
  const cmd = parseSmsCommand(inbound.body, {
    hasPendingOffer: Boolean(activeSession?.last_offer_message_id),
    hasPending2fa,
    currentChannels: activeSession?.channels ?? contact.default_channels,
  });

  if (cmd.kind === "verify_code") {
    const reply = await handleVerifyCode(contact, cmd.code, cmd.channel);
    await logSms({ userId: contact.user_id, sessionId: activeSession?.id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  // Primary Instinct-style conversational agent: understands natural human texts
  // with full multi-turn memory and deterministic server tools - zero command
  // syntax required. Falls back cleanly if GEMINI_API_KEY is unset.
  if (geminiConfigured()) {
    const isWebChat = Boolean(webChatDeliveryCtx.getStore());
    return {
      immediateReply: null,
      asyncWork: async () => {
        let messageText = inbound.body;
        let excludeIds: string[] = claim.id ? [claim.id] : [];

        // Coalesce rapid multi-text iMessage/SMS bursts (2.5s debounce per phone),
        // skipped during synchronous Web Chat turns.
        const coalesceMs = getInboundCoalesceMs();
        if (!isWebChat && !webChatDeliveryCtx.getStore() && claim.id && coalesceMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, coalesceMs));
          try {
            const { data: recentMsgs } = await admin
              .from("sms_messages")
              .select("id, direction, body, media_urls, created_at")
              .eq("phone", contact.phone)
              .eq("user_id", contact.user_id)
              .order("created_at", { ascending: false })
              .limit(20);

            const ordered = (
              (recentMsgs ?? []) as Array<{
                id: string;
                direction: "inbound" | "outbound";
                body: string | null;
                media_urls: unknown;
                created_at: string;
              }>
            )
              .filter((r) => {
                if (r.direction === "outbound") return true;
                if (r.id === claim.id) return true;
                const hasMedia = Array.isArray(r.media_urls) && r.media_urls.length > 0;
                return !hasMedia;
              })
              .reverse();

            const burst = coalesceInboundBurst(ordered, claim.id);
            if (burst.shouldYield) {
              return;
            }
            if (burst.combinedBody) {
              messageText = burst.combinedBody;
              const curIdx = ordered.findIndex((r) => r.id === claim.id);
              if (curIdx >= 0) {
                const curTs = Date.parse(ordered[curIdx].created_at);
                const ids = [claim.id];
                for (let j = curIdx - 1; j >= 0; j--) {
                  const prev = ordered[j];
                  if (prev.direction === "outbound") break;
                  const prevTs = Date.parse(prev.created_at);
                  if (
                    Number.isFinite(curTs) &&
                    Number.isFinite(prevTs) &&
                    curTs - prevTs > DEFAULT_INBOUND_COALESCE_WINDOW_MS
                  ) {
                    break;
                  }
                  ids.push(prev.id);
                }
                excludeIds = ids;
              }
            }
          } catch (err) {
            console.warn("[flock/sms] inbound coalesce check failed, continuing normally:", err);
          }
        }

        const freshSession =
          (await getLatestActiveSession(contact.phone, contact.user_id)) ?? activeSession;
        await runAgentTurn(contact, freshSession, messageText, excludeIds);
      },
    };
  }

  // First-time conversational onboarding ("Hey! Where do you want to sell clothes?")
  // Lets new sellers reply naturally ("depop, mercari, vinted, therealreal") and
  // jump straight into one-time Vault sign-in without ever typing LOGIN or VAULT.
  if (
    contact.onboarding_stage === "ask_channels" &&
    !activeSession?.item_id &&
    !["web_login", "status", "vault_setup", "connect_own", "use_house", "cancel"].includes(cmd.kind)
  ) {
    let connectedCount = 0;
    try {
      const { count } = await admin
        .from("vault_credentials")
        .select("id", { count: "exact", head: true })
        .eq("user_id", contact.user_id)
        .in("session_status", ["saved", "signing_in", "connected"]);
      connectedCount = count ?? 0;
    } catch {
      connectedCount = 0;
    }

    if (connectedCount === 0) {
      const picked = extractOnboardingChannels(inbound.body);
      if (picked.length > 0) {
        const reply = await completeOnboardingSelection(contact, picked);
        await logSms({ userId: contact.user_id, phone: contact.phone, direction: "outbound", body: reply });
        return { immediateReply: reply };
      }
      const prompt = formatOnboardingPrompt();
      await logSms({ userId: contact.user_id, phone: contact.phone, direction: "outbound", body: prompt });
      return { immediateReply: prompt };
    }
  }

  if (cmd.kind === "help") {
    let connectedCount = 0;
    try {
      const { count } = await admin
        .from("vault_credentials")
        .select("id", { count: "exact", head: true })
        .eq("user_id", contact.user_id)
        .in("session_status", ["saved", "signing_in", "connected"]);
      connectedCount = count ?? 0;
    } catch {
      connectedCount = 0;
    }
    const vaultUrl = connectedCount === 0 ? await mintFirstPartyLink(contact, "/vault") : null;
    const reply = formatHelpSms({ vaultUrl, connectedCount });
    await logSms({ userId: contact.user_id, sessionId: activeSession?.id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  if (cmd.kind === "status") {
    const reply = await buildStatusReply(contact);
    await logSms({ userId: contact.user_id, sessionId: activeSession?.id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  if (cmd.kind === "vault_setup") {
    const reply = await handleVaultSetup(contact);
    await logSms({ userId: contact.user_id, sessionId: activeSession?.id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  if (cmd.kind === "web_login") {
    const reply = await handleWebLogin(contact);
    await logSms({ userId: contact.user_id, sessionId: activeSession?.id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  if (cmd.kind === "use_house") {
    const houseUserId = await resolveHouseUserId();
    if (!houseUserId) {
      const reply = "No house account is configured yet.";
      await logSms({ userId: contact.user_id, phone: contact.phone, direction: "outbound", body: reply });
      return { immediateReply: reply };
    }
    await admin
      .from("sms_contacts")
      .update({ user_id: houseUserId, use_house_node: true })
      .eq("id", contact.id);
    const reply = "Switched back to house accounts. Text a photo anytime to list an item.";
    await logSms({ userId: houseUserId, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  if (cmd.kind === "connect_own") {
    return {
      immediateReply: "Setting up your private Flock Vault & cloud browser now - I'll text you a 1-click link shortly...",
      asyncWork: async () => {
        await provisionPersonalNodeForSms(contact);
      },
    };
  }

  if (cmd.kind === "cancel") {
    if (activeSession) {
      await admin
        .from("sms_sessions")
        .update({ stage: "cancelled", updated_at: new Date().toISOString() })
        .eq("id", activeSession.id);
    }
    const reply = "Cancelled that draft. Text a new photo whenever you're ready.";
    await logSms({ userId: contact.user_id, sessionId: activeSession?.id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  // Offer decision commands
  if (
    cmd.kind === "accept_offer" ||
    cmd.kind === "counter_offer" ||
    cmd.kind === "decline_offer"
  ) {
    const reply = await handleOfferResponse(contact, activeSession, cmd);
    await logSms({ userId: contact.user_id, sessionId: activeSession?.id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  // Mark sold -> record sale + auto-delist siblings
  if (cmd.kind === "mark_sold") {
    const reply = await handleMarkSold(contact, activeSession, cmd);
    await logSms({ userId: contact.user_id, sessionId: activeSession?.id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  if (!activeSession || !activeSession.item_id) {
    // Even after onboarding, naming marketplaces with no active draft updates
    // preferred channels and opens one-time Vault sign-in directly.
    const picked = extractOnboardingChannels(inbound.body);
    if (picked.length > 0) {
      const reply = await completeOnboardingSelection(contact, picked);
      await logSms({ userId: contact.user_id, phone: contact.phone, direction: "outbound", body: reply });
      return { immediateReply: reply };
    }

    // Saying "yes" with no active draft and zero connected accounts creates
    // managed marketplace accounts automatically in one step.
    if (cmd.kind === "confirm") {
      let connectedCount = 0;
      try {
        const { count } = await admin
          .from("vault_credentials")
          .select("id", { count: "exact", head: true })
          .eq("user_id", contact.user_id)
          .eq("session_status", "connected");
        connectedCount = count ?? 0;
      } catch {
        connectedCount = 0;
      }

      if (connectedCount === 0) {
        const channelsToUse =
          contact.default_channels && contact.default_channels.length > 0
            ? contact.default_channels
            : DEFAULT_AUTO_ONBOARD_CHANNELS;
        const created = await autoCreateMarketplaceAccountsForUser({
          userId: contact.user_id,
          channels: channelsToUse,
          displayNameHint: contact.display_name,
          source: "sms_yes_fallback",
        });

        let reply: string;
        if (!created.ok) {
          reply = `Couldn't auto-create your accounts yet: ${created.error}`;
        } else {
          await admin
            .from("sms_contacts")
            .update({ onboarding_stage: "done" })
            .eq("id", contact.id);

          let spinningUpNode = false;
          if (!created.hasReadyNode && !contact.use_house_node) {
            spinningUpNode = true;
            void provisionPersonalNodeForSms(contact);
          }

          const identityUrl = await mintFirstPartyLink(contact, "/identity");
          reply = buildAutoOnboardSmsSummary({
            handle: created.handle,
            aliasDomain: created.aliasDomain,
            queued: created.queued,
            alreadyConnected: created.alreadyConnected,
            hasReadyNode: created.hasReadyNode,
            spinningUpNode,
            identityUrl,
          });
        }

        await logSms({ userId: contact.user_id, phone: contact.phone, direction: "outbound", body: reply });
        return { immediateReply: reply };
      }
    }

    const reply =
      "Text a photo of what you want to sell to get started, or reply with marketplaces (like Depop, Mercari, Vinted, The RealReal) to connect or auto-create accounts.";
    await logSms({ userId: contact.user_id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  const item = await getItemById(contact.user_id, activeSession.item_id);
  if (!item) {
    const reply = "Couldn't find that item anymore - text a fresh photo to start a new one.";
    await logSms({ userId: contact.user_id, sessionId: activeSession.id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  if (cmd.kind === "set_channels") {
    await admin
      .from("sms_sessions")
      .update({ channels: cmd.channels, updated_at: new Date().toISOString() })
      .eq("id", activeSession.id);
    const reply = `Updated channels to ${formatChannelList(cmd.channels)}. Text YES to list, or adjust price.`;
    await logSms({ userId: contact.user_id, sessionId: activeSession.id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  if (cmd.kind === "set_price") {
    const currentAsk = num(activeSession.suggested_price) ?? num(item.list_price) ?? 40;
    const nextAsk = cmd.ask ?? currentAsk;
    const nextFloor = Math.min(nextAsk, cmd.floor ?? num(activeSession.floor_price) ?? Math.round(nextAsk * 0.8));

    await admin
      .from("items")
      .update({ list_price: nextAsk, floor_price: nextFloor })
      .eq("id", item.id)
      .eq("user_id", contact.user_id);
    await admin
      .from("sms_sessions")
      .update({ suggested_price: nextAsk, floor_price: nextFloor, updated_at: new Date().toISOString() })
      .eq("id", activeSession.id);

    const channels = activeSession.channels?.length ? activeSession.channels : contact.default_channels;
    const pricing = suggestSmsPricing({ existingAsk: nextAsk, existingFloor: nextFloor, comps: item.comps, channels });
    const reply = `Updated: Ask $${pricing.ask} / floor $${pricing.floor} (nets ~$${pricing.bestNet.toFixed(0)} on ${CHANNEL_LABEL[pricing.bestChannel]}). Text YES to list on ${formatChannelList(channels)}.`;
    await logSms({ userId: contact.user_id, sessionId: activeSession.id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  if (cmd.kind === "drop_price" || cmd.kind === "liquidate") {
    const currentAsk = num(activeSession.suggested_price) ?? num(item.list_price) ?? 40;
    const currentFloor = num(activeSession.floor_price) ?? num(item.floor_price) ?? Math.round(currentAsk * 0.8);
    const channels =
      cmd.kind === "liquidate"
        ? DEFAULT_SMS_CHANNELS
        : activeSession.channels?.length
          ? activeSession.channels
          : contact.default_channels;

    const dropResult =
      cmd.kind === "liquidate"
        ? {
            nextAsk: Math.max(1, Math.round(currentFloor)),
            hitFloor: true,
            delta: Math.max(0, Math.round(currentAsk) - Math.round(currentFloor)),
          }
        : computePriceDrop({
            currentAsk,
            floor: currentFloor,
            mode: cmd.mode,
            amount: cmd.amount,
          });

    await admin
      .from("items")
      .update({ list_price: dropResult.nextAsk, floor_price: currentFloor })
      .eq("id", item.id)
      .eq("user_id", contact.user_id);
    await admin
      .from("listings")
      .update({ price: dropResult.nextAsk })
      .eq("item_id", item.id)
      .eq("user_id", contact.user_id)
      .in("status", ["draft", "live"]);
    await admin
      .from("sms_sessions")
      .update({
        suggested_price: dropResult.nextAsk,
        floor_price: currentFloor,
        channels,
        updated_at: new Date().toISOString(),
      })
      .eq("id", activeSession.id);

    const pricing = suggestSmsPricing({
      existingAsk: dropResult.nextAsk,
      existingFloor: currentFloor,
      comps: item.comps,
      channels,
    });
    const floorTag = dropResult.hitFloor ? " (at floor)" : "";
    const modePrefix =
      cmd.kind === "liquidate"
        ? `Liquidation mode for ${item.title}: dropped $${Math.round(currentAsk)} -> $${pricing.ask}${floorTag} and widened to ${formatChannelList(channels)}`
        : `Dropped ${item.title}: $${Math.round(currentAsk)} -> $${pricing.ask}${floorTag}`;
    const reply = `${modePrefix} (nets ~$${pricing.bestNet.toFixed(0)} on ${CHANNEL_LABEL[pricing.bestChannel]}). Text YES to post/re-queue.`;
    await logSms({ userId: contact.user_id, sessionId: activeSession.id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  if (cmd.kind === "confirm") {
    const ask = cmd.ask ?? num(activeSession.suggested_price) ?? num(item.list_price) ?? 40;
    const floor = Math.min(ask, cmd.floor ?? num(activeSession.floor_price) ?? num(item.floor_price) ?? Math.round(ask * 0.8));
    const channels = activeSession.channels?.length ? activeSession.channels : contact.default_channels;

    return {
      immediateReply: `On it - writing listings for ${item.title} at $${ask} (floor $${floor}) and queueing ${formatChannelList(channels)}...`,
      asyncWork: async () => {
        await admin
          .from("items")
          .update({ list_price: ask, floor_price: floor, review_state: "confirmed" })
          .eq("id", item.id)
          .eq("user_id", contact.user_id);

        const refreshed = (await getItemById(contact.user_id, item.id)) ?? item;
        const { queued, hasNode } = await draftAndQueueChannels(contact.user_id, refreshed, channels, ask);

        await admin
          .from("sms_sessions")
          .update({
            stage: "queued",
            suggested_price: ask,
            floor_price: floor,
            channels: queued.length ? queued : channels,
            updated_at: new Date().toISOString(),
          })
          .eq("id", activeSession.id);

        let vaultNote = "";
        if (queued.length > 0) {
          try {
            const { data: creds } = await admin
              .from("vault_credentials")
              .select("channel, session_status")
              .eq("user_id", contact.user_id)
              .in("channel", queued);
            const savedSet = new Set(
              (creds ?? [])
                .filter((r) => r.session_status !== "failed")
                .map((r) => r.channel as Channel)
            );
            const missingChannels = queued.filter((ch) => !savedSet.has(ch));
            if (missingChannels.length > 0) {
              const vaultLink = await mintFirstPartyLink(
                contact,
                `/vault?connect=${missingChannels.join(",")}`
              );
              if (vaultLink) {
                vaultNote = `\n\nMissing saved login for ${formatChannelList(missingChannels)} — tap once to add to your encrypted Vault and your agent will sign in, cache the session, and finish listing automatically:\n${vaultLink}`;
              }
            }
          } catch {
            // Migration 0041 may not be applied yet; degrade cleanly.
          }
        }

        const baseMsg = hasNode
          ? `Queued ${item.title} ($${ask} / floor $${floor}) on ${formatChannelList(queued)}. I'll text you live links as each posts.`
          : `Drafted & queued ${item.title} ($${ask} / floor $${floor}) on ${formatChannelList(queued)}. Note: no browser node is currently online, so it will auto-post as soon as the node starts.`;
        await sendAndLogSms(contact.user_id, contact.phone, `${baseMsg}${vaultNote}`, activeSession.id);
      },
    };
  }

  // Freeform reply while a buyer message/question is awaiting seller input -> forward as reply task
  if (activeSession.last_offer_message_id) {
    const { data: pendingMsg } = await admin
      .from("messages")
      .select("id, kind, channel, item_id, thread_id, buyer_handle, sender, raw, items (title)")
      .eq("id", activeSession.last_offer_message_id)
      .eq("user_id", contact.user_id)
      .maybeSingle();

    if (pendingMsg && pendingMsg.kind !== "offer") {
      const channel = pendingMsg.channel as Channel;
      const joinedItem = pendingMsg.items as unknown as { title?: string | null } | null;
      const rawItemTitle =
        typeof (pendingMsg.raw as { item_title?: unknown } | null)?.item_title === "string"
          ? ((pendingMsg.raw as { item_title: string }).item_title).trim()
          : null;
      await queueReplyTask({
        userId: contact.user_id,
        channel,
        itemId: (pendingMsg.item_id as string | null) ?? null,
        itemTitle: joinedItem?.title?.trim() || rawItemTitle || null,
        messageId: pendingMsg.id as string,
        threadId: (pendingMsg.thread_id as string | null) ?? null,
        buyerHandle: (pendingMsg.buyer_handle as string | null) ?? (pendingMsg.sender as string | null) ?? "buyer",
        replyText: cmd.text,
        move: "answer",
        counterAt: null,
      });
      await admin
        .from("sms_sessions")
        .update({ last_offer_message_id: null, updated_at: new Date().toISOString() })
        .eq("id", activeSession.id);

      const reply = `Queued your reply on ${CHANNEL_LABEL[channel]}: "${cmd.text.slice(0, 140)}"`;
      await logSms({ userId: contact.user_id, sessionId: activeSession.id, phone: contact.phone, direction: "outbound", body: reply });
      return { immediateReply: reply };
    }
  }

  // Freeform details / answers to clarifying questions
  return {
    immediateReply: null,
    asyncWork: async () => {
      await processSellerDetails(contact, activeSession, item, cmd.text);
    },
  };
}

/** Download MMS photos (or accept preloaded web buffers), identify with Gemini vision, create draft item, queue eBay comps. */
async function processMediaIntake(
  contact: ContactRow,
  activeSession: SessionRow | null,
  media: Array<{ url: string; contentType: string; data?: Buffer; filename?: string }>,
  caption: string,
  opts: { fromBurst?: boolean } = {}
) {
  const admin = supabaseAdmin();
  const uploadedIds: string[] = [];
  const photosForModel: GarmentPhoto[] = [];

  try {
    for (const m of media.slice(0, 8)) {
      const rawBuf = m.data ? m.data : (await downloadTwilioMedia(m.url)).data;
      const rawCt = m.data ? m.contentType : m.contentType;
      const { data, contentType, ext } = await normalizeImageUpload(
        rawBuf,
        rawCt,
        m.filename || m.url
      );
      const filename = `${randomUUID()}${ext}`;
      const storagePath = inboxKey(contact.user_id, filename);

      const { error: upErr } = await admin.storage.from(BUCKET).upload(storagePath, data, {
        contentType,
        upsert: false,
      });
      if (upErr) throw new Error(`Photo upload failed: ${upErr.message}`);

      const { data: photoRow, error: photoErr } = await admin
        .from("photos")
        .insert({
          user_id: contact.user_id,
          storage_path: storagePath,
          bytes: data.byteLength,
        })
        .select("id")
        .single();
      if (photoErr || !photoRow) throw new Error(photoErr?.message ?? "Couldn't register photo.");

      uploadedIds.push(photoRow.id as string);
      photosForModel.push({ name: filename, data });
    }

    // If this photo arrived in a rapid multi-photo iOS burst while the first
    // photo is still finishing Gemini vision, wait briefly so we attach it to
    // that brand-new session rather than creating a second duplicate item.
    let targetSession = activeSession;
    if (opts.fromBurst && (!targetSession || !targetSession.item_id)) {
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const latest = await getLatestActiveSession(contact.phone, contact.user_id);
        if (latest?.item_id && (latest.stage === "clarifying" || latest.stage === "confirming")) {
          targetSession = latest;
          break;
        }
      }
    }

    // If the seller just sent extra photos for a draft item still in clarifying/confirming,
    // attach them directly to that item instead of creating a duplicate item.
    if (
      targetSession &&
      targetSession.item_id &&
      (targetSession.stage === "clarifying" || targetSession.stage === "confirming") &&
      !caption
    ) {
      const existingItem = await getItemById(contact.user_id, targetSession.item_id);
      if (existingItem) {
        const { count } = await admin
          .from("photos")
          .select("id", { count: "exact", head: true })
          .eq("item_id", existingItem.id);
        let order = count ?? 0;

        for (const photoId of uploadedIds) {
          const { data: p } = await admin
            .from("photos")
            .select("id, storage_path")
            .eq("id", photoId)
            .single();
          if (!p) continue;
          const fname = (p.storage_path as string).split("/").pop()!;
          const dest = `${contact.user_id}/${existingItem.id}/${fname}`;
          await admin
            .from("photos")
            .update({ item_id: existingItem.id, role: "detail", sort_order: order++ })
            .eq("id", photoId);
          const { error: mvErr } = await admin.storage.from(BUCKET).move(p.storage_path as string, dest);
          if (!mvErr) {
            await admin.from("photos").update({ storage_path: dest }).eq("id", photoId);
          }
        }

        await sendAndLogSms(
          contact.user_id,
          contact.phone,
          `Added ${uploadedIds.length} more photo${uploadedIds.length === 1 ? "" : "s"} to ${existingItem.title}. Text YES when ready to list, or send any edits.`,
          targetSession.id
        );
        return;
      }
    }

    // Run vision identification
    const result = await identifyGarment(photosForModel);
    const x = result.extraction;

    const { data: skuRow } = await admin.rpc("next_sku", { p_user: contact.user_id });
    const sku = (skuRow as string | null) ?? "CL-0001";

    const cleanFlaws = (x.flaws ?? []).filter(
      (f) => f && !/^(none|n\/?a|no flaws?|none noted)\.?$/i.test(f.trim())
    );
    const captionPrices = caption ? extractPrices(caption) : {};
    const notes = [x.era && `Era: ${x.era}`, x.notes, caption && `Seller note: ${caption}`]
      .filter(Boolean)
      .join("\n") || null;

    const { data: item, error: itemErr } = await admin
      .from("items")
      .insert({
        user_id: contact.user_id,
        sku,
        title: x.title || "Untitled item",
        brand: x.brand || null,
        category: x.category || "Other",
        size: x.size || null,
        sizes: x.sizes ?? {},
        style_code: x.style_code || null,
        fit: x.fit || null,
        color: x.color || null,
        color_primary: x.color_primary || null,
        swatch: /^#[0-9a-fA-F]{6}$/.test(x.swatch) ? x.swatch : null,
        material: x.material || null,
        material_primary: x.material_primary || null,
        department: x.department || null,
        condition: x.condition || "good",
        flaws: cleanFlaws,
        status: "draft",
        review_state: "unreviewed",
        acquired_at: new Date().toISOString().slice(0, 10),
        source: "sms",
        sms_seller_phone: contact.phone,
        notes,
      })
      .select("id, sku")
      .single();

    if (itemErr || !item) throw new Error(itemErr?.message ?? "Couldn't create item.");

    // Claim & file uploaded photos under {userId}/{itemId}/
    for (const [idx, photoId] of uploadedIds.entries()) {
      const { data: p } = await admin.from("photos").select("id, storage_path").eq("id", photoId).single();
      if (!p) continue;
      const fname = (p.storage_path as string).split("/").pop()!;
      const dest = `${contact.user_id}/${item.id}/${fname}`;
      await admin
        .from("photos")
        .update({ item_id: item.id, role: idx === 0 ? "hero" : "detail", sort_order: idx })
        .eq("id", photoId)
        .is("item_id", null);
      const { error: mvErr } = await admin.storage.from(BUCKET).move(p.storage_path as string, dest);
      if (!mvErr) {
        await admin.from("photos").update({ storage_path: dest }).eq("id", photoId);
      }
    }

    await admin.from("inferences").insert({
      user_id: contact.user_id,
      item_id: item.id,
      model: result.model,
      fields: x,
      confidence: x.confidence ?? {},
      raw: result.raw,
      input_tokens: result.usage.input,
      output_tokens: result.usage.output,
    });

    // Get initial price estimate quickly via draftListings if key present (best-effort)
    let draftSuggested: number | null = null;
    try {
      const drafted = await draftListings({
        title: x.title || "Untitled item",
        brand: x.brand || null,
        category: x.category || "Other",
        size: x.size || null,
        color: x.color || null,
        material: x.material || null,
        condition: x.condition || "good",
        flaws: cleanFlaws,
        notes,
      });
      draftSuggested = drafted.draft.price.suggested;
    } catch {
      draftSuggested = null;
    }

    const [{ data: vaultRows }, { data: identityRow }] = await Promise.all([
      admin
        .from("vault_credentials")
        .select("channel, session_status")
        .eq("user_id", contact.user_id),
      admin
        .from("seller_identities")
        .select("default_floor_pct")
        .eq("user_id", contact.user_id)
        .maybeSingle(),
    ]);

    const connectedSet = new Set(
      ((vaultRows ?? []) as Array<{ channel: Channel; session_status: string }>)
        .filter((v) => v.session_status === "connected")
        .map((v) => v.channel)
    );

    const rec = recommendChannelsForGarment({
      title: x.title || "Untitled item",
      brand: x.brand || null,
      category: x.category || "Other",
      condition: x.condition || "good",
      department: x.department || null,
      material: x.material || null,
      estimatedPrice: draftSuggested,
      styleCode: x.style_code || null,
    });

    const isGeneral = rec.tier === "general_goods";
    const generalTargets: Channel[] = ["ebay", "facebook"];
    if (connectedSet.has("mercari")) generalTargets.push("mercari");

    const channels = isGeneral
      ? generalTargets
      : connectedSet.size === 0
        ? rec.listableRecommended
        : contact.default_channels?.length
          ? contact.default_channels
          : rec.listableRecommended.length > 0
            ? rec.listableRecommended
            : DEFAULT_SMS_CHANNELS;

    const defaultFloorPct =
      typeof identityRow?.default_floor_pct === "number" ? identityRow.default_floor_pct : 80;

    const pricing = suggestSmsPricing({
      existingAsk: captionPrices.ask,
      existingFloor: captionPrices.floor,
      draftSuggested,
      channels,
      defaultFloorPct,
    });

    await admin
      .from("items")
      .update({ list_price: pricing.ask, floor_price: pricing.floor })
      .eq("id", item.id)
      .eq("user_id", contact.user_id);

    const questions = (x.questions ?? []).filter(Boolean);
    const { data: session } = await admin
      .from("sms_sessions")
      .insert({
        phone: contact.phone,
        user_id: contact.user_id,
        item_id: item.id,
        stage: questions.length > 0 ? "clarifying" : "confirming",
        pending_photo_ids: [],
        pending_questions: questions,
        suggested_price: pricing.ask,
        floor_price: pricing.floor,
        channels,
      })
      .select("id")
      .single();

    // Queue an eBay sold-comp lookup on the browser node immediately so real
    // sold prices arrive while the seller is reviewing the text. Unified through
    // queueAutoCompsForItems for ready-node gating, dedupe, and query hygiene.
    const compsResult = await queueAutoCompsForItems(
      contact.user_id,
      [
        {
          id: item.id as string,
          brand: x.brand || null,
          title: x.title || "Untitled item",
          category: x.category || "Other",
          department: x.department || null,
          size: x.size || null,
          style_code: x.style_code || null,
          comps_at: null,
        },
      ],
      { source: "sms_intake" }
    );
    const checkingComps = compsResult.queued > 0;

    // Item-driven marketplace recommendation: assume starting from scratch
    // when no Vault accounts are connected yet, or suggest missing best-fit apps.
    let vaultPrompt: string | null = null;
    if (connectedSet.size === 0) {
      const setupTargets = isGeneral ? (["ebay", "facebook"] as Channel[]) : rec.listableRecommended;
      vaultPrompt = `${rec.headline}\nAssuming you're starting from scratch — say yes and I'll set up accounts on ${formatMarketplaceNames(setupTargets)} for you, or tell me which ones you already have and I'll send a 1-tap Google connect link.`;
    } else {
      const checkList = isGeneral ? (["ebay", "facebook"] as Channel[]) : rec.listableRecommended;
      const missingRec = checkList.filter((c) => !connectedSet.has(c));
      if (missingRec.length > 0) {
        vaultPrompt = `${rec.headline} Want me to connect ${formatMarketplaceNames(missingRec)} for this item too?`;
      }
    }

    const reply = formatIntakeReply({
      title: x.title || "Untitled item",
      brand: x.brand || null,
      size: x.size || null,
      condition: x.condition || "good",
      flaws: cleanFlaws,
      pricing,
      questions,
      channels,
      checkingComps,
      vaultPrompt,
    });

    await sendAndLogSms(contact.user_id, contact.phone, reply, (session?.id as string) ?? null);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await sendAndLogSms(
      contact.user_id,
      contact.phone,
      `Hit a snag reading that photo: ${msg.slice(0, 180)}. Try resending as a JPEG photo.`,
      activeSession?.id ?? null
    );
  }
}

async function processSellerDetails(
  contact: ContactRow,
  session: SessionRow,
  item: ItemRow,
  text: string
) {
  const admin = supabaseAdmin();
  const patch = await extractSellerCorrections(item, session.pending_questions ?? [], text);

  const updates: Record<string, unknown> = {};
  if (patch.brand) updates.brand = patch.brand;
  if (patch.size) updates.size = patch.size;
  if (patch.condition) updates.condition = patch.condition;
  if (patch.department) updates.department = patch.department;
  if (patch.category) updates.category = patch.category;
  if (patch.color) updates.color = patch.color;
  if (patch.material) updates.material = patch.material;
  if (patch.clearFlaws) {
    updates.flaws = [];
  } else if (patch.addFlaws?.length) {
    updates.flaws = [...new Set([...(item.flaws ?? []), ...patch.addFlaws])];
  }
  if (patch.notes) {
    updates.notes = [item.notes, patch.notes].filter(Boolean).join("\n");
  }

  const nextAsk = patch.askPrice ?? num(session.suggested_price) ?? num(item.list_price) ?? 40;
  const nextFloor = Math.min(
    nextAsk,
    patch.floorPrice ?? num(session.floor_price) ?? num(item.floor_price) ?? Math.round(nextAsk * 0.8)
  );
  updates.list_price = nextAsk;
  updates.floor_price = nextFloor;

  if (Object.keys(updates).length > 0) {
    await admin.from("items").update(updates).eq("id", item.id).eq("user_id", contact.user_id);
  }

  const refreshed = (await getItemById(contact.user_id, item.id)) ?? item;
  const channels = session.channels?.length ? session.channels : contact.default_channels;
  const pricing = suggestSmsPricing({
    existingAsk: nextAsk,
    existingFloor: nextFloor,
    comps: refreshed.comps,
    channels,
  });

  await admin
    .from("sms_sessions")
    .update({
      stage: "confirming",
      pending_questions: [],
      suggested_price: pricing.ask,
      floor_price: pricing.floor,
      updated_at: new Date().toISOString(),
    })
    .eq("id", session.id);

  // If brand just got clarified and we don't have comps yet, trigger comps now.
  let checkingComps = false;
  if (patch.brand && !refreshed.comps) {
    const compsResult = await queueAutoCompsForItems(contact.user_id, [refreshed], {
      source: "sms_update",
    });
    checkingComps = compsResult.queued > 0;
  }

  const reply = formatIntakeReply({
    title: refreshed.title,
    brand: refreshed.brand,
    size: refreshed.size,
    condition: refreshed.condition,
    flaws: refreshed.flaws ?? [],
    pricing,
    questions: [],
    channels,
    checkingComps,
  });

  await sendAndLogSms(contact.user_id, contact.phone, reply, session.id);
}

/**
 * Mint a 1-click first-party magic link straight into the seller's Flock web
 * workspace (e.g. `/` or `/vault`).
 *
 * Security: friends sharing the house account never receive a login link to the
 * house owner's admin account — only personal-account contacts or the explicit
 * house owner phone (`FLOCK_OWNER_PHONE`, or sole contact if unset) get a link.
 */
async function mintFirstPartyLink(contact: ContactRow, nextPath = "/"): Promise<string | null> {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com").replace(/\/$/, "");
  const safeNext = nextPath.startsWith("/") && !nextPath.startsWith("//") ? nextPath : "/";
  const admin = supabaseAdmin();

  const houseUserId = await resolveHouseUserId();
  const isHouseContact = Boolean(contact.use_house_node && houseUserId && contact.user_id === houseUserId);

  if (isHouseContact) {
    const ownerPhone = normalizePhone(process.env.FLOCK_OWNER_PHONE);
    let allowedOwner = Boolean(ownerPhone && ownerPhone === contact.phone);
    if (!ownerPhone) {
      // Single-owner bootstrap fallback: permit if this phone is the only contact on the house account.
      const { count } = await admin
        .from("sms_contacts")
        .select("id", { count: "exact", head: true })
        .eq("user_id", contact.user_id);
      allowedOwner = (count ?? 0) <= 1;
    }
    if (!allowedOwner) return null;
  }

  // Prefer preview-proof HMAC ticket via `/auth/go` so Apple iMessage's rich
  // link preview crawler cannot burn a single-use Supabase token_hash on GET.
  const secret = nodeTicketSigningSecret();
  if (secret) {
    const ticket = signWebLoginTicket({
      userId: contact.user_id,
      next: safeNext,
      secret,
      ttlSeconds: 900,
    });
    return `${siteUrl}/auth/go?t=${encodeURIComponent(ticket)}`;
  }

  const { data: userRes, error: userErr } = await admin.auth.admin.getUserById(contact.user_id);
  const email = userRes?.user?.email;
  if (userErr || !email) return null;

  const { data: linkData, error: linkErr } = await admin.auth.admin.generateLink({
    type: "magiclink",
    email,
    options: { redirectTo: `${siteUrl}/auth/callback?next=${encodeURIComponent(safeNext)}` },
  });

  const hashedToken = linkData?.properties?.hashed_token;
  if (linkErr || !hashedToken) return null;

  return `${siteUrl}/auth/callback?token_hash=${encodeURIComponent(hashedToken)}&type=magiclink&next=${encodeURIComponent(safeNext)}`;
}

async function handleWebLogin(contact: ContactRow): Promise<string> {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com").replace(/\/$/, "");
  const magicUrl = await mintFirstPartyLink(contact, "/");
  if (!magicUrl) {
    return `Open the web app at ${siteUrl}/login with your email — or text CONNECT MY ACCOUNTS first to get your own private Flock Vault & cloud browser.`;
  }
  return `Open your Flock browser closet (1-click sign-in, valid once):\n${magicUrl}`;
}

async function completeOnboardingSelection(contact: ContactRow, picked: Channel[]): Promise<string> {
  const admin = supabaseAdmin();
  const now = new Date().toISOString();
  const smsChannels = picked.filter((c) => !isConsignment(c));

  await admin
    .from("sms_contacts")
    .update({
      ...(smsChannels.length > 0 ? { default_channels: smsChannels } : {}),
      onboarding_stage: "done",
    })
    .eq("id", contact.id);

  await admin
    .from("profiles")
    .update({
      preferred_channels: picked,
      onboarded_at: now,
    })
    .eq("id", contact.user_id);

  const names = formatMarketplaceNames(picked);
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com").replace(/\/$/, "");
  const connectPath = `/vault?connect=${picked.join(",")}&wizard=1`;
  const magicUrl = await mintFirstPartyLink(contact, connectPath);

  if (magicUrl) {
    return `Got it — ${names}. Reply "yes" if you want me to create new accounts for you automatically with dedicated Flock emails, or tap once to connect accounts you already have:\n${magicUrl}\n\nYou can also text me a photo of anything you want to sell right away.`;
  }
  return `Got it — ${names}. Reply "yes" to have me create new accounts for you automatically, or connect existing logins at ${siteUrl}${connectPath} — then text a photo whenever you're ready.`;
}

async function handleVaultSetup(contact: ContactRow): Promise<string> {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com").replace(/\/$/, "");
  const magicUrl = await mintFirstPartyLink(contact, "/vault");
  if (!magicUrl) {
    return `Want to save your own Depop/Poshmark/eBay/FB logins in a private encrypted Vault? Text CONNECT MY ACCOUNTS (or sign in at ${siteUrl}/vault) — never text passwords here.`;
  }
  return [
    "Connect your marketplace accounts once in your encrypted Vault (Flock signs in automatically & saves the session — never text passwords here):",
    magicUrl,
  ].join("\n");
}

async function handleVerifyCode(
  contact: ContactRow,
  code: string,
  channel?: Channel
): Promise<string> {
  const admin = supabaseAdmin();
  let query = admin
    .from("vault_credentials")
    .select("id, channel, session_status")
    .eq("user_id", contact.user_id)
    .order("updated_at", { ascending: false });

  if (channel) {
    query = query.eq("channel", channel);
  } else {
    query = query.eq("session_status", "needs_2fa");
  }

  const { data: cred, error } = await query.limit(1).maybeSingle();
  if (error || !cred) {
    return channel
      ? `No ${CHANNEL_LABEL[channel]} login found in your Vault yet. Text VAULT to add it first.`
      : "No marketplace is waiting for a 2FA code right now. Text VAULT to check your connected accounts.";
  }

  const targetChannel = cred.channel as Channel;
  await admin
    .from("vault_credentials")
    .update({
      session_status: "signing_in",
      last_error: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", cred.id)
    .eq("user_id", contact.user_id);

  // Cancel any stale open sign_in task for this channel before queueing the 2FA resume.
  await admin
    .from("node_tasks")
    .update({ status: "cancelled", finished_at: new Date().toISOString() })
    .eq("user_id", contact.user_id)
    .eq("kind", "sign_in")
    .eq("channel", targetChannel)
    .in("status", ["queued", "running"]);

  await admin.from("node_tasks").insert({
    user_id: contact.user_id,
    kind: "sign_in",
    channel: targetChannel,
    payload: {
      verificationCode: code,
      resume2fa: true,
    },
    status: "queued",
  });

  return `Got your ${CHANNEL_LABEL[targetChannel]} code - entering it in your cloud browser now. I'll text you as soon as the session is saved.`;
}

async function handleOfferResponse(
  contact: ContactRow,
  session: SessionRow | null,
  cmd: { kind: "accept_offer" } | { kind: "counter_offer"; amount: number } | { kind: "decline_offer" }
): Promise<string> {
  const admin = supabaseAdmin();
  const messageId = session?.last_offer_message_id;
  if (!messageId) {
    return "No open buyer offer to reply to right now. Text STATUS to see active listings.";
  }

  const { data: msg } = await admin
    .from("messages")
    .select("*, items (id, sku, title, brand, floor_price, list_price, cost_basis)")
    .eq("id", messageId)
    .eq("user_id", contact.user_id)
    .maybeSingle();

  if (!msg) return "Couldn't find that buyer offer anymore.";

  const scored = scoreOffer(msg as unknown as MessageRow);
  const channel = msg.channel as Channel;
  const move = cmd.kind === "accept_offer" ? "accept" : cmd.kind === "counter_offer" ? "counter" : "decline";
  const counterAt = cmd.kind === "counter_offer" ? cmd.amount : null;

  const syntheticVerdict: Verdict = {
    move,
    counterAt,
    netIfTaken: scored ? projectedNet(channel, counterAt ?? scored.amount) : 0,
    because: "Seller decided by SMS.",
    working: [],
    needsSeller: false,
  };

  let replyText =
    move === "accept"
      ? "Works for me - go ahead and grab it!"
      : move === "counter" && counterAt != null
        ? `I could do $${counterAt.toFixed(0)} if that works for you.`
        : "Thanks for the offer, going to pass at that price.";

  if (scored && geminiConfigured()) {
    try {
      const drafted = await draftReply(scored, syntheticVerdict);
      replyText = drafted.reply;
    } catch {
      // keep clean template above
    }
  }

  const nextOfferStatus =
    move === "accept" ? "accepted" : move === "counter" ? "countered" : "declined";

  await admin
    .from("messages")
    .update({
      offer_status: nextOfferStatus,
      counter_amount: counterAt,
      responded_at: new Date().toISOString(),
    })
    .eq("id", messageId)
    .eq("user_id", contact.user_id);

  await queueReplyTask({
    userId: contact.user_id,
    channel,
    itemId: (msg.item_id as string | null) ?? null,
    messageId,
    threadId: (msg.thread_id as string | null) ?? null,
    buyerHandle: (msg.buyer_handle as string | null) ?? (msg.sender as string | null) ?? "buyer",
    replyText,
    move,
    counterAt,
  });

  if (session) {
    await admin
      .from("sms_sessions")
      .update({ last_offer_message_id: null, updated_at: new Date().toISOString() })
      .eq("id", session.id);
  }

  return `Queued ${nextOfferStatus} reply on ${CHANNEL_LABEL[channel]}: "${replyText}"`;
}

async function handleMarkSold(
  contact: ContactRow,
  session: SessionRow | null,
  cmd: { kind: "mark_sold"; channel?: Channel; price?: number }
): Promise<string> {
  const admin = supabaseAdmin();
  const itemId = session?.item_id;
  if (!itemId) return "No active item to mark sold. Text STATUS to check your items.";

  const item = await getItemById(contact.user_id, itemId);
  if (!item) return "Couldn't find that item.";

  const { data: listings } = await admin
    .from("listings")
    .select("id, channel, status, price, url, external_id, title")
    .eq("user_id", contact.user_id)
    .eq("item_id", itemId);

  const liveListings = (listings ?? []).filter((l) => l.status === "live");
  const soldListing =
    (cmd.channel ? liveListings.find((l) => l.channel === cmd.channel) : null) ??
    liveListings[0] ??
    (listings ?? [])[0];

  if (!soldListing) return `No listings found for ${item.title}.`;

  const soldChannel = soldListing.channel as Channel;
  const soldPrice = cmd.price ?? num(soldListing.price) ?? num(item.list_price) ?? 0;

  // Record sale + fee rows through Flock's verified fee math
  const { data: sale } = await admin
    .from("sales")
    .insert({
      user_id: contact.user_id,
      listing_id: soldListing.id,
      sold_price: soldPrice,
      shipping_collected: 0,
      shipping_cost: 0,
      sold_at: new Date().toISOString(),
    })
    .select("id")
    .single();

  if (sale?.id && soldPrice > 0) {
    const computed = computeFees(soldChannel, { soldPrice, shippingCollected: 0 });
    if (computed.length > 0) {
      await admin.from("fees").insert(
        computed.map((f) => ({
          user_id: contact.user_id,
          sale_id: sale.id,
          kind: f.kind,
          label: f.label,
          amount: f.amount,
        }))
      );
    }
  }

  await admin.from("listings").update({ status: "sold" }).eq("id", soldListing.id).eq("user_id", contact.user_id);
  await admin.from("items").update({ status: "sold" }).eq("id", itemId).eq("user_id", contact.user_id);

  // Create delist_tasks AND queue browser-node delist tasks for all sibling live listings.
  const siblings = liveListings.filter((l) => l.id !== soldListing.id);
  for (const sib of siblings) {
    await admin.from("delist_tasks").upsert(
      {
        user_id: contact.user_id,
        item_id: itemId,
        listing_id: sib.id,
        channel: sib.channel,
        sold_on: soldChannel,
        state: "open",
      },
      { onConflict: "listing_id" }
    );

    await admin.from("node_tasks").insert({
      user_id: contact.user_id,
      kind: "delist",
      channel: sib.channel,
      item_id: itemId,
      listing_id: sib.id,
      payload: {
        url: sib.url ?? null,
        externalId: sib.external_id ?? null,
        title: (sib as { title?: string | null }).title ?? item.title,
        price: num(sib.price) ?? num(item.list_price),
        soldOn: soldChannel,
        reason: "sold_cross_delist",
        allowAutoDelist: true,
      },
      status: "queued",
    });
  }

  if (session) {
    await admin
      .from("sms_sessions")
      .update({ stage: "sold", updated_at: new Date().toISOString() })
      .eq("id", session.id);
  }

  const net = soldPrice > 0 ? projectedNet(soldChannel, soldPrice) : 0;
  const delistNote =
    siblings.length > 0
      ? ` Queued auto-delist on ${formatChannelList(siblings.map((s) => s.channel as Channel))}.`
      : "";
  return `Marked ${item.title} sold on ${CHANNEL_LABEL[soldChannel]} for $${soldPrice.toFixed(0)} (est. net $${net.toFixed(2)}).${delistNote}`;
}

async function buildStatusReply(contact: ContactRow): Promise<string> {
  const admin = supabaseAdmin();
  const { data: items } = await admin
    .from("items")
    .select("id, title, status, list_price, listings (channel, status, url)")
    .eq("user_id", contact.user_id)
    .eq("sms_seller_phone", contact.phone)
    .order("created_at", { ascending: false })
    .limit(5);

  if (!items?.length) {
    return "No SMS items yet. Text a photo of anything you want to sell!";
  }

  const lines = items.map((it) => {
    const ls = (it.listings ?? []) as Array<{ channel: Channel; status: string; url: string | null }>;
    const live = ls.filter((l) => l.status === "live");
    const draft = ls.filter((l) => l.status === "draft");
    const price = it.list_price ? ` ($${Number(it.list_price).toFixed(0)})` : "";
    if (it.status === "sold") return `- ${it.title}${price}: SOLD`;
    if (live.length) {
      return `- ${it.title}${price}: live on ${formatChannelList(live.map((l) => l.channel))}`;
    }
    if (draft.length) {
      return `- ${it.title}${price}: queued/draft on ${formatChannelList(draft.map((l) => l.channel))}`;
    }
    return `- ${it.title}${price}: ${it.status}`;
  });

  const mode = contact.use_house_node ? "house accounts" : "your personal browser node";
  return `Your recent items (${mode}):\n${lines.join("\n")}`;
}

/** Opt a friend into their own isolated Supabase user + VPS Chromium container. */
async function provisionPersonalNodeForSms(contact: ContactRow) {
  const admin = supabaseAdmin();
  if (!provisionerConfigured() || !tokenEncryptionReady()) {
    await sendAndLogSms(
      contact.user_id,
      contact.phone,
      "Per-user browser nodes aren't switched on for this deployment yet (NODE_PROVISION_URL / CHANNEL_TOKEN_KEY missing). Staying on house accounts for now."
    );
    return;
  }

  try {
    // If they already have a personal account (not house), check their existing node first.
    const houseUserId = await resolveHouseUserId();
    let personalUserId = contact.user_id;

    if (!contact.use_house_node && personalUserId !== houseUserId) {
      const { data: existingNode } = await admin
        .from("nodes")
        .select("url, status")
        .eq("user_id", personalUserId)
        .in("status", ["ready", "paused"])
        .maybeSingle();
      if (existingNode?.url) {
        await sendAndLogSms(
          personalUserId,
          contact.phone,
          `Your personal Flock browser is already active: ${existingNode.url} (text USE HOUSE anytime to switch back).`
        );
        return;
      }
    }

    if (personalUserId === houseUserId) {
      const digits = contact.phone.replace(/\D/g, "");
      const email = `sms.${digits}@sms.sellonflock.com`;
      const { data: createdUser, error: userErr } = await admin.auth.admin.createUser({
        email,
        email_confirm: true,
        user_metadata: { phone: contact.phone, source: "sms" },
      });
      if (userErr || !createdUser?.user?.id) {
        // User might already exist from a previous switch; look up via sms_contacts or listUsers
        throw new Error(userErr?.message ?? "Couldn't create isolated user account.");
      }
      personalUserId = createdUser.user.id;
    }

    const token = generatePairingToken();
    const { data: tokenRow, error: tokErr } = await admin
      .from("extension_tokens")
      .insert({
        user_id: personalUserId,
        token_hash: tokenHash(token),
        label: "Flock SMS personal node",
      })
      .select("id")
      .single();
    if (tokErr || !tokenRow) throw new Error(tokErr?.message ?? "Couldn't mint pairing token.");

    const slug = `n${randomBytes(4).toString("hex")}`;
    const apiBase = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com").replace(/\/$/, "");
    const defaultProxy = (process.env.FLOCK_DEFAULT_NODE_PROXY ?? "").trim() || null;

    const provisioned = await provisionNode({
      slug,
      tz: "America/New_York",
      proxy: defaultProxy,
      token,
      apiBase,
    });

    await admin.from("nodes").insert({
      user_id: personalUserId,
      host: provisioned.host,
      slug,
      url: provisioned.url,
      port: provisioned.port,
      password_enc: encryptToken(provisioned.password),
      proxy: defaultProxy,
      auto_submit: true,
      token_id: tokenRow.id,
      status: "ready",
      is_house: false,
    });

    await admin
      .from("sms_contacts")
      .update({ user_id: personalUserId, use_house_node: false })
      .eq("id", contact.id);

    const personalContact: ContactRow = {
      ...contact,
      user_id: personalUserId,
      use_house_node: false,
    };
    const vaultLink = await mintFirstPartyLink(personalContact, "/vault");

    await sendAndLogSms(
      personalUserId,
      contact.phone,
      vaultLink
        ? `Your private Flock browser & Vault are ready! Save your Depop, Poshmark, eBay & FB logins once here so Flock signs in automatically (no popups, never text passwords):\n${vaultLink}`
        : `Your private Flock browser & Vault are ready! Open ${apiBase}/vault to connect your marketplace accounts once, then text photos anytime.`
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await sendAndLogSms(
      contact.user_id,
      contact.phone,
      `Couldn't provision a personal browser node yet: ${msg.slice(0, 180)}. Still using house accounts.`
    );
  }
}

/* ==========================================================================
   Proactive outbound SMS hooks (called best-effort from /api/ext/* routes)
   ========================================================================== */

export async function notifySmsListingPublished(
  userId: string,
  listingId: string,
  url: string | null
): Promise<void> {
  try {
    const admin = supabaseAdmin();
    const { data: listing } = await admin
      .from("listings")
      .select("channel, item_id, items (id, title, sms_seller_phone)")
      .eq("id", listingId)
      .eq("user_id", userId)
      .maybeSingle();

    const item = (listing?.items as unknown as { id: string; title: string; sms_seller_phone: string | null } | null) ?? null;
    if (!listing || !item?.sms_seller_phone) return;

    const body = formatJobNotification({
      channel: listing.channel as Channel,
      title: item.title,
      status: "published",
      url,
    });

    await sendAndLogSms(userId, item.sms_seller_phone, body);
    await admin
      .from("sms_sessions")
      .update({ stage: "listed", updated_at: new Date().toISOString() })
      .eq("item_id", item.id)
      .eq("user_id", userId)
      .eq("stage", "queued");
  } catch {
    // Best-effort — never break the posted route.
  }
}

export async function notifySmsJobOutcome(input: {
  userId: string;
  listingId: string;
  channel: Channel;
  status: FillJobStatus;
  detail?: string | null;
}): Promise<void> {
  // Only text for actionable states (`needs_seller` or `failed`); `published`
  // is sent by notifySmsListingPublished so the seller never gets two texts.
  if (input.status !== "needs_seller" && input.status !== "failed") return;

  try {
    const admin = supabaseAdmin();
    const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com").replace(/\/$/, "");
    const { data: listing } = await admin
      .from("listings")
      .select("items (id, title, sms_seller_phone)")
      .eq("id", input.listingId)
      .eq("user_id", input.userId)
      .maybeSingle();

    const item = (listing?.items as unknown as { id: string; title: string; sms_seller_phone: string | null } | null) ?? null;
    if (!item?.sms_seller_phone) return;

    const normalizedPhone = normalizePhone(item.sms_seller_phone);
    const { data: contactRow } = normalizedPhone
      ? await admin
          .from("sms_contacts")
          .select("id, phone, user_id, display_name, use_house_node, default_channels, auto_negotiate")
          .eq("phone", normalizedPhone)
          .maybeSingle()
      : { data: null };
    const contact =
      contactRow && (contactRow.user_id as string) === input.userId
        ? (contactRow as unknown as ContactRow)
        : null;

    const blockKind = classifyJobBlockKind(input.detail);

    const buildVaultPrompt = async (): Promise<string> => {
      const vaultLink = contact
        ? await mintFirstPartyLink(contact, `/vault?connect=${input.channel}&wizard=1`)
        : null;
      if (vaultLink) {
        return `${CHANNEL_LABEL[input.channel]} needs a one-time login to post ${item.title}. Tap once to save it in your encrypted Vault — your agent will sign in, cache the session, and finish listing automatically:\n${vaultLink}`;
      }
      return `${CHANNEL_LABEL[input.channel]} needs a one-time login before ${item.title} can post. Text CONNECT MY ACCOUNTS to link your own encrypted Vault, or check with the house account owner.`;
    };

    let body: string;
    if (blockKind === "needs_2fa") {
      // Mark the Vault row as awaiting 2FA so a bare 6-digit reply ("482910")
      // routes directly into handleVerifyCode and auto-resumes this listing.
      let hasVaultCred = false;
      try {
        const { data: updated } = await admin
          .from("vault_credentials")
          .update({
            session_status: "needs_2fa",
            last_error: input.detail ?? null,
            updated_at: new Date().toISOString(),
          })
          .eq("user_id", input.userId)
          .eq("channel", input.channel)
          .select("id");
        hasVaultCred = Boolean(updated && updated.length > 0);
      } catch {
        hasVaultCred = false;
      }

      body = hasVaultCred
        ? `${CHANNEL_LABEL[input.channel]} asked for a verification code while posting ${item.title}. Reply with the 6-digit code and I'll enter it and finish listing.`
        : await buildVaultPrompt();
    } else if (blockKind === "needs_login") {
      body = await buildVaultPrompt();
    } else {
      const { data: node } = await admin
        .from("nodes")
        .select("id")
        .eq("user_id", input.userId)
        .eq("status", "ready")
        .maybeSingle();

      // Route browser taps through authenticated /api/nodes/launch (never raw nodes.sellonflock.com).
      const launchUrl = node
        ? (contact ? await mintFirstPartyLink(contact, "/api/nodes/launch") : null) ??
          `${siteUrl}/api/nodes/launch`
        : null;

      body = formatJobNotification({
        channel: input.channel,
        title: item.title,
        status: input.status,
        nodeUrl: launchUrl,
        detail: input.detail,
      });
    }

    await sendAndLogSms(input.userId, item.sms_seller_phone, body);
  } catch {
    // Best-effort.
  }
}

export async function notifySmsCompsReady(
  userId: string,
  itemId: string,
  stats: CompStats
): Promise<void> {
  if (!trustworthy(stats)) return;
  try {
    const admin = supabaseAdmin();
    const { data: session } = await admin
      .from("sms_sessions")
      .select("id, phone, stage, suggested_price, floor_price, channels")
      .eq("item_id", itemId)
      .eq("user_id", userId)
      .in("stage", ["clarifying", "confirming"])
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!session) return;
    const item = await getItemById(userId, itemId);
    if (!item) return;

    const { data: idRow } = await admin
      .from("seller_identities")
      .select("default_floor_pct")
      .eq("user_id", userId)
      .maybeSingle();
    const rawDefaultFloorPct = (idRow as { default_floor_pct?: number | null } | null)?.default_floor_pct;
    const defaultFloorPct =
      typeof rawDefaultFloorPct === "number" && Number.isFinite(rawDefaultFloorPct)
        ? rawDefaultFloorPct
        : 80;
    const existingFloor = num(session.floor_price) ?? num(item.floor_price);

    const band = priceFromComps(stats);
    const pricing = suggestSmsPricing({
      existingFloor: existingFloor === 0 ? 0 : undefined,
      comps: stats,
      channels: (session.channels as Channel[]) ?? DEFAULT_SMS_CHANNELS,
      defaultFloorPct,
    });

    await admin
      .from("items")
      .update({ list_price: pricing.ask, floor_price: pricing.floor })
      .eq("id", itemId)
      .eq("user_id", userId);

    await admin
      .from("sms_sessions")
      .update({
        suggested_price: pricing.ask,
        floor_price: pricing.floor,
        updated_at: new Date().toISOString(),
      })
      .eq("id", session.id);

    const floorPart = pricing.floor > 0 ? ` / $${pricing.floor} floor` : " (no floor)";
    const body =
      `eBay sold comps for ${item.title}: ${stats.n} sales, $${band.low.toFixed(0)}–$${band.high.toFixed(0)} (median $${band.suggested.toFixed(0)}). ` +
      `Updated to $${pricing.ask} ask${floorPart} — want me to put it up, or change the numbers?`;

    await sendAndLogSms(userId, session.phone as string, body, session.id as string);
  } catch {
    // Best-effort.
  }
}

/** Strip apartment, unit, suite, or floor numbers so buyer replies only ever share a street address. */
function stripApartmentNumber(text: string): string {
  return stripAptFromAddress(text);
}

function currentEasternContext(now = new Date()): { label: string; offset: string; isoDate: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZoneName: "shortOffset",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const rawOffset = get("timeZoneName");
  const match = rawOffset.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  const offset = match
    ? `${match[1]}${match[2].padStart(2, "0")}:${(match[3] ?? "00").padStart(2, "0")}`
    : "-05:00";
  const isoDate = `${get("year")}-${get("month")}-${get("day")}`;
  return {
    label: `${get("weekday")} ${isoDate} ${get("hour")}:${get("minute")} ET (${offset})`,
    offset,
    isoDate,
  };
}

function formatPickupForSms(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return `${d.toLocaleString("en-US", {
      timeZone: "America/New_York",
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })} ET`;
  } catch {
    return d.toISOString();
  }
}

async function loadSellerPickupAddress(userId: string): Promise<string | null> {
  const admin = supabaseAdmin();
  const { data } = await admin
    .from("addresses")
    .select("line1")
    .eq("user_id", userId)
    .order("is_default", { ascending: false })
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  const raw = typeof data?.line1 === "string" ? data.line1.trim() : "";
  const clean = raw ? stripApartmentNumber(raw) : "";
  return clean || null;
}

async function queueReplyTask(input: {
  userId: string;
  channel: Channel;
  itemId: string | null;
  itemTitle?: string | null;
  messageId: string;
  threadId: string | null;
  buyerHandle: string;
  replyText: string;
  move: string;
  counterAt: number | null;
  auto?: boolean;
}) {
  const admin = supabaseAdmin();
  const safeReplyText = sanitizeMarketplaceReplyText(input.replyText, input.channel);
  const threadUrl =
    input.channel === "depop" && input.threadId
      ? `https://www.depop.com/messages/${input.threadId}/`
      : input.channel === "facebook" && input.threadId && /^\d+$/.test(input.threadId)
        ? `https://www.facebook.com/messages/t/${input.threadId}`
        : input.channel === "vinted" && input.threadId
          ? `https://www.vinted.com/inbox/${input.threadId}`
          : null;

  await admin.from("node_tasks").insert({
    user_id: input.userId,
    kind: "reply",
    channel: input.channel,
    item_id: input.itemId,
    message_id: input.messageId,
    payload: {
      threadId: input.threadId,
      threadUrl,
      buyerHandle: input.buyerHandle,
      itemTitle: input.itemTitle ?? null,
      replyText: safeReplyText,
      move: input.move,
      counterAt: input.counterAt,
      auto: input.auto === true,
    },
    status: "queued",
  });
}

async function queueMarkPendingTask(input: {
  userId: string;
  channel?: Channel;
  itemId: string | null;
  itemTitle?: string | null;
  listingId?: string | null;
  listingUrl?: string | null;
  threadId?: string | null;
  buyerHandle?: string | null;
}): Promise<{
  queued: boolean;
  alreadyQueued?: boolean;
  taskId?: string;
  channel: Channel;
  itemTitle: string | null;
  listingUrl: string | null;
  threadId: string | null;
  threadUrl: string | null;
  buyerHandle: string | null;
  error?: string;
}> {
  const admin = supabaseAdmin();
  const channel: Channel = input.channel ?? "facebook";
  let listingId = input.listingId ?? null;
  let listingUrl = input.listingUrl ?? null;
  let itemTitle = input.itemTitle?.trim() || null;
  let threadId = input.threadId?.trim() || null;
  let buyerHandle = input.buyerHandle?.trim() || null;

  if (input.itemId && (!listingUrl || !listingId || !itemTitle)) {
    const { data: listings } = await admin
      .from("listings")
      .select("id, status, url, title")
      .eq("user_id", input.userId)
      .eq("item_id", input.itemId)
      .eq("channel", channel)
      .order("created_at", { ascending: false })
      .limit(5);
    const rows = (listings ?? []) as Array<{
      id: string;
      status: string;
      url: string | null;
      title: string | null;
    }>;
    const preferred = rows.find((l) => l.status === "live") ?? rows[0];
    if (preferred) {
      if (!listingId) listingId = preferred.id;
      if (!listingUrl && preferred.url) listingUrl = preferred.url;
      if (!itemTitle && preferred.title) itemTitle = preferred.title.trim();
    }
  }

  if (!threadId) {
    let msgQuery = admin
      .from("messages")
      .select("thread_id, buyer_handle, sender, item_id, raw")
      .eq("user_id", input.userId)
      .eq("channel", channel)
      .eq("direction", "incoming")
      .order("received_at", { ascending: false })
      .limit(15);
    if (input.itemId) {
      msgQuery = msgQuery.eq("item_id", input.itemId);
    }
    const { data: recentMsgs } = await msgQuery;
    const msgRows = (recentMsgs ?? []) as Array<{
      thread_id: string | null;
      buyer_handle: string | null;
      sender: string | null;
      item_id: string | null;
      raw: { item_title?: unknown } | null;
    }>;

    const handleNeedle = buyerHandle?.toLowerCase() ?? "";
    const matchedMsg =
      (handleNeedle
        ? msgRows.find((m) => {
            const h = String(m.buyer_handle ?? m.sender ?? "").toLowerCase();
            return h && (h.includes(handleNeedle) || handleNeedle.includes(h));
          })
        : null) ?? msgRows.find((m) => Boolean(m.thread_id));

    if (matchedMsg) {
      if (!threadId && matchedMsg.thread_id) threadId = matchedMsg.thread_id;
      if (!buyerHandle) buyerHandle = matchedMsg.buyer_handle ?? matchedMsg.sender ?? null;
      if (!itemTitle && typeof matchedMsg.raw?.item_title === "string") {
        itemTitle = matchedMsg.raw.item_title.trim() || null;
      }
    }
  }

  const threadUrl =
    channel === "facebook" && threadId && /^\d+$/.test(threadId)
      ? `https://www.facebook.com/messages/t/${threadId}`
      : null;

  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data: existingTasks } = await admin
    .from("node_tasks")
    .select("id, status, item_id, payload, requested_at")
    .eq("user_id", input.userId)
    .eq("kind", "mark_pending")
    .eq("channel", channel)
    .in("status", ["queued", "running", "done"])
    .gte("requested_at", since24h)
    .limit(20);

  const duplicate = (existingTasks ?? []).find((t) => {
    if (input.itemId && t.item_id === input.itemId) return true;
    const p = (t.payload ?? null) as { threadId?: string | null; itemTitle?: string | null } | null;
    if (threadId && p?.threadId && p.threadId === threadId) return true;
    if (!input.itemId && !threadId && itemTitle && p?.itemTitle && p.itemTitle.toLowerCase() === itemTitle.toLowerCase()) {
      return true;
    }
    return false;
  });

  if (duplicate) {
    return {
      queued: false,
      alreadyQueued: true,
      taskId: duplicate.id as string,
      channel,
      itemTitle,
      listingUrl,
      threadId,
      threadUrl,
      buyerHandle,
    };
  }

  const { data: inserted, error } = await admin
    .from("node_tasks")
    .insert({
      user_id: input.userId,
      kind: "mark_pending",
      channel,
      item_id: input.itemId,
      listing_id: listingId,
      payload: {
        itemTitle,
        listingUrl,
        threadId,
        threadUrl,
        buyerHandle,
      },
      status: "queued",
    })
    .select("id")
    .single();

  if (error) {
    return {
      queued: false,
      channel,
      itemTitle,
      listingUrl,
      threadId,
      threadUrl,
      buyerHandle,
      error: error.message,
    };
  }

  return {
    queued: true,
    taskId: (inserted?.id as string) ?? undefined,
    channel,
    itemTitle,
    listingUrl,
    threadId,
    threadUrl,
    buyerHandle,
  };
}

type BuyerQaResult = {
  canAnswer: boolean;
  reply: string | null;
  pickupConfirmed: boolean;
  pickupStartIso: string | null;
  pickupNotes: string | null;
  wantsPending: boolean;
};

/**
 * Autonomously compose a buyer reply for marketplace messages (availability,
 * sizing/fit/product questions, condition, shipping, local pickup address,
 * and pickup time confirmations) so the seller never has to draft replies manually.
 * Also detects confirmed pickup date/time to auto-book Google Calendar and
 * detects buyer purchase/hold commitment to mark Facebook listings pending.
 */
async function tryAnswerBuyerQuestion(
  item: ItemRow | null,
  buyerText: string,
  opts?: {
    channel?: Channel;
    buyerHandle?: string;
    itemTitleFallback?: string | null;
    pickupAddress?: string | null;
    listingDescriptions?: string[];
    threadHistory?: Array<{ direction: string; body: string; received_at?: string | null }>;
    savedRules?: string[];
  }
): Promise<BuyerQaResult> {
  if (!geminiConfigured() || !buyerText.trim()) {
    return {
      canAnswer: false,
      reply: null,
      pickupConfirmed: false,
      pickupStartIso: null,
      pickupNotes: null,
      wantsPending: false,
    };
  }

  const isEbay = opts?.channel === "ebay";
  const pickupAddress =
    !isEbay && opts?.pickupAddress ? stripApartmentNumber(opts.pickupAddress) : null;
  const etNow = currentEasternContext();
  const cleanedRules = (opts?.savedRules ?? [])
    .map((r) => (isEbay ? sanitizeMarketplaceReplyText(r, "ebay") : r).trim())
    .filter(Boolean);
  const savedRulesBlock =
    cleanedRules.length > 0
      ? `\nSAVED SELLER RULES (ALWAYS FOLLOW):\n${cleanedRules.map((r) => `- ${r}`).join("\n")}`
      : "";

  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["canAnswer", "reply", "pickupConfirmed", "pickupStartIso", "pickupNotes", "wantsPending"],
    properties: {
      canAnswer: {
        type: "boolean",
        description:
          "True for virtually ALL buyer messages expecting a response (availability, fit/sizing/specs/compatibility, condition, included items, shipping, local pickup/address, pickup time confirmation, or follow-up questions). Set false ONLY when the buyer sent a pure closing acknowledgment that needs no reply (e.g. 'Thanks!', 'Ok see you then' after pickup is already confirmed).",
      },
      reply: {
        type: "string",
        description:
          "One or two short, friendly, natural human sentences answering the buyer when canAnswer is true, else empty string. NEVER include any apartment/unit/suite/floor number and NEVER use em dashes.",
      },
      pickupConfirmed: {
        type: "boolean",
        description:
          "True ONLY when the buyer has agreed to or stated a concrete pickup date AND clock time (e.g. 'I will be there tonight at 7pm', 'Tomorrow at 6:30 works', 'See you at 8'). False if they only asked for the address or said 'tonight' without a specific clock time.",
      },
      pickupStartIso: {
        type: "string",
        description: `Exact ISO-8601 datetime with offset (using ${etNow.offset}) for the confirmed pickup start time when pickupConfirmed is true (e.g. '${etNow.isoDate}T19:00:00${etNow.offset}'), else empty string.`,
      },
      pickupNotes: {
        type: "string",
        description: "Brief optional pickup note (e.g. 'Cash on pickup', 'Will text when outside'), else empty string.",
      },
      wantsPending: {
        type: "boolean",
        description:
          "True when the buyer asks to mark the item pending, asks to hold/reserve it, or explicitly commits to buying or picking it up (e.g. 'I will take it', 'Can you mark it pending?', 'Hold it for me, I am coming tonight'). False for casual inquiries.",
      },
    },
  } as const;

  const listingBlock =
    opts?.listingDescriptions && opts.listingDescriptions.length > 0
      ? `Listing details:\n${opts.listingDescriptions.slice(0, 3).join("\n")}`
      : null;

  const facts = [
    `Current local time: ${etNow.label}`,
    opts?.channel ? `Marketplace: ${CHANNEL_LABEL[opts.channel] ?? opts.channel}` : null,
    opts?.buyerHandle ? `Buyer: ${opts.buyerHandle}` : null,
    isEbay
      ? "Pickup location (eBay pre-purchase policy: NEVER share a street address or off-platform payment/contact info before checkout): general area only (near Court Sq, Long Island City); exact address is shared only after eBay checkout"
      : `Pickup address (building entrance only, NEVER add any apt/unit/floor): ${pickupAddress ?? "not set"}`,
    item
      ? [
          `Status: ${item.status === "sold" ? "sold" : "available (active listing)"}`,
          `Title: ${item.title}`,
          `Brand: ${item.brand ?? "not recorded"}`,
          `Category: ${item.category ?? "not recorded"}`,
          `Listed price: ${item.list_price ? `$${item.list_price}` : "not recorded"}`,
          item.size ? `Size: ${item.size}` : null,
          item.color ? `Color: ${item.color}` : null,
          item.material ? `Material: ${item.material}` : null,
          `Condition: ${item.condition}`,
          `Flaws: ${(item.flaws ?? []).length ? (item.flaws ?? []).join("; ") : "none noted"}`,
          item.measurements && Object.keys(item.measurements).length > 0
            ? `Measurements: ${JSON.stringify(item.measurements)}`
            : null,
          `Notes & what's included: ${item.notes ?? "none"}`,
        ]
          .filter(Boolean)
          .join("\n")
      : `Listing title: ${opts?.itemTitleFallback ?? "Marketplace listing"}`,
    listingBlock,
  ]
    .filter(Boolean)
    .join("\n");

  const historyText =
    opts?.threadHistory && opts.threadHistory.length > 0
      ? "\n\nRecent thread messages (oldest to newest):\n" +
        opts.threadHistory
          .slice(-6)
          .map((m) => `${m.direction === "outgoing" ? "Seller" : "Buyer"}: ${m.body.slice(0, 220)}`)
          .join("\n")
      : "";

  try {
    const out = await generateGeminiJson<{
      canAnswer: boolean;
      reply: string;
      pickupConfirmed: boolean;
      pickupStartIso: string;
      pickupNotes: string;
      wantsPending: boolean;
    }>({
      model: GEMINI_FAST_MODEL,
      system:
        "You are an autonomous resale assistant replying directly to buyers on Facebook Marketplace, eBay, Depop, Vinted, Poshmark, and Mercari on the seller's behalf so the seller NEVER has to manually write responses. Be concise, warm, and natural (1-2 plain sentences). NEVER use em dashes. NEVER include any apartment, unit, suite, or floor number in any reply.\n" +
        "AUTONOMOUS REPLY RULES:\n" +
        "1. ALWAYS answer buyer questions directly (`canAnswer=true`). Only set `canAnswer=false` if the buyer sent a pure closing remark that needs no response (like 'Thanks!', 'Ok see you then' after a confirmed pickup).\n" +
        "2. PRODUCT, SIZING & FIT QUESTIONS (e.g. 'Will this fit 5'3?', 'How does it run?', 'What specs does it have?'): Answer using the recorded item facts, listing details, AND real manufacturer/product knowledge (e.g. step-through bike standover & adjustable seatpost, standard sizing/specs). NEVER invent fake unit-specific claims (never make up a receipt, purchase date, fake original box/accessories not listed, or fake unrecorded size tag). If a unit-specific measurement or size sticker is not recorded in the listing, still reply right away warmly and honestly: share what IS true about the model/fit, and for local pickup invite them to come test/try it at the street-only Pickup address (or for shipped items, share what's listed and offer to grab an extra measurement if they'd like).\n" +
        "3. LOCAL PICKUP RULES:\n" +
        "   - On eBay (STRICT, overrides any saved pickup/payment rule): eBay automatically blocks messages that include street addresses, phone numbers, emails, external links, or off-platform payment words (NEVER mention cash, Venmo, Zelle, Cash App, PayPal, or Apple Pay). Before checkout on eBay, share ONLY the general neighborhood/area (e.g. 'near Court Sq in Long Island City') and invite them to send an offer or check out on eBay so exact pickup details can be shared right after purchase.\n" +
        "   - On other marketplaces (like Facebook Marketplace): if Pickup address is set and the buyer asks for pickup location/address or wants to come grab it WITHOUT a specific clock time yet, share ONLY the street address (outside the building entrance) and ask what time works for them (`pickupConfirmed=false`).\n" +
        "   - If the buyer states or confirms a concrete pickup date AND clock time (e.g. '7pm tonight', 'Tomorrow at 6:30'): set `pickupConfirmed=true`, compute exact `pickupStartIso` in Eastern Time using Current local time and offset, and reply warmly confirming the time (and on non-eBay channels, the street-only address).\n" +
        "4. PRICE QUESTIONS WITHOUT AN OFFER: If a buyer asks 'lowest price?' or 'is price negotiable?', reply warmly inviting them to make an offer or quoting a light friendly nudge close to the listed price.\n" +
        "5. PENDING / RESERVE INTENT: Set `wantsPending=true` whenever the buyer asks to mark the listing pending, asks to hold/reserve it, or explicitly commits to buying or picking it up." +
        savedRulesBlock,
      parts: [{ text: `${facts}${historyText}\n\nLatest buyer message: "${buyerText.slice(0, 500)}"` }],
      schema: schema as unknown as Record<string, unknown>,
      maxOutputTokens: 450,
      temperature: 0.2,
    });
    const parsed = out.data;
    const cleanReply = parsed.reply
      ? sanitizeMarketplaceReplyText(parsed.reply, opts?.channel).trim()
      : "";
    const parsedIso =
      parsed.pickupConfirmed && parsed.pickupStartIso
        ? (() => {
            const d = new Date(parsed.pickupStartIso);
            return Number.isNaN(d.getTime()) ? null : parsed.pickupStartIso.trim();
          })()
        : null;
    return {
      canAnswer: Boolean(parsed.canAnswer && cleanReply),
      reply: cleanReply || null,
      pickupConfirmed: Boolean(parsed.pickupConfirmed && parsedIso),
      pickupStartIso: parsedIso,
      pickupNotes: parsed.pickupNotes?.trim() ? stripApartmentNumber(parsed.pickupNotes.trim()) : null,
      wantsPending: Boolean(parsed.wantsPending),
    };
  } catch {
    return {
      canAnswer: false,
      reply: null,
      pickupConfirmed: false,
      pickupStartIso: null,
      pickupNotes: null,
      wantsPending: false,
    };
  }
}

/**
 * Run Flock's deterministic offer negotiation, factual Q&A, autonomous local
 * pickup address replies, and Google Calendar pickup booking on freshly synced
 * marketplace messages.
 */
export async function processIncomingMessagesForSms(
  userId: string,
  freshMessageIds: string[]
): Promise<number> {
  if (freshMessageIds.length === 0) return 0;

  const admin = supabaseAdmin();
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com").replace(/\/$/, "");
  const loadContactSummary = async (phoneFilter?: string) => {
    const buildQuery = (cols: string) => {
      const q = admin.from("sms_contacts").select(cols);
      return phoneFilter
        ? q.eq("phone", phoneFilter).maybeSingle()
        : q.eq("user_id", userId).order("last_inbound_at", { ascending: false }).limit(1).maybeSingle();
    };
    let res = await buildQuery("id, phone, auto_negotiate, notify_mode, notify_on_replies, saved_rules");
    if (res.error && isMissingColumnError(res.error)) {
      res = await buildQuery("id, phone, auto_negotiate");
    }
    return (res.data ?? null) as {
      id: string;
      phone: string;
      auto_negotiate: boolean;
      notify_mode?: SellerNotifyMode | null;
      notify_on_replies?: boolean | null;
      saved_rules?: string[] | null;
    } | null;
  };

  const [{ data: rows }, fallbackContact, pickupAddress] = await Promise.all([
    admin
      .from("messages")
      .select(
        "*, items (id, sku, title, brand, floor_price, list_price, cost_basis, sms_seller_phone, size, sizes, fit, color, material, condition, flaws, measurements, notes, category, department, style_code, comps, status, user_id)"
      )
      .eq("user_id", userId)
      .eq("direction", "incoming")
      .in("id", freshMessageIds),
    loadContactSummary(),
    loadSellerPickupAddress(userId),
  ]);

  if (!rows?.length) return 0;

  const matchedItemIds = [
    ...new Set(
      rows
        .map((r) => (r.items as { id?: string } | null)?.id)
        .filter((id): id is string => Boolean(id))
    ),
  ];
  const listingDetailsByItemId = new Map<string, string[]>();
  const listingPriceByItemChannel = new Map<string, number>();
  if (matchedItemIds.length > 0) {
    const { data: itemListings } = await admin
      .from("listings")
      .select("item_id, channel, title, description, price")
      .eq("user_id", userId)
      .in("item_id", matchedItemIds);
    for (const l of (itemListings ?? []) as Array<{
      item_id: string;
      channel: Channel;
      title: string | null;
      description: string | null;
      price: number | string | null;
    }>) {
      const lp = num(l.price);
      if (lp && lp > 0) {
        listingPriceByItemChannel.set(`${l.item_id}:${l.channel}`, lp);
      }
      const parts = [
        `[${CHANNEL_LABEL[l.channel] ?? l.channel}${l.price ? ` $${Number(l.price)}` : ""}]`,
        l.title?.trim() || null,
        l.description?.trim() ? `Description: ${l.description.trim().slice(0, 600)}` : null,
      ].filter(Boolean);
      if (parts.length > 1) {
        const arr = listingDetailsByItemId.get(l.item_id) ?? [];
        arr.push(parts.join(" - "));
        listingDetailsByItemId.set(l.item_id, arr);
      }
    }
  }

  let handled = 0;

  const loadThreadHistory = async (
    channel: Channel,
    threadId: string | null,
    buyerHandle: string,
    excludeId: string
  ) => {
    let q = admin
      .from("messages")
      .select("id, direction, body, received_at")
      .eq("user_id", userId)
      .eq("channel", channel)
      .neq("id", excludeId)
      .order("received_at", { ascending: false })
      .limit(6);
    if (threadId) q = q.eq("thread_id", threadId);
    else q = q.eq("buyer_handle", buyerHandle);
    const { data } = await q;
    return ((data ?? []) as Array<{ direction: string; body: string | null; received_at: string | null }>)
      .filter((m) => Boolean(m.body?.trim()))
      .map((m) => ({ direction: m.direction, body: m.body!.trim(), received_at: m.received_at }))
      .reverse();
  };

  const maybeBookConfirmedPickup = async (opts: {
    qa: BuyerQaResult;
    channel: Channel;
    buyerHandle: string;
    itemId: string | null;
    itemTitle: string;
    messageId: string;
    phone: string;
    sessionId: string | null;
  }) => {
    if (!opts.qa.pickupConfirmed || !opts.qa.pickupStartIso) return;
    const booked = await recordFinalizedPickup({
      userId,
      channel: opts.channel,
      buyerHandle: opts.buyerHandle,
      itemId: opts.itemId,
      itemTitle: opts.itemTitle,
      messageId: opts.messageId,
      pickupAddress: pickupAddress ?? "2244 Jackson Ave",
      scheduledAtIso: opts.qa.pickupStartIso,
      notes: opts.qa.pickupNotes,
    });
    if (!booked.ok || booked.alreadyBooked) return;

    const when = formatPickupForSms(booked.scheduledAtIso);
    const connectLink = `${siteUrl}/auth/google?calendar=1&next=/settings`;
    let notice: string;
    if (booked.googleSynced) {
      notice = `Pickup confirmed! ${opts.buyerHandle} is coming ${when} for ${opts.itemTitle} at ${booked.pickupAddress}. Put it on your Google Calendar automatically${booked.googleEventLink ? `: ${booked.googleEventLink}` : "."}`;
    } else if (!booked.googleConnected) {
      notice =
        `Pickup confirmed! ${opts.buyerHandle} is coming ${when} for ${opts.itemTitle} at ${booked.pickupAddress}. ` +
        `Connect Google Calendar once so Flock auto-books next time:\n${connectLink}\nOr tap to add this pickup now:\n${booked.templateUrl}`;
    } else {
      notice =
        `Pickup confirmed! ${opts.buyerHandle} is coming ${when} for ${opts.itemTitle} at ${booked.pickupAddress}. ` +
        `Google Calendar hit a sync error (${booked.googleError ?? "check Settings"}). Tap to add it now:\n${booked.templateUrl}`;
    }
    await sendAndLogSms(userId, opts.phone, notice, opts.sessionId);
  };

  for (const raw of rows) {
    const item = raw.items as unknown as ItemRow | null;
    const phone = item?.sms_seller_phone ?? (fallbackContact?.phone as string | null) ?? null;
    if (!phone) continue;

    const contact = item?.sms_seller_phone
      ? await loadContactSummary(item.sms_seller_phone)
      : fallbackContact;

    const autoNegotiate = contact?.auto_negotiate ?? true;
    const savedRules = normalizeSellerPreferences(contact).savedRules;
    const channel = raw.channel as Channel;
    const buyerHandle = (raw.buyer_handle as string | null) ?? (raw.sender as string | null) ?? "A buyer";
    const threadId = (raw.thread_id as string | null) ?? null;

    // Skip only if this message was answered AFTER it arrived, or a reply task is already in flight / sent for it.
    const msgRecMs = raw.received_at ? Date.parse(String(raw.received_at)) : Number.NaN;
    const msgRespMs = raw.responded_at ? Date.parse(String(raw.responded_at)) : Number.NaN;
    const alreadyResponded =
      Boolean(raw.responded_at) &&
      (!Number.isFinite(msgRecMs) || !Number.isFinite(msgRespMs) || msgRespMs >= msgRecMs);
    if (alreadyResponded) continue;

    const { data: existingReplyTasks } = await admin
      .from("node_tasks")
      .select("id, status, requested_at")
      .eq("user_id", userId)
      .eq("kind", "reply")
      .eq("message_id", raw.id)
      .in("status", ["queued", "running", "done"])
      .order("requested_at", { ascending: false })
      .limit(3);
    const hasCoveringReply = (
      (existingReplyTasks ?? []) as Array<{ id: string; status: string; requested_at: string | null }>
    ).some((t) => {
      if (t.status === "queued" || t.status === "running") return true;
      const reqMs = t.requested_at ? Date.parse(t.requested_at) : Number.NaN;
      return !Number.isFinite(msgRecMs) || !Number.isFinite(reqMs) || reqMs >= msgRecMs;
    });
    if (hasCoveringReply) continue;

    // Find latest SMS session (for this item if matched, else latest active session for this phone).
    const sessionQuery = admin
      .from("sms_sessions")
      .select("id")
      .eq("phone", phone)
      .eq("user_id", userId)
      .order("updated_at", { ascending: false })
      .limit(1);
    const { data: session } = item?.id
      ? await sessionQuery.eq("item_id", item.id).maybeSingle()
      : await sessionQuery.maybeSingle();

    if (!item) {
      const rawTitle =
        typeof (raw.raw as { item_title?: unknown } | null)?.item_title === "string"
          ? ((raw.raw as { item_title: string }).item_title)
          : `your ${CHANNEL_LABEL[channel]} listing`;
      const amount = num(raw.offer_amount as number | string | null);

      if (autoNegotiate && !amount && raw.body) {
        const threadHistory = await loadThreadHistory(channel, threadId, buyerHandle, raw.id as string);
        const qa = await tryAnswerBuyerQuestion(null, String(raw.body), {
          channel,
          buyerHandle,
          itemTitleFallback: rawTitle,
          pickupAddress,
          threadHistory,
          savedRules,
        });
        let didAction = false;
        if (qa.canAnswer && qa.reply) {
          await queueReplyTask({
            userId,
            channel,
            itemId: null,
            itemTitle: rawTitle,
            messageId: raw.id as string,
            threadId,
            buyerHandle,
            replyText: qa.reply,
            move: "answer",
            counterAt: null,
            auto: true,
          });
          didAction = true;
        }
        if (qa.pickupConfirmed && qa.pickupStartIso) {
          await maybeBookConfirmedPickup({
            qa,
            channel,
            buyerHandle,
            itemId: null,
            itemTitle: rawTitle,
            messageId: raw.id as string,
            phone,
            sessionId: (session?.id as string) ?? null,
          });
          didAction = true;
        }
        if (channel === "facebook" && (qa.wantsPending || qa.pickupConfirmed)) {
          await queueMarkPendingTask({
            userId,
            channel: "facebook",
            itemId: null,
            itemTitle: rawTitle,
            threadId,
            buyerHandle,
          });
          didAction = true;
        }
        if (didAction) {
          handled += 1;
        }
        // Pure closing remark (e.g. "Thanks!") needs no reply and shouldn't nag the seller.
        continue;
      }

      if (session?.id) {
        await admin
          .from("sms_sessions")
          .update({ last_offer_message_id: raw.id, updated_at: new Date().toISOString() })
          .eq("id", session.id);
      }
      await sendAndLogSms(
        userId,
        phone,
        formatOfferSms({
          itemTitle: rawTitle,
          channel,
          buyerHandle,
          offerAmount: amount,
          body: (raw.body as string | null) ?? null,
        }),
        (session?.id as string) ?? null
      );
      handled += 1;
      continue;
    }

    const scored = scoreOffer(raw as unknown as MessageRow);

    if (scored && scored.status === "open") {
      const verdict = judgeOffer(scored);
      const askPrice =
        listingPriceByItemChannel.get(`${item.id}:${channel}`) ?? num(item.list_price);
      const streetAddr = pickupAddress ? stripApartmentNumber(pickupAddress) : null;

      // Autonomous offer handling: counter or accept cleanly even when seller removed floors.
      if (autoNegotiate) {
        let autoMove: "counter" | "accept" | null = null;
        let autoCounterAt: number | null = null;

        if (verdict.move === "counter" && verdict.counterAt != null) {
          autoMove = "counter";
          autoCounterAt = verdict.counterAt;
        } else if (verdict.move === "accept") {
          autoMove = "accept";
        } else if (verdict.move === "ask" && askPrice && askPrice > 0) {
          if (scored.amount >= askPrice * 0.9) {
            autoMove = "accept";
          } else {
            const rawCounter =
              scored.amount >= askPrice * 0.6
                ? Math.round(((scored.amount + askPrice) / 2) / 5) * 5
                : Math.round((askPrice * 0.85) / 5) * 5;
            const bounded = Math.min(askPrice, Math.max(scored.amount + 1, rawCounter));
            autoMove = "counter";
            autoCounterAt = bounded;
          }
        }

        if (autoMove === "counter" && autoCounterAt != null) {
          let replyText = `I can do $${autoCounterAt.toFixed(0)} if that works for you!`;
          if (geminiConfigured() && verdict.move === "counter") {
            try {
              const drafted = await draftReply(scored, verdict);
              replyText = sanitizeOutboundText(drafted.reply);
            } catch {
              // keep fallback
            }
          }

          await queueReplyTask({
            userId,
            channel,
            itemId: item.id,
            itemTitle: item.title,
            messageId: raw.id as string,
            threadId,
            buyerHandle,
            replyText,
            move: "counter",
            counterAt: autoCounterAt,
            auto: true,
          });

          await admin
            .from("messages")
            .update({
              offer_status: "countered",
              counter_amount: autoCounterAt,
            })
            .eq("id", raw.id)
            .eq("user_id", userId);

          handled += 1;
          continue;
        }

        if (autoMove === "accept") {
          const replyText =
            channel === "facebook" && streetAddr
              ? `$${scored.amount.toFixed(0)} works for me! Pickup is at ${streetAddr} (outside the building entrance). What time works best for you?`
              : `$${scored.amount.toFixed(0)} works for me, happy to accept!`;

          await queueReplyTask({
            userId,
            channel,
            itemId: item.id,
            itemTitle: item.title,
            messageId: raw.id as string,
            threadId,
            buyerHandle,
            replyText,
            move: "accept",
            counterAt: null,
            auto: true,
          });

          await admin
            .from("messages")
            .update({ offer_status: "accepted" })
            .eq("id", raw.id)
            .eq("user_id", userId);

          handled += 1;
          continue;
        }
      }

      // Only escalate offers manually when auto-negotiate is off or no ask/floor exists.
      if (session?.id) {
        await admin
          .from("sms_sessions")
          .update({ last_offer_message_id: raw.id, updated_at: new Date().toISOString() })
          .eq("id", session.id);
      }

      const smsText = formatOfferSms({
        itemTitle: item.title,
        channel,
        buyerHandle,
        offerAmount: scored.amount,
        net: scored.net,
        floor: scored.floor,
        suggestedCounter: verdict.counterAt,
      });
      await sendAndLogSms(userId, phone, smsText, (session?.id as string) ?? null);
      handled += 1;
      continue;
    }

    // Non-offer buyer question or local pickup coordination
    if (raw.body) {
      if (autoNegotiate) {
        const threadHistory = await loadThreadHistory(channel, threadId, buyerHandle, raw.id as string);
        const qa = await tryAnswerBuyerQuestion(item, String(raw.body), {
          channel,
          buyerHandle,
          pickupAddress,
          listingDescriptions: listingDetailsByItemId.get(item.id) ?? [],
          threadHistory,
          savedRules,
        });
        let didAction = false;
        if (qa.canAnswer && qa.reply) {
          await queueReplyTask({
            userId,
            channel,
            itemId: item.id,
            itemTitle: item.title,
            messageId: raw.id as string,
            threadId,
            buyerHandle,
            replyText: qa.reply,
            move: "answer",
            counterAt: null,
            auto: true,
          });
          didAction = true;
        }
        if (qa.pickupConfirmed && qa.pickupStartIso) {
          await maybeBookConfirmedPickup({
            qa,
            channel,
            buyerHandle,
            itemId: item.id,
            itemTitle: item.title,
            messageId: raw.id as string,
            phone,
            sessionId: (session?.id as string) ?? null,
          });
          didAction = true;
        }
        if (channel === "facebook" && (qa.wantsPending || qa.pickupConfirmed)) {
          await queueMarkPendingTask({
            userId,
            channel: "facebook",
            itemId: item.id,
            itemTitle: item.title,
            threadId,
            buyerHandle,
          });
          didAction = true;
        }
        if (didAction) {
          handled += 1;
        }
        // Pure closing remark (e.g. "Thanks!") needs no reply and shouldn't nag the seller.
        continue;
      }

      if (session?.id) {
        await admin
          .from("sms_sessions")
          .update({ last_offer_message_id: raw.id, updated_at: new Date().toISOString() })
          .eq("id", session.id);
      }
      await sendAndLogSms(
        userId,
        phone,
        formatOfferSms({
          itemTitle: item.title,
          channel,
          buyerHandle,
          body: String(raw.body),
        }),
        (session?.id as string) ?? null
      );
      handled += 1;
    }
  }

  return handled;
}

/* ==========================================================================
   Instinct-style Conversational Agent Turn Runner (Gemini + Deterministic Tools)
   ========================================================================== */

async function runAgentTurn(
  contact: ContactRow,
  activeSession: SessionRow | null,
  latestMessage: string,
  currentInboundLogId: string | string[] | null
): Promise<void> {
  const admin = supabaseAdmin();
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com").replace(/\/$/, "");
  const excludedLogIds = new Set<string>(
    Array.isArray(currentInboundLogId)
      ? currentInboundLogId.filter(Boolean)
      : currentInboundLogId
        ? [currentInboundLogId]
        : []
  );

  try {
    // 1. Load live seller context & recent conversation history in parallel.
    const [
      historyRes,
      vaultRes,
      profileRes,
      nodeRes,
      itemsRes,
      identityRes,
      addrRes,
      rulesRes,
      syncsRes,
      buyerMsgsRes,
      gcalRes,
    ] = await Promise.all([
        admin
          .from("sms_messages")
          .select("id, direction, body, media_urls")
          .eq("phone", contact.phone)
          .eq("user_id", contact.user_id)
          .order("created_at", { ascending: false })
          .limit(16),
        admin
          .from("vault_credentials")
          .select("channel, session_status, last_error")
          .eq("user_id", contact.user_id),
        admin
          .from("profiles")
          .select("display_name, email, preferred_channels, onboarded_at")
          .eq("id", contact.user_id)
          .maybeSingle(),
        admin
          .from("nodes")
          .select("id, status, url")
          .eq("user_id", contact.user_id)
          .in("status", ["ready", "paused"])
          .maybeSingle(),
        admin
          .from("items")
          .select("id, title, status, list_price, floor_price, listings (id, channel, status, price, url)")
          .eq("user_id", contact.user_id)
          .order("created_at", { ascending: false })
          .limit(10),
        admin
          .from("seller_identities")
          .select("handle, display_name, forward_email, phone, ship_from_zip, default_floor_pct, shipping_note")
          .eq("user_id", contact.user_id)
          .maybeSingle(),
        admin
          .from("addresses")
          .select("id, name, line1, city, state, postcode, phone")
          .eq("user_id", contact.user_id)
          .order("is_default", { ascending: false })
          .order("created_at", { ascending: true })
          .limit(1)
          .maybeSingle(),
        admin
          .from("automation_rules")
          .select(
            "auto_refresh_enabled, auto_offer_likers_enabled, auto_price_drop_enabled, price_drop_pct, price_drop_every_days"
          )
          .eq("user_id", contact.user_id)
          .maybeSingle(),
        admin
          .from("channel_syncs")
          .select("channel, last_sync_at, found, error")
          .eq("user_id", contact.user_id),
        admin
          .from("messages")
          .select("id, channel, buyer_handle, sender, kind, offer_amount, body, received_at, responded_at")
          .eq("user_id", contact.user_id)
          .eq("direction", "incoming")
          .order("received_at", { ascending: false })
          .limit(6),
        admin
          .from("google_calendar_connections")
          .select("email, connected_at")
          .eq("user_id", contact.user_id)
          .maybeSingle(),
      ]);

    const historyRows = ((historyRes.data ?? []) as Array<{
      id: string;
      direction: "inbound" | "outbound";
      body: string | null;
      media_urls: unknown;
    }>)
      .filter((r) => !excludedLogIds.has(r.id))
      .reverse();

    const history: AgentHistoryMessage[] = historyRows.map((r) => ({
      direction: r.direction,
      body: r.body ?? "",
      hasMedia: Array.isArray(r.media_urls) && r.media_urls.length > 0,
    }));

    const vaultAccounts = ((vaultRes.data ?? []) as Array<{
      channel: Channel;
      session_status: string;
      last_error: string | null;
    }>).map((v) => ({
      channel: v.channel,
      status: v.session_status,
      lastError: v.last_error,
    }));

    const preferredChannels = Array.isArray(profileRes.data?.preferred_channels)
      ? (profileRes.data.preferred_channels as Channel[])
      : contact.default_channels ?? DEFAULT_SMS_CHANNELS;

    const onboardingDone =
      contact.onboarding_stage === "done" ||
      Boolean(profileRes.data?.onboarded_at) ||
      vaultAccounts.length > 0;

    let activeDraft: AgentStateSnapshot["activeDraft"] = null;
    let recommendedForDraft: AgentStateSnapshot["recommendedForDraft"] = null;
    if (activeSession?.item_id) {
      const draftItem = await getItemById(contact.user_id, activeSession.item_id);
      if (draftItem) {
        const chs = activeSession.channels?.length
          ? activeSession.channels
          : contact.default_channels;
        const ask = num(activeSession.suggested_price) ?? num(draftItem.list_price);
        const floor = num(activeSession.floor_price) ?? num(draftItem.floor_price);
        const netInfo = ask ? summarizeNetForChannels(ask, chs) : null;
        const rec = recommendChannelsForGarment({
          title: draftItem.title,
          brand: draftItem.brand,
          category: draftItem.category,
          condition: draftItem.condition,
          department: draftItem.department,
          material: draftItem.material,
          estimatedPrice: ask,
          styleCode: draftItem.style_code,
        });
        recommendedForDraft = {
          tier: rec.tier,
          recommended: rec.recommended,
          headline: rec.headline,
        };
        activeDraft = {
          itemId: draftItem.id,
          title: draftItem.title,
          brand: draftItem.brand,
          size: draftItem.size,
          condition: draftItem.condition,
          flaws: draftItem.flaws ?? [],
          askPrice: ask,
          floorPrice: floor,
          channels: chs,
          bestChannel: netInfo?.bestChannel ?? null,
          bestNet: netInfo?.bestNet ?? null,
          pendingQuestions: activeSession.pending_questions ?? [],
          stage: activeSession.stage,
        };
      }
    }

    let pendingBuyerMessage: AgentStateSnapshot["pendingBuyerMessage"] = null;
    if (activeSession?.last_offer_message_id) {
      const { data: msg } = await admin
        .from("messages")
        .select("*, items (id, sku, title, brand, floor_price, list_price, cost_basis)")
        .eq("id", activeSession.last_offer_message_id)
        .eq("user_id", contact.user_id)
        .maybeSingle();
      if (msg) {
        const scored = scoreOffer(msg as unknown as MessageRow);
        const verdict = scored ? judgeOffer(scored) : null;
        const msgItem = msg.items as unknown as { title?: string } | null;
        const rawMsgTitle =
          typeof (msg.raw as { item_title?: unknown } | null)?.item_title === "string"
            ? ((msg.raw as { item_title: string }).item_title).trim()
            : null;
        pendingBuyerMessage = {
          messageId: msg.id as string,
          channel: msg.channel as Channel,
          itemTitle: msgItem?.title ?? rawMsgTitle ?? "your listing",
          buyerHandle:
            (msg.buyer_handle as string | null) ?? (msg.sender as string | null) ?? "a buyer",
          kind: (msg.kind as string) ?? "message",
          offerAmount: scored?.amount ?? null,
          netIfAccepted: scored?.net ?? null,
          floorPrice: scored?.floor ?? null,
          suggestedCounter: verdict?.counterAt ?? null,
          body: (msg.body as string | null) ?? null,
        };
      }
    }

    const recentItemsRaw = (itemsRes.data ?? []) as Array<{
      id: string;
      title: string;
      status: string;
      list_price: number | string | null;
      floor_price: number | string | null;
      listings: Array<{
        id: string;
        channel: Channel;
        status: string;
        price: number | string | null;
        url: string | null;
      }> | null;
    }>;

    const recentItems: AgentStateSnapshot["recentItems"] = recentItemsRaw.map((it) => {
      const ls = it.listings ?? [];
      return {
        id: it.id,
        title: it.title,
        status: it.status,
        askPrice: num(it.list_price),
        floorPrice: num(it.floor_price),
        liveChannels: ls.filter((l) => l.status === "live").map((l) => l.channel),
        draftChannels: ls.filter((l) => l.status === "draft").map((l) => l.channel),
      };
    });

    const idRow = (identityRes.data ?? null) as {
      handle?: string | null;
      display_name?: string | null;
      forward_email?: string | null;
      phone?: string | null;
      ship_from_zip?: string | null;
      default_floor_pct?: number | null;
      shipping_note?: string | null;
    } | null;
    const addrRow = (addrRes.data ?? null) as {
      id?: string;
      name?: string | null;
      line1?: string | null;
      city?: string | null;
      state?: string | null;
      postcode?: string | null;
      phone?: string | null;
    } | null;

    const setupFullName =
      (
        idRow?.display_name ??
        addrRow?.name ??
        (profileRes.data as { display_name?: string | null } | null)?.display_name ??
        contact.display_name ??
        ""
      ).trim() || null;
    const setupEmail =
      (
        idRow?.forward_email ??
        (profileRes.data as { email?: string | null } | null)?.email ??
        ""
      ).trim() || null;
    const setupPhone = (idRow?.phone ?? contact.phone ?? addrRow?.phone ?? "").trim() || null;
    const setupZip = (addrRow?.postcode ?? idRow?.ship_from_zip ?? "").trim() || null;
    const setupPickupAddress = addrRow?.line1 ? stripApartmentNumber(addrRow.line1) : null;
    const setupFloorPct =
      typeof idRow?.default_floor_pct === "number" &&
      (idRow.default_floor_pct === 0 ||
        (idRow.default_floor_pct >= 40 && idRow.default_floor_pct <= 99))
        ? idRow.default_floor_pct
        : 80;
    const setupMissing: string[] = [];
    if (!setupFullName) setupMissing.push("full name");
    if (!setupZip && !addrRow?.line1) setupMissing.push("ship-from address");

    const livePrefs = normalizeSellerPreferences(contact);

    const state: AgentStateSnapshot = {
      onboardingDone,
      preferredChannels,
      vaultAccounts,
      activeDraft,
      pendingBuyerMessage,
      recentItems,
      hasReadyNode: Boolean(nodeRes.data && nodeRes.data.status === "ready"),
      useHouseNode: contact.use_house_node,
      googleCalendarConnected: Boolean(gcalRes.data),
      sellerPreferences: {
        notifyMode: livePrefs.notifyMode,
        notifyOnReplies: livePrefs.notifyOnReplies,
        savedRules: [...livePrefs.savedRules],
      },
      sellerSetup: {
        complete: setupMissing.length === 0,
        missing: setupMissing,
        fullName: setupFullName,
        handle: idRow?.handle ?? null,
        email: setupEmail,
        phone: setupPhone,
        shipFromZip: setupZip,
        pickupAddress: setupPickupAddress,
        defaultFloorPct: setupFloorPct,
      },
      recommendedForDraft,
      automationRules: (() => {
        const r = rowToAutomationRules(rulesRes.data as AutomationRulesRow | null);
        return {
          autoPriceDropEnabled: r.autoPriceDropEnabled,
          priceDropPct: r.priceDropPct,
          priceDropEveryDays: r.priceDropEveryDays,
          autoRefreshEnabled: r.autoRefreshEnabled,
          autoOfferLikersEnabled: r.autoOfferLikersEnabled,
        };
      })(),
      lastInboxSync: ((syncsRes.data ?? []) as Array<{
        channel: Channel;
        last_sync_at: string | null;
        found: number | null;
        error: string | null;
      }>).map((s) => ({
        channel: s.channel,
        lastSyncAt: s.last_sync_at,
        found: Number(s.found ?? 0),
        error: s.error,
      })),
      recentBuyerMessages: ((buyerMsgsRes.data ?? []) as Array<{
        id: string;
        channel: Channel;
        buyer_handle: string | null;
        sender: string | null;
        kind: string | null;
        offer_amount: number | string | null;
        body: string | null;
        received_at: string | null;
        responded_at: string | null;
      }>).map((m) => ({
        id: m.id,
        channel: m.channel,
        buyerHandle: m.buyer_handle || m.sender || "buyer",
        kind: m.kind || "message",
        offerAmount: num(m.offer_amount),
        body: m.body,
        receivedAt: m.received_at,
        responded: Boolean(
          m.responded_at &&
            (!m.received_at || Date.parse(m.responded_at) >= Date.parse(m.received_at))
        ),
      })),
    };

    // Helper: match an item strictly by natural query ("trek", "led mask", "rf device", "jeans").
    const findItemByQuery = async (query: string): Promise<ItemRow | null> => {
      const needle = query.trim().toLowerCase();
      if (!needle) return null;

      const exact = recentItemsRaw.find(
        (it) => it.status !== "sold" && it.title.toLowerCase().includes(needle)
      );
      if (exact) return getItemById(contact.user_id, exact.id);

      const tokens = needle.split(/[^a-z0-9]+/i).filter((t) => t.length >= 2);
      if (tokens.length > 0) {
        const allTokens = recentItemsRaw.find(
          (it) =>
            it.status !== "sold" &&
            tokens.every((tok) => it.title.toLowerCase().includes(tok))
        );
        if (allTokens) return getItemById(contact.user_id, allTokens.id);

        let best: { id: string; score: number } | null = null;
        for (const it of recentItemsRaw) {
          if (it.status === "sold") continue;
          const hay = it.title.toLowerCase();
          const score = tokens.filter((tok) => hay.includes(tok)).length;
          if (score > 0 && (!best || score > best.score)) {
            best = { id: it.id, score };
          }
        }
        if (best) return getItemById(contact.user_id, best.id);
      }

      // Fallback search across older non-sold items beyond the top 10.
      const escapedNeedle = needle.replace(/[%_\\]/g, "");
      if (escapedNeedle.length >= 2) {
        const { data: dbMatch } = await admin
          .from("items")
          .select("id")
          .eq("user_id", contact.user_id)
          .neq("status", "sold")
          .ilike("title", `%${escapedNeedle}%`)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (dbMatch?.id) return getItemById(contact.user_id, dbMatch.id as string);
      }

      return null;
    };

    // Helper: match an item by natural query ("led mask", "rf device", "jeans") or fall back to active draft.
    const resolveTargetItem = async (query?: string): Promise<ItemRow | null> => {
      if (query && query.trim()) {
        const matched = await findItemByQuery(query);
        if (matched) return matched;
      }
      if (activeSession?.item_id) {
        return getItemById(contact.user_id, activeSession.item_id);
      }
      const firstOpen = recentItemsRaw.find((it) => it.status !== "sold");
      return firstOpen ? getItemById(contact.user_id, firstOpen.id) : null;
    };

    const tools: AgentToolExecutors = {
      saveMarketplaces: async (channels) => {
        const now = new Date().toISOString();
        const smsChannels = channels.filter((c) => !isConsignment(c));

        await admin
          .from("sms_contacts")
          .update({
            ...(smsChannels.length > 0 ? { default_channels: smsChannels } : {}),
            onboarding_stage: "done",
          })
          .eq("id", contact.id);

        await admin
          .from("profiles")
          .update({ preferred_channels: channels, onboarded_at: now })
          .eq("id", contact.user_id);

        if (activeSession?.id && smsChannels.length > 0) {
          await admin
            .from("sms_sessions")
            .update({ channels: smsChannels, updated_at: now })
            .eq("id", activeSession.id);
        }

        const connectedSet = new Set(
          vaultAccounts.filter((v) => v.status === "connected").map((v) => v.channel)
        );
        const unconnected = channels.filter((c) => !connectedSet.has(c));
        const connectPath =
          unconnected.length > 0 ? `/vault?connect=${unconnected.join(",")}&wizard=1` : "/vault?wizard=1";
        const link = await mintFirstPartyLink(contact, connectPath);

        return {
          ok: true,
          savedMarketplaces: formatMarketplaceNames(channels),
          unconnectedMarketplaces: formatMarketplaceNames(unconnected),
          vaultUrl: link ?? `${siteUrl}${connectPath}`,
        };
      },

      getVaultLink: async (channels) => {
        const path =
          channels && channels.length > 0
            ? `/vault?connect=${channels.join(",")}&wizard=1`
            : "/vault?wizard=1";
        const link = await mintFirstPartyLink(contact, path);
        return {
          ok: true,
          vaultUrl: link ?? `${siteUrl}${path}`,
          note: link
            ? "1-click sign-in link straight to encrypted Marketplace Vault with the inline Google/Apple connect modal."
            : "Guest on shared house account — can sign in with email or ask for their own private browser.",
        };
      },

      getWebClosetLink: async () => {
        const link = await mintFirstPartyLink(contact, "/");
        return {
          ok: true,
          webUrl: link ?? `${siteUrl}/login`,
        };
      },

      submitVerificationCode: async (code, channel) => {
        const message = await handleVerifyCode(contact, code, channel);
        return { ok: true, message };
      },

      updateCurrentItem: async (patch) => {
        let item: ItemRow | null = null;
        if (patch.itemQuery && patch.itemQuery.trim()) {
          item = await findItemByQuery(patch.itemQuery);
        }
        if (!item && activeSession?.last_offer_message_id) {
          const { data: offerMsg } = await admin
            .from("messages")
            .select("item_id")
            .eq("id", activeSession.last_offer_message_id)
            .eq("user_id", contact.user_id)
            .maybeSingle();
          if (offerMsg?.item_id) {
            item = await getItemById(contact.user_id, offerMsg.item_id as string);
          }
        }
        if (!item) {
          item = await resolveTargetItem(patch.itemQuery);
        }
        if (!item) return { ok: false, error: "No matching item found to update." };

        const isSessionItem = Boolean(activeSession?.id && activeSession.item_id === item.id);
        const updates: Record<string, unknown> = {};
        if (patch.title) updates.title = patch.title;
        if (patch.brand) updates.brand = patch.brand;
        if (patch.size) updates.size = patch.size;
        if (patch.condition) updates.condition = patch.condition;
        if (patch.color) updates.color = patch.color;
        if (patch.material) updates.material = patch.material;
        if (patch.clearFlaws) {
          updates.flaws = [];
        } else if (patch.addFlaws?.length) {
          updates.flaws = [...new Set([...(item.flaws ?? []), ...patch.addFlaws])];
        }
        if (patch.notes && patch.notes.trim()) {
          const cleanNote = patch.notes.trim();
          const existingNotes = (item.notes ?? "").trim();
          if (!existingNotes.toLowerCase().includes(cleanNote.toLowerCase())) {
            updates.notes = [existingNotes, cleanNote].filter(Boolean).join("\n");
          }
        }

        const nextChannels = patch.channels?.length
          ? patch.channels
          : isSessionItem && activeSession?.channels?.length
            ? activeSession.channels
            : contact.default_channels;
        const nextAsk =
          patch.askPrice ??
          (isSessionItem ? num(activeSession?.suggested_price) : null) ??
          num(item.list_price) ??
          40;
        const rawFloor =
          patch.floorPrice ??
          (isSessionItem ? num(activeSession?.floor_price) : null) ??
          num(item.floor_price);
        const nextFloor =
          rawFloor === 0
            ? 0
            : Math.min(nextAsk, rawFloor ?? (setupFloorPct === 0 ? 0 : Math.round(nextAsk * 0.8)));

        if (patch.askPrice !== undefined || isSessionItem) {
          updates.list_price = nextAsk;
        }
        if (patch.floorPrice !== undefined || patch.askPrice !== undefined || isSessionItem) {
          updates.floor_price = nextFloor;
        }

        if (Object.keys(updates).length > 0) {
          await admin.from("items").update(updates).eq("id", item.id).eq("user_id", contact.user_id);
        }

        // If the seller explicitly changed the ask price, update draft/live listings AND
        // queue cloud-browser reprice tasks on every live marketplace so prices stay in sync.
        const livePriceSyncChannels: string[] = [];
        if (patch.askPrice !== undefined && patch.askPrice > 0) {
          const { data: liveBefore } = await admin
            .from("listings")
            .select("id, channel, url, external_id, title, price")
            .eq("user_id", contact.user_id)
            .eq("item_id", item.id)
            .eq("status", "live");

          await admin
            .from("listings")
            .update({ price: nextAsk })
            .eq("user_id", contact.user_id)
            .eq("item_id", item.id)
            .in("status", ["draft", "live"]);

          for (const row of (liveBefore ?? []) as Array<{
            id: string;
            channel: Channel;
            url: string | null;
            external_id: string | null;
            title: string | null;
            price: number | string | null;
          }>) {
            if (row.channel === "therealreal") continue;
            const prevPrice = num(row.price);
            const { error: taskErr } = await admin.from("node_tasks").insert({
              user_id: contact.user_id,
              kind: "refresh_listing",
              channel: row.channel,
              item_id: item.id,
              listing_id: row.id,
              payload: {
                url: row.url ?? null,
                externalId: row.external_id ?? null,
                title: row.title ?? item.title,
                price: nextAsk,
                priceDropFrom: prevPrice && prevPrice > 0 ? prevPrice : undefined,
                reprice: true,
              },
              status: "queued",
            });
            if (!taskErr) {
              livePriceSyncChannels.push(CHANNEL_LABEL[row.channel] ?? row.channel);
            }
          }
        }
        if (isSessionItem && activeSession?.id) {
          await admin
            .from("sms_sessions")
            .update({
              stage: "confirming",
              pending_questions: [],
              suggested_price: nextAsk,
              floor_price: nextFloor,
              channels: nextChannels,
              updated_at: new Date().toISOString(),
            })
            .eq("id", activeSession.id);
        }

        const refreshed = (await getItemById(contact.user_id, item.id)) ?? item;
        if ((patch.brand || patch.title) && !refreshed.comps) {
          await queueAutoCompsForItems(contact.user_id, [refreshed], {
            source: "sms_update",
          });
        }

        const net = summarizeNetForChannels(nextAsk, nextChannels);
        return {
          ok: true,
          itemId: refreshed.id,
          title: refreshed.title,
          size: refreshed.size,
          condition: refreshed.condition,
          notes: refreshed.notes,
          askPrice: nextAsk,
          floorPrice: nextFloor,
          livePriceSyncQueued: livePriceSyncChannels,
          channels: net.marketplaceList,
          bestChannel: net.bestChannelLabel,
          bestNet: net.bestNet,
        };
      },

      publishCurrentItem: async (opts) => {
        const item = await resolveTargetItem(opts.itemQuery);
        if (!item) {
          return { ok: false, error: "No matching item is ready to post yet — send a photo first." };
        }

        const isSessionItem = activeSession?.item_id === item.id;
        const ask =
          opts.askPrice ??
          (isSessionItem ? num(activeSession?.suggested_price) : null) ??
          num(item.list_price) ??
          40;
        const floor = Math.min(
          ask,
          opts.floorPrice ??
            (isSessionItem ? num(activeSession?.floor_price) : null) ??
            num(item.floor_price) ??
            Math.round(ask * 0.8)
        );

        const rec = recommendChannelsForGarment({
          title: item.title,
          brand: item.brand,
          category: item.category,
          condition: item.condition,
          department: item.department,
          material: item.material,
          estimatedPrice: ask,
          styleCode: item.style_code,
        });
        const channels: Channel[] = opts.channels?.length
          ? opts.channels
          : rec.tier === "general_goods"
            ? ["ebay", "facebook"]
            : isSessionItem && activeSession?.channels?.length
              ? activeSession.channels
              : contact.default_channels;

        await admin
          .from("items")
          .update({ list_price: ask, floor_price: floor, review_state: "confirmed" })
          .eq("id", item.id)
          .eq("user_id", contact.user_id);

        const refreshed = (await getItemById(contact.user_id, item.id)) ?? item;
        const { queued, skipped, hasNode } = await draftAndQueueChannels(
          contact.user_id,
          refreshed,
          channels,
          ask
        );

        const { data: liveNow } = await admin
          .from("listings")
          .select("channel, url, price")
          .eq("item_id", item.id)
          .eq("user_id", contact.user_id)
          .eq("status", "live");

        if (activeSession?.id && isSessionItem) {
          await admin
            .from("sms_sessions")
            .update({
              stage: queued.length > 0 ? "queued" : "listed",
              suggested_price: ask,
              floor_price: floor,
              channels: queued.length ? queued : channels,
              updated_at: new Date().toISOString(),
            })
            .eq("id", activeSession.id);
        }

        return {
          ok: true,
          title: item.title,
          askPrice: ask,
          floorPrice: floor,
          queuedMarketplaces: queued.length > 0 ? formatMarketplaceNames(queued) : null,
          alreadyLive: (liveNow ?? []).map((l) => ({
            channel: CHANNEL_LABEL[l.channel as Channel] ?? l.channel,
            url: l.url,
            price: Number(l.price),
          })),
          skippedChannels: skipped,
          browserOnline: hasNode,
        };
      },

      addReferencePhotos: async (opts) => {
        const item = await resolveTargetItem(opts.itemQuery);
        if (!item) {
          return {
            ok: false,
            error: "No matching item found — send a photo of the item first.",
          };
        }
        const res = await attachReferencePhotosForItem({
          userId: contact.user_id,
          itemId: item.id,
          count: opts.count ?? 3,
          queryOverride: opts.query ?? null,
          sourceUrl: opts.sourceUrl ?? null,
        });
        if (!res.ok) return { ok: false, error: res.error };
        return {
          ok: true,
          title: item.title,
          added: res.added,
          totalPhotos: res.totalPhotos,
          source: res.sourceName || res.sourceDomain || "the product website",
          note: "Kept your real item photo as Cover #1 and appended the official website reference photos right after it.",
        };
      },

      cancelCurrentDraft: async () => {
        if (activeSession?.id) {
          await admin
            .from("sms_sessions")
            .update({ stage: "cancelled", updated_at: new Date().toISOString() })
            .eq("id", activeSession.id);
        }
        return { ok: true };
      },

      getClosetOverview: async () => {
        const [{ data: items }, { data: sales }] = await Promise.all([
          admin
            .from("items")
            .select("id, title, status, list_price, floor_price, listings (channel, status, url)")
            .eq("user_id", contact.user_id)
            .order("created_at", { ascending: false })
            .limit(12),
          admin
            .from("sales")
            .select("sold_price, fees (amount)")
            .eq("user_id", contact.user_id),
        ]);

        const rows = (items ?? []) as Array<{
          title: string;
          status: string;
          list_price: number | string | null;
          floor_price: number | string | null;
          listings: Array<{ channel: Channel; status: string; url: string | null }> | null;
        }>;

        const totalSales = (sales ?? []).length;
        const totalNet = (sales ?? []).reduce((sum, s) => {
          const gross = num((s as { sold_price: number | string }).sold_price) ?? 0;
          const feeSum = ((s as { fees?: Array<{ amount: number | string }> }).fees ?? []).reduce(
            (fs, f) => fs + (num(f.amount) ?? 0),
            0
          );
          return sum + Math.max(0, gross - feeSum);
        }, 0);

        return {
          ok: true,
          itemCount: rows.length,
          totalSales,
          totalNetProceeds: Math.round(totalNet * 100) / 100,
          vaultConnected: vaultAccounts.filter((v) => v.status === "connected").map((v) => v.channel),
          items: rows.map((it) => ({
            title: it.title,
            status: it.status,
            ask: num(it.list_price),
            floor: num(it.floor_price),
            liveOn: (it.listings ?? []).filter((l) => l.status === "live").map((l) => l.channel),
            draftOn: (it.listings ?? []).filter((l) => l.status === "draft").map((l) => l.channel),
          })),
        };
      },

      repriceItems: async (opts) => {
        const targets: ItemRow[] = [];
        if (opts.scope === "all_active") {
          for (const it of recentItemsRaw) {
            if (it.status === "sold") continue;
            if (opts.itemQuery && !it.title.toLowerCase().includes(opts.itemQuery.toLowerCase())) {
              continue;
            }
            const full = await getItemById(contact.user_id, it.id);
            if (full) targets.push(full);
          }
        } else {
          const one = await resolveTargetItem(opts.itemQuery);
          if (one) targets.push(one);
        }

        if (targets.length === 0) {
          return { ok: false, error: "No matching active items found to reprice." };
        }

        const results: Array<{ title: string; oldAsk: number; newAsk: number; floor: number; hitFloor: boolean }> = [];
        for (const item of targets) {
          const currentAsk = num(item.list_price) ?? 40;
          const rawFloor = num(item.floor_price);
          const floor =
            rawFloor === 0
              ? 0
              : Math.min(currentAsk, rawFloor ?? (setupFloorPct === 0 ? 0 : Math.round(currentAsk * 0.8)));

          let nextAsk: number;
          let hitFloor = false;
          if (opts.mode === "set_to_floor") {
            nextAsk = floor > 0 ? floor : 1;
            hitFloor = floor > 0;
          } else if (opts.mode === "set_exact" && opts.amount != null) {
            const minPrice = floor > 0 ? floor : 1;
            nextAsk = Math.max(minPrice, Math.round(opts.amount));
            hitFloor = floor > 0 && opts.amount <= floor;
          } else {
            const drop = computePriceDrop({
              currentAsk,
              floor,
              mode: opts.mode === "percent_drop" ? "percent" : "dollars",
              amount: opts.amount ?? 10,
            });
            nextAsk = drop.nextAsk;
            hitFloor = drop.hitFloor;
          }

          await admin
            .from("items")
            .update({ list_price: nextAsk })
            .eq("id", item.id)
            .eq("user_id", contact.user_id);

          await admin
            .from("listings")
            .update({ price: nextAsk })
            .eq("item_id", item.id)
            .eq("user_id", contact.user_id)
            .in("status", ["draft", "live"]);

          // Queue live marketplace price updates on the cloud browser whenever price actually dropped.
          if (nextAsk < currentAsk) {
            const { data: liveListings } = await admin
              .from("listings")
              .select("id, channel, url, title")
              .eq("item_id", item.id)
              .eq("user_id", contact.user_id)
              .eq("status", "live");

            for (const liveRow of liveListings ?? []) {
              const ch = liveRow.channel as Channel;
              if (isConsignment(ch)) continue;
              await admin.from("node_tasks").insert({
                user_id: contact.user_id,
                kind: "refresh_listing",
                channel: ch,
                item_id: item.id,
                listing_id: liveRow.id as string,
                payload: {
                  url: (liveRow.url as string | null) ?? null,
                  title: (liveRow.title as string | null) ?? item.title,
                  price: nextAsk,
                  priceDropFrom: currentAsk,
                },
                status: "queued",
              });
            }
          }

          if (activeSession?.item_id === item.id) {
            await admin
              .from("sms_sessions")
              .update({ suggested_price: nextAsk, updated_at: new Date().toISOString() })
              .eq("id", activeSession.id);
          }

          results.push({ title: item.title, oldAsk: currentAsk, newAsk: nextAsk, floor, hitFloor });
        }

        return { ok: true, updated: results };
      },

      respondToBuyer: async (opts) => {
        let targetMsgId: string | null = activeSession?.last_offer_message_id ?? null;

        if (opts.buyerHandle) {
          const needle = opts.buyerHandle.trim().toLowerCase();
          const { data: recentIncoming } = await admin
            .from("messages")
            .select("id, buyer_handle, sender")
            .eq("user_id", contact.user_id)
            .eq("direction", "incoming")
            .order("received_at", { ascending: false })
            .limit(15);
          const matched = (recentIncoming ?? []).find((m) => {
            const h = String(m.buyer_handle ?? m.sender ?? "").toLowerCase();
            return h.includes(needle) || needle.includes(h);
          });
          if (matched?.id) targetMsgId = matched.id as string;
        }

        if (!targetMsgId) {
          const { data: recentForUnreplied } = await admin
            .from("messages")
            .select("id, received_at, responded_at")
            .eq("user_id", contact.user_id)
            .eq("direction", "incoming")
            .order("received_at", { ascending: false })
            .limit(10);
          const firstUnreplied = (
            (recentForUnreplied ?? []) as Array<{
              id: string;
              received_at: string | null;
              responded_at: string | null;
            }>
          ).find((m) => {
            if (!m.responded_at) return true;
            if (!m.received_at) return false;
            return Date.parse(m.received_at) > Date.parse(m.responded_at);
          });
          if (firstUnreplied?.id) targetMsgId = firstUnreplied.id;
        }

        if (!targetMsgId) {
          return {
            ok: false,
            error: "No synced buyer message found yet — run check_inbox first so I can pull the live thread.",
          };
        }

        if (opts.action === "reply") {
          const text = (opts.message ?? "").trim();
          if (!text) return { ok: false, error: "Message text is required." };

          const { data: pendingMsg } = await admin
            .from("messages")
            .select("id, channel, item_id, thread_id, buyer_handle, sender, raw, items (title)")
            .eq("id", targetMsgId)
            .eq("user_id", contact.user_id)
            .maybeSingle();

          if (!pendingMsg) return { ok: false, error: "Couldn't find that buyer message." };

          const channel = pendingMsg.channel as Channel;
          const matchedItemId = (pendingMsg.item_id as string | null) ?? null;
          const joinedItem = pendingMsg.items as unknown as { title?: string | null } | null;
          const rawItemTitle =
            typeof (pendingMsg.raw as { item_title?: unknown } | null)?.item_title === "string"
              ? ((pendingMsg.raw as { item_title: string }).item_title).trim()
              : null;
          const resolvedItemTitle = joinedItem?.title?.trim() || rawItemTitle || null;

          await queueReplyTask({
            userId: contact.user_id,
            channel,
            itemId: matchedItemId,
            itemTitle: resolvedItemTitle,
            messageId: pendingMsg.id as string,
            threadId: (pendingMsg.thread_id as string | null) ?? null,
            buyerHandle:
              (pendingMsg.buyer_handle as string | null) ??
              (pendingMsg.sender as string | null) ??
              "buyer",
            replyText: text,
            move: "answer",
            counterAt: null,
          });

          if (activeSession?.id && activeSession.last_offer_message_id === targetMsgId) {
            await admin
              .from("sms_sessions")
              .update({ last_offer_message_id: null, updated_at: new Date().toISOString() })
              .eq("id", activeSession.id);
          }

          return {
            ok: true,
            channel: CHANNEL_LABEL[channel],
            itemTitle: resolvedItemTitle,
            buyerHandle: (pendingMsg.buyer_handle as string | null) ?? (pendingMsg.sender as string | null),
            queuedReply: text,
          };
        }

        const offerCmd =
          opts.action === "accept"
            ? ({ kind: "accept_offer" } as const)
            : opts.action === "counter"
              ? ({ kind: "counter_offer", amount: opts.amount ?? 0 } as const)
              : ({ kind: "decline_offer" } as const);

        if (offerCmd.kind === "counter_offer" && offerCmd.amount <= 0) {
          return { ok: false, error: "Specify a counter-offer price." };
        }

        if (!activeSession) {
          return { ok: false, error: "No active SMS session for offer decision." };
        }
        const sessionForOffer: SessionRow = { ...activeSession, last_offer_message_id: targetMsgId };
        const outcome = await handleOfferResponse(contact, sessionForOffer, offerCmd);
        return { ok: true, summary: outcome };
      },

      markItemSold: async (opts) => {
        const target = await resolveTargetItem(opts.itemQuery);
        if (!target) return { ok: false, error: "No matching active item found to mark sold." };

        const targetSession: SessionRow | null =
          activeSession?.item_id === target.id
            ? activeSession
            : {
                id: activeSession?.id ?? "",
                phone: contact.phone,
                user_id: contact.user_id,
                item_id: target.id,
                stage: "listed",
                pending_photo_ids: [],
                pending_questions: [],
                suggested_price: target.list_price,
                floor_price: target.floor_price,
                channels: contact.default_channels,
                last_offer_message_id: null,
              };

        const summary = await handleMarkSold(contact, targetSession, {
          kind: "mark_sold",
          channel: opts.channel,
          price: opts.price,
        });
        return { ok: true, summary };
      },

      setupPersonalBrowser: async () => {
        void provisionPersonalNodeForSms(contact);
        return {
          ok: true,
          note: "Started spinning up their private browser node and Vault; they'll get a text once it's ready.",
        };
      },

      sendContactCard: async () => {
        const cardUrl = flockContactCardUrl();
        if (sendblueConfigured()) {
          const sent = await sendSendblueMessage(contact.phone, "", cardUrl);
          if (sent.ok) {
            await logSms({
              userId: contact.user_id,
              sessionId: activeSession?.id ?? null,
              phone: contact.phone,
              direction: "outbound",
              twilioSid: sent.sid || null,
              body: "[Flock contact card]",
              mediaUrls: [cardUrl],
            });
            return { ok: true, sent: true, cardUrl };
          }
        }
        return { ok: true, sent: false, cardUrl };
      },

      getIdentityLink: async () => {
        const link = await mintFirstPartyLink(contact, "/identity");
        return {
          ok: true,
          identityUrl: link ?? `${siteUrl}/identity`,
          note: "1-click link to Seller Identities to view or manage per-marketplace emails and inbox.",
        };
      },

      createMarketplaceAccounts: async (opts) => {
        const draftRecChannels = recommendedForDraft
          ? recommendedForDraft.recommended.filter((c) => !isConsignment(c))
          : [];
        const targetChannels =
          opts.channels && opts.channels.length > 0
            ? opts.channels
            : draftRecChannels.length > 0 && vaultAccounts.length === 0
              ? draftRecChannels
              : preferredChannels.length > 0
                ? preferredChannels
                : DEFAULT_AUTO_ONBOARD_CHANNELS;

        const outcome = await autoCreateMarketplaceAccountsForUser({
          userId: contact.user_id,
          channels: targetChannels,
          handleHint: opts.handleHint ?? null,
          displayNameHint: contact.display_name,
          source: "sms_agent_yes",
        });

        if (!outcome.ok) {
          return { ok: false, error: outcome.error };
        }

        const smsChannels = targetChannels.filter((c) => !isConsignment(c));
        await admin
          .from("sms_contacts")
          .update({
            ...(smsChannels.length > 0 ? { default_channels: smsChannels } : {}),
            onboarding_stage: "done",
          })
          .eq("id", contact.id);

        let spinningUpNode = false;
        if (!outcome.hasReadyNode && !contact.use_house_node) {
          spinningUpNode = true;
          void provisionPersonalNodeForSms(contact);
        }

        const identityUrl = await mintFirstPartyLink(contact, "/identity");
        const launchUrl = outcome.hasReadyNode
          ? await mintFirstPartyLink(contact, "/api/nodes/launch")
          : null;

        return {
          ok: true,
          handle: outcome.handle,
          aliasDomain: outcome.aliasDomain,
          queuedMarketplaces: outcome.queued.map((q) => ({
            channel: CHANNEL_LABEL[q.channel],
            aliasEmail: q.aliasEmail,
          })),
          alreadyConnected: formatMarketplaceNames(outcome.alreadyConnected),
          failed: outcome.failed.map((f) => ({
            channel: CHANNEL_LABEL[f.channel],
            error: f.error,
          })),
          hasReadyNode: outcome.hasReadyNode,
          spinningUpNode,
          identityUrl: identityUrl ?? `${siteUrl}/identity`,
          launchUrl,
          nextStep:
            "Invite the seller to text a photo of an item right now so their draft is ready and auto-publishes once accounts finish; note that Flock will pause and ping them if any marketplace asks for a CAPTCHA or phone code.",
        };
      },

      runAutopilot: async (opts) => {
        const link = await mintFirstPartyLink(contact, "/autopilot");
        if (opts.action === "open_autopilot") {
          return { ok: true, autopilotUrl: link ?? `${siteUrl}/autopilot` };
        }
        const { data: live } = await admin
          .from("listings")
          .select("id, channel, item_id, url, title, price, items ( floor_price )")
          .eq("user_id", contact.user_id)
          .eq("status", "live");
        const rows = (live ?? []) as unknown as Array<{
          id: string;
          channel: Channel;
          item_id: string;
          url: string | null;
          title: string | null;
          price: number;
          items: { floor_price: number | null } | null;
        }>;
        const filtered =
          opts.channels && opts.channels.length > 0
            ? rows.filter((r) => opts.channels!.includes(r.channel))
            : rows;

        if (opts.action === "share") {
          const shareChannels = Array.from(
            new Set(
              (opts.channels && opts.channels.length > 0
                ? opts.channels
                : filtered.map((r) => r.channel)
              ).filter((c) => ["poshmark", "depop", "grailed", "mercari"].includes(c))
            )
          );
          let queued = 0;
          for (const ch of shareChannels) {
            const { error } = await admin.from("node_tasks").insert({
              user_id: contact.user_id,
              kind: "share_closet",
              channel: ch,
              payload: { maxItems: 10 },
              status: "queued",
            });
            if (!error) queued++;
          }
          return {
            ok: true,
            action: "share",
            queued,
            channels: shareChannels,
            autopilotUrl: link ?? `${siteUrl}/autopilot`,
          };
        }

        if (opts.action === "refresh") {
          let queued = 0;
          for (const row of filtered.slice(0, 12)) {
            const { error } = await admin.from("node_tasks").insert({
              user_id: contact.user_id,
              kind: "refresh_listing",
              channel: row.channel,
              item_id: row.item_id,
              listing_id: row.id,
              payload: { url: row.url, title: row.title, price: Number(row.price ?? 0) },
              status: "queued",
            });
            if (!error) queued++;
          }
          return {
            ok: true,
            action: "refresh",
            queued,
            autopilotUrl: link ?? `${siteUrl}/autopilot`,
          };
        }

        // send_offers (strictly floor-safe)
        const discountPct = Math.min(50, Math.max(5, Math.round(opts.discountPct ?? 10)));
        let queued = 0;
        let skippedFloor = 0;
        for (const row of filtered.slice(0, 12)) {
          if (!["poshmark", "depop", "mercari", "ebay", "grailed"].includes(row.channel)) continue;
          const ask = Number(row.price ?? 0);
          const floor = row.items?.floor_price != null ? Number(row.items.floor_price) : null;
          if (!(ask > 0) || floor === null || floor < 0) {
            skippedFloor++;
            continue;
          }
          const minOffer = floor === 0 ? 1 : Math.ceil(floor);
          if (ask <= minOffer) {
            skippedFloor++;
            continue;
          }
          const rawOffer = Math.floor(ask * (1 - discountPct / 100));
          const offerPrice = Math.max(minOffer, rawOffer);
          if (offerPrice >= ask) {
            skippedFloor++;
            continue;
          }
          const { error } = await admin.from("node_tasks").insert({
            user_id: contact.user_id,
            kind: "send_offers",
            channel: row.channel,
            item_id: row.item_id,
            listing_id: row.id,
            payload: {
              url: row.url,
              title: row.title,
              askPrice: ask,
              offerPrice,
              discountPct,
              shippingDiscount: false,
            },
            status: "queued",
          });
          if (!error) queued++;
        }
        return {
          ok: true,
          action: "send_offers",
          queued,
          skippedFloor,
          discountPct,
          autopilotUrl: link ?? `${siteUrl}/autopilot`,
        };
      },

      configureAutopilot: async (input) => {
        const validated = validateAutomationRulesPatch({
          autoPriceDropEnabled: input.autoPriceDropEnabled,
          priceDropPct: input.priceDropPct !== undefined ? Math.round(input.priceDropPct) : undefined,
          priceDropEveryDays:
            input.priceDropEveryDays !== undefined ? Math.round(input.priceDropEveryDays) : undefined,
          autoRefreshEnabled: input.autoRefreshEnabled,
          autoOfferLikersEnabled: input.autoOfferLikersEnabled,
          offerDiscountPct:
            input.offerDiscountPct !== undefined ? Math.round(input.offerDiscountPct) : undefined,
        });
        if (!validated.ok) return { ok: false, error: validated.error };

        const now = new Date().toISOString();
        const { data: saved, error } = await admin
          .from("automation_rules")
          .upsert(
            {
              user_id: contact.user_id,
              ...validated.dbPatch,
              updated_at: now,
            },
            { onConflict: "user_id" }
          )
          .select(
            "auto_refresh_enabled, auto_offer_likers_enabled, offer_discount_pct, auto_price_drop_enabled, price_drop_pct, price_drop_every_days"
          )
          .single();

        if (error) return { ok: false, error: error.message };
        const rules = rowToAutomationRules(saved as AutomationRulesRow);
        return {
          ok: true,
          autoPriceDropEnabled: rules.autoPriceDropEnabled,
          priceDropPct: rules.priceDropPct,
          priceDropEveryDays: rules.priceDropEveryDays,
          schedule: "Daily at 9:00 AM ET (floor-protected, updates live marketplace prices, and pings you here via iMessage whenever prices drop)",
          autoRefreshEnabled: rules.autoRefreshEnabled,
          autoOfferLikersEnabled: rules.autoOfferLikersEnabled,
          offerDiscountPct: rules.offerDiscountPct,
        };
      },

      checkInbox: async (input) => {
        const liveChannels = Array.from(
          new Set(
            recentItems.flatMap((it) => it.liveChannels).filter((c) => !isConsignment(c))
          )
        );
        const targets: Channel[] =
          input.channels && input.channels.length > 0
            ? input.channels.filter((c) => !isConsignment(c))
            : liveChannels.length > 0
              ? liveChannels
              : ["ebay", "facebook"];

        const { data: openSyncs } = await admin
          .from("node_tasks")
          .select("channel")
          .eq("user_id", contact.user_id)
          .eq("kind", "sync_inbox")
          .in("status", ["queued", "running"]);
        const alreadyOpen = new Set((openSyncs ?? []).map((r) => r.channel as string));

        const queuedChannels: Channel[] = [];
        for (const ch of targets.slice(0, 4)) {
          if (alreadyOpen.has(ch)) {
            queuedChannels.push(ch);
            continue;
          }
          const { error } = await admin.from("node_tasks").insert({
            user_id: contact.user_id,
            kind: "sync_inbox",
            channel: ch,
            payload: { notifyWhenEmpty: true, source: "sms_check" },
            status: "queued",
          });
          if (!error) queuedChannels.push(ch);
        }

        return {
          ok: true,
          liveCheckQueuedFor: queuedChannels.map((c) => CHANNEL_LABEL[c]),
          browserOnline: Boolean(nodeRes.data && nodeRes.data.status === "ready"),
          alreadySyncedMessages: ((buyerMsgsRes.data ?? []) as Array<{
            channel: Channel;
            buyer_handle: string | null;
            sender: string | null;
            body: string | null;
            offer_amount: number | string | null;
            received_at: string | null;
          }>).map((m) => ({
            channel: CHANNEL_LABEL[m.channel] ?? m.channel,
            buyerHandle: m.buyer_handle || m.sender || "buyer",
            body: m.body,
            offerAmount: num(m.offer_amount),
            receivedAt: m.received_at,
          })),
          note: "Your cloud browser is opening the live marketplace inbox right now (~30-60s) and will text you automatically as soon as it finishes reading.",
        };
      },

      schedulePickup: async (input) => {
        const query = (input.itemQuery ?? "").trim().toLowerCase();
        const matchedItem = query
          ? recentItems.find((it) => it.title.toLowerCase().includes(query))
          : activeDraft
            ? recentItems.find((it) => it.id === activeDraft.itemId) ?? recentItems[0]
            : recentItems[0];
        const ch: Channel = input.channel ?? "facebook";
        const itemTitle = matchedItem?.title ?? (input.itemQuery?.trim() || "Marketplace item");
        const booked = await recordFinalizedPickup({
          userId: contact.user_id,
          channel: ch,
          buyerHandle: input.buyerHandle,
          itemId: matchedItem?.id ?? null,
          itemTitle,
          pickupAddress: setupPickupAddress ?? "2244 Jackson Ave",
          scheduledAtIso: input.pickupTimeIso,
          notes: input.notes ?? null,
        });
        if (!booked.ok) return { ok: false, error: booked.error };
        return {
          ok: true,
          when: formatPickupForSms(booked.scheduledAtIso),
          pickupAddress: booked.pickupAddress,
          itemTitle,
          buyerHandle: input.buyerHandle,
          googleSynced: booked.googleSynced,
          googleConnected: booked.googleConnected,
          googleEventLink: booked.googleEventLink,
          googleError: booked.googleError,
          connectGoogleCalendarUrl: booked.googleConnected
            ? null
            : `${siteUrl}/auth/google?calendar=1&next=/settings`,
          addToGoogleCalendarUrl: booked.templateUrl,
        };
      },

      saveSellerSetup: async (input) => {
        const now = new Date().toISOString();
        const fullName = (input.fullName ?? "").trim().slice(0, 120) || setupFullName;
        const email = (input.email ?? "").trim().toLowerCase().slice(0, 254) || setupEmail;
        const phone = (input.phone ?? "").trim().slice(0, 32) || setupPhone || contact.phone;
        const street = stripApartmentNumber((input.street ?? "").trim()).slice(0, 160);
        const city = (input.city ?? "").trim().slice(0, 80) || addrRow?.city || null;
        const stateCode = (input.state ?? "").trim().slice(0, 40) || addrRow?.state || null;
        const zip = (input.zip ?? "").trim().slice(0, 20) || setupZip;
        const floorPct =
          typeof input.defaultFloorPct === "number"
            ? input.defaultFloorPct === 0
              ? 0
              : Math.min(99, Math.max(40, Math.round(input.defaultFloorPct)))
            : setupFloorPct;
        const shippingNote =
          input.shippingNote !== undefined
            ? input.shippingNote.trim().slice(0, 300) || null
            : idRow?.shipping_note ?? null;

        const handle =
          (input.handle ? sanitizeHandle(input.handle) : idRow?.handle) ||
          sanitizeHandle(email || fullName || contact.phone || "seller");

        await admin
          .from("seller_identities")
          .upsert(
            {
              user_id: contact.user_id,
              handle,
              display_name: fullName,
              forward_email: email,
              alias_domain: defaultAliasDomain(),
              phone,
              ship_from_zip: zip,
              default_floor_pct: floorPct,
              shipping_note: shippingNote,
              auto_forward_mail: Boolean(email),
              updated_at: now,
            },
            { onConflict: "user_id" }
          );

        if (fullName) {
          await admin.from("profiles").update({ display_name: fullName }).eq("id", contact.user_id);
          await admin.from("sms_contacts").update({ display_name: fullName }).eq("id", contact.id);
        }

        if (street || zip) {
          const line1 = street || addrRow?.line1 || [city, stateCode, zip].filter(Boolean).join(", ");
          if (addrRow?.id) {
            await admin
              .from("addresses")
              .update({
                name: fullName,
                line1,
                city,
                state: stateCode,
                postcode: zip,
                country: "US",
                phone,
                is_default: true,
              })
              .eq("id", addrRow.id)
              .eq("user_id", contact.user_id);
          } else {
            await admin.from("addresses").insert({
              user_id: contact.user_id,
              label: "Home",
              name: fullName,
              line1,
              city,
              state: stateCode,
              postcode: zip,
              country: "US",
              phone,
              is_default: true,
            });
          }
        }

        if (shippingNote !== null) {
          await admin
            .from("listing_defaults")
            .upsert(
              {
                user_id: contact.user_id,
                footer: shippingNote,
                updated_at: now,
              },
              { onConflict: "user_id" }
            );
        }

        const remainingMissing: string[] = [];
        if (!fullName) remainingMissing.push("full name");
        if (!zip && !street && !addrRow?.line1) remainingMissing.push("ship-from address");

        return {
          ok: true,
          complete: remainingMissing.length === 0,
          missing: remainingMissing,
          saved: {
            fullName,
            handle,
            email,
            phone,
            shipFromZip: zip,
            defaultFloorPct: floorPct,
            shippingNote,
          },
        };
      },

      saveSellerPreferences: async (input) => {
        if (input.notifyMode === "deals_only" || input.notifyMode === "all") {
          livePrefs.notifyMode = input.notifyMode;
          if (input.notifyOnReplies === undefined) {
            livePrefs.notifyOnReplies = input.notifyMode === "all";
          }
        }
        if (typeof input.notifyOnReplies === "boolean") {
          livePrefs.notifyOnReplies = input.notifyOnReplies;
        }
        if (input.addRule && input.addRule.trim()) {
          const cleaned = sanitizeOutboundText(input.addRule).trim().slice(0, 220);
          if (cleaned) {
            const lower = cleaned.toLowerCase();
            if (!livePrefs.savedRules.some((r) => r.trim().toLowerCase() === lower)) {
              livePrefs.savedRules.push(cleaned);
              if (livePrefs.savedRules.length > 25) {
                livePrefs.savedRules = livePrefs.savedRules.slice(-25);
              }
            }
          }
        }
        if (input.removeRule && input.removeRule.trim()) {
          const needle = input.removeRule.trim().toLowerCase();
          livePrefs.savedRules = livePrefs.savedRules.filter((r) => {
            const rl = r.trim().toLowerCase();
            if (rl === needle) return false;
            if (needle.length >= 3 && rl.includes(needle)) return false;
            return true;
          });
        }

        const { error } = await admin
          .from("sms_contacts")
          .update({
            notify_mode: livePrefs.notifyMode,
            notify_on_replies: livePrefs.notifyOnReplies,
            saved_rules: livePrefs.savedRules,
          })
          .eq("id", contact.id);

        if (error) {
          return { ok: false, error: `Could not save seller preferences: ${error.message}` };
        }

        return {
          ok: true,
          notifyMode: livePrefs.notifyMode,
          notifyOnReplies: livePrefs.notifyOnReplies,
          savedRules: [...livePrefs.savedRules],
        };
      },

      markListingPending: async (opts) => {
        const channel: Channel = opts.channel ?? "facebook";
        let targetItem: ItemRow | null = opts.itemQuery?.trim()
          ? await findItemByQuery(opts.itemQuery)
          : null;
        let matchedThreadId: string | null = null;
        let matchedBuyerHandle: string | null = opts.buyerHandle?.trim() || null;
        let fallbackTitle: string | null = opts.itemQuery?.trim() || null;

        if (!targetItem && matchedBuyerHandle) {
          const needle = matchedBuyerHandle.toLowerCase();
          const { data: recentMsgs } = await admin
            .from("messages")
            .select("item_id, thread_id, buyer_handle, sender, raw")
            .eq("user_id", contact.user_id)
            .eq("channel", channel)
            .eq("direction", "incoming")
            .order("received_at", { ascending: false })
            .limit(15);
          const hit = (recentMsgs ?? []).find((m) => {
            const h = String(m.buyer_handle ?? m.sender ?? "").toLowerCase();
            return h && (h.includes(needle) || needle.includes(h));
          });
          if (hit) {
            matchedThreadId = (hit.thread_id as string | null) ?? null;
            matchedBuyerHandle =
              (hit.buyer_handle as string | null) ?? (hit.sender as string | null) ?? matchedBuyerHandle;
            if (hit.item_id) {
              targetItem = await getItemById(contact.user_id, hit.item_id as string);
            }
            const rt = (hit.raw as { item_title?: unknown } | null)?.item_title;
            if (typeof rt === "string" && rt.trim()) fallbackTitle = rt.trim();
          }
        }

        if (!targetItem && !matchedThreadId) {
          targetItem = await resolveTargetItem(opts.itemQuery);
        }

        if (!targetItem && !matchedThreadId) {
          return {
            ok: false,
            error: "No matching item or Messenger thread found to mark pending.",
          };
        }

        const res = await queueMarkPendingTask({
          userId: contact.user_id,
          channel,
          itemId: targetItem?.id ?? null,
          itemTitle: targetItem?.title ?? fallbackTitle,
          threadId: matchedThreadId,
          buyerHandle: matchedBuyerHandle,
        });

        if (res.error) {
          return { ok: false, error: res.error };
        }

        return {
          ok: true,
          queued: res.queued,
          alreadyQueued: Boolean(res.alreadyQueued),
          channel: CHANNEL_LABEL[res.channel] ?? res.channel,
          itemTitle: res.itemTitle,
          listingUrl: res.listingUrl,
          threadId: res.threadId,
          buyerHandle: res.buyerHandle,
        };
      },
    };

    const rawReply = await runConversationalSmsAgent({
      latestMessage,
      history,
      state,
      tools,
    });
    const reply = sanitizeOutboundText(rawReply);

    await sendAndLogSms(contact.user_id, contact.phone, reply, activeSession?.id ?? null);
  } catch (err) {
    console.error("[flock/sms-agent] turn failed:", err);
    await sendAndLogSms(
      contact.user_id,
      contact.phone,
      "Hit a quick snag on my end. Mind saying that again?",
      activeSession?.id ?? null
    );
  }
}

/* ==========================================================================
   Synced Web Chat Interface (/chat <-> iMessage shared sms_messages thread)
   ========================================================================== */

export type WebChatMessage = {
  id: string;
  direction: "inbound" | "outbound";
  body: string;
  mediaUrls: string[];
  createdAt: string;
};

/**
 * Find the authenticated seller's primary SMS/iMessage contact (e.g. +16015948002)
 * so Web Chat shares 100% of the exact same conversation history and AI context
 * as their iPhone iMessage thread. Creates a virtual `web:<userId>` contact if
 * they haven't texted from a phone yet.
 */
export async function resolveWebChatContact(userId: string): Promise<ContactRow> {
  const admin = supabaseAdmin();
  let existingRes = await admin
    .from("sms_contacts")
    .select(CONTACT_SELECT_FULL)
    .eq("user_id", userId)
    .order("last_inbound_at", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();

  if (existingRes.error && isMissingColumnError(existingRes.error)) {
    existingRes = await admin
      .from("sms_contacts")
      .select(CONTACT_SELECT_BASE)
      .eq("user_id", userId)
      .order("last_inbound_at", { ascending: false, nullsFirst: false })
      .limit(1)
      .maybeSingle();
  }

  if (existingRes.data) {
    return normalizeContactRow(existingRes.data as unknown as Record<string, unknown>);
  }

  const { data: profile } = await admin
    .from("profiles")
    .select("display_name, preferred_channels")
    .eq("id", userId)
    .maybeSingle();

  const virtualPhone = `web:${userId}`;
  const defaultChannels =
    Array.isArray(profile?.preferred_channels) && profile.preferred_channels.length > 0
      ? (profile.preferred_channels as Channel[])
      : DEFAULT_SMS_CHANNELS;

  let createdRes = await admin
    .from("sms_contacts")
    .upsert(
      {
        phone: virtualPhone,
        user_id: userId,
        display_name: (profile?.display_name as string | null) ?? null,
        use_house_node: false,
        default_channels: defaultChannels,
        auto_negotiate: true,
        onboarding_stage: "done",
        last_inbound_at: new Date().toISOString(),
      },
      { onConflict: "phone" }
    )
    .select(CONTACT_SELECT_FULL)
    .single();

  if (createdRes.error && isMissingColumnError(createdRes.error)) {
    createdRes = await admin
      .from("sms_contacts")
      .select(CONTACT_SELECT_BASE)
      .eq("phone", virtualPhone)
      .single();
  }

  if (createdRes.error || !createdRes.data) {
    throw new Error(createdRes.error?.message ?? "Could not initialize web chat contact.");
  }
  return normalizeContactRow(createdRes.data as unknown as Record<string, unknown>);
}

export async function getWebChatHistory(
  userId: string,
  limit = 80
): Promise<{
  phone: string;
  hasImessage: boolean;
  messages: WebChatMessage[];
}> {
  const admin = supabaseAdmin();
  const contact = await resolveWebChatContact(userId);
  const { data: rows } = await admin
    .from("sms_messages")
    .select("id, direction, body, media_urls, created_at")
    .eq("user_id", userId)
    .eq("phone", contact.phone)
    .order("created_at", { ascending: false })
    .limit(Math.min(120, Math.max(10, limit)));

  const ordered = ((rows ?? []) as Array<{
    id: string;
    direction: "inbound" | "outbound";
    body: string | null;
    media_urls: unknown;
    created_at: string;
  }>).reverse();

  // Resolve any `storage:<path>` references to fresh 1-hour signed URLs in one batch.
  const storagePaths = new Set<string>();
  for (const r of ordered) {
    const arr = Array.isArray(r.media_urls) ? (r.media_urls as unknown[]) : [];
    for (const u of arr) {
      if (typeof u === "string" && u.startsWith("storage:")) {
        storagePaths.add(u.slice("storage:".length));
      }
    }
  }

  const signedByPath = new Map<string, string>();
  if (storagePaths.size > 0) {
    const { data: signed } = await admin.storage
      .from(BUCKET)
      .createSignedUrls([...storagePaths], 3600);
    for (const entry of signed ?? []) {
      if (entry.path && entry.signedUrl) signedByPath.set(entry.path, entry.signedUrl);
    }
  }

  const messages: WebChatMessage[] = ordered.map((r) => {
    const rawUrls = Array.isArray(r.media_urls) ? (r.media_urls as unknown[]) : [];
    const mediaUrls = rawUrls
      .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
      .map((u) => (u.startsWith("storage:") ? signedByPath.get(u.slice("storage:".length)) ?? "" : u))
      .filter((u) => /^https?:\/\//i.test(u));

    return {
      id: r.id,
      direction: r.direction,
      body: (r.body ?? "").trim(),
      mediaUrls,
      createdAt: r.created_at,
    };
  });

  return {
    phone: contact.phone,
    hasImessage: !contact.phone.startsWith("web:"),
    messages,
  };
}

/**
 * Send a text and/or photo message to Flock from the web app (`/chat`), running
 * the exact same agent brain and logging directly into the shared `sms_messages`
 * thread so iPhone iMessage and `sellonflock.com/chat` stay 100% synced.
 */
export async function sendWebChatMessage(input: {
  userId: string;
  body: string;
  files?: Array<{ data: Buffer; contentType: string; filename: string }>;
  mirrorToSms?: boolean;
}): Promise<{ ok: true; messages: WebChatMessage[] } | { ok: false; error: string }> {
  const text = input.body.trim();
  const files = (input.files ?? []).slice(0, 8);
  if (!text && files.length === 0) {
    return { ok: false, error: "Type a message or attach a photo first." };
  }

  const admin = supabaseAdmin();
  const contact = await resolveWebChatContact(input.userId);
  const activeSession = await getLatestActiveSession(contact.phone, contact.user_id);
  const skipSmsPush = input.mirrorToSms !== true;

  // Store lightweight preview copies of attached web-chat images so they render
  // cleanly in the synced chat thread even after items are created/edited.
  const storedMediaRefs: string[] = [];
  const intakeMedia: Array<{ url: string; contentType: string; data: Buffer; filename: string }> = [];

  for (const file of files) {
    const normalized = await normalizeImageUpload(file.data, file.contentType, file.filename);
    const previewPath = `${input.userId}/webchat/${randomUUID()}${normalized.ext}`;
    const { error: upErr } = await admin.storage.from(BUCKET).upload(previewPath, normalized.data, {
      contentType: normalized.contentType,
      upsert: false,
    });
    if (!upErr) {
      storedMediaRefs.push(`storage:${previewPath}`);
    }
    intakeMedia.push({
      url: `storage:${previewPath}`,
      contentType: normalized.contentType,
      data: normalized.data,
      filename: file.filename || `photo${normalized.ext}`,
    });
  }

  const claim = await logSms({
    userId: contact.user_id,
    sessionId: activeSession?.id ?? null,
    phone: contact.phone,
    direction: "inbound",
    twilioSid: `web-${randomUUID()}`,
    body: text,
    mediaUrls: storedMediaRefs,
  });

  await admin
    .from("sms_contacts")
    .update({ last_inbound_at: new Date().toISOString() })
    .eq("id", contact.id);

  await webChatDeliveryCtx.run({ skipSmsPush }, async () => {
    if (intakeMedia.length > 0) {
      if (contact.onboarding_stage === "ask_channels") {
        await admin
          .from("sms_contacts")
          .update({ onboarding_stage: "done" })
          .eq("id", contact.id);
      }
      await processMediaIntake(contact, activeSession, intakeMedia, text);
      return;
    }

    let hasPending2fa = false;
    try {
      const { count } = await admin
        .from("vault_credentials")
        .select("id", { count: "exact", head: true })
        .eq("user_id", contact.user_id)
        .eq("session_status", "needs_2fa");
      hasPending2fa = (count ?? 0) > 0;
    } catch {
      // ignore
    }

    const cmd = parseSmsCommand(text, {
      hasPendingOffer: Boolean(activeSession?.last_offer_message_id),
      hasPending2fa,
      currentChannels: activeSession?.channels ?? contact.default_channels,
    });

    if (cmd.kind === "verify_code") {
      const reply = await handleVerifyCode(contact, cmd.code, cmd.channel);
      await sendAndLogSms(contact.user_id, contact.phone, reply, activeSession?.id ?? null);
      return;
    }

    await runAgentTurn(contact, activeSession, text, claim.id);
  });

  const fresh = await getWebChatHistory(input.userId, 80);
  return { ok: true, messages: fresh.messages };
}
