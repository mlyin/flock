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
import { compQuery, priceFromComps, trustworthy, type CompStats } from "./comps";
import { judgeOffer, type Verdict } from "./negotiate";
import { draftReply } from "./negotiate-reply";
import { scoreOffer, type MessageRow } from "./offers";
import { provisionNode, provisionerConfigured } from "./nodes-server";
import { encryptToken, tokenEncryptionReady } from "./secrets";
import type { FillJobStatus } from "./nodes";
import {
  DEFAULT_SMS_CHANNELS,
  extractPrices,
  formatChannelList,
  formatHelpSms,
  formatIntakeReply,
  formatJobNotification,
  formatOfferSms,
  parseSmsCommand,
  suggestSmsPricing,
} from "./sms";
import {
  downloadTwilioMedia,
  isImageMedia,
  isPhoneAllowed,
  normalizePhone,
  sendSms,
  type InboundTwilioSms,
} from "./twilio";
import { normalizeImageUpload } from "./heic";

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
};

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

/** Find the Flock user_id owning the house account / house browser node. */
export async function resolveHouseUserId(): Promise<string | null> {
  const envId = (process.env.FLOCK_HOUSE_USER_ID ?? "").trim();
  if (envId) return envId;

  const admin = supabaseAdmin();
  const { data: houseNode } = await admin
    .from("nodes")
    .select("user_id")
    .eq("is_house", true)
    .in("status", ["ready", "paused", "provisioning"])
    .limit(1)
    .maybeSingle();

  if (houseNode?.user_id) return houseNode.user_id as string;

  // Fallback for single-owner dogfooding before is_house is flipped: if there is
  // exactly one ready node in the deployment, use its owner.
  const { data: single } = await admin
    .from("nodes")
    .select("user_id")
    .eq("status", "ready")
    .limit(2);
  if (single && single.length === 1) return single[0].user_id as string;

  return null;
}

/** Look up or auto-register a phone contact under the house Flock account. */
export async function resolveSmsContact(phone: string): Promise<ContactRow | null> {
  const normalized = normalizePhone(phone);
  if (!normalized) return null;

  const admin = supabaseAdmin();
  const { data: existing } = await admin
    .from("sms_contacts")
    .select("id, phone, user_id, display_name, use_house_node, default_channels, auto_negotiate")
    .eq("phone", normalized)
    .maybeSingle();

  if (existing) {
    await admin
      .from("sms_contacts")
      .update({ last_inbound_at: new Date().toISOString() })
      .eq("id", existing.id);
    return existing as unknown as ContactRow;
  }

  const houseUserId = await resolveHouseUserId();
  if (!houseUserId) return null;

  const { data: created, error } = await admin
    .from("sms_contacts")
    .insert({
      phone: normalized,
      user_id: houseUserId,
      use_house_node: true,
      default_channels: DEFAULT_SMS_CHANNELS,
      auto_negotiate: true,
      last_inbound_at: new Date().toISOString(),
    })
    .select("id, phone, user_id, display_name, use_house_node, default_channels, auto_negotiate")
    .single();

  if (error || !created) return null;
  return created as unknown as ContactRow;
}

async function logSms(input: {
  userId: string;
  sessionId?: string | null;
  phone: string;
  direction: "inbound" | "outbound";
  twilioSid?: string | null;
  body: string;
  mediaUrls?: string[];
}) {
  await supabaseAdmin()
    .from("sms_messages")
    .insert({
      user_id: input.userId,
      session_id: input.sessionId ?? null,
      phone: input.phone,
      direction: input.direction,
      twilio_sid: input.twilioSid ?? null,
      body: input.body,
      media_urls: input.mediaUrls ?? [],
    });
}

