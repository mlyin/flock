import { CHANNEL_LABEL, type Channel } from "./fees";
import { decryptToken, encryptToken, tokenEncryptionReady } from "./secrets";
import { supabaseAdmin } from "./supabase/server";

/**
 * Direct Google Calendar integration + finalized local-pickup booking.
 *
 * Uses Flock's existing first-party Google OAuth credentials
 * (`GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET`) with the
 * `calendar.events` scope and AES-256-GCM encrypted refresh tokens stored in
 * `google_calendar_connections` (revoked from anon/authenticated).
 *
 * When a seller has not connected Google Calendar OAuth yet, finalized pickups
 * still persist to `pickup_events` (immediately appearing in Flock's live ICS
 * calendar feed) and produce a 1-tap `calendar.google.com/calendar/render` URL.
 */

export function stripAptFromAddress(text: string): string {
  return text
    .replace(
      /(?:,\s*|\s+)(?:apartment|apt\.?|unit|suite|ste\.?|floor|fl\.?)\s*[#-]?\s*[a-z0-9-]+(?=\b|$)/gi,
      ""
    )
    .replace(/\s+#\s*[a-z0-9-]+\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.;!?])/g, "$1")
    .trim();
}

function gcalUtcStamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export function buildGoogleCalendarTemplateUrl(input: {
  title: string;
  description: string;
  location: string;
  start: Date;
  durationMinutes?: number;
}): string {
  const duration = Math.min(240, Math.max(10, Math.round(input.durationMinutes ?? 30)));
  const end = new Date(input.start.getTime() + duration * 60_000);
  const url = new URL("https://calendar.google.com/calendar/render");
  url.searchParams.set("action", "TEMPLATE");
  url.searchParams.set("text", input.title);
  url.searchParams.set("dates", `${gcalUtcStamp(input.start)}/${gcalUtcStamp(end)}`);
  url.searchParams.set("details", input.description);
  url.searchParams.set("location", stripAptFromAddress(input.location));
  return url.toString();
}

export async function saveGoogleCalendarConnection(input: {
  userId: string;
  email: string | null;
  refreshToken: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!tokenEncryptionReady()) {
    return { ok: false, error: "Token encryption key is not configured on this server." };
  }
  const now = new Date().toISOString();
  const admin = supabaseAdmin();
  const { error } = await admin.from("google_calendar_connections").upsert(
    {
      user_id: input.userId,
      email: input.email,
      calendar_id: "primary",
      refresh_token_enc: encryptToken(input.refreshToken),
      connected_at: now,
      last_error: null,
      updated_at: now,
    },
    { onConflict: "user_id" }
  );
  if (error) return { ok: false, error: error.message };
  return { ok: true };
}

export async function createGoogleCalendarEventForUser(input: {
  userId: string;
  title: string;
  description: string;
  location: string;
  start: Date;
  durationMinutes?: number;
}): Promise<
  | { ok: true; eventId: string; htmlLink: string | null; templateUrl: string }
  | { ok: false; connected: boolean; error: string; templateUrl: string }
> {
  const safeLocation = stripAptFromAddress(input.location);
  const duration = Math.min(240, Math.max(10, Math.round(input.durationMinutes ?? 30)));
  const end = new Date(input.start.getTime() + duration * 60_000);
  const templateUrl = buildGoogleCalendarTemplateUrl({
    title: input.title,
    description: input.description,
    location: safeLocation,
    start: input.start,
    durationMinutes: duration,
  });

  const clientId = (process.env.GOOGLE_OAUTH_CLIENT_ID ?? "").trim();
  const clientSecret = (process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? "").trim();
  if (!clientId || !clientSecret || !tokenEncryptionReady()) {
    return {
      ok: false,
      connected: false,
      error: "Google Calendar OAuth is not configured on this server.",
      templateUrl,
    };
  }

  const admin = supabaseAdmin();
  const { data: conn } = await admin
    .from("google_calendar_connections")
    .select("user_id, calendar_id, refresh_token_enc")
    .eq("user_id", input.userId)
    .maybeSingle();

  if (!conn?.refresh_token_enc) {
    return {
      ok: false,
      connected: false,
      error: "Google Calendar is not connected yet.",
      templateUrl,
    };
  }

  let refreshToken: string;
  try {
    refreshToken = decryptToken(conn.refresh_token_enc as string);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Could not decrypt calendar token.";
    return { ok: false, connected: true, error: msg, templateUrl };
  }

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }).toString(),
    signal: AbortSignal.timeout(12_000),
  }).catch(() => null);

  if (!tokenRes || !tokenRes.ok) {
    const detail = tokenRes ? (await tokenRes.text().catch(() => "")).slice(0, 220) : "network error";
    await admin
      .from("google_calendar_connections")
      .update({ last_error: `Token refresh failed: ${detail}`, updated_at: new Date().toISOString() })
      .eq("user_id", input.userId);
    return { ok: false, connected: true, error: `Google token refresh failed: ${detail}`, templateUrl };
  }

  const tokenData = (await tokenRes.json().catch(() => ({}))) as { access_token?: string };
  if (!tokenData.access_token) {
    return { ok: false, connected: true, error: "Google did not return an access token.", templateUrl };
  }

  const calendarId = encodeURIComponent((conn.calendar_id as string) || "primary");
  const eventRes = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenData.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        summary: input.title,
        location: safeLocation,
        description: input.description,
        start: { dateTime: input.start.toISOString() },
        end: { dateTime: end.toISOString() },
        reminders: {
          useDefault: false,
          overrides: [{ method: "popup", minutes: 30 }],
        },
      }),
      signal: AbortSignal.timeout(12_000),
    }
  ).catch(() => null);

  if (!eventRes || !eventRes.ok) {
    const detail = eventRes ? (await eventRes.text().catch(() => "")).slice(0, 240) : "network error";
    await admin
      .from("google_calendar_connections")
      .update({ last_error: `Calendar write failed: ${detail}`, updated_at: new Date().toISOString() })
      .eq("user_id", input.userId);
    return { ok: false, connected: true, error: `Google Calendar API error: ${detail}`, templateUrl };
  }

  const created = (await eventRes.json().catch(() => ({}))) as {
    id?: string;
    htmlLink?: string;
  };
  await admin
    .from("google_calendar_connections")
    .update({ last_error: null, updated_at: new Date().toISOString() })
    .eq("user_id", input.userId);

  return {
    ok: true,
    eventId: created.id ?? "",
    htmlLink: created.htmlLink ?? null,
    templateUrl,
  };
}

