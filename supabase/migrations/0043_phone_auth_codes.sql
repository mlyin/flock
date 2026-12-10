-- One-time 6-digit iMessage / SMS sign-in codes for passwordless browser auth.
-- Service-role only: hashes are never readable or writable by browser sessions.

create table if not exists public.phone_auth_codes (
  id uuid primary key default gen_random_uuid(),
  phone text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  code_hash text not null,
  attempts int not null default 0,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists phone_auth_codes_phone_idx
  on public.phone_auth_codes (phone, created_at desc);

alter table public.phone_auth_codes enable row level security;

-- Deny all direct PostgREST access (service-role bypasses RLS).
revoke all on table public.phone_auth_codes from public, anon, authenticated;
