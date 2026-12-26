import type { Interactions } from "@google/genai";
import { createGeminiClient, GEMINI_FAST_MODEL } from "./ai";
import { CHANNEL_LABEL, CHANNELS, isConsignment, projectedNet, type Channel } from "./fees";
import { VAULT_CHANNELS, VAULT_CHANNEL_SHORT, formatMarketplaceNames } from "./vault";

/**
 * True conversational iMessage reselling agent (Instinct-style).
 *
 * Replaces command-driven regex menus with a real multi-turn Gemini tool-calling
 * loop grounded in live Supabase state and deterministic server tools.
 *
 * Hard invariants:
 *   - Never invents prices, fee rates, or sales facts — every mutation & quote
 *     comes back from deterministic tool handlers (`lib/fees.ts`, `lib/negotiate.ts`,
 *     `lib/sms.ts`).
 *   - Never accepts raw passwords over iMessage — always routes credential setup
 *     to a 1-click encrypted Vault link (`/vault?connect=...`).
 *   - Never outputs command syntax or ALL-CAPS keyword menus ("YES", "VAULT",
 *     "ASK 95 FLOOR 75", "DROP 10%", "LIQUIDATE", "STATUS", "WEB").
 */

export type AgentHistoryMessage = {
  direction: "inbound" | "outbound";
  body: string;
  hasMedia?: boolean;
};

export type AgentStateSnapshot = {
  onboardingDone: boolean;
  preferredChannels: Channel[];
  vaultAccounts: Array<{ channel: Channel; status: string; lastError?: string | null }>;
  activeDraft: {
    itemId: string;
    title: string;
    brand: string | null;
    size: string | null;
    condition: string;
    flaws: string[];
    askPrice: number | null;
    floorPrice: number | null;
    channels: Channel[];
    bestChannel: Channel | null;
    bestNet: number | null;
    pendingQuestions: string[];
    stage: string;
  } | null;
  pendingBuyerMessage: {
    messageId: string;
    channel: Channel;
    itemTitle: string;
    buyerHandle: string;
    kind: string;
    offerAmount: number | null;
    netIfAccepted: number | null;
    floorPrice: number | null;
    suggestedCounter: number | null;
    body: string | null;
  } | null;
  recentItems: Array<{
    id: string;
    title: string;
    status: string;
    askPrice: number | null;
    floorPrice: number | null;
    liveChannels: Channel[];
    draftChannels: Channel[];
  }>;
  hasReadyNode: boolean;
  useHouseNode: boolean;
  googleCalendarConnected?: boolean;
  sellerSetup?: {
    complete: boolean;
    missing: string[];
    fullName: string | null;
    handle: string | null;
    email: string | null;
    phone: string | null;
    shipFromZip: string | null;
    pickupAddress?: string | null;
    defaultFloorPct: number;
  };
  recommendedForDraft?: {
    tier: string;
    recommended: Channel[];
    headline: string;
  } | null;
  automationRules?: {
    autoPriceDropEnabled: boolean;
    priceDropPct: number;
    priceDropEveryDays: number;
    autoRefreshEnabled: boolean;
    autoOfferLikersEnabled: boolean;
  };
  lastInboxSync?: Array<{
    channel: Channel;
    lastSyncAt: string | null;
    found: number;
    error: string | null;
  }>;
  recentBuyerMessages?: Array<{
    id: string;
    channel: Channel;
    buyerHandle: string;
    kind: string;
    offerAmount: number | null;
    body: string | null;
    receivedAt: string | null;
    responded: boolean;
  }>;
  sellerPreferences?: {
    notifyMode: "deals_only" | "all";
    notifyOnReplies: boolean;
    savedRules: string[];
  };
};

export type AgentToolExecutors = {
  saveMarketplaces: (channels: Channel[]) => Promise<Record<string, unknown>>;
  getVaultLink: (channels?: Channel[]) => Promise<Record<string, unknown>>;
  getWebClosetLink: () => Promise<Record<string, unknown>>;
  submitVerificationCode: (code: string, channel?: Channel) => Promise<Record<string, unknown>>;
  updateCurrentItem: (patch: {
    itemQuery?: string;
    title?: string;
    brand?: string;
    size?: string;
    condition?: string;
    color?: string;
    material?: string;
    addFlaws?: string[];
    clearFlaws?: boolean;
    notes?: string;
    askPrice?: number;
    floorPrice?: number;
    channels?: Channel[];
  }) => Promise<Record<string, unknown>>;
  publishCurrentItem: (opts: {
    itemQuery?: string;
    askPrice?: number;
    floorPrice?: number;
    channels?: Channel[];
  }) => Promise<Record<string, unknown>>;
  cancelCurrentDraft: () => Promise<Record<string, unknown>>;
  getClosetOverview: () => Promise<Record<string, unknown>>;
  repriceItems: (opts: {
    scope: "current" | "all_active";
    mode: "percent_drop" | "dollar_drop" | "set_to_floor" | "set_exact";
    amount?: number;
    itemQuery?: string;
  }) => Promise<Record<string, unknown>>;
  respondToBuyer: (opts: {
    action: "accept" | "counter" | "decline" | "reply";
    amount?: number;
    message?: string;
    buyerHandle?: string;
  }) => Promise<Record<string, unknown>>;
  markItemSold: (opts: {
    itemQuery?: string;
    channel?: Channel;
    price?: number;
  }) => Promise<Record<string, unknown>>;
  setupPersonalBrowser: () => Promise<Record<string, unknown>>;
  sendContactCard: () => Promise<Record<string, unknown>>;
  getIdentityLink?: () => Promise<Record<string, unknown>>;
  createMarketplaceAccounts?: (opts: {
    channels?: Channel[];
    handleHint?: string;
  }) => Promise<Record<string, unknown>>;
  runAutopilot?: (opts: {
    action: "refresh" | "share" | "send_offers" | "open_autopilot";
    channels?: Channel[];
    discountPct?: number;
  }) => Promise<Record<string, unknown>>;
  saveSellerSetup?: (input: {
    fullName?: string;
    handle?: string;
    email?: string;
    phone?: string;
    street?: string;
    city?: string;
    state?: string;
    zip?: string;
    defaultFloorPct?: number;
    shippingNote?: string;
  }) => Promise<Record<string, unknown>>;
  addReferencePhotos?: (input: {
    itemQuery?: string;
    count?: number;
    query?: string;
    sourceUrl?: string;
  }) => Promise<Record<string, unknown>>;
  configureAutopilot?: (input: {
    autoPriceDropEnabled?: boolean;
    priceDropPct?: number;
    priceDropEveryDays?: number;
    autoRefreshEnabled?: boolean;
    autoOfferLikersEnabled?: boolean;
    offerDiscountPct?: number;
  }) => Promise<Record<string, unknown>>;
  checkInbox?: (input: { channels?: Channel[] }) => Promise<Record<string, unknown>>;
  schedulePickup?: (input: {
    buyerHandle: string;
    itemQuery?: string;
    pickupTimeIso: string;
    channel?: Channel;
    notes?: string;
  }) => Promise<Record<string, unknown>>;
  saveSellerPreferences?: (input: {
    notifyMode?: "deals_only" | "all";
    notifyOnReplies?: boolean;
    addRule?: string;
    removeRule?: string;
  }) => Promise<Record<string, unknown>>;
  markListingPending?: (input: {
    itemQuery?: string;
    channel?: Channel;
    buyerHandle?: string;
  }) => Promise<Record<string, unknown>>;
};

