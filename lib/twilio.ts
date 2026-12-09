import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Twilio SMS/MMS helpers — zero SDK dependency, pure Web Fetch + node:crypto.
 *
 * Signature verification follows Twilio's exact webhook spec:
 *   HMAC-SHA1(authToken, url + sorted(k + v for k,v in formParams)) -> base64.
 * Every inbound call to /api/sms/inbound must pass this check when
 * TWILIO_AUTH_TOKEN is configured so nobody can forge texts or trigger AI/VPS
 * work by posting directly to the endpoint.
 */

export type TwilioMedia = {
  url: string;
  contentType: string;
};

export type InboundTwilioSms = {
  sid: string;
  from: string;
  to: string;
  body: string;
  media: TwilioMedia[];
};

/** Normalize a phone string to E.164 (+1XXXXXXXXXX for 10-digit US), or null. */
export function normalizePhone(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  const digits = s.replace(/\D/g, "");
  if (s.startsWith("+") && digits.length >= 10 && digits.length <= 15) {
    return `+${digits}`;
  }
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

/** Check whether an inbound phone is allowed when SMS_ALLOWED_PHONES is set. */
export function isPhoneAllowed(phone: string, allowlistEnv = process.env.SMS_ALLOWED_PHONES): boolean {
  const raw = (allowlistEnv ?? "").trim();
  if (!raw) return true;
  const normalized = normalizePhone(phone);
  if (!normalized) return false;
  const allowed = raw
    .split(",")
    .map((p) => normalizePhone(p))
    .filter((p): p is string => Boolean(p));
  if (allowed.length === 0) return true;
  return allowed.includes(normalized);
}

/** Compute Twilio's X-Twilio-Signature header value for a webhook POST. */
export function computeTwilioSignature(
  url: string,
  params: Record<string, string>,
  authToken: string
): string {
  const keys = Object.keys(params).sort();
  let data = url;
  for (const key of keys) {
    data += key + (params[key] ?? "");
  }
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

/** Constant-time verification of X-Twilio-Signature. */
export function verifyTwilioSignature(
  url: string,
  params: Record<string, string>,
  signature: string | null,
  authToken: string
): boolean {
  if (!signature || !authToken) return false;
  const expected = computeTwilioSignature(url, params, authToken);
  const a = Buffer.from(signature.trim(), "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Convert URLSearchParams / FormData from Twilio webhook into a flat string map. */
export function formEntriesToParams(entries: Iterable<[string, FormDataEntryValue]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/** Parse Twilio's application/x-www-form-urlencoded payload into a typed SMS. */
export function parseTwilioPayload(params: Record<string, string>): InboundTwilioSms | null {
  const from = normalizePhone(params.From);
  const to = normalizePhone(params.To) ?? (params.To ?? "").trim();
  const sid = (params.MessageSid ?? params.SmsSid ?? "").trim();
  if (!from || !sid) return null;

  const numMedia = Math.min(10, Math.max(0, Number.parseInt(params.NumMedia ?? "0", 10) || 0));
  const media: TwilioMedia[] = [];
  for (let i = 0; i < numMedia; i++) {
    const url = (params[`MediaUrl${i}`] ?? "").trim();
    const contentType = (params[`MediaContentType${i}`] ?? "image/jpeg").trim().toLowerCase();
    if (url) media.push({ url, contentType });
  }

  return {
    sid,
    from,
    to,
    body: (params.Body ?? "").trim(),
    media,
  };
}

const MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "image/heif": ".heif",
};

export function extensionForMedia(contentType: string): string {
  const clean = contentType.split(";")[0].trim().toLowerCase();
  return MIME_TO_EXT[clean] ?? ".jpg";
}

export function isImageMedia(contentType: string): boolean {
  const clean = contentType.split(";")[0].trim().toLowerCase();
  return clean.startsWith("image/");
}

/**
 * Download an MMS media object from Twilio.
 *
 * Twilio protects account media URLs behind HTTP Basic auth (AccountSID:AuthToken)
 * and redirects to a signed S3 URL. Forwarding Basic auth across a cross-origin
 * redirect breaks S3 (400 InvalidArgument), so we handle redirects manually and
 * strip Authorization once redirected off api.twilio.com.
 */
export async function downloadTwilioMedia(
  mediaUrl: string,
  accountSid = process.env.TWILIO_ACCOUNT_SID,
  authToken = process.env.TWILIO_AUTH_TOKEN
): Promise<{ data: Buffer; contentType: string }> {
  const parsed = new URL(mediaUrl);
  if (parsed.protocol !== "https:") {
    throw new Error("Refusing non-HTTPS media URL.");
  }

  const headers: Record<string, string> = {};
  if (accountSid && authToken && parsed.hostname.endsWith("twilio.com")) {
    headers.authorization = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`;
  }

  let res = await fetch(mediaUrl, { headers, redirect: "manual", signal: AbortSignal.timeout(20_000) });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("location");
    if (!loc) throw new Error(`Twilio media redirect had no location (${res.status}).`);
    const nextUrl = new URL(loc, mediaUrl);
    if (nextUrl.protocol !== "https:") throw new Error("Refusing non-HTTPS redirect target.");
    const nextHeaders: Record<string, string> = {};
    if (accountSid && authToken && nextUrl.hostname.endsWith("twilio.com")) {
      nextHeaders.authorization = headers.authorization;
    }
    res = await fetch(nextUrl.toString(), { headers: nextHeaders, signal: AbortSignal.timeout(20_000) });
  }

  if (!res.ok) {
    throw new Error(`Failed to download MMS photo (${res.status}).`);
  }

  const contentType = res.headers.get("content-type") || "image/jpeg";
  const arrayBuffer = await res.arrayBuffer();
  const data = Buffer.from(arrayBuffer);
  // 15 MB ceiling per MMS photo
  if (data.byteLength === 0 || data.byteLength > 15 * 1024 * 1024) {
    throw new Error("MMS photo was empty or too large.");
  }
  return { data, contentType };
}

export function twilioConfigured(): boolean {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
      process.env.TWILIO_AUTH_TOKEN &&
      process.env.TWILIO_FROM_NUMBER
  );
}

/**
 * Send an outbound message — prefers Sendblue iMessage (blue bubbles) whenever
 * SENDBLUE_API_KEY_ID + SENDBLUE_API_SECRET_KEY are set, otherwise uses Twilio
 * SMS REST API. Never throws — returns { ok, sid, error }.
 */
export async function sendSms(
  to: string,
  body: string
): Promise<{ ok: true; sid: string } | { ok: false; error: string }> {
  if (
    (process.env.SENDBLUE_API_KEY_ID ?? "").trim() &&
    (process.env.SENDBLUE_API_SECRET_KEY ?? "").trim()
  ) {
    const { sendSendblueMessage } = await import("./sendblue");
    return sendSendblueMessage(to, body);
  }

  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;
  if (!sid || !token || !from) {
    return { ok: false, error: "Twilio credentials are not configured." };
  }

  const normalizedTo = normalizePhone(to);
  if (!normalizedTo) return { ok: false, error: `Invalid destination phone: ${to}` };

  // Twilio caps a single SMS request at 1600 characters. Keep replies crisp.
  const trimmed = body.trim().slice(0, 1500);
  if (!trimmed) return { ok: false, error: "Empty SMS body." };

  const form = new URLSearchParams({
    From: from,
    To: normalizedTo,
    Body: trimmed,
  });

  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    });

    const data = (await res.json().catch(() => ({}))) as { sid?: string; message?: string };
    if (!res.ok) {
      return { ok: false, error: data.message ?? `Twilio returned ${res.status}` };
    }
    return { ok: true, sid: data.sid ?? "" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Build a TwiML XML response for Twilio's Messaging webhook. */
export function twimlResponse(message?: string | null): Response {
  const body = message?.trim();
  const xml = body
    ? `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeXml(body.slice(0, 1500))}</Message></Response>`
    : `<?xml version="1.0" encoding="UTF-8"?><Response/>`;

  return new Response(xml, {
    status: 200,
    headers: {
      "content-type": "text/xml; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
