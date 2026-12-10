import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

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
  insertedMessages: Array<Record<string, unknown>>;
  insertedTasks: Array<Record<string, unknown>>;
  cancelledTaskFilters: Array<Record<string, unknown>>;
  aliasUpdates: Array<Record<string, unknown>>;
  vaultUpdates: Array<Record<string, unknown>>;
  sentSms: Array<{ to: string; body: string }>;
};

const state = vi.hoisted(
  (): MockState => ({
    alias: null,
    identity: null,
    vaultCred: null,
    smsPhone: null,
    insertedMessages: [],
    insertedTasks: [],
    cancelledTaskFilters: [],
    aliasUpdates: [],
    vaultUpdates: [],
    sentSms: [],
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
      let pendingUpdate: Record<string, unknown> | null = null;
      let pendingInsert: Record<string, unknown> | null = null;
      const filters: Record<string, unknown> = {};

      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          filters[col] = val;
          return chain;
        },
        in: (col: string, val: unknown) => {
          filters[col] = val;
          return chain;
        },
        order: () => chain,
        limit: () => {
          if (table === "marketplace_aliases" && !pendingUpdate && !pendingInsert) {
            return Promise.resolve({
              data: state.alias ? [state.alias] : [],
              error: null,
            });
          }
          return chain;
        },
        maybeSingle: async () => {
          if (table === "seller_identities") return { data: state.identity, error: null };
          if (table === "vault_credentials") return { data: state.vaultCred, error: null };
          if (table === "sms_contacts") {
            return { data: state.smsPhone ? { phone: state.smsPhone } : null, error: null };
          }
          return { data: null, error: null };
        },
        single: async () => {
          if (table === "alias_inbox_messages" && pendingInsert) {
            return { data: { id: "msg-1" }, error: null };
          }
          return { data: null, error: null };
        },
        insert: (row: Record<string, unknown>) => {
          pendingInsert = row;
          if (table === "alias_inbox_messages") {
            state.insertedMessages.push(row);
            return chain;
          }
          if (table === "node_tasks") {
            state.insertedTasks.push(row);
            return Promise.resolve({ error: null });
          }
          return Promise.resolve({ error: null });
        },
        update: (patch: Record<string, unknown>) => {
          pendingUpdate = patch;
          if (table === "marketplace_aliases") state.aliasUpdates.push(patch);
          if (table === "vault_credentials") state.vaultUpdates.push(patch);
          if (table === "node_tasks") state.cancelledTaskFilters.push(patch);
          return chain;
        },
        then: (resolve: (value: { error: null }) => void) => {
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
  state.insertedMessages = [];
  state.insertedTasks = [];
  state.cancelledTaskFilters = [];
  state.aliasUpdates = [];
  state.vaultUpdates = [];
  state.sentSms = [];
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
    };

    expect(json.ok).toBe(true);
    expect(json.matched).toBe(true);
    expect(json.eventKind).toBe("verification");
    expect(json.extractedCode).toBe("482910");
    expect(json.queuedResume).toBe(true);
    expect(json.smsNotified).toBe(true);
    expect(json.forwardTo).toBe("matthew@example.com");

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
  });

  it("supports Resend/Postmark payload shapes and sends instant SMS sale alerts", async () => {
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
    };
    expect(json.eventKind).toBe("sale");
    expect(json.amountUsd).toBe(120);
    expect(json.queuedResume).toBe(false);
    expect(json.smsNotified).toBe(true);
    expect(state.insertedTasks).toHaveLength(0);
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
    };
    expect(json.ok).toBe(true);
    expect(json.channel).toBe("poshmark");
    expect(json.eventKind).toBe("offer");
    expect(json.amountUsd).toBe(64);
    expect(json.forwardTo).toBeNull();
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
});
