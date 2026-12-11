import { CHANNEL_LABEL, type Channel } from "./fees";
import type { VaultSessionStatus } from "./vault";

/**
 * Per-channel Marketplace Vault session health, proactive verification
 * scheduling, 1-tap re-auth alerts, and stale delist queue reminders.
 *
 * Pure and side-effect free so both the daily automation cron
 * (`app/api/cron/automation/route.ts`) and the dashboard (`components/SyncHealth.tsx`)
 * share identical thresholds, copy, and URL rules.
 */

export const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** Connected sessions older than 7 days get a proactive `verify_session` check. */
export const SESSION_STALE_DAYS = 7;

/** Interactive browser SSO waiting >= 30 minutes is treated as stuck / needs re-auth. */
export const AWAITING_BROWSER_STUCK_MINUTES = 30;

/** Do not re-probe the same channel with `verify_session` within 24 hours. */
export const SESSION_CHECK_COOLDOWN_HOURS = 24;

/** Cap proactive session checks per user per cron tick so we never thrash the cloud node. */
export const MAX_SESSION_CHECKS_PER_TICK = 2;

/** Do not re-alert a seller about the same broken channel within 12 hours. */
export const REAUTH_ALERT_COOLDOWN_HOURS = 12;

/** Remind sellers about open delist tasks still un-resolved after 6 hours (BACKLOG.md). */
export const STALE_DELIST_THRESHOLD_HOURS = 6;

export const DEFAULT_APP_URL = "https://www.sellonflock.com";
export const VAULT_REAUTH_PATH = "/vault";
export const NODE_LAUNCH_PATH = "/api/nodes/launch";

export type VaultSessionRow = {
  channel: Channel;
  session_status: VaultSessionStatus;
  last_login_at: string | null;
  last_error: string | null;
  updated_at: string;
};

export type SessionHealthState = "healthy" | "stale" | "needs_reauth";

export type SessionAlert = {
  channel: Channel;
  label: string;
  state: SessionHealthState;
  sessionStatus: VaultSessionStatus;
  reason: string;
  lastLoginAt: string | null;
  lastError: string | null;
  updatedAt: string;
  /** 1-tap Vault path focused on this channel (`/vault?connect=<channel>`). */
  vaultUrl: string;
  /** 1-tap cloud browser launch redirect (`/api/nodes/launch`). */
  launchUrl: string;
};

export type RecentSignInTaskRow = {
  channel: Channel | string | null;
  status: string;
  requested_at: string;
  finished_at?: string | null;
  payload?: { mode?: string; source?: string } | null;
};

export type PickSessionCheckInput = {
  sessions: readonly SessionAlert[];
  recentSignInTasks: readonly RecentSignInTaskRow[];
  now?: Date;
  cooldownHours?: number;
  maxPerTick?: number;
};

export type ReauthAlertPayload = {
  channel: Channel;
  /** Relative 1-tap URL for Web Push navigation. */
  url: string;
  /** Full absolute 1-tap URL included in SMS copy. */
  smsUrl: string;
  /** Deterministic Web Push tag (`reauth-<channel>`). */
  tag: string;
  push: {
    title: string;
    body: string;
    url: string;
    tag: string;
  };
  smsBody: string;
};

export type OutboundAlertLog = {
  body: string | null;
  created_at: string;
};

export type OpenDelistTaskRow = {
  id: string;
  item_id: string;
  listing_id: string;
  channel: Channel;
  created_at: string;
  item_title: string | null;
  sold_on: Channel;
  url: string | null;
};

export type StaleDelistGroup = {
  itemId: string;
  itemTitle: string;
  soldOn: Channel;
  soldOnLabel: string;
  oldestCreatedAt: string;
  hoursOpen: number;
  channels: Channel[];
  channelLabels: string[];
  tasks: OpenDelistTaskRow[];
};

export type StaleDelistReminder = {
  /** Deterministic per-UTC-day tag (`stale-delist-YYYY-MM-DD`). */
  tag: string;
  totalListings: number;
  itemCount: number;
  groups: StaleDelistGroup[];
  push: {
    title: string;
    body: string;
    url: string;
    tag: string;
  };
  smsBody: string;
};

