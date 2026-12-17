import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import sharp from "sharp";
import { GEMINI_FAST_MODEL, geminiConfigured, generateGeminiJson } from "./ai";
import {
  buildSellerClosetUrl,
  deriveExternalIdFromUrl,
  findCrossPlatformMatch,
  isImportableChannel,
  type CrossPlatformCandidateItem,
  type NormalizedImportedListing,
} from "./closet-import";
import type { Channel } from "./fees";
import { CATEGORIES, COLORS, CONDITIONS, DEPARTMENTS, MATERIALS } from "./inference";
import { BUCKET } from "./intake";
import { computeDefaultFloor } from "./market-price";
import {
  extractProductImageUrlsFromHtml,
  isPrivateIpAddress,
  isSafePublicUrl,
} from "./reference-photos";
import { supabaseAdmin } from "./supabase/server";

/**
 * Server-side multi-platform closet reconciliation, cross-platform duplicate
 * merging, listing photo pulling, and automatic Closet adoption.
 */

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_IMAGE_BYTES = 10_000_000;
const MAX_HTML_BYTES = 1_500_000;
const POST_CONNECT_SYNC_COOLDOWN_MS = 30 * 60 * 1000;

async function assertPublicDns(hostname: string): Promise<boolean> {
  try {
    const records = await lookup(hostname, { all: true });
    if (!records || records.length === 0) return false;
    return records.every((r) => !isPrivateIpAddress(r.address));
  } catch {
    return false;
  }
}

