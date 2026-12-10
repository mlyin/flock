import { timingSafeEqual } from "node:crypto";
import { normalizePhone, type InboundTwilioSms, type TwilioMedia } from "./twilio";

/**
 * Sendblue iMessage (blue bubbles) helpers — zero SDK dependency, pure Fetch + node:crypto.
 *
 * Inbound webhook endpoint: POST /api/sms/sendblue
 * Outbound API endpoint:    POST https://api.sendblue.com/api/send-message
 * Read receipt endpoint:    POST https://api.sendblue.com/api/mark-read
 * Typing indicator:         POST https://api.sendblue.com/api/send-typing-indicator
 * Contact profile sharing:  POST https://api.sendblue.com/api/v2/contact-sharing/profile
 *
 * Auth headers:
 *   sb-api-key-id:     SENDBLUE_API_KEY_ID
 *   sb-api-secret-key: SENDBLUE_API_SECRET_KEY
 * Webhook verification header:
 *   sb-signing-secret: SENDBLUE_WEBHOOK_SECRET (constant-time equality check)
 */

const SENDBLUE_API_BASE = "https://api.sendblue.com";

export type SendblueWebhookPayload = {
  accountEmail?: string;
  content?: string | null;
  is_outbound?: boolean;
  status?: string;
  message_handle?: string;
  from_number?: string;
  number?: string;
  to_number?: string;
  sendblue_number?: string;
  media_url?: string | null;
  media_urls?: string[] | null;
  service?: string;
};

export function sendblueConfigured(): boolean {
  return Boolean(
    (process.env.SENDBLUE_API_KEY_ID ?? "").trim() &&
      (process.env.SENDBLUE_API_SECRET_KEY ?? "").trim()
  );
}

/** Constant-time check for Sendblue's `sb-signing-secret` webhook header. */
export function verifySendblueSignature(
  headerSecret: string | null | undefined,
  expectedSecret: string | null | undefined
): boolean {
  const actual = (headerSecret ?? "").trim();
  const expected = (expectedSecret ?? "").trim();
  if (!actual || !expected) return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function guessContentTypeFromUrl(url: string): string {
  const clean = url.split("?")[0].toLowerCase();
  if (clean.endsWith(".png")) return "image/png";
  if (clean.endsWith(".webp")) return "image/webp";
  if (clean.endsWith(".gif")) return "image/gif";
  if (clean.endsWith(".heic")) return "image/heic";
  if (clean.endsWith(".heif")) return "image/heif";
  return "image/jpeg";
}

const IGNORED_SENDBLUE_STATUSES = new Set([
  "QUEUED",
  "PENDING",
  "SENDING",
  "SENT",
  "DELIVERED",
  "READ",
  "ERROR",
  "FAILED",
]);

const TAPBACK_RE = /^(Loved|Liked|Disliked|Laughed at|Emphasized|Questioned)\s+[“"].+[”"]$/i;

/**
 * Parse a Sendblue inbound receive webhook JSON payload into the shared
 * InboundTwilioSms shape consumed by `prepareInboundSms`.
 *
 * Returns `{ ignore: ... }` for outbound echoes, non-receive status callbacks,
 * empty payloads, or iMessage tapback reactions so we never double-text or loop
 * on our own replies.
 */
export function parseSendbluePayload(
  raw: unknown
): InboundTwilioSms | { ignore: "outbound" | "status" | "empty" | "tapback" } | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as SendblueWebhookPayload;

  if (p.is_outbound === true) {
    return { ignore: "outbound" };
  }

  const normalizedStatus = (p.status ?? "").trim().toUpperCase();
  if (normalizedStatus && IGNORED_SENDBLUE_STATUSES.has(normalizedStatus)) {
    return { ignore: "status" };
  }

  const from = normalizePhone(p.from_number ?? p.number);
  const to =
    normalizePhone(p.to_number ?? p.sendblue_number) ??
    (p.to_number ?? p.sendblue_number ?? "").trim();
  const sid = (p.message_handle ?? "").trim();
  if (!from || !sid) return null;

  const media: TwilioMedia[] = [];
  const rawUrls: string[] = [];
  if (typeof p.media_url === "string" && p.media_url.trim()) {
    rawUrls.push(p.media_url.trim());
  }
  if (Array.isArray(p.media_urls)) {
    for (const u of p.media_urls) {
      if (typeof u === "string" && u.trim() && !rawUrls.includes(u.trim())) {
        rawUrls.push(u.trim());
      }
    }
  }
  for (const url of rawUrls.slice(0, 10)) {
    if (/^https:\/\//i.test(url)) {
      media.push({ url, contentType: guessContentTypeFromUrl(url) });
    }
  }

  const body = (p.content ?? "").trim();
  if (!body && media.length === 0) {
    return { ignore: "empty" };
  }
  if (media.length === 0 && TAPBACK_RE.test(body)) {
    return { ignore: "tapback" };
  }

  return {
    sid: `sb:${sid}`,
    from,
    to,
    body,
    media,
  };
}

