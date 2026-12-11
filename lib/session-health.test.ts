import { describe, expect, it } from "vitest";
import {
  AWAITING_BROWSER_STUCK_MINUTES,
  DAY_MS,
  HOUR_MS,
  MAX_SESSION_CHECKS_PER_TICK,
  MINUTE_MS,
  NODE_LAUNCH_PATH,
  REAUTH_ALERT_COOLDOWN_HOURS,
  SESSION_CHECK_COOLDOWN_HOURS,
  SESSION_STALE_DAYS,
  STALE_DELIST_THRESHOLD_HOURS,
  assessVaultSessions,
  buildReauthAlert,
  buildStaleDelistReminder,
  filterReauthAlerts,
  findLastReauthAlertAt,
  findStaleDelistGroups,
  hasSentStaleDelistAlertToday,
  pickChannelsDueForSessionCheck,
  shouldNotifyReauth,
  utcDateKey,
  type OpenDelistTaskRow,
  type RecentSignInTaskRow,
  type VaultSessionRow,
} from "./session-health";

const NOW = new Date("2026-12-11T14:00:00.000Z");
const agoMs = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const daysAgo = (d: number) => agoMs(d * DAY_MS);
const hoursAgo = (h: number) => agoMs(h * HOUR_MS);
const minsAgo = (m: number) => agoMs(m * MINUTE_MS);

function credRow(over: Partial<VaultSessionRow> = {}): VaultSessionRow {
  return {
    channel: "depop",
    session_status: "connected",
    last_login_at: daysAgo(2),
    last_error: null,
    updated_at: daysAgo(2),
    ...over,
  };
}

describe("assessVaultSessions", () => {
  it("classifies fresh connected sessions as healthy", () => {
    const [res] = assessVaultSessions([credRow({ last_login_at: daysAgo(3) })], NOW);
    expect(res.state).toBe("healthy");
    expect(res.channel).toBe("depop");
    expect(res.label).toBe("Depop");
    expect(res.vaultUrl).toBe("/vault?connect=depop");
    expect(res.launchUrl).toBe(NODE_LAUNCH_PATH);
  });

  it("classifies connected sessions >= 7 days old (or missing last_login_at) as stale", () => {
    const assessed = assessVaultSessions(
      [
        credRow({ channel: "depop", last_login_at: daysAgo(SESSION_STALE_DAYS) }),
        credRow({ channel: "poshmark", last_login_at: null }),
        credRow({ channel: "ebay", last_login_at: "not-a-date" }),
      ],
      NOW
    );
    expect(assessed.every((a) => a.state === "stale")).toBe(true);
    expect(assessed.every((a) => !a.reason.includes("NaN"))).toBe(true);
  });

  it("classifies needs_2fa and failed sessions as needs_reauth with normalized error text", () => {
    const longErr = "Session expired on marketplace because ".repeat(6);
    const assessed = assessVaultSessions(
      [
        credRow({
          channel: "depop",
          session_status: "needs_2fa",
          last_error: "Enter SMS code sent to ***1234",
        }),
        credRow({
          channel: "mercari",
          session_status: "failed",
          last_error: longErr,
        }),
      ],
      NOW
    );

    expect(assessed.map((a) => a.state)).toEqual(["needs_reauth", "needs_reauth"]);
    const depop = assessed.find((a) => a.channel === "depop")!;
    const mercari = assessed.find((a) => a.channel === "mercari")!;
    expect(depop.reason).toContain("Enter SMS code");
    expect(mercari.reason.length).toBeLessThan(200);
    expect(mercari.reason).toContain("…");
  });

  it("treats awaiting_browser < 30 min as healthy and >= 30 min (or unreadable) as needs_reauth", () => {
    const assessed = assessVaultSessions(
      [
        credRow({
          channel: "depop",
          session_status: "awaiting_browser",
          updated_at: minsAgo(AWAITING_BROWSER_STUCK_MINUTES - 5),
        }),
        credRow({
          channel: "poshmark",
          session_status: "awaiting_browser",
          updated_at: minsAgo(AWAITING_BROWSER_STUCK_MINUTES),
        }),
        credRow({
          channel: "grailed",
          session_status: "awaiting_browser",
          updated_at: "corrupt-timestamp",
        }),
      ],
      NOW
    );

    expect(assessed.find((a) => a.channel === "depop")?.state).toBe("healthy");
    expect(assessed.find((a) => a.channel === "poshmark")?.state).toBe("needs_reauth");
    expect(assessed.find((a) => a.channel === "grailed")?.state).toBe("needs_reauth");
    expect(assessed.find((a) => a.channel === "grailed")?.reason).not.toContain("NaN");
  });

  it("keeps signing_in, saved, and future-timestamped sessions healthy", () => {
    const assessed = assessVaultSessions(
      [
        credRow({ channel: "depop", session_status: "signing_in" }),
        credRow({ channel: "ebay", session_status: "saved" }),
        credRow({
          channel: "vinted",
          session_status: "connected",
          last_login_at: minsAgo(-120),
        }),
      ],
      NOW
    );
    expect(assessed.every((a) => a.state === "healthy")).toBe(true);
    expect(filterReauthAlerts(assessed)).toHaveLength(0);
  });

  it("sorts needs_reauth before stale before healthy and oldest first within each bucket", () => {
    const assessed = assessVaultSessions(
      [
        credRow({ channel: "ebay", session_status: "connected", last_login_at: daysAgo(1) }),
        credRow({ channel: "depop", session_status: "connected", last_login_at: daysAgo(8) }),
        credRow({ channel: "poshmark", session_status: "connected", last_login_at: daysAgo(14) }),
        credRow({ channel: "mercari", session_status: "failed", updated_at: hoursAgo(2) }),
        credRow({ channel: "grailed", session_status: "needs_2fa", updated_at: hoursAgo(5) }),
      ],
      NOW
    );

    expect(assessed.map((a) => `${a.channel}:${a.state}`)).toEqual([
      "grailed:needs_reauth",
      "mercari:needs_reauth",
      "poshmark:stale",
      "depop:stale",
      "ebay:healthy",
    ]);
    expect(filterReauthAlerts(assessed).map((a) => a.channel)).toEqual(["grailed", "mercari"]);
  });
});

