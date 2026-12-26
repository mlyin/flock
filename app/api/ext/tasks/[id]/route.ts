import { supabaseAdmin } from "@/lib/supabase/server";
import { CORS, json, unauthorized, verifyTokenDetailed } from "@/lib/exttoken";
import { summarise } from "@/lib/comps";
import { CHANNEL_LABEL, CHANNELS, type Channel } from "@/lib/fees";
import {
  deriveExternalIdFromUrl,
  normalizeImportedListings,
  normalizeSyncedMessages,
} from "@/lib/closet-import";
import {
  maybeQueuePostConnectClosetImport,
  reconcileAndAdoptImportedListings,
} from "@/lib/closet-sync-server";
import { matchListingToItem } from "@/lib/reconcile";
import { notifySmsCompsReady, processIncomingMessagesForSms } from "@/lib/sms-server";
import { sendSellerNotification } from "@/lib/seller-notify";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

/**
 * Node reports completion of one non-fill task (`comps`, `reply`, `delist`,
 * `mark_pending`, `sync_inbox`, `import_closet`, `sign_in`, `create_account`, autopilot).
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
          await sendSellerNotification({
            userId: who.userId,
            phone: notifyPhone,
            category: "reply_receipt",
            body: text,
          });
        }
      } else if (nextStatus === "needs_seller" || nextStatus === "failed") {
        if (notifyPhone) {
          const text = `Couldn't auto-send reply to ${whoBuyer} on ${CHANNEL_LABEL[ch]} for ${itemLabel}${errorText ? ` (${errorText})` : ""}. Drafted reply: "${(payload.replyText ?? "").slice(0, 180)}"`;
          await sendSellerNotification({
            userId: who.userId,
            phone: notifyPhone,
            category: "system_alert",
            body: text,
          });
        }
      }
    }

    if (task.kind === "delist") {
      const delistPayload = (task.payload ?? {}) as {
        url?: string;
        title?: string;
        relistAfter?: boolean;
        relistListingId?: string;
      };
      if (nextStatus === "done") {
        const targetListingId = delistPayload.relistListingId || task.listing_id;
        if (delistPayload.relistAfter && targetListingId && task.item_id && task.channel) {
          // Stale relist step 2: old listing is now ended on the marketplace.
          // Reset the listing row to draft with a fresh clock and immediately
          // queue an auto-submit fill_job to repost it brand-new (age -> 0d).
          await admin
            .from("listings")
            .update({
              status: "draft",
              url: null,
              external_id: null,
              posted_at: null,
            })
            .eq("id", targetListingId)
            .eq("user_id", who.userId)
            .neq("status", "sold");

          const { error: jobInsErr } = await admin.from("fill_jobs").insert({
            user_id: who.userId,
            listing_id: targetListingId,
            channel: task.channel,
            auto_submit: true,
          });
          if (jobInsErr && jobInsErr.code === "23505") {
            await admin
              .from("fill_jobs")
              .update({
                status: "queued",
                auto_submit: true,
                node_id: null,
                error: null,
                outcome: null,
                report_id: null,
                claimed_at: null,
                finished_at: null,
              })
              .eq("listing_id", targetListingId)
              .eq("user_id", who.userId)
              .in("status", ["needs_seller", "failed", "filled"]);
          }
        } else if (task.listing_id) {
          await admin
            .from("delist_tasks")
            .update({ state: "gone", resolved_at: now })
            .eq("listing_id", task.listing_id)
            .eq("user_id", who.userId);
          await admin
            .from("listings")
            .update({ status: "ended" })
            .eq("id", task.listing_id)
            .eq("user_id", who.userId)
            .neq("status", "sold");
        }
      } else if (nextStatus === "needs_seller" || nextStatus === "failed") {
        const payload = delistPayload;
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
        if (notifyPhone) {
          const ch = (task.channel as Channel) ?? "depop";
          const label = (item?.title as string | null) ?? payload.title ?? "your listing";
          const link = payload.url ? ` ${payload.url}` : "";
          await sendSellerNotification({
            userId: who.userId,
            phone: notifyPhone,
            category: "system_alert",
            body: `Heads up: please take down ${label} on ${CHANNEL_LABEL[ch]} so it stays in sync.${link}`,
          });
        }
      }
    }

    if (task.kind === "mark_pending") {
      // Task result is already recorded on `node_tasks`; stay silent so we never
      // send an extra receipt SMS to the seller.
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
      // listings on this channel that paused waiting for login/2FA, and pull
      // existing active listings into Closet in the background.
      let resumedCount = 0;
      if (nextStatus === "done") {
        await maybeQueuePostConnectClosetImport(admin, who.userId, ch).catch(() => false);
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
          await sendSellerNotification({
            userId: who.userId,
            phone: contact.phone as string,
            category: "system_alert",
            body: `Connected ${CHANNEL_LABEL[ch]}! Your session is cached in your cloud browser.${resumeNote}`,
          });
        } else if (nextStatus === "needs_seller") {
          await sendSellerNotification({
            userId: who.userId,
            phone: contact.phone as string,
            category: "system_alert",
            body: `${CHANNEL_LABEL[ch]} asked for a verification code to finish connecting${errorText ? ` (${errorText.slice(0, 100)})` : ""}. Reply with the code (e.g. 123456) and I'll enter it.`,
          });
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
          await sendSellerNotification({
            userId: who.userId,
            phone: contact.phone as string,
            category: "system_alert",
            body: `Created and connected your ${CHANNEL_LABEL[ch]} account! Your dedicated email and session are saved in Flock.${resumeNote}`,
          });
        } else if (nextStatus === "needs_seller") {
          await sendSellerNotification({
            userId: who.userId,
            phone: contact.phone as string,
            category: "system_alert",
            body: `${CHANNEL_LABEL[ch]} signup paused for a quick check${errorText ? ` (${errorText.slice(0, 110)})` : ""}. Open your cloud browser in Flock to finish, or reply with the code if it texted you one.`,
          });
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
      const taskPayload = (task.payload ?? {}) as { autoAdopt?: boolean };
      const normalized = normalizeImportedListings(body.result?.listings, ch);
      const outcome = await reconcileAndAdoptImportedListings({
        userId: who.userId,
        channel: ch,
        normalized,
        autoAdopt: taskPayload.autoAdopt !== false,
        nowIso: now,
      });

      await admin
        .from("node_tasks")
        .update({
          result: {
            ...(body.result ?? {}),
            imported: outcome.imported,
            matched: outcome.matched,
            adopted: outcome.adopted,
            photosPulled: outcome.photosPulled,
          },
        })
        .eq("id", id)
        .eq("user_id", who.userId);

      await admin.from("channel_syncs").upsert({
        user_id: who.userId,
        channel: ch,
        last_sync_at: now,
        found: outcome.imported,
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
              if (derived) {
                byExternalId.set(derived, ref);
                if (ch === "vinted") {
                  const numMatch = derived.match(/^(\d{6,20})(?:-|$)/);
                  if (numMatch) byExternalId.set(numMatch[1], ref);
                }
              }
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

      // Route any freshly synced unnotified OR newly arrived unanswered buyer messages/offers
      // straight to Flock's autonomous buyer responder.
      const syncedExternalIds = normalized.map((m) => m.external_id);
      const [{ data: unnotified }, { data: syncedRows }] = await Promise.all([
        admin
          .from("messages")
          .select("id, received_at, responded_at")
          .eq("user_id", who.userId)
          .eq("channel", ch)
          .eq("direction", "incoming")
          .is("notified_at", null)
          .order("received_at", { ascending: false })
          .limit(20),
        syncedExternalIds.length > 0
          ? admin
              .from("messages")
              .select("id, received_at, responded_at")
              .eq("user_id", who.userId)
              .eq("channel", ch)
              .eq("direction", "incoming")
              .in("external_id", syncedExternalIds)
          : Promise.resolve({ data: [] }),
      ]);

      const freshIdSet = new Set<string>();
      for (const r of unnotified ?? []) {
        freshIdSet.add(r.id as string);
      }
      for (const r of (syncedRows ?? []) as Array<{
        id: string;
        received_at: string | null;
        responded_at: string | null;
      }>) {
        const recMs = r.received_at ? Date.parse(r.received_at) : Number.NaN;
        const respMs = r.responded_at ? Date.parse(r.responded_at) : Number.NaN;
        // Include any synced message with no reply yet, or where a follow-up arrived after responded_at.
        if (!r.responded_at || (Number.isFinite(recMs) && Number.isFinite(respMs) && recMs > respMs)) {
          freshIdSet.add(r.id);
        }
      }

      const freshIds = [...freshIdSet];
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
      // auto-reply or notice just fired, send a brief honest status update.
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
              ? `Checked your live ${CHANNEL_LABEL[ch]} inbox: no unanswered buyer messages or offers right now.`
              : `Checked your live ${CHANNEL_LABEL[ch]} inbox (${normalized.length} recent) - all caught up, replies are already sent or queued.`;
          await sendSellerNotification({
            userId: who.userId,
            phone: contact.phone as string,
            category: "system_alert",
            body: summary,
          });
        }
      }
    }

    if (
      task.kind === "sync_inbox" &&
      nextStatus === "failed" &&
      task.channel &&
      CHANNELS.includes(task.channel as Channel) &&
      typeof body.error === "string" &&
      body.error.trim().length > 0
    ) {
      await admin.from("channel_syncs").upsert({
        user_id: who.userId,
        channel: task.channel as Channel,
        last_sync_at: now,
        found: 0,
        error: body.error.trim().slice(0, 240),
      });
    }
  } catch (err) {
    console.warn("[flock/tasks] post-update hook failed:", err);
  }

  return json({ ok: true, status: nextStatus });
}
