/**
 * Flock Pixel Worker — pure Gemini Computer Use pixel-clicking loop on a VPS.
 *
 * Zero DOM scripts. Connects over local CDP (http://127.0.0.1:<cdpPort>) to
 * the user's persistent Selkies Chromium container so:
 *   1. Marketplace sessions & residential ISP proxy stay intact.
 *   2. You can watch live or step in for 2FA at https://nodes.sellonflock.com/n/<slug>/.
 *   3. Every marketplace (Depop, FB Marketplace, eBay, Poshmark, Mercari,
 *      Grailed, Vinted, Vestiaire, StockX) is driven visually via 1440x900
 *      screenshots -> Gemini Computer Use (`0..999` grid) -> mouse/keyboard.
 *
 * Required env:
 *   FLOCK_API_BASE              e.g. https://www.sellonflock.com
 *   FLOCK_NODE_TOKEN            node pairing bearer token
 *   GEMINI_API_KEY              Gemini API key
 *   CDP_URL                     e.g. http://127.0.0.1:32000
 * Optional env:
 *   GEMINI_COMPUTER_USE_MODEL   default: gemini-4-neon
 *   POLL_MS                     default: 15000
 *   MAX_PIXEL_STEPS             default: 35
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { GoogleGenAI } from "@google/genai";
import sharp from "sharp";

const API_BASE = (process.env.FLOCK_API_BASE || "https://www.sellonflock.com").replace(/\/$/, "");
const NODE_TOKEN = (process.env.FLOCK_NODE_TOKEN || "").trim();
const GEMINI_KEY = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
const MODEL = process.env.GEMINI_COMPUTER_USE_MODEL || "gemini-4-neon";
const INBOX_READ_MODEL = process.env.GEMINI_INBOX_READ_MODEL || "gemini-4-hydrogen";
const USE_COMPUTER_USE_INBOX =
  process.env.FLOCK_INBOX_COMPUTER_USE === "on" || process.env.FLOCK_INBOX_COMPUTER_USE === "true";
const THINKING_LEVEL = process.env.GEMINI_COMPUTER_USE_THINKING || "low";
const CDP_URL = process.env.CDP_URL || "http://127.0.0.1:9222";
const CDP_PORT = (() => {
  try {
    return new URL(CDP_URL).port || "9222";
  } catch {
    return "9222";
  }
})();
const WATCHER_STATE_FILE =
  process.env.FLOCK_WATCHER_STATE_FILE ||
  path.join("/var/tmp", `flock-watcher-state-${CDP_PORT}.json`);
const WATCHER_HEARTBEAT_MS = 30 * 60 * 1000;
const POLL_MS = Math.max(2000, Number(process.env.POLL_MS || 5000));
const IDLE_POLL_MS = Math.max(POLL_MS, Number(process.env.IDLE_POLL_MS || 12000));
const MAX_ERROR_BACKOFF_MS = 60_000;
const MAX_STEPS = Math.max(5, Math.min(60, Number(process.env.MAX_PIXEL_STEPS || 35)));
const INBOX_WATCHER_DISABLED =
  process.env.FLOCK_INBOX_WATCHER_DISABLED === "1" ||
  process.env.FLOCK_INBOX_WATCHER_DISABLED === "true";
const INBOX_WATCHER_INTERVAL_MS = Math.max(
  15_000,
  Number(process.env.FLOCK_INBOX_WATCHER_INTERVAL_MS || 60_000)
);
const INBOX_WATCHER_COOLDOWN_MS = Math.max(
  30_000,
  Number(process.env.FLOCK_INBOX_WATCHER_COOLDOWN_MS || 300_000)
);
const INBOX_WATCHER_EBAY_EVERY = Math.max(
  1,
  Number(process.env.FLOCK_INBOX_WATCHER_EBAY_EVERY || 3)
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const VIEWPORT = { width: 1440, height: 900 };

const COMPUTER_USE_TOOLS = [
  {
    type: "computer_use",
    environment: "browser",
    enable_prompt_injection_detection: true,
  },
];

const PIXEL_SYSTEM_INSTRUCTION = [
  "You operate a reseller browser visually using only pixel actions.",
  "Never attempt to solve, click through, wait out, or bypass CAPTCHAs, Cloudflare Turnstile, anti-bot or human verification challenges, cookie/legal consent gates, or payment screens — stop immediately and reply BLOCKED: CAPTCHA or human verification required (or BLOCKED: <exact reason>).",
  "If a marketplace sign-in screen appears and the task permits Vault sign-in, type {{VAULT_USERNAME}} into the email/username input, {{VAULT_PASSWORD}} into the password input, and {{VAULT_TOTP}} if asked for an authenticator app code. The worker replaces these placeholders locally only on the marketplace's own domain.",
  "If a marketplace sends an SMS or email verification code (and none was provided in the prompt), stop immediately and reply BLOCKED: 2FA verification code required.",
  "Never invent item facts, brands, sizes, or prices not present in the task prompt.",
].join("\n");

if (!NODE_TOKEN) throw new Error("FLOCK_NODE_TOKEN is required.");
if (!GEMINI_KEY) throw new Error("GEMINI_API_KEY is required.");

const ai = new GoogleGenAI({ apiKey: GEMINI_KEY });

const SELL_URL = {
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

const LOGIN_URL = {
  depop: "https://www.depop.com/login/",
  facebook: "https://www.facebook.com/login/",
  ebay: "https://signin.ebay.com/ws/eBayISAPI.dll?SignIn",
  poshmark: "https://poshmark.com/login",
  mercari: "https://www.mercari.com/login/",
  grailed: "https://www.grailed.com/",
  vinted: "https://www.vinted.com/member/signup/select_type?ref_url=%2F",
  vestiaire: "https://us.vestiairecollective.com/login/",
  stockx: "https://stockx.com/login",
  therealreal: "https://www.therealreal.com/users/sign_in",
};

const SIGNUP_URL = {
  depop: "https://www.depop.com/signup/",
  poshmark: "https://poshmark.com/signup",
  ebay: "https://signup.ebay.com/pa/crte",
  facebook: "https://www.facebook.com/r.php",
  mercari: "https://www.mercari.com/signup/",
  grailed: "https://www.grailed.com/",
  vinted: "https://www.vinted.com/member/signup/select_type?ref_url=%2F",
  vestiaire: "https://us.vestiairecollective.com/signup/",
  stockx: "https://stockx.com/signup",
  therealreal: "https://www.therealreal.com/users/sign_up",
};

const CLOSET_URL = {
  depop: "https://www.depop.com/sellinghub/selling/",
  poshmark: "https://poshmark.com/feed",
  ebay: "https://www.ebay.com/sh/lst/active",
  facebook: "https://www.facebook.com/marketplace/you/selling",
  mercari: "https://www.mercari.com/mypage/listings/listing/",
  grailed: "https://www.grailed.com/users/myitems",
  vinted: "https://www.vinted.com/",
  vestiaire: "https://us.vestiairecollective.com/my-account/my-items/",
  stockx: "https://stockx.com/selling",
  therealreal: "https://www.therealreal.com/my_sales",
};

// Guaranteed non-404 home/dashboard URLs used by `verify_session` so checking
// signed-in cookies never lands on a dead/username-gated 404 route.
const VERIFY_URL = {
  depop: "https://www.depop.com/",
  poshmark: "https://poshmark.com/feed",
  ebay: "https://www.ebay.com/sh/ovw",
  facebook: "https://www.facebook.com/marketplace/you/selling",
  mercari: "https://www.mercari.com/mypage/",
  grailed: "https://www.grailed.com/",
  vinted: "https://www.vinted.com/",
  vestiaire: "https://us.vestiairecollective.com/",
  stockx: "https://stockx.com/selling",
  therealreal: "https://www.therealreal.com/",
};

const OFFERS_URL = {
  depop: "https://www.depop.com/sellinghub/selling/",
  poshmark: "https://poshmark.com/closet",
  ebay: "https://www.ebay.com/sh/lst/active",
  facebook: "https://www.facebook.com/marketplace/you/selling",
  mercari: "https://www.mercari.com/mypage/listings/listing/",
  grailed: "https://www.grailed.com/users/myitems",
  vinted: "https://www.vinted.com/inbox",
  vestiaire: "https://us.vestiairecollective.com/my-account/my-items/",
};

const INBOX_URL = {
  depop: "https://www.depop.com/messages/",
  facebook: "https://www.facebook.com/messages/t/",
  ebay: "https://www.ebay.com/cnt/ViewMessage",
  poshmark: "https://poshmark.com/news/offer",
  mercari: "https://www.mercari.com/mypage/chat/",
  grailed: "https://www.grailed.com/users/messages",
  vinted: "https://www.vinted.com/inbox",
  vestiaire: "https://us.vestiairecollective.com/my-account/messages/",
};

// Domain lock: Vault blind-fill placeholders ONLY resolve when the active page
// hostname matches the exact marketplace domain (blocks phishing exfiltration).
const VAULT_ALLOWED_HOSTS = {
  depop: ["depop.com"],
  facebook: ["facebook.com", "fb.com"],
  ebay: ["ebay.com"],
  poshmark: ["poshmark.com"],
  mercari: ["mercari.com"],
  grailed: ["grailed.com"],
  vinted: ["vinted.com"],
  vestiaire: ["vestiairecollective.com"],
  stockx: ["stockx.com", "accounts.stockx.com"],
  therealreal: ["therealreal.com"],
};

function isAuthLikeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (/^(signin|signup|login|auth|accounts|sso|id)\./.test(host)) return true;
    const p = `${u.pathname}${u.search}`.toLowerCase();
    return /(?:^|[/?&=])(login|log-in|signin|sign-in|sign_in|signup|sign-up|sign_up|register|reg|verify|verification|check[-_]?email|check[-_]?inbox|magic|oauth|challenge|captcha|consent|splashui)(?:$|[/?&=._-])/.test(
      p
    );
  } catch {
    return true;
  }
}

function isInboxWatcherUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const p = u.pathname.toLowerCase();
    if (
      (host === "www.facebook.com" ||
        host === "facebook.com" ||
        host === "www.messenger.com" ||
        host === "messenger.com") &&
      p.startsWith("/messages/")
    ) {
      return true;
    }
    if ((host === "www.ebay.com" || host === "ebay.com") && p.startsWith("/cnt/viewmessage")) {
      return true;
    }
    if ((host === "www.vinted.com" || host === "vinted.com") && p.startsWith("/inbox")) {
      return true;
    }
    if (
      (host === "www.depop.com" || host === "depop.com") &&
      (p.startsWith("/messages") || p.startsWith("/sellinghub/offers"))
    ) {
      return true;
    }
    if ((host === "poshmark.com" || host === "www.poshmark.com") && p.startsWith("/news")) {
      return true;
    }
    if ((host === "www.mercari.com" || host === "mercari.com") && p.startsWith("/mypage/chat")) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function findMatchingChannelTabs(context, excludePage, channel) {
  return context
    .pages()
    .filter((p) => p !== excludePage && !p.isClosed() && isAllowedVaultOrigin(p.url(), channel))
    .reverse(); // newest first
}

/**
 * Pure read-only vision check for whether a marketplace tab is currently signed in.
 * Never resizes the viewport and passes zero tools so the model cannot click/type.
 */
async function checkSignedInVisual(page, channel) {
  await page.bringToFront().catch(() => {});
  const url = page.url();
  const shot = (
    await page.screenshot({ type: "jpeg", quality: 75, animations: "disabled", timeout: 20_000 })
  ).toString("base64");
  const prompt = [
    `You are looking at a browser tab on ${channel} (URL: ${url}).`,
    `Determine whether the user is CURRENTLY SIGNED IN to their ${channel} account.`,
    "Signs of SIGNED_IN: account avatar or user initials (e.g. 'MY'), greeting with the user's name (e.g. 'Morning Matthew!'), 'Log out' / 'Sign out' / 'Your selling hub' / 'My Closet' / 'My eBay' / 'Selling' menu, inbox/messages/notifications icons paired with a profile avatar, or a seller dashboard / create-listing screen.",
    "Signs of NOT_SIGNED_IN: login or sign-up form, 'Sign in' / 'Log in' / 'Register' / 'Sign up' buttons in the header without a logged-in user avatar, 'Sign in with Google/Apple' prompt, email/SMS verification code screen, 'Check your inbox', CAPTCHA / human verification, or blank/error/crashed page.",
    "Reply strictly on the first line with either SIGNED_IN or NOT_SIGNED_IN followed by a brief reason.",
  ].join("\n");

  const res = await ai.models.generateContent({
    model: MODEL,
    contents: [
      { text: prompt },
      { inlineData: { mimeType: "image/jpeg", data: shot } },
    ],
  });
  const text = (res.text || "").trim();
  return { signedIn: /^SIGNED_IN\b/i.test(text), text };
}

// Non-blocking background watcher for interactive browser sign-in (`open_login`).
// Owns its own independent CDP connection so pollOnce() closing its connection
// never kills the watcher; switching channels cancels the prior watcher immediately.
let activeLoginWatch = null;

function cancelLoginWatch() {
  if (activeLoginWatch) {
    activeLoginWatch.cancelled = true;
    activeLoginWatch = null;
  }
}

function startLoginWatcher(channel) {
  cancelLoginWatch();
  const state = { cancelled: false, channel };
  activeLoginWatch = state;

  (async () => {
    console.log(`[pixel-worker] login watcher started for ${channel}`);
    const deadline = Date.now() + 5 * 60 * 1000; // watch up to 5 minutes
    let visualChecks = 0;
    let lastCheckedUrl = "";
    let lastVisualCheckAt = 0;
    let settledUrl = "";
    let settledSince = 0;
    let watcherBrowser = null;

    const ensureContext = async () => {
      if (watcherBrowser && watcherBrowser.isConnected()) {
        const existing = watcherBrowser.contexts()[0];
        if (existing) return existing;
      }
      if (watcherBrowser) {
        await watcherBrowser.close().catch(() => {});
        watcherBrowser = null;
      }
      watcherBrowser = await chromium.connectOverCDP(CDP_URL, { timeout: 15_000 });
      return watcherBrowser.contexts()[0] || null;
    };

    try {
      while (!state.cancelled && Date.now() < deadline && visualChecks < 25) {
        await sleep(2_000);
        if (state.cancelled) return;

        let context;
        try {
          context = await ensureContext();
        } catch (err) {
          console.warn(`[pixel-worker] login watcher CDP connect error (${channel}):`, err.message);
          await sleep(3_000);
          continue;
        }
        if (!context || state.cancelled) continue;

        // Look for the newest non-auth tab for this channel (either the original
        // tab after redirect or a new tab opened by Google/Apple OAuth).
        const tabs = context
          .pages()
          .filter((p) => !p.isClosed() && isAllowedVaultOrigin(p.url(), channel))
          .reverse();

        const candidate =
          tabs.find((p) => !isAuthLikeUrl(p.url()) && !isInboxWatcherUrl(p.url())) ||
          tabs.find((p) => !isAuthLikeUrl(p.url())) ||
          null;

        if (!candidate) {
          settledUrl = "";
          settledSince = 0;
          continue;
        }

        const curUrl = candidate.url();
        if (curUrl !== settledUrl) {
          settledUrl = curUrl;
          settledSince = Date.now();
          continue;
        }

        // Wait ~1.5s on the non-auth page so post-OAuth redirects settle before snapshotting.
        if (Date.now() - settledSince < 1_500) continue;

        const cooldownMs = curUrl === lastCheckedUrl ? 8_000 : 2_000;
        if (Date.now() - lastVisualCheckAt < cooldownMs) continue;

        visualChecks += 1;
        lastCheckedUrl = curUrl;
        lastVisualCheckAt = Date.now();

        try {
          const { signedIn, text } = await checkSignedInVisual(candidate, channel);
          if (state.cancelled) return;
          console.log(
            `[pixel-worker] login watcher (${channel}) check #${visualChecks} on ${curUrl}: ${text.slice(0, 140)}`
          );

          if (signedIn) {
            for (const stale of tabs) {
              if (stale !== candidate && isAuthLikeUrl(stale.url())) {
                await stale.close().catch(() => {});
              }
            }
            await api("/api/ext/vault/connected", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ channel, url: curUrl }),
            });
            notifyWatcherAuthUpdated(channel);
            console.log(`[pixel-worker] auto-detected signed-in session for ${channel} (${curUrl})`);
            state.cancelled = true;
            if (activeLoginWatch === state) activeLoginWatch = null;
            return;
          }
        } catch (err) {
          console.warn(`[pixel-worker] login watcher check failed (${channel}):`, err.message);
        }
      }
    } finally {
      if (watcherBrowser) await watcherBrowser.close().catch(() => {});
      if (activeLoginWatch === state) activeLoginWatch = null;
      console.log(`[pixel-worker] login watcher ended for ${channel}`);
    }
  })().catch((err) => {
    console.warn(`[pixel-worker] login watcher fatal (${channel}):`, err.message);
  });
}

function isAllowedVaultOrigin(currentUrl, channel) {
  const allowed = VAULT_ALLOWED_HOSTS[channel];
  if (!allowed) return false;
  try {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return allowed.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

async function resolveVaultPlaceholders(text, currentUrl, vaultCtx) {
  const raw = String(text ?? "");
  if (!/\{\{VAULT_(USERNAME|PASSWORD|TOTP)\}\}/.test(raw)) return raw;
  if (!vaultCtx?.channel) {
    throw new Error("Vault blind-fill is not enabled for this task.");
  }
  if (!isAllowedVaultOrigin(currentUrl, vaultCtx.channel)) {
    throw new Error(`Refusing Vault fill on untrusted origin for ${vaultCtx.channel}.`);
  }
  const needsFreshTotp =
    raw.includes("{{VAULT_TOTP}}") &&
    vaultCtx.loaded &&
    Date.now() - (vaultCtx.fetchedAt || 0) > 10_000;

  if (!vaultCtx.loaded || needsFreshTotp) {
    vaultCtx.loaded = true;
    vaultCtx.fetchedAt = Date.now();
    try {
      vaultCtx.creds = await api("/api/ext/vault/fill", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: vaultCtx.channel }),
      });
    } catch {
      if (!needsFreshTotp) vaultCtx.creds = null;
    }
  }
  if (!vaultCtx.creds?.available) {
    throw new Error(`No saved Vault login for ${vaultCtx.channel}.`);
  }
  if (raw.includes("{{VAULT_TOTP}}") && !vaultCtx.creds.totpCode) {
    throw new Error(`No authenticator TOTP key saved in Vault for ${vaultCtx.channel}.`);
  }
  return raw
    .replaceAll("{{VAULT_USERNAME}}", vaultCtx.creds.identifier || "")
    .replaceAll("{{VAULT_PASSWORD}}", vaultCtx.creds.password || "")
    .replaceAll("{{VAULT_TOTP}}", vaultCtx.creds.totpCode || "");
}