describe("pickChannelsDueForSessionCheck", () => {
  it("picks stalest connected channels capped at max 2 per tick", () => {
    const sessions = assessVaultSessions(
      [
        credRow({ channel: "depop", last_login_at: daysAgo(9) }),
        credRow({ channel: "poshmark", last_login_at: daysAgo(20) }),
        credRow({ channel: "ebay", last_login_at: daysAgo(12) }),
        credRow({ channel: "mercari", last_login_at: daysAgo(2) }), // healthy
        credRow({ channel: "grailed", session_status: "failed" }), // needs_reauth
      ],
      NOW
    );

    const due = pickChannelsDueForSessionCheck({
      sessions,
      recentSignInTasks: [],
      now: NOW,
    });

    expect(due).toHaveLength(MAX_SESSION_CHECKS_PER_TICK);
    expect(due).toEqual(["poshmark", "ebay"]);
  });

  it("excludes channels with an open queued/running sign_in task regardless of age", () => {
    const sessions = assessVaultSessions(
      [
        credRow({ channel: "depop", last_login_at: daysAgo(15) }),
        credRow({ channel: "poshmark", last_login_at: daysAgo(14) }),
        credRow({ channel: "ebay", last_login_at: daysAgo(10) }),
      ],
      NOW
    );

    const tasks: RecentSignInTaskRow[] = [
      { channel: "depop", status: "queued", requested_at: daysAgo(3) },
      { channel: "poshmark", status: "running", requested_at: hoursAgo(1) },
    ];

    const due = pickChannelsDueForSessionCheck({
      sessions,
      recentSignInTasks: tasks,
      now: NOW,
    });

    expect(due).toEqual(["ebay"]);
  });

  it("excludes channels checked within 24h and allows channels checked >= 24h ago or cancelled", () => {
    const sessions = assessVaultSessions(
      [
        credRow({ channel: "depop", last_login_at: daysAgo(15) }),
        credRow({ channel: "poshmark", last_login_at: daysAgo(14) }),
        credRow({ channel: "ebay", last_login_at: daysAgo(13) }),
      ],
      NOW
    );

    const tasks: RecentSignInTaskRow[] = [
      {
        channel: "depop",
        status: "done",
        requested_at: hoursAgo(SESSION_CHECK_COOLDOWN_HOURS - 2),
        finished_at: hoursAgo(SESSION_CHECK_COOLDOWN_HOURS - 2),
      },
      {
        channel: "poshmark",
        status: "done",
        requested_at: hoursAgo(SESSION_CHECK_COOLDOWN_HOURS + 1),
        finished_at: hoursAgo(SESSION_CHECK_COOLDOWN_HOURS),
      },
      {
        channel: "ebay",
        status: "cancelled",
        requested_at: hoursAgo(1),
      },
    ];

    const due = pickChannelsDueForSessionCheck({
      sessions,
      recentSignInTasks: tasks,
      now: NOW,
    });

    expect(due).toEqual(["poshmark", "ebay"]);
  });
});

