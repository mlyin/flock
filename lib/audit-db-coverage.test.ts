import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS_DIR = path.join(ROOT, "supabase", "migrations");
const AUDIT_SCRIPT_PATH = path.join(ROOT, "scripts", "audit-db.mjs");

/**
 * Security-critical tables introduced or hardened across migrations 0030–0046.
 * Every one of these must be actively audited in `scripts/audit-db.mjs`.
 */
const SECURITY_CRITICAL_TABLES = [
  "channel_accounts",
  "extension_tokens",
  "profiles",
  "nodes",
  "fill_jobs",
  "sms_contacts",
  "node_tasks",
  "vault_credentials",
  "phone_auth_codes",
  "seller_identities",
  "marketplace_aliases",
  "alias_inbox_messages",
  "automation_rules",
  "automation_runs",
] as const;

/**
 * Tables introduced in migrations 0037–0046 that must be guarded with
 * `to_regclass('public.<table>')` so `audit-db.mjs` still runs cleanly on
 * databases that have not yet applied newer migrations.
 */
const GUARDED_MIGRATION_TABLES = [
  "nodes",
  "fill_jobs",
  "sms_contacts",
  "node_tasks",
  "vault_credentials",
  "phone_auth_codes",
  "seller_identities",
  "marketplace_aliases",
  "alias_inbox_messages",
  "automation_rules",
  "automation_runs",
] as const;

function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ");
}

function normalizeTableName(rawSchema: string | undefined, rawTable: string): {
  schema: string;
  table: string;
} {
  const schema = (rawSchema ?? "public").replace(/^"|"$/g, "").toLowerCase();
  const table = rawTable.replace(/^"|"$/g, "").toLowerCase();
  return { schema, table };
}

function parseMigrationSchema() {
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  const createdTables = new Map<string, string>();
  const rlsEnabledTables = new Set<string>();

  const createTableRe =
    /\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?(?:("?[a-z_][a-z0-9_]*"?)\s*\.\s*)?("?[a-z_][a-z0-9_]*"?)\s*\(/gi;
  const enableRlsRe =
    /\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:("?[a-z_][a-z0-9_]*"?)\s*\.\s*)?("?[a-z_][a-z0-9_]*"?)\s+enable\s+row\s+level\s+security\b/gi;

  for (const file of files) {
    const raw = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    const sql = stripSqlComments(raw);

    for (const match of sql.matchAll(createTableRe)) {
      const { schema, table } = normalizeTableName(match[1], match[2]);
      if (schema !== "public" || table === "schema_migrations") continue;
      if (!createdTables.has(table)) {
        createdTables.set(table, file);
      }
    }

    for (const match of sql.matchAll(enableRlsRe)) {
      const { schema, table } = normalizeTableName(match[1], match[2]);
      if (schema !== "public" || table === "schema_migrations") continue;
      rlsEnabledTables.add(table);
    }
  }

  return { files, createdTables, rlsEnabledTables };
}

function stripJsComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

describe("database migration RLS coverage", () => {
  const { files, createdTables, rlsEnabledTables } = parseMigrationSchema();

  it("discovers all migration SQL tables including 0042–0046 tables", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(createdTables.size).toBeGreaterThanOrEqual(SECURITY_CRITICAL_TABLES.length);

    for (const table of SECURITY_CRITICAL_TABLES) {
      expect(
        createdTables.has(table),
        `expected migration parser to discover table "${table}"`
      ).toBe(true);
    }
  });

  it("enables row-level security on every migration table", () => {
    const missingRls: string[] = [];

    for (const [table, file] of createdTables.entries()) {
      if (!rlsEnabledTables.has(table)) {
        missingRls.push(`${table} (${file})`);
      }
    }

    expect(
      missingRls,
      `migration table(s) missing ENABLE ROW LEVEL SECURITY: ${missingRls.join(", ")}`
    ).toEqual([]);
  });
});

