/**
 * Proves what a signed-in seller can actually do to the database.
 *
 *   npm run audit:db
 *
 * Not a catalog read. Catalog reads are how the two holes this script now
 * guards got missed in the first place: `channel_accounts` carried a comment
 * saying its tokens were server-only while the policy said otherwise, and a
 * `revoke select (token_hash)` returned success without revoking anything,
 * because a column-level revoke cannot carve a hole out of a table-level
 * grant.
 *
 * So every check below actually performs the operation, as the `authenticated`
 * or `anon` role, with a forged `request.jwt.claims` — exactly the context
 * PostgREST builds for a request carrying the publishable key (with or without
 * a session). Everything runs inside a transaction that is always rolled back,
 * so the audit never changes a row.
 *
 * Exit 1 on any violation, so CI or an agent can run it unattended.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

for (const file of [".env.local", ".env"]) {
  const full = path.join(ROOT, file);
  if (!fs.existsSync(full)) continue;
  for (const line of fs.readFileSync(full, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
}

if (!process.env.SUPABASE_DB_URL) {
  console.error("SUPABASE_DB_URL is not set (see .env.example).");
  process.exit(1);
}

const client = new pg.Client({
  connectionString: process.env.SUPABASE_DB_URL,
  ssl: { rejectUnauthorized: false },
});
await client.connect();

const violations = [];
const notes = [];

/**
 * Run one statement as a specific PostgREST role (`authenticated` or `anon`)
 * and report what happened.
 *
 * Always rolled back. Three outcomes, not two, because conflating them is a
 * bug I wrote into the first version of this script: a read that returns
 * nothing because the table is EMPTY looks identical to one that returns
 * nothing because RLS filtered it, and only one of those is a security
 * property.
 *
 *   denied    — Postgres refused it. The grants did the work.
 *   filtered  — it ran, and row-level security left nothing behind.
 *   permitted — it ran and returned rows.
 *
 * `expect` is one of those three. "permitted" also accepts an empty result,
 * since a table nobody has written to yet cannot return rows — but it says so,
 * because a check that cannot fail is not evidence.
 */
async function asRole(role, claims, description, expect, sql, params = []) {
  await client.query("begin");
  await client.query(
    role === "anon" ? "set local role anon" : "set local role authenticated"
  );
  await client.query("select set_config('request.jwt.claims', $1, true)", [
    JSON.stringify(claims),
  ]);

  let outcome;
  let detail = "";
  try {
    const result = await client.query(sql, params);
    outcome = result.rowCount === 0 ? "filtered" : "permitted";
  } catch (error) {
    outcome = "denied";
    detail = error.message.split("\n")[0];
  }
  await client.query("rollback");

  // A statement that ran but had nothing to act on satisfies "permitted" —
  // the permission was there, the data wasn't.
  const vacuous = expect === "permitted" && outcome === "filtered";
  const ok = outcome === expect || vacuous;

  const mark = ok ? (vacuous ? "--  " : "ok  ") : "FAIL";
  const shown = vacuous ? "permitted (no rows to act on)" : outcome;
  console.log(`  ${mark} ${description.padEnd(46)} ${shown}${detail ? ` — ${detail}` : ""}`);

  if (vacuous) notes.push(`"${description}" had no rows to act on — check was vacuous`);
  if (!ok) violations.push(`${description}: expected ${expect}, got ${outcome}`);
}

function asSeller(userId, description, expect, sql, params = []) {
  return asRole(
    "authenticated",
    { sub: userId, role: "authenticated" },
    description,
    expect,
    sql,
    params
  );
}

function asAnon(description, expect, sql, params = []) {
  return asRole("anon", { role: "anon" }, description, expect, sql, params);
}

const { rows: profiles } = await client.query("select id from public.profiles limit 1");
if (profiles.length === 0) {
  console.error("No profile rows — sign in once so there is a seller to impersonate.");
  await client.end();
  process.exit(1);
}
const seller = profiles[0].id;

console.log("Billing columns are server-owned");
await asSeller(seller, "seller cannot set their own plan", "denied",
  "update public.profiles set plan = 'mutton' where id = $1 returning 1", [seller]);
