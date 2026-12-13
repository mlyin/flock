-- Managed House Selling for the web onboarding path.
--
-- A seller who picks "use Flock's managed house accounts" opts into having
-- their listings filled by the shared house browser node (FLOCK_HOUSE_USER_ID
-- / nodes.is_house) instead of creating their own marketplace accounts, so
-- they skip signup CAPTCHAs/OTPs entirely.
--
-- Design (see lib/house.ts):
--   * items, listings and fill_jobs STAY under the seller's own user_id, so
--     tenant isolation, the seller's own closet, and the existing sales/fees
--     net-proceeds math all keep working unchanged. (Re-homing rows under the
--     house user — the SMS approach — would hide the seller's closet from
--     their own auth.uid()-scoped dashboard and would leak other house
--     sellers' rows, so it is deliberately NOT used for the web.)
--   * The house node is granted a narrow, opt-in cross-claim of ONLY those
--     users' fill_jobs, and only when the claiming node is itself the house
--     node (nodes.is_house = true). No other node can cross-claim.
--   * Seller attribution for payout/reconciliation is profiles.seller_contact.
--
-- Server-write only: the opt-in runs through app/identity-actions.ts under the
-- service role (supabaseAdmin), so no new UPDATE grant is issued to the
-- authenticated role. The seller can still read their own row via the existing
-- "own profile" RLS policy and SELECT grant.

alter table profiles
  add column if not exists house_selling boolean not null default false,
  add column if not exists seller_contact text;

create index if not exists profiles_house_selling_idx
  on profiles (id)
  where house_selling = true;

comment on column profiles.house_selling is
  'Seller opted into Managed House Selling: their fill_jobs are claimed by the shared house node (FLOCK_HOUSE_USER_ID). Written only by app/identity-actions.ts under the service role.';
comment on column profiles.seller_contact is
  'Seller attribution (email or E.164 phone) for payout/reconciliation while house selling. Written only by app/identity-actions.ts under the service role.';

-- Widen claim_fill_jobs (originally 0038) with the house cross-claim. p_user
-- is the node owner resolved from the bearer token; p_node is the claiming
-- node. The extra branch only opens when the claiming node IS the active
-- house node and the job's owner opted into house selling — everything else
-- is byte-for-byte the 0038 behaviour, and the RLS/grants around the function
-- are unchanged (service_role only).
create or replace function claim_fill_jobs(
  p_user uuid,
  p_node uuid,
  p_limit integer,
  p_auto_submit boolean,
  p_auto_channels channel[]
)
returns setof fill_jobs
language sql
as $$
  update fill_jobs
     set status = 'running',
         node_id = p_node,
         claimed_at = now(),
         attempts = attempts + 1,
         auto_submit = (p_auto_submit and channel = any (p_auto_channels))
   where id in (
     select j.id
       from fill_jobs j
       join listings l on l.id = j.listing_id
      where (
             j.user_id = p_user
             or (
               -- House node cross-claim: the claiming node must be the active
               -- house node owned by p_user, and the job's owner must have
               -- opted into Managed House Selling.
               exists (
                 select 1
                   from nodes n
                  where n.id = p_node
                    and n.user_id = p_user
                    and n.is_house = true
                    and n.status in ('provisioning', 'ready', 'paused')
               )
               and exists (
                 select 1
                   from profiles pf
                  where pf.id = j.user_id
                    and pf.house_selling = true
               )
             )
           )
         and (
           j.status = 'queued'
           or (j.status = 'running' and j.claimed_at < now() - interval '30 minutes')
         )
         and j.attempts < 3
         and l.status = 'draft'
       order by j.requested_at
       limit p_limit
         for update of j skip locked
   )
  returning *;
$$;
