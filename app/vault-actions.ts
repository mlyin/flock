"use server";

import { revalidatePath } from "next/cache";
import { CHANNEL_LABEL, CHANNELS, isConsignment, type Channel } from "@/lib/fees";
import { encryptToken, tokenEncryptionReady } from "@/lib/secrets";
import { supabaseAdmin, supabaseServer } from "@/lib/supabase/server";
import {
  maskLoginIdentifier,
  parseTotpSecret,
  VAULT_CHANNELS,
  type VaultSessionStatus,
} from "@/lib/vault";

/**
 * Encrypted Marketplace Login Vault server actions.
 *
 * Security boundary:
 *   - Raw passwords & TOTP secrets are encrypted via AES-256-GCM (`lib/secrets.ts`)
 *     under `CHANNEL_TOKEN_KEY` (held outside Postgres) before ever touching the DB.
 *   - `getVaultCredentials()` returns display metadata ONLY (never password_enc or
 *     totp_secret_enc — both columns are revoked from `authenticated` in 0041).
 *   - Saving a login immediately queues a one-time `sign_in` task on the user's
 *     cloud browser node so Chromium signs in once and persists cookies in `/config`.
 */

export type VaultCredentialView = {
  id: string;
  channel: Channel;
  loginIdentifier: string;
  maskedLogin: string;
  hasTotp: boolean;
  sessionStatus: VaultSessionStatus;
  lastLoginAt: string | null;
  lastError: string | null;
  updatedAt: string;
};

type ActionErr = { ok: false; error: string };
const fail = (error: string): ActionErr => ({ ok: false, error });

async function currentAuthedUser() {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return { supabase, user };
}

export async function getOnboardingPreferences(): Promise<{
  preferredChannels: Channel[];
  onboarded: boolean;
}> {
  const { supabase, user } = await currentAuthedUser();
  if (!user) return { preferredChannels: [], onboarded: false };

  const { data } = await supabase
    .from("profiles")
    .select("preferred_channels, onboarded_at")
    .eq("id", user.id)
    .maybeSingle();

  const raw = Array.isArray(data?.preferred_channels) ? data.preferred_channels : [];
  const preferredChannels = raw.filter(
    (c): c is Channel => typeof c === "string" && CHANNELS.includes(c as Channel)
  );
  return {
    preferredChannels,
    onboarded: Boolean(data?.onboarded_at) || preferredChannels.length > 0,
  };
}

export async function savePreferredChannels(
  channelsInput: Channel[]
): Promise<{ ok: true; channels: Channel[] } | ActionErr> {
  const { user } = await currentAuthedUser();
  if (!user) return fail("You're signed out. Sign in and try again.");

  const channels = channelsInput.filter(
    (ch, idx, arr) => CHANNELS.includes(ch) && VAULT_CHANNELS.includes(ch) && arr.indexOf(ch) === idx
  );
  const admin = supabaseAdmin();
  const now = new Date().toISOString();

  const { error } = await admin
    .from("profiles")
    .update({ preferred_channels: channels, onboarded_at: now })
    .eq("id", user.id);

  if (error) return fail(error.message);

  const smsChannels = channels.filter((c) => !isConsignment(c));
  await admin
    .from("sms_contacts")
    .update({
      ...(smsChannels.length > 0 ? { default_channels: smsChannels } : {}),
      onboarding_stage: "done",
    })
    .eq("user_id", user.id);

  revalidatePath("/");
  revalidatePath("/vault");
  revalidatePath("/settings");
  return { ok: true, channels };
}

export async function getVaultCredentials(): Promise<VaultCredentialView[]> {
  const { supabase, user } = await currentAuthedUser();
  if (!user) return [];

  const { data, error } = await supabase
    .from("vault_credentials")
    .select(
      "id, channel, login_identifier, has_totp, session_status, last_login_at, last_error, updated_at"
    )
    .order("updated_at", { ascending: false });

  if (error || !data) return [];

  return (data as unknown as Array<{
    id: string;
    channel: Channel;
    login_identifier: string;
    has_totp: boolean;
    session_status: VaultSessionStatus;
    last_login_at: string | null;
    last_error: string | null;
    updated_at: string;
  }>).map((row) => ({
    id: row.id,
    channel: row.channel,
    loginIdentifier: row.login_identifier,
    maskedLogin: maskLoginIdentifier(row.login_identifier),
    hasTotp: Boolean(row.has_totp),
    sessionStatus: row.session_status,
    lastLoginAt: row.last_login_at,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  }));
}