const PUBLISHED_RE = {
  depop: /^https:\/\/(www\.)?depop\.com\/products\/(?!create|edit)[^/?#]+/i,
  facebook: /^https:\/\/(www\.)?facebook\.com\/marketplace\/item\/\d+/i,
  ebay: /^https:\/\/(www\.)?ebay\.com\/itm\/\d+/i,
  poshmark: /^https:\/\/(www\.)?poshmark\.com\/listing\/[^/?#]+/i,
  mercari: /^https:\/\/(www\.)?mercari\.com\/(?:(?:us\/)?item\/[^/?#]+|sell\/confirmation\/m\d+)/i,
  grailed: /^https:\/\/(www\.)?grailed\.com\/listings\/\d+/i,
  vinted: /^https:\/\/(www\.)?vinted\.com\/items\/\d+/i,
  vestiaire: /^https:\/\/(www\.|us\.)?vestiairecollective\.com\/[^/]+\/[^/]+\/[^/?#]+-\d+\.shtml/i,
};

function normalizePublishedUrl(channel, rawUrl) {
  if (channel === "mercari" && typeof rawUrl === "string") {
    const m = rawUrl.match(/\/sell\/confirmation\/(m\d+)/i);
    if (m) return `https://www.mercari.com/us/item/${m[1]}/`;
  }
  return rawUrl;
}

async function tryAttachPhotosDirectly(page, stagedFiles) {
  if (!Array.isArray(stagedFiles) || stagedFiles.length === 0) return false;
  try {
    const input = page.locator('input[type="file"]').first();
    if ((await input.count()) === 0) return false;
    const isMultiple = await input.evaluate((el) => Boolean(el.multiple)).catch(() => true);
    await input.setInputFiles(isMultiple ? stagedFiles : [stagedFiles[0]]);
    await page.waitForTimeout(2500);
    return true;
  } catch (err) {
    console.warn("[pixel-worker] direct input[type=file] attach error:", err.message);
    return false;
  }
}

async function api(route, opts = {}) {
  const res = await fetch(`${API_BASE}${route}`, {
    ...opts,
    headers: {
      ...(opts.headers || {}),
      authorization: `Bearer ${NODE_TOKEN}`,
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`${route} returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return res.json();
}

function denorm(nx, ny) {
  const cx = Math.min(999, Math.max(0, Number(nx) || 0));
  const cy = Math.min(999, Math.max(0, Number(ny) || 0));
  return {
    x: Math.floor((cx / 1000) * VIEWPORT.width),
    y: Math.floor((cy / 1000) * VIEWPORT.height),
  };
}

function parseTerminal(text) {
  const s = (text || "").trim();
  if (!s) return { kind: "continue" };
  const pub = s.match(/PUBLISHED:\s*(https?:\/\/\S+)/i);
  if (pub) return { kind: "published", url: pub[1].replace(/[.,;)]+$/, "") };
  const blocked = s.match(/BLOCKED:\s*(.+)/i);
  if (blocked) return { kind: "blocked", reason: blocked[1].trim().slice(0, 300) };
  const review = s.match(/READY_FOR_REVIEW(?::\s*(.+))?/i);
  if (review) return { kind: "ready_for_review", summary: (review[1] || "Filled.").trim() };
  const done = s.match(/DONE(?::\s*([\s\S]+))?/i);
  if (done) return { kind: "done", summary: (done[1] || "Completed.").trim() };
  return { kind: "continue" };
}

function parseJsonPayload(text, fallback) {
  const raw = String(text || "").trim();
  if (!raw) return fallback;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return fallback;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Download signed garment photos into a temporary directory for Playwright
 * file-chooser upload, transcoding every photo (WebP, PNG, HEIC, AVIF, etc.)
 * into genuine baseline JPEG so Depop / eBay / Poshmark never stall on
 * disguised WebP or oversized phone files.
 */
async function stagePhotos(photoUrls) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "flock-photos-"));
  const files = [];
  for (const [idx, url] of (photoUrls || []).slice(0, 8).entries()) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) continue;
      const rawBuf = Buffer.from(await res.arrayBuffer());
      let jpegBuf = rawBuf;
      try {
        jpegBuf = await sharp(rawBuf)
          .rotate()
          .resize(2048, 2048, { fit: "inside", withoutEnlargement: true })
          .flatten({ background: { r: 255, g: 255, b: 255 } })
          .jpeg({ quality: 90, progressive: false })
          .toBuffer();
      } catch (convErr) {
        console.warn(`[pixel-worker] sharp JPEG convert failed on photo ${idx + 1}:`, convErr.message);
      }
      const outPath = path.join(dir, `photo-${idx + 1}.jpg`);
      await fs.writeFile(outPath, jpegBuf);
      files.push(outPath);
    } catch {
      // skip failed photo download rather than aborting all
    }
  }
  return {
    files,
    cleanup: async () => fs.rm(dir, { recursive: true, force: true }).catch(() => {}),
  };
}

/**
 * Execute one Gemini 4 / 3.8 Interactions API Computer Use `function_call`
 * purely via Playwright mouse/keyboard pixels (supports all 20 Browser
 * Environment actions plus legacy aliases).
 */
async function executePixelCall(page, name, args = {}, vaultCtx = null) {
  switch (name) {
    case "click":
    case "click_at": {
      const { x, y } = denorm(args.x, args.y);
      await page.mouse.click(x, y);
      break;
    }
    case "double_click": {
      const { x, y } = denorm(args.x, args.y);
      await page.mouse.dblclick(x, y);
      break;
    }
    case "triple_click": {
      const { x, y } = denorm(args.x, args.y);
      await page.mouse.click(x, y, { clickCount: 3 });
      break;
    }
    case "right_click": {
      const { x, y } = denorm(args.x, args.y);
      await page.mouse.click(x, y, { button: "right" });
      break;
    }
    case "middle_click": {
      const { x, y } = denorm(args.x, args.y);
      await page.mouse.click(x, y, { button: "middle" });
      break;
    }
    case "mouse_down": {
      const { x, y } = denorm(args.x, args.y);
      await page.mouse.move(x, y);
      await page.mouse.down();
      break;
    }
    case "mouse_up": {
      const { x, y } = denorm(args.x, args.y);
      await page.mouse.move(x, y);
      await page.mouse.up();
      break;
    }
    case "long_press": {
      const { x, y } = denorm(args.x, args.y);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.waitForTimeout(700);
      await page.mouse.up();
      break;
    }
    case "move":
    case "hover_at": {
      const { x, y } = denorm(args.x, args.y);
      await page.mouse.move(x, y);
      break;
    }
    case "type":
    case "type_text_at": {
      const hasCoords = args.x !== undefined && args.y !== undefined;
      if (hasCoords) {
        const { x, y } = denorm(args.x, args.y);
        await page.mouse.click(x, y);
      }
      if (args.clear_before_typing === true || (hasCoords && args.clear_before_typing !== false)) {
        await page.keyboard.press("Control+A").catch(() => {});
        await page.keyboard.press("Backspace").catch(() => {});
      }
      if (args.text) {
        const resolved = await resolveVaultPlaceholders(String(args.text), page.url(), vaultCtx);
        await page.keyboard.type(resolved, { delay: 18 });
      }
      if (args.press_enter) {
        await page.keyboard.press("Enter");
      }
      break;
    }
    case "press_key": {
      if (args.key) await page.keyboard.press(String(args.key));
      break;
    }
    case "key_down": {
      if (args.key) await page.keyboard.down(String(args.key));
      break;
    }
    case "key_up": {
      if (args.key) await page.keyboard.up(String(args.key));
      break;
    }
    case "hotkey": {
      const combo = Array.isArray(args.keys) ? args.keys.join("+") : String(args.keys || "Enter");
      await page.keyboard.press(combo);
      break;
    }
    case "key_combination": {
      await page.keyboard.press(String(args.keys || "Enter"));
      break;
    }
    case "scroll":
    case "scroll_at": {
      const { x, y } = denorm(args.x ?? 500, args.y ?? 500);
      const dir = String(args.direction || "down").toLowerCase();
      const mag = Number(args.magnitude_in_pixels ?? args.magnitude) || 300;
      const dx = dir === "left" ? -mag : dir === "right" ? mag : 0;
      const dy = dir === "up" ? -mag : dir === "down" ? mag : 0;
      await page.mouse.move(x, y);
      await page.mouse.wheel(dx, dy);
      break;
    }
    case "scroll_document": {
      const dir = String(args.direction || "down").toLowerCase();
      const mag = Number(args.magnitude_in_pixels ?? args.magnitude) || 600;
      const dx = dir === "left" ? -mag : dir === "right" ? mag : 0;
      const dy = dir === "up" ? -mag : dir === "down" ? mag : 0;
      await page.mouse.move(VIEWPORT.width / 2, VIEWPORT.height / 2);
      await page.mouse.wheel(dx, dy);
      break;
    }
    case "drag_and_drop": {
      const from = denorm(args.start_x ?? args.x, args.start_y ?? args.y);
      const to = denorm(args.end_x ?? args.destination_x, args.end_y ?? args.destination_y);
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 10 });
      await page.mouse.up();
      break;
    }
    case "navigate": {
      const url = String(args.url || "").trim();
      if (/^https?:\/\//i.test(url)) {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25_000 }).catch(() => {});
      }
      break;
    }
    case "go_back":
      await page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      break;
    case "go_forward":
      await page.goForward({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      break;
    case "take_screenshot":
    case "open_app":
    case "open_web_browser":
      break;
    case "wait": {
      const sec = Math.min(15, Math.max(0.25, Number(args.seconds) || 1));
      await page.waitForTimeout(Math.round(sec * 1000));
      return;
    }
    case "wait_5_seconds":
      await page.waitForTimeout(5000);
      return;
    default:
      console.warn(`[pixel-worker] unhandled Computer Use action: ${name}`);
      break;
  }
  await page.waitForLoadState("load", { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(800);
}

function extractInteractionText(interaction) {
  if (typeof interaction?.output_text === "string" && interaction.output_text.trim()) {
    return interaction.output_text.trim();
  }
  const chunks = [];
  for (const step of interaction?.steps || []) {
    if (step.type === "model_output") {
      for (const block of step.content || []) {
        if (block.type === "text" && block.text) chunks.push(block.text);
      }
    }
  }
  return chunks.join("\n").trim();
}

/**
 * Pure pixel-clicking loop via the Gemini Interactions API:
 * screenshot -> `ai.interactions.create` (`computer_use` browser tool) ->
 * Playwright mouse/keyboard -> `function_result` + `previous_interaction_id`.
 */
/**
 * Whether a Gemini `require_confirmation` safety decision may be auto-acknowledged
 * without a live human prompt.
 *
 * Enabled ONLY for tasks the seller explicitly authorized to run autonomously
 * (`allowAutoPublish`: auto-submit fill jobs, buyer replies, floor-safe offers,
 * automated price drops/refreshes, closet shares; plus `allowAutoDelist` for
 * cross-channel takedowns after an item sells).
 *
 * Uses a strict safety blocklist + default-allow so routine seller actions never
 * stall when Gemini rephrases its "irreversible external action / communication /
 * user data modification" notice, while CAPTCHAs, anti-bot checks, 2FA/login,
 * payments/purchases/billing/paid boosts, legal/ToS gates, identity/tax flows,
 * and destructive account changes ALWAYS stay human-gated (`needs_seller`).
 */
function isAutoPublishConfirmation(safety, allowAutoPublish, allowAutoDelist = false) {
  if (!allowAutoPublish || !safety || safety.decision !== "require_confirmation") return false;
  const reason = String(safety.explanation ?? "").toLowerCase();
  if (
    /captcha|robot|human.?verification|verify you are human|anti.?bot|bot check|turnstile|recaptcha|hcaptcha|legal|terms of|user agreement|privacy policy|license agreement|legal agreement|consent|cookie|financial account|financial info|payment|purchase|buy now|checkout|credit card|debit card|billing|charge card|paid boost|promoted listing fee|payout|bank|wire transfer|ssn|tax|w-9|1099|identity|id check|government id|driver.?s license|passport|2fa|two.?factor|otp|verification code|sign.?in|log ?in|password|passkey|authenticate|oauth|\b(?:delet(?:e|ing)|clos(?:e|ing)|remov(?:e|ing)|deactivat(?:e|ing)|creat(?:e|ing))\b.{0,35}\baccount\b|account deletion|change email|change password|security settings/i.test(
      reason
    )
  ) {
    return false;
  }
  if (
    !allowAutoDelist &&
    /\b(?:delet(?:e|ing)|remov(?:e|ing)|end(?:ing)?|permanently delet(?:e|ing))\b.{0,35}\blisting\b|\bmark(?:ing)? as sold\b/i.test(
      reason
    )
  ) {
    return false;
  }
  return true;
}

async function runPixelLoop(
  page,
  {
    startUrl,
    prompt,
    stagedFiles = [],
    channel = null,
    allowVaultSignIn = false,
    allowAutoPublish = false,
    allowAutoDelist = false,
    skipNavigate = false,
    detectPublishedUrl = false,
    detectEditSave = false,
    maxSteps = MAX_STEPS,
    initialScrollY = 0,
  }
) {
  await page.setViewportSize(VIEWPORT);
  const vaultCtx = allowVaultSignIn && channel ? { channel, loaded: false, creds: null } : null;

  // Intercept any native OS file dialog triggered when Gemini clicks "Upload Photos".
  let photosAttached = false;
  const onFileChooser = async (chooser) => {
    if (stagedFiles.length === 0) return;
    try {
      await chooser.setFiles(chooser.isMultiple() ? stagedFiles : [stagedFiles[0]]);
      photosAttached = true;
      console.log(`[pixel-worker] attached ${stagedFiles.length} photo(s) via file chooser`);
    } catch (err) {
      console.warn("[pixel-worker] file chooser attach error:", err.message);
    }
  };
  page.on("filechooser", onFileChooser);
  activeMainPage = page;

  try {
    if (!skipNavigate && startUrl) {
      await page.bringToFront().catch(() => {});
      await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 25_000 }).catch(async () => {
        if (page.url() === "about:blank") {
          await page.goto(startUrl, { waitUntil: "commit", timeout: 15_000 }).catch(() => {});
        }
      });
      await page.waitForTimeout(2500);
    }

    await page.bringToFront().catch(() => {});
    if (channel === "mercari" && stagedFiles.length > 0 && !photosAttached && /\/sell\/?/i.test(page.url())) {
      if (await tryAttachPhotosDirectly(page, stagedFiles)) {
        photosAttached = true;
        console.log(`[pixel-worker] pre-attached ${stagedFiles.length} photo(s) via Mercari input[type=file]`);
      }
    }
    if (initialScrollY > 0) {
      await page.mouse.move(Math.round(VIEWPORT.width / 2), Math.round(VIEWPORT.height / 2)).catch(() => {});
      await page.mouse.wheel(0, initialScrollY).catch(() => {});
      await page.waitForTimeout(600);
    }
    const firstShot = (
      await page.screenshot({ type: "png", animations: "disabled", timeout: 20_000 })
    ).toString("base64");
    const trace = [];

    let interaction = await ai.interactions.create({
      model: MODEL,
      system_instruction: PIXEL_SYSTEM_INSTRUCTION,
      input: [
        { type: "text", text: `${prompt}\n\nCurrent URL: ${page.url()}` },
        { type: "image", data: firstShot, mime_type: "image/png" },
      ],
      tools: COMPUTER_USE_TOOLS,
      generation_config: { thinking_level: THINKING_LEVEL },
    });

    for (let step = 0; step < maxSteps; step++) {
      const calls = (interaction.steps || []).filter((s) => s.type === "function_call");

      if (calls.length === 0) {
        const texts = extractInteractionText(interaction);
        const signal = parseTerminal(texts);
        const curUrl = page.url();
        if (detectPublishedUrl && channel && PUBLISHED_RE[channel]?.test(curUrl)) {
          const pubUrl = normalizePublishedUrl(channel, curUrl);
          return { signal: { kind: "published", url: pubUrl }, trace, currentUrl: pubUrl, photosAttached };
        }
        return {
          signal: signal.kind === "continue" ? { kind: "ready_for_review", summary: texts.slice(0, 280) } : signal,
          rawText: texts,
          trace,
          currentUrl: curUrl,
          photosAttached,
        };
      }

      const functionResponses = [];
      for (const call of calls) {
        const args = call.arguments || {};
        const safety = args.safety_decision;
        const autoConfirm = isAutoPublishConfirmation(safety, allowAutoPublish, allowAutoDelist);
        if (safety?.decision === "require_confirmation" && !autoConfirm) {
          const reason = safety.explanation || `Safety confirmation required for ${call.name}`;
          trace.push(`safety_pause:${reason.slice(0, 80)}`);
          return {
            signal: { kind: "blocked", reason: `Needs human confirmation: ${reason}` },
            trace,
            currentUrl: page.url(),
            photosAttached,
          };
        }

        const intent = args.intent ? ` (${String(args.intent).slice(0, 50)})` : "";
        trace.push(`${call.name}${intent}${autoConfirm ? " [auto-acknowledged publish]" : ""}`);
        const actionResult = {};
        if (autoConfirm) actionResult.safety_acknowledgement = true;
        try {
          await executePixelCall(page, call.name, args, vaultCtx);
        } catch (err) {
          actionResult.error = err.message;
          trace.push(`error:${err.message}`);
        }

        // Fallback for marketplaces (like Mercari) whose upload zone uses a
        // hidden <input type="file"> that doesn't always fire Playwright's
        // native `filechooser` event on pixel clicks.
        if (
          stagedFiles.length > 0 &&
          !photosAttached &&
          /click/i.test(call.name) &&
          /photo|upload|image|picture|drag|drop/i.test(String(args.intent || ""))
        ) {
          await page.waitForTimeout(350);
          if (!photosAttached && (await tryAttachPhotosDirectly(page, stagedFiles))) {
            photosAttached = true;
            console.log(`[pixel-worker] attached ${stagedFiles.length} photo(s) via direct input[type=file] fallback`);
          }
        }

        const curUrl = page.url();
        // Early win: if we just published and landed on the live listing URL, return immediately.
        if (detectPublishedUrl && channel && PUBLISHED_RE[channel]?.test(curUrl)) {
          const pubUrl = normalizePublishedUrl(channel, curUrl);
          return {
            signal: { kind: "published", url: pubUrl },
            trace,
            currentUrl: pubUrl,
            photosAttached,
          };
        }

        // Early win for direct /edit reprices (e.g. Vinted /items/<id>/edit):
        // once Save redirects back to the live listing URL, return immediately
        // without taking a post-save screenshot of product photos.
        if (
          detectEditSave &&
          startUrl &&
          /\/edit(?:$|[?#])/i.test(startUrl) &&
          !/\/edit(?:$|[?#])/i.test(curUrl) &&
          !isAuthLikeUrl(curUrl) &&
          (!channel || PUBLISHED_RE[channel]?.test(curUrl))
        ) {
          return {
            signal: { kind: "done", summary: `saved (${curUrl})` },
            trace,
            currentUrl: curUrl,
            photosAttached,
          };
        }

        const shot = (
          await page.screenshot({ type: "png", animations: "disabled", timeout: 20_000 })
        ).toString("base64");
        functionResponses.push({
          type: "function_result",
          name: call.name,
          call_id: call.id,
          result: [
            {
              type: "text",
              text: JSON.stringify({ url: curUrl, photosAttached, ...actionResult }),
            },
            {
              type: "image",
              data: shot,
              mime_type: "image/png",
            },
          ],
        });
      }

      // `tools`, `system_instruction`, and `generation_config` are interaction-scoped,
      // so re-specify them alongside `previous_interaction_id` on every turn.
      interaction = await ai.interactions.create({
        model: MODEL,
        previous_interaction_id: interaction.id,
        system_instruction: PIXEL_SYSTEM_INSTRUCTION,
        input: functionResponses,
        tools: COMPUTER_USE_TOOLS,
        generation_config: { thinking_level: THINKING_LEVEL },
      });
    }

    if (detectPublishedUrl && channel) {
      await page.waitForTimeout(3500).catch(() => {});
      const finalUrl = page.url();
      if (PUBLISHED_RE[channel]?.test(finalUrl)) {
        const pubUrl = normalizePublishedUrl(channel, finalUrl);
        return {
          signal: { kind: "published", url: pubUrl },
          trace,
          currentUrl: pubUrl,
          photosAttached,
        };
      }
      if (channel === "ebay") {
        // eBay's confirmation screen sometimes stays on /lstng with an /itm/<12-digit> link on page.
        const liveHref = await page
          .locator('a[href*="/itm/"]')
          .first()
          .getAttribute("href")
          .catch(() => null);
        if (liveHref && /\/itm\/(?:[^/]+\/)?\d{6,20}/.test(liveHref)) {
          const normalized = liveHref.startsWith("http")
            ? liveHref
            : `https://www.ebay.com${liveHref}`;
          return {
            signal: { kind: "published", url: normalized },
            trace,
            currentUrl: normalized,
            photosAttached,
          };
        }
      }
    }

    return {
      signal: { kind: "ready_for_review", summary: `Reached step limit (${maxSteps}). Check the browser tab.` },
      trace,
      currentUrl: page.url(),
      photosAttached,
    };
  } finally {
    if (activeMainPage === page) activeMainPage = null;
    page.off("filechooser", onFileChooser);
  }
}

async function handleFillJob(context, job) {
  console.log(`[pixel-worker] starting fill_job ${job.id} (${job.channel}, autoSubmit=${job.autoSubmit})`);
  const payload = await api(`/api/ext/listing/${job.listingId}`);
  const startUrl = SELL_URL[payload.channel];
  if (!startUrl) {
    await api(`/api/ext/jobs/${job.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok: false, error: `Unknown sell URL for ${payload.channel}` }),
    });
    return;
  }

  const staged = await stagePhotos(payload.photos || []);
  const page = await context.newPage();

  try {
    const item = payload.item || {};
    const channelHint =
      payload.channel === "ebay"
        ? "eBay steps: on 'Tell us what you're selling', enter the exact Title/product name in the search box and search. Either pick the exact matching catalog item or click 'Continue without match' and select the matching product category (use Suggested marketplace category if provided; NEVER pick Clothing unless the item is actually clothing). Select Condition, continue to the listing form, attach staged photos, fill required Item Specifics (skip clothing-only specifics if blank), set Buy It Now price and Description."
        : payload.channel === "facebook"
          ? job.autoSubmit
            ? "Facebook Marketplace steps: on 'Item for sale', click Add Photos once to attach all staged photos, then fill Title, Price, Category (pick the closest Facebook category dropdown such as Health & beauty, Electronics, Home goods, Sporting goods, or Clothing), Condition (New / Used - Like New / Used - Good / Used - Fair), and Description. Skip clothing-only fields unless this item is clothing. Click Next to advance to the delivery/review screen, then click Publish to post the listing live. Wait for navigation (Facebook usually redirects to facebook.com/marketplace/you/selling or the live item page). If you land on /marketplace/you/selling and see the new listing, click it to open its /marketplace/item/<id> URL if easy, or reply: PUBLISHED: <current URL> once live."
            : "Facebook Marketplace steps: on 'Item for sale', click Add Photos once to attach all staged photos, then fill Title, Price, Category (pick the closest Facebook category dropdown such as Health & beauty, Electronics, Home goods, Sporting goods, or Clothing), Condition (New / Used - Like New / Used - Good / Used - Fair), and Description. Skip clothing-only fields unless this item is clothing. Click Next if prompted so you reach the final review/Publish screen, then stop before clicking Publish."
          : null;
    const prompt = [
      `Create a resale listing on ${payload.channel} using visual pixel clicks.`,
      `Title: ${payload.title}`,
      `Price: $${payload.price}`,
      item.brand ? `Brand: ${item.brand}` : "Brand: unbranded (never guess a wrong brand)",
      item.style_code ? `Model / style code: ${item.style_code}` : null,
      item.department ? `Department: ${item.department}` : null,
      item.category ? `Item category: ${item.category}` : null,
      payload.category ? `Suggested marketplace category: ${payload.category}` : null,
      item.size ? `Size: ${item.size}` : null,
      item.color ? `Color: ${item.color}` : null,
      item.material && !/^(other|none|n\/a)$/i.test(String(item.material).trim())
        ? `Material: ${item.material}`
        : null,
      item.condition ? `Condition: ${item.condition}` : null,
      Array.isArray(item.flaws) && item.flaws.length ? `Flaws: ${item.flaws.join("; ")}` : "Flaws: none",
      `Description:\n${payload.description}`,
      `Photos: ${staged.files.length} files staged. Click Upload/Add Photos once to attach them automatically.`,
      channelHint,
      "If redirected to a sign-in screen, sign in once using {{VAULT_USERNAME}} and {{VAULT_PASSWORD}} (and {{VAULT_TOTP}} if asked for an authenticator code), then continue creating the listing.",
      "If 2FA SMS/email code, CAPTCHA, or missing Vault login blocks you, stop and reply: BLOCKED: <reason>.",
      job.autoSubmit
        ? "After filling all required fields and photos, click Publish/List, wait for navigation, and reply: PUBLISHED: <live URL>."
        : "Fill all required fields and photos, then stop before Publish and reply: READY_FOR_REVIEW: <summary>.",
    ]
      .filter(Boolean)
      .join("\n");

    const { signal, trace } = await runPixelLoop(page, {
      startUrl,
      prompt,
      stagedFiles: staged.files,
      channel: payload.channel,
      allowVaultSignIn: true,
      // The seller's standing consent to auto-publish (`autoSubmit`, decided by
      // the server and defense-in-depth never true for Mercari) is the
      // human confirmation that acknowledges Gemini's publish safety gate.
      allowAutoPublish: Boolean(job.autoSubmit),
      detectPublishedUrl: true,
      maxSteps: Math.max(MAX_STEPS, 60),
    });

    if (signal.kind === "published" && signal.url) {
      let postedError = null;
      try {
        await api(`/api/ext/listing/${job.listingId}/posted`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: signal.url }),
        });
      } catch (err) {
        postedError = err.message;
      }
      await api(`/api/ext/jobs/${job.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ok: true,
          filled: [...trace.slice(-10), "clicked Publish"],
          publishedUrl: signal.url,
          postedError,
        }),
      });
      await page.close().catch(() => {});
      return;
    }

    if (signal.kind === "blocked") {
      // Leave tab open in Selkies so the user can pass 2FA/login directly.
      await api(`/api/ext/jobs/${job.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ok: true,
          filled: trace.slice(-10),
          blocked: [signal.reason],
          error: signal.reason,
        }),
      });
      return;
    }

    await api(`/api/ext/jobs/${job.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ok: true,
        filled: trace.slice(-10),
        missing: signal.kind === "ready_for_review" ? [signal.summary] : [],
      }),
    });
  } catch (err) {
    if (isGeminiBillingError(err)) {
      geminiBillingPausedUntil = Date.now() + GEMINI_BILLING_BACKOFF_MS;
      const openTabs = context.pages().filter((p) => !p.isClosed());
      if (!page.isClosed() && openTabs.length > 1) {
        await page.close().catch(() => {});
      }
    }
    await api(`/api/ext/jobs/${job.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok: false, error: err.message }),
    }).catch(() => {});
  } finally {
    await staged.cleanup();
  }
}

async function handleNodeTask(context, task) {
  console.log(`[pixel-worker] starting node_task ${task.id} (${task.kind} / ${task.channel || "any"})`);
  const page = await context.newPage();

  try {
    if (task.kind === "comps" && task.payload?.url) {
      const prompt = [
        `Read the sold prices on this eBay completed sales page for "${task.payload.query || ""}".`,
        "Scroll down once if needed. Ignore sponsored ads.",
        'Finish by replying strictly with: DONE: {"prices":[45,52,60]}',
        "If CAPTCHA'd, reply: BLOCKED: eBay challenge.",
      ].join("\n");

      const { signal } = await runPixelLoop(page, { startUrl: task.payload.url, prompt });
      await page.close().catch(() => {});

      if (signal.kind === "done") {
        const jsonMatch = signal.summary.match(/\{[\s\S]*\}/);
        const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { prices: [] };
        const prices = Array.isArray(parsed.prices) ? parsed.prices : [];
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: true, status: "done", result: { comps: prices } }),
        });
        return;
      }

      await api(`/api/ext/tasks/${task.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ok: false,
          status: signal.kind === "blocked" ? "needs_seller" : "failed",
          error: signal.reason || "Could not read comps visually.",
        }),
      });
      return;
    }

    if (task.kind === "reply" && task.payload?.replyText) {
      const startUrl =
        task.payload.threadUrl ||
        {
          depop: "https://www.depop.com/messages/",
          facebook: "https://www.facebook.com/messages/t/",
          ebay: "https://www.ebay.com/cnt/ViewMessage",
          mercari: "https://www.mercari.com/mypage/",
          grailed: "https://www.grailed.com/users/messages",
          vinted: "https://www.vinted.com/inbox",
          poshmark: "https://poshmark.com/news/offer",
        }[task.channel];

      const buyerLabel = task.payload.buyerHandle || "buyer";
      const itemSuffix = task.payload.itemTitle ? ` (item: "${task.payload.itemTitle}")` : "";
      const move = typeof task.payload.move === "string" ? task.payload.move : "";
      const counterAt = Number(task.payload.counterAt);
      const hasCounterAmount = Number.isFinite(counterAt) && counterAt > 0;

      const vintedReplyHint =
        move === "accept"
          ? `On Vinted (vinted.com/inbox/...), open the conversation with "${buyerLabel}"${itemSuffix} if not already open. If there is an active buyer offer with an "Accept" button visible in the thread, click "Accept" first (and confirm if prompted). Then click the message box ("Write a message here"), type the exact reply text below, and click Send (or press Enter).`
          : move === "counter" && hasCounterAmount
            ? `On Vinted (vinted.com/inbox/...), open the conversation with "${buyerLabel}"${itemSuffix} if not already open. To send a formal counter-offer of $${Math.round(counterAt)}: look for a "Make an offer", "Counter", or "Offer your price" button in the thread header or offer card; if available, click it, enter ${Math.round(counterAt)}, and submit the offer (if the offer expired or no counter button exists, skip that step). Then click the message box ("Write a message here"), type the exact reply text below, and click Send (or press Enter).`
            : `On Vinted (vinted.com/inbox/...), open the conversation with "${buyerLabel}"${itemSuffix} if not already open, click the message box ("Write a message here"), type the exact reply text below, and click Send (or press Enter).`;

      const channelReplyHint =
        task.channel === "ebay"
          ? `On eBay Messages (ebay.com/cnt/ViewMessage), click "From members" if needed, open the conversation with "${buyerLabel}"${itemSuffix}, click the reply text box, type the exact reply text below, and click Send.`
          : task.channel === "facebook"
            ? `On Facebook Messenger / Marketplace chats, if the thread is not already open directly, click the "Marketplace" folder in the left sidebar first so Marketplace buyer threads are shown, then open the conversation with "${buyerLabel}"${itemSuffix}, click the message box, type the exact reply text below, and press Enter or click Send.`
            : task.channel === "vinted"
              ? vintedReplyHint
              : task.channel === "depop"
                ? `On Depop Messages / Offers, open the conversation with "${buyerLabel}"${itemSuffix}, ${move === "accept" ? 'click "Accept" on the active offer if visible, then ' : move === "counter" && hasCounterAmount ? `counter at $${Math.round(counterAt)} if a Counter button is visible, then ` : ""}click the message box, type the exact reply text below, and click Send.`
                : `Open the message thread with "${buyerLabel}"${itemSuffix}, type the exact reply text below, and click Send.`;

      const prompt = [
        `Send this EXACT reply to buyer "${task.payload.buyerHandle || "buyer"}" on ${task.channel}:`,
        task.payload.replyText,
        channelReplyHint,
        "If the exact reply (or an equivalent answer from the seller) was already sent as the latest message in this thread, do NOT send a duplicate — immediately reply: DONE: already sent.",
        "If redirected to a sign-in screen, sign in once using {{VAULT_USERNAME}} and {{VAULT_PASSWORD}} (and {{VAULT_TOTP}} if asked for an authenticator code), then send the reply.",
        "Click Send and confirm the message appears in the thread, then reply: DONE: sent.",
        "If 2FA SMS/email code, CAPTCHA, or missing Vault login blocks you, stop and reply: BLOCKED: <reason>.",
      ].join("\n");

      const { signal } = await runPixelLoop(page, {
        startUrl,
        prompt,
        channel: task.channel,
        allowVaultSignIn: true,
        allowAutoPublish: true,
      });
      if (signal.kind === "done") {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: true, status: "done", result: { sent: true } }),
        });
      } else {
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            status: "needs_seller",
            error: signal.reason || signal.summary || "Check reply tab in node.",
          }),
        });
      }
      return;
    }

    if (task.kind === "delist" && task.channel) {
      const payloadUrl =
        typeof task.payload?.url === "string" && /^https?:\/\//i.test(task.payload.url.trim())
          ? task.payload.url.trim()
          : "";
      const listingTitle =
        typeof task.payload?.title === "string" ? task.payload.title.trim() : "";
      const externalId =
        typeof task.payload?.externalId === "string" ? task.payload.externalId.trim() : "";

      // On eBay, Seller Hub Active Listings has direct "Actions -> End listing"
      // controls whereas public /itm/ pages do not. On Facebook Marketplace,
      // "Your Listings" also exposes direct "... -> Delete listing".
      // On Vinted, opening /items/<id> directly scrolled down ~600px puts the
      // Delete button directly in view below the photo gallery.
      const vintedDelistId =
        task.channel === "vinted"
          ? (externalId.match(/^(\d{6,20})$/)?.[1] ||
              payloadUrl.match(/\/items\/(\d{6,20})(?:[-/]|$)/)?.[1] ||
              "")
          : "";
      const startUrl =
        task.channel === "ebay"
          ? "https://www.ebay.com/sh/lst/active"
          : task.channel === "facebook"
            ? "https://www.facebook.com/marketplace/you/selling"
            : task.channel === "vinted" && vintedDelistId
              ? `https://www.vinted.com/items/${vintedDelistId}`
              : payloadUrl || CLOSET_URL[task.channel];

      if (!startUrl) {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: false, status: "failed", error: `No delist URL for ${task.channel}` }),
        });
        return;
      }

      const targetDesc = [
        listingTitle ? `Listing title: "${listingTitle}"` : null,
        externalId ? `Listing ID: ${externalId}` : null,
        payloadUrl ? `Listing URL: ${payloadUrl}` : null,
      ]
        .filter(Boolean)
        .join("\n");

      const channelDelistHint =
        task.channel === "ebay"
          ? "On eBay Seller Hub Active Listings (ebay.com/sh/lst/active), find the matching active listing row (by title or item number), click its Actions dropdown arrow (next to Edit), click 'End listing', choose 'The item is no longer available' if asked for a reason, and click 'End listing' to confirm. If the item is NOT present in Active Listings (already ended/gone), reply immediately: DONE: already ended."
          : task.channel === "facebook"
            ? "On Facebook Marketplace Your Listings (facebook.com/marketplace/you/selling), scroll to find the matching listing, click the '...' menu on that listing, click 'Delete listing' (or 'Mark as sold' if Delete is unavailable), and confirm deletion. If it is already gone, reply: DONE: already ended."
            : `Find and open the matching listing on ${task.channel} (if on your closet/selling grid, click the matching item first), then click Delete / End listing / Mark as Sold / Remove and complete any confirmation modal. If the listing is already gone or sold, reply: DONE: already ended.`;

      const prompt = [
        `End / delete / delist this marketplace listing on ${task.channel}:`,
        targetDesc,
        channelDelistHint,
        "If redirected to a sign-in screen, sign in once using {{VAULT_USERNAME}} and {{VAULT_PASSWORD}} (and {{VAULT_TOTP}} if asked for an authenticator code), then finish delisting.",
        "Complete any confirmation modal, verify it is ended/removed, and reply: DONE: delisted.",
        "If 2FA SMS/email code, CAPTCHA, or unable to confirm, reply: BLOCKED: <reason>.",
      ]
        .filter(Boolean)
        .join("\n");

      const { signal } = await runPixelLoop(page, {
        startUrl,
        prompt,
        channel: task.channel,
        allowVaultSignIn: true,
        allowAutoPublish: true,
        allowAutoDelist: true,
        initialScrollY: vintedDelistId ? 600 : 0,
      });
      if (signal.kind === "done") {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: true, status: "done", result: { delisted: true } }),
        });
      } else {
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            status: "needs_seller",
            error: signal.reason || "Check listing tab to finish delisting.",
          }),
        });
      }
      return;
    }

    if (task.kind === "mark_pending") {
      const channel = task.channel || "facebook";
      if (channel !== "facebook") {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            status: "failed",
            error: `mark_pending is only supported on facebook (got ${channel})`,
          }),
        });
        return;
      }

      const rawThreadUrl =
        typeof task.payload?.threadUrl === "string" && /^https?:\/\//i.test(task.payload.threadUrl.trim())
          ? task.payload.threadUrl.trim()
          : "";
      const rawThreadId =
        typeof task.payload?.threadId === "string" ? task.payload.threadId.trim() : "";
      const threadUrl =
        rawThreadUrl ||
        (/^https?:\/\//i.test(rawThreadId)
          ? rawThreadId
          : rawThreadId
            ? `https://www.facebook.com/messages/t/${encodeURIComponent(rawThreadId)}`
            : "");
      const listingUrl =
        typeof task.payload?.listingUrl === "string" && /^https?:\/\//i.test(task.payload.listingUrl.trim())
          ? task.payload.listingUrl.trim()
          : typeof task.payload?.url === "string" && /^https?:\/\//i.test(task.payload.url.trim())
            ? task.payload.url.trim()
            : "";
      const itemTitle =
        typeof task.payload?.itemTitle === "string"
          ? task.payload.itemTitle.trim()
          : typeof task.payload?.title === "string"
            ? task.payload.title.trim()
            : "";
      const buyerHandle =
        typeof task.payload?.buyerHandle === "string" ? task.payload.buyerHandle.trim() : "";

      const sellingUrl = "https://www.facebook.com/marketplace/you/selling";
      const startUrl = threadUrl || sellingUrl;

      const prompt = [
        "Mark this Facebook Marketplace listing as Pending using visual pixel clicks.",
        itemTitle ? `Item title: "${itemTitle}"` : null,
        buyerHandle ? `Buyer: "${buyerHandle}"` : null,
        listingUrl ? `Listing URL: ${listingUrl}` : null,
        threadUrl
          ? `Preferred path (Messenger thread ${threadUrl}): look at the Marketplace listing bar in the chat header (or right-hand chat details / '...' menu) for the "Mark as pending" button, click "Mark as pending", and confirm any confirmation modal. If this Messenger thread does not display a "Mark as pending" button, navigate to ${sellingUrl}, find the matching listing by title, click its "Mark as pending" button or "..." menu -> "Mark as pending", and confirm any prompt.`
          : `On Facebook Marketplace Your Listings (${sellingUrl}), scroll if needed to find the matching listing by title, click its "Mark as pending" button or "..." menu -> "Mark as pending", and confirm any confirmation prompt.`,
        'If the listing or chat header ALREADY shows "Pending" or "Mark as available" (meaning it is already pending), do NOT toggle it back to available — reply immediately: DONE: already pending.',
        'Do NOT click "Mark as sold" or "Delete listing" — ONLY mark the listing as pending.',
        "If redirected to a sign-in screen, sign in once using {{VAULT_USERNAME}} and {{VAULT_PASSWORD}} (and {{VAULT_TOTP}} if asked for an authenticator code), then mark the listing as pending.",
        "STRICT COMPLIANCE RULE: NEVER attempt to solve, click through, or bypass any CAPTCHA, Cloudflare Turnstile, or anti-bot challenge. If CAPTCHA, SMS/email 2FA, or missing listing blocks you, STOP IMMEDIATELY and reply: BLOCKED: <exact reason>.",
        'Once the listing is marked pending (button updates to "Mark as available" or status shows "Pending"), reply: DONE: marked pending.',
      ]
        .filter(Boolean)
        .join("\n");

      const { signal, currentUrl } = await runPixelLoop(page, {
        startUrl,
        prompt,
        channel: "facebook",
        allowVaultSignIn: true,
        allowAutoPublish: true,
        allowAutoDelist: false,
        maxSteps: Math.min(30, MAX_STEPS),
      });

      if (signal.kind === "done") {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: true,
            status: "done",
            result: {
              pending: true,
              url: currentUrl || startUrl,
              summary: signal.summary || "Marked pending.",
            },
          }),
        });
      } else {
        await page.bringToFront().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            status:
              signal.kind === "blocked" || signal.kind === "ready_for_review"
                ? "needs_seller"
                : "failed",
            error:
              signal.reason ||
              signal.summary ||
              "Could not mark Facebook Marketplace listing as pending.",
          }),
        });
      }
      return;
    }

    if (task.kind === "sign_in" && task.channel) {
      const loginUrl = LOGIN_URL[task.channel];
      if (!loginUrl) {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: false, status: "failed", error: `Unknown login URL for ${task.channel}` }),
        });
        return;
      }

      const mode = typeof task.payload?.mode === "string" ? task.payload.mode : "password";

      // Mode 1: Interactive Google / Apple SSO — ALWAYS pre-load the requested
      // marketplace's login page in front (unless already signed in on a clean
      // non-auth tab, in which case we still verify cleanly) and start the
      // non-blocking auto-detect watcher so the modal advances automatically
      // once the human finishes signing in.
      if (mode === "open_login") {
        await handleOpenLoginTask(context, task, page);
        return;
      }

      // Mode 2: Verify an interactive Google / Apple browser session without entering
      // any credentials. Prefers the newest non-login tab for this channel (never a
      // stale leftover "Check your inbox" / signup tab), or falls back to the
      // channel's authenticated closet/home URL using shared browser cookies.
      if (mode === "verify_session") {
        cancelLoginWatch();
        const matchingTabs = findMatchingChannelTabs(context, page, task.channel);
        const nonAuthTab =
          matchingTabs.find((p) => !isAuthLikeUrl(p.url()) && !isInboxWatcherUrl(p.url())) ||
          matchingTabs.find((p) => !isAuthLikeUrl(p.url()));
        let targetPage = page;

        if (nonAuthTab) {
          await page.close().catch(() => {});
          targetPage = nonAuthTab;
          await targetPage.bringToFront().catch(() => {});
        } else {
          // No non-auth tab open — navigate fresh tab to the channel's guaranteed
          // non-404 home/dashboard URL so persistent cookies show the signed-in UI.
          const verifyStartUrl = VERIFY_URL[task.channel] || CLOSET_URL[task.channel] || loginUrl;
          await targetPage.goto(verifyStartUrl, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
          await sleep(2_000);
          await targetPage.bringToFront().catch(() => {});
        }

        const { signedIn, text } = await checkSignedInVisual(targetPage, task.channel);

        if (signedIn) {
          // Clean up stale auth/signup/check-inbox tabs for this channel so they don't pile up.
          for (const stale of matchingTabs) {
            if (stale !== targetPage && isAuthLikeUrl(stale.url())) {
              await stale.close().catch(() => {});
            }
          }
          await api(`/api/ext/tasks/${task.id}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ok: true,
              status: "done",
              result: { signedIn: true, authMethod: "browser_session", url: targetPage.url() },
            }),
          });
          notifyWatcherAuthUpdated(task.channel);
        } else {
          if (targetPage === page) {
            await page.close().catch(() => {});
          }
          await api(`/api/ext/tasks/${task.id}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ok: false,
              status: "needs_seller",
              error:
                text.replace(/^NOT_SIGNED_IN\s*/i, "").trim().slice(0, 220) ||
                `Still on ${task.channel} sign-in screen — finish signing in with Google or Apple in your cloud browser, then tap Verify.`,
            }),
          });
        }
        return;
      }

      const verificationCode =
        typeof task.payload?.verificationCode === "string"
          ? task.payload.verificationCode.trim()
          : "";
      const resume2fa = Boolean(task.payload?.resume2fa && verificationCode);

      // When resuming a 2FA challenge, reuse the already-open marketplace tab so
      // the verification session stays intact instead of restarting login.
      let targetPage = page;
      let skipNavigate = false;
      if (resume2fa) {
        const existingTab = context
          .pages()
          .find((p) => p !== page && isAllowedVaultOrigin(p.url(), task.channel));
        if (existingTab) {
          await page.close().catch(() => {});
          targetPage = existingTab;
          skipNavigate = true;
        }
      }

      const prompt = [
        resume2fa
          ? `Finish signing in to ${task.channel} by entering the verification code "${verificationCode}" into the 2FA/verification code input, clicking Verify/Continue, and confirming the account is signed in.`
          : `Sign in to ${task.channel} once so this browser keeps the logged-in session.`,
        "If already signed in (profile, feed, or dashboard visible), reply immediately: DONE: already signed in.",
        "Type {{VAULT_USERNAME}} into the email/username field and {{VAULT_PASSWORD}} into the password field (the worker fills them securely from Flock's Vault). If prompted for an authenticator app code, type {{VAULT_TOTP}}.",
        verificationCode && !resume2fa
          ? `If prompted for an SMS/email verification code, enter: ${verificationCode}`
          : "If the site sends a one-time SMS or email verification code (and no authenticator code applies), STOP immediately and reply: BLOCKED: 2FA verification code required.",
        "If CAPTCHA or wrong password blocks login, stop and reply: BLOCKED: <exact reason>.",
        "Once signed in and on the authenticated home/profile/selling screen, reply: DONE: signed in.",
      ].join("\n");

      const { signal } = await runPixelLoop(targetPage, {
        startUrl: loginUrl,
        prompt,
        channel: task.channel,
        allowVaultSignIn: true,
        skipNavigate,
      });

      if (signal.kind === "done") {
        await targetPage.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: true, status: "done", result: { signedIn: true } }),
        });
        notifyWatcherAuthUpdated(task.channel);
      } else {
        // Keep tab open when 2FA/checkpoint needs human input or a texted code.
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            status: signal.kind === "blocked" ? "needs_seller" : "failed",
            error: signal.reason || signal.summary || "Could not finish sign-in.",
          }),
        });
      }
      return;
    }

    if (task.kind === "create_account" && task.channel) {
      const signupUrl = SIGNUP_URL[task.channel];
      if (!signupUrl) {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: false, status: "failed", error: `Unknown signup URL for ${task.channel}` }),
        });
        return;
      }

      const displayName =
        typeof task.payload?.displayName === "string" ? task.payload.displayName.trim() : "";
      const handle = typeof task.payload?.handle === "string" ? task.payload.handle.trim() : "";
      const shipFromZip =
        typeof task.payload?.shipFromZip === "string" ? task.payload.shipFromZip.trim() : "";

      const prompt = [
        `Create a new seller account on ${task.channel} visually using only pixel actions.`,
        "If already signed in on an authenticated home, profile, or selling screen (not a login or signup form), reply immediately: DONE: account created.",
        "If a sign-up / registration choice screen appears (e.g. 'Sign up with email'), choose email sign-up.",
        displayName
          ? `Display name / Full name: ${displayName} (if the form asks for First Name and Last Name separately, split it cleanly).`
          : null,
        handle ? `Username / Handle (if requested): ${handle}` : null,
        "Email address: type {{VAULT_USERNAME}} (the worker blind-fills the seller's managed alias email strictly on this marketplace's own domain).",
        "Password: type {{VAULT_PASSWORD}} (the worker blind-fills the seller's encrypted Vault password strictly on this marketplace's own domain).",
        shipFromZip ? `Zip / Postal code (only if asked): ${shipFromZip}` : null,
        "After filling the registration fields, click Sign Up / Create Account / Continue.",
        "STRICT COMPLIANCE RULE: NEVER attempt to solve, click through, wait out, or bypass any CAPTCHA, reCAPTCHA, hCaptcha, Cloudflare Turnstile, puzzle/slider, 'verify you are human', or anti-bot challenge. If ANY such challenge appears, STOP IMMEDIATELY and reply: BLOCKED: CAPTCHA or human verification required",
        "If a phone number or SMS verification code step appears, STOP IMMEDIATELY and reply: BLOCKED: phone verification code required",
        "If an email verification code or confirmation step appears, STOP IMMEDIATELY and reply: BLOCKED: email verification code required",
        "If a bank account, payout, SSN/tax, ID check, payment card, or required seller legal consent screen appears, STOP IMMEDIATELY and reply: BLOCKED: <exact reason>",
        "Once registration completes and lands on the authenticated home, profile, or selling screen, reply: DONE: account created",
      ]
        .filter(Boolean)
        .join("\n");

      const { signal, currentUrl } = await runPixelLoop(page, {
        startUrl: signupUrl,
        prompt,
        channel: task.channel,
        allowVaultSignIn: true,
      });

      if (signal.kind === "done") {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: true,
            status: "done",
            result: { accountCreated: true, channel: task.channel, url: currentUrl },
          }),
        });
        notifyWatcherAuthUpdated(task.channel);
      } else {
        // Keep the signup/verification tab open and in front so the seller can
        // tap 1-click /api/nodes/launch to complete CAPTCHA/phone/email steps.
        await page.bringToFront().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            status:
              signal.kind === "blocked" || signal.kind === "ready_for_review"
                ? "needs_seller"
                : "failed",
            error:
              signal.reason ||
              signal.summary ||
              `Open your cloud browser to finish creating your ${task.channel} account.`,
          }),
        });
      }
      return;
    }

    if (task.kind === "refresh_listing" && task.channel) {
      const listingUrl =
        typeof task.payload?.url === "string" && /^https?:\/\//i.test(task.payload.url.trim())
          ? task.payload.url.trim()
          : "";
      const title = typeof task.payload?.title === "string" ? task.payload.title.trim() : "";
      const externalId =
        typeof task.payload?.externalId === "string" ? task.payload.externalId.trim() : "";
      const price = Number(task.payload?.price);
      const priceDropFrom = Number(task.payload?.priceDropFrom);
      const isPriceChange =
        Number.isFinite(price) &&
        price > 0 &&
        (Boolean(task.payload?.reprice) ||
          (Number.isFinite(priceDropFrom) && price !== priceDropFrom));

      // On eBay, Seller Hub Active Listings has direct Edit / inline Buy It Now price editing
      // whereas public /itm/ pages often hide or redirect seller controls.
      // On Vinted, opening /items/<id>/edit directly skips the public "Similar items" feed.
      const vintedItemId =
        task.channel === "vinted"
          ? (externalId.match(/^(\d{6,20})$/)?.[1] ||
              listingUrl.match(/\/items\/(\d{6,20})(?:[-/]|$)/)?.[1] ||
              "")
          : "";
      const startUrl =
        isPriceChange && task.channel === "ebay"
          ? "https://www.ebay.com/sh/lst/active"
          : isPriceChange && task.channel === "vinted" && vintedItemId
            ? `https://www.vinted.com/items/${vintedItemId}/edit`
            : isPriceChange && task.channel === "facebook" && !listingUrl
              ? "https://www.facebook.com/marketplace/you/selling"
              : isPriceChange && task.channel === "depop" && !listingUrl
                ? "https://www.depop.com/sellinghub/selling/"
                : listingUrl || CLOSET_URL[task.channel];

      if (!startUrl) {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: false, status: "failed", error: `Unknown refresh URL for ${task.channel}` }),
        });
        return;
      }

      const directionVerb =
        Number.isFinite(priceDropFrom) && priceDropFrom > 0 && price > priceDropFrom
          ? "Raise"
          : Number.isFinite(priceDropFrom) && priceDropFrom > 0 && price < priceDropFrom
            ? "Lower"
            : "Update";

      const prompt = isPriceChange
        ? [
            `${directionVerb} the asking price on this active listing on ${task.channel} to $${price} using visual pixel clicks.`,
            listingUrl && task.channel !== "ebay"
              ? `Listing URL: ${listingUrl}`
              : `Starting from your seller active listings (${startUrl}), locate this active listing first.`,
            title ? `Listing title: ${title}` : null,
            externalId ? `Listing ID: ${externalId}` : null,
            Number.isFinite(priceDropFrom) && priceDropFrom > 0 ? `Previous price: $${priceDropFrom}` : null,
            `New target price: $${price}`,
            "Steps: open the listing's Edit / Revise form (on eBay Seller Hub click Edit or the inline Buy It Now price cell for the matching row -> update Buy It Now price to $" +
              price +
              " -> Save/Revise; on Facebook Marketplace click '...' or Edit listing -> update Price -> Update; on Depop Selling Hub open the matching item -> Edit -> update Price -> Save; on Vinted you are ALREADY on the direct /edit page scrolled to the Pricing section, so do NOT scroll up to the photos: simply replace the Price input with " +
              price +
              ", scroll down to the Save button, and click Save; on Poshmark/Mercari/Grailed click Edit -> update Price -> Save).",
            "If the listing is ALREADY priced at $" + price + ", reply immediately: DONE: price updated to $" + price,
            "Do NOT delete the listing or remove photos - only change the price to $" + price + " and save.",
            "If redirected to a sign-in screen, sign in once using {{VAULT_USERNAME}} and {{VAULT_PASSWORD}} (and {{VAULT_TOTP}} if asked for an authenticator code), then finish updating the price.",
            "STRICT COMPLIANCE RULE: NEVER attempt to solve, click through, or bypass any CAPTCHA, Cloudflare Turnstile, or anti-bot challenge. If CAPTCHA, SMS/email 2FA, or a sold/missing listing blocks you, STOP IMMEDIATELY and reply: BLOCKED: <exact reason>.",
            `Once the new price ($${price}) is saved and confirmed on screen, reply: DONE: price updated to $${price}`,
          ]
            .filter(Boolean)
            .join("\n")
        : [
            `Refresh or bump this active listing on ${task.channel} so it moves back to the top of search feeds, WITHOUT changing its price or photos.`,
            listingUrl ? `Listing URL: ${listingUrl}` : `Starting from your seller closet (${startUrl}), locate this active listing first.`,
            title ? `Listing title: ${title}` : null,
            Number.isFinite(price) && price > 0 ? `Current price (keep unchanged): $${price}` : null,
            "How to refresh by marketplace: on Poshmark, use Copy Listing/Replace ONLY if the listing is 60+ days old (under 60 days, use Share to Followers so 'Just In' isn't wasted); on Depop, edit+save bump is deprecated so use Copy/Relist if available (or Edit -> Save if no relist button exists) without changing price or photos; on Grailed, click free Bump ONLY if available without a forced price drop (free bumps are 7-day-gated for the first 30 days — if Bump requires a price drop, do NOT drop the price, reply BLOCKED: Grailed bump requires price drop); on Mercari, Edit -> Update without lowering price (never click Promote if it forces a price drop); on eBay / Facebook / Vinted / Vestiaire, Edit -> Save / Renew / Relist.",
            "NEVER lower the price or remove/alter photos.",
            "If redirected to a sign-in screen, sign in once using {{VAULT_USERNAME}} and {{VAULT_PASSWORD}} (and {{VAULT_TOTP}} if asked for an authenticator code), then refresh the listing.",
            "STRICT COMPLIANCE RULE: NEVER attempt to solve, click through, or bypass any CAPTCHA, Cloudflare Turnstile, or anti-bot challenge. If CAPTCHA, SMS/email 2FA, sold/missing listing, or forced price drop blocks you, STOP IMMEDIATELY and reply: BLOCKED: <exact reason>.",
            "Once the refresh/bump/save succeeds and is confirmed on screen, reply: DONE: listing refreshed",
          ]
            .filter(Boolean)
            .join("\n");

      const { signal, currentUrl } = await runPixelLoop(page, {
        startUrl,
        prompt,
        channel: task.channel,
        allowVaultSignIn: true,
        allowAutoPublish: true,
        detectEditSave: isPriceChange && task.channel === "vinted" && Boolean(vintedItemId),
        initialScrollY: isPriceChange && task.channel === "vinted" && vintedItemId ? 1200 : 0,
      });

      if (signal.kind === "done") {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: true,
            status: "done",
            result: { refreshed: true, url: currentUrl || startUrl },
          }),
        });
      } else {
        await page.bringToFront().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            status: "needs_seller",
            error: signal.reason || signal.summary || `Could not refresh listing on ${task.channel}.`,
          }),
        });
      }
      return;
    }

    if (task.kind === "share_closet" && task.channel) {
      const closetUrl = CLOSET_URL[task.channel];
      if (!closetUrl) {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: false, status: "failed", error: `Unknown closet URL for ${task.channel}` }),
        });
        return;
      }

      const maxListings = Math.max(
        1,
        Math.min(25, Number(task.payload?.maxItems ?? task.payload?.maxListings) || 10)
      );
      const promoteRequested = task.payload?.promote === true;

      const prompt = [
        `Share or bump up to ${maxListings} active listings in the seller's closet on ${task.channel}, using natural human pacing (wait 1–2 seconds between listings; do not spam clicks).`,
        "If redirected to home or a dashboard instead of active listings, click Profile / Closet / Active Listings first.",
        "How to share/bump by marketplace: on Poshmark, click Share -> To My Followers on each active unsold listing; on Depop, open active listings and use Repost/Relist or Edit -> Save/Update without changing price or photos; on Grailed, click free Bump on eligible listings (within 30d / 7d window — skip any listing where Bump requires a forced price drop); on Mercari, " +
          (promoteRequested
            ? "click Promote on eligible listings as requested, or Edit -> Update."
            : "Edit -> Update active listings without lowering prices (do NOT click Promote if it forces a price drop)."),
        "NEVER delete listings, change prices unexpectedly, or touch sold listings.",
        "If redirected to a sign-in screen, sign in once using {{VAULT_USERNAME}} and {{VAULT_PASSWORD}} (and {{VAULT_TOTP}} if asked for an authenticator code), then continue sharing.",
        "STRICT COMPLIANCE RULE: NEVER attempt to solve, click through, or bypass any CAPTCHA, Cloudflare Turnstile, or anti-bot challenge. If CAPTCHA, SMS/email 2FA, or a rate-limit block appears, STOP IMMEDIATELY and reply: BLOCKED: <exact reason>.",
        `Once up to ${maxListings} active listings (or all available active listings if fewer) have been shared/bumped, reply: DONE: shared closet`,
      ].join("\n");

      const { signal } = await runPixelLoop(page, {
        startUrl: closetUrl,
        prompt,
        channel: task.channel,
        allowVaultSignIn: true,
        allowAutoPublish: true,
        maxSteps: Math.min(60, Math.max(MAX_STEPS, 45)),
      });

      if (signal.kind === "done") {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: true,
            status: "done",
            result: { shared: true, channel: task.channel },
          }),
        });
      } else {
        await page.bringToFront().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            status: "needs_seller",
            error: signal.reason || signal.summary || `Could not finish sharing closet on ${task.channel}.`,
          }),
        });
      }
      return;
    }

    if (task.kind === "send_offers" && task.channel) {
      const offerPrice = Number(task.payload?.offerPrice);
      if (!Number.isFinite(offerPrice) || offerPrice <= 0) {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: false, status: "failed", error: "Missing valid floor-safe offerPrice." }),
        });
        return;
      }

      const listingUrl =
        typeof task.payload?.url === "string" && /^https?:\/\//i.test(task.payload.url.trim())
          ? task.payload.url.trim()
          : "";
      const startUrl = listingUrl || OFFERS_URL[task.channel];
      if (!startUrl) {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: false, status: "failed", error: `Unknown offers URL for ${task.channel}` }),
        });
        return;
      }

      const formattedOfferPrice = Number.isInteger(offerPrice)
        ? String(offerPrice)
        : offerPrice.toFixed(2);
      const shippingDiscount = task.payload?.shippingDiscount === true;
      const title = typeof task.payload?.title === "string" ? task.payload.title.trim() : "";

      const prompt = [
        `Send an Offer to Likers / Watchers on ${task.channel} for this listing.`,
        listingUrl ? `Listing URL: ${listingUrl}` : `Find the eligible listing in your seller dashboard (${startUrl}).`,
        title ? `Listing title: ${title}` : null,
        `STRICT FLOOR-SAFETY RULE: The offer price MUST be EXACTLY $${formattedOfferPrice}. NEVER enter, select, or submit any price lower than $${formattedOfferPrice}! Double-check the entered amount before clicking Send (especially on Depop where offers last 14 days and cannot be cancelled).`,
        `If the marketplace requires a steeper discount that would push the offer below $${formattedOfferPrice}, DO NOT submit — STOP IMMEDIATELY and reply: BLOCKED: marketplace minimum discount would drop below floor price $${formattedOfferPrice}.`,
        shippingDiscount
          ? "Shipping discount: include the standard discounted shipping option if the marketplace prompts for shipping discount."
          : "Shipping discount: DO NOT add a shipping discount — on Poshmark (where shipping discount is optional) and all other marketplaces, explicitly choose 'No shipping discount' / leave shipping discount OFF so margin is protected. If the marketplace strictly refuses submission without a mandatory shipping discount, STOP and reply: BLOCKED: shipping discount required by marketplace.",
        "If there are no eligible likers/watchers or the Send Offer control is unavailable/disabled, STOP and reply: BLOCKED: no eligible likers or watchers available.",
        "If redirected to a sign-in screen, sign in once using {{VAULT_USERNAME}} and {{VAULT_PASSWORD}} (and {{VAULT_TOTP}} if asked for an authenticator code), then send the offer.",
        "STRICT COMPLIANCE RULE: NEVER attempt to solve, click through, or bypass any CAPTCHA, Cloudflare Turnstile, or anti-bot challenge. If CAPTCHA or SMS/email 2FA appears, STOP IMMEDIATELY and reply: BLOCKED: <exact reason>.",
        `Once the offer at $${formattedOfferPrice} is submitted and confirmed on screen, reply: DONE: offer sent at $${formattedOfferPrice}`,
      ]
        .filter(Boolean)
        .join("\n");

      const { signal } = await runPixelLoop(page, {
        startUrl,
        prompt,
        channel: task.channel,
        allowVaultSignIn: true,
        allowAutoPublish: true,
      });

      if (signal.kind === "done") {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: true,
            status: "done",
            result: { offerSent: true, offerPrice: task.payload.offerPrice },
          }),
        });
      } else {
        await page.bringToFront().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            status: "needs_seller",
            error: signal.reason || signal.summary || `Could not send offer on ${task.channel}.`,
          }),
        });
      }
      return;
    }

    if (task.kind === "import_closet" && task.channel) {
      const payloadUrl =
        typeof task.payload?.url === "string" && /^https?:\/\//i.test(task.payload.url.trim())
          ? task.payload.url.trim()
          : "";
      const startUrl = payloadUrl || CLOSET_URL[task.channel];
      if (!startUrl) {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            status: "failed",
            error: `Unknown active listings URL for ${task.channel}`,
          }),
        });
        return;
      }

      const handle = typeof task.payload?.handle === "string" ? task.payload.handle.trim() : "";
      const channelImportHint =
        task.channel === "facebook"
          ? "On Facebook Marketplace (facebook.com/marketplace/you/selling), read every active/available listing under Your Listings (scroll down to load all). Skip Drafts and Deleted listings; include active listings with their exact title, numeric price, status='active', posted_at (the 'Listed on MM/DD' or 'Listed X ago' date shown under the item), and listing URL if visible."
          : task.channel === "ebay"
            ? "On eBay Seller Hub Active Listings (ebay.com/sh/lst/active), read every active listing row — capture the exact listing title, Buy It Now price, item ID (12-digit eBay item number -> external_id and url https://www.ebay.com/itm/<itemId>), posted_at (the listing Start date if shown, e.g. 'Nov 12, 2026'), and status='active'."
            : task.channel === "vinted"
              ? "On Vinted (vinted.com), click your profile avatar in the top-right corner and select 'Profile' (your Wardrobe) to see all your active listings. Scroll down to read every active item's exact title, price, posted_at if visible, and URL if visible."
              : task.channel === "poshmark"
                ? "On Poshmark, click your profile avatar in the top-right corner and select 'My Closet' to view your active unsold listings. Scroll down to read every active listing's exact title, price, and posted_at if visible."
                : `Read every active listing shown on your ${task.channel} selling/closet page, capturing the exact title, price, listing URL/external_id if visible, photo_url if visible, posted_at (original listing date or relative age like '3 days ago' if visible), and status='active'.`;

      const prompt = [
        `Read the seller's active listings on ${task.channel} from this shop/selling page (${startUrl}).`,
        handle ? `Seller handle: ${handle}` : null,
        "STRICT READ-ONLY RULE: NEVER edit, delete, relist, bump, share, mark sold, change prices, or mutate any listing. Only view and scroll.",
        channelImportHint,
        "If redirected to home or a dashboard instead of active listings, navigate to your Profile / Closet / Active Listings / Your Listings view first.",
        "Scroll down up to 6 times if needed to collect all active listings (up to 50 listings).",
        "If redirected to a sign-in screen, sign in once using {{VAULT_USERNAME}} and {{VAULT_PASSWORD}} (and {{VAULT_TOTP}} if asked for an authenticator code), then navigate to the active listings page and read them.",
        "STRICT COMPLIANCE RULE: NEVER attempt to solve, click through, or bypass any CAPTCHA, Cloudflare Turnstile, or anti-bot challenge. If CAPTCHA, SMS/email 2FA, or missing Vault login blocks you, STOP IMMEDIATELY and reply: BLOCKED: <exact reason>.",
        'Finish by replying strictly with: DONE: {"listings":[{"external_id":"optional-id","url":"https://...","title":"Exact listing title","price":45,"photo_url":"https://...","posted_at":"2026-10-10 or Listed on 10/10 or null","status":"active"}]}',
        'Set any unknown field (such as url, external_id, photo_url, or posted_at if not visibly displayed) to null — NEVER invent URLs, dates, titles, or prices. If the shop has no active listings, reply strictly with: DONE: {"listings":[]}',
      ]
        .filter(Boolean)
        .join("\n");

      const { signal, rawText, currentUrl } = await runPixelLoop(page, {
        startUrl,
        prompt,
        channel: task.channel,
        allowVaultSignIn: true,
        maxSteps: Math.min(60, Math.max(MAX_STEPS, 40)),
      });

      if (signal.kind === "done") {
        const parsed = parseJsonPayload(signal.summary || rawText, { listings: [] });
        const listings = Array.isArray(parsed.listings) ? parsed.listings : [];

        // Best-effort real-Chrome cover-photo + original posted_at capture for listings with a URL
        // (uses real Chrome TLS + cookies + US residential IP via passive network
        // response listening — zero DOM scripts, and never blocked by datacenter 403s).
        for (const item of listings.slice(0, 10)) {
          if (!item || typeof item !== "object") continue;
          if (item.photo_data_url && item.posted_at) continue;
          if (typeof item.url !== "string" || !/^https?:\/\//i.test(item.url)) continue;
          try {
            let bestBuf = null;
            let bestCt = "image/jpeg";
            let bestUrl = null;
            let ogUrl = null;
            let capturedPostedAt = null;
            const onRes = async (res) => {
              try {
                if (res.status() !== 200) return;
                const u = res.url();
                const ct = (res.headers()["content-type"] || "").split(";")[0].trim().toLowerCase();
                if ((ct.includes("html") || ct.includes("json")) && u.includes(new URL(item.url).hostname)) {
                  const body = (await res.text().catch(() => "")).slice(0, 350_000);
                  if (!ogUrl && ct.includes("html")) {
                    const og =
                      body.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
                      body.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
                    if (og?.[1] && /^https?:\/\//i.test(og[1])) {
                      ogUrl = og[1].replace(/&amp;/g, "&");
                    }
                  }
                  if (!capturedPostedAt && !item.posted_at) {
                    const isVinted = /(^|\.)vinted\./i.test(new URL(item.url).hostname);
                    const dm = isVinted
                      ? body.match(/\bUploaded\s+(\d+\s+(?:hours?|days?|weeks?|months?)\s+ago)\b/i)
                      : body.match(/"(?:dateCreated|startTime|listingStartDate|pubDate|pub_date)"\s*:\s*"([^"]{8,40})"/i) ||
                        (task.channel === "depop"
                          ? body.match(/"created_at"\s*:\s*"(20\d{2}-\d{2}-\d{2}T[^"]{5,30})"/i)
                          : null);
                    if (dm?.[1]) capturedPostedAt = dm[1];
                  }
                }
                if (
                  !item.photo_data_url &&
                  ct.startsWith("image/") &&
                  /(?:ebayimg\.com\/images\/g\/|vinted\.net\/t\/|depop\.com|fbcdn\.net|cloudfront\.net|mercdn\.net|grailed\.com)/i.test(
                    u
                  )
                ) {
                  const buf = await res.body().catch(() => null);
                  if (buf && buf.byteLength >= 12_000 && buf.byteLength <= 350_000) {
                    if (!bestBuf || buf.byteLength > bestBuf.byteLength) {
                      bestBuf = buf;
                      bestCt = ct;
                      bestUrl = u;
                    }
                  }
                }
              } catch {
                // ignore response read errors
              }
            };
            page.on("response", onRes);
            await page.goto(item.url, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
            await page.waitForTimeout(2_000);
            page.off("response", onRes);
            if (ogUrl && !item.photo_url) item.photo_url = ogUrl;
            if (capturedPostedAt && !item.posted_at) item.posted_at = capturedPostedAt;
            if (bestBuf) {
              if (!item.photo_url && bestUrl) item.photo_url = bestUrl;
              item.photo_data_url = `data:${bestCt};base64,${bestBuf.toString("base64")}`;
            }
          } catch {
            // Best-effort only; never fail the closet import.
          }
        }

        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: true,
            status: "done",
            result: { listings, url: currentUrl || startUrl },
          }),
        });
      } else {
        await page.bringToFront().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            status: signal.kind === "blocked" ? "needs_seller" : "failed",
            error:
              signal.reason ||
              signal.summary ||
              `Could not read ${task.channel} active listings.`,
          }),
        });
      }
      return;
    }

    if (task.kind === "sync_inbox" && task.channel) {
      const payloadUrl =
        typeof task.payload?.url === "string" && /^https?:\/\//i.test(task.payload.url.trim())
          ? task.payload.url.trim()
          : "";
      const startUrl = payloadUrl || INBOX_URL[task.channel];
      if (!startUrl) {
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            status: "failed",
            error: `Unknown inbox URL for ${task.channel}`,
          }),
        });
        return;
      }

      // Fast, 100%-accurate passive JSON capture for Vinted inbox (0 Gemini calls,
      // catches EVERY unread buyer chat/offer regardless of age in ~3 seconds).
      if (task.channel === "vinted") {
        let vintedInboxJson = null;
        const onVintedResp = async (res) => {
          try {
            if (res.status() === 200 && res.url().includes("messaging/main/inbox")) {
              const json = await res.json().catch(() => null);
              if (json && Array.isArray(json.conversations)) {
                vintedInboxJson = json;
              }
            }
          } catch {
            // ignore response read errors
          }
        };
        page.on("response", onVintedResp);
        try {
          await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
          for (let waitMs = 0; waitMs < 6_000 && !vintedInboxJson; waitMs += 250) {
            await sleep(250);
          }
        } finally {
          page.off("response", onVintedResp);
        }

        const landedUrl = page.url();
        if (vintedInboxJson && !isAuthLikeUrl(landedUrl)) {
          const messages = extractVintedUnreadInquiries(vintedInboxJson);
          console.log(
            `[pixel-worker] sync_inbox vinted passive API: ${messages.length} unread buyer inquiries (total threads=${vintedInboxJson.conversations.length})`
          );
          await page.close().catch(() => {});
          await api(`/api/ext/tasks/${task.id}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ok: true,
              status: "done",
              result: { messages, url: landedUrl || startUrl, source: "vinted_passive_api" },
            }),
          });
          notifyWatcherChannelSynced("vinted");
          return;
        }
      }

      if (!USE_COMPUTER_USE_INBOX) {
        const pagesToRead =
          task.channel === "depop"
            ? [
                { label: "messages", url: "https://www.depop.com/messages/" },
                { label: "offers", url: "https://www.depop.com/sellinghub/offers/" },
              ]
            : task.channel === "poshmark"
              ? [
                  { label: "offers", url: "https://poshmark.com/news/offer" },
                  { label: "comments", url: "https://poshmark.com/news/comment" },
                ]
              : [{ label: "inbox", url: startUrl }];

        const sections = [];
        let landedUrl = startUrl;
        for (const target of pagesToRead) {
          await page.goto(target.url, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
          await sleep(2_000);
          landedUrl = page.url();
          if (isAuthLikeUrl(landedUrl)) {
            const openTabs = context.pages().filter((p) => !p.isClosed());
            if (!page.isClosed() && openTabs.length > 1) {
              await page.close().catch(() => {});
            }
            await api(`/api/ext/tasks/${task.id}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                ok: false,
                status: "needs_seller",
                error: `${task.channel} session expired (redirected to login). Re-sign in on /vault.`,
              }),
            });
            return;
          }

          if (task.channel === "facebook") {
            const mpBtn = page.getByText(/^Marketplace$/i).first();
            if (await mpBtn.isVisible({ timeout: 1_500 }).catch(() => false)) {
              await mpBtn.click({ timeout: 2_000 }).catch(() => {});
              await sleep(1_500);
            }
          } else if (task.channel === "ebay") {
            const fromMembers = page.getByText(/From members/i).first();
            if (await fromMembers.isVisible({ timeout: 1_500 }).catch(() => false)) {
              await fromMembers.click({ timeout: 2_000 }).catch(() => {});
              await sleep(1_500);
            }
          }

          const bodyText = (
            await page.locator("body").innerText({ timeout: 4_000 }).catch(() => "")
          )
            .replace(/\s+\n/g, "\n")
            .replace(/\n{3,}/g, "\n\n")
            .trim()
            .slice(0, 12_000);

          const links = await page
            .locator("a[href]")
            .evaluateAll((els) =>
              els
                .map((el) => ({
                  text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 100),
                  href: el.href || "",
                }))
                .filter((x) => x.href && /^https?:\/\//i.test(x.href) && x.text.length > 1)
                .slice(0, 40)
            )
            .catch(() => []);

          sections.push(
            `=== ${target.label.toUpperCase()} (${page.url()}) ===\n${bodyText}\n\nLINKS:\n${links
              .map((l) => `- ${l.text} -> ${l.href}`)
              .join("\n")}`
          );
        }

        const combinedText = sections.join("\n\n").slice(0, 20_000);
        const flashPrompt = [
          `Extract ONLY genuine unanswered incoming buyer messages and open buyer offers from this ${task.channel} inbox text dump.`,
          "SKIP automated system notices, promotions, likes/shares/follows, threads where the seller ('You:') spoke last, and threads where the buyer left.",
          "Never invent messages. If there are zero unanswered buyer messages or open offers, return {\"messages\":[]}.",
          'Return strict JSON only: {"messages":[{"external_id":null,"thread_id":"optional-thread","buyer_handle":"buyer123","body":"exact message text","kind":"offer|message","offer_amount":null,"item_title":"optional item title","product_url":"https://...","received_at":"ISO-8601 or null"}]}',
          "",
          combinedText,
        ].join("\n");

        const flashResp = await ai.models.generateContent({
          model: INBOX_READ_MODEL,
          contents: flashPrompt,
          config: { responseMimeType: "application/json" },
        });
        const flashText =
          typeof flashResp?.text === "string"
            ? flashResp.text
            : flashResp?.candidates?.[0]?.content?.parts?.map((p) => p?.text || "").join("") || "";
        const parsed = parseJsonPayload(flashText, { messages: [] });
        const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
        console.log(
          `[pixel-worker] sync_inbox ${task.channel} (${INBOX_READ_MODEL} text): ${messages.length} buyer messages`
        );
        const openTabs = context.pages().filter((p) => !p.isClosed());
        if (!page.isClosed() && openTabs.length > 1) {
          await page.close().catch(() => {});
        }
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: true,
            status: "done",
            result: { messages, url: landedUrl || startUrl, source: "playwright_flash" },
          }),
        });
        notifyWatcherChannelSynced(task.channel);
        return;
      }

      const channelInboxHint =
        task.channel === "ebay"
          ? "On eBay Messages, expand the left sidebar if collapsed and click 'From members' (under Inbox) so you only inspect real buyer messages — skip automated 'From eBay' listing confirmations and promos. Inspect EVERY unread buyer thread (regardless of age) plus the top 1–6 recent already-read buyer threads from the last 14 days where the buyer spoke last."
          : task.channel === "facebook"
            ? "On Facebook Messenger, ALWAYS click into the 'Marketplace' folder in the left sidebar first if visible so you inspect Marketplace buyer chats rather than personal chats. Inspect the top 8 Marketplace buyer threads and return EVERY thread where the BUYER sent the latest message (NOT starting with 'You:' and NOT a system notice like 'left the group'), including EVERY unread thread regardless of age and every unanswered buyer thread from the last 14 days. Click into any truncated message (questions or offers) to read the full buyer text, exact listing title, and thread URL."
            : task.channel === "depop"
              ? "On Depop, check BOTH Messages (depop.com/messages/ — skip Depop system/welcome messages) AND Selling Hub Offers (depop.com/sellinghub/offers/) for any open buyer offers or unanswered buyer messages (include ALL unread threads/offers regardless of age plus unanswered buyer threads from the last 14 days)."
              : task.channel === "poshmark"
                ? "On Poshmark News, inspect BOTH Offers (poshmark.com/news/offer) AND Comments (poshmark.com/news/comment), ignoring Likes, Shares, Follows, and system account notices. Return every open buyer offer or unanswered buyer comment."
                : "Inspect EVERY unread buyer thread or open buyer offer (regardless of age) plus the top 1–6 already-read threads from the last 14 days where the buyer spoke last, capturing the buyer handle, item title, exact latest message text, and any offer amount.";

      const prompt = [
        `Read unanswered incoming buyer messages and open buyer offers from the seller's inbox on ${task.channel} (${startUrl}).`,
        "STRICT READ-ONLY RULE: NEVER type or send any reply, NEVER accept, decline, or counter any offer, and NEVER delete or archive any thread. Only view and scroll.",
        channelInboxHint,
        "Include EVERY unread buyer message or open buyer offer REGARDLESS OF AGE, plus any already-read buyer thread from the last 14 days where the buyer's message is the LATEST message in the thread (unanswered by the seller). SKIP any thread where the seller ('You:') already sent the most recent message, skip threads where the buyer left the group, and skip automated marketplace system notices or marketing emails.",
        "Copy the buyer's exact message text verbatim and capture the exact listing title (and item/product URL if visible).",
        "If redirected to a sign-in screen, sign in once using {{VAULT_USERNAME}} and {{VAULT_PASSWORD}} (and {{VAULT_TOTP}} if asked for an authenticator code), then read the inbox.",
        "STRICT COMPLIANCE RULE: NEVER attempt to solve, click through, or bypass any CAPTCHA, Cloudflare Turnstile, or anti-bot challenge. If CAPTCHA, SMS/email 2FA, or missing Vault login blocks you, STOP IMMEDIATELY and reply: BLOCKED: <exact reason>.",
        'Finish by replying strictly with: DONE: {"messages":[{"external_id":null,"thread_id":"optional-thread","buyer_handle":"buyer123","body":"Hi, would you take $40?","kind":"offer","offer_amount":40,"item_title":"Vintage Jacket","product_url":"https://...","received_at":"2026-08-20T12:00:00Z"}]}',
        "Leave external_id as null unless the marketplace shows a unique per-message ID distinct from thread_id (NEVER put the conversation thread_id into external_id).",
        'Use kind="offer" with numeric offer_amount for buyer price offers (including text offers like "would you take $350?"), or kind="message" with offer_amount=null for regular buyer questions. Never invent messages; if there are genuinely zero unanswered buyer messages or open offers, reply strictly with: DONE: {"messages":[]}',
      ].join("\n");

      const { signal, rawText, currentUrl } = await runPixelLoop(page, {
        startUrl,
        prompt,
        channel: task.channel,
        allowVaultSignIn: true,
        maxSteps: Math.min(45, MAX_STEPS),
      });

      if (signal.kind === "done") {
        const parsed = parseJsonPayload(signal.summary || rawText, { messages: [] });
        const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
        await page.close().catch(() => {});
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: true,
            status: "done",
            result: { messages, url: currentUrl || startUrl },
          }),
        });
        notifyWatcherChannelSynced(task.channel);
      } else {
        if (signal.kind === "blocked") {
          await page.bringToFront().catch(() => {});
        } else if (!page.isClosed()) {
          const openTabs = context.pages().filter((p) => !p.isClosed());
          if (openTabs.length > 1) {
            await page.close().catch(() => {});
          }
        }
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: false,
            status: signal.kind === "blocked" ? "needs_seller" : "failed",
            error:
              signal.reason ||
              signal.summary ||
              `Could not read ${task.channel} inbox.`,
          }),
        });
      }
      return;
    }

    await page.close().catch(() => {});
    await api(`/api/ext/tasks/${task.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok: false, status: "failed", error: `Unsupported task kind: ${task.kind}` }),
    });
  } catch (err) {
    const billingErr = isGeminiBillingError(err);
    if (billingErr) {
      geminiBillingPausedUntil = Date.now() + GEMINI_BILLING_BACKOFF_MS;
    }
    const shouldCloseTab =
      page.url() === "about:blank" ||
      billingErr ||
      ["sync_inbox", "comps", "verify_session", "import_closet"].includes(task.kind);
    if (shouldCloseTab && !page.isClosed()) {
      const openTabs = context.pages().filter((p) => !p.isClosed());
      if (openTabs.length > 1) {
        await page.close().catch(() => {});
      }
    }
    await api(`/api/ext/tasks/${task.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok: false, status: "failed", error: err.message }),
    }).catch(() => {});
  }
}

