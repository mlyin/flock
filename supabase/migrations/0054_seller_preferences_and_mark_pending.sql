-- 0054_seller_preferences_and_mark_pending.sql
-- Add persistent seller notification preferences and standing rules on
-- `sms_contacts`, and add `'mark_pending'` to `node_task_kind` for Facebook
-- Marketplace deal closing.

alter table sms_contacts
  add column if not exists notify_mode text not null default 'all'
    check (notify_mode in ('deals_only', 'all')),
  add column if not exists notify_on_replies boolean not null default true,
  add column if not exists saved_rules text[] not null default '{}';

alter type node_task_kind add value if not exists 'mark_pending';

grant update (
  display_name,
  use_house_node,
  default_channels,
  auto_negotiate,
  notify_mode,
  notify_on_replies,
  saved_rules
) on sms_contacts to authenticated;
