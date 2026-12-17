-- 0051_prioritize_signin_tasks.sql
-- Prioritize interactive sign_in tasks ahead of background inbox syncs and add
-- a fast-lane claim RPC for non-blocking `open_login` tab switches in CloudBrowserModal.

create or replace function claim_node_tasks(
  p_user uuid,
  p_node uuid,
  p_limit integer
)
returns setof node_tasks
language sql
as $$
  update node_tasks
     set status = 'running',
         node_id = p_node,
         claimed_at = now(),
         attempts = attempts + 1
   where id in (
     select t.id
       from node_tasks t
      where t.user_id = p_user
        and (
          t.status = 'queued'
          or (t.status = 'running' and t.claimed_at < now() - interval '30 minutes')
        )
        and t.attempts < 3
      order by
        case
          when t.kind = 'sign_in' and coalesce(t.payload->>'mode', '') = 'open_login' then 0
          when t.kind = 'sign_in' then 1
          when t.kind = 'create_account' then 2
          when t.kind = 'delist' then 3
          when t.kind = 'reply' then 4
          when t.kind = 'comps' then 5
          when t.kind = 'import_closet' then 6
          when t.kind in ('refresh_listing', 'send_offers', 'share_closet') then 7
          when t.kind = 'sync_inbox' then 9
          else 8
        end,
        t.requested_at
      limit p_limit
        for update of t skip locked
   )
  returning *;
$$;

revoke all on function claim_node_tasks(uuid, uuid, integer) from public;
revoke all on function claim_node_tasks(uuid, uuid, integer) from anon;
revoke all on function claim_node_tasks(uuid, uuid, integer) from authenticated;
grant execute on function claim_node_tasks(uuid, uuid, integer) to service_role;

-- Dedicated fast-lane claim for lightweight `sign_in` (`mode = 'open_login'`)
-- tasks so worker.mjs can open Vinted/Poshmark/Mercari login tabs immediately
-- without waiting behind a long-running Gemini pixel loop.
create or replace function claim_signin_tasks(
  p_user uuid,
  p_node uuid,
  p_limit integer
)
returns setof node_tasks
language sql
as $$
  update node_tasks
     set status = 'running',
         node_id = p_node,
         claimed_at = now(),
         attempts = attempts + 1
   where id in (
     select t.id
       from node_tasks t
      where t.user_id = p_user
        and t.kind = 'sign_in'
        and coalesce(t.payload->>'mode', '') = 'open_login'
        and (
          t.status = 'queued'
          or (t.status = 'running' and t.claimed_at < now() - interval '5 minutes')
        )
        and t.attempts < 3
      order by t.requested_at
      limit p_limit
        for update of t skip locked
   )
  returning *;
$$;

revoke all on function claim_signin_tasks(uuid, uuid, integer) from public;
revoke all on function claim_signin_tasks(uuid, uuid, integer) from anon;
revoke all on function claim_signin_tasks(uuid, uuid, integer) from authenticated;
grant execute on function claim_signin_tasks(uuid, uuid, integer) to service_role;
