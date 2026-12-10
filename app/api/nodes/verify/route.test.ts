import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { encryptToken } from "@/lib/secrets";
import { signNodeLaunchTicket } from "@/lib/vault-server";
import { GET } from "./route";

const TEST_KEY = Buffer.alloc(32, 7).toString("base64");
const TEST_SECRET = "test-node-ticket-signing-secret-0123456789";

const mockNodeRow = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));

vi.mock("@/lib/supabase/server", () => ({
  supabaseAdmin: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            in: () => ({
              maybeSingle: async () => ({ data: mockNodeRow.current, error: null }),
            }),
          }),
        }),
      }),
    }),
  }),
}));

beforeEach(() => {
  vi.stubEnv("CHANNEL_TOKEN_KEY", TEST_KEY);
  vi.stubEnv("NODE_TICKET_SECRET", TEST_SECRET);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://www.sellonflock.com");
  mockNodeRow.current = {
    slug: "house",
    password_enc: encryptToken("s3lkies-pass-xyz"),
    status: "ready",
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function verifyRequest(forwardedUri: string, cookie?: string) {
  const headers: Record<string, string> = { "x-forwarded-uri": forwardedUri };
  if (cookie) headers.cookie = cookie;
  return new NextRequest("https://www.sellonflock.com/api/nodes/verify", { headers });
}

describe("GET /api/nodes/verify (Caddy forward_auth)", () => {
  it("exchanges a valid ?flock_ticket= via 302 with HttpOnly Set-Cookie and clean relative Location", async () => {
    const ticket = signNodeLaunchTicket({
      slug: "house",
      userId: "user-123",
      secret: TEST_SECRET,
      ttlSeconds: 600,
    });
    const res = await GET(verifyRequest(`/n/house/?flock_ticket=${encodeURIComponent(ticket)}&foo=bar`));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/n/house/?foo=bar");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("flock_node_session=");
    expect(setCookie).toContain("Path=/n/house/");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
  });

  it("authorizes cookie-authenticated requests and injects Selkies Basic Auth header", async () => {
    const cookieToken = signNodeLaunchTicket({
      slug: "house",
      userId: "user-123",
      secret: TEST_SECRET,
      ttlSeconds: 43_200,
    });
    const res = await GET(
      verifyRequest("/n/house/websockify", `flock_node_session=${encodeURIComponent(cookieToken)}`)
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const auth = res.headers.get("x-flock-node-auth");
    expect(auth).toBe(`Basic ${Buffer.from("house:s3lkies-pass-xyz", "utf8").toString("base64")}`);
  });

  it("redirects back to /api/nodes/launch when ticket and cookie are missing or forged", async () => {
    const res = await GET(verifyRequest("/n/house/"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://www.sellonflock.com/api/nodes/launch");

    const wrongSlugTicket = signNodeLaunchTicket({
      slug: "other99",
      userId: "user-123",
      secret: TEST_SECRET,
      ttlSeconds: 600,
    });
    const resWrong = await GET(verifyRequest(`/n/house/?flock_ticket=${encodeURIComponent(wrongSlugTicket)}`));
    expect(resWrong.status).toBe(302);
    expect(resWrong.headers.get("location")).toBe("https://www.sellonflock.com/api/nodes/launch");
  });

  it("returns 403 when the verified user does not own an active node for that slug", async () => {
    mockNodeRow.current = null;
    const cookieToken = signNodeLaunchTicket({
      slug: "house",
      userId: "user-123",
      secret: TEST_SECRET,
      ttlSeconds: 43_200,
    });
    const res = await GET(
      verifyRequest("/n/house/", `flock_node_session=${encodeURIComponent(cookieToken)}`)
    );
    expect(res.status).toBe(403);
  });

  it("rejects unknown non-node paths with 403", async () => {
    const res = await GET(verifyRequest("/admin/secret"));
    expect(res.status).toBe(403);
  });
});
