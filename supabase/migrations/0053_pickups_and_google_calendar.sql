-- 0053_pickups_and_google_calendar.sql
-- Store finalized local pickup appointments (surfaced in ICS calendar feeds and
-- synced directly to Google Calendar) and encrypted Google Calendar OAuth
-- refresh tokens (refresh_token_enc strictly revoked from anon/authenticated).

create table if not exists pickup_events (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users (id) on delete cascade,
  item_id          uuid references items (id) on delete set null,
  message_id       uuid references messages (id) on delete set null,
  channel          text not null,
  buyer_handle     text not null,
  item_title       text not null,
  pickup_address   text not null,
  scheduled_at     timestamptz not null,
  duration_minutes int not null default 30 check (duration_minutes between 10 and 240),
  status           text not null default 'confirmed'
                   check (status in ('confirmed', 'completed', 'cancelled')),
  google_event_id  text,
  google_event_link text,
  notes            text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index if not exists pickup_events_user_sched_idx
  on pickup_events (user_id, scheduled_at desc);

alter table pickup_events enable row level security;

create policy "own pickup events" on pickup_events
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

revoke all on pickup_events from anon;
revoke all on pickup_events from authenticated;
grant select, update (status, notes, updated_at), delete on pickup_events to authenticated;

create table if not exists google_calendar_connections (
  user_id           uuid primary key references auth.users (id) on delete cascade,
  email             text,
  calendar_id       text not null default 'primary',
  refresh_token_enc text not null,
  connected_at      timestamptz not null default now(),
  last_error        text,
  updated_at        timestamptz not null default now()
);

alter table google_calendar_connections enable row level security;

create policy "own google calendar connection" on google_calendar_connections
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

revoke all on google_calendar_connections from anon;
revoke all on google_calendar_connections from authenticated;
grant select (user_id, email, calendar_id, connected_at, last_error, updated_at)
  on google_calendar_connections to authenticated;
grant delete on google_calendar_connections to authenticated;