async function isCdpReady() {
  try {
    const res = await fetch(`${CDP_URL.replace(/\/$/, "")}/json/version`, {
      signal: AbortSignal.timeout(3_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const FAST_SIGNIN_POLL_MS = Math.max(2000, Number(process.env.FLOCK_FAST_SIGNIN_POLL_MS || 3000));
const GEMINI_BILLING_BACKOFF_MS = 15 * 60 * 1000;
let activeMainPage = null;
let busy = false;
let wakeMainLoop = null;
let consecutivePollErrors = 0;
let geminiBillingPausedUntil = 0;

function isGeminiBillingError(err) {
  const msg = String(err?.message || err || "");
  return /\b402\b|payment_required|prepayment credits are depleted/i.test(msg);
}

function wakeMainPoll() {
  if (wakeMainLoop) {
    const fn = wakeMainLoop;
    wakeMainLoop = null;
    fn();
  }
}

function sleepMainPoll(ms) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (wakeMainLoop === done) wakeMainLoop = null;
      resolve();
    }, ms);
    wakeMainLoop = done;
  });
}

// ============================================================================
// Sub-Minute Multi-Platform Background Inbox Watcher
// (Facebook Marketplace + Vinted + eBay + Depop + Poshmark)
// Zero Gemini calls while idle; read-only Playwright title, passive network
// response listeners, and native locator unread counts only (zero DOM evals).
// ============================================================================
const FB_UNREAD_SELECTOR = [
  '[aria-label*="unread" i]:not([aria-label="Unread" i]):not([aria-label="Unread chats" i]):not([aria-label="Unread messages" i]):not([aria-label*="Mark as unread" i]):not([aria-label*="Filter" i]):not([aria-label*="notifications" i])',
  '[aria-label*="Mark as read" i]:not([aria-label*="Mark all as read" i])',
  '[data-testid*="unread" i]',
].join(", ");

