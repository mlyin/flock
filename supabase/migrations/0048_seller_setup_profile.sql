-- Extend `seller_identities` with one-time recurring seller setup fields
-- (phone, default floor percentage, and standing shipping note) so a seller
-- enters their basics once and Flock reuses them across marketplace signups,
-- shipping labels, listing defaults, and auto-negotiation floors.

alter table seller_identities
  add column if not exists phone text,
  add column if not exists default_floor_pct int not null default 80
    check (default_floor_pct between 40 and 99),
  add column if not exists shipping_note text;
