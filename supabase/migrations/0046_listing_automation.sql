-- Listing Autopilot: auto-refresh/relist, closet sharing/bumping, Offer-to-Likers,
-- scheduled floor-safe markdowns, smart negotiation thresholds, and audit log.
--
-- Security boundary:
--   1. Every new table has row-level security enabled with strict owner policies
--      (auth.uid() = user_id) and zero anon access.
--   2. `automation_rules` is seller-editable for their own row.
--   3. `automation_runs` is an append-only audit feed readable by its owner;
--      writes run server-side via service_role alongside `node_tasks` queuing.
--   4. New `node_task_kind` enum values are added idempotently and are not
--      referenced inside this transaction (Postgres refuses using newly added
--      enum values within the same transaction block).

create table if not exists automation_rules (
  user_id                   uuid primary key references auth.users (id) on delete cascade,
  auto_refresh_enabled      boolean not null default false,
  refresh_interval_days     integer not null default 7 check (refresh_interval_days between 1 and 90),
  auto_share_enabled        boolean not null default false,
  share_cadence_hours       integer not null default 6 check (share_cadence_hours between 1 and 72),
  auto_offer_likers_enabled boolean not null default false,
  offer_discount_pct        integer not null default 10 check (offer_discount_pct between 5 and 50),
  offer_shipping_discount   boolean not null default false,
  auto_price_drop_enabled   boolean not null default false,
  price_drop_pct            integer not null default 5 check (price_drop_pct between 1 and 40),
  price_drop_every_days     integer not null default 14 check (price_drop_every_days between 3 and 90),
  auto_negotiate_enabled    boolean not null default true,
  auto_accept_pct_of_ask    integer not null default 92 check (auto_accept_pct_of_ask between 50 and 100),
  auto_delist_on_sale       boolean not null default true,
  last_run_at               timestamptz,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now()
);

alter table automation_rules enable row level security;

drop policy if exists "own automation rules" on automation_rules;
create policy "own automation rules" on automation_rules
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

revoke all on automation_rules from anon;
grant select, insert, update, delete on automation_rules to authenticated;

drop trigger if exists automation_rules_touch on automation_rules;
create trigger automation_rules_touch before update on automation_rules
  for each row execute function touch_updated_at();

create table if not exists automation_runs (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users (id) on delete cascade,
  kind       text not null check (
               kind in (
                 'refresh_listing',
                 'share_closet',
                 'send_offers',
                 'price_drop',
                 'auto_negotiate',
                 'auto_delist'
               )
             ),
  channel    channel,
  item_id    uuid references items (id) on delete set null,
  listing_id uuid references listings (id) on delete set null,
  status     text not null default 'queued' check (status in ('queued', 'done', 'skipped', 'failed')),
  summary    text not null,
  created_at timestamptz not null default now()
);

create index if not exists automation_runs_user_created_idx
  on automation_runs (user_id, created_at desc);

alter table automation_runs enable row level security;

drop policy if exists "own automation runs" on automation_runs;
create policy "own automation runs" on automation_runs
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

revoke all on automation_runs from anon;
revoke all on automation_runs from authenticated;
grant select on automation_runs to authenticated;

-- Track per-listing autopilot freshness so refresh & OTL cadences never spam.
alter table listings add column if not exists last_refreshed_at timestamptz;
alter table listings add column if not exists last_offer_sent_at timestamptz;

-- Extend node_tasks.kind (Postgres enum `node_task_kind` from 0039/0040) so
-- cloud browser nodes can claim account-creation and listing-autopilot tasks.
-- Drop legacy check constraint if present on custom environments.
alter table node_tasks drop constraint if exists node_tasks_kind_check;

alter type node_task_kind add value if not exists 'create_account';
alter type node_task_kind add value if not exists 'refresh_listing';
alter type node_task_kind add value if not exists 'send_offers';
alter type node_task_kind add value if not exists 'share_closet';

comment on table automation_rules is
  'Per-seller Listing Autopilot settings: refresh/relist cadence, closet sharing, floor-protected Offer-to-Likers, scheduled markdowns, and smart negotiation controls.';
comment on table automation_runs is
  'Append-only audit trail of Listing Autopilot runs queued or applied for each seller.';
