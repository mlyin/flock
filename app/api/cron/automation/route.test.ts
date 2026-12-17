import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET, POST } from "./route";

type MockDbState = {
  automationRules: Array<Record<string, unknown>>;
  readyNodes: Array<{ user_id: string; token_id: string | null; status?: string }>;
  listings: Array<Record<string, unknown>>;
  openTasks: Array<Record<string, unknown>>;
  recentShares: Array<Record<string, unknown>>;
  vaultCredentials: Array<Record<string, unknown>>;
  signInTasks: Array<Record<string, unknown>>;
  smsContacts: Array<{ user_id: string; phone: string; last_inbound_at?: string | null }>;
  outboundSmsMessages: Array<{ user_id: string; body: string; created_at: string }>;
  delistTasks: Array<Record<string, unknown>>;
  pushDeliveredPerUser: Record<string, number>;
  smsFailPhones: Set<string>;
  duplicateSignInChannels: Set<string>;
  throwOnTable: Set<string>;
  errorOnTable: Set<string>;
  // Recorded calls for assertions:
  selectedColumns: Array<{ table: string; columns: string }>;
  insertedNodeTasks: Array<Record<string, unknown>>;
  insertedAutomationRuns: Array<Record<string, unknown>>;
  insertedSmsMessages: Array<Record<string, unknown>>;
  sentPushes: Array<{ userId: string; notification: Record<string, unknown> }>;
  sentSms: Array<{ to: string; body: string }>;
};

const state = vi.hoisted(
  (): MockDbState => ({
    automationRules: [],
    readyNodes: [],
    listings: [],
    openTasks: [],
    recentShares: [],
    vaultCredentials: [],
    signInTasks: [],
    smsContacts: [],
    outboundSmsMessages: [],
    delistTasks: [],
    pushDeliveredPerUser: {},
    smsFailPhones: new Set(),
    duplicateSignInChannels: new Set(),
    throwOnTable: new Set(),
    errorOnTable: new Set(),
    selectedColumns: [],
    insertedNodeTasks: [],
    insertedAutomationRuns: [],
    insertedSmsMessages: [],
    sentPushes: [],
    sentSms: [],
  })
);

vi.mock("@/lib/push", () => ({
  notify: async (userId: string, notification: Record<string, unknown>) => {
    state.sentPushes.push({ userId, notification });
    return state.pushDeliveredPerUser[userId] ?? 1;
  },
}));

vi.mock("@/lib/twilio", () => ({
  sendSms: async (to: string, body: string) => {
    state.sentSms.push({ to, body });
    if (state.smsFailPhones.has(to)) {
      return { ok: false as const, error: "Twilio mock failure" };
    }
    return { ok: true as const, sid: `SM_TEST_${state.sentSms.length}` };
  },
}));

