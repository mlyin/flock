import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

type MockQueryLogEntry = {
  table: string;
  op: "select" | "insert" | "update" | "upsert";
  filters: Record<string, unknown>;
  neqFilters: Record<string, unknown>;
  payload?: unknown;
};

type MockState = {
  alias: {
    id: string;
    user_id: string;
    channel: string;
    alias_email: string;
    status: string;
    forward_enabled: boolean;
    auto_extract_codes: boolean;
  } | null;
  identity: { forward_email: string | null; auto_forward_mail: boolean } | null;
  vaultCred: { id: string; session_status: string } | null;
  smsPhone: string | null;
  readyNode: { id: string } | null;
  automationRules: { auto_delist_on_sale: boolean } | null;
  liveChannelListings: Array<Record<string, unknown>>;
  siblingListings: Array<Record<string, unknown>>;
  existingSaleCandidate: { id: string; state: string; listing_id?: string } | null;
  existingNodeTasks: Array<{
    id?: string;
    kind: string;
    channel?: string | null;
    listing_id?: string | null;
    status: string;
  }>;
  insertedMessages: Array<Record<string, unknown>>;
  insertedTasks: Array<Record<string, unknown>>;
  insertedSaleCandidates: Array<Record<string, unknown>>;
  updatedSaleCandidates: Array<Record<string, unknown>>;
  upsertedDelistTasks: Array<Record<string, unknown>>;
  insertedAutomationRuns: Array<Record<string, unknown>>;
  cancelledTaskFilters: Array<Record<string, unknown>>;
  aliasUpdates: Array<Record<string, unknown>>;
  vaultUpdates: Array<Record<string, unknown>>;
  sentSms: Array<{ to: string; body: string }>;
  queryLog: MockQueryLogEntry[];
};

const state = vi.hoisted(
  (): MockState => ({
    alias: null,
    identity: null,
    vaultCred: null,
    smsPhone: null,
    readyNode: null,
    automationRules: null,
    liveChannelListings: [],
    siblingListings: [],
    existingSaleCandidate: null,
    existingNodeTasks: [],
    insertedMessages: [],
    insertedTasks: [],
    insertedSaleCandidates: [],
    updatedSaleCandidates: [],
    upsertedDelistTasks: [],
    insertedAutomationRuns: [],
    cancelledTaskFilters: [],
    aliasUpdates: [],
    vaultUpdates: [],
    sentSms: [],
    queryLog: [],
  })
);

vi.mock("@/lib/twilio", () => ({
  sendSms: async (to: string, body: string) => {
    state.sentSms.push({ to, body });
    return { ok: true as const, sid: "SM_TEST_1" };
  },
}));

