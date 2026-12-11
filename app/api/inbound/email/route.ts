import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import {
  buildSaleAlertSms,
  matchSaleEmailToListing,
  selectCrossChannelDelists,
  shouldQueueInboxSync,
  type LiveChannelListing,
  type OpenInboxSyncTask,
  type SiblingListing,
} from "@/lib/email-bridge";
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

type JoinedLiveListingRow = {
  id: string;
  item_id: string;
  title?: string | null;
  price?: number | string | null;
  url?: string | null;
  item_title?: string | null;
  brand?: string | null;
  sku?: string | null;
  items?:
    | { title?: string | null; brand?: string | null; sku?: string | null }
    | Array<{ title?: string | null; brand?: string | null; sku?: string | null }>
    | null;
};

function toLiveChannelListing(row: JoinedLiveListingRow): LiveChannelListing {
  const joined = Array.isArray(row.items) ? row.items[0] : row.items;
  return {
    id: row.id,
    item_id: row.item_id,
    title: row.title ?? null,
    item_title: joined?.title ?? row.item_title ?? null,
    brand: joined?.brand ?? row.brand ?? null,
    sku: joined?.sku ?? row.sku ?? null,
    price: row.price ?? null,
    url: row.url ?? null,
  };
}

type SaleCandidateOutcome = "created" | "reopened" | "already_open" | "already_sold" | "error";

/**
 * Raise (or reopen) a `sale_candidates` row matching `/api/ext/import` conventions:
 *   - never reopen `state = 'sold'` (already recorded)
 *   - leave `state = 'open'` untouched so duplicate emails do not re-notify
 *   - reopen dismissed / `still_up` / `removed` rows with `misses: 0`
 */
async function raiseSaleCandidate(
  admin: ReturnType<typeof supabaseAdmin>,
  userId: string,
  listing: { id: string; item_id: string },
  channel: Channel,
  now: string
): Promise<SaleCandidateOutcome> {
  const { data: existing, error: fetchErr } = await admin
    .from("sale_candidates")
    .select("id, state")
    .eq("user_id", userId)
    .eq("listing_id", listing.id)
    .maybeSingle();

  if (fetchErr) return "error";

  if (existing) {
    if (existing.state === "open") return "already_open";
    if (existing.state === "sold") return "already_sold";

    const { error: updErr } = await admin
      .from("sale_candidates")
      .update({ state: "open", misses: 0, detected_at: now, resolved_at: null })
      .eq("id", existing.id)
      .eq("user_id", userId);

    return updErr ? "error" : "reopened";
  }

  const { data, error: insErr } = await admin
    .from("sale_candidates")
    .insert({
      user_id: userId,
      item_id: listing.item_id,
      listing_id: listing.id,
      channel,
      misses: 0,
      detected_at: now,
    })
    .select("id");

  if (insErr) return "error";
  return data && data.length > 0 ? "created" : "error";
}