/** Send an outbound iMessage / SMS via Sendblue. Never throws — returns { ok, sid, error }. */
export async function sendSendblueMessage(
  to: string,
  body: string,
  mediaUrl?: string
): Promise<{ ok: true; sid: string } | { ok: false; error: string }> {
  const keyId = (process.env.SENDBLUE_API_KEY_ID ?? "").trim();
  const secretKey = (process.env.SENDBLUE_API_SECRET_KEY ?? "").trim();
  if (!keyId || !secretKey) {
    return { ok: false, error: "Sendblue credentials are not configured." };
  }

  const normalizedTo = normalizePhone(to);
  if (!normalizedTo) return { ok: false, error: `Invalid destination phone: ${to}` };

  const trimmed = body.trim().slice(0, 3000);
  if (!trimmed && !mediaUrl) return { ok: false, error: "Empty Sendblue message body." };

  const payload: Record<string, string> = {
    number: normalizedTo,
  };
  if (trimmed) payload.content = trimmed;
  const fromNumber = normalizePhone(process.env.SENDBLUE_FROM_NUMBER);
  if (fromNumber) payload.from_number = fromNumber;
  if (mediaUrl) payload.media_url = mediaUrl;

  try {
    const res = await fetch(`${SENDBLUE_API_BASE}/api/send-message`, {
      method: "POST",
      headers: {
        "sb-api-key-id": keyId,
        "sb-api-secret-key": secretKey,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });

    const data = (await res.json().catch(() => ({}))) as {
      message_handle?: string;
      error_message?: string;
      message?: string;
    };
    if (!res.ok) {
      return {
        ok: false,
        error: data.error_message ?? data.message ?? `Sendblue returned ${res.status}`,
      };
    }
    return { ok: true, sid: data.message_handle ?? "" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Fire the native iMessage "..." typing bubble while Gemini runs async work. Best-effort, never throws. */
export async function sendSendblueTypingIndicator(
  to: string,
  state: "start" | "stop" = "start",
  maxDurationMs = 20_000
): Promise<void> {
  const keyId = (process.env.SENDBLUE_API_KEY_ID ?? "").trim();
  const secretKey = (process.env.SENDBLUE_API_SECRET_KEY ?? "").trim();
  const normalizedTo = normalizePhone(to);
  if (!keyId || !secretKey || !normalizedTo) return;

  const payload: Record<string, unknown> = {
    number: normalizedTo,
    state,
    max_duration_ms: maxDurationMs,
  };
  const fromNumber = normalizePhone(process.env.SENDBLUE_FROM_NUMBER);
  if (fromNumber) payload.from_number = fromNumber;

  try {
    await fetch(`${SENDBLUE_API_BASE}/api/send-typing-indicator`, {
      method: "POST",
      headers: {
        "sb-api-key-id": keyId,
        "sb-api-secret-key": secretKey,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // Typing indicator is purely cosmetic; ignore transient failures.
  }
}

/**
 * Send a native iMessage "Read" receipt for an inbound 1:1 conversation.
 * Best-effort, never throws.
 */
export async function markSendblueRead(to: string): Promise<boolean> {
  const keyId = (process.env.SENDBLUE_API_KEY_ID ?? "").trim();
  const secretKey = (process.env.SENDBLUE_API_SECRET_KEY ?? "").trim();
  const normalizedTo = normalizePhone(to);
  if (!keyId || !secretKey || !normalizedTo) return false;

  const payload: Record<string, string> = { number: normalizedTo };
  const fromNumber = normalizePhone(process.env.SENDBLUE_FROM_NUMBER);
  if (fromNumber) payload.from_number = fromNumber;

  try {
    const res = await fetch(`${SENDBLUE_API_BASE}/api/mark-read`, {
      method: "POST",
      headers: {
        "sb-api-key-id": keyId,
        "sb-api-secret-key": secretKey,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Public URL of Flock's downloadable vCard (.vcf) with embedded lime logo. */
export function flockContactCardUrl(): string {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com").replace(/\/$/, "");
  return `${siteUrl}/flock.vcf`;
}

/**
 * Configure native iMessage "Share Name & Photo" profile on a dedicated paid
 * Sendblue line (returns 403 on shared free sandbox numbers).
 */
export async function configureSendblueProfile(opts: {
  firstName?: string;
  lastName?: string;
  photoUrl?: string;
} = {}): Promise<{ ok: boolean; status: number; message: string }> {
  const keyId = (process.env.SENDBLUE_API_KEY_ID ?? "").trim();
  const secretKey = (process.env.SENDBLUE_API_SECRET_KEY ?? "").trim();
  const fromNumber = normalizePhone(process.env.SENDBLUE_FROM_NUMBER);
  if (!keyId || !secretKey || !fromNumber) {
    return { ok: false, status: 400, message: "Sendblue line credentials are not configured." };
  }

  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com").replace(/\/$/, "");
  const payload: Record<string, string> = {
    fromNumber,
    firstName: opts.firstName ?? "Flock",
    photoUrl: opts.photoUrl ?? `${siteUrl}/icons/icon-512.png`,
  };
  if (opts.lastName) payload.lastName = opts.lastName;

  try {
    const res = await fetch(`${SENDBLUE_API_BASE}/api/v2/contact-sharing/profile`, {
      method: "POST",
      headers: {
        "sb-api-key-id": keyId,
        "sb-api-secret-key": secretKey,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text().catch(() => "");
    return { ok: res.ok, status: res.status, message: text.slice(0, 300) };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