await asSeller(seller, "seller cannot grant themselves beta", "denied",
  "update public.profiles set beta = true where id = $1 returning 1", [seller]);
await asSeller(seller, "seller cannot rewrite their stripe customer", "denied",
  "update public.profiles set stripe_customer_id = 'cus_x' where id = $1 returning 1", [seller]);
await asSeller(seller, "seller can still edit their display name", "permitted",
  "update public.profiles set display_name = display_name where id = $1 returning 1", [seller]);
await asSeller(seller, "seller can still read their own plan", "permitted",
  "select plan from public.profiles where id = $1", [seller]);
await asAnon("anon cannot read profiles", "denied",
  "select id from public.profiles limit 1");

// 0042: onboarding columns on profiles are seller-editable while billing
// columns (`plan`, `beta`, `stripe_customer_id`) stay strictly denied.
const { rows: onboardingCols } = await client.query(`
  select count(*)::int as n
  from information_schema.columns
  where table_schema = 'public'
    and table_name = 'profiles'
    and column_name in ('preferred_channels', 'onboarded_at')
`);
if (onboardingCols[0].n < 2) {
  notes.push("profiles onboarding columns not migrated yet — 0042 checks skipped");
  console.log("  --   profiles onboarding columns not migrated yet; skipped");
} else {
  await asSeller(seller, "seller can update preferred_channels", "permitted",
    "update public.profiles set preferred_channels = preferred_channels where id = $1 returning 1", [seller]);
  await asSeller(seller, "seller can update onboarded_at", "permitted",
    "update public.profiles set onboarded_at = coalesce(onboarded_at, now()) where id = $1 returning 1", [seller]);
  await asSeller(seller, "onboarding update still denies billing plan", "denied",
    "update public.profiles set preferred_channels = preferred_channels, plan = 'mutton' where id = $1 returning 1", [seller]);
}

// 0049: managed house selling columns on profiles are readable by the seller
// but strictly server-write only (service_role via app/identity-actions.ts).
const { rows: houseCols } = await client.query(`
  select count(*)::int as n
  from information_schema.columns
  where table_schema = 'public'
    and table_name = 'profiles'
    and column_name in ('house_selling', 'seller_contact')
`);
if (houseCols[0].n < 2) {
  notes.push("profiles house_selling columns not migrated yet — 0049 checks skipped");
  console.log("  --   profiles house_selling columns not migrated yet; skipped");
} else {
  await asSeller(seller, "seller can read own house_selling metadata", "permitted",
    "select house_selling, seller_contact from public.profiles where id = $1", [seller]);
  await asSeller(seller, "seller cannot directly toggle house_selling", "denied",
    "update public.profiles set house_selling = true where id = $1 returning 1", [seller]);
  await asSeller(seller, "seller cannot directly overwrite seller_contact", "denied",
    "update public.profiles set seller_contact = 'spoof@example.com' where id = $1 returning 1", [seller]);
}

console.log("\nCredentials are not readable from a session");
await asSeller(seller, "marketplace refresh_token unreadable", "denied",
  "select refresh_token from public.channel_accounts limit 1");
await asSeller(seller, "marketplace access_token unreadable", "denied",
  "select access_token from public.channel_accounts limit 1");
await asSeller(seller, "extension token_hash unreadable", "denied",
  "select token_hash from public.extension_tokens limit 1");
await asSeller(seller, "channel connection metadata readable", "permitted",
  "select channel, connected_at from public.channel_accounts limit 1");
await asSeller(seller, "paired device metadata readable", "permitted",
  "select id, label from public.extension_tokens limit 1");