async function sendAndLogSms(
  userId: string,
  phone: string,
  body: string,
  sessionId?: string | null
) {
  const sent = await sendSms(phone, body);
  await logSms({
    userId,
    sessionId,
    phone,
    direction: "outbound",
    twilioSid: sent.ok && sent.sid ? sent.sid : null,
    body,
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
      "id, user_id, sku, title, brand, category, size, sizes, style_code, fit, color, material, department, condition, flaws, measurements, notes, list_price, floor_price, cost_basis, comps, sms_seller_phone, status"
    )
    .eq("id", itemId)
    .eq("user_id", userId)
    .maybeSingle();

  return (data as unknown as ItemRow | null) ?? null;
}

/** Queue a background eBay sold-comp lookup on the user's browser node. */
async function queueCompsTask(userId: string, item: Pick<ItemRow, "id" | "brand" | "title" | "category" | "department" | "size" | "style_code">): Promise<boolean> {
  const q = compQuery(item, { narrow: false });
  if (!q) return false;

  const admin = supabaseAdmin();
  const { data: node } = await admin
    .from("nodes")
    .select("id")
    .eq("user_id", userId)
    .eq("status", "ready")
    .maybeSingle();

  if (!node) return false;

  const { error } = await admin.from("node_tasks").insert({
    user_id: userId,
    node_id: node.id,
    kind: "comps",
    channel: "ebay",
    item_id: item.id,
    payload: { url: q.url, query: q.query },
    status: "queued",
  });
  return !error;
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
      category: { type: "string", enum: [...CATEGORIES, ""], description: "Only if seller corrected garment category." },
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
        "Extract ONLY facts explicitly stated in the seller's text message to update a resale garment listing. Leave every unmentioned field empty or 0. Never guess or invent facts.",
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
  const titleParts = [item.brand, item.title, item.size ? `Size ${item.size}` : null].filter(Boolean);
  const title = titleParts.join(" ").replace(/\s+/g, " ").trim().slice(0, 95) || item.title;
  const flaws = (item.flaws ?? []).filter(Boolean);
  const lines = [
    `${title} — ${item.condition} condition.`,
    item.color ? `Color: ${item.color}` : null,
    item.material ? `Material: ${item.material}` : null,
    flaws.length ? `Flaws: ${flaws.join("; ")}.` : "No visible flaws noted.",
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
      } else if (channel === "vinted" || channel === "mercari") {
        title = draft.vinted.title;
        description = draft.vinted.description;
        draftMeta = { price: draft.price };
      } else if (channel === "facebook") {
        title = fb.title;
        description = fb.description;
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
    // Unique partial index rejects duplicate open jobs (23505) — treat as already queued.
    if (!error || error.code === "23505") {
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

  // Deduplicate Twilio webhook retries by MessageSid.
  const { data: seen } = await admin
    .from("sms_messages")
    .select("id")
    .eq("twilio_sid", inbound.sid)
    .maybeSingle();
  if (seen) {
    return { immediateReply: null };
  }

  const activeSession = await getLatestActiveSession(contact.phone, contact.user_id);

  await logSms({
    userId: contact.user_id,
    sessionId: activeSession?.id ?? null,
    phone: contact.phone,
    direction: "inbound",
    twilioSid: inbound.sid,
    body: inbound.body,
    mediaUrls: inbound.media.map((m) => m.url),
  });

  // 1. Photo(s) attached -> kick off vision intake asynchronously so Twilio never times out.
  const imageMedia = inbound.media.filter((m) => isImageMedia(m.contentType));
  if (imageMedia.length > 0) {
    return {
      immediateReply:
        imageMedia.length === 1
          ? "Got your photo — identifying the item and checking prices now..."
          : `Got your ${imageMedia.length} photos — identifying the item and checking prices now...`,
      asyncWork: async () => {
        await processMediaIntake(contact, activeSession, imageMedia, inbound.body);
      },
    };
  }

  // 2. Text-only message -> parse intent.
  const cmd = parseSmsCommand(inbound.body, {
    hasPendingOffer: Boolean(activeSession?.last_offer_message_id),
    currentChannels: activeSession?.channels ?? contact.default_channels,
  });

  if (cmd.kind === "help") {
    const reply = formatHelpSms();
    await logSms({ userId: contact.user_id, sessionId: activeSession?.id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  if (cmd.kind === "status") {
    const reply = await buildStatusReply(contact);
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
      immediateReply: "Setting up your own private Flock browser node now — I'll text you the login link shortly...",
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
    const reply = "Text a photo of what you want to sell to get started (or text STATUS / HELP).";
    await logSms({ userId: contact.user_id, phone: contact.phone, direction: "outbound", body: reply });
    return { immediateReply: reply };
  }

  const item = await getItemById(contact.user_id, activeSession.item_id);
  if (!item) {
    const reply = "Couldn't find that item anymore — text a fresh photo to start a new one.";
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

  if (cmd.kind === "confirm") {
    const ask = cmd.ask ?? num(activeSession.suggested_price) ?? num(item.list_price) ?? 40;
    const floor = Math.min(ask, cmd.floor ?? num(activeSession.floor_price) ?? num(item.floor_price) ?? Math.round(ask * 0.8));
    const channels = activeSession.channels?.length ? activeSession.channels : contact.default_channels;

    return {
      immediateReply: `On it — writing listings for ${item.title} at $${ask} (floor $${floor}) and queueing ${formatChannelList(channels)}...`,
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

        const msg = hasNode
          ? `Queued ${item.title} ($${ask} / floor $${floor}) on ${formatChannelList(queued)}. I'll text you live links as each posts.`
          : `Drafted & queued ${item.title} ($${ask} / floor $${floor}) on ${formatChannelList(queued)}. Note: no browser node is currently online, so it will auto-post as soon as the node starts.`;
        await sendAndLogSms(contact.user_id, contact.phone, msg, activeSession.id);
      },
    };
  }

  // Freeform reply while a buyer message/question is awaiting seller input -> forward as reply task
  if (activeSession.last_offer_message_id) {
    const { data: pendingMsg } = await admin
      .from("messages")
      .select("id, kind, channel, item_id, thread_id, buyer_handle, sender")
      .eq("id", activeSession.last_offer_message_id)
      .eq("user_id", contact.user_id)
      .maybeSingle();

    if (pendingMsg && pendingMsg.kind !== "offer") {
      const channel = pendingMsg.channel as Channel;
      await queueReplyTask({
        userId: contact.user_id,
        channel,
        itemId: (pendingMsg.item_id as string | null) ?? item.id,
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

/** Download MMS photos, identify with Claude vision, create draft item, queue eBay comps. */
async function processMediaIntake(
  contact: ContactRow,
  activeSession: SessionRow | null,
  media: Array<{ url: string; contentType: string }>,
  caption: string
) {
  const admin = supabaseAdmin();
  const uploadedIds: string[] = [];
  const photosForModel: GarmentPhoto[] = [];

  try {
    for (const m of media.slice(0, 8)) {
      const downloaded = await downloadTwilioMedia(m.url);
      const { data, contentType, ext } = await normalizeImageUpload(
        downloaded.data,
        downloaded.contentType || m.contentType,
        m.url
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

    // If the seller just sent extra photos for a draft item still in clarifying/confirming,
    // attach them directly to that item instead of creating a duplicate item.
    if (
      activeSession &&
      activeSession.item_id &&
      (activeSession.stage === "clarifying" || activeSession.stage === "confirming") &&
      !caption
    ) {
      const existingItem = await getItemById(contact.user_id, activeSession.item_id);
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
          activeSession.id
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

    const channels = contact.default_channels?.length ? contact.default_channels : DEFAULT_SMS_CHANNELS;
    const pricing = suggestSmsPricing({
      existingAsk: captionPrices.ask,
      existingFloor: captionPrices.floor,
      draftSuggested,
      channels,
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
    // sold prices arrive while the seller is reviewing the text.
    const checkingComps = await queueCompsTask(contact.user_id, {
      id: item.id as string,
      brand: x.brand || null,
      title: x.title || "Untitled item",
      category: x.category || "Other",
      department: x.department || null,
      size: x.size || null,
      style_code: x.style_code || null,
    });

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
    checkingComps = await queueCompsTask(contact.user_id, refreshed);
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
 * Generate a 1-click first-party magic link straight into the seller's Flock
 * browser closet (`https://www.sellonflock.com/auth/callback?token_hash=...`).
 *
 * Security: friends sharing the house account never receive a login link to the
 * house owner's admin account — only personal-account contacts or the explicit
 * house owner phone (`FLOCK_OWNER_PHONE`, or sole contact if unset) get a link.
 */
async function handleWebLogin(contact: ContactRow): Promise<string> {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com").replace(/\/$/, "");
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
    if (!allowedOwner) {
      return `Open the web app at ${siteUrl}/login with your email — or text CONNECT MY ACCOUNTS first to get your own private Flock closet & browser.`;
    }
  }

  const { data: userRes, error: userErr } = await admin.auth.admin.getUserById(contact.user_id);
  const email = userRes?.user?.email;
  if (userErr || !email) {
    return `Open the Flock web app anytime at ${siteUrl}/login.`;
  }

  const { data: linkData, error: linkErr } = await admin.auth.admin.generateLink({
    type: "magiclink",
    email,
    options: { redirectTo: `${siteUrl}/auth/callback?next=/` },
  });

  const hashedToken = linkData?.properties?.hashed_token;
  if (linkErr || !hashedToken) {
    return `Couldn't mint a 1-click link right now — sign in with ${email} at ${siteUrl}/login.`;
  }

  const magicUrl = `${siteUrl}/auth/callback?token_hash=${encodeURIComponent(hashedToken)}&type=magiclink&next=/`;
  return `Open your Flock browser closet (1-click sign-in, valid once):\n${magicUrl}`;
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
      ? "Works for me — go ahead and grab it!"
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
    .select("id, channel, status, price, url, external_id")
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
        soldOn: soldChannel,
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

    await sendAndLogSms(
      personalUserId,
      contact.phone,
      `Your private Flock browser is ready!\nURL: ${provisioned.url}\nUser: ${slug}\nPass: ${provisioned.password}\nSign into Depop/FB/eBay/etc. once, close tabs, then text photos as usual.`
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
    const { data: listing } = await admin
      .from("listings")
      .select("items (id, title, sms_seller_phone)")
      .eq("id", input.listingId)
      .eq("user_id", input.userId)
      .maybeSingle();

    const item = (listing?.items as unknown as { id: string; title: string; sms_seller_phone: string | null } | null) ?? null;
    if (!item?.sms_seller_phone) return;

    const { data: node } = await admin
      .from("nodes")
      .select("url")
      .eq("user_id", input.userId)
      .eq("status", "ready")
      .maybeSingle();

    const body = formatJobNotification({
      channel: input.channel,
      title: item.title,
      status: input.status,
      nodeUrl: (node?.url as string | null) ?? null,
      detail: input.detail,
    });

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

    const band = priceFromComps(stats);
    const pricing = suggestSmsPricing({
      comps: stats,
      channels: (session.channels as Channel[]) ?? DEFAULT_SMS_CHANNELS,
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

    const body =
      `eBay sold comps for ${item.title}: ${stats.n} sales, $${band.low.toFixed(0)}–$${band.high.toFixed(0)} (median $${band.suggested.toFixed(0)}). ` +
      `Updated to ask $${pricing.ask} / floor $${pricing.floor}. Text YES to list, or send your own price.`;

    await sendAndLogSms(userId, session.phone as string, body, session.id as string);
  } catch {
    // Best-effort.
  }
}

async function queueReplyTask(input: {
  userId: string;
  channel: Channel;
  itemId: string | null;
  messageId: string;
  threadId: string | null;
  buyerHandle: string;
  replyText: string;
  move: string;
  counterAt: number | null;
}) {
  const admin = supabaseAdmin();
  const threadUrl =
    input.channel === "depop" && input.threadId
      ? `https://www.depop.com/messages/${input.threadId}/`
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
      replyText: input.replyText,
      move: input.move,
      counterAt: input.counterAt,
    },
    status: "queued",
  });
}

/**
 * Decide whether a non-offer buyer question can be answered strictly from
 * verified garment facts. Never invents condition, fit, or history claims.
 */
async function tryAnswerBuyerQuestion(
  item: ItemRow,
  buyerText: string
): Promise<{ canAnswer: boolean; reply: string | null }> {
  if (!geminiConfigured() || !buyerText.trim()) {
    return { canAnswer: false, reply: null };
  }

  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["canAnswer", "reply"],
    properties: {
      canAnswer: {
        type: "boolean",
        description:
          "True ONLY if every part of the buyer's question is directly answered by the provided item record. False for measurements not listed, try-on requests, smoke/pet history not listed, or anything uncertain.",
      },
      reply: {
        type: "string",
        description: "One or two short plain sentences answering the buyer if canAnswer is true, else empty string.",
      },
    },
  } as const;

  const facts = [
    `Title: ${item.title}`,
    `Brand: ${item.brand ?? "not recorded"}`,
    `Size: ${item.size ?? "not recorded"}`,
    `All tag sizes: ${JSON.stringify(item.sizes ?? {})}`,
    `Fit: ${item.fit ?? "not recorded"}`,
    `Color: ${item.color ?? "not recorded"}`,
    `Material: ${item.material ?? "not recorded"}`,
    `Condition: ${item.condition}`,
    `Flaws: ${(item.flaws ?? []).length ? (item.flaws ?? []).join("; ") : "none recorded"}`,
    `Measurements: ${JSON.stringify(item.measurements ?? {})}`,
    `Notes: ${item.notes ?? "none"}`,
  ].join("\n");

  try {
    const out = await generateGeminiJson<{ canAnswer: boolean; reply: string }>({
      model: GEMINI_FAST_MODEL,
      system:
        "You answer buyer questions on a clothing resale marketplace using ONLY facts explicitly present in the item record. Never invent measurements, provenance, smoke/pet status, or condition claims. If anything asked is not in the record, set canAnswer to false.",
      parts: [{ text: `${facts}\n\nBuyer message: "${buyerText.slice(0, 400)}"` }],
      schema: schema as unknown as Record<string, unknown>,
      maxOutputTokens: 300,
      temperature: 0.1,
    });
    const parsed = out.data;
    return {
      canAnswer: Boolean(parsed.canAnswer && parsed.reply.trim()),
      reply: parsed.reply.trim() || null,
    };
  } catch {
    return { canAnswer: false, reply: null };
  }
}

/**
 * Run Flock's deterministic offer negotiation and factual Q&A on freshly
 * synced marketplace messages, routing auto-counters to the browser node and
 * escalating decisions/unknown questions to the seller over SMS.
 */
export async function processIncomingMessagesForSms(
  userId: string,
  freshMessageIds: string[]
): Promise<number> {
  if (freshMessageIds.length === 0) return 0;

  const admin = supabaseAdmin();
  const { data: rows } = await admin
    .from("messages")
    .select(
      "*, items (id, sku, title, brand, floor_price, list_price, cost_basis, sms_seller_phone, size, sizes, fit, color, material, condition, flaws, measurements, notes, category, department, style_code, comps, status, user_id)"
    )
    .eq("user_id", userId)
    .eq("direction", "incoming")
    .in("id", freshMessageIds);

  if (!rows?.length) return 0;

  let handled = 0;

  for (const raw of rows) {
    const item = raw.items as unknown as ItemRow | null;
    if (!item?.sms_seller_phone) continue;

    const { data: contact } = await admin
      .from("sms_contacts")
      .select("id, phone, auto_negotiate")
      .eq("phone", item.sms_seller_phone)
      .maybeSingle();

    const phone = item.sms_seller_phone;
    const autoNegotiate = contact?.auto_negotiate ?? true;
    const channel = raw.channel as Channel;
    const buyerHandle = (raw.buyer_handle as string | null) ?? (raw.sender as string | null) ?? "A buyer";

    // Find latest SMS session for this item so replies map cleanly to last_offer_message_id.
    const { data: session } = await admin
      .from("sms_sessions")
      .select("id")
      .eq("item_id", item.id)
      .eq("phone", phone)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    const scored = scoreOffer(raw as unknown as MessageRow);

    if (scored && scored.status === "open") {
      const verdict = judgeOffer(scored);

      // Auto-counter strictly above floor when enabled; accept/ask/decline always
      // loop the seller in via SMS so binding sales never happen silently.
      if (autoNegotiate && verdict.move === "counter" && verdict.counterAt != null) {
        let replyText = `I can do $${verdict.counterAt.toFixed(0)} if that works for you.`;
        if (geminiConfigured()) {
          try {
            const drafted = await draftReply(scored, verdict);
            replyText = drafted.reply;
          } catch {
            // keep fallback
          }
        }

        await queueReplyTask({
          userId,
          channel,
          itemId: item.id,
          messageId: raw.id as string,
          threadId: (raw.thread_id as string | null) ?? null,
          buyerHandle,
          replyText,
          move: "counter",
          counterAt: verdict.counterAt,
        });

        await admin
          .from("messages")
          .update({
            offer_status: "countered",
            counter_amount: verdict.counterAt,
            responded_at: new Date().toISOString(),
          })
          .eq("id", raw.id)
          .eq("user_id", userId);

        const headsUp = formatOfferSms({
          itemTitle: item.title,
          channel,
          buyerHandle,
          autoAction: `Auto-countered ${buyerHandle}'s $${scored.amount.toFixed(0)} offer at $${verdict.counterAt.toFixed(0)}`,
        });
        await sendAndLogSms(userId, phone, headsUp, (session?.id as string) ?? null);
        handled += 1;
        continue;
      }

      // Escalate accept/decline/ask to the seller by SMS with full net-after-fees math.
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

    // Non-offer buyer question
    if (raw.body) {
      if (autoNegotiate) {
        const qa = await tryAnswerBuyerQuestion(item, String(raw.body));
        if (qa.canAnswer && qa.reply) {
          await queueReplyTask({
            userId,
            channel,
            itemId: item.id,
            messageId: raw.id as string,
            threadId: (raw.thread_id as string | null) ?? null,
            buyerHandle,
            replyText: qa.reply,
            move: "answer",
            counterAt: null,
          });
          await sendAndLogSms(
            userId,
            phone,
            formatOfferSms({
              itemTitle: item.title,
              channel,
              buyerHandle,
              autoAction: `Answered ${buyerHandle}: "${qa.reply}"`,
            }),
            (session?.id as string) ?? null
          );
          handled += 1;
          continue;
        }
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
