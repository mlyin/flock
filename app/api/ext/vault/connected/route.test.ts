import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockVerifyTokenDetailed, mockAdminFactory, mockSendSms } = vi.hoisted(() => ({
  mockVerifyTokenDetailed: vi.fn(),
  mockAdminFactory: vi.fn(),
  mockSendSms: vi.fn(),
}));

vi.mock("@/lib/exttoken", () => ({
  CORS: { "access-control-allow-origin": "*" },
  json: (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    }),
  unauthorized: () => new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }),
  verifyTokenDetailed: (...args: unknown[]) => mockVerifyTokenDetailed(...args),
}));

vi.mock("@/lib/supabase/server", () => ({
  supabaseAdmin: () => mockAdminFactory(),
}));

vi.mock("@/lib/twilio", () => ({
  sendSms: (...args: unknown[]) => mockSendSms(...args),
}));

import { POST } from "./route";

describe("POST /api/ext/vault/connected", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendSms.mockResolvedValue({ ok: true, sid: "SM123" });
  });

  it("rejects unauthenticated requests with 401", async () => {
    mockVerifyTokenDetailed.mockResolvedValue(null);
    const res = await POST(
      new Request("https://www.sellonflock.com/api/ext/vault/connected", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: "ebay" }),
      })
    );
    expect(res.status).toBe(401);
  });

  it("rejects laptop/non-ready tokens with 403", async () => {
    mockVerifyTokenDetailed.mockResolvedValue({ userId: "u1", tokenId: "tok1" });
    mockAdminFactory.mockReturnValue({
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: () => Promise.resolve({ data: null, error: null }),
            }),
          }),
        }),
      }),
    });

    const res = await POST(
      new Request("https://www.sellonflock.com/api/ext/vault/connected", {
        method: "POST",
        headers: { authorization: "Bearer test", "content-type": "application/json" },
        body: JSON.stringify({ channel: "ebay" }),
      })
    );
    expect(res.status).toBe(403);
  });

  it("marks vault connected, resumes waiting fill_jobs, and scopes every write by user_id", async () => {
    mockVerifyTokenDetailed.mockResolvedValue({ userId: "u1", tokenId: "tok1" });

    const writes: Array<{ table: string; op: string; payload: unknown; filters: Array<[string, unknown]> }> = [];

    mockAdminFactory.mockReturnValue({
      from: (table: string) => {
        const makeChain = (op: string, payload?: unknown) => {
          const filters: Array<[string, unknown]> = [];
          const chain: Record<string, unknown> = {
            eq(col: string, val: unknown) {
              filters.push([col, val]);
              return chain;
            },
            in(col: string, val: unknown) {
              filters.push([col, val]);
              return chain;
            },
            gte(col: string, val: unknown) {
              filters.push([col, val]);
              return chain;
            },
            order() {
              return chain;
            },
            limit() {
              return chain;
            },
            maybeSingle() {
              if (table === "nodes") {
                return Promise.resolve({ data: { id: "node1", status: "ready" }, error: null });
              }
              if (table === "vault_credentials") {
                return Promise.resolve({
                  data: { id: "vc1", session_status: "awaiting_browser" },
                  error: null,
                });
              }
              if (table === "sms_contacts") {
                return Promise.resolve({ data: { phone: "+16015551234" }, error: null });
              }
              return Promise.resolve({ data: null, error: null });
            },
            then(resolve: (val: unknown) => unknown) {
              if (op !== "select") {
                writes.push({ table, op, payload, filters });
              }
              if (table === "fill_jobs" && op === "select") {
                return Promise.resolve(resolve({ data: [{ id: "fj1" }, { id: "fj2" }], error: null }));
              }
              return Promise.resolve(resolve({ data: null, error: null }));
            },
          };
          return chain;
        };

        return {
          select: () => makeChain("select"),
          update: (payload: unknown) => makeChain("update", payload),
          insert: (payload: unknown) => makeChain("insert", payload),
        };
      },
    });

    const res = await POST(
      new Request("https://www.sellonflock.com/api/ext/vault/connected", {
        method: "POST",
        headers: { authorization: "Bearer test", "content-type": "application/json" },
        body: JSON.stringify({ channel: "ebay", url: "https://www.ebay.com/sh/ovw" }),
      })
    );

    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok: boolean; status: string; resumedCount: number };
    expect(data).toMatchObject({ ok: true, status: "connected", resumedCount: 2 });

    const vaultWrite = writes.find((w) => w.table === "vault_credentials" && w.op === "update");
    expect(vaultWrite?.payload).toMatchObject({ session_status: "connected", last_error: null });
    expect(vaultWrite?.filters).toContainEqual(["user_id", "u1"]);

    const jobResume = writes.find((w) => w.table === "fill_jobs" && w.op === "update");
    expect(jobResume?.payload).toMatchObject({ status: "queued", attempts: 0 });
    expect(jobResume?.filters).toContainEqual(["user_id", "u1"]);

    expect(mockSendSms).toHaveBeenCalledTimes(1);
    expect(mockSendSms.mock.calls[0][1]).toContain("Connected eBay!");
    expect(mockSendSms.mock.calls[0][1]).toContain("resuming your 2 waiting listings");
  });
});