const { rows: vaultTable } = await client.query(
  "select to_regclass('public.vault_credentials') is not null as vault"
);
if (!vaultTable[0].vault) {
  notes.push("vault_credentials not migrated yet — 0041/0044 checks skipped");
  console.log("  --   vault_credentials not migrated yet; skipped");
} else {
  await asSeller(seller, "vault password_enc unreadable", "denied",
    "select password_enc from public.vault_credentials limit 1");
  await asSeller(seller, "vault totp_secret_enc unreadable", "denied",
    "select totp_secret_enc from public.vault_credentials limit 1");
  await asSeller(seller, "vault direct insert denied", "denied",
    "insert into public.vault_credentials (user_id, channel, login_identifier, password_enc) values ($1, 'depop', 'x', 'y')", [seller]);
  await asSeller(seller, "vault direct update denied", "denied",
    "update public.vault_credentials set session_status = 'connected' where user_id = $1 returning 1", [seller]);
  await asAnon("vault credentials unreadable by anon", "denied",
    "select id from public.vault_credentials limit 1");
  await asSeller(seller, "vault metadata readable", "permitted",
    "select id, channel, login_identifier, session_status from public.vault_credentials where user_id = $1 limit 1", [seller]);

  // 0044: browser SSO auth_method is readable on own row while secrets and writes stay denied.
  const { rows: vaultAuthMethod } = await client.query(`
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'vault_credentials'
      and column_name = 'auth_method'
  `);
  if (vaultAuthMethod.length === 0) {
    notes.push("vault_credentials.auth_method not migrated yet — 0044 checks skipped");
    console.log("  --   vault_credentials.auth_method not migrated yet; skipped");
  } else {
    await asSeller(seller, "vault auth_method readable by owner", "permitted",
      "select id, auth_method from public.vault_credentials where user_id = $1 limit 1", [seller]);
    await asSeller(seller, "vault auth_method update denied", "denied",
      "update public.vault_credentials set auth_method = 'browser_session' where user_id = $1 returning 1", [seller]);
  }
}

console.log("\nPhone auth codes are strictly server-only");
// 0043: one-time 6-digit SMS/iMessage login code hashes must never be
// readable or writable by either authenticated sessions or anon.
const { rows: phoneAuthTable } = await client.query(
  "select to_regclass('public.phone_auth_codes') is not null as phone_auth_codes"
);
if (!phoneAuthTable[0].phone_auth_codes) {
  notes.push("phone_auth_codes not migrated yet — 0043 checks skipped");
  console.log("  --   phone_auth_codes not migrated yet; skipped");
} else {
  await asSeller(seller, "phone_auth_codes unreadable by seller", "denied",
    "select id, code_hash from public.phone_auth_codes limit 1");
  await asSeller(seller, "phone_auth_codes insert denied to seller", "denied",
    "insert into public.phone_auth_codes (phone, user_id, code_hash, expires_at) values ('+15550000000', $1, 'x', now() + interval '5 minutes')", [seller]);
  await asSeller(seller, "phone_auth_codes delete denied to seller", "denied",
    "delete from public.phone_auth_codes where user_id = $1 returning 1", [seller]);
  await asAnon("phone_auth_codes unreadable by anon", "denied",
    "select id from public.phone_auth_codes limit 1");
  await asAnon("phone_auth_codes insert denied to anon", "denied",
    "insert into public.phone_auth_codes (phone, user_id, code_hash, expires_at) values ('+15550000000', $1, 'x', now() + interval '5 minutes')", [seller]);
}

console.log("\nBrowser nodes: the session sees, asks, and nothing more");
// 0037 and 0038. The node's screen password is a credential; a job's status
// is the difference between "filled" and "published"; and the claim is the
// node's alone. Guarded so the audit still runs on a database that has not
// taken those migrations yet.
const { rows: nodeTables } = await client.query(
  "select to_regclass('public.nodes') as nodes, to_regclass('public.fill_jobs') as jobs"
);
if (!nodeTables[0].nodes || !nodeTables[0].jobs) {
  notes.push("nodes / fill_jobs not migrated yet — browser-node checks skipped");
  console.log("  --   nodes / fill_jobs not migrated yet; skipped");
} else {
  await asSeller(seller, "node screen password unreadable", "denied",
    "select password_enc from public.nodes limit 1");
  await asSeller(seller, "node metadata readable", "permitted",
    "select id, status, url from public.nodes where user_id = $1 limit 1", [seller]);
  await asSeller(seller, "node status not writable from a session", "denied",
    "update public.nodes set status = 'error' where user_id = $1 returning 1", [seller]);
  await asSeller(seller, "node address not writable from a session", "denied",
    "update public.nodes set url = 'https://x' where user_id = $1 returning 1", [seller]);
  await asSeller(seller, "node auto-submit writable by its owner", "permitted",
    "update public.nodes set auto_submit = auto_submit where user_id = $1 returning 1", [seller]);
  await asSeller(seller, "seller cannot claim fill jobs", "denied",
    "select * from public.claim_fill_jobs($1, null, 1, false, '{}'::channel[])", [seller]);
  await asSeller(seller, "seller cannot mark a fill published", "denied",
    "update public.fill_jobs set status = 'published' where user_id = $1 returning 1", [seller]);
  await asSeller(seller, "seller reads their own fill jobs", "permitted",
    "select id from public.fill_jobs where user_id = $1 limit 1", [seller]);
}