/**
 * Inbound email webhook for per-marketplace managed alias addresses
 * (`<handle>.<channel>@mail.sellonflock.com` via $0 Cloudflare Email Routing).
 *
 * Authenticates with constant-time comparison against `INBOUND_EMAIL_SECRET`,
 * stores parsed mail in `alias_inbox_messages`, auto-resumes waiting 2FA /
 * account-creation tasks when a verification code arrives, bridges unambiguous
 * sale emails into `sale_candidates` + cross-channel Auto-Delist (`delist_tasks`
 * & `node_tasks`), triggers deduplicated `sync_inbox` tasks on offers/buyer
 * messages, and sends instant SMS alerts so nothing double-sells.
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
      saleCandidateRaised: false,
      delistsQueued: 0,
      inboxSyncQueued: false,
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
  let saleCandidateRaised = false;
  let delistsQueued = 0;
  let inboxSyncQueued = false;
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

  const hasReadyCloudNode = async (): Promise<boolean> => {
    const { data: node } = await admin
      .from("nodes")
      .select("id")
      .eq("user_id", alias.user_id)
      .eq("status", "ready")
      .maybeSingle();
    return Boolean(node?.id);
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
    const { data: liveRows } = await admin
      .from("listings")
      .select("id, item_id, title, price, url, items (title, brand, sku)")
      .eq("user_id", alias.user_id)
      .eq("channel", alias.channel)
      .eq("status", "live");

    const liveListings = ((liveRows ?? []) as unknown as JoinedLiveListingRow[]).map(
      toLiveChannelListing
    );

    const saleMatch = matchSaleEmailToListing(
      {
        subject: payload.subject,
        snippet: parsed.snippet,
        amountUsd: parsed.amountUsd,
      },
      liveListings
    );

    if (saleMatch.matched) {
      const matched = saleMatch.listing;
      const displayTitle =
        matched.item_title?.trim() || matched.title?.trim() || payload.subject.slice(0, 120);

      const candidateOutcome = await raiseSaleCandidate(
        admin,
        alias.user_id,
        { id: matched.id, item_id: matched.item_id },
        alias.channel,
        now
      );
      saleCandidateRaised = candidateOutcome === "created" || candidateOutcome === "reopened";

      const queuedChannels: Channel[] = [];
      let manualChannels: Channel[] = [];
      let alreadyQueuedChannels: Channel[] = [];

      if (candidateOutcome !== "already_sold") {
        const { data: rulesRow } = await admin
          .from("automation_rules")
          .select("auto_delist_on_sale")
          .eq("user_id", alias.user_id)
          .maybeSingle();

        // Matches 0046_listing_automation.sql default (`auto_delist_on_sale boolean not null default true`).
        const autoDelistEnabled =
          rulesRow?.auto_delist_on_sale === undefined || rulesRow?.auto_delist_on_sale === null
            ? true
            : Boolean(rulesRow.auto_delist_on_sale);

        const { data: siblingRows } = await admin
          .from("listings")
          .select("id, item_id, channel, status, url, title, external_id")
          .eq("user_id", alias.user_id)
          .eq("item_id", matched.item_id)
          .eq("status", "live")
          .neq("channel", alias.channel);

        const siblings = (siblingRows ?? []) as unknown as SiblingListing[];
        const basePlan = selectCrossChannelDelists({
          soldListingId: matched.id,
          soldChannel: alias.channel,
          itemId: matched.item_id,
          siblingListings: siblings,
          hasReadyNode: false,
        });

        if (basePlan.delistTaskListings.length > 0) {
          if (autoDelistEnabled) {
            await admin.from("delist_tasks").upsert(
              basePlan.delistTaskListings.map((other) => ({
                user_id: alias.user_id,
                item_id: matched.item_id,
                listing_id: other.id,
                channel: other.channel,
                sold_on: alias.channel,
                state: "open",
                resolved_at: null,
              })),
              { onConflict: "listing_id" }
            );

            const readyNode = await hasReadyCloudNode();
            let openDelistListingIds: string[] = [];

            if (readyNode) {
              const candidateListingIds = basePlan.delistTaskListings.map((l) => l.id);
              const { data: existingDelistTasks } = await admin
                .from("node_tasks")
                .select("listing_id")
                .eq("user_id", alias.user_id)
                .eq("kind", "delist")
                .in("listing_id", candidateListingIds)
                .in("status", ["queued", "running"]);

              openDelistListingIds = (
                (existingDelistTasks ?? []) as Array<{ listing_id?: string | null }>
              )
                .map((row) => row.listing_id)
                .filter((id): id is string => typeof id === "string" && id.length > 0);
            }

            const delistPlan = selectCrossChannelDelists({
              soldListingId: matched.id,
              soldChannel: alias.channel,
              itemId: matched.item_id,
              siblingListings: siblings,
              openDelistListingIds,
              hasReadyNode: readyNode,
            });

            const queuedListingIds = new Set<string>();
            for (const other of delistPlan.nodeTaskListings) {
              const { error: delistErr } = await admin.from("node_tasks").insert({
                user_id: alias.user_id,
                kind: "delist",
                channel: other.channel,
                item_id: matched.item_id,
                listing_id: other.id,
                payload: {
                  url: other.url!.trim(),
                  title: other.title?.trim() || displayTitle,
                  source: "alias_email_sale",
                  soldOn: alias.channel,
                },
                status: "queued",
              });

              if (!delistErr) {
                delistsQueued += 1;
                queuedListingIds.add(other.id);
                queuedChannels.push(other.channel);
              }
            }

            alreadyQueuedChannels = delistPlan.alreadyQueuedListings.map((l) => l.channel);
            const alreadyIdSet = new Set(delistPlan.alreadyQueuedListings.map((l) => l.id));
            manualChannels = delistPlan.delistTaskListings
              .filter((l) => !queuedListingIds.has(l.id) && !alreadyIdSet.has(l.id))
              .map((l) => l.channel);

            if (delistsQueued > 0) {
              const queuedList = [...new Set(queuedChannels)]
                .map((ch) => CHANNEL_LABEL[ch] ?? ch)
                .join(", ");
              const manualNote =
                manualChannels.length > 0
                  ? ` Manual takedown still needed on ${[...new Set(manualChannels)]
                      .map((ch) => CHANNEL_LABEL[ch] ?? ch)
                      .join(", ")}.`
                  : "";
              await admin.from("automation_runs").insert({
                user_id: alias.user_id,
                kind: "auto_delist",
                channel: alias.channel,
                item_id: matched.item_id,
                listing_id: matched.id,
                status: "queued",
                summary: `Sale email on ${channelLabel} matched "${displayTitle.slice(0, 80)}" — queued auto-delist on ${queuedList}.${manualNote}`,
              });
            } else if (manualChannels.length > 0 && saleCandidateRaised) {
              const manualList = [...new Set(manualChannels)]
                .map((ch) => CHANNEL_LABEL[ch] ?? ch)
                .join(", ");
              const why = !readyNode ? "no ready cloud browser node" : "missing listing URL";
              await admin.from("automation_runs").insert({
                user_id: alias.user_id,
                kind: "auto_delist",
                channel: alias.channel,
                item_id: matched.item_id,
                listing_id: matched.id,
                status: "skipped",
                summary: `Sale email on ${channelLabel} matched "${displayTitle.slice(0, 80)}" — added ${manualList} to manual delist queue (${why}).`,
              });
            }
          } else {
            manualChannels = basePlan.delistTaskListings.map((l) => l.channel);
          }
        }
      }

      const shouldSendSaleSms =
        candidateOutcome === "created" ||
        candidateOutcome === "reopened" ||
        candidateOutcome === "error" ||
        (candidateOutcome === "already_open" && delistsQueued > 0);

      if (shouldSendSaleSms) {
        const phone = await lookupSellerPhone();
        if (phone) {
          const smsBody = buildSaleAlertSms({
            soldChannel: alias.channel,
            amountUsd: parsed.amountUsd,
            subject: payload.subject,
            matchedTitle: displayTitle,
            queuedChannels,
            manualChannels,
            alreadyQueuedChannels,
          });
          const smsRes = await sendSms(phone, smsBody);
          smsNotified = smsRes.ok;
        }
      }
    } else {
      const phone = await lookupSellerPhone();
      if (phone) {
        const smsBody = buildSaleAlertSms({
          soldChannel: alias.channel,
          amountUsd: parsed.amountUsd,
          subject: payload.subject,
        });
        const smsRes = await sendSms(phone, smsBody);
        smsNotified = smsRes.ok;
      }
    }
  } else if (parsed.eventKind === "offer" || parsed.eventKind === "buyer_message") {
    const readyNode = await hasReadyCloudNode();
    let openSyncTasks: OpenInboxSyncTask[] = [];
    if (readyNode) {
      const { data: openTasks } = await admin
        .from("node_tasks")
        .select("id, channel, status, kind")
        .eq("user_id", alias.user_id)
        .eq("kind", "sync_inbox")
        .eq("channel", alias.channel)
        .in("status", ["queued", "running"]);
      openSyncTasks = (openTasks ?? []) as unknown as OpenInboxSyncTask[];
    }

    const syncDecision = shouldQueueInboxSync({
      eventKind: parsed.eventKind,
      channel: alias.channel,
      subject: payload.subject,
      hasReadyNode: readyNode,
      openTasks: openSyncTasks,
    });

    if (syncDecision.shouldQueue) {
      const { error: syncErr } = await admin.from("node_tasks").insert({
        user_id: alias.user_id,
        kind: "sync_inbox",
        channel: alias.channel,
        payload: syncDecision.taskPayload,
        status: "queued",
      });
      if (!syncErr) {
        inboxSyncQueued = true;
      }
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
    saleCandidateRaised,
    delistsQueued,
    inboxSyncQueued,
  });
}
