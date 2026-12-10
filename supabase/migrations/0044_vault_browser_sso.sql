-- Support zero-password Google / Apple SSO sessions alongside encrypted
-- password logins in `vault_credentials`.
--
-- For `auth_method = 'browser_session'`, no password is stored (`password_enc`
-- is NULL); the seller signs in once inside their persistent cloud Chromium
-- container via Google / Apple / passkey and cookies stay cached on disk.

alter table vault_credentials
  add column if not exists auth_method text not null default 'password'
    check (auth_method in ('password', 'browser_session'));

alter table vault_credentials
  alter column password_enc drop not null;

-- Allow 'awaiting_browser' while the seller finishes Google / Apple SSO in their cloud browser tab.
alter table vault_credentials
  drop constraint if exists vault_credentials_session_status_check;

alter table vault_credentials
  add constraint vault_credentials_session_status_check
    check (session_status in ('saved', 'signing_in', 'awaiting_browser', 'connected', 'needs_2fa', 'failed'));

-- Keep secret columns (password_enc, totp_secret_enc) strictly revoked from authenticated/anon.
grant select (auth_method) on vault_credentials to authenticated;
