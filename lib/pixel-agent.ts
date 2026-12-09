import { CHANNEL_LABEL, type Channel } from "./fees";

/**
 * Pure core for Flock's Gemini Interactions API Computer Use pixel-clicking agent.
 *
 * Zero DOM scripts, zero hardcoded CSS selectors. Every marketplace interaction
 * (listing, sold-comp reading, buyer inbox scanning, replying, delisting) runs
 * as a 1440x900 screenshot -> Gemini Computer Use (`0..999` normalized grid via
 * `ai.interactions.create`) -> real Playwright mouse/keyboard pixel action loop.
 */

export const PIXEL_VIEWPORT = { width: 1440, height: 900 } as const;

export const MARKETPLACE_SELL_URL: Record<Channel, string> = {
  depop: "https://www.depop.com/products/create/",
  facebook: "https://www.facebook.com/marketplace/create/item",
  ebay: "https://www.ebay.com/sl/prelist/identify",
  poshmark: "https://poshmark.com/create-listing",
  mercari: "https://www.mercari.com/sell/",
  grailed: "https://www.grailed.com/sell/new",
  vinted: "https://www.vinted.com/items/new",
  vestiaire: "https://www.vestiairecollective.com/sell-clothes-online/",
  stockx: "https://stockx.com/sell",
  therealreal: "https://www.therealreal.com/sell-trr/packing-list",
};

export const MARKETPLACE_INBOX_URL: Partial<Record<Channel, string>> = {
  depop: "https://www.depop.com/messages/",
  facebook: "https://www.facebook.com/messages/t/",
  ebay: "https://www.ebay.com/mesg/list",
  poshmark: "https://poshmark.com/news",
  mercari: "https://www.mercari.com/mypage/messages/",
  grailed: "https://www.grailed.com/users/messages",
  vinted: "https://www.vinted.com/inbox",
};

