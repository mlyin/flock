import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import sharp from "sharp";
import { createGeminiClient, GEMINI_FAST_MODEL, geminiConfigured, generateGeminiJson } from "./ai";
import { BUCKET } from "./intake";
import {
  extractProductImageUrlsFromHtml,
  extractShopifyImages,
  isPrivateIpAddress,
  isReferencePhotoPath,
  isSafePublicUrl,
  parseProductPageDiscovery,
  shopifyProductJsonUrl,
} from "./reference-photos";
import { supabaseAdmin } from "./supabase/server";

/**
 * Server-side website reference photo fetcher.
 *
 * Uses Gemini Google Search grounding to find the official brand or authorized
 * retailer product page for an item, extracts clean product gallery images via
 * Shopify JSON / JSON-LD / OpenGraph, verifies visual match with Gemini, converts
 * to baseline JPEG via sharp, and attaches them AFTER the seller's real photos
 * (so the real item photo always stays Cover #1).
 */

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MAX_HTML_BYTES = 2_500_000;
const MAX_IMAGE_BYTES = 12_000_000;
const MAX_REF_PHOTOS_PER_ITEM = 4;
const MAX_TOTAL_PHOTOS_PER_ITEM = 10;

async function assertPublicDns(hostname: string): Promise<boolean> {
  try {
    const records = await lookup(hostname, { all: true });
    if (!records || records.length === 0) return false;
    return records.every((r) => !isPrivateIpAddress(r.address));
  } catch {
    return false;
  }
}

async function safeFetchBuffer(
  rawUrl: string,
  opts: { accept: string; maxBytes: number; timeoutMs?: number }
): Promise<{ ok: true; buf: Buffer; contentType: string; finalUrl: string } | { ok: false }> {
  const safe = isSafePublicUrl(rawUrl);
  if (!safe) return { ok: false };
  if (!(await assertPublicDns(safe.hostname))) return { ok: false };

  try {
    const res = await fetch(safe.toString(), {
      headers: {
        "user-agent": BROWSER_UA,
        accept: opts.accept,
        "accept-language": "en-US,en;q=0.9",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 8_000),
    });
    if (!res.ok) return { ok: false };

    const finalSafe = isSafePublicUrl(res.url || safe.toString());
    if (!finalSafe) return { ok: false };
    if (finalSafe.hostname !== safe.hostname && !(await assertPublicDns(finalSafe.hostname))) {
      return { ok: false };
    }

    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > opts.maxBytes) return { ok: false };

    const ab = await res.arrayBuffer();
    if (ab.byteLength === 0 || ab.byteLength > opts.maxBytes) return { ok: false };

    return {
      ok: true,
      buf: Buffer.from(ab),
      contentType: (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase(),
      finalUrl: finalSafe.toString(),
    };
  } catch {
    return { ok: false };
  }
}

type DiscoveryItem = {
  title: string;
  brand?: string | null;
  category?: string | null;
  color?: string | null;
  styleCode?: string | null;
};

async function discoverOfficialProductPages(
  item: DiscoveryItem,
  queryOverride?: string | null
): Promise<{ productPages: string[]; directImageUrls: string[]; sourceName: string | null }> {
  if (!geminiConfigured()) {
    return { productPages: [], directImageUrls: [], sourceName: null };
  }

  const ai = createGeminiClient();
  const queryParts = queryOverride?.trim()
    ? [queryOverride.trim()]
    : [item.brand, item.title, item.styleCode, item.color].filter(Boolean);
  const query = queryParts.join(" ");

  const prompt = [
    `Find the official brand product page URL (and up to 3 major authorized US retailer product page URLs such as Sephora, Best Buy, Nordstrom, Ulta, Target, Amazon, Revolve, B&H, Dermstore) for this exact product:`,
    query,
    "",
    "Return ONLY valid compact JSON:",
    '{"productPages":["https://..."],"directImageUrls":["https://..."],"sourceName":"Brand or Retailer Name"}',
    "",
    "Rules:",
    "- Put the official brand website product page FIRST in `productPages`.",
    "- Do NOT include eBay, Facebook Marketplace, Depop, Poshmark, Mercari, Grailed, Pinterest, Reddit, or YouTube URLs.",
    "- Only return real URLs returned by Google Search — never guess or fabricate URLs.",
  ].join("\n");

  try {
    const call = ai.interactions.create({
      model: GEMINI_FAST_MODEL,
      input: prompt,
      tools: [{ type: "google_search" }],
      store: false,
      generation_config: {
        thinking_level: "low",
        max_output_tokens: 1024,
        temperature: 0.1,
      },
    });
    const interaction = await Promise.race([
      call,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 22_000)),
    ]);
    if (!interaction) return { productPages: [], directImageUrls: [], sourceName: null };
    let text = interaction.output_text ?? "";
    if (!text.trim() && Array.isArray(interaction.steps)) {
      const parts: string[] = [];
      for (const step of interaction.steps) {
        if (step.type === "model_output" && Array.isArray(step.content)) {
          for (const block of step.content) {
            if (block.type === "text" && block.text) parts.push(block.text);
          }
        }
      }
      text = parts.join("\n");
    }
    return parseProductPageDiscovery(text);
  } catch (err) {
    console.warn(
      "[flock/reference-photos] discovery failed:",
      err instanceof Error ? err.message : String(err)
    );
    return { productPages: [], directImageUrls: [], sourceName: null };
  }
}