describe("scripts/audit-db.mjs security audit coverage", () => {
  const rawAuditScript = fs.readFileSync(AUDIT_SCRIPT_PATH, "utf8");
  const auditCode = stripJsComments(rawAuditScript);

  it("syntax-checks cleanly with node --check", () => {
    expect(() =>
      execFileSync(process.execPath, ["--check", AUDIT_SCRIPT_PATH], {
        encoding: "utf8",
      })
    ).not.toThrow();
  });

  it("audits every security-critical table from migrations 0030–0046", () => {
    const missingAudits: string[] = [];

    for (const table of SECURITY_CRITICAL_TABLES) {
      // Require an actual audit query referencing `public.<table>` inside an
      // `asSeller(...)` or `asAnon(...)` call — not just a mention in a comment.
      const auditedRe = new RegExp(
        `\\b(?:asSeller|asAnon)\\s*\\([\\s\\S]{0,400}?public\\.${table}\\b`
      );
      if (!auditedRe.test(auditCode)) {
        missingAudits.push(table);
      }
    }

    expect(
      missingAudits,
      `security-critical table(s) not audited in scripts/audit-db.mjs: ${missingAudits.join(", ")}`
    ).toEqual([]);
  });

  it("guards newer migration tables with to_regclass checks for backwards compatibility", () => {
    const unguarded: string[] = [];

    for (const table of GUARDED_MIGRATION_TABLES) {
      const guardRe = new RegExp(`to_regclass\\s*\\(\\s*'public\\.${table}'\\s*\\)`);
      if (!guardRe.test(auditCode)) {
        unguarded.push(table);
      }
    }

    expect(
      unguarded,
      `table(s) missing to_regclass('public.<table>') guard: ${unguarded.join(", ")}`
    ).toEqual([]);
  });

  it("uses rolled-back transactions with both authenticated and anon role helpers", () => {
    expect(auditCode).toMatch(/\bfunction\s+asSeller\b/);
    expect(auditCode).toMatch(/\bfunction\s+asAnon\b/);
    expect(auditCode).toContain("set local role authenticated");
    expect(auditCode).toContain("set local role anon");
    expect(auditCode).toContain('client.query("begin")');
    expect(auditCode).toContain('client.query("rollback")');
    expect(auditCode).not.toMatch(/client\.query\s*\(\s*["'`]\s*commit\b/i);
  });

  it("covers 0042–0046 privilege boundaries and cross-tenant isolation checks", () => {
    // 0042: profiles onboarding columns permitted while billing columns remain denied
    expect(auditCode).toMatch(/set\s+preferred_channels\s*=/);
    expect(auditCode).toMatch(/set\s+onboarded_at\s*=/);
    expect(auditCode).toMatch(/set\s+plan\s*=/);
    expect(auditCode).toMatch(/set\s+beta\s*=/);
    expect(auditCode).toMatch(/set\s+stripe_customer_id\s*=/);

    // 0043: phone_auth_codes server-only for authenticated and anon
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"denied"[\s\S]{0,160}?select[\s\S]{0,80}?public\.phone_auth_codes/
    );
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"denied"[\s\S]{0,160}?insert\s+into\s+public\.phone_auth_codes/
    );
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"denied"[\s\S]{0,160}?delete\s+from\s+public\.phone_auth_codes/
    );
    expect(auditCode).toMatch(
      /asAnon\([\s\S]{0,160}?"denied"[\s\S]{0,160}?select[\s\S]{0,80}?public\.phone_auth_codes/
    );
    expect(auditCode).toMatch(
      /asAnon\([\s\S]{0,160}?"denied"[\s\S]{0,160}?insert\s+into\s+public\.phone_auth_codes/
    );

    // 0044: vault_credentials.auth_method readable while secret columns & writes denied
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"permitted"[\s\S]{0,160}?auth_method\s+from\s+public\.vault_credentials/
    );
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"denied"[\s\S]{0,160}?select\s+password_enc\s+from\s+public\.vault_credentials/
    );
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"denied"[\s\S]{0,160}?select\s+totp_secret_enc\s+from\s+public\.vault_credentials/
    );
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"denied"[\s\S]{0,160}?update\s+public\.vault_credentials\b/
    );

    // 0045: alias_inbox_messages read_at/delete allowed, direct insert & content rewrites denied
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"permitted"[\s\S]{0,160}?update\s+public\.alias_inbox_messages\s+set\s+read_at\b/
    );
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"permitted"[\s\S]{0,160}?delete\s+from\s+public\.alias_inbox_messages\b/
    );
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"denied"[\s\S]{0,160}?insert\s+into\s+public\.alias_inbox_messages\b/
    );
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"denied"[\s\S]{0,160}?update\s+public\.alias_inbox_messages\s+set\s+subject\b/
    );
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"denied"[\s\S]{0,160}?update\s+public\.alias_inbox_messages\s+set\s+extracted_code\b/
    );

    // 0046: automation_rules editable by owner; automation_runs strictly read-only for seller
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"permitted"[\s\S]{0,160}?update\s+public\.automation_rules\b/
    );
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"denied"[\s\S]{0,160}?insert\s+into\s+public\.automation_runs\b/
    );
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"denied"[\s\S]{0,160}?update\s+public\.automation_runs\b/
    );
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"denied"[\s\S]{0,160}?delete\s+from\s+public\.automation_runs\b/
    );

    // Cross-tenant isolation ("filtered") for 0039, 0041, 0045, 0046 tables
    for (const table of [
      "vault_credentials",
      "sms_contacts",
      "seller_identities",
      "marketplace_aliases",
      "alias_inbox_messages",
      "automation_rules",
      "automation_runs",
    ]) {
      const crossTenantRe = new RegExp(
        `asSeller\\([\\s\\S]{0,160}?"filtered"[\\s\\S]{0,160}?public\\.${table}\\b[\\s\\S]{0,160}?\\[other\\]`
      );
      expect(
        crossTenantRe.test(auditCode),
        `expected cross-tenant "filtered" check for public.${table}`
      ).toBe(true);
    }

    // 0049: managed house selling columns readable by owner, direct writes denied
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"permitted"[\s\S]{0,160}?select\s+house_selling,\s*seller_contact\s+from\s+public\.profiles\b/
    );
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"denied"[\s\S]{0,160}?update\s+public\.profiles\s+set\s+house_selling\b/
    );
    expect(auditCode).toMatch(
      /asSeller\([\s\S]{0,160}?"denied"[\s\S]{0,160}?update\s+public\.profiles\s+set\s+seller_contact\b/
    );

    // Anon denial across 0045 & 0046 tables
    for (const table of [
      "seller_identities",
      "marketplace_aliases",
      "alias_inbox_messages",
      "automation_rules",
      "automation_runs",
    ]) {
      const anonRe = new RegExp(
        `asAnon\\([\\s\\S]{0,160}?"denied"[\\s\\S]{0,160}?public\\.${table}\\b`
      );
      expect(
        anonRe.test(auditCode),
        `expected anon "denied" check for public.${table}`
      ).toBe(true);
    }
  });
});
