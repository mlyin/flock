import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import {
  extractEmailAddresses,
  parseMarketplaceEmail,
  type MarketplaceAliasStatus,
} from "@/lib/identity";
import { secretsEqual } from "@/lib/secrets";
import { supabaseAdmin } from "@/lib/supabase/server";
import { sendSms } from "@/lib/twilio";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...NO_STORE,
    },
  });
}

function extractInboundSecret(request: Request): string | null {
  const authHeader = request.headers.get("authorization") ?? "";
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  if (bearerMatch?.[1]) {
    return bearerMatch[1].trim();
  }
  const customHeader = request.headers.get("x-flock-email-secret");
  if (customHeader && customHeader.trim()) {
    return customHeader.trim();
  }
  return null;
}

type NormalizedInboundPayload = {
  recipients: string[];
  from: string;
  subject: string;
  text: string;
  html: string;
};

function firstString(...values: unknown[]): string {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/**
 * Normalize flexible inbound email webhook JSON from:
 *   - Cloudflare Email Workers (`{ to, from, subject, text, html }`)
 *   - Resend Inbound (`{ type: "email.received", data: { to, from, subject, text, html } }`)
 *   - Postmark Inbound (`{ To, ToFull, From, FromFull, Subject, TextBody, HtmlBody }`)
 */
function normalizeInboundPayload(raw: unknown): NormalizedInboundPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const root = raw as Record<string, unknown>;
  const data =
    root.data && typeof root.data === "object" && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;

  const envelope =
    data.envelope && typeof data.envelope === "object"
      ? (data.envelope as Record<string, unknown>)
      : null;
  const fromFull =
    data.FromFull && typeof data.FromFull === "object"
      ? (data.FromFull as Record<string, unknown>)
      : null;

  const recipients = extractEmailAddresses([
    data.to,
    data.To,
    data.ToFull,
    data.recipient,
    data.recipients,
    envelope?.to,
    root.to,
  ]);

  const from =
    firstString(
      data.from,
      data.From,
      data.sender,
      fromFull?.Name && fromFull?.Email ? `${String(fromFull.Name)} <${String(fromFull.Email)}>` : null,
      fromFull?.Email,
      envelope?.from
    ) || "unknown@marketplace";

  const subject = firstString(data.subject, data.Subject) || "(no subject)";
  const text = firstString(data.text, data.TextBody, data.plain, data.body);
  const html = firstString(data.html, data.HtmlBody);

  return { recipients, from, subject, text, html };
}

type MatchedAliasRow = {
  id: string;
  user_id: string;
  channel: Channel;
  alias_email: string;
  status: MarketplaceAliasStatus;
  forward_enabled: boolean;
  auto_extract_codes: boolean;
};

/**
 * Inbound email webhook for per-marketplace managed alias addresses
 * (`<handle>.<channel>@mail.sellonflock.com` via $0 Cloudflare Email Routing).
 *
 * Authenticates with constant-time comparison against `INBOUND_EMAIL_SECRET`,
 * stores parsed mail in `alias_inbox_messages`, auto-resumes waiting 2FA /
 * account-creation tasks when a verification code arrives, and sends instant
 * SMS alerts for verification codes and sales so nothing double-sells.
 */