const EBAY_UNREAD_SELECTOR = [
  '[aria-label*="unread" i]:not([aria-label="Unread" i]):not([aria-label*="Mark as unread" i]):not([aria-label*="Filter" i])',
  '[data-testid*="unread" i]',
  '[class*="unread-indicator" i]',
  '[class*="unread-badge" i]',
  '[class*="unread-count" i]',
  'li[class*="unread" i]',
  'tr[class*="unread" i]',
  '[role="listitem"][class*="unread" i]',
  '[role="row"][class*="unread" i]',
].join(", ");

/**
 * Parse Vinted's passive `api.www.vinted.com/messaging/main/inbox` JSON payload
 * into normalized unread buyer inquiries/offers (zero Gemini calls, zero age cutoff).
 *
 * Uses `vinted-${threadId}-${lastMessageCreatedAt}` instead of `last_message.id`
 * because Vinted regenerates synthetic UUIDv7 IDs on `legacy_last_message` rows.
 */
function extractVintedUnreadInquiries(inboxJson) {
  const convs = Array.isArray(inboxJson?.conversations) ? inboxJson.conversations : [];
  const out = [];
  for (const c of convs) {
    if (!c || c.conversation_type !== "inquiry") continue;
    if (c.is_unread_by_current_user !== true) continue;
    const opp = Array.isArray(c.opposite_users) ? c.opposite_users[0] : null;
    if (!opp || opp.type !== "member") continue;
    const lastMsg = c.last_message;
    if (!lastMsg || lastMsg?.data?.is_thread_event === true) continue;
    const content = typeof lastMsg?.data?.content === "string" ? lastMsg.data.content.trim() : "";
    if (!content) continue;

    const invItem = Array.isArray(c?.data?.inventory_items) ? c.data.inventory_items[0] : null;
    const itemId = invItem?.id ? String(invItem.id) : null;
    const itemTitle = typeof invItem?.title === "string" ? invItem.title.trim() : null;
    const productUrl = itemId ? `https://www.vinted.com/items/${itemId}` : null;
    const createdAt =
      typeof lastMsg.created_at === "string" && lastMsg.created_at.trim()
        ? lastMsg.created_at.trim()
        : typeof c.created_at === "string" && c.created_at.trim()
          ? c.created_at.trim()
          : new Date().toISOString();

    const offerMatch = content.match(
      /(?:sell\s+this\s+for|offer(?:ed|ing)?\s+(?:you\s+)?|would\s+you\s+(?:take|accept)|can\s+you\s+do)\s*\$?\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/i
    );
    const parsedOffer = offerMatch ? Number(offerMatch[1].replace(/,/g, "")) : null;
    const offerAmount =
      parsedOffer !== null && Number.isFinite(parsedOffer) && parsedOffer > 0 ? parsedOffer : null;

    const threadId = String(c.id || "").trim();
    if (!threadId) continue;

    out.push({
      external_id: `vinted-${threadId}-${createdAt}`,
      thread_id: threadId,
      buyer_handle: String(opp?.data?.login_name || "buyer").trim(),
      body: content,
      kind: offerAmount !== null ? "offer" : "message",
      offer_amount: offerAmount,
      item_title: itemTitle,
      product_url: productUrl,
      received_at: createdAt,
    });
  }
  return out;
}

