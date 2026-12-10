-- Encrypted Marketplace Login Vault (Instinct-style one-time sign-in).
--
-- Security boundary (matching 0030_channel_token_grants.sql & 0037_nodes.sql):
--   1. `password_enc` and `totp_secret_enc` store AES-256-GCM ciphertext from
--      `lib/secrets.ts` under `CHANNEL_TOKEN_KEY` (held outside Postgres).
--   2. Column-level grants revoke BOTH secret columns from `authenticated` and
--      `anon`. A signed-in browser session can only read non-secret metadata
--      (channel, login_identifier, session_status, timestamps) and delete rows.
--   3. All writes run server-side under service_role (`app/vault-actions.ts`),
--      and decryption happens strictly server-side inside `/api/ext/vault/fill`
--      for a verified ready browser node holding an active running job/task.
--   4. The AI model never sees raw passwords in prompts or chat.

create table if not exists vault_credentials (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users (id) on delete cascade,
  channel          channel not null,
  login_identifier text not null,
  password_enc     text not null,
  totp_secret_enc  text,
  has_totp         boolean not null default false,
  session_status   text not null default 'saved'
                   check (session_status in ('saved', 'signing_in', 'connected', 'needs_2fa', 'failed')),
  last_login_at    timestamptz,
  last_error       text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (user_id, channel)
);

create index if not exists vault_credentials_user_idx
  on vault_credentials (user_id, updated_at desc);

alter table vault_credentials enable row level security;

create policy "own vault credentials" on vault_credentials
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

revoke all on vault_credentials from anon;
revoke all on vault_credentials from authenticated;

grant select (
  id,
  user_id,
  channel,
  login_identifier,
  has_totp,
  session_status,
  last_login_at,
  last_error,
  created_at,
  updated_at
) on vault_credentials to authenticated;

grant delete on vault_credentials to authenticated;

-- Only one open sign_in task per user + channel at a time.
create unique index if not exists node_tasks_one_open_signin_per_channel
  on node_tasks (user_id, channel)
  where kind = 'sign_in' and channel is not null and status in ('queued', 'running');

comment on table vault_credentials is
  'Encrypted marketplace logins for one-time cloud-browser sign-in. Secrets are AES-256-GCM ciphertext and revoked from authenticated/anon.';
comment on column vault_credentials.password_enc is
  'AES-256-GCM ciphertext from lib/secrets.ts. Never selectable by authenticated/anon; decrypted only server-side for blind-fill.';
comment on column vault_credentials.totp_secret_enc is
  'Optional AES-256-GCM encrypted Base32 TOTP secret for hands-free 2FA code entry. Never selectable by authenticated/anon.';