vi.mock("@/lib/supabase/server", () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      let op: MockQueryLogEntry["op"] = "select";
      let pendingUpdate: Record<string, unknown> | null = null;
      let pendingInsert: unknown = null;
      const filters: Record<string, unknown> = {};
      const neqFilters: Record<string, unknown> = {};

      const recordQuery = (payload?: unknown) => {
        state.queryLog.push({
          table,
          op,
          filters: { ...filters },
          neqFilters: { ...neqFilters },
          payload,
        });
      };

      const resolveSelectRows = (): unknown[] => {
        if (table === "listings") {
          if (neqFilters.channel !== undefined) {
            return state.siblingListings.filter((row) => {
              if (filters.item_id && row.item_id !== filters.item_id) return false;
              if (filters.status && row.status !== filters.status) return false;
              if (row.channel === neqFilters.channel) return false;
              return true;
            });
          }
          return state.liveChannelListings;
        }
        if (table === "node_tasks") {
          return state.existingNodeTasks.filter((task) => {
            if (filters.kind && task.kind !== filters.kind) return false;
            if (filters.channel && task.channel !== filters.channel) return false;
            if (Array.isArray(filters.status) && !filters.status.includes(task.status)) {
              return false;
            }
            if (
              Array.isArray(filters.listing_id) &&
              (!task.listing_id || !filters.listing_id.includes(task.listing_id))
            ) {
              return false;
            }
            return true;
          });
        }
        return [];
      };

      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          filters[col] = val;
          return chain;
        },
        neq: (col: string, val: unknown) => {
          neqFilters[col] = val;
          return chain;
        },
        in: (col: string, val: unknown) => {
          filters[col] = val;
          return chain;
        },
        order: () => chain,
        limit: () => {
          if (table === "marketplace_aliases" && !pendingUpdate && !pendingInsert) {
            recordQuery();
            return Promise.resolve({
              data: state.alias ? [state.alias] : [],
              error: null,
            });
          }
          return chain;
        },
        maybeSingle: async () => {
          recordQuery();
          if (table === "seller_identities") return { data: state.identity, error: null };
          if (table === "vault_credentials") return { data: state.vaultCred, error: null };
          if (table === "sms_contacts") {
            return { data: state.smsPhone ? { phone: state.smsPhone } : null, error: null };
          }
          if (table === "nodes") {
            return { data: state.readyNode, error: null };
          }
          if (table === "automation_rules") {
            return { data: state.automationRules, error: null };
          }
          if (table === "sale_candidates") {
            if (
              state.existingSaleCandidate &&
              (!state.existingSaleCandidate.listing_id ||
                state.existingSaleCandidate.listing_id === filters.listing_id)
            ) {
              return { data: state.existingSaleCandidate, error: null };
            }
            return { data: null, error: null };
          }
          return { data: null, error: null };
        },
        single: async () => {
          recordQuery(pendingInsert);
          if (table === "alias_inbox_messages" && pendingInsert) {
            return { data: { id: "msg-1" }, error: null };
          }
          return { data: null, error: null };
        },
        insert: (row: Record<string, unknown>) => {
          op = "insert";
          pendingInsert = row;
          if (table === "alias_inbox_messages") {
            state.insertedMessages.push(row);
            return chain;
          }
          if (table === "sale_candidates") {
            state.insertedSaleCandidates.push(row);
            return chain;
          }
          if (table === "node_tasks") {
            recordQuery(row);
            state.insertedTasks.push(row);
            return Promise.resolve({ error: null });
          }
          if (table === "automation_runs") {
            recordQuery(row);
            state.insertedAutomationRuns.push(row);
            return Promise.resolve({ error: null });
          }
          recordQuery(row);
          return Promise.resolve({ error: null });
        },
        upsert: (rows: Record<string, unknown> | Array<Record<string, unknown>>) => {
          op = "upsert";
          const list = Array.isArray(rows) ? rows : [rows];
          recordQuery(list);
          if (table === "delist_tasks") {
            state.upsertedDelistTasks.push(...list);
          }
          return Promise.resolve({ error: null });
        },
        update: (patch: Record<string, unknown>) => {
          op = "update";
          pendingUpdate = patch;
          if (table === "marketplace_aliases") state.aliasUpdates.push(patch);
          if (table === "vault_credentials") state.vaultUpdates.push(patch);
          if (table === "node_tasks") state.cancelledTaskFilters.push(patch);
          if (table === "sale_candidates") state.updatedSaleCandidates.push(patch);
          return chain;
        },
        then: (resolve: (value: { data?: unknown; error: null }) => void) => {
          if (op === "insert" && table === "sale_candidates") {
            recordQuery(pendingInsert);
            resolve({ data: [{ id: "sc-new-1" }], error: null });
            return;
          }
          if (op === "select") {
            recordQuery();
            resolve({ data: resolveSelectRows(), error: null });
            return;
          }
          recordQuery(pendingUpdate ?? pendingInsert);
          resolve({ error: null });
        },
      };

      return chain;
    },
  }),
}));

const TEST_SECRET = "flock-inbound-test-secret-32chars";