async function queueOneTimeSignIn(
  userId: string,
  channel: Channel,
  opts: { verificationCode?: string | null; resume2fa?: boolean } = {}
): Promise<{ queued: boolean; hasReadyNode: boolean }> {
  const admin = supabaseAdmin();
  const { data: node } = await admin
    .from("nodes")
    .select("id, status")
    .eq("user_id", userId)
    .in("status", ["ready", "paused"])
    .maybeSingle();

  const hasReadyNode = Boolean(node && node.status === "ready");

  // Clear any stale queued/running sign_in task for this channel before enqueueing fresh work.
  await admin
    .from("node_tasks")
    .update({ status: "cancelled", finished_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("kind", "sign_in")
    .eq("channel", channel)
    .in("status", ["queued", "running"]);

  const { error } = await admin.from("node_tasks").insert({
    user_id: userId,
    kind: "sign_in",
    channel,
    payload: {
      resume2fa: Boolean(opts.resume2fa),
      verificationCode: opts.verificationCode?.trim() || null,
    },
    status: "queued",
  });

  return { queued: !error, hasReadyNode };
}

export async function saveVaultCredential(input: {
  channel: string;
  loginIdentifier: string;
  password?: string;
  totpSecret?: string;
  clearTotp?: boolean;
}): Promise<{ ok: true; status: VaultSessionStatus; hasReadyNode: boolean } | ActionErr> {
  const { user } = await currentAuthedUser();
  if (!user) return fail("You're signed out. Sign in and try again.");

  if (!tokenEncryptionReady()) {
    return fail(
      "Vault encryption key (CHANNEL_TOKEN_KEY) is not configured on this deployment yet."
    );
  }

  const channel = input.channel as Channel;
  if (!CHANNELS.includes(channel) || !VAULT_CHANNELS.includes(channel)) {
    return fail("Unsupported marketplace channel.");
  }

  const loginIdentifier = input.loginIdentifier.trim();
  if (!loginIdentifier || loginIdentifier.length > 254) {
    return fail("Enter the email or username you use to sign in.");
  }

  const admin = supabaseAdmin();
  const { data: existing } = await admin
    .from("vault_credentials")
    .select("id, password_enc, totp_secret_enc, has_totp")
    .eq("user_id", user.id)
    .eq("channel", channel)
    .maybeSingle();

  const rawPassword = input.password ?? "";
  let passwordEnc: string;
  if (rawPassword) {
    if (rawPassword.length < 2 || rawPassword.length > 512) {
      return fail("Enter your marketplace password.");
    }
    passwordEnc = encryptToken(rawPassword);
  } else if (existing?.password_enc) {
    passwordEnc = existing.password_enc as string;
  } else {
    return fail("Enter your marketplace password.");
  }

  let totpEnc: string | null = existing?.totp_secret_enc
    ? (existing.totp_secret_enc as string)
    : null;
  let hasTotp = Boolean(existing?.has_totp && totpEnc);

  if (input.clearTotp) {
    totpEnc = null;
    hasTotp = false;
  } else if (input.totpSecret && input.totpSecret.trim()) {
    const cleaned = parseTotpSecret(input.totpSecret);
    if (!cleaned) {
      return fail(
        "Authenticator key must be a valid Base32 secret (at least 16 characters) or otpauth:// URI."
      );
    }
    totpEnc = encryptToken(cleaned);
    hasTotp = true;
  }

  const now = new Date().toISOString();

  const { queued, hasReadyNode } = await queueOneTimeSignIn(user.id, channel);
  const nextStatus: VaultSessionStatus = hasReadyNode && queued ? "signing_in" : "saved";

  const { error } = await admin.from("vault_credentials").upsert(
    {
      user_id: user.id,
      channel,
      login_identifier: loginIdentifier,
      password_enc: passwordEnc,
      totp_secret_enc: totpEnc,
      has_totp: hasTotp,
      session_status: nextStatus,
      last_error: null,
      updated_at: now,
    },
    { onConflict: "user_id,channel" }
  );

  if (error) return fail(`Couldn't save ${CHANNEL_LABEL[channel]} login: ${error.message}`);

  revalidatePath("/vault");
  revalidatePath("/settings");
  revalidatePath("/");
  return { ok: true, status: nextStatus, hasReadyNode };
}

export async function triggerVaultSignIn(
  channelRaw: string,
  verificationCode?: string
): Promise<{ ok: true; status: VaultSessionStatus; hasReadyNode: boolean } | ActionErr> {
  const { user } = await currentAuthedUser();
  if (!user) return fail("You're signed out.");

  const channel = channelRaw as Channel;
  if (!CHANNELS.includes(channel)) return fail("Unknown marketplace.");

  const cleanCode = (verificationCode ?? "").replace(/\s+/g, "");
  if (cleanCode && !/^\d{4,8}$/.test(cleanCode)) {
    return fail("Verification code should be 4–8 digits.");
  }

  const admin = supabaseAdmin();
  const { data: existing } = await admin
    .from("vault_credentials")
    .select("id")
    .eq("user_id", user.id)
    .eq("channel", channel)
    .maybeSingle();

  if (!existing) {
    return fail(`Save your ${CHANNEL_LABEL[channel]} login first.`);
  }

  const { queued, hasReadyNode } = await queueOneTimeSignIn(user.id, channel, {
    verificationCode: cleanCode || null,
    resume2fa: Boolean(cleanCode),
  });
  const nextStatus: VaultSessionStatus = hasReadyNode && queued ? "signing_in" : "saved";

  await admin
    .from("vault_credentials")
    .update({
      session_status: nextStatus,
      last_error: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", existing.id)
    .eq("user_id", user.id);

  revalidatePath("/vault");
  revalidatePath("/settings");
  revalidatePath("/");
  return { ok: true, status: nextStatus, hasReadyNode };
}

export async function deleteVaultCredential(
  channelRaw: string
): Promise<{ ok: true } | ActionErr> {
  const { supabase, user } = await currentAuthedUser();
  if (!user) return fail("You're signed out.");

  const channel = channelRaw as Channel;
  if (!CHANNELS.includes(channel)) return fail("Unknown marketplace.");

  const { error } = await supabase
    .from("vault_credentials")
    .delete()
    .eq("channel", channel);

  if (error) return fail(error.message);

  // Cancel any queued sign-in task for the removed account.
  await supabaseAdmin()
    .from("node_tasks")
    .update({ status: "cancelled", finished_at: new Date().toISOString() })
    .eq("user_id", user.id)
    .eq("kind", "sign_in")
    .eq("channel", channel)
    .in("status", ["queued", "running"]);

  revalidatePath("/vault");
  revalidatePath("/settings");
  revalidatePath("/");
  return { ok: true };
}
