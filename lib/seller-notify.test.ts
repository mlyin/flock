import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatBatchedSessionAlert,
  sanitizeMarketplaceReplyText,
  sanitizeOutboundText,
  sendSellerNotification,
  shouldDeliverSellerNotification,
  type SellerNotificationCategory,
} from "./seller-notify";

type MockContact = {
  user_id: string;
  phone: string;
  notify_mode?: string;
  notify_on_replies?: boolean;
  last_inbound_at?: string | null;
};

const mockState = vi.hoisted(() => ({
  contacts: [] as MockContact[],
  contactsError: null as { message: string } | null,
  smsFail: false,
  sentSms: [] as Array<{ to: string; body: string }>,
  loggedMessages: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/twilio", () => ({
  sendSms: async (to: string, body: string) => {
    mockState.sentSms.push({ to, body });
    if (mockState.smsFail) {
      return { ok: false as const, error: "Simulated Twilio failure" };
    }
    return { ok: true as const, sid: `SM_NOTIFY_${mockState.sentSms.length}` };
  },
}));

vi.mock("@/lib/supabase/server", () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const eqFilters: Record<string, unknown> = {};
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          eqFilters[col] = val;
          return chain;
        },
        order: () => chain,
        limit: () => chain,
        insert: (row: Record<string, unknown>) => {
          if (table === "sms_messages") {
            mockState.loggedMessages.push(row);
          }
          return Promise.resolve({ error: null });
        },
        then: (resolve: (val: { data: unknown; error: unknown }) => void) => {
          if (table === "sms_contacts") {
            if (mockState.contactsError) {
              resolve({ data: null, error: mockState.contactsError });
              return;
            }
            const filtered = mockState.contacts.filter((c) => {
              for (const [k, v] of Object.entries(eqFilters)) {
                if ((c as Record<string, unknown>)[k] !== v) return false;
              }
              return true;
            });
            resolve({ data: filtered, error: null });
            return;
          }
          resolve({ data: [], error: null });
        },
      };
      return chain;
    },
  }),
}));

beforeEach(() => {
  mockState.contacts = [];
  mockState.contactsError = null;
  mockState.smsFail = false;
  mockState.sentSms = [];
  mockState.loggedMessages = [];
});

describe("sanitizeOutboundText", () => {
  it("replaces spaced, tight, and multiple em dashes with plain hyphens", () => {
    expect(sanitizeOutboundText("Sold 6h ago — take it down now.")).toBe(
      "Sold 6h ago - take it down now."
    );
    expect(sanitizeOutboundText("Confirmed—pickup at 5pm—cash only")).toBe(
      "Confirmed - pickup at 5pm - cash only"
    );
    expect(sanitizeOutboundText("Line 1 — ok\nLine 2 — also ok")).toBe(
      "Line 1 - ok\nLine 2 - also ok"
    );
    expect(sanitizeOutboundText("Hello — world")).not.toContain("—");
  });

  it("strips apartment, unit, suite, and floor numbers from addresses and prose", () => {
    expect(sanitizeOutboundText("Meet at 2244 Jackson Ave, Apt 4B at 5pm.")).toBe(
      "Meet at 2244 Jackson Ave at 5pm."
    );
    expect(
      sanitizeOutboundText("Pickup: 2244 Jackson Ave, Apt. 12A, Long Island City, NY")
    ).toBe("Pickup: 2244 Jackson Ave, Long Island City, NY");
    expect(sanitizeOutboundText("2244 Jackson Ave Unit 12")).toBe("2244 Jackson Ave");
    expect(sanitizeOutboundText("2244 Jackson Ave, Suite 300")).toBe("2244 Jackson Ave");
    expect(sanitizeOutboundText("2244 Jackson Ave, Floor 4")).toBe("2244 Jackson Ave");
    expect(sanitizeOutboundText("2244 Jackson Ave Fl. 12")).toBe("2244 Jackson Ave");
    expect(sanitizeOutboundText("2244 Jackson Ave #12B")).toBe("2244 Jackson Ave");
    expect(sanitizeOutboundText("2244 Jackson Ave, #402")).toBe("2244 Jackson Ave");
    expect(sanitizeOutboundText("2244 Jackson Ave, Floor 4, Apt 4B")).toBe(
      "2244 Jackson Ave"
    );
    expect(sanitizeOutboundText("2244 Jackson Ave, Floor 4, #402")).toBe(
      "2244 Jackson Ave"
    );
    expect(sanitizeOutboundText("2244 Jackson Ave (Apt 4B)")).toBe("2244 Jackson Ave");
    expect(sanitizeOutboundText("Meet at building entrance, Unit 12, Floor 4")).toBe(
      "Meet at building entrance"
    );
    expect(sanitizeOutboundText("Come to lobby #12B at 6pm")).toBe(
      "Come to lobby at 6pm"
    );
    expect(sanitizeOutboundText("2244 Jackson Ave, 4th floor")).toBe("2244 Jackson Ave");
  });

  it("preserves prices, non-address hashes, floor-price prose, URLs, and newlines", () => {
    const msg = [
      "Item #1 is listed at $110 (floor $80).",
      "Your floor price is $80 and unit price is $45.",
      "Order #12345 is confirmed - check https://www.sellonflock.com/api/nodes/launch#top",
    ].join("\n");

    expect(sanitizeOutboundText(msg)).toBe(msg);
  });
});