type DownloadedCandidate = {
  jpeg: Buffer;
  hash: string;
  width: number;
  height: number;
  sourceUrl: string;
  sourceDomain: string;
};

async function collectAndNormalizeImages(
  pageUrls: string[],
  directImageUrls: string[],
  maxCandidates = 6
): Promise<DownloadedCandidate[]> {
  const candidateUrls: Array<{ url: string; sourceDomain: string }> = [];
  const seenUrl = new Set<string>();

  const pushUrl = (url: string, sourceDomain: string) => {
    if (seenUrl.has(url)) return;
    seenUrl.add(url);
    candidateUrls.push({ url, sourceDomain });
  };

  for (const pageUrl of pageUrls.slice(0, 4)) {
    const safePage = isSafePublicUrl(pageUrl);
    if (!safePage) continue;
    const domain = safePage.hostname.replace(/^www\./, "");

    // Fast path for Shopify stores: `/products/<handle>.json` has the entire clean studio gallery.
    const shopifyJson = shopifyProductJsonUrl(pageUrl);
    if (shopifyJson) {
      const jsonRes = await safeFetchBuffer(shopifyJson, {
        accept: "application/json",
        maxBytes: 1_500_000,
        timeoutMs: 6_000,
      });
      if (jsonRes.ok) {
        try {
          const parsed = JSON.parse(jsonRes.buf.toString("utf8"));
          for (const u of extractShopifyImages(parsed, pageUrl)) {
            pushUrl(u, domain);
          }
        } catch {
          // fall through to HTML extraction
        }
      }
    }

    if (candidateUrls.length < maxCandidates) {
      const htmlRes = await safeFetchBuffer(pageUrl, {
        accept: "text/html,application/xhtml+xml",
        maxBytes: MAX_HTML_BYTES,
        timeoutMs: 8_000,
      });
      if (htmlRes.ok && htmlRes.contentType.includes("html")) {
        const html = htmlRes.buf.toString("utf8");
        for (const u of extractProductImageUrlsFromHtml(html, htmlRes.finalUrl)) {
          pushUrl(u, domain);
        }
      }
    }

    if (candidateUrls.length >= maxCandidates + 2) break;
  }

  for (const u of directImageUrls) {
    const safe = isSafePublicUrl(u);
    if (safe) pushUrl(safe.toString(), safe.hostname.replace(/^www\./, ""));
  }

  const results: DownloadedCandidate[] = [];
  const seenHashes = new Set<string>();

  for (const cand of candidateUrls.slice(0, 14)) {
    if (results.length >= maxCandidates) break;
    const imgRes = await safeFetchBuffer(cand.url, {
      accept: "image/jpeg,image/png,image/webp,image/*;q=0.8",
      maxBytes: MAX_IMAGE_BYTES,
      timeoutMs: 8_000,
    });
    if (!imgRes.ok) continue;
    if (
      !imgRes.contentType.startsWith("image/") ||
      imgRes.contentType.includes("svg") ||
      imgRes.contentType.includes("gif") ||
      imgRes.contentType.includes("icon")
    ) {
      continue;
    }

    try {
      const meta = await sharp(imgRes.buf).metadata();
      const w = meta.width ?? 0;
      const h = meta.height ?? 0;
      if (w < 350 || h < 350) continue;
      const ratio = w / h;
      if (ratio < 0.45 || ratio > 2.25) continue; // drop skinny site banners

      const jpeg = await sharp(imgRes.buf)
        .rotate()
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 88, mozjpeg: false })
        .toBuffer();

      const hash = createHash("sha256").update(jpeg).digest("hex");
      if (seenHashes.has(hash)) continue;
      seenHashes.add(hash);

      const finalMeta = await sharp(jpeg).metadata();
      results.push({
        jpeg,
        hash,
        width: finalMeta.width ?? w,
        height: finalMeta.height ?? h,
        sourceUrl: cand.url,
        sourceDomain: cand.sourceDomain,
      });
    } catch {
      continue;
    }
  }

  return results;
}

