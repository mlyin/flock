-- Seller Identities, Per-Marketplace Managed Alias Emails, and Alias Inbox.
--
-- Security & compliance boundary:
--   1. Every table enables Row Level Security with strict owner isolation
--      (`auth.uid() = user_id`) so `npm run audit:db` passes with 0 violations.
--   2. Passwords NEVER live in these tables — generated passwords for assisted
--      account creation are encrypted via AES-256-GCM and stored solely in
--      `vault_credentials.password_enc` (revoked from `authenticated`/`anon`).
--   3. `alias_inbox_messages` grants SELECT, DELETE, and UPDATE(read_at) only
--      to `authenticated`; inserts arrive exclusively via service_role from
--      `/api/inbound/email` so sessions cannot forge inbound verification codes
--      or sale alerts.
--   4. Does NOT modify `node_tasks` constraints/enums (handled in 0046).

create table if not exists seller_identities (
  user_id           uuid primary key references auth.users (id) on delete cascade,
  handle            text not null unique
                    check (handle ~ '^[a-z0-9]{3,24}$'),
  display_name      text,
  bio               text,
  forward_email     text,
  alias_domain      text not null default 'mail.sellonflock.com',
  ship_from_zip     text,
  auto_forward_mail boolean not null default true,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

alter table seller_identities enable row level security;

create policy "own seller identity" on seller_identities
  for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

revoke all on seller_identities from anon;
revoke all on seller_identities from authenticated;
grant select, insert, update, delete on seller_identities to authenticated;

create table if not exists marketplace_aliases (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references auth.users (id) on delete cascade,
  channel            channel not null,
  alias_email        text not null unique,
  status             text not null default 'provisioned'
                     check (status in ('provisioned', 'creating', 'awaiting_verification', 'active', 'paused', 'disabled')),
  forward_enabled    boolean not null default true,
  auto_extract_codes boolean not null default true,
  last_email_at      timestamptz,
  last_error         text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (user_id, channel)
);

create index if not exists marketplace_aliases_user_idx
  on marketplace_aliases (user_id, channel);

create unique index if not exists marketplace_aliases_email_lower_idx
  on marketplace_aliases (lower(alias_email));

alter table marketplace_aliases enable row level security;

create policy "own marketplace aliases" on marketplace_aliases
  for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

revoke all on marketplace_aliases from anon;
revoke all on marketplace_aliases from authenticated;
grant select, insert, update, delete on marketplace_aliases to authenticated;

create table if not exists alias_inbox_messages (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users (id) on delete cascade,
  channel        channel not null,
  alias_email    text not null,
  from_address   text not null,
  subject        text not null,
  snippet        text,
  extracted_code text,
  event_kind     text not null default 'other'
                 check (event_kind in ('verification', 'offer', 'sale', 'buyer_message', 'other')),
  read_at        timestamptz,
  received_at    timestamptz not null default now()
);

create index if not exists alias_inbox_messages_user_received_idx
  on alias_inbox_messages (user_id, received_at desc);

create index if not exists alias_inbox_messages_user_channel_idx
  on alias_inbox_messages (user_id, channel, received_at desc);

alter table alias_inbox_messages enable row level security;

create policy "read own alias inbox messages" on alias_inbox_messages
  for select
  using (auth.uid() = user_id);

create policy "update own alias inbox messages" on alias_inbox_messages
  for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "delete own alias inbox messages" on alias_inbox_messages
  for delete
  using (auth.uid() = user_id);

revoke all on alias_inbox_messages from anon;
revoke all on alias_inbox_messages from authenticated;
grant select, delete on alias_inbox_messages to authenticated;
grant update (read_at) on alias_inbox_messages to authenticated;

comment on table seller_identities is
  'Seller handle, profile defaults, and forwarding preferences for managed per-marketplace alias emails.';
comment on table marketplace_aliases is
  'Dedicated per-marketplace managed alias emails (<handle>.<channel>@<alias_domain>) with independent forwarding and 2FA code extraction.';
comment on table alias_inbox_messages is
  'Inbound marketplace emails captured per alias (verification codes, offers, sale alerts, buyer messages). Written exclusively by service_role.';