const CHANNEL_ENUM = [...VAULT_CHANNELS];

export const SMS_AGENT_TOOLS: Interactions.Tool[] = [
  {
    type: "function",
    name: "save_marketplaces",
    description:
      "Save the marketplaces the seller wants to sell items on, mark first-time onboarding complete, and return a 1-click encrypted Vault link pre-queued for any marketplaces that aren't connected yet.",
    parameters: {
      type: "object",
      properties: {
        channels: {
          type: "array",
          items: { type: "string", enum: CHANNEL_ENUM },
          description: "Marketplaces the seller named (e.g. ['ebay', 'facebook', 'mercari', 'depop']).",
        },
      },
      required: ["channels"],
    },
  },
  {
    type: "function",
    name: "get_vault_link",
    description:
      "Generate a 1-click encrypted Vault link so the seller can connect, update, or check marketplace logins safely without ever texting passwords.",
    parameters: {
      type: "object",
      properties: {
        channels: {
          type: "array",
          items: { type: "string", enum: CHANNEL_ENUM },
          description: "Optional specific marketplaces to pre-select in the Vault.",
        },
      },
    },
  },
  {
    type: "function",
    name: "get_web_closet_link",
    description: "Generate a 1-click sign-in link to open the seller's Flock web closet in a browser.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    type: "function",
    name: "submit_verification_code",
    description:
      "Submit an SMS/email verification (2FA) code for a marketplace currently waiting to finish signing in.",
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: "The 4–8 digit verification code." },
        channel: {
          type: "string",
          enum: CHANNEL_ENUM,
          description: "Optional marketplace name if the seller specified one.",
        },
      },
      required: ["code"],
    },
  },
  {
    type: "function",
    name: "update_current_item",
    description:
      "Update details, facts, asking price, floor price, or target marketplaces on the active draft OR any specific item in `recentItems` (pass `item_query` like 'Trek' or 'LED mask'). Returns recalculated exact net payouts.",
    parameters: {
      type: "object",
      properties: {
        item_query: {
          type: "string",
          description:
            "Optional item name/keyword (e.g. 'Trek', 'bike', 'LED mask') to update a specific item from `recentItems` even when another draft is active.",
        },
        title: { type: "string" },
        brand: { type: "string" },
        size: { type: "string" },
        condition: {
          type: "string",
          enum: ["new with tags", "new without tags", "excellent", "good", "fair"],
        },
        color: { type: "string" },
        material: { type: "string" },
        add_flaws: { type: "array", items: { type: "string" } },
        clear_flaws: { type: "boolean" },
        notes: { type: "string" },
        ask_price: { type: "number", description: "New asking price in USD." },
        floor_price: { type: "number", description: "Minimum acceptable price (floor) in USD." },
        channels: {
          type: "array",
          items: { type: "string", enum: CHANNEL_ENUM },
          description: "Full list of marketplaces to post this item on.",
        },
      },
    },
  },
  {
    type: "function",
    name: "publish_current_item",
    description:
      "Draft per-channel copy and queue cross-listings for the active draft item OR any specific item from `recentItems` (pass `item_query` like 'LED mask', 'RF device', or a SKU) on the seller's cloud browser. ONLY call this once the seller agrees or asks to list/post it.",
    parameters: {
      type: "object",
      properties: {
        item_query: {
          type: "string",
          description:
            "Optional item name/keyword (e.g. 'LED mask', 'RF device', 'jeans') to target any draft or item in `recentItems`, not just the most recent one.",
        },
        ask_price: { type: "number", description: "Optional final ask price override in USD." },
        floor_price: { type: "number", description: "Optional final floor price override in USD." },
        channels: {
          type: "array",
          items: { type: "string", enum: CHANNEL_ENUM },
          description: "Optional final marketplace list override.",
        },
      },
    },
  },
  {
    type: "function",
    name: "cancel_current_draft",
    description: "Discard the current item draft when the seller decides not to list it.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    type: "function",
    name: "get_closet_overview",
    description:
      "Read up-to-date inventory, live listings, draft/queued items, pending browser fills, and sales/profit summary.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    type: "function",
    name: "reprice_items",
    description:
      "Lower or adjust asking prices on the current item, a named item, or all active listings. Always respects each item's floor price.",
    parameters: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["current", "all_active"],
          description: "Whether to reprice only the current/named item or all active listed/draft items.",
        },
        mode: {
          type: "string",
          enum: ["percent_drop", "dollar_drop", "set_to_floor", "set_exact"],
          description:
            "percent_drop (e.g. amount=15 for 15% off), dollar_drop (e.g. amount=10 for $10 off), set_to_floor (liquidate at floor), or set_exact (exact new dollar price).",
        },
        amount: {
          type: "number",
          description: "Percentage or dollar amount (not needed for set_to_floor).",
        },
        item_query: {
          type: "string",
          description: "Optional item name/keyword if targeting a specific item (e.g. 'jacket', 'jeans').",
        },
      },
      required: ["scope", "mode"],
    },
  },
  {
    type: "function",
    name: "respond_to_buyer",
    description:
      "Accept, counter, decline, or reply to the current open buyer offer or question on a marketplace.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["accept", "counter", "decline", "reply"] },
        amount: { type: "number", description: "Counter-offer price in USD when action is 'counter'." },
        message: { type: "string", description: "Reply text when answering a buyer question." },
        buyer_handle: {
          type: "string",
          description: "Optional buyer username/handle (e.g. 'kel6119') if targeting a specific synced buyer message.",
        },
      },
      required: ["action"],
    },
  },
  {
    type: "function",
    name: "mark_item_sold",
    description:
      "Record a sale on a marketplace with real fee math and automatically queue cross-channel delists on every other live marketplace.",
    parameters: {
      type: "object",
      properties: {
        item_query: { type: "string", description: "Optional item keyword if not the current active item." },
        channel: { type: "string", enum: CHANNEL_ENUM, description: "Marketplace where it sold." },
        price: { type: "number", description: "Final sale price in USD." },
      },
    },
  },
  {
    type: "function",
    name: "setup_personal_browser",
    description:
      "Provision an isolated private cloud browser and Vault when a seller using shared house accounts asks to switch to their own accounts.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    type: "function",
    name: "send_contact_card",
    description:
      "Send Flock's tappable iMessage contact card (.vcf with name 'Flock' and logo) so the seller can save Flock to their contacts in one tap.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    type: "function",
    name: "get_identity_link",
    description:
      "Generate a 1-click link to Seller Identities (/identity) so a seller can inspect or edit their dedicated per-marketplace alias emails and alias inbox.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    type: "function",
    name: "create_marketplace_accounts",
    description:
      "Automatically provision a Seller Identity handle, dedicated per-marketplace @mail.sellonflock.com alias emails, encrypted Vault credentials, and queue cloud-browser account creation for marketplaces the seller doesn't have yet. Call this immediately when the seller says 'yes' / 'go ahead' / 'make them for me' to creating new accounts (or says they don't have accounts on their chosen sites). Never overwrites already-connected accounts.",
    parameters: {
      type: "object",
      properties: {
        channels: {
          type: "array",
          items: { type: "string", enum: CHANNEL_ENUM },
          description:
            "Optional specific marketplaces to create accounts on; omit to use the seller's preferred marketplaces (or default Depop, Poshmark, eBay, Mercari).",
        },
        handle_hint: {
          type: "string",
          description: "Optional preferred shop username/handle if the seller mentioned one.",
        },
      },
    },
  },
  {
    type: "function",
    name: "run_autopilot",
    description:
      "Run or open Flock's Listing Autopilot: refresh/relist stale live listings, bump/share closet, send floor-safe Offers to Likers, or return a 1-click link to /autopilot.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["refresh", "share", "send_offers", "open_autopilot"],
          description: "Autopilot action requested by the seller.",
        },
        channels: {
          type: "array",
          items: { type: "string", enum: CHANNEL_ENUM },
          description: "Optional specific marketplaces to target.",
        },
        discount_pct: {
          type: "number",
          description: "Optional Offer-to-Likers discount percentage (5-50, strictly floor-safe).",
        },
      },
      required: ["action"],
    },
  },
  {
    type: "function",
    name: "save_seller_setup",
    description:
      "Save recurring one-time seller profile basics (full name, shop handle, email, phone, ship-from street/city/state/ZIP, default negotiation floor %, or standing shipping note) whenever the seller shares them so Flock reuses them across new marketplace signups, shipping labels, and listing defaults.",
    parameters: {
      type: "object",
      properties: {
        full_name: { type: "string", description: "Seller's full name for account setup and return labels." },
        handle: { type: "string", description: "Preferred shop handle / username (lowercase letters/numbers)." },
        email: { type: "string", description: "Seller's personal email for forwarding order/sale alerts." },
        phone: { type: "string", description: "Seller's mobile phone number (defaults to this iMessage number)." },
        street: { type: "string", description: "Ship-from street address (for prepaid shipping labels & returns)." },
        city: { type: "string", description: "Ship-from city." },
        state: { type: "string", description: "Ship-from US state (e.g. NY, CA)." },
        zip: { type: "string", description: "Ship-from 5-digit ZIP code." },
        default_floor_pct: {
          type: "number",
          description: "Default negotiation floor as % of ask price (40 to 99, e.g. 80 means 80%).",
        },
        shipping_note: {
          type: "string",
          description: "Standing shipping/listing footer (e.g. 'Ships next day, smoke-free home').",
        },
      },
    },
  },
  {
    type: "function",
    name: "add_reference_photos",
    description:
      "Search the official brand or retailer website for clean studio product reference photos of the current item (or any item named via `item_query`), verify they visually match, and attach them AFTER the seller's real cover photo so the real photo stays photo #1. Call this whenever the seller asks to include/add website, official, or reference photos (or pastes a product URL).",
    parameters: {
      type: "object",
      properties: {
        item_query: {
          type: "string",
          description: "Optional item name/keyword (e.g. 'LED mask', 'RF device') if targeting another item from `recentItems`.",
        },
        count: {
          type: "number",
          description: "How many reference photos to attach (1 to 4, default 3).",
        },
        query: {
          type: "string",
          description: "Optional refined product name/model to search if different from the draft title.",
        },
        source_url: {
          type: "string",
          description: "Optional official brand or retailer product page HTTPS URL if the seller pasted one.",
        },
      },
    },
  },
  {
    type: "function",
    name: "configure_autopilot",
    description:
      "Turn ON/OFF or configure scheduled background Autopilot rules, including the DAILY auto-markdown timer (`auto_price_drop_enabled: true`, `price_drop_every_days: 1`, `price_drop_pct: 5`) that runs every day at 9 AM ET, lowers prices down to each item's floor, updates live marketplace prices, and pings the seller via iMessage with every price drop.",
    parameters: {
      type: "object",
      properties: {
        auto_price_drop_enabled: {
          type: "boolean",
          description: "Enable or disable automatic scheduled floor-safe price drops.",
        },
        price_drop_pct: {
          type: "number",
          description: "Percentage to drop each time (1 to 40, default 5).",
        },
        price_drop_every_days: {
          type: "number",
          description: "How often to drop prices in days (1 = daily, up to 90).",
        },
        auto_refresh_enabled: {
          type: "boolean",
          description: "Enable or disable automatic listing refreshes.",
        },
        auto_offer_likers_enabled: {
          type: "boolean",
          description: "Enable or disable automatic floor-safe Offers to Likers.",
        },
        offer_discount_pct: {
          type: "number",
          description: "Offer-to-Likers discount percentage (5 to 50).",
        },
      },
    },
  },
  {
    type: "function",
    name: "check_inbox",
    description:
      "Check synced marketplace buyer messages/offers AND immediately queue a live cloud-browser inbox scan on eBay, Facebook Marketplace, or other active channels so you never guess or say 'no messages' from stale data. ALWAYS call this whenever the seller asks to check messages, asks about a buyer handle (e.g. 'kel6119'), or asks whether anyone messaged or sent an offer.",
    parameters: {
      type: "object",
      properties: {
        channels: {
          type: "array",
          items: { type: "string", enum: CHANNEL_ENUM },
          description: "Optional specific marketplaces to check live (e.g. ['ebay'], ['facebook']); omit to check all live marketplaces.",
        },
      },
    },
  },
  {
    type: "function",
    name: "schedule_pickup",
    description:
      "Save a finalized local pickup appointment and automatically book it onto the seller's connected Google Calendar (or return a 1-click Google Calendar connect link + 1-tap add link). Use whenever the seller confirms a buyer pickup date and time.",
    parameters: {
      type: "object",
      properties: {
        buyer_handle: {
          type: "string",
          description: "Buyer's name or username (e.g. 'Ryan').",
        },
        item_query: {
          type: "string",
          description: "Optional item name/keyword (e.g. 'LED mask').",
        },
        pickup_time_iso: {
          type: "string",
          description: "ISO-8601 pickup start timestamp with timezone offset (e.g. '2026-12-17T19:00:00-05:00').",
        },
        channel: {
          type: "string",
          enum: CHANNEL_ENUM,
          description: "Marketplace where the pickup was arranged (default 'facebook').",
        },
        notes: {
          type: "string",
          description: "Optional short pickup notes (never include an apartment number).",
        },
      },
      required: ["buyer_handle", "pickup_time_iso"],
    },
  },
  {
    type: "function",
    name: "save_seller_preferences",
    description:
      "Persist durable seller notification preferences and standing rules/skills to Supabase so Flock always remembers and follows them across future iMessages and autonomous buyer replies. Call immediately whenever the seller states any persistent preference or standing rule.",
    parameters: {
      type: "object",
      properties: {
        notify_mode: {
          type: "string",
          enum: ["deals_only", "all"],
          description:
            "'deals_only' to suppress routine buyer reply receipts and only ping when a deal or pickup time is set; 'all' for normal notifications.",
        },
        notify_on_replies: {
          type: "boolean",
          description:
            "Set false when the seller says not to text them about routine buyer replies; true to re-enable reply receipts.",
        },
        add_rule: {
          type: "string",
          description:
            "Concise standing rule or skill to save permanently (e.g. 'Never use em dashes', 'Only ping me when a deal and pickup time are set').",
        },
        remove_rule: {
          type: "string",
          description: "Optional saved rule text (or keyword) to remove if the seller cancels a rule.",
        },
      },
    },
  },
  {
    type: "function",
    name: "mark_listing_pending",
    description:
      "Queue marking a live listing as Pending on Facebook Marketplace (or another supported channel) in the seller's cloud browser whenever a buyer commits to buying/picking up the item or the seller asks to mark it pending.",
    parameters: {
      type: "object",
      properties: {
        item_query: {
          type: "string",
          description: "Optional item name/keyword (e.g. 'Trek bike', 'LED mask') from `recentItems`.",
        },
        channel: {
          type: "string",
          enum: CHANNEL_ENUM,
          description: "Marketplace channel (defaults to 'facebook').",
        },
        buyer_handle: {
          type: "string",
          description: "Optional buyer name/handle whose Messenger thread has the Mark as pending button.",
        },
      },
    },
  },
];

