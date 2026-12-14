"use server";

import { randomBytes } from "node:crypto";
import { revalidatePath } from "next/cache";
import { CHANNEL_LABEL, CHANNELS, type Channel } from "@/lib/fees";
import {
  buildMarketplaceAliasEmail,
  defaultAliasDomain,
  generateStrongPassword,
  isValidHandle,
  normalizeEmailAddress,
  sanitizeHandle,
  type AliasEmailEventKind,
  type MarketplaceAliasStatus,
} from "@/lib/identity";
import { autoCreateMarketplaceAccountsForUser } from "@/lib/auto-onboard-server";
import type { AutoOnboardQueuedAccount } from "@/lib/auto-onboard";
import { ensureCloudNodeForUser } from "@/lib/nodes-server";
import { encryptToken, tokenEncryptionReady } from "@/lib/secrets";
import { resolveHouseUserId } from "@/lib/house";
import { supabaseAdmin, supabaseServer } from "@/lib/supabase/server";
import {
  maskLoginIdentifier,
  VAULT_CHANNELS,
  type VaultAuthMethod,
  type VaultSessionStatus,
} from "@/lib/vault";

/**
 * Seller Identities, Per-Marketplace Managed Alias Emails, and 1-Click
 * Assisted Account Creation server actions.
 *
 * Security boundary:
 *   - Generated passwords exist briefly in server memory, are immediately
 *     encrypted with AES-256-GCM (`encryptToken`) under `CHANNEL_TOKEN_KEY`,
 *     and stored solely in `vault_credentials.password_enc` (revoked from
 *     `authenticated` and `anon`). Plaintext passwords are never returned to
 *     client components or logged.
 *   - Assisted account creation queues a `create_account` node task that fills
 *     legitimate seller details inside the seller's own cloud Chromium and
 *     pauses cleanly for human CAPTCHA, phone OTP, or payout checks.
 */

export type SellerIdentityView = {
  userId: string;
  handle: string;
  displayName: string | null;
  bio: string | null;
  forwardEmail: string | null;
  aliasDomain: string;
  shipFromZip: string | null;
  autoForwardMail: boolean;
  createdAt: string;
  updatedAt: string;
};

