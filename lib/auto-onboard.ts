import { CHANNEL_LABEL, CHANNELS, type Channel } from "./fees";
import { sanitizeHandle } from "./identity";
import { VAULT_CHANNELS, formatMarketplaceNames } from "./vault";

/**
 * Pure, client-safe helpers for 1-click / conversational "yes" marketplace
 * account auto-provisioning and bulk assisted account creation.
 */

export const DEFAULT_AUTO_ONBOARD_CHANNELS: Channel[] = [
  "depop",
  "poshmark",
  "ebay",
  "mercari",
];

export type ExistingVaultChannelState = {
  channel: Channel;
  session_status: string;
};

export type ChannelCreationPlan = {
  toCreate: Channel[];
  alreadyConnected: Channel[];
  unsupported: string[];
};

/**
 * Filter requested channels into those that need new assisted account creation
 * versus those already connected in Vault.
 *
 * Never clobbers an already-`connected` Vault login. When `requested` is empty,
 * falls back to `fallbackChannels` (or `DEFAULT_AUTO_ONBOARD_CHANNELS`).
 */
export function filterChannelsForAccountCreation(
  requested: readonly string[] | null | undefined,
  existingVault: readonly ExistingVaultChannelState[],
  fallbackChannels?: readonly Channel[]
): ChannelCreationPlan {
  const unsupported: string[] = [];
  const deduped: Channel[] = [];
  const seen = new Set<string>();

  const rawList =
    requested && requested.length > 0
      ? requested
      : fallbackChannels && fallbackChannels.length > 0
        ? fallbackChannels
        : DEFAULT_AUTO_ONBOARD_CHANNELS;

  for (const item of rawList) {
    const clean = String(item ?? "").trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    if (
      CHANNELS.includes(clean as Channel) &&
      VAULT_CHANNELS.includes(clean as Channel)
    ) {
      deduped.push(clean as Channel);
    } else {
      unsupported.push(clean);
    }
  }

  // Canonical Vault order keeps UI & SMS summaries consistent.
  const ordered = VAULT_CHANNELS.filter((ch) => deduped.includes(ch));

  const connectedSet = new Set(
    existingVault
      .filter((v) => v.session_status === "connected")
      .map((v) => v.channel)
  );

  const toCreate: Channel[] = [];
  const alreadyConnected: Channel[] = [];
  for (const ch of ordered) {
    if (connectedSet.has(ch)) {
      alreadyConnected.push(ch);
    } else {
      toCreate.push(ch);
    }
  }

  return { toCreate, alreadyConnected, unsupported };
}

/**
 * Derive a clean handle seed from explicit hint, display name, or email address.
 */
export function deriveHandleSeed(input: {
  handleHint?: string | null;
  displayName?: string | null;
  email?: string | null;
}): string {
  const candidates = [input.handleHint, input.displayName, input.email];
  for (const candidate of candidates) {
    const trimmed = (candidate ?? "").trim();
    if (!trimmed) continue;
    // Skip synthetic placeholder addresses or phone numbers as display names.
    if (/^\+?\d[\d\s()-]{6,}$/.test(trimmed)) continue;
    if (/^sms-.*@flock\.local$/i.test(trimmed)) continue;
    return sanitizeHandle(trimmed);
  }
  return "seller";
}

export type AutoOnboardQueuedAccount = {
  channel: Channel;
  aliasEmail: string;
};

/**
 * Build a concise, honest iMessage reply after bulk auto-provisioning accounts.
 * Never claims CAPTCHAs are bypassed and invites an immediate garment photo.
 */
export function buildAutoOnboardSmsSummary(input: {
  handle: string;
  aliasDomain: string;
  queued: readonly AutoOnboardQueuedAccount[];
  alreadyConnected: readonly Channel[];
  hasReadyNode: boolean;
  spinningUpNode?: boolean;
  identityUrl?: string | null;
}): string {
  const lines: string[] = [];

  if (input.queued.length > 0) {
    const names = formatMarketplaceNames(input.queued.map((q) => q.channel));
    const nodeNote = input.hasReadyNode
      ? "your cloud browser is filling out signup now"
      : input.spinningUpNode
        ? "I'm spinning up your private cloud browser and starting signup right after"
        : "they're queued for your cloud browser";
    lines.push(
      `Done — set up your Flock seller emails under ${input.handle}.*@${input.aliasDomain} and queued account creation for ${names} (${nodeNote}).`
    );
    lines.push(
      "You can text me a photo of anything you want to sell right now — I'll prep the listing and publish it as soon as your accounts finish. If a site asks for a CAPTCHA or phone code, I'll text you a quick link or grab the code from you here."
    );
  } else if (input.alreadyConnected.length > 0) {
    const names = formatMarketplaceNames([...input.alreadyConnected]);
    lines.push(
      `You're already connected on ${names} — text me a photo of anything you want to sell and I'll draft it right away.`
    );
  } else {
    lines.push(
      "Tell me which marketplaces you want to sell on (like Depop, Poshmark, eBay, or Mercari) and I'll set them up for you."
    );
  }

  if (input.alreadyConnected.length > 0 && input.queued.length > 0) {
    const kept = input.alreadyConnected.map((c) => CHANNEL_LABEL[c]).join(", ");
    lines.push(`Kept your existing ${kept} connection untouched.`);
  }

  if (input.identityUrl && input.queued.length > 0) {
    lines.push(input.identityUrl);
  }

  return lines.join("\n\n");
}
