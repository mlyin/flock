import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_AUTO_ONBOARD_CHANNELS,
  buildAutoOnboardSmsSummary,
  deriveHandleSeed,
  filterChannelsForAccountCreation,
} from "./auto-onboard";

type MockRow = Record<string, unknown>;

const { mockAdminFactory } = vi.hoisted(() => ({
  mockAdminFactory: vi.fn(),
}));

vi.mock("./supabase/server", () => ({
  supabaseAdmin: () => mockAdminFactory(),
}));

import { autoCreateMarketplaceAccountsForUser } from "./auto-onboard-server";

describe("lib/auto-onboard pure helpers", () => {
  it("falls back to default channels when requested list is empty", () => {
    const plan = filterChannelsForAccountCreation([], []);
    expect(plan.toCreate).toEqual(DEFAULT_AUTO_ONBOARD_CHANNELS);
    expect(plan.alreadyConnected).toEqual([]);
    expect(plan.unsupported).toEqual([]);
  });

  it("never clobbers already-connected channels and deduplicates in canonical order", () => {
    const plan = filterChannelsForAccountCreation(
      ["mercari", "depop", "depop", "poshmark", "notarealchannel"],
      [
        { channel: "depop", session_status: "connected" },
        { channel: "poshmark", session_status: "failed" },
      ]
    );
    expect(plan.alreadyConnected).toEqual(["depop"]);
    expect(plan.toCreate).toEqual(["poshmark", "mercari"]);
    expect(plan.unsupported).toEqual(["notarealchannel"]);
  });

  it("uses preferred fallback channels when requested is omitted", () => {
    const plan = filterChannelsForAccountCreation(
      undefined,
      [{ channel: "vinted", session_status: "connected" }],
      ["grailed", "vinted"]
    );
    expect(plan.alreadyConnected).toEqual(["vinted"]);
    expect(plan.toCreate).toEqual(["grailed"]);
  });

  it("derives clean handles while skipping raw phone numbers and synthetic sms emails", () => {
    expect(deriveHandleSeed({ handleHint: "Matt's Closet!" })).toBe("mattscloset");
    expect(
      deriveHandleSeed({
        displayName: "+16015551234",
        email: "sms-16015551234@flock.local",
      })
    ).toBe("seller");
    expect(
      deriveHandleSeed({
        displayName: "  ",
        email: "Jane.Doe@gmail.com",
      })
    ).toBe("janedoe");
  });

  it("builds honest iMessage summaries inviting immediate photo upload without claiming CAPTCHA bypass", () => {
    const msg = buildAutoOnboardSmsSummary({
      handle: "matt",
      aliasDomain: "mail.sellonflock.com",
      queued: [
        { channel: "depop", aliasEmail: "matt.depop@mail.sellonflock.com" },
        { channel: "poshmark", aliasEmail: "matt.poshmark@mail.sellonflock.com" },
      ],
      alreadyConnected: ["ebay"],
      hasReadyNode: true,
      identityUrl: "https://www.sellonflock.com/identity",
    });

    expect(msg).toContain("matt.*@mail.sellonflock.com");
    expect(msg).toContain("Depop and Poshmark");
    expect(msg).toContain("text me a photo");
    expect(msg).toContain("CAPTCHA or phone code");
    expect(msg).toContain("Kept your existing eBay connection untouched.");
    expect(msg).toContain("https://www.sellonflock.com/identity");
  });
});