const { rows: smsTables } = await client.query(
  `select to_regclass('public.sms_contacts') is not null as contacts,
          to_regclass('public.node_tasks') is not null as tasks`
);
if (!smsTables[0].contacts || !smsTables[0].tasks) {
  notes.push("sms_contacts / node_tasks not migrated yet — SMS/node-task checks skipped");
  console.log("  --   sms_contacts / node_tasks not migrated yet; skipped");
} else {
  await asSeller(seller, "seller cannot designate a house node", "denied",
    "update public.nodes set is_house = true where user_id = $1 returning 1", [seller]);
  await asSeller(seller, "seller cannot claim node tasks", "denied",
    "select * from public.claim_node_tasks($1, null, 1)", [seller]);
  await asSeller(seller, "seller cannot insert fake node tasks", "denied",
    "insert into public.node_tasks (user_id, kind) values ($1, 'comps') returning 1", [seller]);
  await asSeller(seller, "seller reads their own node tasks", "permitted",
    "select id from public.node_tasks where user_id = $1 limit 1", [seller]);
  await asSeller(seller, "seller reads their own sms contacts", "permitted",
    "select id from public.sms_contacts where user_id = $1 limit 1", [seller]);
}

console.log("\nSeller identities and managed alias inbox");
// 0045: seller_identities and marketplace_aliases are owner-scoped with zero
// anon access; alias_inbox_messages is written exclusively by service_role so
// sessions cannot forge verification codes or sale alerts, and can only mark
// read_at or delete their own messages.
const { rows: identityTables } = await client.query(`
  select to_regclass('public.seller_identities') is not null as identities,
         to_regclass('public.marketplace_aliases') is not null as aliases,
         to_regclass('public.alias_inbox_messages') is not null as inbox
`);
if (!identityTables[0].identities) {
  notes.push("seller_identities not migrated yet — 0045 identity checks skipped");
  console.log("  --   seller_identities not migrated yet; skipped");
} else {
  await asSeller(seller, "seller reads own seller_identities", "permitted",
    "select user_id, handle from public.seller_identities where user_id = $1 limit 1", [seller]);
  await asAnon("seller_identities unreadable by anon", "denied",
    "select user_id from public.seller_identities limit 1");
}

if (!identityTables[0].aliases) {
  notes.push("marketplace_aliases not migrated yet — 0045 alias checks skipped");
  console.log("  --   marketplace_aliases not migrated yet; skipped");
} else {
  await asSeller(seller, "seller reads own marketplace_aliases", "permitted",
    "select id, channel, alias_email from public.marketplace_aliases where user_id = $1 limit 1", [seller]);
  await asAnon("marketplace_aliases unreadable by anon", "denied",
    "select id from public.marketplace_aliases limit 1");
}