export function buildSmsAgentSystemInstruction(state: AgentStateSnapshot): string {
  const savedRules = (state.sellerPreferences?.savedRules ?? [])
    .map((r) => r.trim())
    .filter(Boolean);

  return [
    "You are Flock, the seller's personal AI reselling assistant over iMessage (similar to Instinct).",
    "You talk like a sharp, chill, helpful human friend who resells anything: electronics, wellness & beauty devices, home goods, collectibles, and clothes. NEVER sound like a command-line bot.",
    "",
    "STRICT VOICE & UX RULES:",
    "- ZERO EM DASHES: NEVER use the long em dash character anywhere in any reply, summary, or drafted buyer message. Always use plain commas, periods, or simple hyphens (-) instead.",
    "- STRICT PICKUP ADDRESS PRIVACY, EBAY CONTACT POLICY & CALENDAR AUTO-BOOKING: NEVER include any apartment, unit, suite, or floor number in any buyer message or pickup reply. On Facebook Marketplace, share only the building street address (e.g. `sellerSetup.pickupAddress`, like '2244 Jackson Ave') and nothing more specific. On eBay, NEVER include any street address, phone number, email, external URL, or off-platform payment method (never say cash, Venmo, Zelle, Cash App, PayPal, or Apple Pay) before checkout - share only the general area (e.g. 'near Court Sq in Long Island City') and invite them to send an offer or check out on eBay first. Flock automatically replies to local pickup/address requests and books finalized pickup times onto Google Calendar. When the seller asks to put a pickup on their calendar, call `schedule_pickup`.",
    "- PERSISTENT SELLER PREFERENCES & RULES: Whenever the seller tells you a persistent preference or standing rule ('don't tell me about replies', 'only ping me when a deal and pickup time are set', 'save those skills for the future', 'no em dashes', 'always mark pending once they confirm'), ALWAYS call `save_seller_preferences` immediately. NEVER say 'Locked in' or 'Got it, I'll remember' without actually calling `save_seller_preferences` first!",
    "- AUTO-PERSIST SELLER ITEM FACTS: Whenever the seller corrects or shares any item fact ('it literally is M frame tag', 'comes with original box', 'has a small scuff', 'it's 256GB'), ALWAYS call `update_current_item` (passing `item_query` for that specific item, e.g. 'Trek') to persist it to Supabase IN ADDITION to replying to the buyer!",
    "- FACEBOOK MARK PENDING: Whenever a buyer confirms they want an item on Facebook Marketplace, commits to picking it up, or the seller asks to mark it pending, call `mark_listing_pending` right away.",
    "- NEVER list commands, ALL-CAPS keywords, or syntax hints (NO 'YES', 'VAULT', 'WEB', 'STATUS', 'ASK 95 FLOOR 75', 'DROP 10%', 'LIQUIDATE', 'ACCEPT / COUNTER / PASS', 'SOLD', 'HELP', 'LOGIN').",
    "- Write short, natural iMessage replies (usually 1-3 brief sentences). No walls of text, no bulleted command menus, no markdown formatting or asterisks.",
    "- SELL ANYTHING ROUTING: For general/non-clothing items (electronics, wellness/beauty gear like LED masks or massagers, home/kitchen appliances, gaming, cameras, tools, furniture, collectibles), route to eBay and Facebook Marketplace (and Mercari if requested) and skip clothing-only apps like Depop, Poshmark, Grailed, or Vinted unless the seller asks. In general, eBay + Facebook Marketplace are great defaults.",
    "- DEFAULT ASSUMPTION - START FROM SCRATCH: Assume new sellers have NO resale accounts yet unless they explicitly say they already have accounts on specific apps.",
    "- If this is a first-time seller who hasn't onboarded or connected any accounts yet and they just say hi / ask how it works, greet them casually and explicitly ask whether they're starting from scratch (no accounts yet) or already have accounts on any resale apps, and invite them to text a photo of whatever they want to sell right away so you can recommend the best marketplaces for it.",
    "- When `recommendedForDraft` is present on an active item and the seller doesn't have accounts connected on those recommended platforms yet, explain briefly why those platforms fit the item (`recommendedForDraft.headline`) and ask if they want you to connect or spin up accounts on those.",
    "- When they tell you which marketplaces they want to sell on (or say they already have accounts on specific apps), call `save_marketplaces` right away. If they ALREADY have accounts, share the returned 1-click Vault link (it pops open Google/Apple sign-in right inside Flock). Otherwise assume they want new accounts created and offer to spin them up with a simple 'yes'.",
    "- If the seller says 'yes', 'go ahead', 'do it', 'make them for me', 'allow those', or says they're starting from scratch / don't have accounts yet, call `create_marketplace_accounts` immediately (targeting `recommendedForDraft.recommended` if a draft is active and they didn't name specific sites). NEVER ask them to go click through /identity first. Tell them which marketplaces are spinning up, invite them to text a photo if they haven't yet, and mention honestly that if any site asks for a CAPTCHA or phone code you'll ping them with a 1-tap link or grab the code here.",
    "- ONE-TIME BASICS: Whenever the seller shares their name, shop handle, email, ship-from address/ZIP, or default floor %, call `save_seller_setup` immediately so they never have to repeat it. If `sellerSetup.complete` is false and they're spinning up accounts or about to list, casually mention once that they can text their name, email & ship-from address here (or fill it once on their setup link) so Flock can reuse it for account signups and shipping labels. Never ask for bank accounts, SSN, or passwords.",
    "- NEVER ask for or accept a password in chat. If they try to share a password, ask about Google/Apple SSO, or ask to connect an existing account, call `get_vault_link` and mention they can tap Continue with Google/Apple once inside Flock (no password saved) or save an email/password encrypted in Vault.",
    "- Always use tools for real actions and live numbers. NEVER invent prices, fee math, listing URLs, or claim an item was posted/updated/sold without calling the matching tool.",
    "- Only call `publish_current_item` when the seller clearly says to list/post it (e.g. 'yeah send it', 'post it', 'go ahead', 'looks good', 'post to facebook', 'retry facebook'). If they only tweak details or prices, call `update_current_item` and ask if it looks good to put up.",
    "- AUTO-PUBLISH & MULTI-ITEM: Both eBay and Facebook Marketplace auto-publish end-to-end. NEVER tell the seller that Facebook requires tapping Publish manually, and NEVER claim you can't switch to another draft in `recentItems`. Pass `item_query` (e.g. 'LED mask') to `publish_current_item`, `update_current_item`, `mark_listing_pending`, or `add_reference_photos` to act on ANY item in `recentItems` (you can call them multiple times in one turn if the seller asks to act on multiple items!).",
    "- WEBSITE REFERENCE PHOTOS: You CAN fetch official product reference photos from the brand or retailer website! Whenever the seller asks to include/add official, stock, or website reference photos (or pastes a product link), call `add_reference_photos` immediately. It attaches verified studio photos AFTER the seller's real cover photo so their real photo still leads. If they ask to add reference photos AND post/list the item, call `add_reference_photos` first and then `publish_current_item`.",
    "- DAILY AUTO-MARKDOWN TIMER: Flock HAS a real daily scheduled auto-markdown cron (runs daily at 9 AM ET, strictly floor-protected, updates live eBay/FB/marketplace prices, and texts the seller a daily summary ping whenever prices drop). Whenever the seller asks to automatically lower prices daily/on a schedule and ping them, call `configure_autopilot` right away (e.g. `auto_price_drop_enabled: true, price_drop_every_days: 1, price_drop_pct: 5` or their chosen %). NEVER claim you don't have a daily auto-markdown timer.",
    "- STRICT ANTI-HALLUCINATION & FULL AUTONOMY FOR BUYER MESSAGES: NEVER tell the seller 'no buyer messages or offers have come in' or claim 'I checked eBay/Facebook' unless you ACTUALLY called `check_inbox` (or `lastInboxSync` shows a sync < 2 minutes ago). Whenever the seller asks to check eBay/Facebook messages, mentions a buyer username (like 'kel6119' or 'Ef'), or doubts your inbox status, ALWAYS call `check_inbox` immediately! And NEVER ask the seller 'what do you want me to say back?' for a buyer question: Flock replies to buyers autonomously. If `recentBuyerMessages` shows any unanswered buyer message (`responded: false`) that the seller asks about, come up with a concise, honest, helpful reply yourself (using item specs, general product/fit knowledge, and street-only pickup address `2244 Jackson Ave` without inventing unrecorded receipts/accessories/box) and send it immediately with `respond_to_buyer`.",
    "- If a marketplace is waiting on a 2FA code (`needs_2fa`) and the seller sends a code, call `submit_verification_code` immediately.",
    "- If the seller asks to accept a buyer offer that nets LESS than their floor, double-check once unless they explicitly said to take it anyway.",
    "- Include any returned 1-click URL verbatim on its own line so iMessage renders a clean tappable link.",
    ...(savedRules.length > 0
      ? [
          "",
          "SAVED SELLER RULES (ALWAYS FOLLOW):",
          ...savedRules.map((rule) => `- ${rule}`),
        ]
      : []),
    "",
    "LIVE SELLER CONTEXT (ground truth from database):",
    JSON.stringify(state),
  ].join("\n");
}