describe("autoCreateMarketplaceAccountsForUser server core", () => {
  const originalKey = process.env.CHANNEL_TOKEN_KEY;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CHANNEL_TOKEN_KEY = randomBytes(32).toString("base64");
  });

  afterEach(() => {
    if (originalKey === undefined) {
      delete process.env.CHANNEL_TOKEN_KEY;
    } else {
      process.env.CHANNEL_TOKEN_KEY = originalKey;
    }
  });

  it("fails closed when CHANNEL_TOKEN_KEY is unset", async () => {
    delete process.env.CHANNEL_TOKEN_KEY;
    const res = await autoCreateMarketplaceAccountsForUser({
      userId: "user-1",
      channels: ["depop"],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("CHANNEL_TOKEN_KEY");
  });

  it("auto-provisions handle, aliases, encrypted Vault passwords, and create_account tasks strictly scoped to userId", async () => {
    const insertedTasks: MockRow[] = [];
    const upsertedVault: MockRow[] = [];
    const insertedIdentities: MockRow[] = [];
    const insertedAliases: MockRow[] = [];
    const profileUpdates: MockRow[] = [];
    const selectedColumns: Array<{ table: string; cols: string }> = [];

    mockAdminFactory.mockReturnValue({
      from: (table: string) => {
        const makeQuery = (op: "select" | "insert" | "upsert" | "update", payload?: MockRow) => {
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
            not(col: string, _op: string, val: unknown) {
              filters.push([col, val]);
              return chain;
            },
            select(cols: string) {
              selectedColumns.push({ table, cols });
              return chain;
            },
            maybeSingle() {
              if (table === "profiles") {
                return Promise.resolve({
                  data: {
                    display_name: "Matt Yin",
                    email: "matt@example.com",
                    preferred_channels: [],
                  },
                  error: null,
                });
              }
              if (table === "nodes") {
                return Promise.resolve({
                  data: {
                    id: "node-1",
                    status: "ready",
                    token_id: "tok-1",
                    extension_tokens: { revoked_at: null },
                  },
                  error: null,
                });
              }
              if (table === "seller_identities") {
                return Promise.resolve({ data: null, error: null });
              }
              if (table === "marketplace_aliases") {
                return Promise.resolve({ data: null, error: null });
              }
              return Promise.resolve({ data: null, error: null });
            },
            single() {
              if (table === "seller_identities" && op === "insert") {
                insertedIdentities.push(payload!);
                return Promise.resolve({ data: payload, error: null });
              }
              if (table === "marketplace_aliases" && op === "insert") {
                insertedAliases.push(payload!);
                return Promise.resolve({ data: payload, error: null });
              }
              return Promise.resolve({ data: payload ?? null, error: null });
            },
            then(resolve: (val: unknown) => unknown) {
              if (table === "vault_credentials" && op === "select") {
                return Promise.resolve(
                  resolve({
                    data: [{ channel: "ebay", session_status: "connected" }],
                    error: null,
                  })
                );
              }
              if (table === "vault_credentials" && op === "upsert") {
                upsertedVault.push(payload!);
                return Promise.resolve(resolve({ data: null, error: null }));
              }
              if (table === "node_tasks" && op === "insert") {
                insertedTasks.push(payload!);
                return Promise.resolve(resolve({ data: null, error: null }));
              }
              if (table === "profiles" && op === "update") {
                profileUpdates.push({ ...payload!, _filters: filters });
                return Promise.resolve(resolve({ data: null, error: null }));
              }
              return Promise.resolve(resolve({ data: null, error: null }));
            },
          };
          return chain;
        };

        return {
          select(cols: string) {
            selectedColumns.push({ table, cols });
            return makeQuery("select");
          },
          insert(payload: MockRow) {
            return makeQuery("insert", payload);
          },
          upsert(payload: MockRow) {
            return makeQuery("upsert", payload);
          },
          update(payload: MockRow) {
            return makeQuery("update", payload);
          },
        };
      },
    });

    const res = await autoCreateMarketplaceAccountsForUser({
      userId: "user-1",
      channels: ["depop", "poshmark", "ebay"],
      source: "sms_agent_yes",
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.handle).toBe("mattyin");
    expect(res.hasReadyNode).toBe(true);
    expect(res.alreadyConnected).toEqual(["ebay"]);
    expect(res.queued).toEqual([
      { channel: "depop", aliasEmail: "mattyin.depop@mail.sellonflock.com" },
      { channel: "poshmark", aliasEmail: "mattyin.poshmark@mail.sellonflock.com" },
    ]);
    expect(res.failed).toEqual([]);

    // Never selects secret columns from vault_credentials.
    const vaultSelects = selectedColumns.filter((s) => s.table === "vault_credentials");
    expect(vaultSelects.length).toBeGreaterThan(0);
    for (const s of vaultSelects) {
      expect(s.cols).not.toContain("password_enc");
      expect(s.cols).not.toContain("totp_secret_enc");
    }

    // Encrypts passwords (never stores plaintext) and scopes every write to user-1.
    expect(insertedIdentities).toHaveLength(1);
    expect(insertedIdentities[0].user_id).toBe("user-1");
    expect(insertedAliases).toHaveLength(2);
    expect(upsertedVault).toHaveLength(2);
    for (const row of upsertedVault) {
      expect(row.user_id).toBe("user-1");
      expect(typeof row.password_enc).toBe("string");
      expect(String(row.password_enc)).toMatch(/^v1\./);
    }

    // Queues one create_account task per unconnected channel.
    expect(insertedTasks).toHaveLength(2);
    expect(insertedTasks.map((t) => [t.user_id, t.kind, t.channel])).toEqual([
      ["user-1", "create_account", "depop"],
      ["user-1", "create_account", "poshmark"],
    ]);

    // Updates profiles.preferred_channels with all 3 channels.
    expect(profileUpdates).toHaveLength(1);
    expect(profileUpdates[0].preferred_channels).toEqual(["ebay", "depop", "poshmark"]);
  });
});