function createWatcherChannelState() {
  return {
    lastCount: 0,
    lastSignature: "",
    lastNudgeAt: 0,
    lastHeartbeatAt: 0,
    authBackoffUntil: 0,
    passiveHit: false,
    passiveHitAt: 0,
    ignorePassiveUntil: 0,
  };
}

const inboxWatcherChannels = {
  facebook: createWatcherChannelState(),
  vinted: createWatcherChannelState(),
  ebay: createWatcherChannelState(),
  depop: createWatcherChannelState(),
  poshmark: createWatcherChannelState(),
  mercari: createWatcherChannelState(),
};

async function loadWatcherState() {
  try {
    const raw = await fs.readFile(WATCHER_STATE_FILE, "utf8");
    const saved = JSON.parse(raw);
    for (const [ch, st] of Object.entries(inboxWatcherChannels)) {
      const prev = saved?.[ch];
      if (!prev || typeof prev !== "object") continue;
      if (typeof prev.lastCount === "number") st.lastCount = prev.lastCount;
      if (typeof prev.lastSignature === "string") st.lastSignature = prev.lastSignature;
      if (typeof prev.lastNudgeAt === "number") st.lastNudgeAt = prev.lastNudgeAt;
    }
    console.log(`[pixel-worker] restored watcher state from ${WATCHER_STATE_FILE}`);
  } catch {
    // First boot or no state file yet.
  }
}

