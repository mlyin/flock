-- Allow daily scheduled auto-markdowns (`price_drop_every_days = 1`) so sellers
-- can automatically drop prices every day down to their floor and get pinged.

alter table automation_rules
  drop constraint if exists automation_rules_price_drop_every_days_check;

alter table automation_rules
  add constraint automation_rules_price_drop_every_days_check
  check (price_drop_every_days between 1 and 90);
