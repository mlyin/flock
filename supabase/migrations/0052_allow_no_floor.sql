-- 0052_allow_no_floor.sql
-- Allow `default_floor_pct = 0` on `seller_identities` to represent
-- "No floor — let scheduled daily price drops run freely down to $1".

alter table seller_identities
  drop constraint if exists seller_identities_default_floor_pct_check;

alter table seller_identities
  add constraint seller_identities_default_floor_pct_check
  check (default_floor_pct = 0 or default_floor_pct between 40 and 99);