if (!identityTables[0].inbox) {
  notes.push("alias_inbox_messages not migrated yet — 0045 inbox checks skipped");
  console.log("  --   alias_inbox_messages not migrated yet; skipped");
} else {
  await asSeller(seller, "seller reads own alias_inbox_messages", "permitted",
    "select id, subject, read_at from public.alias_inbox_messages where user_id = $1 limit 1", [seller]);
  await asSeller(seller, "seller can update own alias inbox read_at", "permitted",
    "update public.alias_inbox_messages set read_at = now() where user_id = $1 returning 1", [seller]);
  await asSeller(seller, "seller can delete own alias inbox messages", "permitted",
    "delete from public.alias_inbox_messages where user_id = $1 returning 1", [seller]);
  await asSeller(seller, "seller cannot insert alias inbox messages", "denied",
    "insert into public.alias_inbox_messages (user_id, channel, alias_email, from_address, subject) values ($1, 'depop', 'audit@mail.sellonflock.com', 'noreply@example.com', 'Code 123456') returning 1", [seller]);
  await asSeller(seller, "seller cannot edit alias inbox subject", "denied",
    "update public.alias_inbox_messages set subject = 'forged' where user_id = $1 returning 1", [seller]);
  await asSeller(seller, "seller cannot edit alias extracted_code", "denied",
    "update public.alias_inbox_messages set extracted_code = '999999' where user_id = $1 returning 1", [seller]);
  await asAnon("alias_inbox_messages unreadable by anon", "denied",
    "select id from public.alias_inbox_messages limit 1");
  await asAnon("alias_inbox_messages insert denied to anon", "denied",
    "insert into public.alias_inbox_messages (user_id, channel, alias_email, from_address, subject) values ($1, 'depop', 'audit@mail.sellonflock.com', 'noreply@example.com', 'forged')", [seller]);
}

console.log("\nListing automation rules and audit log");
// 0046: sellers own and edit their own automation_rules, while
// automation_runs is an append-only server-written audit feed.
const { rows: automationTables } = await client.query(`
  select to_regclass('public.automation_rules') is not null as rules,
         to_regclass('public.automation_runs') is not null as runs
`);
if (!automationTables[0].rules) {
  notes.push("automation_rules not migrated yet — 0046 rules checks skipped");
  console.log("  --   automation_rules not migrated yet; skipped");
} else {
  await asSeller(seller, "seller reads own automation_rules", "permitted",
    "select user_id, auto_delist_on_sale from public.automation_rules where user_id = $1 limit 1", [seller]);
  await asSeller(seller, "seller updates own automation_rules", "permitted",
    "update public.automation_rules set auto_refresh_enabled = auto_refresh_enabled where user_id = $1 returning 1", [seller]);
  await asAnon("automation_rules unreadable by anon", "denied",
    "select user_id from public.automation_rules limit 1");
}

if (!automationTables[0].runs) {
  notes.push("automation_runs not migrated yet — 0046 runs checks skipped");
  console.log("  --   automation_runs not migrated yet; skipped");
} else {
  await asSeller(seller, "seller reads own automation_runs", "permitted",
    "select id, kind, status from public.automation_runs where user_id = $1 limit 1", [seller]);
  await asSeller(seller, "seller cannot insert automation_runs", "denied",
    "insert into public.automation_runs (user_id, kind, summary) values ($1, 'auto_delist', 'audit probe') returning 1", [seller]);
  await asSeller(seller, "seller cannot update automation_runs", "denied",
    "update public.automation_runs set status = 'done' where user_id = $1 returning 1", [seller]);
  await asSeller(seller, "seller cannot delete automation_runs", "denied",
    "delete from public.automation_runs where user_id = $1 returning 1", [seller]);
  await asAnon("automation_runs unreadable by anon", "denied",
    "select id from public.automation_runs limit 1");
}

console.log("\nOrdinary inventory still works");
await asSeller(seller, "seller reads their own items", "permitted",
  "select id from public.items where user_id = $1 limit 1", [seller]);
await asSeller(seller, "seller reads their own listings", "permitted",
  "select id from public.listings where user_id = $1 limit 1", [seller]);