describe("sanitizeMarketplaceReplyText", () => {
  it("strips street addresses and off-platform payment terms on eBay", () => {
    const raw1 =
      "Sorry for the wait! Feel free to send over an offer and we can go from there, and local pickup works great at 2244 Jackson Ave (outside the building entrance) any afternoon after 12pm with cash or Venmo.";
    const clean1 = sanitizeMarketplaceReplyText(raw1, "ebay");
    expect(clean1).not.toMatch(/2244/i);
    expect(clean1).not.toMatch(/jackson/i);
    expect(clean1).not.toMatch(/cash|venmo/i);
    expect(clean1).toContain("in the area");
    expect(clean1).toContain("any afternoon after 12pm.");

    const raw2 =
      "Sorry for the delayed reply! I am open to a reasonable offer for local pickup outside 2244 Jackson Ave, and afternoons after 12pm work best.";
    const clean2 = sanitizeMarketplaceReplyText(raw2, "ebay");
    expect(clean2).toBe(
      "Sorry for the delayed reply! I am open to a reasonable offer for local pickup in the area, and afternoons after 12pm work best."
    );
  });

  it("preserves neighborhood names and Cashmere on eBay while stripping phone/email/off-platform apps", () => {
    const raw =
      "This Cashmere sweater is available for pickup near Court Sq, Long Island City after checkout on eBay — pay via Zelle or Cash App, text 912-513-8999 or email seller@example.com.";
    const clean = sanitizeMarketplaceReplyText(raw, "ebay");
    expect(clean).toContain("Cashmere");
    expect(clean).toContain("Court Sq, Long Island City");
    expect(clean).not.toMatch(/zelle|cash app|912-513-8999|seller@example\.com|—/i);
  });

  it("preserves street address on Facebook Marketplace while still stripping apt/em dashes", () => {
    const raw = "Pickup works great at 2244 Jackson Ave, Apt 4B — afternoons after 12pm!";
    expect(sanitizeMarketplaceReplyText(raw, "facebook")).toBe(
      "Pickup works great at 2244 Jackson Ave - afternoons after 12pm!"
    );
  });
});

describe("shouldDeliverSellerNotification", () => {
  const highSignalCategories: SellerNotificationCategory[] = [
    "agent_reply",
    "deal_closed",
    "pickup_confirmed",
    "session_alert",
    "daily_drop",
    "system_alert",
  ];

  it("suppresses reply_receipt in deals_only mode while allowing high-signal categories", () => {
    expect(
      shouldDeliverSellerNotification({
        category: "reply_receipt",
        notifyMode: "deals_only",
        notifyOnReplies: true,
      })
    ).toBe(false);

    for (const category of highSignalCategories) {
      expect(
        shouldDeliverSellerNotification({
          category,
          notifyMode: "deals_only",
          notifyOnReplies: true,
        })
      ).toBe(true);
    }
  });

  it("suppresses reply_receipt when notifyOnReplies is false even in all mode", () => {
    expect(
      shouldDeliverSellerNotification({
        category: "reply_receipt",
        notifyMode: "all",
        notifyOnReplies: false,
      })
    ).toBe(false);

    for (const category of highSignalCategories) {
      expect(
        shouldDeliverSellerNotification({
          category,
          notifyMode: "all",
          notifyOnReplies: false,
        })
      ).toBe(true);
    }
  });

  it("delivers all categories when notifyMode is all and notifyOnReplies is true", () => {
    const allCategories: SellerNotificationCategory[] = [
      "reply_receipt",
      ...highSignalCategories,
    ];
    for (const category of allCategories) {
      expect(
        shouldDeliverSellerNotification({
          category,
          notifyMode: "all",
          notifyOnReplies: true,
        })
      ).toBe(true);
    }
  });
});

