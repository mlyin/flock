import { randomBytes } from "node:crypto";
import { CHANNEL_LABEL, type Channel } from "./fees";
import {
  buildMarketplaceAliasEmail,
  defaultAliasDomain,
  generateStrongPassword,
} from "./identity";
import {
  deriveHandleSeed,
  filterChannelsForAccountCreation,
  type AutoOnboardQueuedAccount,
  type ExistingVaultChannelState,
} from "./auto-onboard";
import { ensureCloudNodeForUser } from "./nodes-server";
import { encryptToken, tokenEncryptionReady } from "./secrets";
import { supabaseAdmin } from "./supabase/server";

/**
 * Shared server-side auto-provisioning and bulk assisted account creation core.
 *
 * Called by BOTH:
 *   - Web 1-click onboarding (`startBulkAssistedAccountCreation` in `app/identity-actions.ts`)
 *   - Conversational iMessage "yes" flow (`create_marketplace_accounts` in `lib/sms-server.ts`)
 *
 * Security invariants:
 *   1. Runs under `supabaseAdmin()` so every query and write is explicitly scoped
 *      by `userId`.
 *   2. Generated strong passwords exist briefly in server memory, are encrypted
 *      immediately via AES-256-GCM under `CHANNEL_TOKEN_KEY`, and stored solely in
 *      `vault_credentials.password_enc`. Plaintext passwords are NEVER returned or logged.
 *   3. Never overwrites an already-`connected` Vault login.
 *   4. Queued `create_account` browser tasks strictly pause on CAPTCHAs / OTPs
 *      and never attempt to bypass anti-bot challenges.
 */

export type AutoCreateAccountsInput = {
  userId: string;
  channels?: readonly string[] | null;
  handleHint?: string | null;
  displayNameHint?: string | null;
  emailHint?: string | null;
  source?: string;
};

export type AutoCreateAccountsOutcome =
  | {
      ok: true;
      handle: string;
      aliasDomain: string;
      hasReadyNode: boolean;
      queued: AutoOnboardQueuedAccount[];
      alreadyConnected: Channel[];
      failed: Array<{ channel: Channel; error: string }>;
    }
  | {
      ok: false;
      error: string;
    };

type AdminClient = ReturnType<typeof supabaseAdmin>;