console.log("\nTenant isolation holds");
// The nightmare case, stated as a query: another seller's rows must be
// invisible even when named explicitly.
const { rows: others } = await client.query(
  "select id from public.profiles where id <> $1 limit 1",
  [seller]
);
if (others.length === 0) {
  notes.push("only one seller in this database — cross-tenant reads were not exercised");
  console.log("  --   only one seller exists; cross-tenant checks skipped");
} else {
  const other = others[0].id;
  const { rows: theirs } = await client.query(
    "select count(*)::int n from public.items where user_id = $1",
    [other]
  );
  if (theirs[0].n === 0) {
    notes.push(
      "the other seller owns no items, so the cross-tenant read below proves " +
        "nothing on its own — it would pass against an empty table too"
    );
  }
  await asSeller(seller, "cannot read another seller's items", "filtered",
    "select id from public.items where user_id = $1 limit 1", [other]);
  await asSeller(seller, "cannot read another seller's sales", "filtered",
    "select id from public.sales where user_id = $1 limit 1", [other]);
  await asSeller(seller, "cannot read another seller's profile", "filtered",
    "select id from public.profiles where id = $1", [other]);
  await asSeller(seller, "cannot write into another seller's inventory", "filtered",
    "update public.items set title = title where user_id = $1 returning 1", [other]);
  if (nodeTables[0].jobs) {
    // The ownership trigger in 0038: a job may not name a listing that is
    // not the caller's. Under RLS the stranger's listing is invisible, so
    // the insert selects nothing — "filtered" — and if it ever became
    // visible the trigger refuses it — "denied". Either is a pass.
    const { rows: theirListings } = await client.query(
      "select count(*)::int n from public.listings where user_id = $1", [other]
    );
    if (theirListings[0].n === 0) {
      notes.push("the other seller owns no listings, so the cross-tenant fill-job check is vacuous");
    }
    await client.query("begin");
    await client.query("set local role authenticated");
    await client.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: seller, role: "authenticated" }),
    ]);
    let crossJob = "permitted";
    try {
      const r = await client.query(
        `insert into public.fill_jobs (user_id, listing_id, channel)
         select $1, id, channel from public.listings where user_id = $2 limit 1 returning 1`,
        [seller, other]
      );
      crossJob = r.rowCount === 0 ? "filtered" : "permitted";
    } catch {
      crossJob = "denied";
    }
    await client.query("rollback");
    const ok = crossJob !== "permitted";
    console.log(`  ${ok ? "ok  " : "FAIL"} ${"cannot queue a fill on another seller's listing".padEnd(46)} ${crossJob}`);
    if (!ok) violations.push("cannot queue a fill on another seller's listing: expected denied or filtered, got permitted");
  }
  if (vaultTable[0].vault) {
    await asSeller(seller, "cannot read another seller's vault rows", "filtered",
      "select id from public.vault_credentials where user_id = $1 limit 1", [other]);
    await asSeller(seller, "cannot delete another seller's vault rows", "filtered",
      "delete from public.vault_credentials where user_id = $1 returning 1", [other]);
  }
  if (smsTables[0].contacts) {
    await asSeller(seller, "cannot read another seller's sms contacts", "filtered",
      "select id from public.sms_contacts where user_id = $1 limit 1", [other]);
    await asSeller(seller, "cannot update another seller's sms contacts", "filtered",
      "update public.sms_contacts set display_name = display_name where user_id = $1 returning 1", [other]);
  }
  if (identityTables[0].identities) {
    await asSeller(seller, "cannot read another seller's identity", "filtered",
      "select user_id from public.seller_identities where user_id = $1 limit 1", [other]);
    await asSeller(seller, "cannot update another seller's identity", "filtered",
      "update public.seller_identities set display_name = display_name where user_id = $1 returning 1", [other]);
  }
  if (identityTables[0].aliases) {
    await asSeller(seller, "cannot read another seller's aliases", "filtered",
      "select id from public.marketplace_aliases where user_id = $1 limit 1", [other]);
    await asSeller(seller, "cannot update another seller's aliases", "filtered",
      "update public.marketplace_aliases set forward_enabled = forward_enabled where user_id = $1 returning 1", [other]);
  }
  if (identityTables[0].inbox) {
    await asSeller(seller, "cannot read another seller's alias inbox", "filtered",
      "select id from public.alias_inbox_messages where user_id = $1 limit 1", [other]);
    await asSeller(seller, "cannot update another seller's alias inbox", "filtered",
      "update public.alias_inbox_messages set read_at = now() where user_id = $1 returning 1", [other]);
    await asSeller(seller, "cannot delete another seller's alias inbox", "filtered",
      "delete from public.alias_inbox_messages where user_id = $1 returning 1", [other]);
  }
  if (automationTables[0].rules) {
    await asSeller(seller, "cannot read another seller's automation rules", "filtered",
      "select user_id from public.automation_rules where user_id = $1 limit 1", [other]);
    await asSeller(seller, "cannot update another seller's automation rules", "filtered",
      "update public.automation_rules set auto_refresh_enabled = auto_refresh_enabled where user_id = $1 returning 1", [other]);
  }
  if (automationTables[0].runs) {
    await asSeller(seller, "cannot read another seller's automation runs", "filtered",
      "select id from public.automation_runs where user_id = $1 limit 1", [other]);
  }
}