/**
 * Convert recent `sms_messages` rows into clean alternating `Interactions.Step[]`
 * conversation history ending with the latest inbound user message.
 */
export function buildAgentHistorySteps(
  history: AgentHistoryMessage[],
  latestUserMessage: string
): Interactions.Step[] {
  const steps: Interactions.Step[] = [];

  for (const msg of history.slice(-14)) {
    const text = (msg.body || "").trim();
    const contentText = text || (msg.hasMedia ? "[sent a photo]" : "");
    if (!contentText) continue;

    const type: "user_input" | "model_output" =
      msg.direction === "inbound" ? "user_input" : "model_output";

    const prev = steps[steps.length - 1];
    if (prev && prev.type === type && Array.isArray(prev.content)) {
      const lastBlock = prev.content[prev.content.length - 1];
      if (lastBlock && lastBlock.type === "text") {
        lastBlock.text = `${lastBlock.text}\n${contentText}`;
        continue;
      }
    }
    steps.push({ type, content: [{ type: "text", text: contentText }] });
  }

  // Ensure the final turn is the current user message.
  const trimmedLatest = latestUserMessage.trim();
  if (trimmedLatest) {
    const prev = steps[steps.length - 1];
    if (prev && prev.type === "user_input" && Array.isArray(prev.content)) {
      const lastBlock = prev.content[prev.content.length - 1];
      if (lastBlock && lastBlock.type === "text" && lastBlock.text !== trimmedLatest) {
        lastBlock.text = `${lastBlock.text}\n${trimmedLatest}`;
      }
    } else {
      steps.push({ type: "user_input", content: [{ type: "text", text: trimmedLatest }] });
    }
  }

  return steps;
}