vi.mock("@/lib/supabase/server", () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (state.throwOnTable.has(table)) {
        throw new Error(`Simulated DB crash on ${table}`);
      }

      const eqFilters: Record<string, unknown> = {};
      const inFilters: Record<string, unknown[]> = {};
      let selectCols = "";
      let mode: "select" | "insert" | "update" = "select";

      const resolveQuery = () => {
        if (mode === "update") return { data: null, error: null };
        if (state.errorOnTable.has(table)) {
          return { data: null, error: { message: `Simulated error on ${table}` } };
        }

        const filterRows = <T extends Record<string, unknown>>(rows: T[]): T[] =>
          rows.filter((row) => {
            for (const [col, val] of Object.entries(eqFilters)) {
              if (col in row && row[col] !== val) return false;
            }
            for (const [col, vals] of Object.entries(inFilters)) {
              if (col in row && !vals.includes(row[col])) return false;
            }
            return true;
          });

        switch (table) {
          case "automation_rules":
            return { data: state.automationRules, error: null };
          case "nodes": {
            const filtered = filterRows(state.readyNodes).filter((n) => n.token_id != null);
            return { data: filtered, error: null };
          }
          case "listings":
            return { data: filterRows(state.listings), error: null };
          case "node_tasks": {
            if (eqFilters.kind === "sign_in") {
              return { data: filterRows(state.signInTasks), error: null };
            }
            return { data: filterRows(state.openTasks), error: null };
          }
          case "automation_runs":
            return { data: filterRows(state.recentShares), error: null };
          case "vault_credentials":
            return { data: filterRows(state.vaultCredentials), error: null };
          case "sms_contacts":
            return { data: filterRows(state.smsContacts), error: null };
          case "sms_messages":
            return { data: filterRows(state.outboundSmsMessages), error: null };
          case "delist_tasks":
            return { data: filterRows(state.delistTasks), error: null };
          default:
            return { data: [], error: null };
        }
      };

      const chain: Record<string, unknown> = {
        select: (cols: string) => {
          selectCols = cols;
          state.selectedColumns.push({ table, columns: cols });
          return chain;
        },
        eq: (col: string, val: unknown) => {
          eqFilters[col] = val;
          return chain;
        },
        in: (col: string, vals: unknown[]) => {
          inFilters[col] = vals;
          return chain;
        },
        not: () => chain,
        or: () => chain,
        gte: () => chain,
        lte: () => chain,
        order: () => chain,
        limit: () => chain,
        insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
          mode = "insert";
          if (table === "node_tasks" && !Array.isArray(payload)) {
            if (
              payload.kind === "sign_in" &&
              typeof payload.channel === "string" &&
              state.duplicateSignInChannels.has(payload.channel)
            ) {
              return Promise.resolve({
                error: {
                  code: "23505",
                  message: "duplicate key violates node_tasks_one_open_signin_per_channel",
                },
              });
            }
            state.insertedNodeTasks.push(payload);
          } else if (table === "automation_runs") {
            const rows = Array.isArray(payload) ? payload : [payload];
            state.insertedAutomationRuns.push(...rows);
          } else if (table === "sms_messages" && !Array.isArray(payload)) {
            state.insertedSmsMessages.push(payload);
          }
          return Promise.resolve({ error: null });
        },
        update: () => {
          mode = "update";
          return chain;
        },
        then: (
          resolve: (value: { data: unknown; error: unknown }) => void,
          reject?: (reason?: unknown) => void
        ) => {
          try {
            void selectCols;
            resolve(resolveQuery());
          } catch (err) {
            reject?.(err);
          }
        },
      };

      return chain;
    },
  }),
}));

const TEST_CRON_SECRET = "flock-cron-secret-test-32chars";
const FIXED_NOW = new Date("2026-12-11T14:00:00.000Z");

const hoursAgo = (h: number) => new Date(FIXED_NOW.getTime() - h * 3600_000).toISOString();
const daysAgo = (d: number) => new Date(FIXED_NOW.getTime() - d * 86400_000).toISOString();
const minsAgo = (m: number) => new Date(FIXED_NOW.getTime() - m * 60_000).toISOString();