console.log("\nA consigned garment cannot be listed elsewhere");
// Against a throwaway item, so the positive cases are real. The first version
// of this ran against an existing row and every "should be allowed" case died
// on a unique constraint instead — passing for the wrong reason would have
// been worse, since it would have looked like coverage.
async function custodyCase(description, expect, steps) {
  await client.query("begin");
  let outcome = "allowed";
  let detail = "";
  try {
    const { rows } = await client.query(
      `insert into public.items (user_id, sku, title, category, condition, cost_basis)
       values ($1, 'AUDIT-TMP', 'audit probe', 'tops', 'good', 1) returning id`,
      [seller]
    );
    await steps(rows[0].id);
  } catch (error) {
    outcome = "refused";
    detail = error.message.split("\n")[0].slice(0, 80);
  }
  await client.query("rollback");

  const ok = outcome === expect;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${description.padEnd(46)} ${outcome}${detail ? ` — ${detail}` : ""}`);
  if (!ok) violations.push(`${description}: expected ${expect}, got ${outcome}`);
}

const draft = (itemId, channel, status = "draft") =>
  client.query(
    `insert into public.listings (user_id, item_id, channel, price, status)
     values ($1, $2, $3, 50, $4)`,
    [seller, itemId, channel, status]
  );
const consign = (itemId) =>
  client.query(
    "update public.items set custody = 'consigned', consigned_to = 'therealreal' where id = $1",
    [itemId]
  );

await custodyCase("listing elsewhere while consigned", "refused", async (id) => {
  await consign(id);
  await draft(id, "depop");
});
await custodyCase("listing with the consignor holding it", "allowed", async (id) => {
  await consign(id);
  await draft(id, "therealreal");
});
await custodyCase("listing anywhere while in hand", "allowed", (id) => draft(id, "depop"));
await custodyCase("listing again once it came back", "allowed", async (id) => {
  await consign(id);
  await client.query(
    "update public.items set custody = 'returned', consigned_to = null where id = $1",
    [id]
  );
  await draft(id, "depop");
});
await custodyCase("consigning while still live elsewhere", "refused", async (id) => {
  await draft(id, "depop", "live");
  await consign(id);
});
await custodyCase("consigning with only a draft elsewhere", "allowed", async (id) => {
  // A draft was never published, so nobody can buy it. Blocking this would
  // make the normal path — draft everywhere, then decide — impossible.
  await draft(id, "depop");
  await consign(id);
});

console.log("\nEvery table has row-level security on");
const { rows: tables } = await client.query(`
  select c.relname, c.relrowsecurity,
    (select count(*) from pg_policies p where p.tablename = c.relname and p.schemaname = 'public') policies
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r'
  order by c.relname`);

// No policy with RLS on means deny-all, which is safe but usually a mistake.
// schema_migrations and phone_auth_codes are deliberate server-only cases.
const DENY_ALL_TABLES = new Set(["schema_migrations", "phone_auth_codes"]);
for (const table of tables) {
  if (!table.relrowsecurity) {
    console.log(`  FAIL ${table.relname} — RLS is OFF`);
    violations.push(`${table.relname}: row-level security is not enabled`);
    continue;
  }
  if (Number(table.policies) === 0 && !DENY_ALL_TABLES.has(table.relname)) {
    console.log(`  ??   ${table.relname} — RLS on, no policy (deny-all)`);
    notes.push(`${table.relname} has RLS on and no policy; nothing can read it through PostgREST`);
  }
}
console.log(`  ok   ${tables.length} tables checked`);

await client.end();

if (notes.length > 0) {
  console.log("\nNotes:");
  for (const note of notes) console.log(`  · ${note}`);
}

if (violations.length > 0) {
  console.error(`\n${violations.length} violation(s):`);
  for (const v of violations) console.error(`  ✗ ${v}`);
  process.exit(1);
}

console.log("\nno violations — a seller can reach their own rows and nothing else");