async function resolveUniqueHandleAdmin(
  admin: AdminClient,
  userId: string,
  baseSeed: string
): Promise<string> {
  const base = baseSeed.slice(0, 24);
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

async function ensureSellerIdentityAdmin(
  admin: AdminClient,
  input: {
    userId: string;
    handleHint?: string | null;
    displayNameHint?: string | null;
    emailHint?: string | null;
    profileName?: string | null;
    profileEmail?: string | null;
  },
  now: string
): Promise<
  | {
      ok: true;
      handle: string;
      displayName: string | null;
      aliasDomain: string;
      phone: string | null;
      shipFromZip: string | null;
      autoForwardMail: boolean;
    }
  | { ok: false; error: string }
> {
    const { data: existing } = await admin
    .from("seller_identities")
    .select("handle, display_name, alias_domain, phone, ship_from_zip, auto_forward_mail")
    .eq("user_id", input.userId)
    .maybeSingle();

  if (existing?.handle) {
    return {
      ok: true,
      handle: existing.handle as string,
      displayName: (existing.display_name as string | null) ?? null,
      aliasDomain: (existing.alias_domain as string | null) || defaultAliasDomain(),
      phone: (existing.phone as string | null) ?? null,
      shipFromZip: (existing.ship_from_zip as string | null) ?? null,
      autoForwardMail: Boolean(existing.auto_forward_mail),
    };
  }

  const email = (input.emailHint ?? input.profileEmail ?? "").trim() || null;
  const realEmail = email && !/@flock\.local$/i.test(email) ? email : null;
  const displayName =
    (input.displayNameHint ?? input.profileName ?? "").trim() ||
    (realEmail ? realEmail.split("@")[0] : null);

  const seed = deriveHandleSeed({
    handleHint: input.handleHint,
    displayName,
    email: realEmail,
  });
  const handle = await resolveUniqueHandleAdmin(admin, input.userId, seed);
  const aliasDomain = defaultAliasDomain();

  const { data: created, error } = await admin
    .from("seller_identities")
    .insert({
      user_id: input.userId,
      handle,
      display_name: displayName,
      forward_email: realEmail,
      alias_domain: aliasDomain,
      auto_forward_mail: Boolean(realEmail),
      updated_at: now,
    })
    .select("handle, display_name, alias_domain, ship_from_zip, auto_forward_mail")
    .single();

  if (error || !created) {
    return {
      ok: false,
      error: `Couldn't create your seller identity: ${error?.message ?? "unknown error"}`,
    };
  }

  return {
    ok: true,
    handle: created.handle as string,
    displayName: (created.display_name as string | null) ?? null,
    aliasDomain: (created.alias_domain as string | null) || aliasDomain,
    phone: null,
    shipFromZip: (created.ship_from_zip as string | null) ?? null,
    autoForwardMail: Boolean(created.auto_forward_mail),
  };
}

async function ensureAliasAdmin(
  admin: AdminClient,
  input: {
    userId: string;
    handle: string;
    aliasDomain: string;
    autoForwardMail: boolean;
    channel: Channel;
  },
  now: string
): Promise<{ ok: true; aliasEmail: string } | { ok: false; error: string }> {
  const { data: existing } = await admin
    .from("marketplace_aliases")
    .select("alias_email")
    .eq("user_id", input.userId)
    .eq("channel", input.channel)
    .maybeSingle();

  if (existing?.alias_email) {
    return { ok: true, aliasEmail: existing.alias_email as string };
  }

  let aliasEmail = buildMarketplaceAliasEmail(
    input.handle,
    input.channel,
    input.aliasDomain
  );

  let insertRes = await admin
    .from("marketplace_aliases")
    .insert({
      user_id: input.userId,
      channel: input.channel,
      alias_email: aliasEmail,
      status: "provisioned",
      forward_enabled: input.autoForwardMail,
      auto_extract_codes: true,
      updated_at: now,
    })
    .select("alias_email")
    .single();

  if (insertRes.error?.code === "23505") {
    const suffix = randomBytes(2).toString("hex");
    aliasEmail = buildMarketplaceAliasEmail(
      `${input.handle.slice(0, 20)}${suffix}`,
      input.channel,
      input.aliasDomain
    );
    insertRes = await admin
      .from("marketplace_aliases")
      .insert({
        user_id: input.userId,
        channel: input.channel,
        alias_email: aliasEmail,
        status: "provisioned",
        forward_enabled: input.autoForwardMail,
        auto_extract_codes: true,
        updated_at: now,
      })
      .select("alias_email")
      .single();
  }

  if (insertRes.error || !insertRes.data?.alias_email) {
    return {
      ok: false,
      error:
        insertRes.error?.message ??
        `Couldn't provision ${CHANNEL_LABEL[input.channel]} alias email.`,
    };
  }

  return { ok: true, aliasEmail: insertRes.data.alias_email as string };
}

/**
 * Provision a Seller Identity + per-marketplace `@mail.sellonflock.com` aliases
 * + encrypted Vault credentials, and queue cloud-browser `create_account` tasks
 * across all requested (or preferred) unconnected marketplaces in one call.
 */
export async function autoCreateMarketplaceAccountsForUser(
  input: AutoCreateAccountsInput
): Promise<AutoCreateAccountsOutcome> {
  if (!input.userId) {
    return { ok: false, error: "Missing user id." };
  }

  if (!tokenEncryptionReady()) {
    return {
      ok: false,
      error:
        "Vault encryption key (CHANNEL_TOKEN_KEY) is not configured on this deployment yet.",
    };
  }

  const admin = supabaseAdmin();
  const now = new Date().toISOString();

  // Never select secret columns (`password_enc` / `totp_secret_enc`).
  const [profileRes, vaultRes, nodeRes] = await Promise.all([
    admin
      .from("profiles")
      .select("display_name, email, preferred_channels")
      .eq("id", input.userId)
      .maybeSingle(),
    admin
      .from("vault_credentials")
      .select("channel, session_status")
      .eq("user_id", input.userId),
    admin
      .from("nodes")
      .select("id, status, token_id, extension_tokens ( revoked_at )")
      .eq("user_id", input.userId)
      .in("status", ["ready", "paused"])
      .maybeSingle(),
  ]);

  const profile = (profileRes.data ?? null) as {
    display_name?: string | null;
    email?: string | null;
    preferred_channels?: Channel[] | null;
  } | null;

  const existingVault = ((vaultRes.data ?? []) as unknown as ExistingVaultChannelState[]) ?? [];
  const preferredFallback = Array.isArray(profile?.preferred_channels)
    ? profile!.preferred_channels!
    : undefined;

  const plan = filterChannelsForAccountCreation(
    input.channels,
    existingVault,
    preferredFallback
  );

  const node = nodeRes.data as unknown as {
    id: string;
    status: string;
    token_id: string | null;
    extension_tokens: { revoked_at: string | null } | null;
  } | null;

  let hasReadyNode = Boolean(
    node && node.status === "ready" && node.token_id && !node.extension_tokens?.revoked_at
  );
  let nodeUnavailableReason: string | null = null;
  if (!hasReadyNode && plan.toCreate.length > 0) {
    const ensuredNode = await ensureCloudNodeForUser(input.userId);
    hasReadyNode = ensuredNode.ready;
    nodeUnavailableReason = ensuredNode.ready ? null : ensuredNode.reason ?? null;
  }

  const identity = await ensureSellerIdentityAdmin(
    admin,
    {
      userId: input.userId,
      handleHint: input.handleHint,
      displayNameHint: input.displayNameHint,
      emailHint: input.emailHint,
      profileName: profile?.display_name ?? null,
      profileEmail: profile?.email ?? null,
    },
    now
  );

  if (!identity.ok) return identity;

  const queued: AutoOnboardQueuedAccount[] = [];
  const failed: Array<{ channel: Channel; error: string }> = [];

  for (const channel of plan.toCreate) {
    const aliasRes = await ensureAliasAdmin(
      admin,
      {
        userId: input.userId,
        handle: identity.handle,
        aliasDomain: identity.aliasDomain,
        autoForwardMail: identity.autoForwardMail,
        channel,
      },
      now
    );

    if (!aliasRes.ok) {
      failed.push({ channel, error: aliasRes.error });
      continue;
    }

    const aliasEmail = aliasRes.aliasEmail;
    const generatedPassword = generateStrongPassword(20);
    const passwordEnc = encryptToken(generatedPassword);

    const { error: vaultErr } = await admin.from("vault_credentials").upsert(
      {
        user_id: input.userId,
        channel,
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
      failed.push({ channel, error: vaultErr.message });
      continue;
    }

    await admin
      .from("node_tasks")
      .update({ status: "cancelled", finished_at: now })
      .eq("user_id", input.userId)
      .eq("kind", "create_account")
      .eq("channel", channel)
      .in("status", ["queued", "running"]);

    const { error: taskErr } = await admin.from("node_tasks").insert({
      user_id: input.userId,
      kind: "create_account",
      channel,
      payload: {
        displayName: identity.displayName || identity.handle,
        handle: identity.handle,
        aliasEmail,
        phone: identity.phone,
        shipFromZip: identity.shipFromZip,
        source: input.source ?? "auto_onboard",
      },
      status: "queued",
    });

    if (taskErr) {
      failed.push({ channel, error: taskErr.message });
      continue;
    }

    await admin
      .from("marketplace_aliases")
      .update({
        status: "creating",
        last_error: null,
        updated_at: now,
      })
      .eq("user_id", input.userId)
      .eq("channel", channel);

    queued.push({ channel, aliasEmail });
  }

  // Persist chosen marketplaces + mark onboarding complete on the seller's profile.
  const mergedPreferred = Array.from(
    new Set([
      ...(preferredFallback ?? []),
      ...plan.alreadyConnected,
      ...queued.map((q) => q.channel),
    ])
  );
  if (mergedPreferred.length > 0) {
    await admin
      .from("profiles")
      .update({
        preferred_channels: mergedPreferred,
        onboarded_at: now,
      })
      .eq("id", input.userId);
  }

  if (queued.length === 0 && failed.length > 0 && plan.alreadyConnected.length === 0) {
    return {
      ok: false,
      error: `Couldn't start account creation: ${failed[0].error}`,
    };
  }

  return {
    ok: true,
    handle: identity.handle,
    aliasDomain: identity.aliasDomain,
    hasReadyNode,
    queued,
    alreadyConnected: plan.alreadyConnected,
    failed,
  };
}