async function safeFetchBytes(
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
      signal: AbortSignal.timeout(opts.timeoutMs ?? 6_000),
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

async function resolveListingImageUrl(
  photoUrl: string | null | undefined,
  listingUrl: string | null | undefined
): Promise<string[]> {
  const urls: string[] = [];
  if (photoUrl && isSafePublicUrl(photoUrl)) {
    urls.push(photoUrl);
  }
  if (urls.length === 0 && listingUrl && isSafePublicUrl(listingUrl)) {
    const page = await safeFetchBytes(listingUrl, {
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      maxBytes: MAX_HTML_BYTES,
      timeoutMs: 5_000,
    });
    if (page.ok && page.contentType.includes("html")) {
      const html = page.buf.toString("utf8");
      const discovered = extractProductImageUrlsFromHtml(html, page.finalUrl);
      for (const img of discovered.slice(0, 2)) {
        if (!urls.includes(img)) urls.push(img);
      }
    }
  }
  return urls;
}

type EnrichedImportMetadata = {
  title: string;
  brand: string | null;
  category: (typeof CATEGORIES)[number];
  size: string | null;
  color: string | null;
  colorPrimary: (typeof COLORS)[number] | null;
  material: string | null;
  materialPrimary: (typeof MATERIALS)[number] | null;
  condition: (typeof CONDITIONS)[number];
  department: (typeof DEPARTMENTS)[number] | null;
  notes: string | null;
  enriched: boolean;
};

/**
 * Parse a raw marketplace title (including Depop "Brand: ... Size: ... Colour: ..."
 * snippets) into clean structured Closet metadata so imported items never land
 * as blank "unbranded / good / unreviewed" rows.
 */
export async function enrichImportedItemMetadata(
  rawTitle: string,
  channel: Channel
): Promise<EnrichedImportMetadata> {
  const fallbackTitle = rawTitle.trim() || "Untitled listing";
  const fallback: EnrichedImportMetadata = {
    title: fallbackTitle,
    brand: null,
    category: "Other",
    size: null,
    color: null,
    colorPrimary: null,
    material: null,
    materialPrimary: null,
    condition: "good",
    department: null,
    notes: null,
    enriched: false,
  };

  if (!geminiConfigured() || !rawTitle.trim()) return fallback;

  const schema = {
    type: "object",
    additionalProperties: false,
    required: [
      "title",
      "brand",
      "category",
      "size",
      "color",
      "color_primary",
      "material",
      "material_primary",
      "condition",
      "department",
      "notes",
    ],
    properties: {
      title: {
        type: "string",
        description:
          "Clean concise listing title (strip trailing 'Brand: ... Size: ... Colour: ...' metadata clutter and ellipses).",
      },
      brand: {
        type: "string",
        description: "Exact brand name explicitly stated in the title (e.g. 'Cole Haan', 'Alo', 'Oakley', 'Trek', 'HUK', 'Cold Culture'), or empty string if genuinely unbranded.",
      },
      category: { type: "string", enum: [...CATEGORIES] },
      size: {
        type: "string",
        description: "Size or dimensions explicitly in the title (e.g. 'M', 'L', 'XL', 'EU 42', '9x12'), or empty string.",
      },
      color: { type: "string", description: "Color from title (e.g. 'Black', 'Ivory/Cream', 'Navy and Black'), or empty string." },
      color_primary: { type: "string", enum: ["", ...COLORS] },
      material: { type: "string", description: "Material from title (e.g. 'Wool', 'Cotton'), or empty string." },
      material_primary: { type: "string", enum: ["", ...MATERIALS] },
      condition: { type: "string", enum: [...CONDITIONS] },
      department: { type: "string", enum: ["", ...DEPARTMENTS] },
      notes: {
        type: "string",
        description: "One short plain sentence summarizing only explicit facts from the title, or empty string.",
      },
    },
  } as const;

  try {
    const out = await generateGeminiJson<{
      title: string;
      brand: string;
      category: string;
      size: string;
      color: string;
      color_primary: string;
      material: string;
      material_primary: string;
      condition: string;
      department: string;
      notes: string;
    }>({
      model: GEMINI_FAST_MODEL,
      system:
        "Extract structured resale catalog metadata strictly from the provided marketplace listing title. Never invent details not stated or clearly implied by the title. Map 'New with Tags' / 'NWT' / 'BNWT' to condition='nwt', 'Excellent' / 'Like New' to 'excellent', otherwise 'good'. For non-clothing items (bikes, rugs, electronics, office/desk goods), choose the best non-clothing category and set department=''.",
      parts: [{ text: `Channel: ${channel}\nRaw listing title: "${rawTitle.slice(0, 320)}"` }],
      schema: schema as unknown as Record<string, unknown>,
      maxOutputTokens: 350,
      temperature: 0.1,
    });
    const d = out.data;
    const category = CATEGORIES.includes(d.category as (typeof CATEGORIES)[number])
      ? (d.category as (typeof CATEGORIES)[number])
      : "Other";
    const condition = CONDITIONS.includes(d.condition as (typeof CONDITIONS)[number])
      ? (d.condition as (typeof CONDITIONS)[number])
      : "good";
    const colorPrimary = COLORS.includes(d.color_primary as (typeof COLORS)[number])
      ? (d.color_primary as (typeof COLORS)[number])
      : null;
    const materialPrimary = MATERIALS.includes(d.material_primary as (typeof MATERIALS)[number])
      ? (d.material_primary as (typeof MATERIALS)[number])
      : null;
    const department = DEPARTMENTS.includes(d.department as (typeof DEPARTMENTS)[number])
      ? (d.department as (typeof DEPARTMENTS)[number])
      : null;

    return {
      title: d.title?.trim() || fallbackTitle,
      brand: d.brand?.trim() || null,
      category,
      size: d.size?.trim() || null,
      color: d.color?.trim() || null,
      colorPrimary,
      material: d.material?.trim() || null,
      materialPrimary,
      condition,
      department,
      notes: d.notes?.trim() || null,
      enriched: true,
    };
  } catch {
    return fallback;
  }
}

function decodeImageDataUrl(raw: string): Buffer | null {
  const m = raw.match(/^data:image\/(?:jpeg|jpg|png|webp|avif);base64,([A-Za-z0-9+/=]+)$/i);
  if (!m) return null;
  try {
    const buf = Buffer.from(m[1], "base64");
    return buf.byteLength > 500 && buf.byteLength <= MAX_IMAGE_BYTES ? buf : null;
  } catch {
    return null;
  }
}

/**
 * Best-effort download and Storage upload of a marketplace listing's photos
 * (preferring residential-browser captured data URLs, then direct CDN image
 * URLs, then listing-page og:image extraction) so imported/synced items appear
 * with real thumbnails in the Closet table and are immediately ready to cross-list.
 */
export async function pullListingCoverPhoto(input: {
  userId: string;
  itemId: string;
  photoUrl?: string | null;
  photoUrls?: string[];
  photoDataUrls?: string[];
  listingUrl?: string | null;
}): Promise<boolean> {
  try {
    const admin = supabaseAdmin();
    const { data: existingPhotos } = await admin
      .from("photos")
      .select("id")
      .eq("user_id", input.userId)
      .eq("item_id", input.itemId)
      .limit(1);

    if (existingPhotos && existingPhotos.length > 0) return false;

    const rawBuffers: Buffer[] = [];
    for (const dataUrl of (input.photoDataUrls ?? []).slice(0, 4)) {
      const buf = decodeImageDataUrl(dataUrl);
      if (buf) rawBuffers.push(buf);
    }

    if (rawBuffers.length === 0) {
      const candidates: string[] = [];
      for (const u of [input.photoUrl, ...(input.photoUrls ?? [])]) {
        if (u && isSafePublicUrl(u) && !candidates.includes(u)) candidates.push(u);
      }
      if (candidates.length === 0) {
        const discovered = await resolveListingImageUrl(input.photoUrl, input.listingUrl);
        for (const u of discovered) {
          if (!candidates.includes(u)) candidates.push(u);
        }
      }
      for (const imgUrl of candidates.slice(0, 4)) {
        const fetched = await safeFetchBytes(imgUrl, {
          accept: "image/avif,image/webp,image/jpeg,image/png,image/*;q=0.8,*/*;q=0.5",
          maxBytes: MAX_IMAGE_BYTES,
          timeoutMs: 6_000,
        });
        if (fetched.ok) rawBuffers.push(fetched.buf);
      }
    }

    let uploadedCount = 0;
    for (const buf of rawBuffers.slice(0, 4)) {
      let jpeg: Buffer;
      try {
        const meta = await sharp(buf).metadata();
        if (!meta.width || !meta.height || meta.width < 120 || meta.height < 120) continue;
        jpeg = await sharp(buf)
          .rotate()
          .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: 86, mozjpeg: true })
          .toBuffer();
      } catch {
        continue;
      }

      const storagePath = `${input.userId}/${input.itemId}/import-${randomUUID()}.jpg`;
      const { error: uploadErr } = await admin.storage.from(BUCKET).upload(storagePath, jpeg, {
        contentType: "image/jpeg",
        upsert: false,
      });
      if (uploadErr) continue;

      const { error: dbErr } = await admin.from("photos").insert({
        user_id: input.userId,
        item_id: input.itemId,
        storage_path: storagePath,
        role: uploadedCount === 0 ? "hero" : "detail",
        sort_order: uploadedCount,
        bytes: jpeg.byteLength,
      });
      if (!dbErr) {
        uploadedCount += 1;
      } else {
        await admin.storage.from(BUCKET).remove([storagePath]).catch(() => {});
      }
    }
    return uploadedCount > 0;
  } catch {
    return false;
  }
}