export async function POST(request: Request) {
  const expectedSecret = (process.env.INBOUND_EMAIL_SECRET ?? "").trim();
  if (!expectedSecret) {
    return jsonResponse({ ok: false, error: "Inbound email webhook is not configured." }, 503);
  }

  const providedSecret = extractInboundSecret(request);
  if (!providedSecret || !secretsEqual(providedSecret, expectedSecret)) {
    return jsonResponse({ ok: false, error: "Unauthorized." }, 401);
  }

  const rawBody = await request.json().catch(() => null);
  const payload = normalizeInboundPayload(rawBody);
  if (!payload || payload.recipients.length === 0) {
    return jsonResponse({ ok: false, error: "Recipient 'to' address is required." }, 400);
  }

  const admin = supabaseAdmin();
  const { data: aliasRows, error: aliasErr } = await admin
    .from("marketplace_aliases")
    .select("id, user_id, channel, alias_email, status, forward_enabled, auto_extract_codes")
    .in("alias_email", payload.recipients)
    .limit(1);

  if (aliasErr) {
    return jsonResponse({ ok: false, error: aliasErr.message }, 500);
  }

  const alias = (aliasRows?.[0] as unknown as MatchedAliasRow | undefined) ?? null;
  if (!alias) {
    return jsonResponse(
      { ok: false, matched: false, error: "Unknown marketplace alias recipient." },
      404
    );
  }

  if (alias.status === "disabled") {
    return jsonResponse({
      ok: true,
      matched: true,
      skipped: "disabled",
      forwardTo: null,
    });
  }

  const parsed = parseMarketplaceEmail({
    to: alias.alias_email,
    from: payload.from,
    subject: payload.subject,
    text: payload.text,
    html: payload.html,
  });

  const extractedCode = alias.auto_extract_codes ? parsed.extractedCode : null;
  const now = new Date().toISOString();

  const { data: insertedMsg, error: insertErr } = await admin
    .from("alias_inbox_messages")
    .insert({
      user_id: alias.user_id,
      channel: alias.channel,
      alias_email: alias.alias_email,
      from_address: payload.from.slice(0, 320),
      subject: payload.subject.slice(0, 300),
      snippet: parsed.snippet || null,
      extracted_code: extractedCode,
      event_kind: parsed.eventKind,
      received_at: now,
    })
    .select("id")
    .single();

  if (insertErr) {
    return jsonResponse({ ok: false, error: insertErr.message }, 500);
  }

  const aliasUpdate: Record<string, unknown> = {
    last_email_at: now,
    updated_at: now,
  };
  if (alias.status === "creating" && parsed.eventKind === "verification") {
    aliasUpdate.status = "awaiting_verification";
  }

  await admin
    .from("marketplace_aliases")
    .update(aliasUpdate)
    .eq("id", alias.id)
    .eq("user_id", alias.user_id);

  // Look up forwarding preference for $0 Cloudflare Email Worker forwarding.
  const { data: identity } = await admin
    .from("seller_identities")
    .select("forward_email, auto_forward_mail")
    .eq("user_id", alias.user_id)
    .maybeSingle();

  const forwardTo =
    alias.forward_enabled &&
    alias.status !== "paused" &&
    Boolean(identity?.auto_forward_mail) &&
    typeof identity?.forward_email === "string" &&
    identity.forward_email.trim()
      ? identity.forward_email.trim()
      : null;

  let queuedResume = false;
  let smsNotified = false;
  const channelLabel = CHANNEL_LABEL[alias.channel] ?? alias.channel;

  const lookupSellerPhone = async (): Promise<string | null> => {
    const { data: contact } = await admin
      .from("sms_contacts")
      .select("phone")
      .eq("user_id", alias.user_id)
      .order("last_inbound_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    return typeof contact?.phone === "string" && contact.phone.trim()
      ? contact.phone.trim()
      : null;
  };

  if (extractedCode) {
    const { data: cred } = await admin
      .from("vault_credentials")
      .select("id, session_status")
      .eq("user_id", alias.user_id)
      .eq("channel", alias.channel)
      .maybeSingle();

    const vaultWaiting =
      cred?.session_status === "needs_2fa" || cred?.session_status === "signing_in";
    const aliasWaiting =
      alias.status === "creating" || alias.status === "awaiting_verification";

    if (vaultWaiting || aliasWaiting) {
      await admin
        .from("node_tasks")
        .update({ status: "cancelled", finished_at: now })
        .eq("user_id", alias.user_id)
        .eq("kind", "sign_in")
        .eq("channel", alias.channel)
        .in("status", ["queued", "running"]);

      const { error: taskErr } = await admin.from("node_tasks").insert({
        user_id: alias.user_id,
        kind: "sign_in",
        channel: alias.channel,
        payload: {
          mode: "password",
          resume2fa: true,
          verificationCode: extractedCode,
          source: "alias_email",
        },
        status: "queued",
      });

      if (!taskErr) {
        queuedResume = true;
        if (cred?.id) {
          await admin
            .from("vault_credentials")
            .update({
              session_status: "signing_in",
              last_error: null,
              updated_at: now,
            })
            .eq("id", cred.id)
            .eq("user_id", alias.user_id);
        }
      }
    }

    const phone = await lookupSellerPhone();
    if (phone) {
      const smsBody = queuedResume
        ? `Flock received your ${channelLabel} code (${extractedCode}) at ${alias.alias_email} and automatically queued verification in your cloud browser.`
        : `${channelLabel} verification code: ${extractedCode} (arrived at ${alias.alias_email}).`;
      const smsRes = await sendSms(phone, smsBody);
      smsNotified = smsRes.ok;
    }
  } else if (parsed.eventKind === "sale") {
    const phone = await lookupSellerPhone();
    if (phone) {
      const priceNote =
        parsed.amountUsd !== null ? ` ($${parsed.amountUsd.toFixed(2)})` : "";
      const smsRes = await sendSms(
        phone,
        `SALE ALERT on ${channelLabel}${priceNote}: ${payload.subject.slice(0, 120)}. Check Flock right away so cross-listed copies come down and nothing double-sells.`
      );
      smsNotified = smsRes.ok;
    }
  }

  return jsonResponse({
    ok: true,
    matched: true,
    messageId: (insertedMsg?.id as string) ?? null,
    channel: alias.channel,
    eventKind: parsed.eventKind,
    extractedCode,
    amountUsd: parsed.amountUsd,
    queuedResume,
    smsNotified,
    forwardTo,
  });
}
