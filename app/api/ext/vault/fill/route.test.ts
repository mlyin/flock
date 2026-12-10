import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptToken } from "@/lib/secrets";
import { POST } from "./route";

const TEST_KEY = Buffer.alloc(32, 9).toString("base64");

const state = vi.hoisted(() => ({
  who: { userId: "user-1", tokenId: "tok-1" } as { userId: string; tokenId: string } | null,
  node: { id: "node-1", status: "ready" } as { id: string; status: string } | null,
  runningJob: null as { id: string } | null,
  runningTask: { id: "task-1" } as { id: string } | null,
  cred: null as {
    login_identifier: string;
    password_enc: string;
    totp_secret_enc: string | null;
  } | null,
}));

vi.mock("@/lib/exttoken", async () => {
  const actual = await vi.importActual<typeof import("@/lib/exttoken")>("@/lib/exttoken");
  return {
    ...actual,
    verifyTokenDetailed: async () => state.who,
  };
});

vi.mock("@/lib/supabase/server", () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        limit: () => chain,
        maybeSingle: async () => {
          if (table === "nodes") return { data: state.node, error: null };
          if (table === "fill_jobs") return { data: state.runningJob, error: null };
          if (table === "node_tasks") return { data: state.runningTask, error: null };
          if (table === "vault_credentials") return { data: state.cred, error: null };
          return { data: null, error: null };
        },
      };
      return chain;
    },
  }),
}));

beforeEach(() => {
  vi.stubEnv("CHANNEL_TOKEN_KEY", TEST_KEY);
  state.who = { userId: "user-1", tokenId: "tok-1" };
  state.node = { id: "node-1", status: "ready" };
  state.runningJob = null;
  state.runningTask = { id: "task-1" };
  state.cred = {
    login_identifier: "seller@example.com",
    password_enc: encryptToken("ultra-secret-password"),
    totp_secret_enc: encryptToken("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"),
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function req(body: unknown) {
  return new Request("https://www.sellonflock.com/api/ext/vault/fill", {
    method: "POST",
    headers: {
      authorization: "Bearer FLK-TEST-TOKEN",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

describe("POST /api/ext/vault/fill (blind-fill security broker)", () => {
  it("returns 401 when bearer token is invalid", async () => {
    state.who = null;
    const res = await POST(req({ channel: "depop" }));
    expect(res.status).toBe(401);
  });

  it("returns 403 for laptop extension tokens without a ready cloud browser node", async () => {
    state.node = null;
    const res = await POST(req({ channel: "depop" }));
    expect(res.status).toBe(403);
  });

  it("returns 403 when there is no active running job or sign-in task for the requested channel", async () => {
    state.runningJob = null;
    state.runningTask = null;
    const res = await POST(req({ channel: "depop" }));
    expect(res.status).toBe(403);
  });

  it("decrypts password and computes live 6-digit TOTP with no-store for an authorized ready node", async () => {
    const res = await POST(req({ channel: "depop" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const json = (await res.json()) as {
      available: boolean;
      identifier: string;
      password: string;
      totpCode: string;
    };
    expect(json.available).toBe(true);
    expect(json.identifier).toBe("seller@example.com");
    expect(json.password).toBe("ultra-secret-password");
    expect(json.totpCode).toMatch(/^\d{6}$/);
  });

  it("returns 404 when the seller has no Vault credential saved for that channel", async () => {
    state.cred = null;
    const res = await POST(req({ channel: "depop" }));
    expect(res.status).toBe(404);
  });
});