describe("formatBatchedSessionAlert", () => {
  const launchUrl = "https://www.sellonflock.com/api/nodes/launch";

  it("returns null for 0 channels", () => {
    expect(formatBatchedSessionAlert([], launchUrl)).toBeNull();
  });

  it("formats 1 channel cleanly with zero em dashes", () => {
    const msg = formatBatchedSessionAlert(["facebook"], launchUrl);
    expect(msg).toBe(
      `Quick heads up: reconnect Facebook Marketplace so Flock keeps syncing your live listings:\n${launchUrl}`
    );
    expect(msg).not.toContain("—");
  });

  it("formats 2 channels cleanly with 'and' and deduplicates repeats", () => {
    const msg = formatBatchedSessionAlert(["facebook", "ebay", "facebook"], launchUrl);
    expect(msg).toBe(
      `Quick heads up: reconnect Facebook Marketplace and eBay so Flock keeps syncing your live listings:\n${launchUrl}`
    );
    expect(msg).not.toContain("—");
  });

  it("formats 4 channels cleanly into a single plain-text message with zero em dashes", () => {
    const msg = formatBatchedSessionAlert(
      ["facebook", "ebay", "depop", "poshmark"],
      launchUrl
    );
    expect(msg).toBe(
      `Quick heads up: reconnect Facebook Marketplace, eBay, Depop, and Poshmark so Flock keeps syncing your live listings:\n${launchUrl}`
    );
    expect(msg).not.toContain("—");
  });
});

describe("sendSellerNotification", () => {
  it("silently suppresses reply_receipt when seller is in deals_only mode", async () => {
    mockState.contacts = [
      {
        user_id: "u1",
        phone: "+14155550100",
        notify_mode: "deals_only",
        notify_on_replies: true,
      },
    ];

    const res = await sendSellerNotification({
      userId: "u1",
      phone: "+14155550100",
      category: "reply_receipt",
      body: 'Auto-replied to Alex on Facebook Marketplace (Bike): "Yes still available!"',
    });

    expect(res).toEqual({ ok: true, suppressed: true });
    expect(mockState.sentSms).toHaveLength(0);
    expect(mockState.loggedMessages).toHaveLength(0);
  });

  it("delivers pickup_confirmed in deals_only mode, sanitizes text, and logs outbound row", async () => {
    mockState.contacts = [
      {
        user_id: "u1",
        phone: "+14155550100",
        notify_mode: "deals_only",
        notify_on_replies: false,
      },
    ];

    const res = await sendSellerNotification({
      userId: "u1",
      phone: "+14155550100",
      category: "pickup_confirmed",
      body: "Deal locked — Alex picking up at 2244 Jackson Ave, Apt 4B for $110.",
      sessionId: "sess-1",
    });

    expect(res).toEqual({ ok: true, sid: "SM_NOTIFY_1" });
    expect(mockState.sentSms).toEqual([
      {
        to: "+14155550100",
        body: "Deal locked - Alex picking up at 2244 Jackson Ave for $110.",
      },
    ]);
    expect(mockState.loggedMessages).toHaveLength(1);
    expect(mockState.loggedMessages[0]).toMatchObject({
      user_id: "u1",
      session_id: "sess-1",
      phone: "+14155550100",
      direction: "outbound",
      twilio_sid: "SM_NOTIFY_1",
      body: "Deal locked - Alex picking up at 2244 Jackson Ave for $110.",
    });
  });

  it("defaults gracefully to all/true if sms_contacts columns do not exist yet and supports skipLog", async () => {
    mockState.contactsError = {
      message: 'column sms_contacts.notify_mode does not exist',
    };

    const res = await sendSellerNotification({
      userId: "u1",
      phone: "+14155550100",
      category: "reply_receipt",
      body: "Sent reply to Sam — check your inbox.",
      skipLog: true,
    });

    expect(res).toEqual({ ok: true, sid: "SM_NOTIFY_1" });
    expect(mockState.sentSms).toHaveLength(1);
    expect(mockState.sentSms[0].body).toBe("Sent reply to Sam - check your inbox.");
    expect(mockState.loggedMessages).toHaveLength(0);
  });
});