/** Public live-listing URL patterns so "published" is always verified by URL. */
export const PUBLISHED_LISTING_PATTERNS: Partial<Record<Channel, RegExp>> = {
  depop: /^https:\/\/(www\.)?depop\.com\/products\/(?!create|edit)[^/?#]+/i,
  facebook: /^https:\/\/(www\.)?facebook\.com\/marketplace\/item\/\d+/i,
  ebay: /^https:\/\/(www\.)?ebay\.com\/itm\/\d+/i,
  poshmark: /^https:\/\/(www\.)?poshmark\.com\/listing\/[^/?#]+/i,
  mercari: /^https:\/\/(www\.)?mercari\.com\/(us\/)?item\/[^/?#]+/i,
  grailed: /^https:\/\/(www\.)?grailed\.com\/listings\/\d+/i,
  vinted: /^https:\/\/(www\.)?vinted\.com\/items\/\d+/i,
  vestiaire: /^https:\/\/(www\.|us\.)?vestiairecollective\.com\/[^/]+\/[^/]+\/[^/?#]+-\d+\.shtml/i,
};

export function isPublishedListingUrl(channel: Channel, url: string | null | undefined): boolean {
  if (!url) return false;
  const re = PUBLISHED_LISTING_PATTERNS[channel];
  return re ? re.test(url.trim()) : false;
}

/** Convert Gemini Computer Use normalized coordinates (0..999) into real viewport pixels. */
export function denormalizePoint(
  normX: number,
  normY: number,
  viewport: { width: number; height: number } = PIXEL_VIEWPORT
): { x: number; y: number } {
  const cx = Math.min(999, Math.max(0, Number.isFinite(normX) ? normX : 0));
  const cy = Math.min(999, Math.max(0, Number.isFinite(normY) ? normY : 0));
  return {
    x: Math.floor((cx / 1000) * viewport.width),
    y: Math.floor((cy / 1000) * viewport.height),
  };
}

export type PixelAction =
  | { type: "click"; x: number; y: number; button: "left" | "right" | "middle"; clickCount: number }
  | { type: "mouse_down"; x: number; y: number }
  | { type: "mouse_up"; x: number; y: number }
  | { type: "long_press"; x: number; y: number; ms: number }
  | { type: "hover"; x: number; y: number }
  | {
      type: "type";
      x: number | null;
      y: number | null;
      text: string;
      pressEnter: boolean;
      clearBeforeTyping: boolean;
    }
  | { type: "key"; keys: string }
  | { type: "key_down"; key: string }
  | { type: "key_up"; key: string }
  | { type: "scroll"; x: number; y: number; dx: number; dy: number }
  | { type: "drag"; fromX: number; fromY: number; toX: number; toY: number }
  | { type: "navigate"; url: string }
  | { type: "back" }
  | { type: "forward" }
  | { type: "screenshot" }
  | { type: "wait"; ms: number }
  | { type: "noop"; reason: string };

/**
 * Translate a Gemini 4 / 3.x Interactions API Computer Use `function_call`
 * (`click`, `double_click`, `triple_click`, `right_click`, `middle_click`,
 * `mouse_down`, `mouse_up`, `move`, `long_press`, `type`, `drag_and_drop`,
 * `wait`, `press_key`, `key_down`, `key_up`, `hotkey`, `take_screenshot`,
 * `scroll`, `navigate`, `go_back`, `go_forward`, plus legacy aliases) into
 * a clamped pixel action for Playwright.
 */
export function normalizeComputerUseCall(
  name: string,
  args: Record<string, unknown> = {},
  viewport: { width: number; height: number } = PIXEL_VIEWPORT
): PixelAction {
  const num = (v: unknown, fallback = 0) => {
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const hasCoord = (v: unknown) => v !== undefined && v !== null && Number.isFinite(Number(v));

  switch (name) {
    case "click":
    case "click_at": {
      const p = denormalizePoint(num(args.x), num(args.y), viewport);
      return { type: "click", x: p.x, y: p.y, button: "left", clickCount: 1 };
    }
    case "double_click": {
      const p = denormalizePoint(num(args.x), num(args.y), viewport);
      return { type: "click", x: p.x, y: p.y, button: "left", clickCount: 2 };
    }
    case "triple_click": {
      const p = denormalizePoint(num(args.x), num(args.y), viewport);
      return { type: "click", x: p.x, y: p.y, button: "left", clickCount: 3 };
    }
    case "right_click": {
      const p = denormalizePoint(num(args.x), num(args.y), viewport);
      return { type: "click", x: p.x, y: p.y, button: "right", clickCount: 1 };
    }
    case "middle_click": {
      const p = denormalizePoint(num(args.x), num(args.y), viewport);
      return { type: "click", x: p.x, y: p.y, button: "middle", clickCount: 1 };
    }
    case "mouse_down": {
      const p = denormalizePoint(num(args.x), num(args.y), viewport);
      return { type: "mouse_down", x: p.x, y: p.y };
    }
    case "mouse_up": {
      const p = denormalizePoint(num(args.x), num(args.y), viewport);
      return { type: "mouse_up", x: p.x, y: p.y };
    }
    case "long_press": {
      const p = denormalizePoint(num(args.x), num(args.y), viewport);
      return { type: "long_press", x: p.x, y: p.y, ms: 700 };
    }
    case "move":
    case "hover_at": {
      const p = denormalizePoint(num(args.x), num(args.y), viewport);
      return { type: "hover", x: p.x, y: p.y };
    }
    case "type":
    case "type_text_at": {
      const withPos = hasCoord(args.x) && hasCoord(args.y);
      const p = withPos ? denormalizePoint(num(args.x), num(args.y), viewport) : null;
      return {
        type: "type",
        x: p ? p.x : null,
        y: p ? p.y : null,
        text: String(args.text ?? ""),
        pressEnter: Boolean(args.press_enter),
        clearBeforeTyping:
          args.clear_before_typing !== undefined ? Boolean(args.clear_before_typing) : withPos,
      };
    }
    case "press_key": {
      return { type: "key", keys: String(args.key ?? "Enter") };
    }
    case "key_down": {
      return { type: "key_down", key: String(args.key ?? "") };
    }
    case "key_up": {
      return { type: "key_up", key: String(args.key ?? "") };
    }
    case "hotkey": {
      const list = Array.isArray(args.keys)
        ? args.keys.map((k) => String(k)).filter(Boolean)
        : String(args.keys ?? "Enter")
            .split("+")
            .map((k) => k.trim())
            .filter(Boolean);
      return { type: "key", keys: list.join("+") || "Enter" };
    }
    case "key_combination": {
      return { type: "key", keys: String(args.keys ?? "Enter") };
    }
    case "scroll":
    case "scroll_at": {
      const p = denormalizePoint(num(args.x, 500), num(args.y, 500), viewport);
      const dir = String(args.direction ?? "down").toLowerCase();
      const mag = num(args.magnitude_in_pixels ?? args.magnitude, 300);
      const dx = dir === "left" ? -mag : dir === "right" ? mag : 0;
      const dy = dir === "up" ? -mag : dir === "down" ? mag : 0;
      return { type: "scroll", x: p.x, y: p.y, dx, dy };
    }
    case "scroll_document": {
      const dir = String(args.direction ?? "down").toLowerCase();
      const mag = num(args.magnitude_in_pixels ?? args.magnitude, 600);
      const dx = dir === "left" ? -mag : dir === "right" ? mag : 0;
      const dy = dir === "up" ? -mag : dir === "down" ? mag : 0;
      return {
        type: "scroll",
        x: Math.floor(viewport.width / 2),
        y: Math.floor(viewport.height / 2),
        dx,
        dy,
      };
    }
    case "drag_and_drop": {
      const from = denormalizePoint(num(args.start_x ?? args.x), num(args.start_y ?? args.y), viewport);
      const to = denormalizePoint(
        num(args.end_x ?? args.destination_x),
        num(args.end_y ?? args.destination_y),
        viewport
      );
      return { type: "drag", fromX: from.x, fromY: from.y, toX: to.x, toY: to.y };
    }
    case "navigate": {
      const raw = String(args.url ?? "").trim();
      if (!/^https?:\/\//i.test(raw)) {
        return { type: "noop", reason: `Refused non-http navigation: ${raw}` };
      }
      return { type: "navigate", url: raw };
    }
    case "go_back":
      return { type: "back" };
    case "go_forward":
      return { type: "forward" };
    case "take_screenshot":
      return { type: "screenshot" };
    case "wait": {
      const sec = Math.min(15, Math.max(0.25, num(args.seconds, 1)));
      return { type: "wait", ms: Math.round(sec * 1000) };
    }
    case "wait_5_seconds":
      return { type: "wait", ms: 5000 };
    case "open_app":
    case "open_web_browser":
      return { type: "wait", ms: 500 };
    default:
      return { type: "noop", reason: `Unsupported tool call: ${name}` };
  }
}

export type TerminalSignal =
  | { kind: "published"; url: string | null }
  | { kind: "done"; summary: string }
  | { kind: "ready_for_review"; summary: string }
  | { kind: "blocked"; reason: string }
  | { kind: "continue" };

/** Parse the model's final text turn when it finishes a pixel-clicking loop. */
export function parseTerminalSignal(text: string | null | undefined): TerminalSignal {
  const s = (text ?? "").trim();
  if (!s) return { kind: "continue" };

  const pub = s.match(/PUBLISHED:\s*(https?:\/\/\S+)/i);
  if (pub) return { kind: "published", url: pub[1].replace(/[.,;)]+$/, "") };
  if (/\bPUBLISHED\b/i.test(s) && !/NOT\s+PUBLISHED/i.test(s)) {
    return { kind: "published", url: null };
  }

  const blocked = s.match(/BLOCKED:\s*(.+)/i);
  if (blocked) return { kind: "blocked", reason: blocked[1].trim().slice(0, 300) };

  const review = s.match(/READY_FOR_REVIEW(?::\s*(.+))?/i);
  if (review) return { kind: "ready_for_review", summary: (review[1] ?? "Form filled.").trim().slice(0, 300) };

  const done = s.match(/DONE(?::\s*(.+))?/i);
  if (done) return { kind: "done", summary: (done[1] ?? "Completed.").trim().slice(0, 300) };

  return { kind: "continue" };
}

export type ListingPixelPayload = {
  channel: Channel;
  title: string;
  description: string;
  price: number;
  shipping_price?: number;
  tags?: string[];
  photoCount: number;
  autoSubmit: boolean;
  item: {
    brand?: string | null;
    category?: string | null;
    size?: string | null;
    color?: string | null;
    color_primary?: string | null;
    material?: string | null;
    department?: string | null;
    condition?: string | null;
    flaws?: string[] | null;
    package_size?: string | null;
  } | null;
};

/** Build the factual goal prompt for a Gemini Computer Use listing run. */
export function buildListingPixelPrompt(payload: ListingPixelPayload): string {
  const label = CHANNEL_LABEL[payload.channel] ?? payload.channel;
  const item = payload.item ?? {};
  const lines = [
    `You are operating a real browser to create a resale listing on ${label} via visual pixel clicking.`,
    "",
    "ITEM FACTS (NEVER invent facts not listed here):",
    `- Title: ${payload.title}`,
    `- Price: $${payload.price}`,
    item.brand ? `- Brand: ${item.brand}` : "- Brand: (unbranded / leave blank if unsure — NEVER pick a wrong brand)",
    item.department ? `- Department: ${item.department}` : null,
    item.category ? `- Category: ${item.category}` : null,
    item.size ? `- Size: ${item.size}` : null,
    item.color ? `- Color: ${item.color}${item.color_primary ? ` (primary: ${item.color_primary})` : ""}` : null,
    item.material ? `- Material: ${item.material}` : null,
    item.condition ? `- Condition: ${item.condition}` : null,
    item.flaws?.length ? `- Disclosed flaws: ${item.flaws.join("; ")}` : "- Flaws: none noted",
    payload.tags?.length ? `- Tags: ${payload.tags.join(", ")}` : null,
    `- Description:\n${payload.description}`,
    "",
    `PHOTOS: ${payload.photoCount} photo file(s) are staged automatically. Click the page's "Add photos" / "Upload" button once and the browser will attach all ${payload.photoCount} photo(s) automatically through the file dialog. Wait a moment for thumbnails to finish uploading.`,
    "",
    "STRICT RULES:",
    "1. Never pick a wrong brand, wrong size, or wrong gender/category just to fill a dropdown. If an exact match doesn't exist, leave optional fields blank or stop and report BLOCKED.",
    "2. If the site asks you to sign in, verify identity, solve a CAPTCHA, or pass 2FA, DO NOT attempt to bypass it — stop immediately and reply: BLOCKED: <what the site is asking for>.",
    payload.autoSubmit
      ? "3. Once photos are uploaded and all required fields are accurately filled, click the final Publish / List / Post button, wait for the page to navigate to the live listing URL, and reply: PUBLISHED: <exact live listing URL>."
      : "3. Fill every required field and upload photos, then STOP right before clicking the final Publish/List button and reply: READY_FOR_REVIEW: <short summary of what was filled>.",
  ];
  return lines.filter((l) => l !== null).join("\n");
}

export function buildReplyPixelPrompt(input: {
  channel: Channel;
  buyerHandle: string;
  replyText: string;
}): string {
  const label = CHANNEL_LABEL[input.channel] ?? input.channel;
  return [
    `You are operating a signed-in ${label} browser tab via pixel clicking.`,
    `Goal: Send the EXACT message below to buyer "${input.buyerHandle}" in the open conversation (or find their thread in the inbox if on the inbox list).`,
    "",
    `EXACT MESSAGE TO SEND:\n${input.replyText}`,
    "",
    "RULES:",
    "1. Type the exact message verbatim — do not change prices or add claims about the item.",
    "2. Click Send and wait until the message visibly appears in the conversation.",
    "3. If logged out, CAPTCHA'd, or the thread cannot be found, stop immediately and reply: BLOCKED: <reason>.",
    "4. Once sent and visible in the chat, reply: DONE: sent.",
  ].join("\n");
}

export function buildDelistPixelPrompt(input: {
  channel: Channel;
  title: string;
  listingUrl?: string | null;
}): string {
  const label = CHANNEL_LABEL[input.channel] ?? input.channel;
  return [
    `You are operating a signed-in ${label} browser tab via pixel clicking.`,
    `Goal: Take down / mark as sold / end the listing for "${input.title}"${input.listingUrl ? ` (${input.listingUrl})` : ""} because it already sold on another marketplace.`,
    "",
    "RULES:",
    "1. Confirm the page matches the exact item title before deleting or ending it.",
    "2. Click Delete / End Listing / Mark as Sold and complete any confirmation modal.",
    "3. If logged out, CAPTCHA'd, or the listing doesn't match the title, stop and reply: BLOCKED: <reason>.",
    "4. Once removed/ended, reply: DONE: delisted.",
  ].join("\n");
}

export function buildCompsPixelPrompt(query: string): string {
  return [
    `You are looking at an eBay completed/sold search page for: "${query}".`,
    "Scroll down once if needed to see the sold item listings (green sold prices). Ignore sponsored ads and 'Shop on eBay' banners.",
    "Read the actual sold dollar prices visible on the page (up to 30 prices) and finish by replying strictly with:",
    'DONE: {"prices":[45,52,60]}',
    "If blocked by a CAPTCHA/verification page, reply: BLOCKED: eBay challenge.",
  ].join("\n");
}
