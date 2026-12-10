import { supabaseAdmin } from "@/lib/supabase/server";
import { CORS, json, unauthorized, verifyTokenDetailed } from "@/lib/exttoken";
import { summarise } from "@/lib/comps";
import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import { notifySmsCompsReady } from "@/lib/sms-server";
import { sendSms } from "@/lib/twilio";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

/**
 * Node reports completion of one non-fill task (`comps`, `reply`, `delist`,
 * `sync_inbox`). Scoped by hand to who.userId like every /api/ext route.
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
      const payload = (task.payload ?? {}) as { replyText?: string; threadId?: string; buyerHandle?: string };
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
      } else if (nextStatus === "needs_seller" && task.item_id) {
        const { data: item } = await admin
          .from("items")
          .select("title, sms_seller_phone")
          .eq("id", task.item_id)
          .eq("user_id", who.userId)
          .maybeSingle();
        if (item?.sms_seller_phone) {
          const ch = (task.channel as Channel) ?? "depop";
          await sendSms(
            item.sms_seller_phone as string,
            `Couldn't auto-send reply on ${CHANNEL_LABEL[ch]} for ${item.title}${errorText ? ` (${errorText})` : ""}. Suggested reply: "${(payload.replyText ?? "").slice(0, 180)}"`
          );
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

      const { data: contact } = await admin
        .from("sms_contacts")
        .select("phone")
        .eq("user_id", who.userId)
        .order("last_inbound_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (contact?.phone) {
        if (nextStatus === "done") {
          await sendSms(
            contact.phone as string,
            `Created and connected your ${CHANNEL_LABEL[ch]} account! Your dedicated email and session are saved in Flock.`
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
  } catch (err) {
    console.warn("[flock/tasks] post-update hook failed:", err);
  }

  return json({ ok: true, status: nextStatus });
}