beforeEach(() => {
  vi.stubEnv("INBOUND_EMAIL_SECRET", TEST_SECRET);
  state.alias = {
    id: "alias-1",
    user_id: "user-1",
    channel: "depop",
    alias_email: "matthew.depop@mail.sellonflock.com",
    status: "creating",
    forward_enabled: true,
    auto_extract_codes: true,
  };
  state.identity = {
    forward_email: "matthew@example.com",
    auto_forward_mail: true,
  };
  state.vaultCred = {
    id: "cred-1",
    session_status: "needs_2fa",
  };
  state.smsPhone = "+14155550199";
  state.readyNode = null;
  state.automationRules = null;
  state.liveChannelListings = [];
  state.siblingListings = [];
  state.existingSaleCandidate = null;
  state.existingNodeTasks = [];
  state.insertedMessages = [];
  state.insertedTasks = [];
  state.insertedSaleCandidates = [];
  state.updatedSaleCandidates = [];
  state.upsertedDelistTasks = [];
  state.insertedAutomationRuns = [];
  state.cancelledTaskFilters = [];
  state.aliasUpdates = [];
  state.vaultUpdates = [];
  state.sentSms = [];
  state.queryLog = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function makeReq(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://www.sellonflock.com/api/inbound/email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${TEST_SECRET}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function assertAllPostAliasQueriesScopedToUser(userId: string) {
  const postAlias = state.queryLog.filter(
    (entry) => !(entry.table === "marketplace_aliases" && entry.op === "select")
  );
  expect(postAlias.length).toBeGreaterThan(0);
  for (const entry of postAlias) {
    if (entry.op === "insert") {
      expect((entry.payload as Record<string, unknown>)?.user_id).toBe(userId);
    } else if (entry.op === "upsert") {
      for (const row of entry.payload as Array<Record<string, unknown>>) {
        expect(row.user_id).toBe(userId);
      }
    } else {
      expect(entry.filters.user_id).toBe(userId);
    }
  }
}

describe("POST /api/inbound/email", () => {
  it("returns 503 when INBOUND_EMAIL_SECRET is not configured", async () => {
    vi.stubEnv("INBOUND_EMAIL_SECRET", "");
    const res = await POST(
      makeReq({
        to: "matthew.depop@mail.sellonflock.com",
        from: "no-reply@depop.com",
        subject: "Test",
        text: "Hello",
      })
    );
    expect(res.status).toBe(503);
  });

  it("rejects requests with missing or invalid secret", async () => {
    const res = await POST(
      makeReq(
        {
          to: "matthew.depop@mail.sellonflock.com",
          from: "no-reply@depop.com",
          subject: "Test",
          text: "Hello",
        },
        { authorization: "Bearer wrong-secret" }
      )
    );
    expect(res.status).toBe(401);
  });

  it("accepts x-flock-email-secret header and stores verification codes, queues 2FA resume, and texts seller", async () => {
    const res = await POST(
      new Request("https://www.sellonflock.com/api/inbound/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-flock-email-secret": TEST_SECRET,
        },
        body: JSON.stringify({
          to: "Matthew <matthew.depop@mail.sellonflock.com>",
          from: "Depop <no-reply@depop.com>",
          subject: "Your Depop verification code",
          text: "Use verification code 482910 to verify your account.",
        }),
      })
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const json = (await res.json()) as {
      ok: boolean;
      matched: boolean;
      eventKind: string;
      extractedCode: string;
      queuedResume: boolean;
      smsNotified: boolean;
      forwardTo: string;
      saleCandidateRaised: boolean;
      delistsQueued: number;
      inboxSyncQueued: boolean;
    };

    expect(json.ok).toBe(true);
    expect(json.matched).toBe(true);
    expect(json.eventKind).toBe("verification");
    expect(json.extractedCode).toBe("482910");
    expect(json.queuedResume).toBe(true);
    expect(json.smsNotified).toBe(true);
    expect(json.forwardTo).toBe("matthew@example.com");
    expect(json.saleCandidateRaised).toBe(false);
    expect(json.delistsQueued).toBe(0);
    expect(json.inboxSyncQueued).toBe(false);

    expect(state.insertedMessages).toHaveLength(1);
    expect(state.insertedMessages[0].extracted_code).toBe("482910");
    expect(state.insertedTasks).toHaveLength(1);
    expect(state.insertedTasks[0]).toMatchObject({
      user_id: "user-1",
      kind: "sign_in",
      channel: "depop",
      status: "queued",
      payload: {
        mode: "password",
        resume2fa: true,
        verificationCode: "482910",
        source: "alias_email",
      },
    });
    expect(state.sentSms).toHaveLength(1);
    expect(state.sentSms[0].body).toContain("482910");
    assertAllPostAliasQueriesScopedToUser("user-1");
  });

  it("supports Resend/Postmark payload shapes and sends instant SMS sale alerts when unmatched", async () => {
    state.alias = {
      id: "alias-2",
      user_id: "user-1",
      channel: "ebay",
      alias_email: "matthew.ebay@mail.sellonflock.com",
      status: "active",
      forward_enabled: true,
      auto_extract_codes: true,
    };
    state.vaultCred = { id: "cred-2", session_status: "connected" };

    const res = await POST(
      makeReq({
        ToFull: [{ Email: "matthew.ebay@mail.sellonflock.com" }],
        FromFull: { Name: "eBay", Email: "ebay@ebay.com" },
        Subject: "Congrats! Your item sold for $120.00",
        TextBody: "You made a sale on Vintage Levi's 501 Jeans. Print your shipping label.",
      })
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      eventKind: string;
      amountUsd: number;
      queuedResume: boolean;
      smsNotified: boolean;
      saleCandidateRaised: boolean;
      delistsQueued: number;
      inboxSyncQueued: boolean;
    };
    expect(json.eventKind).toBe("sale");
    expect(json.amountUsd).toBe(120);
    expect(json.queuedResume).toBe(false);
    expect(json.smsNotified).toBe(true);
    expect(json.saleCandidateRaised).toBe(false);
    expect(json.delistsQueued).toBe(0);
    expect(json.inboxSyncQueued).toBe(false);
    expect(state.insertedTasks).toHaveLength(0);
    expect(state.upsertedDelistTasks).toHaveLength(0);
    expect(state.sentSms).toHaveLength(1);
    expect(state.sentSms[0].body).toContain("SALE ALERT");
    expect(state.sentSms[0].body).toContain("$120.00");
  });

  it("respects auto_extract_codes = false and does not auto-queue resume", async () => {
    state.alias!.auto_extract_codes = false;
    state.alias!.forward_enabled = false;

    const res = await POST(
      makeReq({
        to: "matthew.depop@mail.sellonflock.com",
        from: "no-reply@depop.com",
        subject: "Your Depop verification code is 991204",
        text: "Your verification code is 991204.",
      })
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      extractedCode: string | null;
      queuedResume: boolean;
      forwardTo: string | null;
    };
    expect(json.extractedCode).toBeNull();
    expect(json.queuedResume).toBe(false);
    expect(json.forwardTo).toBeNull();
    expect(state.insertedTasks).toHaveLength(0);
    expect(state.sentSms).toHaveLength(0);
  });

  it("supports Resend data wrapper format and returns forwardTo null when alias is paused", async () => {
    state.alias = {
      id: "alias-3",
      user_id: "user-1",
      channel: "poshmark",
      alias_email: "matthew.poshmark@mail.sellonflock.com",
      status: "paused",
      forward_enabled: true,
      auto_extract_codes: true,
    };
    state.vaultCred = { id: "cred-3", session_status: "connected" };

    const res = await POST(
      makeReq({
        type: "email.received",
        data: {
          to: ["matthew.poshmark@mail.sellonflock.com"],
          from: "Poshmark <support@poshmark.com>",
          subject: "Buyer sent you an offer of $64",
          text: "A buyer made an offer of $64.00 on your Nike Windbreaker.",
        },
      })
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      channel: string;
      eventKind: string;
      amountUsd: number;
      forwardTo: string | null;
      inboxSyncQueued: boolean;
    };
    expect(json.ok).toBe(true);
    expect(json.channel).toBe("poshmark");
    expect(json.eventKind).toBe("offer");
    expect(json.amountUsd).toBe(64);
    expect(json.forwardTo).toBeNull();
    expect(json.inboxSyncQueued).toBe(false);
  });

  it("returns 404 when recipient does not match any provisioned alias", async () => {
    state.alias = null;
    const res = await POST(
      makeReq({
        to: "stranger.depop@mail.sellonflock.com",
        from: "no-reply@depop.com",
        subject: "Hello",
        text: "Hi",
      })
    );
    expect(res.status).toBe(404);
  });

  it("bridges unambiguous sale email into sale_candidates, delist_tasks, deduplicated pixel-worker node_tasks, automation_runs, and informative SMS", async () => {
    state.alias = {
      id: "alias-ebay",
      user_id: "user-1",
      channel: "ebay",
      alias_email: "matthew.ebay@mail.sellonflock.com",
      status: "active",
      forward_enabled: true,
      auto_extract_codes: true,
    };
    state.readyNode = { id: "node-1" };
    // No automation_rules row -> defaults to auto_delist_on_sale = true
    state.automationRules = null;
    state.liveChannelListings = [
      {
        id: "lst-ebay-1",
        item_id: "item-1",
        title: "Vintage Levi's 501 Jeans",
        price: 120,
        url: "https://www.ebay.com/itm/123456",
        items: { title: "Vintage Levi's 501 Jeans", brand: "Levi's", sku: "CL-0001" },
      },
      {
        id: "lst-ebay-2",
        item_id: "item-2",
        title: "Patagonia Synchilla Fleece",
        price: 85,
        url: "https://www.ebay.com/itm/654321",
        items: { title: "Patagonia Synchilla Fleece", brand: "Patagonia", sku: "CL-0002" },
      },
    ];
    state.siblingListings = [
      {
        id: "lst-depop-1",
        item_id: "item-1",
        channel: "depop",
        status: "live",
        url: "https://www.depop.com/products/levis-501",
        title: "Vintage Levi's 501 Jeans",
      },
      {
        id: "lst-posh-1",
        item_id: "item-1",
        channel: "poshmark",
        status: "live",
        url: null, // No URL -> delist_tasks only, NOT queued to pixel worker
        title: "Vintage Levi's 501 Jeans",
      },
      {
        id: "lst-merc-1",
        item_id: "item-1",
        channel: "mercari",
        status: "live",
        url: "https://www.mercari.com/us/item/m123",
        title: "Vintage Levi's 501 Jeans",
      },
    ];
    // Mercari already has an open delist task -> should be deduplicated
    state.existingNodeTasks = [
      { id: "nt-existing", kind: "delist", channel: "mercari", listing_id: "lst-merc-1", status: "queued" },
    ];

    const res = await POST(
      makeReq({
        to: "matthew.ebay@mail.sellonflock.com",
        from: "eBay <ebay@ebay.com>",
        subject: "Congrats! Your item sold for $120.00",
        text: "You made a sale on Vintage Levi's 501 Jeans. Print your shipping label.",
      })
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      saleCandidateRaised: boolean;
      delistsQueued: number;
      inboxSyncQueued: boolean;
      smsNotified: boolean;
    };
    expect(json.ok).toBe(true);
    expect(json.saleCandidateRaised).toBe(true);
    expect(json.delistsQueued).toBe(1);
    expect(json.inboxSyncQueued).toBe(false);
    expect(json.smsNotified).toBe(true);

    // sale_candidates created with misses: 0
    expect(state.insertedSaleCandidates).toEqual([
      expect.objectContaining({
        user_id: "user-1",
        item_id: "item-1",
        listing_id: "lst-ebay-1",
        channel: "ebay",
        misses: 0,
      }),
    ]);

    // delist_tasks upserted for all 3 sibling live listings
    expect(state.upsertedDelistTasks).toHaveLength(3);
    expect(state.upsertedDelistTasks.map((r) => r.listing_id)).toEqual([
      "lst-depop-1",
      "lst-posh-1",
      "lst-merc-1",
    ]);
    expect(state.upsertedDelistTasks[0]).toMatchObject({
      user_id: "user-1",
      item_id: "item-1",
      channel: "depop",
      sold_on: "ebay",
      state: "open",
    });

    // Only Depop queued to pixel worker (Poshmark has no URL, Mercari already open)
    expect(state.insertedTasks).toHaveLength(1);
    expect(state.insertedTasks[0]).toEqual({
      user_id: "user-1",
      kind: "delist",
      channel: "depop",
      item_id: "item-1",
      listing_id: "lst-depop-1",
      payload: {
        url: "https://www.depop.com/products/levis-501",
        title: "Vintage Levi's 501 Jeans",
        source: "alias_email_sale",
        soldOn: "ebay",
      },
      status: "queued",
    });

    // automation_runs logged
    expect(state.insertedAutomationRuns).toHaveLength(1);
    expect(state.insertedAutomationRuns[0]).toMatchObject({
      user_id: "user-1",
      kind: "auto_delist",
      channel: "ebay",
      item_id: "item-1",
      listing_id: "lst-ebay-1",
      status: "queued",
    });

    // Informative SMS mentions auto-queued Depop AND manual Poshmark
    expect(state.sentSms).toHaveLength(1);
    expect(state.sentSms[0].body).toContain("SALE ALERT on eBay ($120.00)");
    expect(state.sentSms[0].body).toContain("Auto-queued delist on Depop");
    expect(state.sentSms[0].body).toContain("Poshmark");

    assertAllPostAliasQueriesScopedToUser("user-1");
  });

  it("never auto-delists when match is ambiguous and keeps the safe SMS alert", async () => {
    state.alias = {
      id: "alias-depop",
      user_id: "user-1",
      channel: "depop",
      alias_email: "matthew.depop@mail.sellonflock.com",
      status: "active",
      forward_enabled: true,
      auto_extract_codes: true,
    };
    state.readyNode = { id: "node-1" };
    state.liveChannelListings = [
      {
        id: "lst-a",
        item_id: "item-a",
        title: "Carhartt Detroit Jacket Black L",
        price: 160,
        items: { title: "Carhartt Detroit Jacket Black L", brand: "Carhartt", sku: "FLK-1" },
      },
      {
        id: "lst-b",
        item_id: "item-b",
        title: "Carhartt Detroit Jacket Tan M",
        price: 160,
        items: { title: "Carhartt Detroit Jacket Tan M", brand: "Carhartt", sku: "FLK-2" },
      },
    ];
    state.siblingListings = [
      {
        id: "lst-other",
        item_id: "item-a",
        channel: "poshmark",
        status: "live",
        url: "https://poshmark.com/listing/abc",
      },
    ];

    const res = await POST(
      makeReq({
        to: "matthew.depop@mail.sellonflock.com",
        from: "Depop <no-reply@depop.com>",
        subject: "You made a sale: Carhartt Detroit Jacket ($160.00)",
        text: "Buyer purchased Carhartt Detroit Jacket for $160.00.",
      })
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      saleCandidateRaised: boolean;
      delistsQueued: number;
      smsNotified: boolean;
    };
    expect(json.saleCandidateRaised).toBe(false);
    expect(json.delistsQueued).toBe(0);
    expect(json.smsNotified).toBe(true);
    expect(state.insertedSaleCandidates).toHaveLength(0);
    expect(state.upsertedDelistTasks).toHaveLength(0);
    expect(state.insertedTasks).toHaveLength(0);
    expect(state.insertedAutomationRuns).toHaveLength(0);
    expect(state.sentSms).toHaveLength(1);
    expect(state.sentSms[0].body).toContain("SALE ALERT on Depop ($160.00)");
    expect(state.sentSms[0].body).toContain("Check Flock right away");
  });

  it("respects automation_rules.auto_delist_on_sale = false while still raising sale_candidate and alerting seller", async () => {
    state.alias = {
      id: "alias-ebay",
      user_id: "user-1",
      channel: "ebay",
      alias_email: "matthew.ebay@mail.sellonflock.com",
      status: "active",
      forward_enabled: true,
      auto_extract_codes: true,
    };
    state.readyNode = { id: "node-1" };
    state.automationRules = { auto_delist_on_sale: false };
    state.liveChannelListings = [
      {
        id: "lst-ebay-1",
        item_id: "item-1",
        title: "Vintage Levi's 501 Jeans",
        price: 120,
        items: { title: "Vintage Levi's 501 Jeans", brand: "Levi's", sku: "CL-0001" },
      },
    ];
    state.siblingListings = [
      {
        id: "lst-depop-1",
        item_id: "item-1",
        channel: "depop",
        status: "live",
        url: "https://www.depop.com/products/levis-501",
      },
    ];

    const res = await POST(
      makeReq({
        to: "matthew.ebay@mail.sellonflock.com",
        from: "eBay <ebay@ebay.com>",
        subject: "You sold Vintage Levi's 501 Jeans for $120.00",
        text: "Order confirmed for Vintage Levi's 501 Jeans.",
      })
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      saleCandidateRaised: boolean;
      delistsQueued: number;
      smsNotified: boolean;
    };
    expect(json.saleCandidateRaised).toBe(true);
    expect(json.delistsQueued).toBe(0);
    expect(json.smsNotified).toBe(true);
    expect(state.upsertedDelistTasks).toHaveLength(0);
    expect(state.insertedTasks).toHaveLength(0);
    expect(state.insertedAutomationRuns).toHaveLength(0);
    expect(state.sentSms[0].body).toContain("Still live on Depop");
    expect(state.sentSms[0].body).toContain("take down manually");
  });

  it("creates delist_tasks but queues 0 pixel-worker tasks when seller has no ready cloud browser node", async () => {
    state.alias = {
      id: "alias-ebay",
      user_id: "user-1",
      channel: "ebay",
      alias_email: "matthew.ebay@mail.sellonflock.com",
      status: "active",
      forward_enabled: true,
      auto_extract_codes: true,
    };
    state.readyNode = null;
    state.liveChannelListings = [
      {
        id: "lst-ebay-1",
        item_id: "item-1",
        title: "Vintage Levi's 501 Jeans",
        price: 120,
        items: { title: "Vintage Levi's 501 Jeans", brand: "Levi's", sku: "CL-0001" },
      },
    ];
    state.siblingListings = [
      {
        id: "lst-depop-1",
        item_id: "item-1",
        channel: "depop",
        status: "live",
        url: "https://www.depop.com/products/levis-501",
      },
    ];

    const res = await POST(
      makeReq({
        to: "matthew.ebay@mail.sellonflock.com",
        from: "eBay <ebay@ebay.com>",
        subject: "You sold Vintage Levi's 501 Jeans for $120.00",
        text: "Order confirmed for Vintage Levi's 501 Jeans.",
      })
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as { saleCandidateRaised: boolean; delistsQueued: number };
    expect(json.saleCandidateRaised).toBe(true);
    expect(json.delistsQueued).toBe(0);
    expect(state.upsertedDelistTasks).toHaveLength(1);
    expect(state.insertedTasks).toHaveLength(0);
    expect(state.insertedAutomationRuns).toHaveLength(1);
    expect(state.insertedAutomationRuns[0].status).toBe("skipped");
    expect(state.sentSms[0].body).toContain("Still live on Depop");
  });

  it("handles sale_candidates lifecycle: skips sold/open duplicates and reopens still_up rows", async () => {
    state.alias = {
      id: "alias-ebay",
      user_id: "user-1",
      channel: "ebay",
      alias_email: "matthew.ebay@mail.sellonflock.com",
      status: "active",
      forward_enabled: true,
      auto_extract_codes: true,
    };
    state.readyNode = { id: "node-1" };
    state.liveChannelListings = [
      {
        id: "lst-ebay-1",
        item_id: "item-1",
        title: "Vintage Levi's 501 Jeans",
        price: 120,
        items: { title: "Vintage Levi's 501 Jeans", brand: "Levi's", sku: "CL-0001" },
      },
    ];
    state.siblingListings = [
      {
        id: "lst-depop-1",
        item_id: "item-1",
        channel: "depop",
        status: "live",
        url: "https://www.depop.com/products/levis-501",
      },
    ];

    // 1. Existing state = 'sold' -> never reopen, never re-delist, never re-notify
    state.existingSaleCandidate = { id: "sc-1", state: "sold", listing_id: "lst-ebay-1" };
    const soldRes = await POST(
      makeReq({
        to: "matthew.ebay@mail.sellonflock.com",
        from: "eBay <ebay@ebay.com>",
        subject: "Shipping label ready for Vintage Levi's 501 Jeans",
        text: "Print your shipping label for Vintage Levi's 501 Jeans.",
      })
    );
    const soldJson = (await soldRes.json()) as {
      saleCandidateRaised: boolean;
      delistsQueued: number;
      smsNotified: boolean;
    };
    expect(soldJson.saleCandidateRaised).toBe(false);
    expect(soldJson.delistsQueued).toBe(0);
    expect(soldJson.smsNotified).toBe(false);
    expect(state.updatedSaleCandidates).toHaveLength(0);
    expect(state.insertedTasks).toHaveLength(0);

    // 2. Existing state = 'open' and delist already open -> don't re-notify
    state.existingSaleCandidate = { id: "sc-1", state: "open", listing_id: "lst-ebay-1" };
    state.existingNodeTasks = [
      { id: "nt-1", kind: "delist", channel: "depop", listing_id: "lst-depop-1", status: "queued" },
    ];
    const openRes = await POST(
      makeReq({
        to: "matthew.ebay@mail.sellonflock.com",
        from: "eBay <ebay@ebay.com>",
        subject: "Shipping label ready for Vintage Levi's 501 Jeans",
        text: "Print your shipping label for Vintage Levi's 501 Jeans.",
      })
    );
    const openJson = (await openRes.json()) as {
      saleCandidateRaised: boolean;
      delistsQueued: number;
      smsNotified: boolean;
    };
    expect(openJson.saleCandidateRaised).toBe(false);
    expect(openJson.delistsQueued).toBe(0);
    expect(openJson.smsNotified).toBe(false);
    expect(state.updatedSaleCandidates).toHaveLength(0);

    // 3. Existing state = 'still_up' -> reopen with misses: 0 and queue delist
    state.existingSaleCandidate = { id: "sc-1", state: "still_up", listing_id: "lst-ebay-1" };
    state.existingNodeTasks = [];
    const reopenRes = await POST(
      makeReq({
        to: "matthew.ebay@mail.sellonflock.com",
        from: "eBay <ebay@ebay.com>",
        subject: "You sold Vintage Levi's 501 Jeans for $120.00",
        text: "Buyer paid $120.00 for Vintage Levi's 501 Jeans.",
      })
    );
    const reopenJson = (await reopenRes.json()) as {
      saleCandidateRaised: boolean;
      delistsQueued: number;
      smsNotified: boolean;
    };
    expect(reopenJson.saleCandidateRaised).toBe(true);
    expect(reopenJson.delistsQueued).toBe(1);
    expect(reopenJson.smsNotified).toBe(true);
    expect(state.updatedSaleCandidates).toEqual([
      expect.objectContaining({ state: "open", misses: 0, resolved_at: null }),
    ]);
  });

  it("queues deduplicated sync_inbox tasks on offer and buyer_message emails when a ready node exists", async () => {
    state.alias = {
      id: "alias-posh",
      user_id: "user-1",
      channel: "poshmark",
      alias_email: "matthew.poshmark@mail.sellonflock.com",
      status: "active",
      forward_enabled: true,
      auto_extract_codes: true,
    };
    state.readyNode = { id: "node-1" };

    // 1. Offer email -> queues sync_inbox
    const offerRes = await POST(
      makeReq({
        to: "matthew.poshmark@mail.sellonflock.com",
        from: "Poshmark <support@poshmark.com>",
        subject: "Buyer sent you an offer of $64",
        text: "A buyer made an offer of $64.00 on your Nike Windbreaker.",
      })
    );
    expect(offerRes.status).toBe(200);
    const offerJson = (await offerRes.json()) as {
      eventKind: string;
      inboxSyncQueued: boolean;
      saleCandidateRaised: boolean;
      delistsQueued: number;
    };
    expect(offerJson.eventKind).toBe("offer");
    expect(offerJson.inboxSyncQueued).toBe(true);
    expect(offerJson.saleCandidateRaised).toBe(false);
    expect(offerJson.delistsQueued).toBe(0);
    expect(state.insertedTasks).toEqual([
      {
        user_id: "user-1",
        kind: "sync_inbox",
        channel: "poshmark",
        payload: {
          source: "alias_email",
          eventKind: "offer",
          subject: "Buyer sent you an offer of $64",
        },
        status: "queued",
      },
    ]);
    assertAllPostAliasQueriesScopedToUser("user-1");

    // 2. Duplicate buyer_message while sync_inbox is already queued -> skipped
    state.insertedTasks = [];
    state.existingNodeTasks = [
      { id: "nt-sync-1", kind: "sync_inbox", channel: "poshmark", status: "queued" },
    ];
    const dupRes = await POST(
      makeReq({
        to: "matthew.poshmark@mail.sellonflock.com",
        from: "Poshmark <support@poshmark.com>",
        subject: "New message from @alex about Nike Windbreaker",
        text: "@alex sent you a new message: What is the pit-to-pit measurement?",
      })
    );
    const dupJson = (await dupRes.json()) as { eventKind: string; inboxSyncQueued: boolean };
    expect(dupJson.eventKind).toBe("buyer_message");
    expect(dupJson.inboxSyncQueued).toBe(false);
    expect(state.insertedTasks).toHaveLength(0);

    // 3. buyer_message when no open sync_inbox exists -> queues sync_inbox
    state.existingNodeTasks = [];
    const msgRes = await POST(
      makeReq({
        to: "matthew.poshmark@mail.sellonflock.com",
        from: "Poshmark <support@poshmark.com>",
        subject: "New message from @alex about Nike Windbreaker",
        text: "@alex sent you a new message: What is the pit-to-pit measurement?",
      })
    );
    const msgJson = (await msgRes.json()) as { eventKind: string; inboxSyncQueued: boolean };
    expect(msgJson.eventKind).toBe("buyer_message");
    expect(msgJson.inboxSyncQueued).toBe(true);
    expect(state.insertedTasks).toEqual([
      {
        user_id: "user-1",
        kind: "sync_inbox",
        channel: "poshmark",
        payload: {
          source: "alias_email",
          eventKind: "buyer_message",
          subject: "New message from @alex about Nike Windbreaker",
        },
        status: "queued",
      },
    ]);
  });
});