function makeReq(authHeader?: string) {
  return new NextRequest("https://www.sellonflock.com/api/cron/automation", {
    method: "GET",
    headers: authHeader ? { authorization: authHeader } : {},
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(FIXED_NOW);
  vi.stubEnv("CRON_SECRET", TEST_CRON_SECRET);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://www.sellonflock.com");

  state.automationRules = [];
  state.readyNodes = [];
  state.listings = [];
  state.openTasks = [];
  state.recentShares = [];
  state.vaultCredentials = [];
  state.signInTasks = [];
  state.smsContacts = [];
  state.outboundSmsMessages = [];
  state.delistTasks = [];
  state.pushDeliveredPerUser = {};
  state.smsFailPhones = new Set();
  state.duplicateSignInChannels = new Set();
  state.throwOnTable = new Set();
  state.errorOnTable = new Set();
  state.selectedColumns = [];
  state.insertedNodeTasks = [];
  state.insertedAutomationRuns = [];
  state.insertedSmsMessages = [];
  state.sentPushes = [];
  state.sentSms = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("/api/cron/automation", () => {
  it("rejects unauthorized requests when secret is missing or mismatched", async () => {
    const res1 = await GET(makeReq());
    expect(res1.status).toBe(401);

    const res2 = await POST(makeReq("Bearer wrong-secret"));
    expect(res2.status).toBe(401);

    vi.stubEnv("CRON_SECRET", "");
    vi.stubEnv("NODE_PROVISION_SECRET", "");
    const res3 = await GET(makeReq(`Bearer ${TEST_CRON_SECRET}`));
    expect(res3.status).toBe(401);
  });

  it("runs Pass A & Pass B even when zero sellers have automation_rules enabled", async () => {
    state.readyNodes = [{ user_id: "user-1", token_id: "tok-1" }];
    state.listings = [
      {
        id: "lst-mercari-live",
        user_id: "user-1",
        item_id: "item-1",
        channel: "mercari",
        status: "live",
      },
    ];
    state.vaultCredentials = [
      // 3 stale connected channels -> capped at 2 oldest (poshmark 15d, depop 10d)
      {
        user_id: "user-1",
        channel: "poshmark",
        session_status: "connected",
        last_login_at: daysAgo(15),
        last_error: null,
        updated_at: daysAgo(15),
      },
      {
        user_id: "user-1",
        channel: "depop",
        session_status: "connected",
        last_login_at: daysAgo(10),
        last_error: null,
        updated_at: daysAgo(10),
      },
      {
        user_id: "user-1",
        channel: "ebay",
        session_status: "connected",
        last_login_at: daysAgo(8),
        last_error: null,
        updated_at: daysAgo(8),
      },
      // 1 failed channel -> triggers push + SMS re-auth alert
      {
        user_id: "user-1",
        channel: "mercari",
        session_status: "failed",
        last_login_at: daysAgo(2),
        last_error: "Session cookie expired",
        updated_at: hoursAgo(2),
      },
    ];
    state.smsContacts = [{ user_id: "user-1", phone: "+14155550199" }];
    state.delistTasks = [
      {
        id: "dt-1",
        user_id: "user-1",
        item_id: "item-1",
        listing_id: "lst-1",
        channel: "poshmark",
        sold_on: "depop",
        created_at: hoursAgo(6),
        items: { title: "Vintage Carhartt Jacket" },
        listings: { url: "https://poshmark.com/listing/1" },
      },
      {
        id: "dt-2",
        user_id: "user-1",
        item_id: "item-1",
        listing_id: "lst-2",
        channel: "mercari",
        sold_on: "depop",
        created_at: hoursAgo(6),
        items: [{ title: "Vintage Carhartt Jacket" }],
        listings: [{ url: "https://mercari.com/us/item/2" }],
      },
    ];

    const res = await GET(makeReq(`Bearer ${TEST_CRON_SECRET}`));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      usersProcessed: number;
      totals: Record<string, number>;
    };

    expect(json.ok).toBe(true);
    expect(json.usersProcessed).toBe(0);
    expect(json.totals.sessionChecksQueued).toBe(2);
    expect(json.totals.reauthAlertsSent).toBe(1);
    expect(json.totals.staleDelistRemindersSent).toBe(1);

    // Security invariant: NEVER select encrypted secret columns from vault_credentials.
    const vaultSelects = state.selectedColumns.filter((s) => s.table === "vault_credentials");
    expect(vaultSelects.length).toBeGreaterThan(0);
    for (const sel of vaultSelects) {
      expect(sel.columns).not.toContain("password_enc");
      expect(sel.columns).not.toContain("totp_secret_enc");
    }

    // Proactive verify_session probes queued for the 2 stalest channels.
    expect(state.insertedNodeTasks).toEqual([
      {
        user_id: "user-1",
        kind: "sign_in",
        channel: "poshmark",
        payload: { mode: "verify_session", source: "session_health_cron" },
        status: "queued",
      },
      {
        user_id: "user-1",
        kind: "sign_in",
        channel: "depop",
        payload: { mode: "verify_session", source: "session_health_cron" },
        status: "queued",
      },
    ]);

    // 1 re-auth push + 1 stale delist push.
    expect(state.sentPushes).toHaveLength(2);
    expect(state.sentPushes[0].notification).toMatchObject({
      url: "/api/nodes/launch",
      tag: "reauth-mercari",
    });
    expect(state.sentPushes[1].notification).toMatchObject({
      url: "/",
      tag: "stale-delist-2026-12-11",
      body: "Sold 6h ago: Vintage Carhartt Jacket is still live on Poshmark & Mercari — take them down so it doesn't double-sell.",
    });

    // 1 re-auth SMS + 1 stale delist SMS (both sanitized with zero em dashes).
    expect(state.sentSms).toHaveLength(2);
    expect(state.sentSms[0].body).toContain("/api/nodes/launch");
    expect(state.sentSms[0].body).not.toContain("—");
    expect(state.sentSms[1].body).toContain("Vintage Carhartt Jacket");
    expect(state.sentSms[1].body).not.toContain("—");
  });

  it("respects open sign_in tasks, 24h probe cooldown, unique-index collisions, and 24h reauth cooldown", async () => {
    state.readyNodes = [{ user_id: "user-1", token_id: "tok-1" }];
    state.listings = [
      {
        id: "lst-grailed-live",
        user_id: "user-1",
        item_id: "item-g",
        channel: "grailed",
        status: "live",
      },
      {
        id: "lst-vinted-live",
        user_id: "user-1",
        item_id: "item-v",
        channel: "vinted",
        status: "live",
      },
    ];
    state.vaultCredentials = [
      {
        user_id: "user-1",
        channel: "depop",
        session_status: "connected",
        last_login_at: daysAgo(12),
        last_error: null,
        updated_at: daysAgo(12),
      },
      {
        user_id: "user-1",
        channel: "poshmark",
        session_status: "connected",
        last_login_at: daysAgo(11),
        last_error: null,
        updated_at: daysAgo(11),
      },
      {
        user_id: "user-1",
        channel: "ebay",
        session_status: "connected",
        last_login_at: daysAgo(10),
        last_error: null,
        updated_at: daysAgo(10),
      },
      {
        user_id: "user-1",
        channel: "grailed",
        session_status: "needs_2fa",
        last_login_at: daysAgo(1),
        last_error: "2FA required",
        updated_at: hoursAgo(5),
      },
      {
        user_id: "user-1",
        channel: "vinted",
        session_status: "awaiting_browser",
        last_login_at: null,
        last_error: null,
        updated_at: minsAgo(10), // fresh SSO — should NOT alert
      },
    ];
    state.signInTasks = [
      // Open sign_in task on depop -> excluded
      { user_id: "user-1", channel: "depop", status: "running", requested_at: hoursAgo(2) },
      // Checked 6h ago on poshmark -> within 24h cooldown -> excluded
      {
        user_id: "user-1",
        channel: "poshmark",
        status: "done",
        requested_at: hoursAgo(6),
        finished_at: hoursAgo(6),
      },
    ];
    // Simulate a DB unique index race on ebay.
    state.duplicateSignInChannels.add("ebay");

    state.smsContacts = [{ user_id: "user-1", phone: "+14155550199" }];
    // Grailed was already alerted 4h ago -> within 12h cooldown.
    state.outboundSmsMessages = [
      {
        user_id: "user-1",
        body: "Grailed needs a verification code to stay signed in. Tap: https://www.sellonflock.com/vault?connect=grailed",
        created_at: hoursAgo(4),
      },
    ];

    const res = await GET(makeReq(`Bearer ${TEST_CRON_SECRET}`));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; totals: Record<string, number> };

    expect(json.ok).toBe(true);
    expect(json.totals.sessionChecksQueued).toBe(0);
    expect(json.totals.reauthAlertsSent).toBe(0);
    expect(state.sentPushes).toHaveLength(0);
    expect(state.sentSms).toHaveLength(0);
  });

  it("preserves existing autopilot work alongside Pass A & Pass B", async () => {
    state.automationRules = [
      {
        user_id: "user-1",
        auto_refresh_enabled: true,
        refresh_interval_days: 7,
        auto_share_enabled: false,
        share_cadence_hours: 6,
        auto_offer_likers_enabled: false,
        offer_discount_pct: 10,
        offer_shipping_discount: false,
        auto_price_drop_enabled: false,
        price_drop_pct: 5,
        price_drop_every_days: 14,
        auto_negotiate_enabled: true,
        auto_accept_pct_of_ask: 92,
        auto_delist_on_sale: true,
        last_run_at: null,
      },
    ];
    state.readyNodes = [{ user_id: "user-1", token_id: "tok-1" }];
    state.listings = [
      {
        id: "lst-9",
        user_id: "user-1",
        item_id: "item-9",
        channel: "depop",
        url: "https://www.depop.com/products/abc/",
        title: "Stussy Hoodie",
        price: 85,
        status: "live",
        posted_at: daysAgo(12),
        last_refreshed_at: null,
        last_offer_sent_at: null,
        items: { id: "item-9", title: "Stussy Hoodie", floor_price: 60 },
      },
    ];
    state.vaultCredentials = [
      {
        user_id: "user-1",
        channel: "depop",
        session_status: "connected",
        last_login_at: daysAgo(10),
        last_error: null,
        updated_at: daysAgo(10),
      },
    ];

    const res = await POST(makeReq(`Bearer ${TEST_CRON_SECRET}`));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      usersProcessed: number;
      totals: Record<string, number>;
    };

    expect(json.ok).toBe(true);
    expect(json.usersProcessed).toBe(1);
    expect(json.totals.refreshesQueued).toBe(1);
    expect(json.totals.sessionChecksQueued).toBe(1);
    expect(state.insertedNodeTasks.map((t) => t.kind)).toEqual(["refresh_listing", "sign_in"]);
  });

  it("suppresses duplicate same-day stale delist SMS while isolating Pass A & Pass B failures", async () => {
    // 1. Pass A throws (vault_credentials failure), Pass B still runs cleanly!
    state.readyNodes = [{ user_id: "user-1", token_id: "tok-1" }];
    state.throwOnTable.add("vault_credentials");
    state.smsContacts = [{ user_id: "user-1", phone: "+14155550199" }];
    state.outboundSmsMessages = [
      {
        user_id: "user-1",
        body: "Sold 7h ago: Vintage Coat is still live on Depop — take it down so it doesn't double-sell.",
        created_at: hoursAgo(1),
      },
    ];
    state.delistTasks = [
      {
        id: "dt-1",
        user_id: "user-1",
        item_id: "item-1",
        listing_id: "lst-1",
        channel: "depop",
        sold_on: "poshmark",
        created_at: hoursAgo(8),
        items: { title: "Vintage Coat" },
        listings: { url: "https://www.depop.com/products/coat" },
      },
    ];

    const res = await GET(makeReq(`Bearer ${TEST_CRON_SECRET}`));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; totals: Record<string, number> };

    expect(json.ok).toBe(true);
    expect(json.totals.sessionChecksQueued).toBe(0);
    // Web Push still delivers (same-day deterministic tag replaces on device),
    // while duplicate same-day SMS is suppressed!
    expect(json.totals.staleDelistRemindersSent).toBe(1);
    expect(state.sentPushes).toHaveLength(1);
    expect(state.sentSms).toHaveLength(0);
  });

  it("does not crash the cron when Pass B throws an unexpected DB error", async () => {
    state.readyNodes = [{ user_id: "user-1", token_id: "tok-1" }];
    state.listings = [
      {
        id: "lst-depop-live",
        user_id: "user-1",
        item_id: "item-depop",
        channel: "depop",
        status: "live",
      },
    ];
    state.vaultCredentials = [
      {
        user_id: "user-1",
        channel: "depop",
        session_status: "awaiting_browser",
        last_login_at: null,
        last_error: null,
        updated_at: minsAgo(45),
      },
    ];
    state.throwOnTable.add("delist_tasks");

    const res = await GET(makeReq(`Bearer ${TEST_CRON_SECRET}`));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; totals: Record<string, number> };

    expect(json.ok).toBe(true);
    expect(json.totals.reauthAlertsSent).toBe(1);
    expect(json.totals.staleDelistRemindersSent).toBe(0);
  });

  it("handles push-only and SMS-only sellers and fails closed when cooldown queries error", async () => {
    // User A: Push only (no sms_contacts); User B: SMS only (push returns 0).
    state.readyNodes = [
      { user_id: "user-push", token_id: "tok-a" },
      { user_id: "user-sms", token_id: "tok-b" },
    ];
    state.listings = [
      {
        id: "lst-push-depop",
        user_id: "user-push",
        item_id: "item-p",
        channel: "depop",
        status: "live",
      },
      {
        id: "lst-sms-ebay",
        user_id: "user-sms",
        item_id: "item-s",
        channel: "ebay",
        status: "live",
      },
    ];
    state.pushDeliveredPerUser = { "user-push": 2, "user-sms": 0 };
    state.smsContacts = [{ user_id: "user-sms", phone: "+12125550144" }];
    state.vaultCredentials = [
      {
        user_id: "user-push",
        channel: "depop",
        session_status: "needs_2fa",
        last_login_at: daysAgo(1),
        last_error: null,
        updated_at: hoursAgo(1),
      },
      {
        user_id: "user-sms",
        channel: "ebay",
        session_status: "failed",
        last_login_at: daysAgo(1),
        last_error: "Password changed",
        updated_at: hoursAgo(1),
      },
    ];
    state.delistTasks = [
      {
        id: "dt-sms",
        user_id: "user-sms",
        item_id: "item-sms",
        listing_id: "lst-sms",
        channel: "poshmark",
        sold_on: "ebay",
        created_at: hoursAgo(9),
        items: { title: "Patagonia Fleece" },
        listings: { url: null },
      },
    ];

    const res1 = await GET(makeReq(`Bearer ${TEST_CRON_SECRET}`));
    expect(res1.status).toBe(200);
    const json1 = (await res1.json()) as { ok: boolean; totals: Record<string, number> };
    expect(json1.totals.reauthAlertsSent).toBe(2);
    expect(json1.totals.staleDelistRemindersSent).toBe(1);
    expect(state.sentSms.map((m) => m.to)).toEqual(["+12125550144", "+12125550144"]);

    // Now simulate query errors on node_tasks + sms_messages -> fails closed without spamming.
    state.sentPushes = [];
    state.sentSms = [];
    state.insertedNodeTasks = [];
    state.vaultCredentials = [
      {
        user_id: "user-sms",
        channel: "depop",
        session_status: "connected",
        last_login_at: daysAgo(10),
        last_error: null,
        updated_at: daysAgo(10),
      },
      {
        user_id: "user-sms",
        channel: "ebay",
        session_status: "failed",
        last_login_at: daysAgo(1),
        last_error: "Expired",
        updated_at: hoursAgo(1),
      },
    ];
    state.errorOnTable.add("node_tasks");
    state.errorOnTable.add("sms_messages");

    const res2 = await GET(makeReq(`Bearer ${TEST_CRON_SECRET}`));
    expect(res2.status).toBe(200);
    const json2 = (await res2.json()) as { ok: boolean; totals: Record<string, number> };
    expect(json2.totals.sessionChecksQueued).toBe(0);
    expect(json2.totals.reauthAlertsSent).toBe(0);
    expect(state.insertedNodeTasks).toHaveLength(0);
    expect(state.sentSms).toHaveLength(0);
  });

  it("skips dead channels with 0 live listings and batches multiple expired live channels into ONE SMS per 24h", async () => {
    state.readyNodes = [{ user_id: "user-1", token_id: "tok-1" }];
    state.smsContacts = [{ user_id: "user-1", phone: "+14155550199" }];
    state.listings = [
      {
        id: "lst-fb-live",
        user_id: "user-1",
        item_id: "item-1",
        channel: "facebook",
        status: "live",
      },
      {
        id: "lst-ebay-live",
        user_id: "user-1",
        item_id: "item-2",
        channel: "ebay",
        status: "live",
      },
      // Ended listing on Mercari -> 0 live listings -> MUST NOT alert.
      {
        id: "lst-mercari-ended",
        user_id: "user-1",
        item_id: "item-3",
        channel: "mercari",
        status: "ended",
      },
    ];
    state.vaultCredentials = [
      {
        user_id: "user-1",
        channel: "facebook",
        session_status: "failed",
        last_login_at: daysAgo(3),
        last_error: "Session expired",
        updated_at: hoursAgo(2),
      },
      {
        user_id: "user-1",
        channel: "ebay",
        session_status: "failed",
        last_login_at: daysAgo(2),
        last_error: "Cookie invalid",
        updated_at: hoursAgo(1),
      },
      {
        user_id: "user-1",
        channel: "mercari",
        session_status: "failed",
        last_login_at: daysAgo(4),
        last_error: "Expired",
        updated_at: hoursAgo(3),
      },
      {
        user_id: "user-1",
        channel: "grailed",
        session_status: "needs_2fa",
        last_login_at: daysAgo(1),
        last_error: "2FA required",
        updated_at: hoursAgo(1),
      },
    ];

    const res1 = await GET(makeReq(`Bearer ${TEST_CRON_SECRET}`));
    expect(res1.status).toBe(200);
    const json1 = (await res1.json()) as { ok: boolean; totals: Record<string, number> };

    expect(json1.ok).toBe(true);
    expect(json1.totals.reauthAlertsSent).toBe(1);

    // Only live broken channels (facebook + ebay) get pushes; dead channels (mercari + grailed) skipped.
    expect(state.sentPushes.map((p) => p.notification.tag)).toEqual([
      "reauth-facebook",
      "reauth-ebay",
    ]);

    // Multiple expired live channels are batched into ONE SMS with zero em dashes.
    expect(state.sentSms).toHaveLength(1);
    expect(state.sentSms[0]).toEqual({
      to: "+14155550199",
      body: "Quick heads up: reconnect Facebook Marketplace and eBay so Flock keeps syncing your live listings:\nhttps://www.sellonflock.com/api/nodes/launch",
    });
    expect(state.sentSms[0].body).not.toContain("Mercari");
    expect(state.sentSms[0].body).not.toContain("Grailed");
    expect(state.sentSms[0].body).not.toContain("—");

    // 14 hours later: still inside the 24h cooldown -> NO duplicate SMS even if a 3rd live channel fails.
    const batchedBody = state.sentSms[0].body;
    state.sentPushes = [];
    state.sentSms = [];
    state.outboundSmsMessages = [
      {
        user_id: "user-1",
        body: batchedBody,
        created_at: hoursAgo(14),
      },
    ];
    state.listings.push({
      id: "lst-depop-live",
      user_id: "user-1",
      item_id: "item-4",
      channel: "depop",
      status: "live",
    });
    state.vaultCredentials.push({
      user_id: "user-1",
      channel: "depop",
      session_status: "failed",
      last_login_at: daysAgo(2),
      last_error: "Logged out",
      updated_at: hoursAgo(1),
    });

    const res2 = await GET(makeReq(`Bearer ${TEST_CRON_SECRET}`));
    expect(res2.status).toBe(200);
    expect(state.sentSms).toHaveLength(0);

    // 25 hours after the previous SMS: 24h cooldown elapsed -> sends ONE fresh batched SMS.
    state.sentPushes = [];
    state.sentSms = [];
    state.outboundSmsMessages = [
      {
        user_id: "user-1",
        body: batchedBody,
        created_at: hoursAgo(25),
      },
    ];

    const res3 = await GET(makeReq(`Bearer ${TEST_CRON_SECRET}`));
    expect(res3.status).toBe(200);
    expect(state.sentSms).toHaveLength(1);
    expect(state.sentSms[0].body).toContain("Facebook Marketplace");
    expect(state.sentSms[0].body).toContain("eBay");
    expect(state.sentSms[0].body).toContain("Depop");
    expect(state.sentSms[0].body).not.toContain("Mercari");
    expect(state.sentSms[0].body).not.toContain("—");
  });

  it("skips all session-health alerts when every broken channel has zero live listings", async () => {
    state.readyNodes = [{ user_id: "user-1", token_id: "tok-1" }];
    state.smsContacts = [{ user_id: "user-1", phone: "+14155550199" }];
    state.listings = [
      {
        id: "lst-sold",
        user_id: "user-1",
        item_id: "item-1",
        channel: "mercari",
        status: "sold",
      },
    ];
    state.vaultCredentials = [
      {
        user_id: "user-1",
        channel: "mercari",
        session_status: "failed",
        last_login_at: daysAgo(2),
        last_error: "Expired",
        updated_at: hoursAgo(1),
      },
      {
        user_id: "user-1",
        channel: "poshmark",
        session_status: "needs_2fa",
        last_login_at: daysAgo(2),
        last_error: "2FA",
        updated_at: hoursAgo(1),
      },
    ];

    const res = await GET(makeReq(`Bearer ${TEST_CRON_SECRET}`));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; totals: Record<string, number> };

    expect(json.ok).toBe(true);
    expect(json.totals.reauthAlertsSent).toBe(0);
    expect(state.sentPushes).toHaveLength(0);
    expect(state.sentSms).toHaveLength(0);
  });
});
