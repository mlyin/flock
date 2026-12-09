-- Text-to-sell (Rid.me-style SMS/MMS intake), house browser node routing,
-- and non-fill node tasks (sold comps, buyer replies, cross-channel delist).
--
-- Design boundary:
--   1. House-account mode by default: a phone number texting in creates items
--      under FLOCK_HOUSE_USER_ID and tags items.sms_seller_phone with the
--      sender's E.164 number so every publish, buyer offer, and sale routes
--      status updates back to that phone.
--   2. Personal-node opt-in: a seller can switch to their own isolated user_id
--      and browser node at any time ("connect my accounts"), keeping strict
--      tenant isolation across auth.users.
--   3. All Twilio webhook writes and node task claims run under service_role;
--      authenticated browser sessions only read their own rows and may never
--      flip is_house, forge inbound SMS, or claim tasks.

alter table nodes add column if not exists is_house boolean not null default false;

create unique index if not exists nodes_one_active_house_idx
  on nodes (is_house)
  where is_house = true and status in ('provisioning', 'ready', 'paused');

alter table items add column if not exists sms_seller_phone text;

create index if not exists items_sms_seller_phone_idx
  on items (user_id, sms_seller_phone)
  where sms_seller_phone is not null;

-- Phone -> Flock owner mapping and per-seller SMS defaults.
create table if not exists sms_contacts (
  id               uuid primary key default gen_random_uuid(),
  phone            text not null unique,
  user_id          uuid not null references auth.users (id) on delete cascade,
  display_name     text,
  use_house_node   boolean not null default true,
  default_channels channel[] not null default array['depop', 'facebook', 'ebay', 'mercari', 'vinted', 'grailed']::channel[],
  auto_negotiate   boolean not null default true,
  created_at       timestamptz not null default now(),
  last_inbound_at  timestamptz
);

alter table sms_contacts enable row level security;

create policy "own sms contacts" on sms_contacts
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

revoke all on sms_contacts from anon;
revoke all on sms_contacts from authenticated;
grant select on sms_contacts to authenticated;
grant update (display_name, use_house_node, default_channels, auto_negotiate) on sms_contacts to authenticated;

-- One conversation per item being listed/sold via SMS.
create table if not exists sms_sessions (
  id                    uuid primary key default gen_random_uuid(),
  phone                 text not null,
  user_id               uuid not null references auth.users (id) on delete cascade,
  item_id               uuid references items (id) on delete set null,
  stage                 text not null default 'collecting'
                        check (stage in ('collecting', 'clarifying', 'confirming', 'queued', 'listed', 'sold', 'cancelled')),
  pending_photo_ids     uuid[] not null default '{}',
  pending_questions     jsonb not null default '[]'::jsonb,
  suggested_price       numeric(10, 2),
  floor_price           numeric(10, 2),
  channels              channel[] not null default array['depop', 'facebook', 'ebay', 'mercari', 'vinted', 'grailed']::channel[],
  last_offer_message_id uuid references messages (id) on delete set null,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

create index if not exists sms_sessions_phone_idx
  on sms_sessions (phone, updated_at desc);

create index if not exists sms_sessions_item_idx
  on sms_sessions (item_id)
  where item_id is not null;

alter table sms_sessions enable row level security;

create policy "own sms sessions" on sms_sessions
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

revoke all on sms_sessions from anon;
revoke all on sms_sessions from authenticated;
grant select on sms_sessions to authenticated;

-- Full inbound/outbound SMS audit log; twilio_sid deduplicates webhook retries.
create table if not exists sms_messages (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users (id) on delete cascade,
  session_id uuid references sms_sessions (id) on delete set null,
  phone      text not null,
  direction  text not null check (direction in ('inbound', 'outbound')),
  twilio_sid text unique,
  body       text,
  media_urls jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists sms_messages_phone_idx
  on sms_messages (phone, created_at desc);

alter table sms_messages enable row level security;

create policy "own sms messages" on sms_messages
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

revoke all on sms_messages from anon;
revoke all on sms_messages from authenticated;
grant select on sms_messages to authenticated;

-- Generalized node work queue: sold-comp lookups, buyer replies, auto-delist,
-- and on-demand inbox syncs. Follows the exact SKIP LOCKED + stale-reclaim
-- discipline of fill_jobs (0038).
do $$
begin
  if not exists (select 1 from pg_type where typname = 'node_task_kind') then
    create type node_task_kind as enum ('comps', 'reply', 'delist', 'sync_inbox');
  end if;
  if not exists (select 1 from pg_type where typname = 'node_task_status') then
    create type node_task_status as enum ('queued', 'running', 'done', 'needs_seller', 'failed', 'cancelled');
  end if;
end $$;

create table if not exists node_tasks (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users (id) on delete cascade,
  node_id      uuid references nodes (id) on delete set null,
  kind         node_task_kind not null,
  channel      channel,
  item_id      uuid references items (id) on delete cascade,
  listing_id   uuid references listings (id) on delete cascade,
  message_id   uuid references messages (id) on delete set null,
  payload      jsonb not null default '{}'::jsonb,
  status       node_task_status not null default 'queued',
  attempts     integer not null default 0,
  result       jsonb,
  error        text,
  requested_at timestamptz not null default now(),
  claimed_at   timestamptz,
  finished_at  timestamptz
);

create index if not exists node_tasks_user_open_idx
  on node_tasks (user_id, requested_at)
  where status in ('queued', 'running', 'needs_seller');

create unique index if not exists node_tasks_one_open_reply_per_msg
  on node_tasks (message_id)
  where kind = 'reply' and message_id is not null and status in ('queued', 'running');

create unique index if not exists node_tasks_one_open_delist_per_listing
  on node_tasks (listing_id)
  where kind = 'delist' and listing_id is not null and status in ('queued', 'running');

alter table node_tasks enable row level security;

create policy "own node tasks" on node_tasks
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

revoke all on node_tasks from anon;
revoke all on node_tasks from authenticated;
grant select on node_tasks to authenticated;

create or replace function claim_node_tasks(
  p_user uuid,
  p_node uuid,
  p_limit integer
)
returns setof node_tasks
language sql
as $$
  update node_tasks
     set status = 'running',
         node_id = p_node,
         claimed_at = now(),
         attempts = attempts + 1
   where id in (
     select t.id
       from node_tasks t
      where t.user_id = p_user
        and (
          t.status = 'queued'
          or (t.status = 'running' and t.claimed_at < now() - interval '30 minutes')
        )
        and t.attempts < 3
      order by t.requested_at
      limit p_limit
        for update of t skip locked
   )
  returning *;
$$;

revoke all on function claim_node_tasks(uuid, uuid, integer) from public;
revoke all on function claim_node_tasks(uuid, uuid, integer) from anon;
revoke all on function claim_node_tasks(uuid, uuid, integer) from authenticated;
grant execute on function claim_node_tasks(uuid, uuid, integer) to service_role;

comment on table sms_contacts is
  'Maps E.164 phone numbers to Flock owner accounts for Rid.me-style SMS/MMS intake and house-vs-personal browser node routing.';
comment on table sms_sessions is
  'Per-item SMS intake, pricing confirmation, and buyer-offer escalation state.';
comment on table sms_messages is
  'Inbound and outbound Twilio SMS/MMS audit log; twilio_sid deduplicates webhook retries.';
comment on table node_tasks is
  'Non-fill work claimed by a browser node: eBay sold-comp reads, marketplace buyer replies, cross-channel delists, and inbox syncs.';