async function saveWatcherState() {
  try {
    const payload = {};
    for (const [ch, st] of Object.entries(inboxWatcherChannels)) {
      payload[ch] = {
        lastCount: st.lastCount,
        lastSignature: st.lastSignature,
        lastNudgeAt: st.lastNudgeAt,
      };
    }
    await fs.writeFile(WATCHER_STATE_FILE, JSON.stringify(payload), "utf8");
  } catch {
    // Best-effort state persistence.
  }
}

const SECONDARY_WATCHER_CHANNELS = ["vinted", "ebay", "depop", "mercari", "poshmark"];

function notifyWatcherChannelSynced(channel) {
  const st = inboxWatcherChannels[channel];
  if (!st) return;
  st.passiveHit = false;
  st.passiveHitAt = 0;
  st.ignorePassiveUntil = Math.max(st.ignorePassiveUntil, Date.now() + 6_000);
}

function notifyWatcherAuthUpdated(channel) {
  const st = inboxWatcherChannels[channel];
  if (!st) return;
  st.authBackoffUntil = 0;
}

function isInboxWatcherPaused() {
  return busy || fastSignInActive || Boolean(activeLoginWatch);
}

function parseTitleUnreadCount(title) {
  const m = String(title || "").match(/^\((\d+)\)/);
  return m ? Number(m[1]) : 0;
}