describe("shouldNotifyReauth, buildReauthAlert & findLastReauthAlertAt", () => {
  it("enforces the 12-hour re-alert cooldown", () => {
    expect(shouldNotifyReauth(null, NOW)).toBe(true);
    expect(shouldNotifyReauth(undefined, NOW)).toBe(true);
    expect(shouldNotifyReauth("bad-date", NOW)).toBe(true);
    expect(shouldNotifyReauth(hoursAgo(REAUTH_ALERT_COOLDOWN_HOURS - 1), NOW)).toBe(false);
    expect(shouldNotifyReauth(hoursAgo(-2), NOW)).toBe(false);
    expect(shouldNotifyReauth(hoursAgo(REAUTH_ALERT_COOLDOWN_HOURS), NOW)).toBe(true);
    expect(shouldNotifyReauth(hoursAgo(REAUTH_ALERT_COOLDOWN_HOURS + 5), NOW)).toBe(true);
  });

  it("builds 1-tap Vault URL for needs_2fa and launch URL for failed/awaiting_browser with ready node", () => {
    const [twoFa, failed, stuck] = assessVaultSessions(
      [
        credRow({ channel: "depop", session_status: "needs_2fa", updated_at: hoursAgo(3) }),
        credRow({
          channel: "poshmark",
          session_status: "failed",
          last_error: "Cookies expired",
          updated_at: hoursAgo(2),
        }),
        credRow({
          channel: "mercari",
          session_status: "awaiting_browser",
          updated_at: minsAgo(45),
        }),
      ],
      NOW
    );

    const twoFaAlert = buildReauthAlert(twoFa, {
      hasReadyNode: true,
      appUrl: "https://www.sellonflock.com/",
    });
    expect(twoFaAlert.url).toBe("/vault?connect=depop");
    expect(twoFaAlert.tag).toBe("reauth-depop");
    expect(twoFaAlert.smsBody).toContain("https://www.sellonflock.com/vault?connect=depop");
    expect(twoFaAlert.push.title).toContain("Depop");

    const failedWithNode = buildReauthAlert(failed, { hasReadyNode: true });
    expect(failedWithNode.url).toBe("/api/nodes/launch");
    expect(failedWithNode.smsBody).toContain("https://www.sellonflock.com/api/nodes/launch");
    expect(failedWithNode.push.body).toContain("Cookies expired");

    const failedNoNode = buildReauthAlert(failed, { hasReadyNode: false });
    expect(failedNoNode.url).toBe("/vault?connect=poshmark");
    expect(failedNoNode.smsBody).toContain("/vault?connect=poshmark");

    const stuckWithNode = buildReauthAlert(stuck, { hasReadyNode: true });
    expect(stuckWithNode.url).toBe("/api/nodes/launch");
    expect(stuckWithNode.push.title).toContain("Mercari");
  });

  it("matches prior outbound re-auth alerts per channel without cross-channel collisions", () => {
    const [depopAlert, poshAlert] = assessVaultSessions(
      [
        credRow({ channel: "depop", session_status: "needs_2fa", updated_at: hoursAgo(3) }),
        credRow({ channel: "poshmark", session_status: "failed", updated_at: hoursAgo(2) }),
      ],
      NOW
    );

    const depopPayload = buildReauthAlert(depopAlert, { hasReadyNode: true });
    const poshPayload = buildReauthAlert(poshAlert, { hasReadyNode: true });

    const logs = [
      { body: depopPayload.smsBody, created_at: hoursAgo(4) },
      { body: "Your Nike jacket is listed on eBay!", created_at: hoursAgo(1) },
      { body: poshPayload.smsBody, created_at: hoursAgo(2) },
    ];

    expect(findLastReauthAlertAt(logs, "depop")).toBe(hoursAgo(4));
    expect(findLastReauthAlertAt(logs, "poshmark")).toBe(hoursAgo(2));
    expect(findLastReauthAlertAt(logs, "ebay")).toBeNull();
  });
});

