-- Add 'sign_in' task kind so a browser node can claim one-time Vault sign-in
-- tasks and persist marketplace cookies inside its Chromium profile.
--
-- Kept in its own migration because Postgres refuses to use a newly added enum
-- value in the same transaction that created it.

alter type node_task_kind add value if not exists 'sign_in';