function normalizeWatcherSnippet(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/\b\d{1,2}:\d{2}\s*(?:am|pm)?\b/gi, " ")
    .replace(
      /\b(?:\d+\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)|just now|now)\b/gi,
      " "
    )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

async function readChannelUnreadSignal(page, channel) {
  const title = await page.title().catch(() => "");
  const titleCount = parseTitleUnreadCount(title);
  const titleAlert =
    channel === "facebook" &&
    /\b(messaged you|sent (?:you )?a message|new message)\b/i.test(title);

  const selector = channel === "facebook" ? FB_UNREAD_SELECTOR : EBAY_UNREAD_SELECTOR;
  const loc = page.locator(selector);
  const locatorCount = await loc.count().catch(() => 0);

  const snippets = [];
  if (titleAlert) {
    const normTitle = normalizeWatcherSnippet(title);
    if (normTitle) snippets.push(`title:${normTitle}`);
  }

  let effectiveLocatorCount = locatorCount;
  if (channel === "ebay") {
    // Filter out automated "From eBay" system promo/statement unread rows so
    // only real buyer ("From members") unread messages trigger a nudge.
    let memberUnreadCount = 0;
    const fromMembersLoc = page.getByText(/From members\s*\(?\s*(\d+)\s*\)?/i).first();
    const fmText = await fromMembersLoc.innerText({ timeout: 500 }).catch(() => "");
    const fmMatch = fmText.match(/From members\s*\(?\s*(\d+)\s*\)?/i);
    if (fmMatch) {
      memberUnreadCount = Number(fmMatch[1]) || 0;
    }

    let nonSystemRows = 0;
    const sampleLimit = Math.min(locatorCount, 8);
    for (let i = 0; i < sampleLimit; i++) {
      try {
        const el = loc.nth(i);
        const aria = await el.getAttribute("aria-label", { timeout: 500 }).catch(() => null);
        const raw = (aria || (await el.innerText({ timeout: 500 }).catch(() => ""))).trim();
        if (!raw) continue;
        if (
          /^(?:from\s+)?ebay\b/i.test(raw) ||
          /messages?\s+from\s+ebay/i.test(raw) ||
          /^unread\s*messages?\s*from\s*ebay/i.test(raw)
        ) {
          continue;
        }
        nonSystemRows += 1;
        const norm = normalizeWatcherSnippet(raw);
        if (norm) snippets.push(norm);
      } catch {
        // Element detached mid-read; skip cleanly.
      }
    }

    effectiveLocatorCount = Math.max(memberUnreadCount, nonSystemRows);
    const totalCount = effectiveLocatorCount;
    const signature =
      totalCount > 0 ? `ebay|m${memberUnreadCount}|r${nonSystemRows}|${snippets.join("||")}` : "";
    return { title, titleCount, titleAlert: false, locatorCount: effectiveLocatorCount, totalCount, signature };
  }

  // Facebook Messenger: also inspect the Marketplace folder entry for unread badges.
  let marketplaceUnread = 0;
  if (channel === "facebook") {
    try {
      const mpRow = page.locator('[aria-label*="Marketplace" i], a:has-text("Marketplace")').first();
      if ((await mpRow.count().catch(() => 0)) > 0) {
        const mpAria = (await mpRow.getAttribute("aria-label", { timeout: 400 }).catch(() => "")) || "";
        const mpText = (await mpRow.innerText({ timeout: 400 }).catch(() => "")) || "";
        const combined = `${mpAria} ${mpText}`.trim();
        if (/\b(\d+\s*(?:new|unread)|unread)\b/i.test(combined)) {
          const m = combined.match(/\b(\d+)\s*(?:new|unread)\b/i);
          marketplaceUnread = m ? Math.max(1, Number(m[1])) : 1;
          const normMp = normalizeWatcherSnippet(combined);
          if (normMp) snippets.push(`mp:${normMp}`);
        }
      }
    } catch {
      // Ignore transient Marketplace row lookup errors.
    }
  }

  const sampleLimit = Math.min(locatorCount, 5);
  for (let i = 0; i < sampleLimit; i++) {
    try {
      const el = loc.nth(i);
      const aria = await el.getAttribute("aria-label", { timeout: 500 }).catch(() => null);
      const raw = aria || (await el.innerText({ timeout: 500 }).catch(() => ""));
      const norm = normalizeWatcherSnippet(raw);
      if (norm) snippets.push(norm);
    } catch {
      // Element detached mid-read; skip cleanly.
    }
  }

  const totalCount = Math.max(titleCount, effectiveLocatorCount, marketplaceUnread, titleAlert ? 1 : 0);
  const signature =
    totalCount > 0 || titleAlert
      ? `t${titleCount}|c${effectiveLocatorCount}|mp${marketplaceUnread}|a${titleAlert ? 1 : 0}|${snippets.join("||")}`
      : "";

  return { title, titleCount, titleAlert, locatorCount: effectiveLocatorCount, totalCount, signature };
}

async function evaluateAndMaybeNudge(channel, signal) {
  const st = inboxWatcherChannels[channel];
  const now = Date.now();

  // Zero-token liveness heartbeat: keeps channel_syncs fresh on the dashboard
  // for $0.00/day whenever the Playwright tab watcher confirms a channel is alive.
  if (now - st.lastHeartbeatAt >= WATCHER_HEARTBEAT_MS) {
    st.lastHeartbeatAt = now;
    void api("/api/ext/inbox-nudge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        channel,
        heartbeatOnly: true,
        unreadCount: signal.totalCount || 0,
      }),
    }).catch(() => {
      st.lastHeartbeatAt = 0;
    });
  }

  const hasPassive = st.passiveHit && now - st.passiveHitAt < 60_000;
  const hasUnread = signal.totalCount > 0 || signal.titleAlert || hasPassive;

  if (!hasUnread) {
    const changed = st.lastCount !== 0 || st.lastSignature !== "";
    st.lastCount = 0;
    st.lastSignature = "";
    st.passiveHit = false;
    st.passiveHitAt = 0;
    if (changed) void saveWatcherState();
    return false;
  }

  // If unread count dropped (e.g. seller/worker read one of two unread threads)
  // without a new passive message hit, update baseline downward without nudging.
  if (signal.totalCount < st.lastCount && !hasPassive && !signal.titleAlert) {
    st.lastCount = signal.totalCount;
    st.lastSignature = signal.signature;
    void saveWatcherState();
    return false;
  }

  const isNewSignal =
    signal.totalCount > st.lastCount ||
    (Boolean(signal.signature) && signal.signature !== st.lastSignature) ||
    hasPassive;

  if (!isNewSignal) {
    return false;
  }

  if (now < geminiBillingPausedUntil) {
    // Still send zero-token heartbeats above, but suppress Gemini sync nudges during billing backoff.
    return false;
  }

  if (now - st.lastNudgeAt < INBOX_WATCHER_COOLDOWN_MS) {
    // Keep prior signature/count intact so a genuinely new unread arriving
    // during cooldown still fires once the cooldown elapses.
    return false;
  }

  const reason =
    hasPassive && signal.totalCount === 0 ? "watcher_network_sync" : "watcher_unread";

  st.lastCount = signal.totalCount;
  st.lastSignature = signal.signature || `passive:${now}`;
  st.lastNudgeAt = now;
  st.passiveHit = false;
  st.passiveHitAt = 0;
  void saveWatcherState();

  try {
    const res = await api("/api/ext/inbox-nudge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel, reason }),
    });
    console.log(
      `[pixel-worker] inbox watcher nudged ${channel} (${reason}, count=${signal.totalCount}, title=${JSON.stringify((signal.title || "").slice(0, 60))}): queued=${Boolean(res?.queued)}${res?.reason ? ` (${res.reason})` : ""}`
    );
    if (res?.queued) {
      wakeMainPoll();
    }
    return Boolean(res?.queued);
  } catch (err) {
    console.warn(`[pixel-worker] inbox watcher nudge failed (${channel}):`, err.message);
    return false;
  }
}

