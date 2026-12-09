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
 *   GEMINI_COMPUTER_USE_MODEL   default: gemini-3.8-flash
 *   POLL_MS                     default: 15000
 *   MAX_PIXEL_STEPS             default: 35
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { GoogleGenAI } from "@google/genai";

const API_BASE = (process.env.FLOCK_API_BASE || "https://www.sellonflock.com").replace(/\/$/, "");
const NODE_TOKEN = (process.env.FLOCK_NODE_TOKEN || "").trim();
const GEMINI_KEY = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
const MODEL = process.env.GEMINI_COMPUTER_USE_MODEL || "gemini-3.8-flash";
const THINKING_LEVEL = process.env.GEMINI_COMPUTER_USE_THINKING || "low";
const CDP_URL = process.env.CDP_URL || "http://127.0.0.1:9222";
const POLL_MS = Math.max(5000, Number(process.env.POLL_MS || 15000));
const MAX_STEPS = Math.max(5, Math.min(60, Number(process.env.MAX_PIXEL_STEPS || 35)));

const VIEWPORT = { width: 1440, height: 900 };

const COMPUTER_USE_TOOLS = [
  {
    type: "computer_use",
    environment: "browser",
    enable_prompt_injection_detection: true,
  },
];

const PIXEL_SYSTEM_INSTRUCTION = [
  "You operate a signed-in reseller browser visually using only pixel actions.",
  "Never bypass logins, 2FA, CAPTCHAs, cookie/legal consent gates, or payment screens — stop immediately and reply BLOCKED: <reason>.",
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

const PUBLISHED_RE = {
  depop: /^https:\/\/(www\.)?depop\.com\/products\/(?!create|edit)[^/?#]+/i,
  facebook: /^https:\/\/(www\.)?facebook\.com\/marketplace\/item\/\d+/i,
  ebay: /^https:\/\/(www\.)?ebay\.com\/itm\/\d+/i,
  poshmark: /^https:\/\/(www\.)?poshmark\.com\/listing\/[^/?#]+/i,
  mercari: /^https:\/\/(www\.)?mercari\.com\/(us\/)?item\/[^/?#]+/i,
  grailed: /^https:\/\/(www\.)?grailed\.com\/listings\/\d+/i,
  vinted: /^https:\/\/(www\.)?vinted\.com\/items\/\d+/i,
  vestiaire: /^https:\/\/(www\.|us\.)?vestiairecollective\.com\/[^/]+\/[^/]+\/[^/?#]+-\d+\.shtml/i,
};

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
  const done = s.match(/DONE(?::\s*(.+))?/i);
  if (done) return { kind: "done", summary: (done[1] || "Completed.").trim() };
  return { kind: "continue" };
}

/** Download signed garment photos into a temporary directory for Playwright file-chooser upload. */
async function stagePhotos(photoUrls) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "flock-photos-"));
  const files = [];
  for (const [idx, url] of (photoUrls || []).slice(0, 8).entries()) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      const outPath = path.join(dir, `photo-${idx + 1}.jpg`);
      await fs.writeFile(outPath, buf);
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
async function executePixelCall(page, name, args = {}) {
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
        await page.keyboard.type(String(args.text), { delay: 18 });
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
async function runPixelLoop(page, { startUrl, prompt, stagedFiles = [], channel = null }) {
  await page.setViewportSize(VIEWPORT);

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

  try {
    await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(2500);

    const firstShot = (await page.screenshot({ type: "png" })).toString("base64");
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

    for (let step = 0; step < MAX_STEPS; step++) {
      const calls = (interaction.steps || []).filter((s) => s.type === "function_call");

      if (calls.length === 0) {
        const texts = extractInteractionText(interaction);
        const signal = parseTerminal(texts);
        const curUrl = page.url();
        if (channel && PUBLISHED_RE[channel]?.test(curUrl)) {
          return { signal: { kind: "published", url: curUrl }, trace, currentUrl: curUrl, photosAttached };
        }
        return {
          signal: signal.kind === "continue" ? { kind: "ready_for_review", summary: texts.slice(0, 280) } : signal,
          trace,
          currentUrl: curUrl,
          photosAttached,
        };
      }

      const functionResponses = [];
      for (const call of calls) {
        const args = call.arguments || {};
        const safety = args.safety_decision;
        if (safety?.decision === "require_confirmation") {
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
        trace.push(`${call.name}${intent}`);
        const actionResult = {};
        try {
          await executePixelCall(page, call.name, args);
        } catch (err) {
          actionResult.error = err.message;
          trace.push(`error:${err.message}`);
        }

        const curUrl = page.url();
        // Early win: if we just published and landed on the live listing URL, return immediately.
        if (channel && PUBLISHED_RE[channel]?.test(curUrl)) {
          return {
            signal: { kind: "published", url: curUrl },
            trace,
            currentUrl: curUrl,
            photosAttached,
          };
        }

        const shot = (await page.screenshot({ type: "png" })).toString("base64");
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

    return {
      signal: { kind: "ready_for_review", summary: `Reached step limit (${MAX_STEPS}). Check the browser tab.` },
      trace,
      currentUrl: page.url(),
      photosAttached,
    };
  } finally {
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
    const prompt = [
      `Create a resale listing on ${payload.channel} using visual pixel clicks.`,
      `Title: ${payload.title}`,
      `Price: $${payload.price}`,
      item.brand ? `Brand: ${item.brand}` : "Brand: unbranded (never guess a wrong brand)",
      item.department ? `Department: ${item.department}` : null,
      item.category ? `Category: ${item.category}` : null,
      item.size ? `Size: ${item.size}` : null,
      item.color ? `Color: ${item.color}` : null,
      item.material ? `Material: ${item.material}` : null,
      item.condition ? `Condition: ${item.condition}` : null,
      Array.isArray(item.flaws) && item.flaws.length ? `Flaws: ${item.flaws.join("; ")}` : "Flaws: none",
      `Description:\n${payload.description}`,
      `Photos: ${staged.files.length} files staged. Click Upload/Add Photos once to attach them automatically.`,
      "If login, 2FA, or CAPTCHA blocks you, stop and reply: BLOCKED: <reason>.",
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
          ebay: "https://www.ebay.com/mesg/list",
          mercari: "https://www.mercari.com/mypage/messages/",
          grailed: "https://www.grailed.com/users/messages",
          vinted: "https://www.vinted.com/inbox",
          poshmark: "https://poshmark.com/news",
        }[task.channel];

      const prompt = [
        `Send this EXACT reply to buyer "${task.payload.buyerHandle || "buyer"}" on ${task.channel}:`,
        task.payload.replyText,
        "Click Send and confirm the message appears in the thread, then reply: DONE: sent.",
        "If logged out or CAPTCHA'd, stop and reply: BLOCKED: <reason>.",
      ].join("\n");

      const { signal } = await runPixelLoop(page, { startUrl, prompt });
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

    if (task.kind === "delist" && task.payload?.url) {
      const prompt = [
        `Remove / delete / mark as sold this listing on ${task.channel}: ${task.payload.url}.`,
        "Complete any confirmation modal, then reply: DONE: delisted.",
        "If logged out or unable to confirm, reply: BLOCKED: <reason>.",
      ].join("\n");

      const { signal } = await runPixelLoop(page, { startUrl: task.payload.url, prompt });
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

    await page.close().catch(() => {});
    await api(`/api/ext/tasks/${task.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok: false, status: "failed", error: `Unsupported task kind: ${task.kind}` }),
    });
  } catch (err) {
    await api(`/api/ext/tasks/${task.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok: false, status: "failed", error: err.message }),
    }).catch(() => {});
  }
}

async function pollOnce() {
  let browser;
  try {
    const [{ jobs = [] }, { tasks = [] }] = await Promise.all([
      api("/api/ext/jobs"),
      api("/api/ext/tasks"),
    ]);
    if (jobs.length === 0 && tasks.length === 0) return;

    browser = await chromium.connectOverCDP(CDP_URL, { timeout: 15_000 });
    const context = browser.contexts()[0] || (await browser.newContext({ viewport: VIEWPORT }));

    for (const job of jobs) {
      await handleFillJob(context, job);
    }
    for (const task of tasks) {
      await handleNodeTask(context, task);
    }
  } catch (err) {
    console.warn("[pixel-worker] poll error:", err.message);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

console.log(`[pixel-worker] polling ${API_BASE} using Gemini model ${MODEL} over CDP ${CDP_URL}`);
for (;;) {
  await pollOnce();
  await new Promise((r) => setTimeout(r, POLL_MS));
}
