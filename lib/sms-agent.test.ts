import { describe, expect, it } from "vitest";
import {
  SMS_AGENT_TOOLS,
  buildAgentHistorySteps,
  buildSmsAgentSystemInstruction,
  summarizeNetForChannels,
  type AgentStateSnapshot,
} from "./sms-agent";

const EMPTY_STATE: AgentStateSnapshot = {
  onboardingDone: false,
  preferredChannels: [],
  vaultAccounts: [],
  activeDraft: null,
  pendingBuyerMessage: null,
  recentItems: [],
  hasReadyNode: true,
  useHouseNode: true,
};

describe("sms-agent conversation builder & tools", () => {
  it("normalizes consecutive inbound/outbound messages into clean Interaction steps", () => {
    const steps = buildAgentHistorySteps(
      [
        { direction: "inbound", body: "hey" },
        { direction: "outbound", body: "hey! where do you want to sell clothes?" },
        { direction: "inbound", body: "depop and mercari" },
        { direction: "inbound", body: "oh and vinted too" },
      ],
      "oh and vinted too"
    );

    expect(steps).toHaveLength(3);
    expect(steps[0].type).toBe("user_input");
    expect(steps[1].type).toBe("model_output");
    expect(steps[2].type).toBe("user_input");
  });

  it("embeds anti-command instructions, 1-word 'yes' account creation, and live seller context cleanly", () => {
    const prompt = buildSmsAgentSystemInstruction(EMPTY_STATE);
    expect(prompt).toContain("NEVER list commands");
    expect(prompt).toContain("NEVER ask for or accept a password in chat");
    expect(prompt).toContain("create_marketplace_accounts");
    expect(prompt).toContain('"onboardingDone":false');
  });

  it("declares all expected conversational tools with valid schemas", () => {
    const names = SMS_AGENT_TOOLS.map((t) => ("name" in t ? t.name : ""));
    expect(names).toEqual(
      expect.arrayContaining([
        "save_marketplaces",
        "create_marketplace_accounts",
        "save_seller_setup",
        "save_seller_preferences",
        "mark_listing_pending",
        "get_vault_link",
        "get_web_closet_link",
        "submit_verification_code",
        "update_current_item",
        "publish_current_item",
        "add_reference_photos",
        "configure_autopilot",
        "check_inbox",
        "get_closet_overview",
        "reprice_items",
        "respond_to_buyer",
        "mark_item_sold",
      ])
    );

    const updateTool = SMS_AGENT_TOOLS.find((t) => "name" in t && t.name === "update_current_item");
    const updateProps =
      updateTool && "parameters" in updateTool && updateTool.parameters && typeof updateTool.parameters === "object"
        ? (updateTool.parameters as { properties?: Record<string, unknown> }).properties
        : undefined;
    expect(updateProps).toHaveProperty("item_query");
  });

  it("injects saved seller rules verbatim into buildSmsAgentSystemInstruction without em dashes", () => {
    const prompt = buildSmsAgentSystemInstruction({
      ...EMPTY_STATE,
      sellerPreferences: {
        notifyMode: "deals_only",
        notifyOnReplies: false,
        savedRules: [
          "Only ping me when a deal and pickup time are set",
          "Never use em dashes",
          "Always mark Facebook Marketplace listings pending once a buyer commits",
        ],
      },
    });

    expect(prompt).toContain("SAVED SELLER RULES (ALWAYS FOLLOW)");
    expect(prompt).toContain("- Only ping me when a deal and pickup time are set");
    expect(prompt).toContain("- Never use em dashes");
    expect(prompt).toContain("- Always mark Facebook Marketplace listings pending once a buyer commits");
    expect(prompt).toContain("save_seller_preferences");
    expect(prompt).toContain("mark_listing_pending");
    expect(prompt).not.toContain("—");
  });

  it("computes deterministic best net payout across marketplaces", () => {
    const out = summarizeNetForChannels(155, ["depop", "poshmark", "vinted"]);
    expect(out.bestChannel).toBe("vinted");
    expect(out.bestNet).toBe(155);
    expect(out.marketplaceList).toBe("Depop, Poshmark and Vinted");
  });
});
