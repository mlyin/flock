import { supabaseAdmin } from "@/lib/supabase/server";
import { CORS, json, unauthorized, verifyTokenDetailed } from "@/lib/exttoken";
import { summarise } from "@/lib/comps";
import { CHANNEL_LABEL, CHANNELS, type Channel } from "@/lib/fees";
import {
  deriveExternalIdFromUrl,
  normalizeImportedListings,
  normalizeSyncedMessages,
} from "@/lib/closet-import";
import { matchListingToItem } from "@/lib/reconcile";
import { notifySmsCompsReady, processIncomingMessagesForSms } from "@/lib/sms-server";
import { sendSms } from "@/lib/twilio";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

/**
 * Node reports completion of one non-fill task (`comps`, `reply`, `delist`,
 * `sync_inbox`, `import_closet`, `sign_in`, `create_account`, autopilot).
 * Scoped by hand to who.userId like every /api/ext route.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const who = await verifyTokenDetailed(request.headers.get("authorization"));
  if (!who) return unauthorized();

  const { id } = await params;
  const body = (await request.json().catch(() => null)) as {
    ok?: boolean;
    status?: "done" | "needs_seller" | "failed";
    result?: Record<string, unknown>;
    error?: string;
  } | null;

  if (!body || typeof body.ok !== "boolean") {
    return json({ error: "ok (boolean) is required." }, 400);
  }

  const admin = supabaseAdmin();
  const { data: task } = await admin
    .from("node_tasks")
    .select("id, kind, channel, item_id, listing_id, message_id, payload, status")
    .eq("id", id)
    .eq("user_id", who.userId)
    .maybeSingle();

  if (!task) return json({ error: "Not found." }, 404);
  if (task.status === "done" || task.status === "cancelled") {
    return json({ ok: true, status: task.status });
  }

  const nextStatus: "done" | "needs_seller" | "failed" =
    body.status && ["done", "needs_seller", "failed"].includes(body.status)
      ? body.status
      : body.ok
        ? "done"
        : "failed";

  const errorText = typeof body.error === "string" ? body.error.slice(0, 500) : null;
  const now = new Date().toISOString();

  const { error: upErr } = await admin
    .from("node_tasks")
    .update({
      status: nextStatus,
      result: body.result ?? null,
      error: errorText,
      finished_at: now,
    })
    .eq("id", id)
    .eq("user_id", who.userId);

  if (upErr) return json({ error: upErr.message }, 500);

  // Side effects per task kind (all best-effort after task state is recorded).
  try {
    if (task.kind === "comps" && nextStatus === "done" && task.item_id) {
      const rawComps = Array.isArray(body.result?.comps) ? body.result!.comps : [];
      const prices = rawComps
        .map((c) => {
          if (typeof c === "number") return c;
          if (c && typeof c === "object" && "price" in c) return Number((c as { price: unknown }).price);
          return NaN;
        })
        .filter((n) => Number.isFinite(n) && n > 0);

      const stats = summarise(prices);
      if (stats) {
        const payload = (task.payload ?? {}) as { query?: string };
        await admin
          .from("items")
          .update({
            comps: {
              ...stats,
              query: payload.query ?? null,
              reportedTotal:
                typeof body.result?.reportedTotal === "number" ? body.result.reportedTotal : null,
            },
            comps_at: now,
          })
          .eq("id", task.item_id)
          .eq("user_id", who.userId);

        await notifySmsCompsReady(who.userId, task.item_id as string, stats);
      }
    }

    if (task.kind === "reply" && task.message_id) {
      const payload = (task.payload ?? {}) as {
        replyText?: string;
        threadId?: string;
        buyerHandle?: string;
        itemTitle?: string;
        move?: string;
        counterAt?: number | null;
        auto?: boolean;
      };
      const ch = (task.channel as Channel) ?? "depop";
      const { data: item } = task.item_id
        ? await admin
            .from("items")
            .select("title, sms_seller_phone")
            .eq("id", task.item_id)
            .eq("user_id", who.userId)
            .maybeSingle()
        : { data: null };
      const { data: fallbackContact } = !item?.sms_seller_phone
        ? await admin
            .from("sms_contacts")
            .select("phone")
            .eq("user_id", who.userId)
            .order("last_inbound_at", { ascending: false })
            .limit(1)
            .maybeSingle()
        : { data: null };
      const notifyPhone =
        (item?.sms_seller_phone as string | null) ?? (fallbackContact?.phone as string | null) ?? null;
      const itemLabel = (item?.title as string | null) ?? payload.itemTitle ?? `your ${CHANNEL_LABEL[ch]} listing`;
      const whoBuyer = payload.buyerHandle || "buyer";

      if (nextStatus === "done") {
        await admin
          .from("messages")
          .update({ responded_at: now })
          .eq("id", task.message_id)
          .eq("user_id", who.userId);

        if (payload.replyText && task.channel) {
          await admin.from("messages").insert({
            user_id: who.userId,
            channel: task.channel,
            external_id: `reply-${id}`,
            thread_id: payload.threadId ?? null,
            sender: "me",
            buyer_handle: payload.buyerHandle ?? null,
            body: payload.replyText,
            kind: "message",
            direction: "outgoing",
            item_id: task.item_id ?? null,
            received_at: now,
            read_at: now,
          });
        }

        if (notifyPhone && payload.replyText) {
          const prefix = payload.auto
            ? payload.move === "counter" && payload.counterAt
              ? `Auto-countered ${whoBuyer} at $${payload.counterAt}`
              : `Auto-replied to ${whoBuyer}`
            : `Sent reply to ${whoBuyer}`;
          const text = `${prefix} on ${CHANNEL_LABEL[ch]} (${itemLabel}): "${payload.replyText.slice(0, 200)}"`;
          const sent = await sendSms(notifyPhone, text);
          if (sent.ok) {
            await admin.from("sms_messages").insert({
              user_id: who.userId,
              phone: notifyPhone,
              direction: "outbound",
              twilio_sid: sent.sid ?? null,
              body: text,
              media_urls: [],
            });
          }
        }
      } else if (nextStatus === "needs_seller" || nextStatus === "failed") {
        if (notifyPhone) {
          const text = `Couldn't auto-send reply to ${whoBuyer} on ${CHANNEL_LABEL[ch]} for ${itemLabel}${errorText ? ` (${errorText})` : ""}. Drafted reply: "${(payload.replyText ?? "").slice(0, 180)}"`;
          const sent = await sendSms(notifyPhone, text);
          if (sent.ok) {
            await admin.from("sms_messages").insert({
              user_id: who.userId,
              phone: notifyPhone,
              direction: "outbound",
              twilio_sid: sent.sid ?? null,
              body: text,
              media_urls: [],
            });
          }
        }
      }
    }

    if (task.kind === "delist" && task.listing_id) {
      if (nextStatus === "done") {
        await admin
          .from("delist_tasks")
          .update({ state: "gone", resolved_at: now })
          .eq("listing_id", task.listing_id)
          .eq("user_id", who.userId);
        await admin
          .from("listings")
          .update({ status: "ended" })
          .eq("id", task.listing_id)
          .eq("user_id", who.userId);
      } else if (nextStatus === "needs_seller" && task.item_id) {
        const { data: item } = await admin
          .from("items")
          .select("title, sms_seller_phone")
          .eq("id", task.item_id)
          .eq("user_id", who.userId)
          .maybeSingle();
        const payload = (task.payload ?? {}) as { url?: string };
        if (item?.sms_seller_phone) {
          const ch = (task.channel as Channel) ?? "depop";
          const link = payload.url ? ` ${payload.url}` : "";
          await sendSms(
            item.sms_seller_phone as string,
            `Heads up: please take down ${item.title} on ${CHANNEL_LABEL[ch]} so it doesn't double-sell.${link}`
          );
        }
      }
    }

    if (task.kind === "sign_in" && task.channel) {
      const ch = task.channel as Channel;
      const taskPayload = (task.payload ?? {}) as { mode?: string };
      const mode = taskPayload.mode ?? "password";

      // Opening a login tab for interactive Google / Apple SSO never marks the
      // account connected on its own — it leaves the card in `awaiting_browser`
      // until the seller finishes SSO and taps Verify.
      if (mode === "open_login") {
        await admin
          .from("vault_credentials")
          .update({
            session_status: nextStatus === "done" ? "awaiting_browser" : "failed",
            last_error: nextStatus === "done" ? null : errorText,
            updated_at: now,
          })
          .eq("user_id", who.userId)
          .eq("channel", ch);
        return json({ ok: true, status: nextStatus });
      }

      const nextVaultStatus =
        nextStatus === "done"
          ? "connected"
          : mode === "verify_session"
            ? "awaiting_browser"
            : nextStatus === "needs_seller"
              ? "needs_2fa"
              : "failed";

      await admin
        .from("vault_credentials")
        .update({
          session_status: nextVaultStatus,
          last_login_at: nextStatus === "done" ? now : undefined,
          last_error: nextStatus === "done" ? null : errorText,
          updated_at: now,
        })
        .eq("user_id", who.userId)
        .eq("channel", ch);

      // Instinct loop: once sign-in succeeds, automatically resume any recent
      // listings on this channel that paused waiting for login/2FA.
      let resumedCount = 0;
      if (nextStatus === "done") {
        const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const { data: waiting } = await admin
          .from("fill_jobs")
          .select("id")
          .eq("user_id", who.userId)
          .eq("channel", ch)
          .in("status", ["needs_seller", "failed"])
          .gte("created_at", sinceIso)
          .limit(10);

        const waitingIds = (waiting ?? []).map((r) => r.id as string);
        if (waitingIds.length > 0) {
          const { error: resumeErr } = await admin
            .from("fill_jobs")
            .update({
              status: "queued",
              attempts: 0,
              error: null,
              finished_at: null,
            })
            .in("id", waitingIds)
            .eq("user_id", who.userId);
          if (!resumeErr) resumedCount = waitingIds.length;
        }
      }

      const { data: contact } = await admin
        .from("sms_contacts")
        .select("phone")
        .eq("user_id", who.userId)
        .order("last_inbound_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (contact?.phone) {
        if (nextStatus === "done") {
          const resumeNote =
            resumedCount > 0
              ? ` Automatically resuming your ${resumedCount} waiting listing${resumedCount === 1 ? "" : "s"} now.`
              : " Future listings won't need to sign in again.";
          await sendSms(
            contact.phone as string,
            `Connected ${CHANNEL_LABEL[ch]}! Your session is cached in your cloud browser.${resumeNote}`
          );
        } else if (nextStatus === "needs_seller") {
          await sendSms(
            contact.phone as string,
            `${CHANNEL_LABEL[ch]} asked for a verification code to finish connecting${errorText ? ` (${errorText.slice(0, 100)})` : ""}. Reply with the code (e.g. 123456) and I'll enter it.`
          );
        }
      }
    }

    if (task.kind === "create_account" && task.channel) {
      const ch = task.channel as Channel;
      const aliasStatus =
        nextStatus === "done"
          ? "active"
          : nextStatus === "needs_seller"
            ? "awaiting_verification"
            : "provisioned";
      const vaultStatus =
        nextStatus === "done"
          ? "connected"
          : nextStatus === "needs_seller"
            ? "needs_2fa"
            : "failed";

      await Promise.all([
        admin
          .from("marketplace_aliases")
          .update({
            status: aliasStatus,
            last_error: nextStatus === "done" ? null : errorText,
            updated_at: now,
          })
          .eq("user_id", who.userId)
          .eq("channel", ch),
        admin
          .from("vault_credentials")
          .update({
            session_status: vaultStatus,
            last_login_at: nextStatus === "done" ? now : undefined,
            last_error: nextStatus === "done" ? null : errorText,
            updated_at: now,
          })
          .eq("user_id", who.userId)
          .eq("channel", ch),
      ]);

      // Instinct loop: once account creation succeeds, automatically resume any
      // waiting listings the seller already uploaded while signup was running.
      let resumedCount = 0;
      if (nextStatus === "done") {
        const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const { data: waiting } = await admin
          .from("fill_jobs")
          .select("id")
          .eq("user_id", who.userId)
          .eq("channel", ch)
          .in("status", ["needs_seller", "failed"])
          .gte("created_at", sinceIso)
          .limit(10);

        const waitingIds = (waiting ?? []).map((r) => r.id as string);
        if (waitingIds.length > 0) {
          const { error: resumeErr } = await admin
            .from("fill_jobs")
            .update({
              status: "queued",
              attempts: 0,
              error: null,
              finished_at: null,
            })
            .in("id", waitingIds)
            .eq("user_id", who.userId);
          if (!resumeErr) resumedCount = waitingIds.length;
        }
      }

      const { data: contact } = await admin
        .from("sms_contacts")
        .select("phone")
        .eq("user_id", who.userId)
        .order("last_inbound_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (contact?.phone) {
        if (nextStatus === "done") {
          const resumeNote =
            resumedCount > 0
              ? ` Automatically resuming your ${resumedCount} waiting listing${resumedCount === 1 ? "" : "s"} now.`
              : " Text a photo anytime to list right away.";
          await sendSms(
            contact.phone as string,
            `Created and connected your ${CHANNEL_LABEL[ch]} account! Your dedicated email and session are saved in Flock.${resumeNote}`
          );
        } else if (nextStatus === "needs_seller") {
          await sendSms(
            contact.phone as string,
            `${CHANNEL_LABEL[ch]} signup paused for a quick check${errorText ? ` (${errorText.slice(0, 110)})` : ""}. Open your cloud browser in Flock to finish, or reply with the code if it texted you one.`
          );
        }
      }
    }

    if (
      (task.kind === "refresh_listing" ||
        task.kind === "share_closet" ||
        task.kind === "send_offers") &&
      task.channel
    ) {
      const ch = task.channel as Channel;
      if (nextStatus === "done" && task.listing_id) {
        if (task.kind === "refresh_listing") {
          const newUrl =
            typeof body.result?.url === "string" && /^https?:\/\//i.test(body.result.url)
              ? body.result.url
              : undefined;
          await admin
            .from("listings")
            .update({
              last_refreshed_at: now,
              ...(newUrl ? { url: newUrl } : {}),
            })
            .eq("id", task.listing_id)
            .eq("user_id", who.userId);
        } else if (task.kind === "send_offers") {
          await admin
            .from("listings")
            .update({ last_offer_sent_at: now })
            .eq("id", task.listing_id)
            .eq("user_id", who.userId);
        }
      }

      // Stamp the latest matching queued automation_runs row.
      const runQuery = admin
        .from("automation_runs")
        .select("id")
        .eq("user_id", who.userId)
        .eq("kind", task.kind)
        .eq("channel", ch)
        .eq("status", "queued")
        .order("created_at", { ascending: false })
        .limit(1);
      const { data: runRow } = task.listing_id
        ? await runQuery.eq("listing_id", task.listing_id).maybeSingle()
        : await runQuery.maybeSingle();

      if (runRow?.id) {
        await admin
          .from("automation_runs")
          .update({
            status: nextStatus === "done" ? "done" : "failed",
            summary:
              nextStatus === "done"
                ? `${CHANNEL_LABEL[ch]} ${task.kind.replace("_", " ")} completed.`
                : errorText ?? `${CHANNEL_LABEL[ch]} ${task.kind.replace("_", " ")} did not complete.`,
          })
          .eq("id", runRow.id)
          .eq("user_id", who.userId);
      }
    }

    if (
      task.kind === "import_closet" &&
      nextStatus === "done" &&
      task.channel &&
      CHANNELS.includes(task.channel as Channel)
    ) {
      const ch = task.channel as Channel;
      const normalized = normalizeImportedListings(body.result?.listings, ch);
      const rows = normalized.map((l) => ({
        user_id: who.userId,
        channel: ch,
        external_id: l.external_id,
        url: l.url,
        title: l.title,
        price: l.price,
        photo_url: l.photo_url,
        status: l.status,
        raw: l.raw,
        last_seen_at: now,
      }));

      if (rows.length > 0) {
        const { error: upsertErr } = await admin
          .from("external_listings")
          .upsert(rows, { onConflict: "user_id,channel,external_id" });

        if (upsertErr) {
          await admin.from("channel_syncs").upsert({
            user_id: who.userId,
            channel: ch,
            last_sync_at: now,
            found: 0,
            error: upsertErr.message,
          });
          throw upsertErr;
        }
      }

      // Conservative reconciliation against existing items/listings:
      // only unambiguous matches, never resurrect sold listings, never write sales.
      let matched = 0;
      if (rows.length > 0) {
        const { data: items } = await admin
          .from("items")
          .select("id, title, brand")
          .eq("user_id", who.userId);

        const matchable = (items ?? []) as Array<{
          id: string;
          title: string;
          brand: string | null;
        }>;

        if (matchable.length > 0) {
          for (const row of rows) {
            let match = matchListingToItem(row.external_id, matchable);
            if (!match.itemId && !/items match/.test(match.reason) && row.title) {
              match = matchListingToItem(row.title, matchable);
            }
            if (!match.itemId) continue;

            await admin
              .from("external_listings")
              .update({ item_id: match.itemId, matched_at: now })
              .eq("user_id", who.userId)
              .eq("channel", ch)
              .eq("external_id", row.external_id);

            matched += 1;

            const { data: listing } = await admin
              .from("listings")
              .select("id, url, status")
              .eq("user_id", who.userId)
              .eq("item_id", match.itemId)
              .eq("channel", ch)
              .maybeSingle();

            if (!listing) continue;

            const patch: Record<string, unknown> = { last_synced_at: now };
            if (!listing.url && row.url) patch.url = row.url;
            if (row.price !== null && row.price > 0) {
              patch.market_price = row.price;
              patch.market_price_at = now;
            }
            if (row.status === "active" && listing.status === "draft") patch.status = "live";
            if (row.status === "ended" && listing.status === "live") patch.status = "ended";

            await admin
              .from("listings")
              .update(patch)
              .eq("id", listing.id)
              .eq("user_id", who.userId);

            if (patch.status === "live") {
              await admin
                .from("items")
                .update({ status: "listed" })
                .eq("id", match.itemId)
                .eq("user_id", who.userId)
                .neq("status", "sold");
            }
          }
        }
      }

      await admin
        .from("node_tasks")
        .update({
          result: {
            ...(body.result ?? {}),
            imported: rows.length,
            matched,
          },
        })
        .eq("id", id)
        .eq("user_id", who.userId);

      await admin.from("channel_syncs").upsert({
        user_id: who.userId,
        channel: ch,
        last_sync_at: now,
        found: rows.length,
        error: null,
      });
    }

    if (
      task.kind === "sync_inbox" &&
      nextStatus === "done" &&
      task.channel &&
      CHANNELS.includes(task.channel as Channel)
    ) {
      const ch = task.channel as Channel;
      const normalized = normalizeSyncedMessages(body.result?.messages, ch, now);
      const taskPayload = (task.payload ?? {}) as { notifyWhenEmpty?: boolean };

      if (normalized.length > 0) {
        const urls = [
          ...new Set(normalized.map((m) => m.product_url).filter(Boolean) as string[]),
        ];
        const byUrl = new Map<string, { id: string; item_id: string }>();

        const [{ data: matchedListings }, { data: userItems }, { data: channelListings }] =
          await Promise.all([
            urls.length > 0
              ? admin
                  .from("listings")
                  .select("id, item_id, url")
                  .eq("user_id", who.userId)
                  .in("url", urls)
              : Promise.resolve({ data: [] }),
            admin
              .from("items")
              .select("id, title, brand")
              .eq("user_id", who.userId)
              .neq("status", "sold"),
            admin
              .from("listings")
              .select("id, item_id, title, url, external_id")
              .eq("user_id", who.userId)
              .eq("channel", ch),
          ]);

        for (const row of matchedListings ?? []) {
          if (row.url) {
            byUrl.set(row.url as string, {
              id: row.id as string,
              item_id: row.item_id as string,
            });
          }
        }

        const byExternalId = new Map<string, { id: string; item_id: string }>();
        const listingByItemId = new Map<string, string>();
        const listingMatchCandidates: Array<{ id: string; title: string; brand: string | null }> = [];
        for (const row of channelListings ?? []) {
          if (row.item_id && row.id) {
            const ref = { id: row.id as string, item_id: row.item_id as string };
            listingByItemId.set(row.item_id as string, row.id as string);
            if (row.url) {
              byUrl.set(row.url as string, ref);
              const derived = deriveExternalIdFromUrl(row.url as string, ch);
              if (derived) byExternalId.set(derived, ref);
            }
            if (row.external_id) {
              byExternalId.set(String(row.external_id), ref);
            }
            if (typeof row.title === "string" && row.title.trim()) {
              listingMatchCandidates.push({
                id: row.item_id as string,
                title: row.title,
                brand: null,
              });
            }
          }
        }
        const matchableItems = (userItems ?? []) as Array<{
          id: string;
          title: string;
          brand: string | null;
        }>;
        const allTitleCandidates = [...matchableItems, ...listingMatchCandidates];

        const msgRows = normalized.map((m) => {
          let match = m.product_url ? byUrl.get(m.product_url) : undefined;
          if (!match && m.product_url) {
            const derived = deriveExternalIdFromUrl(m.product_url, ch);
            if (derived) match = byExternalId.get(derived);
          }
          if (!match && allTitleCandidates.length > 0) {
            const rawTitle =
              m.item_title ??
              (typeof (m.raw as { item_title?: unknown } | null)?.item_title === "string"
                ? ((m.raw as { item_title: string }).item_title)
                : null) ??
              null;
            if (rawTitle) {
              const titleMatch = matchListingToItem(rawTitle, allTitleCandidates);
              if (titleMatch.itemId) {
                match = {
                  item_id: titleMatch.itemId,
                  id: listingByItemId.get(titleMatch.itemId) ?? "",
                };
              }
            }
          }
          return {
            user_id: who.userId,
            channel: ch,
            external_id: m.external_id,
            thread_id: m.thread_id,
            sender: m.sender ?? m.buyer_handle,
            body: m.body,
            kind: m.kind,
            offer_amount: m.offer_amount,
            received_at: m.received_at,
            item_id: match?.item_id ?? null,
            listing_id: match?.id ? match.id : null,
            product_url: m.product_url,
            buyer_handle: m.buyer_handle ?? m.sender,
            raw: m.raw,
          };
        });

        const { error: msgErr } = await admin
          .from("messages")
          .upsert(msgRows, { onConflict: "user_id,channel,external_id", ignoreDuplicates: false });

        if (msgErr) {
          await admin.from("channel_syncs").upsert({
            user_id: who.userId,
            channel: ch,
            last_sync_at: now,
            found: 0,
            error: msgErr.message,
          });
          throw msgErr;
        }
      }

      await admin.from("channel_syncs").upsert({
        user_id: who.userId,
        channel: ch,
        last_sync_at: now,
        found: normalized.length,
        error: null,
      });

      // Route any freshly synced unnotified buyer messages/offers straight to iMessage/SMS.
      const { data: unnotified } = await admin
        .from("messages")
        .select("id")
        .eq("user_id", who.userId)
        .eq("channel", ch)
        .eq("direction", "incoming")
        .is("notified_at", null)
        .order("received_at", { ascending: false })
        .limit(20);

      const freshIds = (unnotified ?? []).map((r) => r.id as string);
      let smsHandled = 0;
      if (freshIds.length > 0) {
        smsHandled = await processIncomingMessagesForSms(who.userId, freshIds).catch(() => 0);
        await admin
          .from("messages")
          .update({ notified_at: now })
          .in("id", freshIds)
          .eq("user_id", who.userId);
      }

      // If the seller explicitly asked to check this inbox over text and no new
      // notification just fired, send a direct honest follow-up with what was seen.
      if (taskPayload.notifyWhenEmpty && smsHandled === 0) {
        const { data: contact } = await admin
          .from("sms_contacts")
          .select("phone")
          .eq("user_id", who.userId)
          .order("last_inbound_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (contact?.phone) {
          const summary =
            normalized.length === 0
              ? `Checked your live ${CHANNEL_LABEL[ch]} inbox — no recent buyer messages or offers found right now.`
              : `Checked your live ${CHANNEL_LABEL[ch]} inbox (${normalized.length} recent):\n` +
                normalized
                  .slice(0, 3)
                  .map((m) => {
                    const whoName = m.buyer_handle || m.sender || "Buyer";
                    const snippet = (m.body || (m.offer_amount ? `Offered $${m.offer_amount}` : "")).slice(0, 140);
                    return `- ${whoName}: "${snippet}"`;
                  })
                  .join("\n") +
                "\nReply with what you want me to say back and I'll send it.";
          const sent = await sendSms(contact.phone as string, summary);
          if (sent.ok) {
            await admin.from("sms_messages").insert({
              user_id: who.userId,
              phone: contact.phone as string,
              direction: "outbound",
              twilio_sid: sent.sid ?? null,
              body: summary,
              media_urls: [],
            });
          }
        }
      }
    }
  } catch (err) {
    console.warn("[flock/tasks] post-update hook failed:", err);
  }

  return json({ ok: true, status: nextStatus });
}