export type ReconcileImportOutcome = {
  imported: number;
  matched: number;
  adopted: number;
  photosPulled: number;
};

/**
 * Reconcile scraped listings from one marketplace against the seller's Closet:
 *   1. Upserts every listing into `external_listings`.
 *   2. Matches against existing Closet rows by same-channel URL/ID first, then
 *      high-precision cross-platform title overlap (merging duplicates from eBay,
 *      Facebook Marketplace, Depop, Poshmark, Mercari, Vinted, and Grailed onto
 *      the same Closet row!).
 *   3. When `autoAdopt` is true, creates new Closet items for unmatched active
 *      listings with live marketplace rows attached and pulls listing cover photos
 *      so they appear immediately in the main Closet table ready to cross-list.
 */
export async function reconcileAndAdoptImportedListings(input: {
  userId: string;
  channel: Channel;
  normalized: NormalizedImportedListing[];
  autoAdopt?: boolean;
  nowIso?: string;
}): Promise<ReconcileImportOutcome> {
  const admin = supabaseAdmin();
  const { userId, channel, normalized } = input;
  const autoAdopt = input.autoAdopt !== false;
  const now = input.nowIso ?? new Date().toISOString();

  const rows = normalized.map((l) => ({
    user_id: userId,
    channel,
    external_id: l.external_id,
    url: l.url,
    title: l.title,
    price: l.price,
    photo_url: l.photo_url,
    status: l.status,
    raw: l.raw,
    last_seen_at: now,
  }));

  if (rows.length > 0) {
    const { error: upsertErr } = await admin
      .from("external_listings")
      .upsert(rows, { onConflict: "user_id,channel,external_id" });

    if (upsertErr) {
      await admin.from("channel_syncs").upsert({
        user_id: userId,
        channel,
        last_sync_at: now,
        found: 0,
        error: upsertErr.message,
      });
      throw upsertErr;
    }
  }

  let matched = 0;
  let adopted = 0;
  let photosPulled = 0;

  if (rows.length === 0) {
    return { imported: 0, matched: 0, adopted: 0, photosPulled: 0 };
  }

  const [{ data: itemRows }, { data: listingRows }, { data: photoRows }, { data: identityRow }] =
    await Promise.all([
      admin
        .from("items")
        .select("id, title, brand, list_price, status")
        .eq("user_id", userId),
      admin
        .from("listings")
        .select("id, item_id, channel, external_id, url, title, status, price, posted_at")
        .eq("user_id", userId),
      admin.from("photos").select("item_id").eq("user_id", userId),
      admin
        .from("seller_identities")
        .select("default_floor_pct")
        .eq("user_id", userId)
        .maybeSingle(),
    ]);

  const rawFloorPct = (identityRow as { default_floor_pct?: number | null } | null)?.default_floor_pct;
  const defaultFloorPct =
    typeof rawFloorPct === "number" &&
    (rawFloorPct === 0 || (rawFloorPct >= 40 && rawFloorPct <= 99))
      ? rawFloorPct
      : 0;

  const itemsWithPhotos = new Set<string>(
    ((photoRows ?? []) as Array<{ item_id: string }>).map((p) => p.item_id)
  );

  // Indexes for fast same-channel exact lookup + cross-platform candidate matching.
  const sameChannelByExternalId = new Map<string, string>();
  const sameChannelByUrl = new Map<string, string>();
  const listingByItemAndChannel = new Map<
    string,
    {
      id: string;
      url: string | null;
      status: string;
      external_id: string | null;
      posted_at: string | null;
    }
  >();
  const titlesByItemId = new Map<string, string[]>();

  for (const l of (listingRows ?? []) as Array<{
    id: string;
    item_id: string;
    channel: Channel;
    external_id: string | null;
    url: string | null;
    title: string | null;
    status: string;
    posted_at: string | null;
  }>) {
    listingByItemAndChannel.set(`${l.item_id}:${l.channel}`, {
      id: l.id,
      url: l.url,
      status: l.status,
      external_id: l.external_id,
      posted_at: l.posted_at ?? null,
    });
    if (l.title) {
      const arr = titlesByItemId.get(l.item_id) ?? [];
      arr.push(l.title);
      titlesByItemId.set(l.item_id, arr);
    }
    if (l.channel === channel) {
      if (l.external_id) sameChannelByExternalId.set(l.external_id, l.item_id);
      if (l.url) {
        sameChannelByUrl.set(l.url, l.item_id);
        const derived = deriveExternalIdFromUrl(l.url, channel);
        if (derived) sameChannelByExternalId.set(derived, l.item_id);
      }
    }
  }

  const candidates: CrossPlatformCandidateItem[] = (
    (itemRows ?? []) as Array<{
      id: string;
      title: string;
      brand: string | null;
      list_price: number | string | null;
      status: string;
    }>
  ).map((it) => ({
    id: it.id,
    title: it.title,
    brand: it.brand,
    listPrice:
      it.list_price === null || it.list_price === undefined ? null : Number(it.list_price),
    listingTitles: titlesByItemId.get(it.id) ?? [],
  }));

  const itemStatusById = new Map<string, string>(
    ((itemRows ?? []) as Array<{ id: string; status: string }>).map((it) => [it.id, it.status])
  );

  // Pull cover photos for up to 15 newly matched/adopted items per sync run to
  // keep serverless callback latency crisp.
  const MAX_PHOTOS_PER_SYNC = 15;
  const photoJobs: Array<{
    itemId: string;
    photoUrl: string | null;
    photoUrls: string[];
    photoDataUrls: string[];
    listingUrl: string | null;
  }> = [];

  const extractRawPhotos = (raw: Record<string, unknown> | null) => {
    const photoUrls = Array.isArray(raw?.photo_urls)
      ? raw.photo_urls.filter((u): u is string => typeof u === "string" && /^https?:\/\//i.test(u))
      : [];
    const photoDataUrls = Array.isArray(raw?.photo_data_urls)
      ? raw.photo_data_urls.filter((u): u is string => typeof u === "string" && u.startsWith("data:image/"))
      : typeof raw?.photo_data_url === "string" && raw.photo_data_url.startsWith("data:image/")
        ? [raw.photo_data_url]
        : [];
    return { photoUrls, photoDataUrls };
  };

  const postedAtByExternalId = new Map<string, string | null>(
    normalized.map((l) => [l.external_id, l.posted_at ?? null])
  );

  for (const row of rows) {
    const importedPostedAt = postedAtByExternalId.get(row.external_id) ?? null;
    let matchedItemId: string | null =
      sameChannelByExternalId.get(row.external_id) ??
      (row.url ? sameChannelByUrl.get(row.url) ?? null : null);

    if (!matchedItemId && row.url) {
      const derived = deriveExternalIdFromUrl(row.url, channel);
      if (derived) matchedItemId = sameChannelByExternalId.get(derived) ?? null;
    }

    if (!matchedItemId) {
      const cross = findCrossPlatformMatch(
        { external_id: row.external_id, title: row.title, price: row.price },
        candidates
      );
      matchedItemId = cross.itemId;
    }

    if (matchedItemId) {
      await admin
        .from("external_listings")
        .update({ item_id: matchedItemId, matched_at: now })
        .eq("user_id", userId)
        .eq("channel", channel)
        .eq("external_id", row.external_id);

      matched += 1;

      const existingListing = listingByItemAndChannel.get(`${matchedItemId}:${channel}`);
      if (existingListing) {
        const patch: Record<string, unknown> = { last_synced_at: now };
        if (!existingListing.url && row.url) patch.url = row.url;
        if (!existingListing.external_id && row.external_id) patch.external_id = row.external_id;
        if (row.price !== null && row.price > 0) {
          patch.market_price = row.price;
          patch.market_price_at = now;
        }
        if (row.status === "active" && existingListing.status === "draft") patch.status = "live";
        if (row.status === "ended" && existingListing.status === "live") patch.status = "ended";
        if (importedPostedAt) {
          const existingMs = existingListing.posted_at ? Date.parse(existingListing.posted_at) : Number.NaN;
          const importedMs = Date.parse(importedPostedAt);
          if (Number.isFinite(importedMs) && (!Number.isFinite(existingMs) || importedMs < existingMs)) {
            patch.posted_at = importedPostedAt;
            existingListing.posted_at = importedPostedAt;
          }
        }

        await admin
          .from("listings")
          .update(patch)
          .eq("id", existingListing.id)
          .eq("user_id", userId);

        if (patch.status === "live" && itemStatusById.get(matchedItemId) !== "sold") {
          await admin
            .from("items")
            .update({ status: "listed" })
            .eq("id", matchedItemId)
            .eq("user_id", userId)
            .neq("status", "sold");
        }
      } else if (row.status !== "ended") {
        // Cross-platform merge! Attach this second marketplace directly onto the
        // existing Closet row so one row displays e.g. eBay + Facebook + Depop.
        const itemSold = itemStatusById.get(matchedItemId) === "sold";
        const listingStatus =
          row.status === "sold" || itemSold ? "sold" : "live";
        const listingPostedAt = importedPostedAt ?? now;

        const { data: createdListing } = await admin
          .from("listings")
          .upsert(
            {
              user_id: userId,
              item_id: matchedItemId,
              channel,
              external_id: row.external_id,
              url: row.url,
              title: row.title,
              price: row.price ?? 0,
              market_price: row.price ?? null,
              market_price_at: row.price ? now : null,
              status: listingStatus,
              posted_at: listingPostedAt,
              posted_via: "imported",
              last_synced_at: now,
            },
            { onConflict: "item_id,channel" }
          )
          .select("id")
          .maybeSingle();

        if (createdListing?.id) {
          listingByItemAndChannel.set(`${matchedItemId}:${channel}`, {
            id: createdListing.id as string,
            url: row.url,
            status: listingStatus,
            external_id: row.external_id,
            posted_at: listingPostedAt,
          });
        }
        if (listingStatus === "live" && !itemSold) {
          await admin
            .from("items")
            .update({ status: "listed" })
            .eq("id", matchedItemId)
            .eq("user_id", userId)
            .neq("status", "sold");
        }
      }

      if (row.title) {
        const cand = candidates.find((c) => c.id === matchedItemId);
        if (cand) cand.listingTitles = [...(cand.listingTitles ?? []), row.title];
      }
      const rawPhotos = extractRawPhotos(row.raw);
      if (
        !itemsWithPhotos.has(matchedItemId) &&
        (row.photo_url || row.url || rawPhotos.photoUrls.length > 0 || rawPhotos.photoDataUrls.length > 0)
      ) {
        photoJobs.push({
          itemId: matchedItemId,
          photoUrl: row.photo_url,
          photoUrls: rawPhotos.photoUrls,
          photoDataUrls: rawPhotos.photoDataUrls,
          listingUrl: row.url,
        });
        itemsWithPhotos.add(matchedItemId);
      }
      continue;
    }

    // Unmatched listing: auto-adopt into the main Closet table with enriched
    // structured metadata (brand, size, color, material, category, condition)
    // so it's immediately clean and ready to cross-list across other platforms.
    if (!autoAdopt || row.status === "ended") continue;

    const { data: skuRow } = await admin.rpc("next_sku", { p_user: userId });
    const rawTitle = row.title?.trim() || row.external_id || "Untitled listing";
    const meta = await enrichImportedItemMetadata(rawTitle, channel);
    const title = meta.title || rawTitle;
    const isSold = row.status === "sold";
    const floorPrice =
      row.price && row.price > 0
        ? computeDefaultFloor(row.price, defaultFloorPct)
        : defaultFloorPct === 0
          ? 0
          : null;

    const { data: newItem, error: itemErr } = await admin
      .from("items")
      .insert({
        user_id: userId,
        sku: (skuRow as string | null) ?? "CL-0001",
        title,
        brand: meta.brand,
        category: meta.category,
        size: meta.size,
        color: meta.color,
        color_primary: meta.colorPrimary,
        material: meta.material,
        material_primary: meta.materialPrimary,
        condition: meta.condition,
        department: meta.department,
        notes: meta.notes,
        status: isSold ? "sold" : "listed",
        review_state: meta.enriched ? "confirmed" : "unreviewed",
        list_price: row.price ?? null,
        floor_price: floorPrice,
        source: `imported from ${channel}`,
      })
      .select("id")
      .single();

    if (itemErr || !newItem?.id) continue;

    const newItemId = newItem.id as string;
    const adoptedPostedAt = importedPostedAt ?? now;
    const { data: newListing } = await admin
      .from("listings")
      .upsert(
        {
          user_id: userId,
          item_id: newItemId,
          channel,
          external_id: row.external_id,
          url: row.url,
          title: row.title,
          price: row.price ?? 0,
          market_price: row.price ?? null,
          market_price_at: row.price ? now : null,
          status: isSold ? "sold" : "live",
          posted_at: adoptedPostedAt,
          posted_via: "imported",
          last_synced_at: now,
        },
        { onConflict: "item_id,channel" }
      )
      .select("id")
      .maybeSingle();

    await admin
      .from("external_listings")
      .update({ item_id: newItemId, matched_at: now })
      .eq("user_id", userId)
      .eq("channel", channel)
      .eq("external_id", row.external_id);

    adopted += 1;
    itemStatusById.set(newItemId, isSold ? "sold" : "listed");
    sameChannelByExternalId.set(row.external_id, newItemId);
    if (row.url) sameChannelByUrl.set(row.url, newItemId);
    if (newListing?.id) {
      listingByItemAndChannel.set(`${newItemId}:${channel}`, {
        id: newListing.id as string,
        url: row.url,
        status: isSold ? "sold" : "live",
        external_id: row.external_id,
        posted_at: adoptedPostedAt,
      });
    }
    candidates.push({
      id: newItemId,
      title,
      brand: meta.brand,
      listPrice: row.price,
      listingTitles: row.title ? [row.title] : [],
    });

    const rawPhotos = extractRawPhotos(row.raw);
    if (
      row.photo_url ||
      row.url ||
      rawPhotos.photoUrls.length > 0 ||
      rawPhotos.photoDataUrls.length > 0
    ) {
      photoJobs.push({
        itemId: newItemId,
        photoUrl: row.photo_url,
        photoUrls: rawPhotos.photoUrls,
        photoDataUrls: rawPhotos.photoDataUrls,
        listingUrl: row.url,
      });
      itemsWithPhotos.add(newItemId);
    }
  }

  // Pull cover photos in small parallel batches (3 at a time) so imported Closet
  // rows immediately show real product thumbnails.
  const cappedPhotos = photoJobs.slice(0, MAX_PHOTOS_PER_SYNC);
  for (let i = 0; i < cappedPhotos.length; i += 3) {
    const batch = cappedPhotos.slice(i, i + 3);
    const results = await Promise.all(
      batch.map((job) =>
        pullListingCoverPhoto({
          userId,
          itemId: job.itemId,
          photoUrl: job.photoUrl,
          photoUrls: job.photoUrls,
          photoDataUrls: job.photoDataUrls,
          listingUrl: job.listingUrl,
        })
      )
    );
    photosPulled += results.filter(Boolean).length;
  }

  return {
    imported: rows.length,
    matched,
    adopted,
    photosPulled,
  };
}

/**
 * Automatically enqueue a read-only `import_closet` task right after a
 * marketplace flips to `connected` in Vault, so the seller's active listings on
 * that platform flow straight into Closet with zero extra clicks.
 */
export async function maybeQueuePostConnectClosetImport(
  admin: ReturnType<typeof supabaseAdmin>,
  userId: string,
  channel: Channel
): Promise<boolean> {
  if (!isImportableChannel(channel)) return false;

  const cutoffMs = Date.now() - POST_CONNECT_SYNC_COOLDOWN_MS;
  const { data: recent } = await admin
    .from("node_tasks")
    .select("id, status, requested_at")
    .eq("user_id", userId)
    .eq("kind", "import_closet")
    .eq("channel", channel)
    .order("requested_at", { ascending: false })
    .limit(5);

  const alreadyFresh = ((recent ?? []) as Array<{ status: string; requested_at: string | null }>).some(
    (row) => {
      if (row.status === "queued" || row.status === "running") return true;
      if (row.status === "done" && row.requested_at) {
        const ts = Date.parse(row.requested_at);
        if (Number.isFinite(ts) && ts >= cutoffMs) return true;
      }
      return false;
    }
  );

  if (alreadyFresh) return false;

  const { error } = await admin.from("node_tasks").insert({
    user_id: userId,
    kind: "import_closet",
    channel,
    payload: {
      url: buildSellerClosetUrl(channel),
      handle: null,
      autoAdopt: true,
      source: "post_connect",
    },
    status: "queued",
  });
  return !error;
}