/**
 * Use a fast multimodal Gemini pass to keep only clean website product shots
 * that genuinely match the item (preferring studio product angles over heavy
 * text infographics, unrelated accessories, or logos).
 */
async function rankMatchingCandidates(
  item: DiscoveryItem,
  candidates: DownloadedCandidate[],
  realCoverBuf: Buffer | null,
  maxKeep: number
): Promise<DownloadedCandidate[]> {
  if (candidates.length === 0) return [];
  if (!geminiConfigured() || candidates.length === 1) {
    return candidates.slice(0, maxKeep);
  }

  try {
    const parts: Array<{ text: string } | { inlineData: { data: string; mimeType: string } }> = [
      {
        text: [
          `Target item to sell: ${[item.brand, item.title, item.color, item.styleCode].filter(Boolean).join(" | ")}`,
          realCoverBuf
            ? "First image below is the seller's real photo of their actual item. The remaining numbered images (0..N-1) are candidate website reference photos."
            : "Below are numbered candidate website reference photos (0..N-1).",
          `Pick up to ${maxKeep} candidate indices (ordered best-first) that accurately show THIS EXACT PRODUCT in clean studio/product photos.`,
          "REJECT: logos, banners, charts, heavy marketing text overlays, completely different products, wrong colorways, or isolated accessory-only close-ups unless they show the main item.",
        ].join("\n"),
      },
    ];

    if (realCoverBuf) {
      const thumb = await sharp(realCoverBuf)
        .rotate()
        .resize({ width: 512, height: 512, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 75 })
        .toBuffer();
      parts.push({ text: "SELLER REAL PHOTO:" });
      parts.push({ inlineData: { data: thumb.toString("base64"), mimeType: "image/jpeg" } });
    }

    for (let i = 0; i < candidates.length; i++) {
      const thumb = await sharp(candidates[i].jpeg)
        .resize({ width: 512, height: 512, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 75 })
        .toBuffer();
      parts.push({ text: `CANDIDATE ${i}:` });
      parts.push({ inlineData: { data: thumb.toString("base64"), mimeType: "image/jpeg" } });
    }

    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["selectedIndices"],
      properties: {
        selectedIndices: {
          type: "array",
          items: { type: "integer" },
          description: "Zero-based indices of matching clean product reference photos, best first.",
        },
      },
    };

    const out = await generateGeminiJson<{ selectedIndices: number[] }>({
      model: GEMINI_FAST_MODEL,
      system:
        "You are a resale photo curator. Select only clean website reference images that unmistakably match the exact target product.",
      parts,
      schema,
      maxOutputTokens: 256,
      temperature: 0.1,
    });

    const picked: DownloadedCandidate[] = [];
    const seen = new Set<number>();
    for (const idx of out.data.selectedIndices ?? []) {
      if (
        typeof idx === "number" &&
        Number.isInteger(idx) &&
        idx >= 0 &&
        idx < candidates.length &&
        !seen.has(idx)
      ) {
        seen.add(idx);
        picked.push(candidates[idx]);
        if (picked.length >= maxKeep) break;
      }
    }
    return picked.length > 0 ? picked : candidates.slice(0, maxKeep);
  } catch (err) {
    console.warn(
      "[flock/reference-photos] visual ranking fallback:",
      err instanceof Error ? err.message : String(err)
    );
    return candidates.slice(0, maxKeep);
  }
}

export type AttachReferencePhotosOutcome =
  | {
      ok: true;
      added: number;
      totalPhotos: number;
      sourceName: string | null;
      sourceDomain: string | null;
      photoIds: string[];
    }
  | { ok: false; error: string };

/**
 * Find official website reference photos for an item and attach them AFTER the
 * seller's real photos (keeping the real photo as cover #1).
 */
