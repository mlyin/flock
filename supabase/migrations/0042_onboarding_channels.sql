-- First-time marketplace onboarding preferences (web + iMessage).
--
-- Keeps chosen selling marketplaces synced between the web onboarding picker
-- and conversational iMessage onboarding ("Hey! Where do you want to sell?").

alter table profiles
  add column if not exists preferred_channels channel[] not null default '{}'::channel[],
  add column if not exists onboarded_at timestamptz;

grant update (preferred_channels, onboarded_at) on profiles to authenticated;

alter table sms_contacts
  add column if not exists onboarding_stage text not null default 'ask_channels'
  check (onboarding_stage in ('ask_channels', 'done'));