describe("findStaleDelistGroups & buildStaleDelistReminder", () => {
  function taskRow(over: Partial<OpenDelistTaskRow> = {}): OpenDelistTaskRow {
    return {
      id: "dt-1",
      item_id: "item-1",
      listing_id: "lst-1",
      channel: "poshmark",
      created_at: hoursAgo(STALE_DELIST_THRESHOLD_HOURS),
      item_title: "Vintage Carhartt Jacket",
      sold_on: "depop",
      url: "https://poshmark.com/listing/123",
      ...over,
    };
  }

  it("ignores tasks younger than 6 hours and unreadable timestamps", () => {
    const groups = findStaleDelistGroups(
      [
        taskRow({ id: "dt-young", created_at: hoursAgo(5) }),
        taskRow({ id: "dt-future", created_at: hoursAgo(-1) }),
        taskRow({ id: "dt-bad", created_at: "invalid" }),
      ],
      NOW
    );
    expect(groups).toEqual([]);
    expect(buildStaleDelistReminder(groups, NOW)).toBeNull();
  });

  it("groups stale open delists by item_id and formats a crisp single-item reminder", () => {
    const groups = findStaleDelistGroups(
      [
        taskRow({
          id: "dt-1",
          item_id: "item-1",
          listing_id: "lst-1",
          channel: "poshmark",
          created_at: hoursAgo(6),
        }),
        taskRow({
          id: "dt-2",
          item_id: "item-1",
          listing_id: "lst-2",
          channel: "mercari",
          created_at: hoursAgo(6),
        }),
        taskRow({
          id: "dt-young",
          item_id: "item-2",
          listing_id: "lst-3",
          channel: "ebay",
          created_at: hoursAgo(2),
        }),
      ],
      NOW
    );

    expect(groups).toHaveLength(1);
    expect(groups[0].itemId).toBe("item-1");
    expect(groups[0].hoursOpen).toBe(6);
    expect(groups[0].channels).toEqual(["poshmark", "mercari"]);

    const reminder = buildStaleDelistReminder(groups, NOW);
    expect(reminder).not.toBeNull();
    expect(reminder!.tag).toBe(`stale-delist-${utcDateKey(NOW)}`);
    expect(reminder!.tag).toBe("stale-delist-2026-12-11");
    expect(reminder!.push.url).toBe("/");
    expect(reminder!.push.tag).toBe("stale-delist-2026-12-11");
    expect(reminder!.push.body).toBe(
      "Sold 6h ago: Vintage Carhartt Jacket is still live on Poshmark & Mercari — take them down so it doesn't double-sell."
    );
    expect(reminder!.smsBody).toContain(reminder!.push.body);
    expect(reminder!.smsBody).toContain("https://www.sellonflock.com/");
  });

  it("uses singular grammar for one listing and summarizes multi-item queues oldest-first", () => {
    const single = buildStaleDelistReminder(
      findStaleDelistGroups([taskRow({ channel: "mercari", created_at: hoursAgo(8) })], NOW),
      NOW
    );
    expect(single!.push.body).toBe(
      "Sold 8h ago: Vintage Carhartt Jacket is still live on Mercari — take it down so it doesn't double-sell."
    );

    const multi = buildStaleDelistReminder(
      findStaleDelistGroups(
        [
          taskRow({
            id: "dt-a",
            item_id: "item-newer",
            listing_id: "lst-a",
            channel: "ebay",
            item_title: "Levi's 501 Jeans",
            created_at: hoursAgo(7),
          }),
          taskRow({
            id: "dt-b",
            item_id: "item-older",
            listing_id: "lst-b",
            channel: "poshmark",
            item_title: "Arc'teryx Beta Jacket",
            created_at: hoursAgo(12),
          }),
          taskRow({
            id: "dt-c",
            item_id: "item-older",
            listing_id: "lst-c",
            channel: "grailed",
            item_title: "Arc'teryx Beta Jacket",
            created_at: hoursAgo(11),
          }),
        ],
        NOW
      ),
      NOW
    );

    expect(multi!.itemCount).toBe(2);
    expect(multi!.totalListings).toBe(3);
    expect(multi!.groups[0].itemId).toBe("item-older");
    expect(multi!.push.title).toBe("3 sold listings still live");
    expect(multi!.push.body).toContain("Sold 12h ago: Arc'teryx Beta Jacket");
    expect(multi!.push.body).toContain("Poshmark & Grailed");
    expect(multi!.push.body).toContain("+ 1 more sold item, 3 listings total");
  });

  it("detects whether a stale-delist SMS reminder was already sent today (UTC)", () => {
    const reminder = buildStaleDelistReminder(
      findStaleDelistGroups([taskRow({ created_at: hoursAgo(7) })], NOW),
      NOW
    )!;

    expect(
      hasSentStaleDelistAlertToday(
        [{ body: reminder.smsBody, created_at: hoursAgo(2) }],
        NOW
      )
    ).toBe(true);

    expect(
      hasSentStaleDelistAlertToday(
        [{ body: reminder.smsBody, created_at: daysAgo(1) }],
        NOW
      )
    ).toBe(false);

    expect(
      hasSentStaleDelistAlertToday(
        [{ body: "Your Depop listing went live!", created_at: hoursAgo(1) }],
        NOW
      )
    ).toBe(false);
  });
});