export type RecordPickupOutcome = {
  ok: true;
  pickupId: string;
  alreadyBooked: boolean;
  googleSynced: boolean;
  googleConnected: boolean;
  googleEventLink: string | null;
  googleError: string | null;
  templateUrl: string;
  scheduledAtIso: string;
  pickupAddress: string;
};

/**
 * Persist a finalized buyer pickup appointment to `pickup_events` (deduped) and
 * immediately book it on Google Calendar if connected.
 */
export async function recordFinalizedPickup(input: {
  userId: string;
  channel: Channel;
  buyerHandle: string;
  itemId?: string | null;
  itemTitle: string;
  messageId?: string | null;
  pickupAddress: string;
  scheduledAtIso: string;
  durationMinutes?: number;
  notes?: string | null;
}): Promise<RecordPickupOutcome | { ok: false; error: string }> {
  const parsedDate = new Date(input.scheduledAtIso);
  if (Number.isNaN(parsedDate.getTime())) {
    return { ok: false, error: "Could not parse pickup date/time." };
  }

  const safeAddress = stripAptFromAddress(input.pickupAddress || "2244 Jackson Ave") || "2244 Jackson Ave";
  const durationMinutes = Math.min(240, Math.max(10, Math.round(input.durationMinutes ?? 30)));
  const chLabel = CHANNEL_LABEL[input.channel] ?? input.channel;
  const eventTitle = `Pickup: ${input.itemTitle} (${input.buyerHandle})`;
  const eventDescription = [
    `Buyer: ${input.buyerHandle} on ${chLabel}`,
    `Item: ${input.itemTitle}`,
    `Location: ${safeAddress} (building entrance only)`,
    input.notes ? `Notes: ${input.notes}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const admin = supabaseAdmin();
  // Deduplicate if the same buyer & channel already has a confirmed pickup within 2 hours.
  const windowStart = new Date(parsedDate.getTime() - 2 * 60 * 60_000).toISOString();
  const windowEnd = new Date(parsedDate.getTime() + 2 * 60 * 60_000).toISOString();
  const { data: existing } = await admin
    .from("pickup_events")
    .select("id, google_event_id, google_event_link, scheduled_at, pickup_address")
    .eq("user_id", input.userId)
    .eq("channel", input.channel)
    .eq("buyer_handle", input.buyerHandle)
    .eq("status", "confirmed")
    .gte("scheduled_at", windowStart)
    .lte("scheduled_at", windowEnd)
    .limit(1)
    .maybeSingle();

  const templateUrl = buildGoogleCalendarTemplateUrl({
    title: eventTitle,
    description: eventDescription,
    location: safeAddress,
    start: parsedDate,
    durationMinutes,
  });

  if (existing?.id) {
    return {
      ok: true,
      pickupId: existing.id as string,
      alreadyBooked: true,
      googleSynced: Boolean(existing.google_event_id),
      googleConnected: Boolean(existing.google_event_id),
      googleEventLink: (existing.google_event_link as string | null) ?? null,
      googleError: null,
      templateUrl,
      scheduledAtIso: (existing.scheduled_at as string) || parsedDate.toISOString(),
      pickupAddress: (existing.pickup_address as string) || safeAddress,
    };
  }

  const gcal = await createGoogleCalendarEventForUser({
    userId: input.userId,
    title: eventTitle,
    description: eventDescription,
    location: safeAddress,
    start: parsedDate,
    durationMinutes,
  });

  const { data: inserted, error } = await admin
    .from("pickup_events")
    .insert({
      user_id: input.userId,
      item_id: input.itemId ?? null,
      message_id: input.messageId ?? null,
      channel: input.channel,
      buyer_handle: input.buyerHandle,
      item_title: input.itemTitle,
      pickup_address: safeAddress,
      scheduled_at: parsedDate.toISOString(),
      duration_minutes: durationMinutes,
      status: "confirmed",
      google_event_id: gcal.ok ? gcal.eventId || null : null,
      google_event_link: gcal.ok ? gcal.htmlLink : null,
      notes: input.notes ?? null,
    })
    .select("id")
    .single();

  if (error || !inserted?.id) {
    return { ok: false, error: error?.message ?? "Failed to save pickup event." };
  }

  return {
    ok: true,
    pickupId: inserted.id as string,
    alreadyBooked: false,
    googleSynced: gcal.ok,
    googleConnected: gcal.ok ? true : gcal.connected,
    googleEventLink: gcal.ok ? gcal.htmlLink : null,
    googleError: gcal.ok ? null : gcal.error,
    templateUrl,
    scheduledAtIso: parsedDate.toISOString(),
    pickupAddress: safeAddress,
  };
}

/**
 * Push any upcoming confirmed `pickup_events` that have not yet been written
 * to Google Calendar (for example, right after a seller connects Google Calendar).
 */
export async function syncUnsyncedPickupsForUser(userId: string): Promise<number> {
  const admin = supabaseAdmin();
  const recentCutoff = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
  const { data: pending } = await admin
    .from("pickup_events")
    .select("id, channel, buyer_handle, item_title, pickup_address, scheduled_at, duration_minutes, notes")
    .eq("user_id", userId)
    .eq("status", "confirmed")
    .is("google_event_id", null)
    .gte("scheduled_at", recentCutoff)
    .order("scheduled_at", { ascending: true })
    .limit(20);

  if (!pending?.length) return 0;

  let synced = 0;
  for (const row of pending) {
    const start = new Date(row.scheduled_at as string);
    if (Number.isNaN(start.getTime())) continue;
    const ch = row.channel as Channel;
    const chLabel = CHANNEL_LABEL[ch] ?? ch;
    const safeAddress = stripAptFromAddress((row.pickup_address as string) || "2244 Jackson Ave");
    const title = `Pickup: ${row.item_title} (${row.buyer_handle})`;
    const description = [
      `Buyer: ${row.buyer_handle} on ${chLabel}`,
      `Item: ${row.item_title}`,
      `Location: ${safeAddress} (building entrance only)`,
      row.notes ? `Notes: ${row.notes}` : null,
    ]
      .filter(Boolean)
      .join("\n");

    const gcal = await createGoogleCalendarEventForUser({
      userId,
      title,
      description,
      location: safeAddress,
      start,
      durationMinutes: Number(row.duration_minutes ?? 30) || 30,
    });
    if (gcal.ok) {
      await admin
        .from("pickup_events")
        .update({
          google_event_id: gcal.eventId || null,
          google_event_link: gcal.htmlLink ?? null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", row.id)
        .eq("user_id", userId);
      synced += 1;
    }
  }
  return synced;
}