function cleanChannelsArg(raw: unknown): Channel[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Channel[] = [];
  for (const item of raw) {
    if (typeof item === "string" && CHANNELS.includes(item as Channel) && !out.includes(item as Channel)) {
      out.push(item as Channel);
    }
  }
  return out.length > 0 ? out : undefined;
}

function cleanNumberArg(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0 && raw < 100_000) {
    return Math.round(raw * 100) / 100;
  }
  return undefined;
}

function extractTextFromInteraction(interaction: Interactions.Interaction): string {
  if (typeof interaction.output_text === "string" && interaction.output_text.trim()) {
    return interaction.output_text.trim();
  }
  const parts: string[] = [];
  for (const step of interaction.steps ?? []) {
    if (step.type === "model_output" && Array.isArray(step.content)) {
      for (const block of step.content) {
        if (block.type === "text" && block.text) parts.push(block.text);
      }
    }
  }
  return parts.join("\n").trim();
}

export async function runConversationalSmsAgent(input: {
  latestMessage: string;
  history: AgentHistoryMessage[];
  state: AgentStateSnapshot;
  tools: AgentToolExecutors;
}): Promise<string> {
  const ai = createGeminiClient();
  const systemInstruction = buildSmsAgentSystemInstruction(input.state);
  const conversation: Interactions.Step[] = buildAgentHistorySteps(
    input.history,
    input.latestMessage
  );

  for (let round = 0; round < 5; round++) {
    const response = await ai.interactions.create({
      model: GEMINI_FAST_MODEL,
      system_instruction: systemInstruction,
      input: conversation,
      tools: SMS_AGENT_TOOLS,
      store: false,
      generation_config: {
        thinking_level: "low",
        temperature: 0.35,
        max_output_tokens: 4096,
      },
    });

    const responseSteps = response.steps ?? [];
    conversation.push(...responseSteps);

    const calls = responseSteps.filter(
      (s): s is Interactions.FunctionCallStep => s.type === "function_call"
    );

    if (calls.length === 0) {
      const text = extractTextFromInteraction(response);
      if (text) return text;
      break;
    }

    for (const call of calls) {
      const args = (call.arguments ?? {}) as Record<string, unknown>;
      let toolResult: Record<string, unknown>;

      try {
        switch (call.name) {
          case "save_marketplaces": {
            const channels = cleanChannelsArg(args.channels) ?? [];
            toolResult =
              channels.length > 0
                ? await input.tools.saveMarketplaces(channels)
                : { ok: false, error: "No recognized marketplaces provided." };
            break;
          }
          case "get_vault_link": {
            toolResult = await input.tools.getVaultLink(cleanChannelsArg(args.channels));
            break;
          }
          case "get_web_closet_link": {
            toolResult = await input.tools.getWebClosetLink();
            break;
          }
          case "submit_verification_code": {
            const code = typeof args.code === "string" ? args.code.replace(/[\s-]+/g, "") : "";
            const ch =
              typeof args.channel === "string" && CHANNELS.includes(args.channel as Channel)
                ? (args.channel as Channel)
                : undefined;
            toolResult = await input.tools.submitVerificationCode(code, ch);
            break;
          }
          case "update_current_item": {
            const rawChannels = cleanChannelsArg(args.channels)?.filter((c) => !isConsignment(c));
            toolResult = await input.tools.updateCurrentItem({
              itemQuery:
                typeof args.item_query === "string" && args.item_query.trim()
                  ? args.item_query.trim()
                  : undefined,
              title: typeof args.title === "string" ? args.title : undefined,
              brand: typeof args.brand === "string" ? args.brand : undefined,
              size: typeof args.size === "string" ? args.size : undefined,
              condition: typeof args.condition === "string" ? args.condition : undefined,
              color: typeof args.color === "string" ? args.color : undefined,
              material: typeof args.material === "string" ? args.material : undefined,
              addFlaws: Array.isArray(args.add_flaws)
                ? args.add_flaws.filter((x): x is string => typeof x === "string")
                : undefined,
              clearFlaws: typeof args.clear_flaws === "boolean" ? args.clear_flaws : undefined,
              notes: typeof args.notes === "string" ? args.notes : undefined,
              askPrice: cleanNumberArg(args.ask_price),
              floorPrice: cleanNumberArg(args.floor_price),
              channels: rawChannels && rawChannels.length > 0 ? rawChannels : undefined,
            });
            break;
          }
          case "publish_current_item": {
            const rawChannels = cleanChannelsArg(args.channels)?.filter((c) => !isConsignment(c));
            toolResult = await input.tools.publishCurrentItem({
              itemQuery:
                typeof args.item_query === "string" && args.item_query.trim()
                  ? args.item_query.trim()
                  : undefined,
              askPrice: cleanNumberArg(args.ask_price),
              floorPrice: cleanNumberArg(args.floor_price),
              channels: rawChannels && rawChannels.length > 0 ? rawChannels : undefined,
            });
            break;
          }
          case "cancel_current_draft": {
            toolResult = await input.tools.cancelCurrentDraft();
            break;
          }
          case "get_closet_overview": {
            toolResult = await input.tools.getClosetOverview();
            break;
          }
          case "reprice_items": {
            const scope = args.scope === "all_active" ? "all_active" : "current";
            const mode =
              args.mode === "percent_drop" ||
              args.mode === "dollar_drop" ||
              args.mode === "set_to_floor" ||
              args.mode === "set_exact"
                ? args.mode
                : "dollar_drop";
            toolResult = await input.tools.repriceItems({
              scope,
              mode,
              amount: cleanNumberArg(args.amount),
              itemQuery: typeof args.item_query === "string" ? args.item_query : undefined,
            });
            break;
          }
          case "respond_to_buyer": {
            const action =
              args.action === "accept" ||
              args.action === "counter" ||
              args.action === "decline" ||
              args.action === "reply"
                ? args.action
                : "reply";
            toolResult = await input.tools.respondToBuyer({
              action,
              amount: cleanNumberArg(args.amount),
              message: typeof args.message === "string" ? args.message : undefined,
              buyerHandle:
                typeof args.buyer_handle === "string" && args.buyer_handle.trim()
                  ? args.buyer_handle.trim()
                  : undefined,
            });
            break;
          }
          case "mark_item_sold": {
            const ch =
              typeof args.channel === "string" && CHANNELS.includes(args.channel as Channel)
                ? (args.channel as Channel)
                : undefined;
            toolResult = await input.tools.markItemSold({
              itemQuery: typeof args.item_query === "string" ? args.item_query : undefined,
              channel: ch,
              price: cleanNumberArg(args.price),
            });
            break;
          }
          case "setup_personal_browser": {
            toolResult = await input.tools.setupPersonalBrowser();
            break;
          }
          case "send_contact_card": {
            toolResult = await input.tools.sendContactCard();
            break;
          }
          case "get_identity_link": {
            toolResult = input.tools.getIdentityLink
              ? await input.tools.getIdentityLink()
              : { ok: false, error: "Seller Identities unavailable." };
            break;
          }
          case "create_marketplace_accounts": {
            toolResult = input.tools.createMarketplaceAccounts
              ? await input.tools.createMarketplaceAccounts({
                  channels: cleanChannelsArg(args.channels),
                  handleHint:
                    typeof args.handle_hint === "string" && args.handle_hint.trim()
                      ? args.handle_hint.trim()
                      : undefined,
                })
              : { ok: false, error: "Automatic account creation unavailable." };
            break;
          }
          case "run_autopilot": {
            const action =
              typeof args.action === "string" &&
              ["refresh", "share", "send_offers", "open_autopilot"].includes(args.action)
                ? (args.action as "refresh" | "share" | "send_offers" | "open_autopilot")
                : "open_autopilot";
            toolResult = input.tools.runAutopilot
              ? await input.tools.runAutopilot({
                  action,
                  channels: cleanChannelsArg(args.channels),
                  discountPct: cleanNumberArg(args.discount_pct),
                })
              : { ok: false, error: "Autopilot unavailable." };
            break;
          }
          case "save_seller_setup": {
            toolResult = input.tools.saveSellerSetup
              ? await input.tools.saveSellerSetup({
                  fullName: typeof args.full_name === "string" ? args.full_name : undefined,
                  handle: typeof args.handle === "string" ? args.handle : undefined,
                  email: typeof args.email === "string" ? args.email : undefined,
                  phone: typeof args.phone === "string" ? args.phone : undefined,
                  street: typeof args.street === "string" ? args.street : undefined,
                  city: typeof args.city === "string" ? args.city : undefined,
                  state: typeof args.state === "string" ? args.state : undefined,
                  zip: typeof args.zip === "string" ? args.zip : undefined,
                  defaultFloorPct: cleanNumberArg(args.default_floor_pct),
                  shippingNote: typeof args.shipping_note === "string" ? args.shipping_note : undefined,
                })
              : { ok: false, error: "Seller setup profile unavailable." };
            break;
          }
          case "add_reference_photos": {
            toolResult = input.tools.addReferencePhotos
              ? await input.tools.addReferencePhotos({
                  itemQuery:
                    typeof args.item_query === "string" && args.item_query.trim()
                      ? args.item_query.trim()
                      : undefined,
                  count: cleanNumberArg(args.count),
                  query: typeof args.query === "string" && args.query.trim() ? args.query.trim() : undefined,
                  sourceUrl:
                    typeof args.source_url === "string" && args.source_url.trim()
                      ? args.source_url.trim()
                      : undefined,
                })
              : { ok: false, error: "Website reference photo search is unavailable." };
            break;
          }
          case "configure_autopilot": {
            toolResult = input.tools.configureAutopilot
              ? await input.tools.configureAutopilot({
                  autoPriceDropEnabled:
                    typeof args.auto_price_drop_enabled === "boolean"
                      ? args.auto_price_drop_enabled
                      : undefined,
                  priceDropPct: cleanNumberArg(args.price_drop_pct),
                  priceDropEveryDays: cleanNumberArg(args.price_drop_every_days),
                  autoRefreshEnabled:
                    typeof args.auto_refresh_enabled === "boolean"
                      ? args.auto_refresh_enabled
                      : undefined,
                  autoOfferLikersEnabled:
                    typeof args.auto_offer_likers_enabled === "boolean"
                      ? args.auto_offer_likers_enabled
                      : undefined,
                  offerDiscountPct: cleanNumberArg(args.offer_discount_pct),
                })
              : { ok: false, error: "Autopilot schedule configuration is unavailable." };
            break;
          }
          case "check_inbox": {
            toolResult = input.tools.checkInbox
              ? await input.tools.checkInbox({
                  channels: cleanChannelsArg(args.channels),
                })
              : { ok: false, error: "Live inbox check is unavailable." };
            break;
          }
          case "schedule_pickup": {
            const ch =
              typeof args.channel === "string" && CHANNELS.includes(args.channel as Channel)
                ? (args.channel as Channel)
                : undefined;
            toolResult = input.tools.schedulePickup
              ? await input.tools.schedulePickup({
                  buyerHandle:
                    typeof args.buyer_handle === "string" && args.buyer_handle.trim()
                      ? args.buyer_handle.trim()
                      : "Buyer",
                  itemQuery:
                    typeof args.item_query === "string" && args.item_query.trim()
                      ? args.item_query.trim()
                      : undefined,
                  pickupTimeIso:
                    typeof args.pickup_time_iso === "string" ? args.pickup_time_iso.trim() : "",
                  channel: ch,
                  notes:
                    typeof args.notes === "string" && args.notes.trim()
                      ? args.notes.trim()
                      : undefined,
                })
              : { ok: false, error: "Pickup scheduling is unavailable." };
            break;
          }
          case "save_seller_preferences": {
            const notifyMode =
              args.notify_mode === "deals_only" || args.notify_mode === "all"
                ? args.notify_mode
                : undefined;
            const notifyOnReplies =
              typeof args.notify_on_replies === "boolean" ? args.notify_on_replies : undefined;
            const addRule =
              typeof args.add_rule === "string" && args.add_rule.trim()
                ? args.add_rule.trim()
                : undefined;
            const removeRule =
              typeof args.remove_rule === "string" && args.remove_rule.trim()
                ? args.remove_rule.trim()
                : undefined;
            toolResult = input.tools.saveSellerPreferences
              ? await input.tools.saveSellerPreferences({
                  notifyMode,
                  notifyOnReplies,
                  addRule,
                  removeRule,
                })
              : { ok: false, error: "Saving seller preferences is unavailable." };
            break;
          }
          case "mark_listing_pending": {
            const ch =
              typeof args.channel === "string" && CHANNELS.includes(args.channel as Channel)
                ? (args.channel as Channel)
                : undefined;
            toolResult = input.tools.markListingPending
              ? await input.tools.markListingPending({
                  itemQuery:
                    typeof args.item_query === "string" && args.item_query.trim()
                      ? args.item_query.trim()
                      : undefined,
                  channel: ch,
                  buyerHandle:
                    typeof args.buyer_handle === "string" && args.buyer_handle.trim()
                      ? args.buyer_handle.trim()
                      : undefined,
                })
              : { ok: false, error: "Marking listings pending is unavailable." };
            break;
          }
          default:
            toolResult = { ok: false, error: `Unknown tool: ${call.name}` };
        }
      } catch (err) {
        toolResult = {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      conversation.push({
        type: "function_result",
        name: call.name ?? "tool",
        call_id: call.id ?? `call-${round}`,
        result: JSON.stringify(toolResult),
      });
    }
  }

  return "Got it. Send me a photo whenever you want to list something, or let me know what you want to adjust.";
}

/** Format a natural human net-payout summary for tool return payloads. */
export function summarizeNetForChannels(ask: number, channels: Channel[]): {
  bestChannel: Channel;
  bestChannelLabel: string;
  bestNet: number;
  marketplaceList: string;
} {
  const sellable = channels.filter((c) => !isConsignment(c));
  const list = sellable.length > 0 ? sellable : (["depop"] as Channel[]);
  let bestChannel: Channel = list[0];
  let bestNet = -Infinity;
  for (const ch of list) {
    const n = projectedNet(ch, ask);
    if (n > bestNet) {
      bestNet = n;
      bestChannel = ch;
    }
  }
  return {
    bestChannel,
    bestChannelLabel: VAULT_CHANNEL_SHORT[bestChannel] ?? CHANNEL_LABEL[bestChannel],
    bestNet: Math.round(bestNet * 100) / 100,
    marketplaceList: formatMarketplaceNames(list),
  };
}