export type MarketplaceAliasView = {
  id: string;
  channel: Channel;
  aliasEmail: string;
  status: MarketplaceAliasStatus;
  forwardEnabled: boolean;
  autoExtractCodes: boolean;
  lastEmailAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

export type IdentityVaultStatusView = {
  id: string;
  channel: Channel;
  authMethod: VaultAuthMethod;
  loginIdentifier: string;
  maskedLogin: string;
  hasTotp: boolean;
  sessionStatus: VaultSessionStatus;
  lastLoginAt: string | null;
  lastError: string | null;
  updatedAt: string;
};

export type AliasInboxMessageView = {
  id: string;
  channel: Channel;
  aliasEmail: string;
  fromAddress: string;
  subject: string;
  snippet: string | null;
  extractedCode: string | null;
  eventKind: AliasEmailEventKind;
  readAt: string | null;
  receivedAt: string;
};

export type SellerIdentityWorkspace = {
  signedIn: boolean;
  userEmail: string | null;
  profileName: string | null;
  defaultDomain: string;
  identity: SellerIdentityView | null;
  aliases: MarketplaceAliasView[];
  vault: IdentityVaultStatusView[];
  messages: AliasInboxMessageView[];
  hasReadyNode: boolean;
  nodeUrl: string | null;
};

type ActionErr = { ok: false; error: string };
const fail = (error: string): ActionErr => ({ ok: false, error });

type IdentityRow = {
  user_id: string;
  handle: string;
  display_name: string | null;
  bio: string | null;
  forward_email: string | null;
  alias_domain: string;
  ship_from_zip: string | null;
  auto_forward_mail: boolean;
  created_at: string;
  updated_at: string;
};

type AliasRow = {
  id: string;
  user_id: string;
  channel: Channel;
  alias_email: string;
  status: MarketplaceAliasStatus;
  forward_enabled: boolean;
  auto_extract_codes: boolean;
  last_email_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

type MessageRow = {
  id: string;
  channel: Channel;
  alias_email: string;
  from_address: string;
  subject: string;
  snippet: string | null;
  extracted_code: string | null;
  event_kind: AliasEmailEventKind;
  read_at: string | null;
  received_at: string;
};

function mapIdentity(row: IdentityRow): SellerIdentityView {
  return {
    userId: row.user_id,
    handle: row.handle,
    displayName: row.display_name ?? null,
    bio: row.bio ?? null,
    forwardEmail: row.forward_email ?? null,
    aliasDomain: row.alias_domain || defaultAliasDomain(),
    shipFromZip: row.ship_from_zip ?? null,
    autoForwardMail: Boolean(row.auto_forward_mail),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAlias(row: AliasRow): MarketplaceAliasView {
  return {
    id: row.id,
    channel: row.channel,
    aliasEmail: row.alias_email,
    status: row.status,
    forwardEnabled: Boolean(row.forward_enabled),
    autoExtractCodes: Boolean(row.auto_extract_codes),
    lastEmailAt: row.last_email_at ?? null,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMessage(row: MessageRow): AliasInboxMessageView {
  return {
    id: row.id,
    channel: row.channel,
    aliasEmail: row.alias_email,
    fromAddress: row.from_address,
    subject: row.subject,
    snippet: row.snippet ?? null,
    extractedCode: row.extracted_code ?? null,
    eventKind: row.event_kind,
    readAt: row.read_at ?? null,
    receivedAt: row.received_at,
  };
}

async function currentAuthedUser() {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return { supabase, user };
}

function isSupportedChannel(raw: string): raw is Channel {
  return CHANNELS.includes(raw as Channel) && VAULT_CHANNELS.includes(raw as Channel);
}

/** Find an unused handle derived from `base` (checks globally under service_role). */
async function resolveUniqueHandle(userId: string, baseRaw: string): Promise<string> {
  const admin = supabaseAdmin();
  const base = sanitizeHandle(baseRaw);

  const candidates = [base];
  for (let i = 2; i <= 6; i++) {
    const suffix = String(i);
    candidates.push(`${base.slice(0, 24 - suffix.length)}${suffix}`);
  }

  for (const candidate of candidates) {
    const { data } = await admin
      .from("seller_identities")
      .select("user_id")
      .eq("handle", candidate)
      .maybeSingle();
    if (!data || data.user_id === userId) return candidate;
  }

  // Fallback with 4 random hex characters if common names are taken.
  for (let attempt = 0; attempt < 6; attempt++) {
    const suffix = randomBytes(2).toString("hex");
    const candidate = `${base.slice(0, 20)}${suffix}`;
    const { data } = await admin
      .from("seller_identities")
      .select("user_id")
      .eq("handle", candidate)
      .maybeSingle();
    if (!data || data.user_id === userId) return candidate;
  }

  return `seller${randomBytes(3).toString("hex")}`;
}

/** Ensure the signed-in user has a `seller_identities` row, auto-creating one if absent. */
async function ensureSellerIdentity(user: {
  id: string;
  email?: string | null;
}): Promise<{ ok: true; identity: SellerIdentityView } | ActionErr> {
  const supabase = await supabaseServer();
  const { data: existing } = await supabase
    .from("seller_identities")
    .select(
      "user_id, handle, display_name, bio, forward_email, alias_domain, ship_from_zip, auto_forward_mail, created_at, updated_at"
    )
    .eq("user_id", user.id)
    .maybeSingle();

  if (existing) {
    return { ok: true, identity: mapIdentity(existing as unknown as IdentityRow) };
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("display_name, email")
    .eq("id", user.id)
    .maybeSingle();

  const fallbackEmail = (user.email ?? (profile?.email as string | null) ?? null)?.trim() || null;
  const fallbackName =
    ((profile?.display_name as string | null) ?? "").trim() ||
    (fallbackEmail ? fallbackEmail.split("@")[0] : null);
  const seed = fallbackEmail || fallbackName || "seller";
  const handle = await resolveUniqueHandle(user.id, seed);
  const domain = defaultAliasDomain();
  const now = new Date().toISOString();

  const { data: created, error } = await supabase
    .from("seller_identities")
    .insert({
      user_id: user.id,
      handle,
      display_name: fallbackName,
      forward_email: fallbackEmail,
      alias_domain: domain,
      auto_forward_mail: true,
      updated_at: now,
    })
    .select(
      "user_id, handle, display_name, bio, forward_email, alias_domain, ship_from_zip, auto_forward_mail, created_at, updated_at"
    )
    .single();

  if (error || !created) {
    return fail(`Couldn't initialize your seller identity: ${error?.message ?? "unknown error"}`);
  }

  return { ok: true, identity: mapIdentity(created as unknown as IdentityRow) };
}

export async function getSellerIdentityWorkspace(): Promise<SellerIdentityWorkspace> {
  const domain = defaultAliasDomain();
  const { supabase, user } = await currentAuthedUser();
  if (!user) {
    return {
      signedIn: false,
      userEmail: null,
      profileName: null,
      defaultDomain: domain,
      identity: null,
      aliases: [],
      vault: [],
      messages: [],
      hasReadyNode: false,
      nodeUrl: null,
    };
  }

  const [identityRes, profileRes, aliasesRes, vaultRes, messagesRes, nodeRes] = await Promise.all([
    supabase
      .from("seller_identities")
      .select(
        "user_id, handle, display_name, bio, forward_email, alias_domain, ship_from_zip, auto_forward_mail, created_at, updated_at"
      )
      .eq("user_id", user.id)
      .maybeSingle(),
    supabase
      .from("profiles")
      .select("display_name, email")
      .eq("id", user.id)
      .maybeSingle(),
    supabase
      .from("marketplace_aliases")
      .select(
        "id, user_id, channel, alias_email, status, forward_enabled, auto_extract_codes, last_email_at, last_error, created_at, updated_at"
      )
      .eq("user_id", user.id)
      .order("created_at", { ascending: true }),
    supabase
      .from("vault_credentials")
      .select(
        "id, channel, auth_method, login_identifier, has_totp, session_status, last_login_at, last_error, updated_at"
      )
      .order("updated_at", { ascending: false }),
    supabase
      .from("alias_inbox_messages")
      .select(
        "id, channel, alias_email, from_address, subject, snippet, extracted_code, event_kind, read_at, received_at"
      )
      .eq("user_id", user.id)
      .order("received_at", { ascending: false })
      .limit(100),
    supabase
      .from("nodes")
      .select("id, status, url, token_id, extension_tokens ( revoked_at )")
      .eq("user_id", user.id)
      .maybeSingle(),
  ]);

  const identity = identityRes.data
    ? mapIdentity(identityRes.data as unknown as IdentityRow)
    : null;

  const aliases = ((aliasesRes.data ?? []) as unknown as AliasRow[]).map(mapAlias);

  const vault = (
    (vaultRes.data ?? []) as unknown as Array<{
      id: string;
      channel: Channel;
      auth_method?: VaultAuthMethod | null;
      login_identifier: string;
      has_totp: boolean;
      session_status: VaultSessionStatus;
      last_login_at: string | null;
      last_error: string | null;
      updated_at: string;
    }>
  ).map((row): IdentityVaultStatusView => {
    const authMethod: VaultAuthMethod =
      row.auth_method === "browser_session" ? "browser_session" : "password";
    return {
      id: row.id,
      channel: row.channel,
      authMethod,
      loginIdentifier: row.login_identifier,
      maskedLogin:
        authMethod === "browser_session"
          ? "Google / Apple browser session"
          : maskLoginIdentifier(row.login_identifier),
      hasTotp: Boolean(row.has_totp),
      sessionStatus: row.session_status,
      lastLoginAt: row.last_login_at,
      lastError: row.last_error,
      updatedAt: row.updated_at,
    };
  });

  const messages = ((messagesRes.data ?? []) as unknown as MessageRow[]).map(mapMessage);

  const node = nodeRes.data as unknown as {
    id: string;
    status: string;
    url: string | null;
    token_id: string | null;
    extension_tokens: { revoked_at: string | null } | null;
  } | null;

  const tokenRevoked = !node?.token_id || Boolean(node.extension_tokens?.revoked_at);
  const hasReadyNode = Boolean(node && node.status === "ready" && !tokenRevoked);

  return {
    signedIn: true,
    userEmail: user.email ?? (profileRes.data?.email as string | null) ?? null,
    profileName: (profileRes.data?.display_name as string | null) ?? null,
    defaultDomain: identity?.aliasDomain ?? domain,
    identity,
    aliases,
    vault,
    messages,
    hasReadyNode,
    nodeUrl: node?.url ?? null,
  };
}

export async function saveSellerIdentity(input: {
  handle?: string;
  displayName?: string;
  bio?: string;
  forwardEmail?: string;
  shipFromZip?: string;
  autoForwardMail?: boolean;
}): Promise<{ ok: true; identity: SellerIdentityView } | ActionErr> {
  const { supabase, user } = await currentAuthedUser();
  if (!user) return fail("You're signed out. Sign in and try again.");

  const { data: existing } = await supabase
    .from("seller_identities")
    .select(
      "user_id, handle, display_name, bio, forward_email, alias_domain, ship_from_zip, auto_forward_mail"
    )
    .eq("user_id", user.id)
    .maybeSingle();

  const rawHandle = (input.handle ?? "").trim();
  let handle: string;
  const userChoseHandle = rawHandle.length > 0;
  if (userChoseHandle) {
    handle = sanitizeHandle(rawHandle);
    if (!isValidHandle(handle)) {
      return fail("Handle must be 3–24 lowercase letters or numbers.");
    }
    const { data: conflict } = await supabaseAdmin()
      .from("seller_identities")
      .select("user_id")
      .eq("handle", handle)
      .maybeSingle();
    if (conflict && conflict.user_id !== user.id) {
      return fail(`@${handle} is already taken. Try adding a word or number.`);
    }
  } else if (existing?.handle) {
    handle = existing.handle as string;
  } else {
    handle = await resolveUniqueHandle(user.id, user.email ?? input.displayName ?? "seller");
  }

  let forwardEmail: string | null =
    existing?.forward_email !== undefined
      ? (existing.forward_email as string | null)
      : (user.email ?? null);
  if (input.forwardEmail !== undefined) {
    const trimmed = input.forwardEmail.trim();
    if (!trimmed) {
      forwardEmail = null;
    } else {
      const normalized = normalizeEmailAddress(trimmed);
      if (!normalized) {
        return fail("Enter a valid forwarding email address.");
      }
      forwardEmail = normalized;
    }
  }

  const displayName =
    input.displayName !== undefined
      ? input.displayName.trim().slice(0, 80) || null
      : ((existing?.display_name as string | null) ?? null);
  const bio =
    input.bio !== undefined
      ? input.bio.trim().slice(0, 500) || null
      : ((existing?.bio as string | null) ?? null);
  const shipFromZip =
    input.shipFromZip !== undefined
      ? input.shipFromZip.trim().slice(0, 16) || null
      : ((existing?.ship_from_zip as string | null) ?? null);
  const autoForwardMail =
    typeof input.autoForwardMail === "boolean"
      ? input.autoForwardMail
      : existing
        ? Boolean(existing.auto_forward_mail)
        : true;
  const aliasDomain = (existing?.alias_domain as string | undefined) || defaultAliasDomain();
  const now = new Date().toISOString();

  const { data: saved, error } = await supabase
    .from("seller_identities")
    .upsert(
      {
        user_id: user.id,
        handle,
        display_name: displayName,
        bio,
        forward_email: forwardEmail,
        alias_domain: aliasDomain,
        ship_from_zip: shipFromZip,
        auto_forward_mail: autoForwardMail,
        updated_at: now,
      },
      { onConflict: "user_id" }
    )
    .select(
      "user_id, handle, display_name, bio, forward_email, alias_domain, ship_from_zip, auto_forward_mail, created_at, updated_at"
    )
    .single();

  if (error || !saved) {
    if (error?.code === "23505") {
      return fail(`@${handle} is already taken. Try a different handle.`);
    }
    return fail(`Couldn't save your seller identity: ${error?.message ?? "unknown error"}`);
  }

  revalidatePath("/identity");
  revalidatePath("/vault");
  revalidatePath("/settings");
  return { ok: true, identity: mapIdentity(saved as unknown as IdentityRow) };
}

async function ensureChannelAlias(
  userId: string,
  identity: SellerIdentityView,
  channel: Channel
): Promise<{ ok: true; alias: MarketplaceAliasView; created: boolean } | ActionErr> {
  const supabase = await supabaseServer();

  const { data: existing } = await supabase
    .from("marketplace_aliases")
    .select(
      "id, user_id, channel, alias_email, status, forward_enabled, auto_extract_codes, last_email_at, last_error, created_at, updated_at"
    )
    .eq("user_id", userId)
    .eq("channel", channel)
    .maybeSingle();

  if (existing) {
    return { ok: true, alias: mapAlias(existing as unknown as AliasRow), created: false };
  }

  let aliasEmail = buildMarketplaceAliasEmail(identity.handle, channel, identity.aliasDomain);
  const now = new Date().toISOString();

  let insertRes = await supabase
    .from("marketplace_aliases")
    .insert({
      user_id: userId,
      channel,
      alias_email: aliasEmail,
      status: "provisioned",
      forward_enabled: identity.autoForwardMail,
      auto_extract_codes: true,
      updated_at: now,
    })
    .select(
      "id, user_id, channel, alias_email, status, forward_enabled, auto_extract_codes, last_email_at, last_error, created_at, updated_at"
    )
    .single();

  // If the exact alias email was already claimed historically, suffix cleanly.
  if (insertRes.error?.code === "23505") {
    const suffix = randomBytes(2).toString("hex");
    aliasEmail = buildMarketplaceAliasEmail(
      `${identity.handle.slice(0, 20)}${suffix}`,
      channel,
      identity.aliasDomain
    );
    insertRes = await supabase
      .from("marketplace_aliases")
      .insert({
        user_id: userId,
        channel,
        alias_email: aliasEmail,
        status: "provisioned",
        forward_enabled: identity.autoForwardMail,
        auto_extract_codes: true,
        updated_at: now,
      })
      .select(
        "id, user_id, channel, alias_email, status, forward_enabled, auto_extract_codes, last_email_at, last_error, created_at, updated_at"
      )
      .single();
  }

  if (insertRes.error || !insertRes.data) {
    return fail(
      `Couldn't create ${CHANNEL_LABEL[channel]} alias email: ${insertRes.error?.message ?? "unknown error"}`
    );
  }

  return { ok: true, alias: mapAlias(insertRes.data as unknown as AliasRow), created: true };
}

export async function provisionMarketplaceAlias(
  channelRaw: string
): Promise<{ ok: true; alias: MarketplaceAliasView; created: boolean } | ActionErr> {
  const { user } = await currentAuthedUser();
  if (!user) return fail("You're signed out. Sign in and try again.");

  if (!isSupportedChannel(channelRaw)) {
    return fail("Unsupported marketplace channel.");
  }

  const ensured = await ensureSellerIdentity(user);
  if (!ensured.ok) return ensured;

  const provisioned = await ensureChannelAlias(user.id, ensured.identity, channelRaw);
  if (!provisioned.ok) return provisioned;

  revalidatePath("/identity");
  return provisioned;
}

export async function provisionAllMarketplaceAliases(): Promise<
  | {
      ok: true;
      createdCount: number;
      totalCount: number;
      identity: SellerIdentityView;
      aliases: MarketplaceAliasView[];
    }
  | ActionErr
> {
  const { supabase, user } = await currentAuthedUser();
  if (!user) return fail("You're signed out. Sign in and try again.");

  const ensured = await ensureSellerIdentity(user);
  if (!ensured.ok) return ensured;

  const { data: existingRows } = await supabase
    .from("marketplace_aliases")
    .select(
      "id, user_id, channel, alias_email, status, forward_enabled, auto_extract_codes, last_email_at, last_error, created_at, updated_at"
    )
    .eq("user_id", user.id);

  const existing = ((existingRows ?? []) as unknown as AliasRow[]).map(mapAlias);
  const existingSet = new Set(existing.map((a) => a.channel));

  let createdCount = 0;
  const aliases = [...existing];

  for (const ch of VAULT_CHANNELS) {
    if (existingSet.has(ch)) continue;
    const res = await ensureChannelAlias(user.id, ensured.identity, ch);
    if (!res.ok) return res;
    if (res.created) createdCount += 1;
    aliases.push(res.alias);
  }

  revalidatePath("/identity");
  return {
    ok: true,
    createdCount,
    totalCount: aliases.length,
    identity: ensured.identity,
    aliases,
  };
}

export async function startAssistedAccountCreation(
  channelRaw: string
): Promise<
  | {
      ok: true;
      aliasEmail: string;
      launchUrl: string;
      hasReadyNode: boolean;
    }
  | ActionErr
> {
  const { user } = await currentAuthedUser();
  if (!user) return fail("You're signed out. Sign in and try again.");

  if (!isSupportedChannel(channelRaw)) {
    return fail("Unsupported marketplace channel.");
  }

  if (!tokenEncryptionReady()) {
    return fail(
      "Vault encryption key (CHANNEL_TOKEN_KEY) is not configured on this deployment yet."
    );
  }

  const ensured = await ensureSellerIdentity(user);
  if (!ensured.ok) return ensured;

  const provisioned = await ensureChannelAlias(user.id, ensured.identity, channelRaw);
  if (!provisioned.ok) return provisioned;

  const aliasEmail = provisioned.alias.aliasEmail;
  const generatedPassword = generateStrongPassword(20);
  const passwordEnc = encryptToken(generatedPassword);
  const now = new Date().toISOString();
  const admin = supabaseAdmin();

  const { data: nodeRaw } = await admin
    .from("nodes")
    .select("id, status, token_id, extension_tokens ( revoked_at )")
    .eq("user_id", user.id)
    .in("status", ["ready", "paused"])
    .maybeSingle();

  const node = nodeRaw as unknown as {
    id: string;
    status: string;
    token_id: string | null;
    extension_tokens: { revoked_at: string | null } | null;
  } | null;
  let hasReadyNode = Boolean(
    node && node.status === "ready" && node.token_id && !node.extension_tokens?.revoked_at
  );
  let nodeUnavailableReason: string | null = null;
  if (!hasReadyNode) {
    const ensuredNode = await ensureCloudNodeForUser(user.id);
    hasReadyNode = ensuredNode.ready;
    nodeUnavailableReason = ensuredNode.ready ? null : ensuredNode.reason ?? null;
  }

  // Store the generated strong password strictly encrypted inside vault_credentials.
  const { error: vaultErr } = await admin.from("vault_credentials").upsert(
    {
      user_id: user.id,
      channel: channelRaw,
      auth_method: "password",
      login_identifier: aliasEmail,
      password_enc: passwordEnc,
      totp_secret_enc: null,
      has_totp: false,
      session_status: hasReadyNode ? "signing_in" : "saved",
      last_error: hasReadyNode ? null : nodeUnavailableReason,
      updated_at: now,
    },
    { onConflict: "user_id,channel" }
  );

  if (vaultErr) {
    return fail(`Couldn't save encrypted credentials for ${CHANNEL_LABEL[channelRaw]}: ${vaultErr.message}`);
  }

  // Cancel any stale open create_account task for this channel before queueing a fresh run.
  await admin
    .from("node_tasks")
    .update({ status: "cancelled", finished_at: now })
    .eq("user_id", user.id)
    .eq("kind", "create_account")
    .eq("channel", channelRaw)
    .in("status", ["queued", "running"]);

  const { error: taskErr } = await admin.from("node_tasks").insert({
    user_id: user.id,
    kind: "create_account",
    channel: channelRaw,
    payload: {
      displayName: ensured.identity.displayName || ensured.identity.handle,
      handle: ensured.identity.handle,
      aliasEmail,
      shipFromZip: ensured.identity.shipFromZip || null,
    },
    status: "queued",
  });

  if (taskErr) {
    return fail(
      `Saved your ${CHANNEL_LABEL[channelRaw]} Vault credentials, but couldn't queue browser account creation: ${taskErr.message}`
    );
  }

  await admin
    .from("marketplace_aliases")
    .update({
      status: "creating",
      last_error: null,
      updated_at: now,
    })
    .eq("user_id", user.id)
    .eq("channel", channelRaw);

  revalidatePath("/identity");
  revalidatePath("/vault");
  revalidatePath("/");

  return {
    ok: true,
    aliasEmail,
    launchUrl: "/api/nodes/launch",
    hasReadyNode,
  };
}

export async function startBulkAssistedAccountCreation(
  channelsRaw: string[],
  handleHint?: string
): Promise<
  | {
      ok: true;
      handle: string;
      aliasDomain: string;
      queued: AutoOnboardQueuedAccount[];
      alreadyConnected: Channel[];
      failed: Array<{ channel: Channel; error: string }>;
      hasReadyNode: boolean;
      launchUrl: string;
    }
  | ActionErr
> {
  const { user } = await currentAuthedUser();
  if (!user) return fail("You're signed out. Sign in and try again.");

  const outcome = await autoCreateMarketplaceAccountsForUser({
    userId: user.id,
    channels: channelsRaw,
    handleHint,
    emailHint: user.email ?? null,
    source: "web_onboarding",
  });

  if (!outcome.ok) return outcome;

  revalidatePath("/identity");
  revalidatePath("/vault");
  revalidatePath("/add");
  revalidatePath("/");

  return {
    ...outcome,
    launchUrl: "/api/nodes/launch",
  };
}

export type HouseSellingOutcome =
  | {
      ok: true;
      mode: "house";
      sellerContact: string | null;
      hasReadyHouseNode: boolean;
    }
  | ActionErr;

/**
 * Opt the current web-authenticated seller into Managed House Selling.
 *
 * Sets profiles.house_selling + profiles.seller_contact (payout attribution)
 * and marks onboarding complete, but queues NO create_account / sign_in tasks —
 * the shared house node's already-connected marketplace sessions are reused, so
 * the seller skips signup CAPTCHAs/OTPs by routing fills through the house node
 * (claim_fill_jobs in 0049 picks their jobs up).
 *
 * The house account itself can't opt in (it already owns the shared browser),
 * and a seller can still choose "create my own accounts" or "sign in to
 * existing" from the picker instead.
 */
export async function optIntoHouseSelling(): Promise<HouseSellingOutcome> {
  const { user } = await currentAuthedUser();
  if (!user) return fail("You're signed out. Sign in and try again.");

  const houseUserId = await resolveHouseUserId();
  if (!houseUserId) {
    return fail(
      "Managed house selling isn't set up on this deployment yet — no shared house browser is configured."
    );
  }
  if (houseUserId === user.id) {
    return fail("This is the shared house account itself; it already owns the browser.");
  }

  const admin = supabaseAdmin();
  const now = new Date().toISOString();
  const sellerContact = (user.email ?? null) as string | null;

  // 0049 adds these columns. This action ships with that migration in the
  // image -> migrate -> deploy pipeline, so the columns exist by the time a
  // seller can reach it.
  const { error } = await admin
    .from("profiles")
    .update({
      house_selling: true,
      seller_contact: sellerContact,
      onboarded_at: now,
    })
    .eq("id", user.id);

  if (error) return fail(`Couldn't switch you to house selling: ${error.message}`);

  // Honest readiness: whether the shared house node can take fills right now
  // (same check auto-onboard uses for its own node).
  const { data: houseNode } = await admin
    .from("nodes")
    .select("id, status, token_id, extension_tokens ( revoked_at )")
    .eq("user_id", houseUserId)
    .eq("is_house", true)
    .in("status", ["ready", "paused"])
    .maybeSingle();
  const node = houseNode as unknown as {
    status: string;
    token_id: string | null;
    extension_tokens: { revoked_at: string | null } | null;
  } | null;
  const hasReadyHouseNode = Boolean(
    node && node.status === "ready" && node.token_id && !node.extension_tokens?.revoked_at
  );

  revalidatePath("/");
  revalidatePath("/identity");
  revalidatePath("/vault");
  revalidatePath("/add");
  return { ok: true, mode: "house", sellerContact, hasReadyHouseNode };
}

export async function toggleAliasSetting(
  channelRaw: string,
  patch: { forwardEnabled?: boolean; autoExtractCodes?: boolean; paused?: boolean }
): Promise<{ ok: true; alias: MarketplaceAliasView } | ActionErr> {
  const { supabase, user } = await currentAuthedUser();
  if (!user) return fail("You're signed out. Sign in and try again.");

  if (!isSupportedChannel(channelRaw)) {
    return fail("Unsupported marketplace channel.");
  }

  const updates: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };

  if (typeof patch.forwardEnabled === "boolean") {
    updates.forward_enabled = patch.forwardEnabled;
  }
  if (typeof patch.autoExtractCodes === "boolean") {
    updates.auto_extract_codes = patch.autoExtractCodes;
  }
  if (typeof patch.paused === "boolean") {
    if (patch.paused) {
      updates.status = "paused";
    } else {
      const { data: cred } = await supabase
        .from("vault_credentials")
        .select("session_status")
        .eq("channel", channelRaw)
        .maybeSingle();
      updates.status = cred?.session_status === "connected" ? "active" : "provisioned";
    }
  }

  const { data: updated, error } = await supabase
    .from("marketplace_aliases")
    .update(updates)
    .eq("user_id", user.id)
    .eq("channel", channelRaw)
    .select(
      "id, user_id, channel, alias_email, status, forward_enabled, auto_extract_codes, last_email_at, last_error, created_at, updated_at"
    )
    .single();

  if (error || !updated) {
    return fail(
      `Couldn't update ${CHANNEL_LABEL[channelRaw]} settings: ${error?.message ?? "alias not found"}`
    );
  }

  revalidatePath("/identity");
  return { ok: true, alias: mapAlias(updated as unknown as AliasRow) };
}

export async function markAliasMessageRead(id: string): Promise<{ ok: true } | ActionErr> {
  const { supabase, user } = await currentAuthedUser();
  if (!user) return fail("You're signed out.");

  const cleanId = id.trim();
  if (!cleanId) return fail("Missing message id.");

  const { error } = await supabase
    .from("alias_inbox_messages")
    .update({ read_at: new Date().toISOString() })
    .eq("id", cleanId)
    .eq("user_id", user.id);

  if (error) return fail(error.message);

  revalidatePath("/identity");
  return { ok: true };
}

export async function markAllAliasMessagesRead(
  channelFilter?: Channel | "all"
): Promise<{ ok: true } | ActionErr> {
  const { supabase, user } = await currentAuthedUser();
  if (!user) return fail("You're signed out.");

  let query = supabase
    .from("alias_inbox_messages")
    .update({ read_at: new Date().toISOString() })
    .eq("user_id", user.id)
    .is("read_at", null);

  if (channelFilter && channelFilter !== "all" && isSupportedChannel(channelFilter)) {
    query = query.eq("channel", channelFilter);
  }

  const { error } = await query;
  if (error) return fail(error.message);

  revalidatePath("/identity");
  return { ok: true };
}

export type OneTimeSellerSetupView = {
  complete: boolean;
  missing: string[];
  fullName: string;
  handle: string;
  email: string;
  phone: string;
  street: string;
  city: string;
  state: string;
  zip: string;
  defaultFloorPct: number;
  shippingNote: string;
};

/**
 * Load the seller's recurring one-time onboarding profile across
 * `seller_identities`, default `addresses`, `sms_contacts`, and `listing_defaults`.
 */
export async function getOneTimeSellerSetup(): Promise<OneTimeSellerSetupView> {
  const { supabase, user } = await currentAuthedUser();
  if (!user) {
    return {
      complete: false,
      missing: ["name", "phone", "address"],
      fullName: "",
      handle: "",
      email: "",
      phone: "",
      street: "",
      city: "",
      state: "",
      zip: "",
      defaultFloorPct: 80,
      shippingNote: "",
    };
  }

  const admin = supabaseAdmin();
  const [identityRes, addrRes, contactRes, defaultsRes, profileRes] = await Promise.all([
    supabase
      .from("seller_identities")
      .select("handle, display_name, forward_email, phone, ship_from_zip, default_floor_pct, shipping_note")
      .eq("user_id", user.id)
      .maybeSingle(),
    supabase
      .from("addresses")
      .select("id, name, line1, city, state, postcode, phone")
      .eq("user_id", user.id)
      .order("is_default", { ascending: false })
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle(),
    admin
      .from("sms_contacts")
      .select("phone, display_name")
      .eq("user_id", user.id)
      .order("last_inbound_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from("listing_defaults")
      .select("footer")
      .eq("user_id", user.id)
      .maybeSingle(),
    supabase
      .from("profiles")
      .select("display_name")
      .eq("id", user.id)
      .maybeSingle(),
  ]);

  const idRow = identityRes.data as {
    handle?: string | null;
    display_name?: string | null;
    forward_email?: string | null;
    phone?: string | null;
    ship_from_zip?: string | null;
    default_floor_pct?: number | null;
    shipping_note?: string | null;
  } | null;
  const addr = addrRes.data as {
    name?: string | null;
    line1?: string | null;
    city?: string | null;
    state?: string | null;
    postcode?: string | null;
    phone?: string | null;
  } | null;
  const sms = contactRes.data as { phone?: string | null; display_name?: string | null } | null;

  const email = (idRow?.forward_email ?? user.email ?? "").trim();
  const fullName = (
    idRow?.display_name ??
    addr?.name ??
    (profileRes.data as { display_name?: string | null } | null)?.display_name ??
    sms?.display_name ??
    ""
  ).trim();
  const handle = (idRow?.handle ?? sanitizeHandle(email || fullName || "seller")).trim();
  const phone = (idRow?.phone ?? sms?.phone ?? addr?.phone ?? "").trim();
  const street = (addr?.line1 ?? "").trim();
  const city = (addr?.city ?? "").trim();
  const state = (addr?.state ?? "").trim();
  const zip = (addr?.postcode ?? idRow?.ship_from_zip ?? "").trim();
  const defaultFloorPct =
    typeof idRow?.default_floor_pct === "number" &&
    idRow.default_floor_pct >= 40 &&
    idRow.default_floor_pct <= 99
      ? idRow.default_floor_pct
      : 80;
  const shippingNote = (
    idRow?.shipping_note ??
    (defaultsRes.data as { footer?: string | null } | null)?.footer ??
    ""
  ).trim();

  const missing: string[] = [];
  if (!fullName) missing.push("full name");
  if (!phone) missing.push("phone");
  if (!zip && !street) missing.push("ship-from address");

  return {
    complete: missing.length === 0,
    missing,
    fullName,
    handle,
    email,
    phone,
    street,
    city,
    state,
    zip,
    defaultFloorPct,
    shippingNote,
  };
}

/**
 * Save recurring one-time seller details once (full name, shop handle, email,
 * phone, ship-from address, default negotiation floor %, and standing shipping
 * note) so Flock reuses them across marketplace signups, shipping labels, and
 * listing defaults.
 */
export async function saveOneTimeSellerSetup(input: {
  fullName?: string;
  handle?: string;
  email?: string;
  phone?: string;
  street?: string;
  city?: string;
  state?: string;
  zip?: string;
  defaultFloorPct?: number;
  shippingNote?: string;
}): Promise<{ ok: true; setup: OneTimeSellerSetupView } | ActionErr> {
  const { supabase, user } = await currentAuthedUser();
  if (!user) return fail("You're signed out. Sign in and try again.");

  const admin = supabaseAdmin();
  const now = new Date().toISOString();

  const fullName = (input.fullName ?? "").trim().slice(0, 120) || null;
  const email = (input.email ?? user.email ?? "").trim().toLowerCase().slice(0, 254) || null;
  const phone = (input.phone ?? "").trim().slice(0, 32) || null;
  const street = (input.street ?? "").trim().slice(0, 160);
  const city = (input.city ?? "").trim().slice(0, 80) || null;
  const state = (input.state ?? "").trim().slice(0, 40) || null;
  const zip = (input.zip ?? "").trim().slice(0, 20) || null;
  const floorPct = Math.min(99, Math.max(40, Math.round(Number(input.defaultFloorPct ?? 80) || 80)));
  const hasShippingNote = input.shippingNote !== undefined;
  const shippingNote = hasShippingNote
    ? (input.shippingNote ?? "").trim().slice(0, 300) || null
    : undefined;

  // Ensure seller_identities exists with a clean handle.
  const baseRes = await saveSellerIdentity({
    handle: input.handle?.trim() || undefined,
    displayName: fullName ?? undefined,
    forwardEmail: email ?? undefined,
    shipFromZip: zip ?? undefined,
  });
  if (!baseRes.ok) return baseRes;

  await admin
    .from("seller_identities")
    .update({
      phone,
      default_floor_pct: floorPct,
      ...(hasShippingNote ? { shipping_note: shippingNote } : {}),
      ship_from_zip: zip,
      updated_at: now,
    })
    .eq("user_id", user.id);

  if (fullName) {
    await supabase.from("profiles").update({ display_name: fullName }).eq("id", user.id);
  }

  // Upsert default ship-from address when street or ZIP is provided.
  if (street || zip) {
    const { data: existingAddr } = await supabase
      .from("addresses")
      .select("id")
      .eq("user_id", user.id)
      .order("is_default", { ascending: false })
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

    const line1 = street || [city, state, zip].filter(Boolean).join(", ");
    if (existingAddr?.id) {
      await supabase
        .from("addresses")
        .update({
          name: fullName,
          line1,
          city,
          state,
          postcode: zip,
          country: "US",
          phone,
          is_default: true,
        })
        .eq("id", existingAddr.id)
        .eq("user_id", user.id);
    } else {
      await supabase.from("addresses").insert({
        user_id: user.id,
        label: "Home",
        name: fullName,
        line1,
        city,
        state,
        postcode: zip,
        country: "US",
        phone,
        is_default: true,
      });
    }
  }

  // Sync standing shipping note into listing_defaults.footer when explicitly provided.
  if (hasShippingNote && shippingNote !== null) {
    await supabase
      .from("listing_defaults")
      .upsert(
        {
          user_id: user.id,
          footer: shippingNote,
          updated_at: now,
        },
        { onConflict: "user_id" }
      );
  }

  revalidatePath("/vault");
  revalidatePath("/identity");
  revalidatePath("/settings");
  revalidatePath("/add");
  return { ok: true, setup: await getOneTimeSellerSetup() };
}
