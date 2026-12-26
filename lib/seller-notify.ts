import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import { stripAptFromAddress } from "@/lib/google-calendar";
import { supabaseAdmin } from "@/lib/supabase/server";
import { sendSms } from "@/lib/twilio";

export type SellerNotifyMode = "deals_only" | "all";

export type SellerNotificationCategory =
  | "agent_reply"
  | "deal_closed"
  | "pickup_confirmed"
  | "reply_receipt"
  | "session_alert"
  | "daily_drop"
  | "system_alert";

// Match street addresses carrying one or more trailing apartment/unit/suite/floor/# tokens
// so we can delegate address cleanup to `stripAptFromAddress`.
const STREET_WITH_APT_RE =
  /\b\d{1,6}\s+[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,4}\s+(?:ave(?:nue)?|st(?:reet)?|rd|road|blvd|boulevard|dr(?:ive)?|ln|lane|ct|court|pl(?:ace)?|way|pkwy|parkway|ter(?:race)?|cir(?:cle)?|sq(?:uare)?|plaza|broadway|hwy|highway)\.?(?:(?:,\s*|[ \t]+)(?:(?:apartment|apt\.?|unit|suite|ste\.?|floor|fl\.?)\s*[#-]?\s*(?:[a-z]*\d[a-z0-9-]*|[a-z])|#\s*(?:[a-z]*\d[a-z0-9-]*|[a-z]))(?=$|[\s,.;:!?)]))+/gi;

// Parenthesized apartment/unit/suite/floor token (e.g. " (Apt 4B)", " (Unit 12)", " (#12B)").
const PAREN_UNIT_RE =
  /[ \t]*\(\s*(?:(?:apartment|apt\.?|unit|suite|ste\.?|floor|fl\.?)\s*[#-]?\s*(?:[a-z]*\d[a-z0-9-]*|[A-Z])|#\s*\d+[a-z]{1,2})\s*\)/gi;

// Explicit apartment / unit / suite / floor tokens with a numeric identifier
// (e.g. ", Apt 4B", "Unit 12", "Suite 300", "Floor 4", "Fl. 12", "Apt #4B").
// Requires a digit so normal prose like "floor price" or "unit price" is never touched.
const EXPLICIT_NUMERIC_UNIT_RE =
  /(?:,\s*|[ \t]+|^)(?:apartment|apt\.?|unit|suite|ste\.?|floor|fl\.?)\s*[#-]?\s*[a-z]*\d[a-z0-9-]*(?=$|[\s,.;:!?)])/gi;

// Explicit single-letter apartment/suite identifiers (e.g. ", Apt B", "Suite A").
const EXPLICIT_LETTER_APT_RE =
  /(?:,\s*|[ \t]+|^)(?:[Aa]partment|[Aa]pt\.?|[Ss]uite|[Ss]te\.?)\s*[#-]?\s*[A-Z](?=$|[\s,.;:!?)])/g;

// Comma-delimited single-letter unit (e.g. ", Unit B").
const COMMA_LETTER_UNIT_RE = /,\s*[Uu]nit\s*[#-]?\s*[A-Z](?=$|[\s,.;:!?)])/g;

// Ordinal floor designator (e.g. ", 4th floor", "12th fl.").
const ORDINAL_FLOOR_RE =
  /(?:,\s*|[ \t]+)\d+(?:st|nd|rd|th)\s+(?:floor|fl\.?)(?=$|[\s,.;:!?)])/gi;

// Standalone alphanumeric apartment hash token (e.g. "#12B", ", #4A").
// Requires both digits and trailing letter(s) so "#1", "Order #1234", and hashtags are preserved.
const ALPHANUM_HASH_UNIT_RE =
  /(?:,\s*|[ \t]+|^)#\s*\d+[a-z]{1,2}(?=$|[\s,.;:!?)])/gi;

function sanitizeLine(line: string): string {
  // 1. Replace every em dash with plain ASCII hyphen spacing.
  let out = line.replace(/[ \t]*—[ \t]*/g, " - ").replace(/—/g, "-");

  // 2. Strip apartment/unit/suite/floor tokens from street addresses via stripAptFromAddress.
  out = out.replace(STREET_WITH_APT_RE, (match) =>
    stripAptFromAddress(match).replace(/,\s*$/, "")
  );

  // 3. Strip any remaining standalone apartment/unit/suite/floor tokens without mangling prose.
  out = out
    .replace(PAREN_UNIT_RE, "")
    .replace(EXPLICIT_NUMERIC_UNIT_RE, "")
    .replace(EXPLICIT_LETTER_APT_RE, "")
    .replace(COMMA_LETTER_UNIT_RE, "")
    .replace(ORDINAL_FLOOR_RE, "")
    .replace(ALPHANUM_HASH_UNIT_RE, "");

  // 4. Clean up whitespace/punctuation artifacts on this line while preserving newlines across lines.
  out = out
    .replace(/[ \t]{2,}/g, " ")
    .replace(/,\s*,+/g, ",")
    .replace(/^[ \t]*,[ \t]*/, "")
    .replace(/[ \t]+([,.;!?])/g, "$1")
    .trim();

  return out;
}

/**
 * Sanitize outbound SMS / iMessage text:
 * - Replaces every em dash (`—`) with plain hyphen spacing (` - ` / `-`).
 * - Strips apartment, unit, suite, and floor numbers (using `stripAptFromAddress`
 *   on street addresses plus safe prose-preserving token checks) without mangling
 *   prices (`$110`), item numbers (`#1`), "floor price", or URLs.
 */
export function sanitizeOutboundText(text: string): string {
  if (!text) return "";
  return text
    .split(/\r?\n/)
    .map((line) => sanitizeLine(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Street address with house number (e.g. "at 2244 Jackson Ave (outside the building entrance)").
// Preserves neighborhood-only references like "near Court Sq" or "Long Island City".
const EBAY_STREET_ADDR_RE =
  /(?:(?:at|outside|near|by)\s+)?\b\d{1,6}\s+[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,4}\s+(?:ave(?:nue)?|st(?:reet)?|rd|road|blvd|boulevard|dr(?:ive)?|ln|lane|ct|court|pl(?:ace)?|way|pkwy|parkway|ter(?:race)?|cir(?:cle)?|sq(?:uare)?|plaza|broadway|hwy|highway)\.?(?:\s*\([^)]*(?:entrance|lobby|door|building|outside)[^)]*\))?/gi;

const EBAY_PAYMENT_TOKEN =
  "(?:cash\\s+only|cash\\s*app|cashapp|apple\\s*pay|venmo|zelle|paypal|cash)";

const EBAY_OFF_PLATFORM_PAYMENT_RE = new RegExp(
  `(?:(?:[,;]\\s*|\\s+)(?:with|via|by|using|for|in|paid\\s+with|accept(?:ing)?)\\s+)?\\b${EBAY_PAYMENT_TOKEN}(?:(?:\\s*,\\s*|\\s+(?:or|and|\\/|&)\\s+|\\s*\\/\\s*)${EBAY_PAYMENT_TOKEN})*\\b(?:\\s+(?:at|on|upon)\\s+pickup)?`,
  "gi"
);

const EBAY_EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const EBAY_PHONE_RE =
  /(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]\d{4}\b/g;
const EBAY_EXTERNAL_URL_RE =
  /\bhttps?:\/\/(?!(?:www\.)?ebay\.com(?:\/|$))\S+/gi;

/**
 * Sanitize outbound marketplace buyer replies.
 * Always applies `sanitizeOutboundText`, and on eBay also enforces eBay's
 * Member-to-member contact policy by removing pre-purchase street addresses,
 * off-platform payment terms (cash, Venmo, Zelle, Cash App, PayPal, Apple Pay),
 * phone numbers, email addresses, and non-eBay URLs.
 */
export function sanitizeMarketplaceReplyText(
  text: string,
  channel?: Channel | null
): string {
  let out = sanitizeOutboundText(text);
  if (!out || channel !== "ebay") return out;

  out = out
    .replace(EBAY_STREET_ADDR_RE, "in the area")
    .replace(EBAY_OFF_PLATFORM_PAYMENT_RE, "")
    .replace(EBAY_EMAIL_RE, "")
    .replace(EBAY_PHONE_RE, "")
    .replace(EBAY_EXTERNAL_URL_RE, "")
    .replace(/\(\s*\)/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([,.;!?])/g, "$1")
    .replace(/,\s*([.;!?])/g, "$1")
    .replace(/,\s*,+/g, ",")
    .trim();

  return out;
}

/**
 * Central notification gate for outbound seller SMS/iMessage.
 * Suppresses `reply_receipt` whenever `notifyMode === "deals_only"` or
 * `notifyOnReplies === false`, while always delivering high-signal categories.
 */
export function shouldDeliverSellerNotification(opts: {
  category: SellerNotificationCategory;
  notifyMode: SellerNotifyMode;
  notifyOnReplies: boolean;
}): boolean {
  if (opts.category === "reply_receipt") {
    return opts.notifyMode !== "deals_only" && opts.notifyOnReplies;
  }
  return true;
}

function formatChannelList(labels: string[]): string {
  if (labels.length === 0) return "";
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
}

/**
 * Format ONE concise plain-text alert (zero em dashes) for all expired channels
 * that currently have at least one live listing.
 */
export function formatBatchedSessionAlert(
  channels: Channel[],
  launchUrl: string
): string | null {
  const uniqueChannels: Channel[] = [];
  const seen = new Set<Channel>();
  for (const ch of channels) {
    if (!ch || seen.has(ch)) continue;
    seen.add(ch);
    uniqueChannels.push(ch);
  }
  if (uniqueChannels.length === 0) return null;

  const labels = uniqueChannels.map((ch) => CHANNEL_LABEL[ch] ?? ch);
  const channelList = formatChannelList(labels);
  const cleanUrl = launchUrl.trim();
  const message = `Quick heads up: reconnect ${channelList} so Flock keeps syncing your live listings:\n${cleanUrl}`;
  return sanitizeOutboundText(message);
}

async function loadSellerNotifyPrefs(
  userId: string,
  phone: string
): Promise<{ notifyMode: SellerNotifyMode; notifyOnReplies: boolean }> {
  const defaults: { notifyMode: SellerNotifyMode; notifyOnReplies: boolean } = {
    notifyMode: "all",
    notifyOnReplies: true,
  };

  try {
    const admin = supabaseAdmin();
    const { data, error } = await admin
      .from("sms_contacts")
      .select("notify_mode, notify_on_replies")
      .eq("user_id", userId)
      .eq("phone", phone)
      .limit(1);

    const rows = Array.isArray(data) ? data : data ? [data] : [];
    const matched = !error && rows.length > 0 ? rows[0] : null;

    let row = matched as { notify_mode?: unknown; notify_on_replies?: unknown } | null;

    if (!error && !row) {
      const { data: fallbackData, error: fallbackErr } = await admin
        .from("sms_contacts")
        .select("notify_mode, notify_on_replies")
        .eq("user_id", userId)
        .order("last_inbound_at", { ascending: false })
        .limit(1);
      const fallbackRows = Array.isArray(fallbackData)
        ? fallbackData
        : fallbackData
          ? [fallbackData]
          : [];
      if (!fallbackErr && fallbackRows.length > 0) {
        row = fallbackRows[0] as { notify_mode?: unknown; notify_on_replies?: unknown };
      }
    }

    if (!row) return defaults;

    return {
      notifyMode:
        row.notify_mode === "deals_only" || row.notify_mode === "all"
          ? row.notify_mode
          : "all",
      notifyOnReplies:
        typeof row.notify_on_replies === "boolean" ? row.notify_on_replies : true,
    };
  } catch {
    return defaults;
  }
}

/**
 * Central outbound seller SMS gateway:
 * 1. Loads `notify_mode` and `notify_on_replies` from `sms_contacts` (defaulting
 *    gracefully to `"all"` / `true` if the migration isn't applied yet).
 * 2. Evaluates `shouldDeliverSellerNotification`; silently returns
 *    `{ ok: true, suppressed: true }` when suppressed.
 * 3. Sanitizes the message with `sanitizeOutboundText`.
 * 4. Sends via `sendSms` and logs the outbound row in `sms_messages` unless
 *    `skipLog === true`.
 */
export async function sendSellerNotification(input: {
  userId: string;
  phone: string;
  category: SellerNotificationCategory;
  body: string;
  sessionId?: string | null;
  mediaUrl?: string | null;
  skipLog?: boolean;
}): Promise<{ ok: boolean; suppressed?: boolean; sid?: string; error?: string }> {
  const { notifyMode, notifyOnReplies } = await loadSellerNotifyPrefs(
    input.userId,
    input.phone
  );

  if (
    !shouldDeliverSellerNotification({
      category: input.category,
      notifyMode,
      notifyOnReplies,
    })
  ) {
    return { ok: true, suppressed: true };
  }

  const cleanBody = sanitizeOutboundText(input.body);
  if (!cleanBody) {
    return { ok: false, error: "Empty notification body." };
  }

  const isWebOnly = input.phone.startsWith("web:");
  const sent = isWebOnly
    ? { ok: true as const, sid: "" }
    : await sendSms(input.phone, cleanBody);

  if (!sent.ok) {
    return { ok: false, error: sent.error };
  }

  if (!input.skipLog) {
    try {
      const admin = supabaseAdmin();
      await admin.from("sms_messages").insert({
        user_id: input.userId,
        session_id: input.sessionId ?? null,
        phone: input.phone,
        direction: "outbound",
        twilio_sid: sent.sid || null,
        body: cleanBody,
        media_urls: input.mediaUrl ? [input.mediaUrl] : [],
      });
    } catch {
      // Best-effort outbound audit log; never fail a delivered notification.
    }
  }

  return { ok: true, sid: sent.sid || undefined };
}