export async function attachReferencePhotosForItem(input: {
  userId: string;
  itemId: string;
  count?: number;
  queryOverride?: string | null;
  sourceUrl?: string | null;
}): Promise<AttachReferencePhotosOutcome> {
  const admin = supabaseAdmin();

  const { data: item, error: itemErr } = await admin
    .from("items")
    .select("id, title, brand, category, color, style_code")
    .eq("id", input.itemId)
    .eq("user_id", input.userId)
    .maybeSingle();

  if (itemErr || !item) {
    return { ok: false, error: "Couldn't find that item." };
  }

  const { data: existingPhotos } = await admin
    .from("photos")
    .select("id, storage_path, sort_order, role")
    .eq("item_id", input.itemId)
    .eq("user_id", input.userId)
    .order("sort_order", { ascending: true });

  const photos = existingPhotos ?? [];
  const existingRefCount = photos.filter((p) => isReferencePhotoPath(p.storage_path as string)).length;
  const remainingRefSlots = Math.max(0, MAX_REF_PHOTOS_PER_ITEM - existingRefCount);
  const remainingTotalSlots = Math.max(0, MAX_TOTAL_PHOTOS_PER_ITEM - photos.length);
  const desired = Math.min(
    Math.max(1, Math.min(4, Math.round(input.count ?? 3))),
    remainingRefSlots,
    remainingTotalSlots
  );

  if (desired === 0) {
    if (existingRefCount > 0) {
      return {
        ok: true,
        added: 0,
        totalPhotos: photos.length,
        sourceName: "already attached",
        sourceDomain: null,
        photoIds: [],
      };
    }
    return {
      ok: false,
      error: "This item already has the maximum number of photos attached.",
    };
  }

  // Pull the seller's real cover photo (if any) so Gemini verifies the exact model/colorway.
  let realCoverBuf: Buffer | null = null;
  const firstReal = photos.find((p) => !isReferencePhotoPath(p.storage_path as string));
  if (firstReal?.storage_path) {
    const { data: dl } = await admin.storage.from(BUCKET).download(firstReal.storage_path as string);
    if (dl) realCoverBuf = Buffer.from(await dl.arrayBuffer());
  }

  let pageUrls: string[] = [];
  let directUrls: string[] = [];
  let sourceName: string | null = null;

  if (input.sourceUrl && isSafePublicUrl(input.sourceUrl)) {
    const u = isSafePublicUrl(input.sourceUrl)!;
    pageUrls = [u.toString()];
    sourceName = u.hostname.replace(/^www\./, "");
  } else {
    const found = await discoverOfficialProductPages(
      {
        title: (item.title as string) || "",
        brand: (item.brand as string | null) ?? null,
        category: (item.category as string | null) ?? null,
        color: (item.color as string | null) ?? null,
        styleCode: (item.style_code as string | null) ?? null,
      },
      input.queryOverride
    );
    pageUrls = found.productPages;
    directUrls = found.directImageUrls;
    sourceName = found.sourceName;
  }

  if (pageUrls.length === 0 && directUrls.length === 0) {
    return {
      ok: false,
      error: "Couldn't find an official product page for this item — try pasting the product URL.",
    };
  }

  const downloaded = await collectAndNormalizeImages(pageUrls, directUrls, Math.max(5, desired + 2));
  if (downloaded.length === 0) {
    return {
      ok: false,
      error: "Found the product page, but the site blocked automated image downloads. Try another product link.",
    };
  }

  const selected = await rankMatchingCandidates(
    {
      title: (item.title as string) || "",
      brand: (item.brand as string | null) ?? null,
      category: (item.category as string | null) ?? null,
      color: (item.color as string | null) ?? null,
      styleCode: (item.style_code as string | null) ?? null,
    },
    downloaded,
    realCoverBuf,
    desired
  );

  const maxSortOrder = photos.reduce(
    (max, p) => Math.max(max, Number(p.sort_order ?? 0)),
    photos.length > 0 ? 0 : -1
  );

  const uploadedIds: string[] = [];
  let lastDbOrStorageErr: string | null = null;
  for (let i = 0; i < selected.length; i++) {
    const img = selected[i];
    const key = `${input.userId}/${input.itemId}/ref-${randomUUID()}.jpg`;
    const { error: upErr } = await admin.storage.from(BUCKET).upload(key, img.jpeg, {
      contentType: "image/jpeg",
      upsert: false,
    });
    if (upErr) {
      lastDbOrStorageErr = upErr.message;
      console.warn("[flock/reference-photos] storage upload failed:", upErr.message);
      continue;
    }

    const { data: row, error: insErr } = await admin
      .from("photos")
      .insert({
        user_id: input.userId,
        item_id: input.itemId,
        storage_path: key,
        role: photos.length === 0 && i === 0 ? "hero" : "detail",
        sort_order: maxSortOrder + 1 + i,
        bytes: img.jpeg.byteLength,
      })
      .select("id")
      .single();

    if (insErr) {
      lastDbOrStorageErr = insErr.message;
      console.warn("[flock/reference-photos] photos insert failed:", insErr.message);
      continue;
    }
    if (row?.id) {
      uploadedIds.push(row.id as string);
    }
  }

  if (uploadedIds.length === 0) {
    return {
      ok: false,
      error: lastDbOrStorageErr
        ? `Couldn't save the website reference photos: ${lastDbOrStorageErr}`
        : "Couldn't save the website reference photos to storage.",
    };
  }

  return {
    ok: true,
    added: uploadedIds.length,
    totalPhotos: photos.length + uploadedIds.length,
    sourceName,
    sourceDomain: selected[0]?.sourceDomain ?? null,
    photoIds: uploadedIds,
  };
}