function startInboxWatcher() {
  if (INBOX_WATCHER_DISABLED) {
    console.log("[pixel-worker] background inbox watcher disabled via FLOCK_INBOX_WATCHER_DISABLED");
    return;
  }

  const secondaryCycleSec = Math.round(
    (INBOX_WATCHER_INTERVAL_MS * SECONDARY_WATCHER_CHANNELS.length) / 1000
  );
  console.log(
    `[pixel-worker] background inbox watcher started (FB every ${Math.round(INBOX_WATCHER_INTERVAL_MS / 1000)}s; ${SECONDARY_WATCHER_CHANNELS.join("/")} full sweep every ${secondaryCycleSec}s, cooldown ${Math.round(INBOX_WATCHER_COOLDOWN_MS / 1000)}s)`
  );

  (async () => {
    let watcherBrowser = null;
    let fbWatcherPage = null;
    let secondaryWatcherPage = null;
    let secondaryCursor = 0;

    const onFbWatcherResponse = async (res) => {
      try {
        if (isInboxWatcherPaused()) return;
        const fbState = inboxWatcherChannels.facebook;
        if (Date.now() < fbState.ignorePassiveUntil) return;
        const u = res.url();
        const host = new URL(u).hostname.toLowerCase();
        if (!/(^|\.)(facebook\.com|messenger\.com)$/i.test(host)) return;
        if (res.status() !== 200) return;
        if (!/(\/api\/graphql|\/ajax\/mercury|\/messaging\/|\/lightspeed|\/pull)/i.test(u)) return;
        const ct = (res.headers()["content-type"] || "").toLowerCase();
        if (!ct.includes("json") && !ct.includes("text") && !ct.includes("javascript")) return;
        const text = (await res.text().catch(() => "")).slice(0, 65_536);
        if (!text) return;
        if (
          /("deltaNewMessage"|"LSInsertMessage"|"upsertMessage"|"NewMessage"|"unread_count"\s*:\s*[1-9]\d*|"unreadCount"\s*:\s*[1-9]\d*)/i.test(
            text
          ) &&
          !/"markRead"|"mark_read"|"markThreadRead"/i.test(text)
        ) {
          fbState.passiveHit = true;
          fbState.passiveHitAt = Date.now();
        }
      } catch {
        // Ignore passive response inspection errors.
      }
    };

    const onFbPageGone = () => {
      fbWatcherPage = null;
    };

    const onSecondaryPageGone = () => {
      secondaryWatcherPage = null;
    };

    const safeCloseTab = async (p) => {
      if (!p || p.isClosed()) return;
      try {
        const ctx = watcherBrowser?.contexts()?.[0];
        const openCount = ctx ? ctx.pages().filter((pg) => !pg.isClosed()).length : 0;
        if (openCount > 1) {
          await p.close().catch(() => {});
        }
      } catch {
        // ignore close errors
      }
    };

    const detachFbWatcherPage = async (closePage) => {
      const p = fbWatcherPage;
      fbWatcherPage = null;
      if (!p) return;
      try {
        p.off("response", onFbWatcherResponse);
        p.off("close", onFbPageGone);
        p.off("crash", onFbPageGone);
      } catch {
        // ignore
      }
      if (closePage) await safeCloseTab(p);
    };

    const detachSecondaryWatcherPage = async (closePage) => {
      const p = secondaryWatcherPage;
      secondaryWatcherPage = null;
      if (!p) return;
      try {
        p.off("close", onSecondaryPageGone);
        p.off("crash", onSecondaryPageGone);
      } catch {
        // ignore
      }
      if (closePage) await safeCloseTab(p);
    };

    const ensureContext = async () => {
      if (watcherBrowser && watcherBrowser.isConnected()) {
        const existing = watcherBrowser.contexts()[0];
        if (existing) return existing;
      }
      await detachFbWatcherPage(false);
      await detachSecondaryWatcherPage(false);
      if (watcherBrowser) {
        await watcherBrowser.close().catch(() => {});
        watcherBrowser = null;
      }
      watcherBrowser = await chromium.connectOverCDP(CDP_URL, { timeout: 10_000 });
      return watcherBrowser.contexts()[0] || null;
    };

    const pruneZombieTabs = async (context) => {
      try {
        const keep = new Set([fbWatcherPage, secondaryWatcherPage, activeMainPage].filter(Boolean));
        const openTabs = context.pages().filter((p) => !p.isClosed());
        if (openTabs.length <= 6) return;
        let remaining = openTabs.length;
        for (const p of openTabs) {
          if (remaining <= 4) break;
          if (keep.has(p)) continue;
          const u = p.url();
          if (u === "about:blank" || isInboxWatcherUrl(u) || isAuthLikeUrl(u)) {
            await p.close().catch(() => {});
            remaining -= 1;
          }
        }
      } catch {
        // ignore tab pruning errors
      }
    };

    const ensureFbWatcherPage = async (context) => {
      if (fbWatcherPage && !fbWatcherPage.isClosed()) {
        const curUrl = fbWatcherPage.url();
        if (
          curUrl === "about:blank" ||
          /^https:\/\/(www\.)?(facebook\.com\/messages|messenger\.com)/i.test(curUrl) ||
          isAuthLikeUrl(curUrl) ||
          curUrl.startsWith("chrome://")
        ) {
          return fbWatcherPage;
        }
        await detachFbWatcherPage(false);
      }

      const openTabs = context.pages().filter((p) => !p.isClosed() && p !== secondaryWatcherPage && p !== activeMainPage);
      const existingFbTab =
        openTabs.find((p) =>
          /^https:\/\/(www\.)?(facebook\.com\/messages|messenger\.com)/i.test(p.url())
        ) ||
        openTabs.find((p) => /^https:\/\/(www\.)?(facebook\.com|messenger\.com)\//i.test(p.url()) && isAuthLikeUrl(p.url())) ||
        openTabs.find((p) => p.url() === "about:blank");
      const page = existingFbTab || (await context.newPage());
      page.on("response", onFbWatcherResponse);
      page.on("close", onFbPageGone);
      page.on("crash", onFbPageGone);
      fbWatcherPage = page;
      return page;
    };

    const ensureSecondaryWatcherPage = async (context) => {
      if (secondaryWatcherPage && !secondaryWatcherPage.isClosed()) {
        const curUrl = secondaryWatcherPage.url();
        if (
          curUrl === "about:blank" ||
          (isInboxWatcherUrl(curUrl) &&
            !/^https:\/\/(www\.)?(facebook\.com\/messages|messenger\.com)/i.test(curUrl)) ||
          isAuthLikeUrl(curUrl) ||
          curUrl.startsWith("chrome://")
        ) {
          return secondaryWatcherPage;
        }
        await detachSecondaryWatcherPage(false);
      }

      const openTabs = context.pages().filter((p) => !p.isClosed() && p !== fbWatcherPage && p !== activeMainPage);
      const existingSecTab =
        openTabs.find(
          (p) =>
            isInboxWatcherUrl(p.url()) &&
            !/^https:\/\/(www\.)?(facebook\.com\/messages|messenger\.com)/i.test(p.url())
        ) ||
        openTabs.find(
          (p) =>
            isAuthLikeUrl(p.url()) &&
            !/^https:\/\/(www\.)?(facebook\.com|messenger\.com)\//i.test(p.url())
        ) ||
        openTabs.find((p) => p.url() === "about:blank");
      const page = existingSecTab || (await context.newPage());
      page.on("close", onSecondaryPageGone);
      page.on("crash", onSecondaryPageGone);
      secondaryWatcherPage = page;
      return page;
    };

    const checkFacebook = async (page) => {
      const st = inboxWatcherChannels.facebook;
      if (Date.now() < st.authBackoffUntil) return false;
      if (isInboxWatcherPaused()) return false;

      const curUrl = page.url();
      const onMessenger =
        /^https:\/\/(www\.)?(facebook\.com\/messages|messenger\.com)/i.test(curUrl) &&
        !isAuthLikeUrl(curUrl);

      if (!onMessenger) {
        st.ignorePassiveUntil = Date.now() + 6_000;
        await page.goto(INBOX_URL.facebook, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await sleep(1_500);
        if (isInboxWatcherPaused()) return false;
      }

      if (isAuthLikeUrl(page.url())) {
        st.authBackoffUntil = Date.now() + 10 * 60 * 1000;
        st.passiveHit = false;
        console.log(
          "[pixel-worker] inbox watcher: facebook not signed in (auth redirect), backing off 10m"
        );
        return false;
      }

      const signal = await readChannelUnreadSignal(page, "facebook");
      if (isInboxWatcherPaused()) return false;
      return evaluateAndMaybeNudge("facebook", signal);
    };

    const checkVinted = async (page) => {
      const st = inboxWatcherChannels.vinted;
      if (Date.now() < st.authBackoffUntil) return false;
      if (isInboxWatcherPaused()) return false;

      let inboxJson = null;
      const onResp = async (res) => {
        try {
          if (res.status() === 200 && res.url().includes("messaging/main/inbox")) {
            const json = await res.json().catch(() => null);
            if (json && Array.isArray(json.conversations)) {
              inboxJson = json;
            }
          }
        } catch {
          // ignore
        }
      };

      page.on("response", onResp);
      try {
        await page.goto(INBOX_URL.vinted, { waitUntil: "domcontentloaded", timeout: 20_000 });
        for (let ms = 0; ms < 4_500 && !inboxJson && !isInboxWatcherPaused(); ms += 250) {
          await sleep(250);
        }
      } finally {
        page.off("response", onResp);
      }

      if (isInboxWatcherPaused()) return false;
      if (isAuthLikeUrl(page.url())) {
        st.authBackoffUntil = Date.now() + 10 * 60 * 1000;
        console.log(
          "[pixel-worker] inbox watcher: vinted not signed in (auth redirect), backing off 10m"
        );
        return false;
      }
      if (!inboxJson) return false;

      const unreadItems = extractVintedUnreadInquiries(inboxJson);
      const sigIds = unreadItems.map((m) => m.external_id).sort().join("|");
      const signal = {
        title: `Vinted (${unreadItems.length} unread buyer inquiries)`,
        titleCount: unreadItems.length,
        titleAlert: false,
        locatorCount: unreadItems.length,
        totalCount: unreadItems.length,
        signature: unreadItems.length > 0 ? `vinted|${sigIds}` : "",
      };
      return evaluateAndMaybeNudge("vinted", signal);
    };

    const checkEbay = async (page) => {
      const st = inboxWatcherChannels.ebay;
      if (Date.now() < st.authBackoffUntil) return false;
      if (isInboxWatcherPaused()) return false;

      await page.goto(INBOX_URL.ebay, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await sleep(1_800);
      if (isInboxWatcherPaused()) return false;

      if (isAuthLikeUrl(page.url())) {
        st.authBackoffUntil = Date.now() + 10 * 60 * 1000;
        console.log(
          "[pixel-worker] inbox watcher: ebay not signed in (auth redirect), backing off 10m"
        );
        return false;
      }

      const signal = await readChannelUnreadSignal(page, "ebay");
      if (isInboxWatcherPaused()) return false;
      return evaluateAndMaybeNudge("ebay", signal);
    };

    const checkDepop = async (page) => {
      const st = inboxWatcherChannels.depop;
      if (Date.now() < st.authBackoffUntil) return false;
      if (isInboxWatcherPaused()) return false;

      const offerKeys = [];
      const unreadChatKeys = [];
      const onResp = async (res) => {
        try {
          if (res.status() !== 200) return;
          const u = res.url();
          if (!/webapi\.depop\.com/i.test(u)) return;
          const ct = (res.headers()["content-type"] || "").toLowerCase();
          if (!ct.includes("json")) return;
          const json = await res.json().catch(() => null);
          if (!json) return;

          if (/\/offers\/me\/products/i.test(u) && Array.isArray(json.objects)) {
            for (const obj of json.objects) {
              const id = obj?.id || obj?.product_id || obj?.offer_id || "";
              const price = obj?.offer_price || obj?.price || "";
              if (id) offerKeys.push(`offer:${id}:${price}`);
            }
          } else if (/conversation|thread|inbox|message/i.test(u)) {
            const list = Array.isArray(json.objects)
              ? json.objects
              : Array.isArray(json.conversations)
                ? json.conversations
                : Array.isArray(json.threads)
                  ? json.threads
                  : Array.isArray(json)
                    ? json
                    : [];
            for (const c of list) {
              if (!c || typeof c !== "object") continue;
              const isUnread =
                c.is_unread === true ||
                c.unread === true ||
                Number(c.unread_count || c.unreadCount || 0) > 0;
              if (!isUnread) continue;
              const who = String(
                c.other_user?.username ||
                  c.participant?.username ||
                  c.user?.username ||
                  c.sender?.username ||
                  c.title ||
                  ""
              )
                .trim()
                .toLowerCase();
              if (!who || who === "depop" || who.includes("depop team")) continue;
              const cid = String(c.id || c.conversation_id || who);
              const ts = String(c.updated_at || c.last_message_at || c.last_message?.created_at || "");
              unreadChatKeys.push(`chat:${cid}:${ts}`);
            }
          }
        } catch {
          // ignore
        }
      };

      page.on("response", onResp);
      try {
        await page.goto("https://www.depop.com/messages/", {
          waitUntil: "domcontentloaded",
          timeout: 20_000,
        });
        await sleep(1_800);
        if (isInboxWatcherPaused()) return false;
        if (isAuthLikeUrl(page.url())) {
          st.authBackoffUntil = Date.now() + 10 * 60 * 1000;
          console.log(
            "[pixel-worker] inbox watcher: depop not signed in (auth redirect), backing off 10m"
          );
          return false;
        }
        await page.goto("https://www.depop.com/sellinghub/offers/", {
          waitUntil: "domcontentloaded",
          timeout: 20_000,
        });
        await sleep(1_800);
      } finally {
        page.off("response", onResp);
      }

      if (isInboxWatcherPaused()) return false;
      if (isAuthLikeUrl(page.url())) {
        st.authBackoffUntil = Date.now() + 10 * 60 * 1000;
        return false;
      }

      const allKeys = [...new Set([...unreadChatKeys, ...offerKeys])].sort();
      const signal = {
        title: `Depop (${unreadChatKeys.length} unread chats, ${offerKeys.length} offers)`,
        titleCount: allKeys.length,
        titleAlert: false,
        locatorCount: allKeys.length,
        totalCount: allKeys.length,
        signature: allKeys.length > 0 ? `depop|${allKeys.join("|")}` : "",
      };
      return evaluateAndMaybeNudge("depop", signal);
    };

    const checkPoshmark = async (page) => {
      const st = inboxWatcherChannels.poshmark;
      if (Date.now() < st.authBackoffUntil) return false;
      if (isInboxWatcherPaused()) return false;

      const snippets = [];
      for (const [label, url] of [
        ["offer", "https://poshmark.com/news/offer"],
        ["comment", "https://poshmark.com/news/comment"],
      ]) {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await sleep(1_500);
        if (isInboxWatcherPaused()) return false;
        if (isAuthLikeUrl(page.url())) {
          st.authBackoffUntil = Date.now() + 10 * 60 * 1000;
          console.log(
            "[pixel-worker] inbox watcher: poshmark not signed in (auth redirect), backing off 10m"
          );
          return false;
        }
        const bodyText = (await page.locator("body").innerText({ timeout: 2_000 }).catch(() => ""))
          .replace(/\s+/g, " ")
          .trim();
        if (!bodyText || /no recent news/i.test(bodyText)) continue;
        // Extract just the feed slice after "Account News" / "View All Active Offers"
        const marker = bodyText.match(/(?:View All Active Offers|Account News)\s*(.{10,240})/i);
        const slice = marker ? marker[1] : bodyText.slice(0, 200);
        if (/no recent news|like items for exclusive/i.test(slice)) continue;
        const norm = normalizeWatcherSnippet(slice);
        if (norm) snippets.push(`${label}:${norm}`);
      }

      const signal = {
        title: `Poshmark (${snippets.length} active feed sections)`,
        titleCount: snippets.length,
        titleAlert: false,
        locatorCount: snippets.length,
        totalCount: snippets.length,
        signature: snippets.length > 0 ? `poshmark|${snippets.join("||")}` : "",
      };
      return evaluateAndMaybeNudge("poshmark", signal);
    };

    const checkMercari = async (page) => {
      const st = inboxWatcherChannels.mercari;
      if (Date.now() < st.authBackoffUntil) return false;
      if (isInboxWatcherPaused()) return false;

      let unreadChats = 0;
      let sawUnreadApi = false;
      const onResp = async (res) => {
        try {
          if (res.status() !== 200 || !res.url().includes("mercari.com/v1/api")) return;
          const json = await res.json().catch(() => null);
          if (!json) return;
          const items = Array.isArray(json) ? json : [json];
          for (const entry of items) {
            const n = entry?.data?.chat?.unread?.numUnread;
            if (typeof n === "number" && Number.isFinite(n)) {
              sawUnreadApi = true;
              unreadChats = Math.max(unreadChats, Math.floor(n));
            }
          }
        } catch {
          // ignore
        }
      };

      page.on("response", onResp);
      try {
        await page.goto(INBOX_URL.mercari, { waitUntil: "domcontentloaded", timeout: 20_000 });
        for (let ms = 0; ms < 4_000 && !sawUnreadApi && !isInboxWatcherPaused(); ms += 250) {
          await sleep(250);
        }
      } finally {
        page.off("response", onResp);
      }

      if (isInboxWatcherPaused()) return false;
      if (isAuthLikeUrl(page.url())) {
        st.authBackoffUntil = Date.now() + 10 * 60 * 1000;
        console.log(
          "[pixel-worker] inbox watcher: mercari not signed in (auth redirect), backing off 10m"
        );
        return false;
      }

      const signal = {
        title: `Mercari (${unreadChats} unread chats)`,
        titleCount: unreadChats,
        titleAlert: false,
        locatorCount: unreadChats,
        totalCount: unreadChats,
        signature: unreadChats > 0 ? `mercari|unread:${unreadChats}` : "",
      };
      return evaluateAndMaybeNudge("mercari", signal);
    };

    const secondaryCheckers = {
      vinted: checkVinted,
      ebay: checkEbay,
      depop: checkDepop,
      mercari: checkMercari,
      poshmark: checkPoshmark,
    };

    // Restore persisted unread baselines so worker restarts don't re-trigger old unread chats.
    await loadWatcherState();
    // Brief initial delay so CDP boot and immediate startup tasks settle first.
    await sleep(5_000);

    for (;;) {
      try {
        const now = Date.now();
        const fbAllowed = now >= inboxWatcherChannels.facebook.authBackoffUntil;
        const anySecondaryAllowed = SECONDARY_WATCHER_CHANNELS.some(
          (ch) => now >= inboxWatcherChannels[ch].authBackoffUntil
        );

        if ((fbAllowed || anySecondaryAllowed) && !isInboxWatcherPaused() && (await isCdpReady())) {
          const context = await ensureContext();
          if (context && !isInboxWatcherPaused()) {
            await pruneZombieTabs(context);
            let nudged = false;
            if (fbAllowed) {
              const fbPage = await ensureFbWatcherPage(context);
              nudged = await checkFacebook(fbPage);
            }

            if (!nudged && anySecondaryAllowed && !isInboxWatcherPaused()) {
              // Pick the next non-backed-off secondary channel in round-robin order.
              for (let tries = 0; tries < SECONDARY_WATCHER_CHANNELS.length; tries++) {
                const ch =
                  SECONDARY_WATCHER_CHANNELS[secondaryCursor % SECONDARY_WATCHER_CHANNELS.length];
                secondaryCursor = (secondaryCursor + 1) % SECONDARY_WATCHER_CHANNELS.length;
                if (Date.now() < inboxWatcherChannels[ch].authBackoffUntil) continue;
                const secPage = await ensureSecondaryWatcherPage(context);
                await secondaryCheckers[ch](secPage);
                break;
              }
            }
          }
        }
      } catch (err) {
        console.warn("[pixel-worker] inbox watcher tick error:", err.message);
        await detachFbWatcherPage(true);
        await detachSecondaryWatcherPage(true);
        if (watcherBrowser && !watcherBrowser.isConnected()) {
          await watcherBrowser.close().catch(() => {});
          watcherBrowser = null;
        }
      }

      await sleep(INBOX_WATCHER_INTERVAL_MS);
    }
  })().catch((err) => {
    console.warn("[pixel-worker] inbox watcher fatal:", err.message);
  });
}

async function handleOpenLoginTask(context, task, existingPage = null) {
  const loginUrl = LOGIN_URL[task.channel];
  if (!loginUrl) {
    if (existingPage && existingPage !== activeMainPage) await existingPage.close().catch(() => {});
    await api(`/api/ext/tasks/${task.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok: false, status: "failed", error: `Unknown login URL for ${task.channel}` }),
    });
    return;
  }

  console.log(`[pixel-worker] fast open_login ${task.id} (${task.channel} -> ${loginUrl})`);
  cancelLoginWatch();

  // Select or create targetPage FIRST before closing any leftover tabs so we
  // NEVER close Chromium's last tab (which breaks subsequent context.newPage()
  // calls with "Target.createTarget: Failed to open a new tab").
  const matchingTabs = findMatchingChannelTabs(context, existingPage, task.channel).filter(
    (p) => p !== activeMainPage && !isInboxWatcherUrl(p.url())
  );
  const reusedTab = matchingTabs[0] || null;
  const blankTab =
    context
      .pages()
      .find((p) => p !== existingPage && p !== activeMainPage && !p.isClosed() && p.url() === "about:blank") ||
    null;
  let targetPage = existingPage;

  if (reusedTab) {
    if (existingPage && existingPage !== activeMainPage && existingPage !== reusedTab) {
      await existingPage.close().catch(() => {});
    }
    targetPage = reusedTab;
  } else if (!targetPage && blankTab) {
    targetPage = blankTab;
  } else if (!targetPage) {
    try {
      targetPage = await context.newPage();
    } catch (err) {
      // Fallback if Chromium has no active window or rejected new tab creation.
      const anyFreeTab = context.pages().find((p) => p !== activeMainPage && !p.isClosed());
      if (anyFreeTab) {
        targetPage = anyFreeTab;
      } else {
        throw err;
      }
    }
  }

  // Now safely tidy up extra blank / stale Google OAuth tabs without ever
  // closing targetPage, activeMainPage, or the last remaining tab in Chromium.
  const openTabs = () => context.pages().filter((p) => !p.isClosed());
  for (const extra of matchingTabs.slice(1)) {
    if (extra !== targetPage && extra !== activeMainPage && openTabs().length > 1) {
      await extra.close().catch(() => {});
    }
  }
  for (const p of openTabs()) {
    if (p === targetPage || p === activeMainPage || p.isClosed()) continue;
    if (openTabs().length <= 1) break;
    const u = p.url();
    if (u === "about:blank" || u.startsWith("https://accounts.google.com/v3/signin/")) {
      await p.close().catch(() => {});
    }
  }

  // Bring the tab to front IMMEDIATELY so the user sees the switch in ~1-2s
  // instead of staring at the previous marketplace while the new page loads.
  await targetPage.bringToFront().catch(() => {});
  await targetPage.goto(loginUrl, { waitUntil: "commit", timeout: 15_000 }).catch(() => {});
  await targetPage.bringToFront().catch(() => {});
  startLoginWatcher(task.channel);

  await api(`/api/ext/tasks/${task.id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ok: true,
      status: "done",
      result: { opened: true, url: targetPage.url() },
    }),
  });
}

let fastSignInBusy = false;
let fastSignInActive = false;
async function pollFastSignInOnce() {
  // Only poll the fast sign-in lane while the main loop is actively busy on a
  // long-running task; when idle, pollOnce() already claims sign_in tasks first.
  if (!busy || fastSignInBusy || consecutivePollErrors > 0) return;
  fastSignInBusy = true;
  let browser;
  try {
    if (!(await isCdpReady())) return;
    const { tasks = [] } = await api("/api/ext/tasks?fast=1");
    if (tasks.length === 0) return;

    fastSignInActive = true;
    browser = await chromium.connectOverCDP(CDP_URL, { timeout: 10_000 });
    const context = browser.contexts()[0] || (await browser.newContext({ viewport: VIEWPORT }));

    for (const task of tasks) {
      try {
        await handleOpenLoginTask(context, task, null);
      } catch (err) {
        await api(`/api/ext/tasks/${task.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: false, status: "failed", error: err.message }),
        }).catch(() => {});
      }
    }
  } catch (err) {
    console.warn("[pixel-worker] fast sign_in poll error:", err.message);
  } finally {
    fastSignInActive = false;
    if (browser) await browser.close().catch(() => {});
    fastSignInBusy = false;
  }
}

async function pollOnce() {
  let browser;
  try {
    // Wait until Chromium's CDP port is actually listening before claiming jobs
    // or tasks so a freshly booted container never strands its first task.
    if (!(await isCdpReady())) return "idle";

    const [{ jobs = [] }, { tasks = [] }] = await Promise.all([
      api("/api/ext/jobs"),
      api("/api/ext/tasks"),
    ]);
    consecutivePollErrors = 0;
    if (jobs.length === 0 && tasks.length === 0) return "idle";

    busy = true;
    browser = await chromium.connectOverCDP(CDP_URL, { timeout: 15_000 });
    const context = browser.contexts()[0] || (await browser.newContext({ viewport: VIEWPORT }));

    const signInTasks = tasks.filter((t) => t.kind === "sign_in");
    const createAccountTasks = tasks.filter((t) => t.kind === "create_account");
    const delistTasks = tasks.filter((t) => t.kind === "delist");
    const otherTasks = tasks.filter(
      (t) => t.kind !== "sign_in" && t.kind !== "create_account" && t.kind !== "delist"
    );

    // Sign in, create accounts, and delist stale/sold listings BEFORE posting fresh fill jobs.
    for (const task of signInTasks) {
      await handleNodeTask(context, task);
    }
    for (const task of createAccountTasks) {
      await handleNodeTask(context, task);
    }
    for (const task of delistTasks) {
      await handleNodeTask(context, task);
    }
    for (const job of jobs) {
      await handleFillJob(context, job);
    }
    for (const task of otherTasks) {
      await handleNodeTask(context, task);
    }
    return "work";
  } catch (err) {
    consecutivePollErrors += 1;
    console.warn(`[pixel-worker] poll error (#${consecutivePollErrors}):`, err.message);
    return "error";
  } finally {
    if (busy) {
      for (const ch of Object.keys(inboxWatcherChannels)) {
        notifyWatcherChannelSynced(ch);
      }
    }
    busy = false;
    activeMainPage = null;
    if (browser) await browser.close().catch(() => {});
  }
}

console.log(
  `[pixel-worker] polling ${API_BASE} using Gemini model ${MODEL} over CDP ${CDP_URL} (active ${POLL_MS}ms, idle ${IDLE_POLL_MS}ms, busy fast-signin ${FAST_SIGNIN_POLL_MS}ms)`
);
setInterval(() => {
  void pollFastSignInOnce();
}, FAST_SIGNIN_POLL_MS);
startInboxWatcher();

let consecutiveIdlePolls = 0;
for (;;) {
  const outcome = await pollOnce();
  if (outcome === "work") {
    consecutiveIdlePolls = 0;
    await sleepMainPoll(POLL_MS);
  } else if (outcome === "error") {
    const backoff = Math.min(
      MAX_ERROR_BACKOFF_MS,
      POLL_MS * 2 ** Math.min(consecutivePollErrors, 4)
    );
    await sleepMainPoll(backoff);
  } else {
    consecutiveIdlePolls += 1;
    // Stay responsive for ~1 minute after activity, then relax to IDLE_POLL_MS.
    const delay = consecutiveIdlePolls >= 12 ? IDLE_POLL_MS : POLL_MS;
    await sleepMainPoll(delay);
  }
}