function resolveNowMs(now?: Date): number {
  const ms = now instanceof Date ? now.getTime() : Date.now();
  return Number.isFinite(ms) ? ms : Date.now();
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeError(raw: string | null | undefined, maxLen = 120): string | null {
  const cleaned = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function normalizeSiteUrl(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return DEFAULT_APP_URL;
  return trimmed.replace(/\/+$/, "");
}

function formatDuration(ageMs: number): string {
  const minutes = Math.max(0, Math.round(ageMs / MINUTE_MS));
  if (minutes < 2) return "just now";
  if (minutes < 60) return `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

function formatShortHours(hours: number): string {
  const whole = Math.max(0, Math.floor(hours));
  if (whole < 48) return `${whole}h`;
  return `${Math.floor(whole / 24)}d`;
}

function formatChannelAmpersand(labels: readonly string[]): string {
  if (labels.length === 0) return "";
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} & ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")} & ${labels[labels.length - 1]}`;
}

/** Return `YYYY-MM-DD` in UTC for deterministic daily notification tags. */
export function utcDateKey(now: Date = new Date()): string {
  const safe = new Date(resolveNowMs(now));
  return safe.toISOString().slice(0, 10);
}

/**
 * Evaluate each saved Vault channel into:
 *   - `needs_reauth`: `needs_2fa`, `failed`, or `awaiting_browser` stuck >= 30 min
 *   - `stale`: `connected` with `last_login_at` missing or >= 7 days old
 *   - `healthy`: everything else (fresh `connected`, in-flight `signing_in`,
 *     fresh `awaiting_browser`, or `saved`)
 *
 * Sorted most-urgent first (`needs_reauth` -> `stale` -> `healthy`), oldest first
 * within each state.
 */
export function assessVaultSessions(
  rows: readonly VaultSessionRow[],
  now: Date = new Date()
): SessionAlert[] {
  const nowMs = resolveNowMs(now);
  const staleMs = SESSION_STALE_DAYS * DAY_MS;
  const stuckMs = AWAITING_BROWSER_STUCK_MINUTES * MINUTE_MS;

  const evaluated = rows.map((row): SessionAlert => {
    const label = CHANNEL_LABEL[row.channel] ?? row.channel;
    const errText = normalizeError(row.last_error);
    const vaultUrl = `${VAULT_REAUTH_PATH}?connect=${encodeURIComponent(row.channel)}`;
    const launchUrl = NODE_LAUNCH_PATH;

    if (row.session_status === "needs_2fa") {
      return {
        channel: row.channel,
        label,
        state: "needs_reauth",
        sessionStatus: row.session_status,
        reason: errText
          ? `${label} needs a verification code (${errText}).`
          : `${label} is waiting for a 2FA verification code.`,
        lastLoginAt: row.last_login_at,
        lastError: row.last_error,
        updatedAt: row.updated_at,
        vaultUrl,
        launchUrl,
      };
    }

    if (row.session_status === "failed") {
      return {
        channel: row.channel,
        label,
        state: "needs_reauth",
        sessionStatus: row.session_status,
        reason: errText
          ? `${label} sign-in failed: ${errText}`
          : `${label} session expired or sign-in failed.`,
        lastLoginAt: row.last_login_at,
        lastError: row.last_error,
        updatedAt: row.updated_at,
        vaultUrl,
        launchUrl,
      };
    }

    if (row.session_status === "awaiting_browser") {
      const updatedMs = parseIsoMs(row.updated_at);
      const ageMs = updatedMs === null ? stuckMs : Math.max(0, nowMs - updatedMs);
      if (updatedMs === null || ageMs >= stuckMs) {
        return {
          channel: row.channel,
          label,
          state: "needs_reauth",
          sessionStatus: row.session_status,
          reason: errText
            ? `${label} needs re-sign-in (${errText}).`
            : updatedMs === null
              ? `${label} browser sign-in is incomplete — open your cloud browser to finish.`
              : `${label} browser sign-in has been waiting for ${formatDuration(ageMs)} — finish signing in to keep syncing.`,
          lastLoginAt: row.last_login_at,
          lastError: row.last_error,
          updatedAt: row.updated_at,
          vaultUrl,
          launchUrl,
        };
      }
      return {
        channel: row.channel,
        label,
        state: "healthy",
        sessionStatus: row.session_status,
        reason: `Waiting for browser sign-in to finish on ${label}.`,
        lastLoginAt: row.last_login_at,
        lastError: row.last_error,
        updatedAt: row.updated_at,
        vaultUrl,
        launchUrl,
      };
    }

    if (row.session_status === "connected") {
      const loginMs = parseIsoMs(row.last_login_at);
      if (loginMs === null) {
        return {
          channel: row.channel,
          label,
          state: "stale",
          sessionStatus: row.session_status,
          reason: `${label} has no recent session verification — due for a quick check.`,
          lastLoginAt: row.last_login_at,
          lastError: row.last_error,
          updatedAt: row.updated_at,
          vaultUrl,
          launchUrl,
        };
      }

      const ageMs = Math.max(0, nowMs - loginMs);
      if (ageMs >= staleMs) {
        return {
          channel: row.channel,
          label,
          state: "stale",
          sessionStatus: row.session_status,
          reason: `${label} session was last verified ${formatDuration(ageMs)} ago — due for a proactive check.`,
          lastLoginAt: row.last_login_at,
          lastError: row.last_error,
          updatedAt: row.updated_at,
          vaultUrl,
          launchUrl,
        };
      }

      return {
        channel: row.channel,
        label,
        state: "healthy",
        sessionStatus: row.session_status,
        reason: `${label} session verified ${formatDuration(ageMs)} ago.`,
        lastLoginAt: row.last_login_at,
        lastError: row.last_error,
        updatedAt: row.updated_at,
        vaultUrl,
        launchUrl,
      };
    }

    if (row.session_status === "signing_in") {
      return {
        channel: row.channel,
        label,
        state: "healthy",
        sessionStatus: row.session_status,
        reason: `${label} is currently verifying its session.`,
        lastLoginAt: row.last_login_at,
        lastError: row.last_error,
        updatedAt: row.updated_at,
        vaultUrl,
        launchUrl,
      };
    }

    return {
      channel: row.channel,
      label,
      state: "healthy",
      sessionStatus: row.session_status,
      reason: `${label} login is saved in Vault.`,
      lastLoginAt: row.last_login_at,
      lastError: row.last_error,
      updatedAt: row.updated_at,
      vaultUrl,
      launchUrl,
    };
  });

  const order: Record<SessionHealthState, number> = {
    needs_reauth: 0,
    stale: 1,
    healthy: 2,
  };

  return evaluated.sort((a, b) => {
    const stateDiff = order[a.state] - order[b.state];
    if (stateDiff !== 0) return stateDiff;

    const aAnchor =
      a.state === "stale" ? parseIsoMs(a.lastLoginAt) ?? -1 : parseIsoMs(a.updatedAt) ?? -1;
    const bAnchor =
      b.state === "stale" ? parseIsoMs(b.lastLoginAt) ?? -1 : parseIsoMs(b.updatedAt) ?? -1;
    if (aAnchor !== bAnchor) return aAnchor - bAnchor;

    return a.channel.localeCompare(b.channel);
  });
}

/** Filter assessed Vault sessions down to only the channels needing human re-auth. */
export function filterReauthAlerts(sessions: readonly SessionAlert[]): SessionAlert[] {
  return sessions.filter((s) => s.state === "needs_reauth");
}

/**
 * Pick stale connected channels due for a proactive `sign_in` (`mode: 'verify_session'`)
 * probe, excluding:
 *   - channels that already have an open (`queued` / `running`) `sign_in` task
 *     (protecting `node_tasks_one_open_signin_per_channel`), and
 *   - channels checked within the last `cooldownHours` (default 24h).
 *
 * Sorted stalest-first and capped at `maxPerTick` (default 2) per user per tick.
 */
export function pickChannelsDueForSessionCheck(input: PickSessionCheckInput): Channel[] {
  const {
    sessions,
    recentSignInTasks,
    now = new Date(),
    cooldownHours = SESSION_CHECK_COOLDOWN_HOURS,
    maxPerTick = MAX_SESSION_CHECKS_PER_TICK,
  } = input;

  if (!Number.isFinite(maxPerTick) || maxPerTick <= 0) return [];

  const nowMs = resolveNowMs(now);
  const cooldownMs =
    Number.isFinite(cooldownHours) && cooldownHours > 0 ? cooldownHours * HOUR_MS : 0;

  const blockedChannels = new Set<string>();

  for (const task of recentSignInTasks) {
    if (!task.channel) continue;

    // Never enqueue alongside an open sign_in task (DB unique index).
    if (task.status === "queued" || task.status === "running") {
      blockedChannels.add(task.channel);
      continue;
    }

    if (task.status === "cancelled" || cooldownMs <= 0) continue;

    const reqMs = parseIsoMs(task.requested_at);
    const finMs = parseIsoMs(task.finished_at);
    const latestMs =
      reqMs !== null && finMs !== null ? Math.max(reqMs, finMs) : (finMs ?? reqMs);

    if (latestMs !== null && nowMs - latestMs < cooldownMs) {
      blockedChannels.add(task.channel);
    }
  }

  const candidates = sessions
    .filter((s) => s.state === "stale" && !blockedChannels.has(s.channel))
    .sort((a, b) => {
      const aMs = parseIsoMs(a.lastLoginAt) ?? -1;
      const bMs = parseIsoMs(b.lastLoginAt) ?? -1;
      if (aMs !== bMs) return aMs - bMs;
      return a.channel.localeCompare(b.channel);
    });

  const picked: Channel[] = [];
  const seen = new Set<Channel>();
  const cap = Math.floor(maxPerTick);

  for (const candidate of candidates) {
    if (seen.has(candidate.channel)) continue;
    seen.add(candidate.channel);
    picked.push(candidate.channel);
    if (picked.length >= cap) break;
  }

  return picked;
}

/**
 * Cooldown check for 1-tap re-auth alerts: returns true only when we have not
 * already alerted the seller within `cooldownHours` (default 12h).
 */
export function shouldNotifyReauth(
  lastAlertedAt: string | null | undefined,
  now: Date = new Date(),
  cooldownHours: number = REAUTH_ALERT_COOLDOWN_HOURS
): boolean {
  if (!lastAlertedAt) return true;
  const lastMs = parseIsoMs(lastAlertedAt);
  if (lastMs === null) return true;
  if (!Number.isFinite(cooldownHours) || cooldownHours <= 0) return true;
  const nowMs = resolveNowMs(now);
  return nowMs - lastMs >= cooldownHours * HOUR_MS;
}

/**
 * Build concise, actionable Web Push + SMS copy for a channel needing re-auth,
 * wired to the verified `/vault?connect=<channel>` and `/api/nodes/launch` routes.
 */
export function buildReauthAlert(
  alert: SessionAlert,
  options: { hasReadyNode?: boolean; appUrl?: string } = {}
): ReauthAlertPayload {
  const siteUrl = normalizeSiteUrl(options.appUrl);
  const hasReadyNode = Boolean(options.hasReadyNode);
  const tag = `reauth-${alert.channel}`;
  const vaultFullUrl = `${siteUrl}${alert.vaultUrl}`;
  const launchFullUrl = `${siteUrl}${NODE_LAUNCH_PATH}`;

  // For 2FA code entry, Vault lets the seller enter the code directly; for
  // browser SSO or expired sessions on a ready node, `/api/nodes/launch` opens
  // their persistent cloud browser with a signed ticket in one tap.
  const url =
    alert.sessionStatus === "needs_2fa"
      ? alert.vaultUrl
      : hasReadyNode
        ? NODE_LAUNCH_PATH
        : alert.vaultUrl;
  const smsUrl = url === NODE_LAUNCH_PATH ? launchFullUrl : vaultFullUrl;

  if (alert.sessionStatus === "needs_2fa") {
    return {
      channel: alert.channel,
      url,
      smsUrl,
      tag,
      push: {
        title: `${alert.label} needs a 2FA code`,
        body: `Tap to enter the verification code so ${alert.label} stays signed in and keeps syncing.`,
        url,
        tag,
      },
      smsBody: `${alert.label} needs a verification code to stay signed in. Reply with the code or tap to re-sign in: ${vaultFullUrl}`,
    };
  }

  if (alert.sessionStatus === "awaiting_browser") {
    return {
      channel: alert.channel,
      url,
      smsUrl,
      tag,
      push: {
        title: `Finish signing in to ${alert.label}`,
        body: `Your ${alert.label} browser session needs a quick sign-in so Flock can keep syncing.`,
        url,
        tag,
      },
      smsBody: `Finish signing in to ${alert.label} so Flock keeps syncing. 1-tap re-sign in: ${smsUrl}`,
    };
  }

  const errHint = normalizeError(alert.lastError, 90);
  return {
    channel: alert.channel,
    url,
    smsUrl,
    tag,
    push: {
      title: `${alert.label} session needs re-sign in`,
      body: errHint
        ? `${errHint} — tap to re-sign in so offers, messages, and sales keep syncing.`
        : `Your ${alert.label} session expired — tap to re-sign in so offers, messages, and sales keep syncing.`,
      url,
      tag,
    },
    smsBody: `${alert.label} session expired and stopped syncing. 1-tap re-sign in: ${smsUrl}`,
  };
}

/**
 * Inspect recent outbound SMS logs to find the most recent re-auth alert sent
 * for `channel`, used to enforce the 12-hour re-alert cooldown across cron ticks.
 */
export function findLastReauthAlertAt(
  outboundLogs: readonly OutboundAlertLog[],
  channel: Channel
): string | null {
  const labelLower = (CHANNEL_LABEL[channel] ?? channel).toLowerCase();
  const connectMarker = `/vault?connect=${channel.toLowerCase()}`;
  let latestMs: number | null = null;
  let latestIso: string | null = null;

  for (const log of outboundLogs) {
    const body = (log.body ?? "").trim();
    if (!body) continue;
    const bodyLower = body.toLowerCase();

    const exactConnectMatch = new RegExp(
      `${connectMarker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[^a-z0-9_-]|$)`
    ).test(bodyLower);

    const mentionsChannelAndReauth =
      bodyLower.includes(labelLower) &&
      (bodyLower.includes("re-sign in") ||
        bodyLower.includes("signing in") ||
        bodyLower.includes("stay signed in") ||
        bodyLower.includes("/api/nodes/launch") ||
        bodyLower.includes("/vault"));

    if (!exactConnectMatch && !mentionsChannelAndReauth) continue;

    const tsMs = parseIsoMs(log.created_at);
    if (tsMs === null) continue;
    if (latestMs === null || tsMs > latestMs) {
      latestMs = tsMs;
      latestIso = log.created_at;
    }
  }

  return latestIso;
}

/**
 * Group open `delist_tasks` older than `thresholdHours` (default 6h) by `item_id`.
 * Tasks younger than the threshold or with unreadable timestamps are ignored.
 * Sorted oldest-first so the highest double-sell risk leads the reminder.
 */
export function findStaleDelistGroups(
  rows: readonly OpenDelistTaskRow[],
  now: Date = new Date(),
  thresholdHours: number = STALE_DELIST_THRESHOLD_HOURS
): StaleDelistGroup[] {
  if (!Number.isFinite(thresholdHours) || thresholdHours <= 0) return [];

  const nowMs = resolveNowMs(now);
  const thresholdMs = thresholdHours * HOUR_MS;

  const grouped = new Map<
    string,
    {
      itemId: string;
      itemTitle: string;
      soldOn: Channel;
      oldestMs: number;
      oldestCreatedAt: string;
      channels: Channel[];
      tasks: OpenDelistTaskRow[];
    }
  >();

  for (const row of rows) {
    const createdMs = parseIsoMs(row.created_at);
    if (createdMs === null) continue;
    if (nowMs - createdMs < thresholdMs) continue;

    const existing = grouped.get(row.item_id);
    const cleanedTitle = (row.item_title ?? "").trim();

    if (!existing) {
      grouped.set(row.item_id, {
        itemId: row.item_id,
        itemTitle: cleanedTitle || "Untitled item",
        soldOn: row.sold_on,
        oldestMs: createdMs,
        oldestCreatedAt: row.created_at,
        channels: [row.channel],
        tasks: [row],
      });
    } else {
      if (existing.itemTitle === "Untitled item" && cleanedTitle) {
        existing.itemTitle = cleanedTitle;
      }
      if (createdMs < existing.oldestMs) {
        existing.oldestMs = createdMs;
        existing.oldestCreatedAt = row.created_at;
        existing.soldOn = row.sold_on;
      }
      if (!existing.channels.includes(row.channel)) {
        existing.channels.push(row.channel);
      }
      existing.tasks.push(row);
    }
  }

  return [...grouped.values()]
    .sort((a, b) => {
      if (a.oldestMs !== b.oldestMs) return a.oldestMs - b.oldestMs;
      return a.itemId.localeCompare(b.itemId);
    })
    .map((entry) => ({
      itemId: entry.itemId,
      itemTitle: entry.itemTitle,
      soldOn: entry.soldOn,
      soldOnLabel: CHANNEL_LABEL[entry.soldOn] ?? entry.soldOn,
      oldestCreatedAt: entry.oldestCreatedAt,
      hoursOpen: Math.max(0, Math.floor((nowMs - entry.oldestMs) / HOUR_MS)),
      channels: entry.channels,
      channelLabels: entry.channels.map((ch) => CHANNEL_LABEL[ch] ?? ch),
      tasks: entry.tasks,
    }));
}

/**
 * Build a single crisp per-seller reminder (Web Push + SMS) for all stale open
 * delist groups, with deterministic daily tag `stale-delist-<YYYY-MM-DD>`.
 */
export function buildStaleDelistReminder(
  groups: readonly StaleDelistGroup[],
  now: Date = new Date(),
  options: { appUrl?: string } = {}
): StaleDelistReminder | null {
  if (groups.length === 0) return null;

  const siteUrl = normalizeSiteUrl(options.appUrl);
  const tag = `stale-delist-${utcDateKey(now)}`;
  const totalListings = groups.reduce((sum, g) => sum + g.tasks.length, 0);

  if (groups.length === 1) {
    const g = groups[0];
    const channelsText = formatChannelAmpersand(g.channelLabels);
    const plural = g.channelLabels.length > 1;
    const summary = `Sold ${formatShortHours(g.hoursOpen)} ago: ${g.itemTitle} is still live on ${channelsText} — take ${plural ? "them" : "it"} down so it doesn't double-sell.`;

    return {
      tag,
      totalListings,
      itemCount: 1,
      groups: [...groups],
      push: {
        title: plural
          ? `${g.channelLabels.length} listings still live for a sold item`
          : `Still live on ${g.channelLabels[0]}`,
        body: summary,
        url: "/",
        tag,
      },
      smsBody: `${summary} Review your delist queue: ${siteUrl}/`,
    };
  }

  const first = groups[0];
  const more = groups.length - 1;
  const firstChannels = formatChannelAmpersand(first.channelLabels);
  const summary = `Sold ${formatShortHours(first.hoursOpen)} ago: ${first.itemTitle} is still live on ${firstChannels} (+ ${more} more sold ${more === 1 ? "item" : "items"}, ${totalListings} listings total) — take them down so they don't double-sell.`;

  return {
    tag,
    totalListings,
    itemCount: groups.length,
    groups: [...groups],
    push: {
      title: `${totalListings} sold listings still live`,
      body: summary,
      url: "/",
      tag,
    },
    smsBody: `${summary} Review your delist queue: ${siteUrl}/`,
  };
}

/** True when an outbound stale-delist SMS reminder was already sent today (UTC). */
export function hasSentStaleDelistAlertToday(
  outboundLogs: readonly OutboundAlertLog[],
  now: Date = new Date()
): boolean {
  const today = utcDateKey(now);
  for (const log of outboundLogs) {
    const bodyLower = (log.body ?? "").toLowerCase();
    if (!bodyLower.includes("double-sell") && !bodyLower.includes("delist queue")) continue;
    const tsMs = parseIsoMs(log.created_at);
    if (tsMs === null) continue;
    if (new Date(tsMs).toISOString().slice(0, 10) === today) {
      return true;
    }
  }
  return false;
}
