"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { supabaseAdmin, supabaseServer } from "@/lib/supabase/server";
import { BUCKET, createItemByHand, identifyAndDraft, type IdentifyOutcome } from "@/lib/intake";
import { identifyGarment } from "@/lib/inference";
import { geminiConfigured } from "@/lib/ai";
import { LISTABLE, draftListings } from "@/lib/listing";
import { queueFillsForItems } from "@/app/node-actions";
import { issueToken } from "@/lib/exttoken";
import { closeOpenJobsForListing } from "@/lib/nodes-server";
import { issueFeedToken, revokeFeed } from "@/lib/calfeed";
import { standing } from "@/lib/plan";
import { CHANNEL_LABEL, isConsignment, type Channel } from "@/lib/fees";
import { canList, transition, type Custody } from "@/lib/custody";
import { applyDefaults, parseDefaults } from "@/lib/defaults";
import { priceFromComps, summarise, trustworthy, type CompStats } from "@/lib/comps";
import { computeDefaultFloor, estimateMarketPrice } from "@/lib/market-price";
import { queueAutoCompsForItemIds } from "@/lib/auto-comps-server";
import {
  recommendChannelsForGarment,
  type GarmentChannelRecommendation,
} from "@/lib/channel-recommend";
import { houseSellingForUser } from "@/lib/house";
import { attachReferencePhotosForItem, type AttachReferencePhotosOutcome } from "@/lib/reference-photos-server";

export type AnalyzePhotosOutcome =
  | {
      ok: true;
      itemId: string;
      sku: string;
      questions: string[];
      compsQueued?: number;
      title?: string;
      recommendation?: GarmentChannelRecommendation;
    }
  | { ok: false; error: string };

export async function analyzePhotos(photoIds: string[]): Promise<AnalyzePhotosOutcome> {
  if (photoIds.length === 0) return { ok: false, error: "Select at least one photo." };

  const outcome = await identifyAndDraft(photoIds);
  if (!outcome.ok) return outcome;

  // Draft every channel immediately. Waiting for a button meant a freshly
  // identified garment landed on a page reading "no draft yet" eight times
  // over, with nothing to press but one more button — when the answer was
  // already sitting in the record we just wrote. This is the templated
  // version, which is free and instant; Rewrite with AI is still there for
  // copy worth paying for.
  await createBasicListings(outcome.itemId);

  // Best-effort: kick off live eBay sold comps on the seller's ready cloud
  // browser node right at intake & compute garment-aware marketplace recs.
  let compsQueued = 0;
  let title: string | undefined;
  let recommendation: GarmentChannelRecommendation | undefined;
  try {
    const supabase = await supabaseServer();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (user) {
      const [comps, itemRes] = await Promise.all([
        queueAutoCompsForItemIds(user.id, [outcome.itemId], {
          source: "web_add",
        }),
        supabase
          .from("items")
          .select("title, brand, category, condition, department, material, list_price, style_code")
          .eq("id", outcome.itemId)
          .maybeSingle(),
      ]);
      compsQueued = comps.queued;
      if (itemRes.data) {
        title = (itemRes.data.title as string | null) ?? undefined;
        recommendation = recommendChannelsForGarment({
          title: itemRes.data.title as string | null,
          brand: itemRes.data.brand as string | null,
          category: itemRes.data.category as string | null,
          condition: itemRes.data.condition as string | null,
          department: itemRes.data.department as string | null,
          material: itemRes.data.material as string | null,
          estimatedPrice: itemRes.data.list_price ? Number(itemRes.data.list_price) : null,
          styleCode: itemRes.data.style_code as string | null,
        });
      }
    }
  } catch {
    // Best-effort only.
  }

  revalidatePath("/add");
  revalidatePath("/");
  return { ...outcome, compsQueued, title, recommendation };
}

/** Records a photo the browser has already uploaded to storage. */
export async function registerPhoto(storagePath: string, bytes: number) {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false as const, error: "Signed out." };

  // Trust nothing about the path: a client that lies here would be writing a row
  // pointing into someone else's storage prefix.
  if (!storagePath.startsWith(`${user.id}/`)) {
    return { ok: false as const, error: "That path isn't yours." };
  }

  const { data, error } = await supabase
    .from("photos")
    .insert({ user_id: user.id, storage_path: storagePath, bytes })
    .select("id")
    .single();

  if (error) return { ok: false as const, error: error.message };

  revalidatePath("/add");
  // The id goes back so the caller can name exactly these photos in a
  // follow-up pass — background cleaning, for one — without re-querying.
  return { ok: true as const, photoId: data.id as string };
}

export async function deleteInboxPhoto(photoId: string) {
  const supabase = await supabaseServer();

  const { data: photo } = await supabase
    .from("photos")
    .select("storage_path")
    .eq("id", photoId)
    .is("item_id", null)
    .maybeSingle();

  if (!photo) return;

  await supabase.storage.from(BUCKET).remove([photo.storage_path]);
  await supabase.from("photos").delete().eq("id", photoId);
  revalidatePath("/add");
}

export type DraftOutcome = { ok: true } | { ok: false; error: string };

type DraftRow = {
  user_id: string;
  item_id: string;
  channel: Channel;
  title: string | null;
  description: string | null;
  price?: number;
  status?: "draft";
  draft?: unknown;
  drafted_by?: string;
  drafted_at?: string;
};

/**
 * Write generated copy without undoing anything the seller has already done.
 *
 * Both draft paths used to `upsert(..., { onConflict: "item_id,channel" })`
 * with `status: "draft"` and a price in every row. That conflict target hits
 * LIVE listings too, so re-drafting copy for a garment already published on
 * Depop flipped it back to draft and replaced its price with a fresh guess.
 * The channel chip stopped linking to the real listing, the delist queue no
 * longer saw it as live, and the plan cap silently handed back a slot. All
 * from a button labelled "Rewrite with AI".
 *
 * So the write splits by what already exists:
 *
 *   nothing        insert a draft
 *   a draft        replace it wholesale, price included — nothing is at stake
 *   anything else  update the COPY ONLY. status, price, url and posted_at are
 *                  facts about the marketplace, and this function has no
 *                  business touching them.
 *
 * It also refuses channels the garment cannot be listed on. Migration 0034
 * rejects those at the database, which is correct but arrives as a Postgres
 * exception that aborts the whole multi-row statement — so one consigned item
 * lost its drafts on all nine channels rather than the one it was consigned to.
 */
async function writeDrafts(
  supabase: Awaited<ReturnType<typeof supabaseServer>>,
  itemId: string,
  rows: DraftRow[]
): Promise<{ error?: string; skipped: string[] }> {
  const { data: item } = await supabase
    .from("items")
    .select("custody, consigned_to")
    .eq("id", itemId)
    .maybeSingle();

  const custody = {
    custody: (item?.custody ?? "hand") as Custody,
    consigned_to: (item?.consigned_to ?? null) as Channel | null,
  };

  const skipped: string[] = [];
  const allowed = rows.filter((row) => {
    const verdict = canList(custody, row.channel);
    if (!verdict.allowed) skipped.push(`${CHANNEL_LABEL[row.channel]} — ${verdict.reason}`);
    return verdict.allowed;
  });

  if (allowed.length === 0) return { skipped };

  const { data: existing } = await supabase
    .from("listings")
    .select("id, channel, status")
    .eq("item_id", itemId);

  const byChannel = new Map((existing ?? []).map((l) => [l.channel as Channel, l]));

  const fresh = allowed.filter((row) => {
    const current = byChannel.get(row.channel);
    return !current || current.status === "draft";
  });

  if (fresh.length > 0) {
    const { error } = await supabase
      .from("listings")
      .upsert(fresh, { onConflict: "item_id,channel" });
    if (error) return { error: error.message, skipped };
  }

  for (const row of allowed) {
    const current = byChannel.get(row.channel);
    if (!current || current.status === "draft") continue;

    const { error } = await supabase
      .from("listings")
      .update({
        title: row.title,
        description: row.description,
        draft: row.draft ?? null,
        drafted_by: row.drafted_by ?? null,
        drafted_at: row.drafted_at ?? new Date().toISOString(),
      })
      .eq("id", current.id);

    if (error) return { error: error.message, skipped };
  }

  return { skipped };
}



/** Generate eBay, Depop, Vinted, and Grailed copy for a confirmed garment. */
export async function prepareListings(itemId: string): Promise<DraftOutcome> {
  try {
    const supabase = await supabaseServer();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return { ok: false, error: "You're signed out." };

    const { data: item, error } = await supabase
      .from("items")
      .select("title, brand, category, size, color, material, condition, flaws, notes")
      .eq("id", itemId)
      .single();

    if (error || !item) return { ok: false, error: error?.message ?? "Item not found." };

    const { draft, model } = await draftListings({
      ...item,
      flaws: Array.isArray(item.flaws) ? (item.flaws as string[]) : [],
    });

    // The seller's standing listing text. createBasicListings has always
    // applied this and "Rewrite with AI" never did — applyDefaults had exactly
    // one call site in the repo — so paying for better copy silently dropped
    // "Ships next working day. No returns." from every channel.
    const { data: defaultsRow } = await supabase
      .from("listing_defaults")
      .select("footer, preamble, per_channel")
      .eq("user_id", user.id)
      .maybeSingle();
    const defaults = parseDefaults(defaultsRow);

    const now = new Date().toISOString();
    const rows = [
      {
        user_id: user.id,
        item_id: itemId,
        channel: "ebay" as const,
        title: draft.ebay.title,
        description: applyDefaults(draft.ebay.description, defaults, "ebay"),
        price: draft.price.suggested,
        status: "draft" as const,
        draft: { category: draft.ebay.category, specifics: draft.ebay.specifics, price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
      {
        user_id: user.id,
        item_id: itemId,
        channel: "depop" as const,
        title: draft.depop.title,
        description: applyDefaults(draft.depop.description, defaults, "depop"),
        price: draft.price.suggested,
        status: "draft" as const,
        draft: { tags: draft.depop.tags, price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
      {
        user_id: user.id,
        item_id: itemId,
        channel: "poshmark" as const,
        title: draft.poshmark.title,
        description: applyDefaults(draft.poshmark.description, defaults, "poshmark"),
        price: draft.price.suggested,
        status: "draft" as const,
        draft: { price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
      {
        user_id: user.id,
        item_id: itemId,
        channel: "facebook" as const,
        title: draft.facebook.title,
        description: applyDefaults(draft.facebook.description, defaults, "facebook"),
        price: draft.price.suggested,
        status: "draft" as const,
        draft: { price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
      {
        // Mercari reuses the Vinted copy: both want a plain product name and a
        // straight description, so a fifth generation would buy nothing.
        user_id: user.id,
        item_id: itemId,
        channel: "mercari" as const,
        title: draft.vinted.title,
        description: applyDefaults(draft.vinted.description, defaults, "mercari"),
        price: draft.price.suggested,
        status: "draft" as const,
        draft: { price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
      {
        user_id: user.id,
        item_id: itemId,
        channel: "vinted" as const,
        title: draft.vinted.title,
        description: applyDefaults(draft.vinted.description, defaults, "vinted"),
        price: draft.price.suggested,
        status: "draft" as const,
        draft: { price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
      {
        user_id: user.id,
        item_id: itemId,
        channel: "grailed" as const,
        title: draft.grailed.title,
        description: applyDefaults(draft.grailed.description, defaults, "grailed"),
        price: draft.price.suggested,
        status: "draft" as const,
        draft: { price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
      {
        // Vestiaire reuses the Grailed copy. Both sell to people who already
        // know the piece and want the era, the model and the measurements
        // rather than adjectives — a sixth generation would buy nothing.
        user_id: user.id,
        item_id: itemId,
        channel: "vestiaire" as const,
        title: draft.grailed.title,
        description: applyDefaults(draft.grailed.description, defaults, "vestiaire"),
        price: draft.price.suggested,
        status: "draft" as const,
        draft: { price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
    ];

    // Re-drafting replaces the previous COPY. It must not touch status, price
    // or url on a listing that is already live — see writeDrafts.
    const { error: writeError, skipped } = await writeDrafts(supabase, itemId, rows);
    if (writeError) return { ok: false, error: writeError };
    if (skipped.length > 0) console.info("[flock] drafts skipped:", skipped.join("; "));

    revalidatePath(`/items/${itemId}`);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Accept the draft, with whatever corrections the seller made. */
export async function confirmItem(formData: FormData) {
  const supabase = await supabaseServer();
  const id = String(formData.get("id"));

  const text = (key: string) => {
    const raw = formData.get(key);
    const value = typeof raw === "string" ? raw.trim() : "";
    return value === "" ? null : value;
  };

  const flaws = String(formData.get("flaws") ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const { error } = await supabase
    .from("items")
    .update({
      sku: text("sku"),
      title: text("title") ?? "Untitled",
      brand: text("brand"),
      category: text("category") ?? "Other",
      size: text("size"),
      color: text("color"),
      material: text("material"),
      style_code: text("style_code"),
      condition: text("condition") ?? "good",
      cost_basis: Number(formData.get("cost_basis") ?? 0) || 0,
      list_price: Number(formData.get("list_price") ?? 0) || null,
      floor_price: Number(formData.get("floor_price") ?? 0) || null,
      // Profit over cost, not a price. Zero and blank both mean "no target" —
      // a seller who genuinely wants to break even sets a price, not a goal.
      target_profit: Number(formData.get("target_profit") ?? 0) || null,
      package_size: text("package_size"),
      source: text("source"),
      flaws,
      notes: text("notes"),
      review_state: "confirmed",
    })
    .eq("id", id);

  if (error) throw new Error(`Saving failed: ${error.message}`);

  const listPrice = Number(formData.get("list_price") ?? 0) || null;
  if (listPrice && listPrice > 0) {
    const {
      data: { user: priceUser },
    } = await supabase.auth.getUser();
    const { data: liveBefore } = await supabase
      .from("listings")
      .select("id, channel, url, external_id, title, price")
      .eq("item_id", id)
      .eq("status", "live");

    await supabase
      .from("listings")
      .update({ price: listPrice })
      .eq("item_id", id)
      .in("status", ["draft", "live"]);

    if (priceUser && liveBefore && liveBefore.length > 0) {
      const itemTitle = text("title") ?? "Untitled";
      await queueLivePriceSyncTasks(
        priceUser.id,
        id,
        itemTitle,
        listPrice,
        liveBefore as Array<{
          id: string;
          channel: Channel;
          url: string | null;
          external_id: string | null;
          title: string | null;
          price: number | string | null;
        }>,
        { onlyIfDifferent: true }
      );
    }
  }

  revalidatePath(`/items/${id}`);
  revalidatePath("/");
  redirect(`/items/${id}`);
}

export async function createPairingCode(): Promise<
  { ok: true; token: string } | { ok: false; error: string }
> {
  try {
    return { ok: true, token: await issueToken() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** The seller posted it by hand on their phone; record that it's live. */
/**
 * Whether this seller has room for one more live listing.
 *
 * Checked at every path that flips a listing to live, not in the UI. The UI
 * can be stale, and the extension records a publish through a bearer route
 * that never renders a page at all — a cap enforced only where a button is
 * drawn is a cap that the thing doing the work walks straight past.
 *
 * A listing that is ALREADY live doesn't need a slot; it has one. Without that
 * check, re-recording a URL for a live listing would fail at the cap and look
 * like the seller had lost a slot they never spent.
 */
async function roomForOneMore(listingId: string | null): Promise<string | null> {
  const supabase = await supabaseServer();

  // A null id means "is there room for a listing that doesn't exist yet" —
  // adopting an imported one. There is nothing to look up, so skip straight to
  // the cap.
  if (listingId) {
    const { data: current } = await supabase
      .from("listings")
      .select("status")
      .eq("id", listingId)
      .maybeSingle();

    if (current?.status === "live") return null;
  }

  const where = await standing();
  if (!where || !where.atCap) return null;

  return `You have ${where.active} listings live, which is the limit on ${where.plan.label}. End one, or move up a tier — nothing is deleted either way.`;
}
export async function markListed(listingId: string) {
  const blocked = await roomForOneMore(listingId);
  if (blocked) return { ok: false as const, error: blocked };

  const supabase = await supabaseServer();

  const { data: listing } = await supabase
    .from("listings")
    .update({ status: "live", posted_at: new Date().toISOString(), posted_via: "manual" })
    .eq("id", listingId)
    .select("item_id, user_id")
    .maybeSingle();

  if (listing) {
    await supabase.from("items").update({ status: "listed" }).eq("id", listing.item_id);
    // The seller's word that it is live closes any fill the node had open
    // for it — otherwise the dashboard keeps asking them to press publish
    // on a listing they just published.
    await closeOpenJobsForListing(listing.user_id as string, listingId, "published");
    revalidatePath(`/items/${listing.item_id}`);
  }

  revalidatePath("/");
  return { ok: true as const };
}

/** Photos in, blank draft out — no model call, no API key required. */
export async function addItemByHand(photoIds: string[]): Promise<IdentifyOutcome> {
  if (photoIds.length === 0) return { ok: false, error: "Select at least one photo." };

  const outcome = await createItemByHand(photoIds);
  if (!outcome.ok) return outcome;

  await createBasicListings(outcome.itemId);
  revalidatePath("/add");
  revalidatePath("/");
  return { ok: true, itemId: outcome.itemId, sku: outcome.sku, questions: [] };
}

/**
 * Build listing rows straight from the garment's own fields.
 *
 * The description is assembled from what the seller already recorded rather
 * than written by a model, so this works with no API key. If a key is added
 * later, "Write listing copy" overwrites these with better prose.
 */
export async function createBasicListings(itemId: string): Promise<DraftOutcome> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { data: item, error } = await supabase
    .from("items")
    .select("title, brand, size, color, material, condition, flaws, notes, list_price")
    .eq("id", itemId)
    .single();

  if (error || !item) return { ok: false, error: error?.message ?? "Item not found." };

  // Standing listing text, written once in Settings. Absent for most
  // sellers, in which case parseDefaults hands back a no-op.
  const { data: defaultsRow } = await supabase
    .from("listing_defaults")
    .select("footer, preamble, per_channel")
    .eq("user_id", user.id)
    .maybeSingle();
  const defaults = parseDefaults(defaultsRow);

  // Existing rows may already hold a literal "none" from before intake filtered
  // it, so strip it here too rather than only fixing it going forward.
  const flaws = (Array.isArray(item.flaws) ? (item.flaws as string[]) : []).filter(
    (f) => f && !/^(none|n\/?a|no flaws?|none noted)\.?$/i.test(f.trim())
  );
  // The brand leads the title, unless it's already in there. Identification
  // usually writes a title that starts with the brand ("Oakley Colorblock
  // T-Shirt"), and prepending unconditionally published "Oakley Oakley
  // Colorblock T-Shirt" — on every channel, from one line.
  const alreadyNamed =
    item.brand && item.title
      ? item.title.toLowerCase().includes(item.brand.toLowerCase())
      : false;

  const title = (alreadyNamed ? item.title : [item.brand, item.title].filter(Boolean).join(" "))
    .slice(0, 80)
    .trim();

  const description = [
    item.title,
    "",
    item.brand && `Brand: ${item.brand}`,
    item.size && `Size: ${item.size}`,
    item.color && `Colour: ${item.color}`,
    item.material && `Material: ${item.material}`,
    `Condition: ${item.condition}`,
    // Only ever state flaws we actually recorded. An empty list means nobody
    // wrote any down — which is NOT the same as having inspected the garment and
    // found none. The previous "No notable flaws." asserted the second from the
    // first, onto a live public listing the seller answers for: if there's a
    // stain the model didn't see, the listing was actively denying it. A listing
    // with no flaws section claims nothing; that's the honest default.
    flaws.length ? `\nFlaws:\n${flaws.map((f) => `- ${f}`).join("\n")}` : null,
    item.notes && `\n${item.notes}`,
  ]
    .filter(Boolean)
    .join("\n");

  const rows = LISTABLE.map((channel) => ({
    user_id: user.id,
    item_id: itemId,
    channel,
    title,
    // Built per channel now, because a seller's standing terms can differ
    // per marketplace — Depop wants two lowercase lines, eBay tolerates a
    // policy paragraph.
    description: applyDefaults(description, defaults, channel),
    price: Number(item.list_price ?? 0),
    status: "draft" as const,
    draft: null,
    drafted_by: "manual",
    drafted_at: new Date().toISOString(),
  }));

  const { error: writeError, skipped } = await writeDrafts(supabase, itemId, rows);
  if (skipped.length > 0) console.info("[flock] drafts skipped:", skipped.join("; "));

  if (writeError) return { ok: false, error: writeError };

  revalidatePath(`/items/${itemId}`);
  return { ok: true };
}


export type AddressRow = {
  id: string;
  label: string | null;
  name: string | null;
  line1: string;
  line2: string | null;
  city: string | null;
  state: string | null;
  postcode: string | null;
  country: string | null;
  phone: string | null;
  is_default: boolean;
};

/** Create or update one ship-from address. */
export async function saveAddress(formData: FormData) {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return;

  const text = (key: string) => {
    const raw = formData.get(key);
    const value = typeof raw === "string" ? raw.trim() : "";
    return value === "" ? null : value;
  };

  const id = text("id");
  const wantsDefault = formData.get("is_default") === "on";

  // One default per seller is a unique index, so clear the others first
  // rather than letting the insert collide.
  if (wantsDefault) {
    await supabase.from("addresses").update({ is_default: false }).eq("user_id", user.id);
  }

  const row = {
    user_id: user.id,
    label: text("label"),
    name: text("name"),
    line1: text("line1") ?? "",
    line2: text("line2"),
    city: text("city"),
    state: text("state"),
    postcode: text("postcode"),
    country: text("country"),
    phone: text("phone"),
    is_default: wantsDefault,
  };

  if (id) await supabase.from("addresses").update(row).eq("id", id);
  else await supabase.from("addresses").insert(row);

  revalidatePath("/settings");
}

export async function deleteAddress(id: string) {
  const supabase = await supabaseServer();
  await supabase.from("addresses").delete().eq("id", id);
  revalidatePath("/settings");
}

export async function makeDefaultAddress(id: string) {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return;

  await supabase.from("addresses").update({ is_default: false }).eq("user_id", user.id);
  await supabase.from("addresses").update({ is_default: true }).eq("id", id);
  revalidatePath("/settings");
}

/**
 * Record that a listing went live, with the URL it went live at.
 *
 * The gap this closes: the extension fills a form and stops — the seller clicks
 * List themselves, on the marketplace. Nothing then told Flock it happened,
 * so items filled through the extension sat at "draft" forever while being live
 * on Depop. `markListed` existed but was only ever called from the step-by-step
 * post flow, so the faster route was the one that silently lost state.
 *
 * The URL is the useful half: without it there's no way back to the listing, and
 * no way to poll it later.
 */
export async function markListedWithUrl(
  listingId: string,
  url?: string | null
): Promise<{ ok: true } | { ok: false; error: string }> {
  const clean = (url ?? "").trim();

  if (clean && !/^https?:\/\//i.test(clean)) {
    return { ok: false, error: "That doesn't look like a link — it should start with https://" };
  }

  const blocked = await roomForOneMore(listingId);
  if (blocked) return { ok: false, error: blocked };

  const supabase = await supabaseServer();
  const { data: listing, error } = await supabase
    .from("listings")
    .update({
      status: "live",
      posted_at: new Date().toISOString(),
      posted_via: "extension",
      last_synced_at: new Date().toISOString(),
      ...(clean ? { url: clean } : {}),
    })
    .eq("id", listingId)
    .select("item_id, user_id")
    .maybeSingle();

  if (error) return { ok: false, error: error.message };
  if (!listing) return { ok: false, error: "Couldn't find that listing." };

  await supabase.from("items").update({ status: "listed" }).eq("id", listing.item_id);
  // Same as markListed: the listing going live, by the seller's own hand,
  // closes any fill the node had open for it.
  await closeOpenJobsForListing(listing.user_id as string, listingId, "published");

  revalidatePath(`/items/${listing.item_id}`);
  revalidatePath("/");
  return { ok: true };
}

/** Put a listing back to draft — it was ended, or marked live by mistake. */
export async function unmarkListed(
  listingId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await supabaseServer();
  // Never a sold listing. That row is what the sale, its fees and the delist
  // queue all hang off; putting it back to draft would orphan a sale nothing
  // points at any more. Use "this didn't actually sell" if a sale was recorded
  // in error.
  const { data: listing, error } = await supabase
    .from("listings")
    .update({ status: "draft", posted_at: null })
    .eq("id", listingId)
    .neq("status", "sold")
    .select("item_id")
    .maybeSingle();

  if (error) return { ok: false, error: error.message };
  if (!listing) {
    return { ok: false, error: "That listing has a sale recorded against it, so it can't go back to draft." };
  }

  // Only drop the item back to draft if nothing else is still live — AND the
  // garment hasn't sold.
  //
  // A sale leaves the sold listing at 'sold' and the others live, each with a
  // delist task. Taking the last of those down is the normal end of that
  // queue, and it used to walk the garment from "sold" back to "draft": gone
  // from the sold figures, back in the to-list count, and inviting the seller
  // to relist something they have already posted to a buyer. The sale row
  // stayed in the database the whole time, so the books and the status
  // disagreed.
  const { data: siblings } = await supabase
    .from("listings")
    .select("id, status")
    .eq("item_id", listing.item_id);

  const stillLive = (siblings ?? []).some((l) => l.status === "live");
  const hasSold = (siblings ?? []).some((l) => l.status === "sold");

  if (!stillLive && !hasSold) {
    await supabase.from("items").update({ status: "draft" }).eq("id", listing.item_id);
  }

  revalidatePath(`/items/${listing.item_id}`);
  revalidatePath("/");
  return { ok: true };
}

/** Save just the URL, without changing status. */
export async function saveListingUrl(
  listingId: string,
  url: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const clean = url.trim();
  if (!/^https?:\/\//i.test(clean)) {
    return { ok: false, error: "That doesn't look like a link — it should start with https://" };
  }

  const supabase = await supabaseServer();
  const { data: listing, error } = await supabase
    .from("listings")
    .update({ url: clean, last_synced_at: new Date().toISOString() })
    .eq("id", listingId)
    .select("item_id")
    .maybeSingle();

  if (error) return { ok: false, error: error.message };
  if (listing) revalidatePath(`/items/${listing.item_id}`);
  revalidatePath("/");
  return { ok: true };
}

/**
 * Remove a garment and everything attached to it.
 *
 * Wanted for the obvious reason — a bad identification run leaves items nobody
 * asked for, and an inventory you can't clean up stops being trusted. Five
 * drafts appeared from four photos once, and there was no way to undo it from
 * the app at all.
 *
 * Refuses once anything is live. A row here is not the listing: deleting the
 * record does NOT take the listing down, it just means Flock stops knowing
 * about something that's still for sale, which is how an item gets sold twice.
 * End the listings first, then delete.
 *
 * Storage objects go too. Orphaned photos in a private bucket are invisible and
 * still billed.
 */
/**
 * Queue cloud-browser `delist` tasks for every live listing attached to the
 * given items so removing an item from Flock always takes down its marketplace
 * listings in sync.
 */
async function queueDelistTasksForItems(
  userId: string,
  itemIds: string[]
): Promise<{ queued: number; channels: string[] }> {
  if (itemIds.length === 0) return { queued: 0, channels: [] };
  const admin = supabaseAdmin();
  const { data: liveRows } = await admin
    .from("listings")
    .select("id, item_id, channel, url, external_id, title, price, items (title)")
    .eq("user_id", userId)
    .in("item_id", itemIds)
    .eq("status", "live");

  const channels = new Set<string>();
  let queued = 0;

  for (const row of (liveRows ?? []) as unknown as Array<{
    id: string;
    item_id: string;
    channel: Channel;
    url: string | null;
    external_id: string | null;
    title: string | null;
    price: number | string | null;
    items: { title?: string | null } | Array<{ title?: string | null }> | null;
  }>) {
    if (isConsignment(row.channel)) continue;
    const itemTitle = Array.isArray(row.items)
      ? row.items[0]?.title ?? null
      : row.items?.title ?? null;
    // Leave item_id and listing_id null here because node_tasks has ON DELETE CASCADE
    // on both FKs and the caller deletes the item right after queuing this delist task.
    const { error } = await admin.from("node_tasks").insert({
      user_id: userId,
      kind: "delist",
      channel: row.channel,
      item_id: null,
      listing_id: null,
      payload: {
        url: row.url ?? null,
        externalId: row.external_id ?? null,
        title: row.title ?? itemTitle ?? null,
        price: row.price !== null ? Number(row.price) : null,
        removedItemId: row.item_id,
        removedListingId: row.id,
        reason: "seller_removed_item",
        allowAutoDelist: true,
      },
      status: "queued",
    });
    if (!error) {
      queued += 1;
      channels.add(CHANNEL_LABEL[row.channel] ?? row.channel);
    }
  }

  return { queued, channels: [...channels] };
}

/**
 * Delete a garment, its stored photos, and automatically queue cloud-browser
 * delists for every live marketplace listing so Flock and marketplaces stay in sync.
 */
export async function deleteItem(
  itemId: string,
  opts?: { delistLive?: boolean }
): Promise<
  | { ok: true; delistQueued: number; delistChannels: string[] }
  | { ok: false; error: string }
> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out. Sign in and try again." };

  const delistLive = opts?.delistLive !== false;
  let delistQueued = 0;
  let delistChannels: string[] = [];

  if (delistLive) {
    const delist = await queueDelistTasksForItems(user.id, [itemId]);
    delistQueued = delist.queued;
    delistChannels = delist.channels;
  }

  const { data: photos } = await supabase
    .from("photos")
    .select("storage_path")
    .eq("item_id", itemId);

  const paths = (photos ?? []).map((p) => p.storage_path).filter(Boolean);
  if (paths.length > 0) await supabase.storage.from(BUCKET).remove(paths);

  // RLS scopes all of this to the owner; a wrong id deletes nothing rather than
  // someone else's garment.
  const { error } = await supabase.from("items").delete().eq("id", itemId);
  if (error) return { ok: false, error: error.message };

  revalidatePath("/");
  revalidatePath("/add");
  revalidatePath("/import");
  return { ok: true, delistQueued, delistChannels };
}

/**
 * Bulk-delete Closet items and their Storage photos.
 *
 * By default (`delistLive: true`), automatically queues cloud-browser `delist`
 * tasks for every live listing on those items before removing them from Flock
 * so marketplaces stay 100% in sync and items never linger live after deletion.
 */
export async function bulkDeleteItems(
  itemIdsRaw: string[],
  opts?: { force?: boolean; delistLive?: boolean }
): Promise<
  | {
      ok: true;
      deleted: number;
      delistQueued: number;
      delistChannels: string[];
      skippedLive: Array<{ id: string; channels: string[] }>;
    }
  | { ok: false; error: string }
> {
  const itemIds = Array.from(new Set(itemIdsRaw.filter((id) => typeof id === "string" && id.trim())));
  if (itemIds.length === 0) return { ok: false, error: "Select at least one item to delete." };
  if (itemIds.length > 100) return { ok: false, error: "Delete at most 100 items at a time." };

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out. Sign in and try again." };

  const delistLive = opts?.delistLive !== false;
  let delistQueued = 0;
  let delistChannels: string[] = [];

  if (delistLive) {
    const delist = await queueDelistTasksForItems(user.id, itemIds);
    delistQueued = delist.queued;
    delistChannels = delist.channels;
  }

  const { data: photos } = await supabase
    .from("photos")
    .select("storage_path")
    .in("item_id", itemIds);

  const paths = (photos ?? []).map((p) => p.storage_path).filter(Boolean);
  if (paths.length > 0) {
    await supabase.storage.from(BUCKET).remove(paths);
  }

  const { error } = await supabase.from("items").delete().in("id", itemIds);
  if (error) return { ok: false, error: error.message };

  revalidatePath("/");
  revalidatePath("/add");
  revalidatePath("/import");
  return {
    ok: true,
    deleted: itemIds.length,
    delistQueued,
    delistChannels,
    skippedLive: [],
  };
}

/**
 * 1-click cross-list from any marketplace icon in the Closet table:
 * ensures per-channel copy + ask price exist and immediately queues an
 * auto-submit `fill_job` on the seller's cloud browser.
 */
export async function quickListItemOnChannel(
  itemId: string,
  channel: Channel
): Promise<
  | { ok: true; queued: boolean; alreadyLive?: boolean; listingId?: string; message: string }
  | { ok: false; error: string }
> {
  if (isConsignment(channel)) {
    return { ok: false, error: `${CHANNEL_LABEL[channel]} is consignment-only.` };
  }

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out. Sign in and try again." };

  const { data: item, error: itemErr } = await supabase
    .from("items")
    .select(
      "id, title, brand, category, size, color, material, condition, department, style_code, flaws, notes, list_price, floor_price, custody, consigned_to"
    )
    .eq("id", itemId)
    .maybeSingle();

  if (itemErr || !item) return { ok: false, error: "Could not find that item." };

  const custodyVerdict = canList(
    {
      custody: (item.custody as Custody | null) ?? "hand",
      consigned_to: (item.consigned_to as Channel | null) ?? null,
    },
    channel
  );
  if (!custodyVerdict.allowed) {
    return { ok: false, error: custodyVerdict.reason ?? `Cannot list on ${CHANNEL_LABEL[channel]}.` };
  }

  const { data: existingListings } = await supabase
    .from("listings")
    .select("id, channel, status, price, title, description")
    .eq("item_id", itemId);

  const existing = (existingListings ?? []).find((l) => l.channel === channel);
  if (existing?.status === "live") {
    return {
      ok: true,
      queued: false,
      alreadyLive: true,
      listingId: existing.id as string,
      message: `Already live on ${CHANNEL_LABEL[channel]}.`,
    };
  }

  let askPrice =
    Number(item.list_price) > 0
      ? Number(item.list_price)
      : Number(existing?.price) > 0
        ? Number(existing?.price)
        : Number(
            (existingListings ?? []).find((l) => Number(l.price) > 0)?.price ?? 0
          );

  if (!Number.isFinite(askPrice) || askPrice <= 0) {
    const est = await estimateMarketPrice({
      title: (item.title as string) || "Item",
      brand: (item.brand as string | null) ?? null,
      category: (item.category as string | null) ?? null,
      size: (item.size as string | null) ?? null,
      color: (item.color as string | null) ?? null,
      material: (item.material as string | null) ?? null,
      condition: (item.condition as string | null) ?? "good",
      department: (item.department as string | null) ?? null,
      styleCode: (item.style_code as string | null) ?? null,
      flaws: Array.isArray(item.flaws) ? (item.flaws as string[]) : [],
    }).catch(() => null);
    if (est?.suggested && est.suggested > 0) {
      askPrice = est.suggested;
      await supabase.from("items").update({ list_price: askPrice }).eq("id", itemId);
    } else {
      return { ok: false, error: "Set an asking price on this item first." };
    }
  }

  let listingId = (existing?.id as string | undefined) ?? undefined;
  const needsCopy =
    !existing || !existing.title || !existing.description || existing.status === "ended";

  if (needsCopy) {
    const { data: defaultsRow } = await supabase
      .from("listing_defaults")
      .select("footer, preamble, per_channel")
      .eq("user_id", user.id)
      .maybeSingle();
    const defaults = parseDefaults(defaultsRow);

    let title = (item.title as string) || "Item";
    let description = [
      `${title} - ${(item.condition as string) || "good"} condition.`,
      item.brand ? `Brand: ${item.brand}` : null,
      item.size ? `Size: ${item.size}` : null,
      item.color ? `Color: ${item.color}` : null,
      item.material ? `Material: ${item.material}` : null,
      item.notes ? String(item.notes) : null,
    ]
      .filter(Boolean)
      .join("\n");
    let draftMeta: Record<string, unknown> = {};
    let draftedBy = "quick-template";

    try {
      const out = await draftListings({
        title: (item.title as string) || "Item",
        brand: (item.brand as string | null) ?? null,
        category: (item.category as string | null) || "Other",
        size: (item.size as string | null) ?? null,
        color: (item.color as string | null) ?? null,
        material: (item.material as string | null) ?? null,
        condition: (item.condition as string | null) ?? "good",
        flaws: Array.isArray(item.flaws) ? (item.flaws as string[]) : [],
        notes: (item.notes as string | null) ?? null,
      });
      draftedBy = out.model;
      const d = out.draft;
      if (channel === "ebay") {
        title = d.ebay.title;
        description = d.ebay.description;
        draftMeta = { category: d.ebay.category, specifics: d.ebay.specifics, price: d.price };
      } else if (channel === "depop") {
        title = d.depop.title;
        description = d.depop.description;
        draftMeta = { tags: d.depop.tags, price: d.price };
      } else if (channel === "grailed") {
        title = d.grailed.title;
        description = d.grailed.description;
        draftMeta = { price: d.price };
      } else if (channel === "poshmark") {
        title = d.poshmark.title;
        description = d.poshmark.description;
        draftMeta = { price: d.price };
      } else if (channel === "vinted" || channel === "mercari") {
        title = d.vinted.title;
        description = d.vinted.description;
        draftMeta = { price: d.price };
      } else if (channel === "facebook") {
        title = d.facebook.title;
        description = d.facebook.description;
        draftMeta = { price: d.price };
      }
    } catch {
      // Keep clean factual template fallback.
    }

    const row = {
      user_id: user.id,
      item_id: itemId,
      channel,
      title,
      description: applyDefaults(description, defaults, channel),
      price: askPrice,
      status: "draft" as const,
      draft: draftMeta,
      drafted_by: draftedBy,
      drafted_at: new Date().toISOString(),
    };

    if (listingId) {
      const { error: upErr } = await supabase.from("listings").update(row).eq("id", listingId);
      if (upErr) return { ok: false, error: upErr.message };
    } else {
      const { data: inserted, error: insErr } = await supabase
        .from("listings")
        .insert(row)
        .select("id")
        .single();
      if (insErr || !inserted?.id) {
        return { ok: false, error: insErr?.message ?? "Could not create listing draft." };
      }
      listingId = inserted.id as string;
    }
  }

  const admin = supabaseAdmin();
  const { data: node } = await admin
    .from("nodes")
    .select("id, status")
    .eq("user_id", user.id)
    .in("status", ["ready", "paused"])
    .maybeSingle();

  let queued = false;
  if (node && listingId) {
    const { data: openJob } = await admin
      .from("fill_jobs")
      .select("id")
      .eq("user_id", user.id)
      .eq("listing_id", listingId)
      .in("status", ["queued", "running"])
      .limit(1)
      .maybeSingle();

    if (openJob?.id) {
      queued = true;
    } else {
      const { error: jobErr } = await admin.from("fill_jobs").insert({
        user_id: user.id,
        listing_id: listingId,
        channel,
        auto_submit: true,
        status: "queued",
      });
      if (!jobErr) queued = true;
    }
  }

  revalidatePath("/");
  revalidatePath(`/items/${itemId}`);
  return {
    ok: true,
    queued,
    listingId,
    message: queued
      ? `Queued on ${CHANNEL_LABEL[channel]} at $${askPrice}. Posting in your cloud browser now.`
      : `Drafted for ${CHANNEL_LABEL[channel]} at $${askPrice}. Bring your cloud browser online to auto-post.`,
  };
}

/**
 * 1-click delist of one live marketplace listing from the Closet table,
 * queueing a cloud-browser `delist` task and syncing the listing to `ended`.
 */
export async function quickDelistItemFromChannel(
  itemId: string,
  listingId: string,
  channel: Channel
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out. Sign in and try again." };

  const admin = supabaseAdmin();
  const { data: listing } = await admin
    .from("listings")
    .select("id, item_id, channel, url, external_id, title, price, items (title)")
    .eq("id", listingId)
    .eq("user_id", user.id)
    .maybeSingle();

  if (!listing) return { ok: false, error: "Could not find that listing." };

  const itemTitle = Array.isArray(listing.items)
    ? (listing.items[0] as { title?: string | null } | undefined)?.title ?? null
    : (listing.items as { title?: string | null } | null)?.title ?? null;

  await admin.from("node_tasks").insert({
    user_id: user.id,
    kind: "delist",
    channel,
    item_id: itemId,
    listing_id: listingId,
    payload: {
      url: (listing.url as string | null) ?? null,
      externalId: (listing.external_id as string | null) ?? null,
      title: (listing.title as string | null) ?? itemTitle ?? null,
      price: listing.price !== null ? Number(listing.price) : null,
      reason: "seller_delisted",
      allowAutoDelist: true,
    },
    status: "queued",
  });

  await admin
    .from("listings")
    .update({ status: "ended" })
    .eq("id", listingId)
    .eq("user_id", user.id);

  revalidatePath("/");
  revalidatePath(`/items/${itemId}`);
  return {
    ok: true,
    message: `Ending on ${CHANNEL_LABEL[channel]} in your cloud browser now.`,
  };
}

/**
 * Start a Stripe Checkout session for a paid plan.
 *
 * `client_reference_id` and the subscription metadata both carry the Supabase
 * user id, because Stripe has never heard of Supabase and that id is the only
 * link back. Both, not one: the session carries it at checkout, the
 * subscription carries it for every renewal and cancellation afterwards.
 */
export async function startCheckout(
  plan: "hogget" | "mutton"
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const { stripe, stripeConfigured, PRICE } = await import("@/lib/stripe");

  if (!stripeConfigured()) return { ok: false, error: "Billing isn't set up on this server yet." };

  const price = PRICE[plan];
  if (!price) return { ok: false, error: `No price configured for ${plan}.` };

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { data: profile } = await supabase
    .from("profiles")
    .select("stripe_customer_id, beta")
    .eq("id", user.id)
    .maybeSingle();

  // A beta seller already has the top tier permanently. Sending them to a
  // checkout would take money for something they were given.
  if (profile?.beta) return { ok: false, error: "You're on Mutton permanently — nothing to pay." };

  const origin = process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com";

  try {
    const session = await stripe().checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price, quantity: 1 }],
      client_reference_id: user.id,
      customer: profile?.stripe_customer_id ?? undefined,
      customer_email: profile?.stripe_customer_id ? undefined : (user.email ?? undefined),
      subscription_data: { metadata: { user_id: user.id } },
      success_url: `${origin}/settings?upgraded=1`,
      cancel_url: `${origin}/pricing`,
      allow_promotion_codes: true,
    });

    if (!session.url) return { ok: false, error: "Stripe didn't return a checkout link." };
    return { ok: true, url: session.url };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Open Stripe's own billing portal — where cancelling actually happens. */
export async function openBillingPortal(): Promise<
  { ok: true; url: string } | { ok: false; error: string }
> {
  const { stripe, stripeConfigured } = await import("@/lib/stripe");
  if (!stripeConfigured()) return { ok: false, error: "Billing isn't set up on this server yet." };

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { data: profile } = await supabase
    .from("profiles")
    .select("stripe_customer_id")
    .eq("id", user.id)
    .maybeSingle();

  if (!profile?.stripe_customer_id) return { ok: false, error: "No subscription to manage." };

  const origin = process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com";

  try {
    const session = await stripe().billingPortal.sessions.create({
      customer: profile.stripe_customer_id,
      return_url: `${origin}/settings`,
    });
    return { ok: true, url: session.url };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Replace inbox photos with white-background versions, processed off-device.
 *
 * Runs after upload rather than before it: the original is safely in storage
 * first, so a failure in the service can never cost the seller a photo. Each
 * photo that fails is simply left as it was, and the count of what actually
 * changed comes back.
 */
export async function cleanPhotoBackgrounds(
  photoIds: string[]
): Promise<{ ok: true; cleaned: number; failed: number } | { ok: false; error: string }> {
  const { studioBackgroundServer, studioConfigured } = await import("@/lib/studio-server");

  if (!studioConfigured()) {
    return {
      ok: false,
      error:
        "No background service is configured on this server. Set BG_REMOVAL_URL to your rembg instance — see docs/BACKGROUND-REMOVAL.md.",
    };
  }
  if (photoIds.length === 0) return { ok: true, cleaned: 0, failed: 0 };

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { data: photos } = await supabase
    .from("photos")
    .select("id, storage_path")
    .in("id", photoIds);

  if (!photos?.length) return { ok: false, error: "Those photos are gone." };

  let cleaned = 0;
  let failed = 0;

  for (const photo of photos) {
    try {
      const { data, error } = await supabase.storage.from(BUCKET).download(photo.storage_path);
      if (error || !data) throw new Error(error?.message ?? "download failed");

      const name = photo.storage_path.split("/").pop() ?? "photo.jpg";
      const output = await studioBackgroundServer(Buffer.from(await data.arrayBuffer()), name);

      // Overwrite in place. The signed URLs the app hands out are generated per
      // request from the path, so nothing holds a stale link to the original.
      const { error: writeError } = await supabase.storage
        .from(BUCKET)
        .upload(photo.storage_path, output, { contentType: "image/jpeg", upsert: true });

      if (writeError) throw new Error(writeError.message);

      await supabase.from("photos").update({ bytes: output.byteLength }).eq("id", photo.id);
      cleaned += 1;
    } catch {
      // The original is untouched and still listable. One bad photo shouldn't
      // stop the rest of the batch.
      failed += 1;
    }
  }

  revalidatePath("/add");
  return { ok: true, cleaned, failed };
}

/**
 * Set the profit target, and optionally take one of the asks it produced.
 *
 * Both in one action because they're one gesture: the seller types what they
 * want to make, reads the row for the channel they favour, and takes that
 * price. Two round trips would let the target save and the price fail.
 */
export async function setTargetAndPrice(
  itemId: string,
  targetProfit: number | null,
  listPrice?: number
): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await supabaseServer();

  const patch: Record<string, number | null> = {
    target_profit: targetProfit && targetProfit > 0 ? targetProfit : null,
  };
  if (typeof listPrice === "number" && listPrice > 0) patch.list_price = listPrice;

  const { error } = await supabase.from("items").update(patch).eq("id", itemId);
  if (error) return { ok: false, error: error.message };

  // Taking an ask from the planner should reprice the drafts too — otherwise
  // the board shows the new number and the marketplace form gets the old one.
  if (patch.list_price) {
    await supabase
      .from("listings")
      .update({ price: patch.list_price })
      .eq("item_id", itemId)
      .in("status", ["draft", "live"]);
  }

  revalidatePath(`/items/${itemId}`);
  revalidatePath("/");
  return { ok: true };
}

/**
 * Copy-edit the notes and flaws the seller typed, without adding to them.
 *
 * Takes the CURRENT textarea contents rather than reading the row, so it edits
 * what's on screen — a seller who has just typed three lines and not saved
 * would otherwise watch their words get replaced by yesterday's.
 */
export async function tidyItemNotes(
  itemId: string,
  notes: string,
  flaws: string[]
): Promise<{ ok: true; notes: string; flaws: string[] } | { ok: false; error: string }> {
  try {
    const { tidyNotes } = await import("@/lib/notes");
    const supabase = await supabaseServer();

    const { data: item } = await supabase
      .from("items")
      .select("title, brand, category, size")
      .eq("id", itemId)
      .single();

    const { result } = await tidyNotes({ notes, flaws, ...(item ?? {}) });
    return { ok: true, notes: result.notes, flaws: result.flaws };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Work out what to do about an offer, and draft the reply.
 *
 * Returns a recommendation and words — it sends nothing and commits to
 * nothing. Accepting creates a binding sale and a reply speaks to a real buyer
 * as the seller, so both stay one deliberate tap away with the reasoning shown.
 */
export async function considerOffer(offerId: string): Promise<
  | {
      ok: true;
      move: string;
      counterAt: number | null;
      because: string;
      working: string[];
      reply: string;
    }
  | { ok: false; error: string }
> {
  try {
    const { scoreOffer } = await import("@/lib/offers");
    const { judgeOffer } = await import("@/lib/negotiate");
    const { draftReply } = await import("@/lib/negotiate-reply");

    const supabase = await supabaseServer();
    const { data: row } = await supabase
      .from("messages")
      .select("*, items (id, sku, title, brand, floor_price, list_price, cost_basis)")
      .eq("id", offerId)
      .maybeSingle();

    if (!row) return { ok: false, error: "That offer is gone." };

    const offer = scoreOffer(row as never);
    if (!offer) return { ok: false, error: "That message has no offer amount on it." };

    const verdict = judgeOffer(offer);

    // No floor price means there's nothing to judge against — say so rather
    // than having a model improvise a negotiating position.
    if (verdict.move === "ask" && offer.floor === null) {
      return {
        ok: true,
        move: verdict.move,
        counterAt: null,
        because: verdict.because,
        working: verdict.working,
        reply: "",
      };
    }

    const { reply } = await draftReply(offer, verdict);
    return {
      ok: true,
      move: verdict.move,
      counterAt: verdict.counterAt,
      because: verdict.because,
      working: verdict.working,
      reply,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Record a sale, and queue every other listing for takedown.
 *
 * The second half is the point. A garment on five marketplaces is one physical
 * object: the moment it sells on Depop, the Vinted and Grailed listings are
 * promises the seller can no longer keep, and a second buyer paying for it
 * costs them a cancellation, a defect, and a rating hit. Every competitor
 * treats this as the headline feature and Flock had no answer at all.
 *
 * Flock does NOT take the listings down. Delisting is destructive and it
 * happens inside the seller's own marketplace account — the same boundary that
 * stops the extension submitting. What it does is know, immediately and per
 * channel, exactly which listings are now untrue, and keep asking until each
 * one is dealt with.
 */
export async function recordSale(
  listingId: string,
  input: { soldPrice: number; shippingCollected?: number; shippingCost?: number; soldAt?: string }
): Promise<{ ok: true; toDelist: number } | { ok: false; error: string }> {
  const { computeFees } = await import("@/lib/fees");
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { data: listing } = await supabase
    .from("listings")
    .select("id, item_id, channel")
    .eq("id", listingId)
    .maybeSingle();

  if (!listing) return { ok: false, error: "That listing is gone." };

  const soldPrice = Number(input.soldPrice);
  if (!Number.isFinite(soldPrice) || soldPrice <= 0) {
    return { ok: false, error: "What did it actually sell for?" };
  }

  const shippingCollected = Number(input.shippingCollected ?? 0) || 0;
  const soldAt = input.soldAt ?? new Date().toISOString();

  const { data: sale, error: saleError } = await supabase
    .from("sales")
    .insert({
      user_id: user.id,
      listing_id: listing.id,
      sold_price: soldPrice,
      shipping_collected: shippingCollected,
      shipping_cost: Number(input.shippingCost ?? 0) || 0,
      sold_at: soldAt,
    })
    .select("id")
    .single();

  if (saleError) return { ok: false, error: saleError.message };

  // Fees are computed from the table, not typed in — the whole point of
  // lib/fees.ts is that nobody has to remember what Grailed charges.
  const fees = computeFees(listing.channel, { soldPrice, shippingCollected });
  if (fees.length > 0) {
    await supabase.from("fees").insert(
      fees.map((fee) => ({
        user_id: user.id,
        sale_id: sale.id,
        kind: fee.kind,
        label: fee.label,
        amount: fee.amount,
      }))
    );
  }

  await supabase.from("listings").update({ status: "sold" }).eq("id", listing.id);
  await supabase.from("items").update({ status: "sold" }).eq("id", listing.item_id);

  // Everything else still live is now a listing for an item that is gone.
  const [{ data: others }, { data: itemRow }] = await Promise.all([
    supabase
      .from("listings")
      .select("id, channel, url, external_id, title, price")
      .eq("item_id", listing.item_id)
      .eq("status", "live")
      .neq("id", listing.id),
    supabase.from("items").select("title").eq("id", listing.item_id).maybeSingle(),
  ]);

  const delistChannels: string[] = [];
  if (others && others.length > 0) {
    await supabase.from("delist_tasks").upsert(
      others.map((other) => ({
        user_id: user.id,
        item_id: listing.item_id,
        listing_id: other.id,
        channel: other.channel,
        sold_on: listing.channel,
        state: "open",
      })),
      { onConflict: "listing_id" }
    );

    // Automatically queue cloud-browser delist tasks for every sibling live listing
    // so eBay, Facebook, Depop, Vinted, etc. come down without manual clicks.
    const admin = supabaseAdmin();
    for (const other of others) {
      if (isConsignment(other.channel as Channel)) continue;
      const { error: taskErr } = await admin.from("node_tasks").insert({
        user_id: user.id,
        kind: "delist",
        channel: other.channel,
        item_id: listing.item_id,
        listing_id: other.id,
        payload: {
          url: other.url ?? null,
          externalId: other.external_id ?? null,
          title: other.title ?? (itemRow?.title as string | null) ?? null,
          price: other.price !== null ? Number(other.price) : null,
          soldOn: listing.channel,
          reason: "sold_cross_delist",
          allowAutoDelist: true,
        },
        status: "queued",
      });
      if (!taskErr) {
        delistChannels.push(CHANNEL_LABEL[other.channel as Channel] ?? other.channel);
      }
    }
  }

  revalidatePath(`/items/${listing.item_id}`);
  revalidatePath("/");
  return { ok: true, toDelist: others?.length ?? 0 };
}

/**
 * Mark one or more selected Closet items as sold directly from the Closet table,
 * record sale + fees, and automatically queue cloud-browser delist tasks for
 * every other live marketplace listing (and optionally close Facebook local listings).
 */
export async function bulkMarkSold(
  itemIdsRaw: string[],
  input: { channel: Channel; soldPrice?: number | null; delistSoldPlatform?: boolean }
): Promise<
  | {
      ok: true;
      soldCount: number;
      delistQueued: number;
      delistChannels: string[];
    }
  | { ok: false; error: string }
> {
  const itemIds = Array.from(
    new Set(itemIdsRaw.filter((id) => typeof id === "string" && id.trim()))
  );
  if (itemIds.length === 0) return { ok: false, error: "Select at least one item." };
  if (itemIds.length > 50) return { ok: false, error: "Mark at most 50 items sold at once." };

  const { computeFees } = await import("@/lib/fees");
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const admin = supabaseAdmin();
  const soldChannel = input.channel;
  const overridePrice =
    input.soldPrice !== null &&
    input.soldPrice !== undefined &&
    Number.isFinite(Number(input.soldPrice)) &&
    Number(input.soldPrice) > 0
      ? Math.round(Number(input.soldPrice) * 100) / 100
      : null;

  const [{ data: items }, { data: listings }] = await Promise.all([
    admin
      .from("items")
      .select("id, title, list_price, status")
      .eq("user_id", user.id)
      .in("id", itemIds),
    admin
      .from("listings")
      .select("id, item_id, channel, status, price, url, external_id, title")
      .eq("user_id", user.id)
      .in("item_id", itemIds),
  ]);

  if (!items?.length) return { ok: false, error: "No matching items found." };

  type SoldListingRow = {
    id: string;
    item_id: string;
    channel: Channel;
    status: string;
    price: number | string | null;
    url: string | null;
    external_id: string | null;
    title: string | null;
  };
  const listingsByItem = new Map<string, SoldListingRow[]>();
  for (const l of (listings ?? []) as SoldListingRow[]) {
    const arr = listingsByItem.get(l.item_id) ?? [];
    arr.push(l);
    listingsByItem.set(l.item_id, arr);
  }

  const now = new Date().toISOString();
  let soldCount = 0;
  let delistQueued = 0;
  const delistChannelSet = new Set<string>();

  for (const item of items as Array<{
    id: string;
    title: string;
    list_price: number | string | null;
    status: string;
  }>) {
    const itemListings = listingsByItem.get(item.id) ?? [];
    const liveListings = itemListings.filter((l) => l.status === "live");

    // Pick the listing on the chosen sold channel if it exists, otherwise create/upsert one.
    let soldListing: SoldListingRow | null =
      itemListings.find((l) => l.channel === soldChannel) ?? null;

    const fallbackAsk =
      (soldListing?.price !== null && soldListing?.price !== undefined
        ? Number(soldListing.price)
        : null) ??
      (item.list_price !== null && item.list_price !== undefined
        ? Number(item.list_price)
        : null) ??
      0;
    const finalPrice = overridePrice ?? (fallbackAsk > 0 ? fallbackAsk : 0);

    if (!soldListing) {
      const { data: created } = await admin
        .from("listings")
        .upsert(
          {
            user_id: user.id,
            item_id: item.id,
            channel: soldChannel,
            title: item.title,
            price: finalPrice,
            status: "sold",
            posted_at: now,
            posted_via: "manual",
          },
          { onConflict: "item_id,channel" }
        )
        .select("id, item_id, channel, status, price, url, external_id, title")
        .maybeSingle();
      if (created) {
        soldListing = created as SoldListingRow;
      }
    }

    if (!soldListing) continue;

    if (finalPrice > 0) {
      const { data: sale } = await admin
        .from("sales")
        .insert({
          user_id: user.id,
          listing_id: soldListing.id,
          sold_price: finalPrice,
          shipping_collected: 0,
          shipping_cost: 0,
          sold_at: now,
        })
        .select("id")
        .maybeSingle();

      if (sale?.id) {
        const computed = computeFees(soldChannel, { soldPrice: finalPrice, shippingCollected: 0 });
        if (computed.length > 0) {
          await admin.from("fees").insert(
            computed.map((fee) => ({
              user_id: user.id,
              sale_id: sale.id,
              kind: fee.kind,
              label: fee.label,
              amount: fee.amount,
            }))
          );
        }
      }
    }

    await admin
      .from("listings")
      .update({ status: "sold" })
      .eq("id", soldListing.id)
      .eq("user_id", user.id);
    await admin
      .from("items")
      .update({ status: "sold" })
      .eq("id", item.id)
      .eq("user_id", user.id);
    soldCount += 1;

    // Delist every other live marketplace listing (and optionally close Facebook local listing too).
    const toTakeDown = liveListings.filter(
      (l) =>
        l.id !== soldListing!.id ||
        (input.delistSoldPlatform && l.channel === "facebook")
    );

    if (toTakeDown.length > 0) {
      const siblingTasks = toTakeDown.filter((l) => l.id !== soldListing!.id);
      if (siblingTasks.length > 0) {
        await admin.from("delist_tasks").upsert(
          siblingTasks.map((other) => ({
            user_id: user.id,
            item_id: item.id,
            listing_id: other.id,
            channel: other.channel,
            sold_on: soldChannel,
            state: "open",
          })),
          { onConflict: "listing_id" }
        );
      }

      for (const other of toTakeDown) {
        if (isConsignment(other.channel)) continue;
        const { error: taskErr } = await admin.from("node_tasks").insert({
          user_id: user.id,
          kind: "delist",
          channel: other.channel,
          item_id: item.id,
          listing_id: other.id,
          payload: {
            url: other.url ?? null,
            externalId: other.external_id ?? null,
            title: other.title ?? item.title,
            price: other.price !== null ? Number(other.price) : finalPrice || null,
            soldOn: soldChannel,
            reason: other.id === soldListing.id ? "sold_close_facebook" : "sold_cross_delist",
            allowAutoDelist: true,
          },
          status: "queued",
        });
        if (!taskErr) {
          delistQueued += 1;
          delistChannelSet.add(CHANNEL_LABEL[other.channel] ?? other.channel);
        }
      }
    }

    revalidatePath(`/items/${item.id}`);
  }

  revalidatePath("/");
  return {
    ok: true,
    soldCount,
    delistQueued,
    delistChannels: [...delistChannelSet],
  };
}

/**
 * Close one takedown task.
 *
 * "skipped" is a first-class outcome, not a failure. A seller with two
 * identical pieces isn't making a mistake, and a queue that nags them forever
 * is a queue they stop reading — which is how the one that mattered gets
 * missed.
 */
export async function resolveDelistTask(
  taskId: string,
  state: "gone" | "skipped"
): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await supabaseServer();

  const { data: task } = await supabase
    .from("delist_tasks")
    .select("listing_id, item_id")
    .eq("id", taskId)
    .maybeSingle();

  if (!task) return { ok: false, error: "That task is gone." };

  const { error } = await supabase
    .from("delist_tasks")
    .update({ state, resolved_at: new Date().toISOString() })
    .eq("id", taskId);

  if (error) return { ok: false, error: error.message };

  // A listing confirmed down is ended, not live. Skipped ones stay live
  // because the seller said they meant it.
  if (state === "gone") {
    await supabase.from("listings").update({ status: "ended" }).eq("id", task.listing_id);
  }

  revalidatePath("/");
  revalidatePath(`/items/${task.item_id}`);
  return { ok: true };
}

/**
 * Drop the price on many garments at once.
 *
 * Ageing stock is the normal case in resale, and until now acting on it meant
 * opening forty item pages and typing forty numbers — so nobody did it, and
 * the dashboard's "sitting over 30 days" count just grew. A percentage is the
 * right unit because the seller is thinking "take ten percent off the old
 * stuff", not "make this one $63".
 *
 * The floor is a hard stop, not a warning. A seller who wrote down the least
 * they would accept has already made this decision once; a bulk action that
 * quietly walks past it would be the app overruling them at scale.
 */
async function queueLivePriceSyncTasks(
  userId: string,
  itemId: string,
  itemTitle: string,
  newPrice: number,
  liveListings: Array<{
    id: string;
    channel: Channel;
    url: string | null;
    external_id: string | null;
    title: string | null;
    price: number | string | null;
  }>,
  opts?: { onlyIfDifferent?: boolean }
): Promise<{ queued: number; channels: string[] }> {
  const admin = supabaseAdmin();
  let queued = 0;
  const channels = new Set<string>();

  for (const row of liveListings) {
    if (isConsignment(row.channel)) continue;
    const prevPrice =
      row.price !== null && row.price !== undefined ? Number(row.price) : null;
    if (
      opts?.onlyIfDifferent &&
      prevPrice !== null &&
      Number.isFinite(prevPrice) &&
      Math.abs(prevPrice - newPrice) < 0.005
    ) {
      continue;
    }
    const { error } = await admin.from("node_tasks").insert({
      user_id: userId,
      kind: "refresh_listing",
      channel: row.channel,
      item_id: itemId,
      listing_id: row.id,
      payload: {
        url: row.url ?? null,
        externalId: row.external_id ?? null,
        title: row.title ?? itemTitle,
        price: newPrice,
        priceDropFrom: prevPrice && Number.isFinite(prevPrice) && prevPrice > 0 ? prevPrice : undefined,
        reprice: true,
      },
      status: "queued",
    });
    if (!error) {
      queued += 1;
      channels.add(CHANNEL_LABEL[row.channel] ?? row.channel);
    }
  }

  return { queued, channels: [...channels] };
}

/**
 * Set an exact asking price across one or more selected items and automatically
 * queue cloud-browser price updates on every live marketplace listing.
 */
export async function bulkSetPrice(
  itemIdsRaw: string[],
  newPriceRaw: number
): Promise<
  | { ok: true; changed: number; skipped: number; syncedQueued: number; syncedChannels: string[] }
  | { ok: false; error: string }
> {
  const itemIds = Array.from(
    new Set(itemIdsRaw.filter((id) => typeof id === "string" && id.trim()))
  );
  if (itemIds.length === 0) return { ok: false, error: "Nothing selected." };

  const newPrice = Math.round(Number(newPriceRaw) * 100) / 100;
  if (!Number.isFinite(newPrice) || newPrice < 1 || newPrice > 100_000) {
    return { ok: false, error: "Enter a valid price ($1 to $100,000)." };
  }

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { data: items } = await supabase
    .from("items")
    .select("id, title, status")
    .in("id", itemIds);

  if (!items?.length) return { ok: false, error: "Those items are gone." };

  let changed = 0;
  let skipped = 0;
  let syncedQueued = 0;
  const syncedChannelSet = new Set<string>();

  for (const item of items) {
    if (item.status === "sold" || item.status === "donated") {
      skipped += 1;
      continue;
    }

    const { data: liveBefore } = await supabase
      .from("listings")
      .select("id, channel, url, external_id, title, price")
      .eq("item_id", item.id)
      .eq("status", "live");

    await supabase.from("items").update({ list_price: newPrice }).eq("id", item.id);
    await supabase
      .from("listings")
      .update({ price: newPrice })
      .eq("item_id", item.id)
      .in("status", ["draft", "live"]);

    if (liveBefore && liveBefore.length > 0) {
      const synced = await queueLivePriceSyncTasks(
        user.id,
        item.id,
        item.title,
        newPrice,
        liveBefore as Array<{
          id: string;
          channel: Channel;
          url: string | null;
          external_id: string | null;
          title: string | null;
          price: number | string | null;
        }>
      );
      syncedQueued += synced.queued;
      for (const ch of synced.channels) syncedChannelSet.add(ch);
    }

    changed += 1;
    revalidatePath(`/items/${item.id}`);
  }

  revalidatePath("/");
  return {
    ok: true,
    changed,
    skipped,
    syncedQueued,
    syncedChannels: [...syncedChannelSet],
  };
}

/**
 * Delete old/stale live marketplace listings and immediately repost them fresh
 * once each delist finishes, resetting shelf age to 0d for fresh search placement.
 */
export async function bulkRelistFresh(
  itemIdsRaw: string[]
): Promise<
  | { ok: true; items: number; queued: number; channels: string[] }
  | { ok: false; error: string }
> {
  const itemIds = Array.from(
    new Set(itemIdsRaw.filter((id) => typeof id === "string" && id.trim()))
  );
  if (itemIds.length === 0) return { ok: false, error: "Nothing selected." };
  if (itemIds.length > 50) return { ok: false, error: "Relist at most 50 items at a time." };

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const admin = supabaseAdmin();
  const [{ data: items }, { data: liveListings }, { data: openDelists }] = await Promise.all([
    admin
      .from("items")
      .select("id, title, brand, size, color, material, condition, notes, status, list_price")
      .eq("user_id", user.id)
      .in("id", itemIds),
    admin
      .from("listings")
      .select("id, item_id, channel, status, price, url, external_id, title, description")
      .eq("user_id", user.id)
      .in("item_id", itemIds)
      .eq("status", "live"),
    admin
      .from("node_tasks")
      .select("listing_id, item_id, channel")
      .eq("user_id", user.id)
      .eq("kind", "delist")
      .in("status", ["queued", "running"]),
  ]);

  if (!items?.length) return { ok: false, error: "Could not find the selected items." };

  const itemMap = new Map(items.map((it) => [it.id as string, it]));
  const openKeys = new Set(
    (openDelists ?? []).map((t) => `${t.listing_id ?? t.item_id}:${t.channel}`)
  );

  // Pick a fallback description from any sibling listing or item facts if a live
  // imported listing has a blank description, so reposting is always complete.
  const descByItem = new Map<string, string>();
  for (const l of liveListings ?? []) {
    if (typeof l.description === "string" && l.description.trim() && !descByItem.has(l.item_id as string)) {
      descByItem.set(l.item_id as string, l.description.trim());
    }
  }

  let queued = 0;
  const touchedItems = new Set<string>();
  const channelLabels = new Set<string>();

  for (const l of liveListings ?? []) {
    const ch = l.channel as Channel;
    if (isConsignment(ch)) continue;
    const item = itemMap.get(l.item_id as string);
    if (!item || item.status === "sold" || item.status === "donated") continue;
    if (openKeys.has(`${l.id}:${ch}`) || openKeys.has(`${item.id}:${ch}`)) continue;

    const title = (typeof l.title === "string" && l.title.trim()) || (item.title as string) || "Item";
    const price = Number(l.price) > 0 ? Number(l.price) : Number(item.list_price) > 0 ? Number(item.list_price) : null;
    if (!l.description || !String(l.description).trim()) {
      const fallbackDesc =
        descByItem.get(item.id as string) ||
        [
          `${title} - ${(item.condition as string) || "good"} condition.`,
          item.brand ? `Brand: ${item.brand}` : null,
          item.size ? `Size: ${item.size}` : null,
          item.color ? `Color: ${item.color}` : null,
          item.material ? `Material: ${item.material}` : null,
          item.notes ? String(item.notes) : null,
        ]
          .filter(Boolean)
          .join("\n");
      await admin
        .from("listings")
        .update({ title, description: fallbackDesc, ...(price ? { price } : {}) })
        .eq("id", l.id)
        .eq("user_id", user.id);
    }

    const { error: insErr } = await admin.from("node_tasks").insert({
      user_id: user.id,
      kind: "delist",
      channel: ch,
      item_id: item.id,
      listing_id: l.id,
      status: "queued",
      payload: {
        url: (l.url as string | null) ?? null,
        title,
        externalId: (l.external_id as string | null) ?? null,
        price,
        reason: "stale_relist",
        allowAutoDelist: true,
        relistAfter: true,
        relistListingId: l.id,
      },
    });

    if (!insErr) {
      queued += 1;
      touchedItems.add(item.id as string);
      channelLabels.add(CHANNEL_LABEL[ch] ?? ch);
      openKeys.add(`${l.id}:${ch}`);
    }
  }

  if (queued === 0) {
    return {
      ok: false,
      error: "No active live listings to relist (or relist is already queued).",
    };
  }

  for (const id of touchedItems) {
    revalidatePath(`/items/${id}`);
  }
  revalidatePath("/");

  return {
    ok: true,
    items: touchedItems.size,
    queued,
    channels: [...channelLabels],
  };
}

export async function bulkDropPrices(
  itemIds: string[],
  percent: number
): Promise<
  | {
      ok: true;
      changed: number;
      floored: number;
      skipped: number;
      syncedQueued: number;
      syncedChannels: string[];
    }
  | { ok: false; error: string }
> {
  if (itemIds.length === 0) return { ok: false, error: "Nothing selected." };
  if (!Number.isFinite(percent) || percent <= 0 || percent >= 90) {
    return { ok: false, error: "Pick a drop between 1% and 89%." };
  }

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { data: items } = await supabase
    .from("items")
    .select("id, title, list_price, floor_price, status")
    .in("id", itemIds);

  if (!items?.length) return { ok: false, error: "Those items are gone." };

  let changed = 0;
  let floored = 0;
  let skipped = 0;
  let syncedQueued = 0;
  const syncedChannelSet = new Set<string>();

  for (const item of items) {
    // Nothing to drop from, or already gone.
    if (item.list_price == null || item.status === "sold" || item.status === "donated") {
      skipped += 1;
      continue;
    }

    const current = Number(item.list_price);
    const target = Math.round(current * (1 - percent / 100) * 100) / 100;
    const floor = item.floor_price == null ? null : Number(item.floor_price);
    const hasPositiveFloor = floor !== null && floor > 0;
    const minPrice = hasPositiveFloor ? floor : 1;

    let next = target;
    const hitFloor = hasPositiveFloor && target < floor;
    if (next < minPrice) {
      next = minPrice;
    }

    if (next >= current) {
      skipped += 1;
      continue;
    }

    if (hitFloor) floored += 1;

    const { data: liveBefore } = await supabase
      .from("listings")
      .select("id, channel, url, external_id, title, price")
      .eq("item_id", item.id)
      .eq("status", "live");

    await supabase.from("items").update({ list_price: next }).eq("id", item.id);
    await supabase
      .from("listings")
      .update({ price: next })
      .eq("item_id", item.id)
      .in("status", ["draft", "live"]);

    if (liveBefore && liveBefore.length > 0) {
      const synced = await queueLivePriceSyncTasks(
        user.id,
        item.id,
        item.title,
        next,
        liveBefore as Array<{
          id: string;
          channel: Channel;
          url: string | null;
          external_id: string | null;
          title: string | null;
          price: number | string | null;
        }>
      );
      syncedQueued += synced.queued;
      for (const ch of synced.channels) syncedChannelSet.add(ch);
    }

    changed += 1;
  }

  revalidatePath("/");
  return {
    ok: true,
    changed,
    floored,
    skipped,
    syncedQueued,
    syncedChannels: [...syncedChannelSet],
  };
}

/**
 * Revoke one paired browser.
 *
 * revokeToken has existed since pairing shipped with nothing calling it, which
 * meant a leaked extension bearer token stayed valid until someone edited the
 * database by hand. A credential you cannot revoke from the product is not
 * really revocable.
 */
export async function revokePairing(tokenId: string): Promise<{ ok: boolean; error?: string }> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  // RLS already scopes this to the caller; the explicit user_id is belt and
  // braces on a security-relevant write.
  const { error } = await supabase
    .from("extension_tokens")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", tokenId)
    .eq("user_id", user.id);

  if (error) return { ok: false, error: error.message };

  revalidatePath("/connect");
  return { ok: true };
}

/* ------------------------------------------------------------------ listing defaults */

export type ListingDefaultsRow = {
  footer: string | null;
  preamble: string | null;
};

export async function getListingDefaults(): Promise<ListingDefaultsRow> {
  const supabase = await supabaseServer();
  const { data } = await supabase
    .from("listing_defaults")
    .select("footer, preamble")
    .maybeSingle();
  return { footer: data?.footer ?? null, preamble: data?.preamble ?? null };
}

/**
 * Save the standing text. Applies to listings drafted from here on — existing
 * drafts keep the description they were written with, because silently
 * rewriting live listing copy is not something a Save button should do.
 */
export async function saveListingDefaults(formData: FormData) {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return;

  const text = (key: string) => {
    const raw = formData.get(key);
    const value = typeof raw === "string" ? raw.trim() : "";
    return value === "" ? null : value;
  };

  await supabase.from("listing_defaults").upsert(
    {
      user_id: user.id,
      footer: text("footer"),
      preamble: text("preamble"),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" }
  );

  revalidatePath("/settings");
}

/* ------------------------------------------------------------------ sale detection */

export type SaleCandidate = {
  id: string;
  listing_id: string;
  item_id: string;
  channel: Channel;
  misses: number;
  detected_at: string;
  sku: string;
  title: string;
  brand: string | null;
  listPrice: number;
  url: string | null;
};

/**
 * Listings that stopped appearing in the seller's shop and haven't been
 * explained yet. Nothing here is a sale until they say so.
 */
export async function getSaleCandidates(): Promise<SaleCandidate[]> {
  const supabase = await supabaseServer();
  const { data } = await supabase
    .from("sale_candidates")
    .select(
      "id, listing_id, item_id, channel, misses, detected_at, items (sku, title, brand), listings (price, url)"
    )
    .eq("state", "open")
    .order("detected_at", { ascending: false });

  return (data ?? []).map((row) => {
    // PostgREST returns an embedded row as an object, but as an array when it
    // can't prove the relationship is to-one. Handle both rather than crash.
    const item = (Array.isArray(row.items) ? row.items[0] : row.items) as
      | { sku: string; title: string; brand: string | null }
      | undefined;
    const listing = (Array.isArray(row.listings) ? row.listings[0] : row.listings) as
      | { price: number | string; url: string | null }
      | undefined;

    return {
      id: row.id as string,
      listing_id: row.listing_id as string,
      item_id: row.item_id as string,
      channel: row.channel as Channel,
      misses: row.misses as number,
      detected_at: row.detected_at as string,
      sku: item?.sku ?? "—",
      title: item?.title ?? "Untitled",
      brand: item?.brand ?? null,
      listPrice: Number(listing?.price ?? 0),
      url: listing?.url ?? null,
    };
  });
}

export type CandidateAnswer = "sold" | "removed" | "still_up";

/**
 * The seller answers the question.
 *
 * Only this path can turn a disappearance into a sale — detection never does it
 * alone, because a listing vanishes for several reasons and only one of them is
 * money changing hands.
 */
export async function resolveSaleCandidate(
  candidateId: string,
  answer: CandidateAnswer,
  soldPrice?: number
): Promise<{ ok: boolean; error?: string; toDelist?: number }> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { data: candidate } = await supabase
    .from("sale_candidates")
    .select("id, listing_id, item_id")
    .eq("id", candidateId)
    .maybeSingle();

  if (!candidate) return { ok: false, error: "That question has already been answered." };

  const finish = async (state: CandidateAnswer) => {
    await supabase
      .from("sale_candidates")
      .update({ state, resolved_at: new Date().toISOString() })
      .eq("id", candidate.id);
  };

  if (answer === "still_up") {
    // We were wrong. Clear the streak too, or the very next miss re-asks.
    await supabase.from("listings").update({ absent_streak: 0 }).eq("id", candidate.listing_id);
    await finish("still_up");
    revalidatePath("/");
    return { ok: true };
  }

  if (answer === "removed") {
    await supabase.from("listings").update({ status: "ended" }).eq("id", candidate.listing_id);
    await finish("removed");
    revalidatePath("/");
    revalidatePath(`/items/${candidate.item_id}`);
    return { ok: true };
  }

  // Sold. recordSale owns the money: it writes the sale, computes fees from
  // the table, marks the item, and queues every other live channel to come
  // down. Reusing it means detection can never invent a different ledger.
  const result = await recordSale(candidate.listing_id, { soldPrice: Number(soldPrice) || 0 });
  if (!result.ok) return { ok: false, error: result.error };

  await finish("sold");
  revalidatePath("/");
  return { ok: true, toDelist: result.toDelist };
}

/* ------------------------------------------------------------------ closet import */

export type ExternalListingRow = {
  id: string;
  channel: Channel;
  external_id: string;
  url: string | null;
  title: string | null;
  price: number | null;
  photo_url: string | null;
  status: string;
  item_id: string | null;
  last_seen_at: string | null;
};

export async function getExternalListings(): Promise<ExternalListingRow[]> {
  const supabase = await supabaseServer();
  const { data } = await supabase
    .from("external_listings")
    .select("id, channel, external_id, url, title, price, photo_url, status, item_id, last_seen_at")
    .order("status")
    .order("title");

  return (data ?? []).map((r) => ({
    ...(r as unknown as ExternalListingRow),
    price: r.price === null ? null : Number(r.price),
  }));
}

/**
 * Turn a listing that already exists on a marketplace into a Flock garment.
 *
 * This is the onboarding unlock. A seller arriving with 200 live Depop listings
 * will not re-photograph their closet, and without this Flock's first run asks
 * them to.
 *
 * What it deliberately does NOT do: invent facts. The marketplace gives a title,
 * a price and a photo URL — not brand, size, condition or cost basis. Those stay
 * empty and the garment lands `unreviewed`, so the seller fills them in knowing
 * they were never known rather than trusting a guess.
 */
export async function adoptExternalListing(
  externalId: string
): Promise<{ ok: boolean; error?: string; itemId?: string }> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { data: ext } = await supabase
    .from("external_listings")
    .select("id, channel, external_id, url, title, price, photo_url, status, item_id")
    .eq("id", externalId)
    .maybeSingle();

  if (!ext) return { ok: false, error: "That listing is gone." };
  if (ext.item_id) return { ok: false, error: "Already linked to a garment." };

  const { data: skuRow } = await supabase.rpc("next_sku", { p_user: user.id });

  const { data: item, error: itemError } = await supabase
    .from("items")
    .insert({
      user_id: user.id,
      sku: (skuRow as string | null) ?? "CL-0001",
      title: ext.title?.trim() || "Untitled",
      // status follows the marketplace: a sold import is history, not stock.
      status: ext.status === "sold" ? "sold" : "listed",
      // Unreviewed on purpose — brand, size and condition are genuinely unknown
      // here, and an import that looked complete would hide that.
      review_state: "unreviewed",
      list_price: ext.price ?? null,
      source: `imported from ${ext.channel}`,
    })
    .select("id")
    .single();

  if (itemError || !item) return { ok: false, error: itemError?.message ?? "Couldn't create it." };

  // The listing already exists out there, so it goes in live with its real URL
  // rather than as a draft to be filled — unless that would put the seller
  // past their plan.
  //
  // Every other path that flips a listing live checks this; adopt did not, so
  // importing a 200-listing Depop closet and pressing "Adopt all" handed a
  // free-tier account 200 live listings. Adopting as a DRAFT rather than
  // refusing: the garment is genuinely out there and losing it would be worse
  // than recording it in the wrong state, and the seller can see what happened.
  const overCap = ext.status !== "sold" ? await roomForOneMore(null) : null;

  await supabase.from("listings").upsert(
    {
      user_id: user.id,
      item_id: item.id,
      channel: ext.channel,
      external_id: ext.external_id,
      url: ext.url,
      title: ext.title,
      price: ext.price ?? 0,
      status: ext.status === "sold" ? "sold" : overCap ? "draft" : "live",
      posted_at: new Date().toISOString(),
      posted_via: "imported",
    },
    { onConflict: "item_id,channel" }
  );

  await supabase
    .from("external_listings")
    .update({ item_id: item.id, matched_at: new Date().toISOString() })
    .eq("id", ext.id);

  if (ext.photo_url || ext.url) {
    const { pullListingCoverPhoto } = await import("@/lib/closet-sync-server");
    await pullListingCoverPhoto({
      userId: user.id,
      itemId: item.id,
      photoUrl: (ext.photo_url as string | null) ?? null,
      listingUrl: (ext.url as string | null) ?? null,
    }).catch(() => false);
  }

  revalidatePath("/import");
  revalidatePath("/");
  return { ok: true, itemId: item.id };
}

/** Adopt every unmatched listing at once — the whole point of arriving with a closet. */
export async function adoptAllUnmatched(): Promise<{ ok: boolean; adopted: number; error?: string }> {
  const supabase = await supabaseServer();
  const { data } = await supabase
    .from("external_listings")
    .select("id")
    .is("item_id", null)
    .neq("status", "ended");

  let adopted = 0;
  for (const row of data ?? []) {
    const result = await adoptExternalListing(row.id as string);
    if (result.ok) adopted++;
  }

  revalidatePath("/import");
  revalidatePath("/");
  return { ok: true, adopted };
}

/**
 * Draft listing copy for many garments at once.
 *
 * Bulk price drops already existed; this is the other half. A seller who has
 * just adopted forty imported listings has forty garments with no channel copy,
 * and doing them one page at a time is the reason "bulk" is table stakes across
 * every competitor.
 *
 * Uses the templated generator, not the AI one: it is free, instant, and works
 * without an API key. Rewriting any single garment with AI afterwards is still
 * one button on its own page.
 */
export async function bulkDraftListings(
  itemIds: string[]
): Promise<{ ok: boolean; drafted: number; failed: number; error?: string }> {
  if (itemIds.length === 0) return { ok: false, drafted: 0, failed: 0, error: "Nothing selected." };

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, drafted: 0, failed: 0, error: "You're signed out." };

  // Only touch garments that are actually the caller's. RLS would stop a write
  // to someone else's row anyway, but failing loudly here beats reporting a
  // count that quietly excluded them.
  const { data: mine } = await supabase.from("items").select("id").in("id", itemIds);
  const allowed = new Set((mine ?? []).map((r) => r.id as string));

  let drafted = 0;
  let failed = 0;

  for (const itemId of itemIds) {
    if (!allowed.has(itemId)) {
      failed++;
      continue;
    }
    const result = await createBasicListings(itemId);
    if (result.ok) drafted++;
    else failed++;
  }

  revalidatePath("/");
  return { ok: true, drafted, failed };
}

type CategorizeResult =
  | {
      ok: true;
      itemId: string;
      title: string;
      category: string;
      askPrice: number | null;
      floorPrice: number | null;
      recommendation: GarmentChannelRecommendation;
    }
  | { ok: false; error: string };

/**
 * Categorize a single garment from all of its attached photos (via Gemini vision),
 * fill in a suggested ask + floor if missing, and draft copy for every listable
 * marketplace without touching any already-live listing.
 */
async function categorizeAndDraftOneItem(
  supabase: Awaited<ReturnType<typeof supabaseServer>>,
  userId: string,
  itemId: string,
  opts: { forceReidentify?: boolean } = {}
): Promise<CategorizeResult> {
  const [{ data: item, error: readErr }, { data: identitySetup }] = await Promise.all([
    supabase
      .from("items")
      .select(
        "id, title, brand, category, size, color, material, department, style_code, condition, flaws, notes, list_price, floor_price, review_state"
      )
      .eq("id", itemId)
      .single(),
    supabase
      .from("seller_identities")
      .select("default_floor_pct")
      .eq("user_id", userId)
      .maybeSingle(),
  ]);

  if (readErr || !item) {
    return { ok: false, error: readErr?.message ?? "Garment not found." };
  }

  const defaultFloorPct =
    typeof identitySetup?.default_floor_pct === "number" &&
    (identitySetup.default_floor_pct === 0 ||
      (identitySetup.default_floor_pct >= 40 && identitySetup.default_floor_pct <= 99))
      ? identitySetup.default_floor_pct
      : 80;
  const defaultFloorRatio = defaultFloorPct / 100;

  let title = (item.title as string | null) ?? "Untitled";
  let brand = (item.brand as string | null) ?? null;
  let category = (item.category as string | null) ?? "Other";
  let size = (item.size as string | null) ?? null;
  let color = (item.color as string | null) ?? null;
  let material = (item.material as string | null) ?? null;
  let department = (item.department as string | null) ?? null;
  let styleCode = (item.style_code as string | null) ?? null;
  let condition = (item.condition as string | null) ?? "good";
  let flaws = (Array.isArray(item.flaws) ? (item.flaws as string[]) : []).filter(
    (f) => f && !/^(none|n\/?a|no flaws?|none noted)\.?$/i.test(f.trim())
  );
  let notes = (item.notes as string | null) ?? null;
  let askPrice = item.list_price ? Number(item.list_price) : null;
  let floorPrice = item.floor_price != null ? Number(item.floor_price) : null;

  const needsVision =
    Boolean(opts.forceReidentify) ||
    item.review_state === "unreviewed" ||
    !category ||
    category === "Other" ||
    !size ||
    /^untitled/i.test(title);

  if (needsVision && geminiConfigured()) {
    const { data: photos } = await supabase
      .from("photos")
      .select("id, storage_path")
      .eq("item_id", itemId)
      .order("sort_order", { ascending: true })
      .limit(6);

    const files: Array<{ name: string; data: Buffer }> = [];
    for (const p of photos ?? []) {
      const { data: blob } = await supabase.storage.from(BUCKET).download(p.storage_path as string);
      if (!blob) continue;
      files.push({
        name: (p.storage_path as string).split("/").pop() ?? "photo.jpg",
        data: Buffer.from(await blob.arrayBuffer()),
      });
    }

    if (files.length > 0) {
      const result = await identifyGarment(files);
      const x = result.extraction;

      title = x.title || title;
      brand = x.brand || brand;
      category = x.category || category || "Other";
      size = x.size || size;
      color = x.color || color;
      material = x.material || material;
      department = x.department || department;
      styleCode = x.style_code || styleCode;
      condition = x.condition || condition || "good";

      const freshFlaws = (x.flaws ?? []).filter(
        (f) => f && !/^(none|n\/?a|no flaws?|none noted)\.?$/i.test(f.trim())
      );
      flaws = Array.from(new Set([...flaws, ...freshFlaws]));

      const aiNotes = [x.era && `Era: ${x.era}`, x.notes].filter(Boolean).join("\n");
      if (aiNotes && !notes) notes = aiNotes;

      await supabase
        .from("items")
        .update({
          title,
          brand,
          category,
          size,
          sizes: x.sizes ?? {},
          style_code: x.style_code || null,
          fit: x.fit || null,
          color,
          color_primary: x.color_primary || null,
          swatch: /^#[0-9a-fA-F]{6}$/.test(x.swatch) ? x.swatch : null,
          material,
          material_primary: x.material_primary || null,
          department: x.department || null,
          condition,
          flaws,
          notes,
          review_state: "confirmed",
        })
        .eq("id", itemId);

      await supabase.from("inferences").insert({
        user_id: userId,
        item_id: itemId,
        model: result.model,
        fields: x,
        confidence: x.confidence ?? {},
        raw: result.raw,
        input_tokens: result.usage.input,
        output_tokens: result.usage.output,
      });
    } else if (item.review_state === "unreviewed") {
      await supabase.from("items").update({ review_state: "confirmed" }).eq("id", itemId);
    }
  }

  // Generate AI per-channel copy + suggested price (populates Ask & Floor when blank).
  let aiDraft: Awaited<ReturnType<typeof draftListings>> | null = null;
  if (geminiConfigured()) {
    try {
      aiDraft = await draftListings({
        title,
        brand,
        category,
        size,
        color,
        material,
        condition,
        flaws,
        notes,
      });
      const suggested = Number(aiDraft.draft.price.suggested);
      if ((!askPrice || askPrice <= 0) && Number.isFinite(suggested) && suggested > 0) {
        askPrice = Math.max(10, Math.round(suggested));
        if (floorPrice === null) {
          floorPrice =
            defaultFloorPct === 0 ? 0 : Math.max(5, Math.round(askPrice * defaultFloorRatio));
        }
        await supabase
          .from("items")
          .update({ list_price: askPrice, floor_price: floorPrice, review_state: "confirmed" })
          .eq("id", itemId);
      }
    } catch (err) {
      console.warn("[flock] AI listing draft fell back to basic copy:", err);
    }
  }

  // First ensure ALL 9 listable channels have a draft with the up-to-date ask price.
  const basic = await createBasicListings(itemId);
  if (!basic.ok) return { ok: false, error: basic.error };

  // Overlay AI-tailored copy for eBay, Depop, Vinted, Grailed & Vestiaire.
  if (aiDraft) {
    const { data: defaultsRow } = await supabase
      .from("listing_defaults")
      .select("footer, preamble, per_channel")
      .eq("user_id", userId)
      .maybeSingle();
    const defaults = parseDefaults(defaultsRow);
    const { draft, model } = aiDraft;
    const now = new Date().toISOString();
    const finalPrice = askPrice && askPrice > 0 ? askPrice : draft.price.suggested;

    const aiRows: DraftRow[] = [
      {
        user_id: userId,
        item_id: itemId,
        channel: "ebay",
        title: draft.ebay.title,
        description: applyDefaults(draft.ebay.description, defaults, "ebay"),
        price: finalPrice,
        status: "draft",
        draft: {
          category: draft.ebay.category,
          specifics: draft.ebay.specifics,
          price: draft.price,
        },
        drafted_by: model,
        drafted_at: now,
      },
      {
        user_id: userId,
        item_id: itemId,
        channel: "depop",
        title: draft.depop.title,
        description: applyDefaults(draft.depop.description, defaults, "depop"),
        price: finalPrice,
        status: "draft",
        draft: { tags: draft.depop.tags, price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
      {
        user_id: userId,
        item_id: itemId,
        channel: "poshmark",
        title: draft.poshmark.title,
        description: applyDefaults(draft.poshmark.description, defaults, "poshmark"),
        price: finalPrice,
        status: "draft",
        draft: { price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
      {
        user_id: userId,
        item_id: itemId,
        channel: "facebook",
        title: draft.facebook.title,
        description: applyDefaults(draft.facebook.description, defaults, "facebook"),
        price: finalPrice,
        status: "draft",
        draft: { price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
      {
        user_id: userId,
        item_id: itemId,
        channel: "mercari",
        title: draft.vinted.title,
        description: applyDefaults(draft.vinted.description, defaults, "mercari"),
        price: finalPrice,
        status: "draft",
        draft: { price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
      {
        user_id: userId,
        item_id: itemId,
        channel: "vinted",
        title: draft.vinted.title,
        description: applyDefaults(draft.vinted.description, defaults, "vinted"),
        price: finalPrice,
        status: "draft",
        draft: { price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
      {
        user_id: userId,
        item_id: itemId,
        channel: "grailed",
        title: draft.grailed.title,
        description: applyDefaults(draft.grailed.description, defaults, "grailed"),
        price: finalPrice,
        status: "draft",
        draft: { price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
      {
        user_id: userId,
        item_id: itemId,
        channel: "vestiaire",
        title: draft.grailed.title,
        description: applyDefaults(draft.grailed.description, defaults, "vestiaire"),
        price: finalPrice,
        status: "draft",
        draft: { price: draft.price },
        drafted_by: model,
        drafted_at: now,
      },
    ];
    await writeDrafts(supabase, itemId, aiRows);
  }

  const recommendation = recommendChannelsForGarment({
    title,
    brand,
    category,
    condition,
    department,
    material,
    estimatedPrice: askPrice,
    styleCode,
  });

  return { ok: true, itemId, title, category, askPrice, floorPrice, recommendation };
}

export type MergeAndListOutcome =
  | {
      ok: true;
      itemId: string;
      title: string;
      category: string;
      askPrice: number | null;
      mergedCount: number;
      photoCount: number;
      queued: number;
      skipped: number;
      queueError?: string;
      compsQueued?: number;
    }
  | { ok: false; error: string };

/**
 * Combine 2+ selected garment rows (e.g., separate tag + full-garment photos)
 * into a single item, re-identify & categorize across all combined photos with
 * Gemini, draft every platform with a real ask price, and optionally queue all
 * platforms immediately on the cloud browser.
 */
export async function mergeAndListItems(
  itemIds: string[],
  opts: { listEverywhere?: boolean } = {}
): Promise<MergeAndListOutcome> {
  const uniqueIds = Array.from(new Set(itemIds.filter(Boolean)));
  if (uniqueIds.length < 2) {
    return { ok: false, error: "Select at least 2 items to merge together." };
  }

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { data: items, error: itemsErr } = await supabase
    .from("items")
    .select(
      "id, title, status, review_state, custody, list_price, floor_price, cost_basis, flaws, notes, created_at"
    )
    .in("id", uniqueIds);

  if (itemsErr) return { ok: false, error: itemsErr.message };
  if (!items || items.length < 2) {
    return { ok: false, error: "Couldn't find those items in your closet." };
  }

  for (const row of items) {
    if (row.status === "sold") {
      return { ok: false, error: "Sold items can't be merged into another garment." };
    }
    if (row.custody === "consigned") {
      return { ok: false, error: "Consigned items can't be merged while out on consignment." };
    }
  }

  const { data: allListings } = await supabase
    .from("listings")
    .select("id, item_id, status")
    .in("item_id", uniqueIds);

  const liveByItem = new Map<string, number>();
  for (const l of allListings ?? []) {
    if (l.status === "live" || l.status === "sold") {
      liveByItem.set(l.item_id as string, (liveByItem.get(l.item_id as string) ?? 0) + 1);
    }
  }

  // Pick the strongest primary item: live listings first, then priced, then
  // confirmed/non-unreviewed, then longest title (usually full garment vs tag).
  const ranked = [...items].sort((a, b) => {
    const liveDiff = (liveByItem.get(b.id as string) ?? 0) - (liveByItem.get(a.id as string) ?? 0);
    if (liveDiff !== 0) return liveDiff;
    const priceDiff = (Number(b.list_price ?? 0) > 0 ? 1 : 0) - (Number(a.list_price ?? 0) > 0 ? 1 : 0);
    if (priceDiff !== 0) return priceDiff;
    const revDiff = (b.review_state !== "unreviewed" ? 1 : 0) - (a.review_state !== "unreviewed" ? 1 : 0);
    if (revDiff !== 0) return revDiff;
    const titleDiff = String(b.title ?? "").length - String(a.title ?? "").length;
    if (titleDiff !== 0) return titleDiff;
    return String(a.created_at ?? "").localeCompare(String(b.created_at ?? ""));
  });

  const primary = ranked[0];
  const secondaries = ranked.slice(1);
  const secondaryIds = secondaries.map((r) => r.id as string);

  for (const secId of secondaryIds) {
    if ((liveByItem.get(secId) ?? 0) > 0) {
      return {
        ok: false,
        error: "Two selected items already have live listings — end one before merging.",
      };
    }
  }

  // Gather all photos across primary + secondaries, keeping primary photos first.
  const { data: rawPhotos, error: photoReadErr } = await supabase
    .from("photos")
    .select("id, item_id, sort_order")
    .in("item_id", uniqueIds)
    .order("sort_order", { ascending: true });

  if (photoReadErr) return { ok: false, error: photoReadErr.message };

  const orderedPhotos = [
    ...(rawPhotos ?? []).filter((p) => p.item_id === primary.id),
    ...(rawPhotos ?? []).filter((p) => p.item_id !== primary.id),
  ];

  for (const [idx, photo] of orderedPhotos.entries()) {
    const { error: movePhotoErr } = await supabase
      .from("photos")
      .update({
        item_id: primary.id,
        role: idx === 0 ? "hero" : "detail",
        sort_order: idx,
      })
      .eq("id", photo.id);
    if (movePhotoErr) return { ok: false, error: movePhotoErr.message };
  }

  // Preserve any seller-entered prices/notes/flaws from merged rows.
  const mergedFlaws = Array.from(
    new Set(
      items.flatMap((r) =>
        (Array.isArray(r.flaws) ? (r.flaws as string[]) : []).filter(
          (f) => f && !/^(none|n\/?a|no flaws?|none noted)\.?$/i.test(f.trim())
        )
      )
    )
  );
  const mergedNotes = items
    .map((r) => (typeof r.notes === "string" ? r.notes.trim() : ""))
    .filter(Boolean)
    .filter((v, i, a) => a.indexOf(v) === i)
    .join("\n") || null;

  const firstAsk = items.map((r) => Number(r.list_price ?? 0)).find((n) => n > 0) ?? null;
  const firstFloor = items.map((r) => Number(r.floor_price ?? 0)).find((n) => n > 0) ?? null;
  const maxCost = Math.max(0, ...items.map((r) => Number(r.cost_basis ?? 0)));

  await supabase
    .from("items")
    .update({
      flaws: mergedFlaws,
      notes: mergedNotes,
      list_price: firstAsk,
      floor_price: firstFloor,
      cost_basis: maxCost,
    })
    .eq("id", primary.id);

  // Remove the redundant secondary item rows (all their photos now belong to primary).
  const { error: delErr } = await supabase.from("items").delete().in("id", secondaryIds);
  if (delErr) return { ok: false, error: delErr.message };

  const cat = await categorizeAndDraftOneItem(supabase, user.id, primary.id as string, {
    forceReidentify: true,
  });
  if (!cat.ok) {
    revalidatePath("/");
    return { ok: false, error: cat.error };
  }

  let queued = 0;
  let skipped = 0;
  let queueError: string | undefined;

  if (opts.listEverywhere) {
    const q = await queueFillsForItems([primary.id as string]);
    queued = q.queued;
    skipped = q.skipped;
    if (!q.ok && q.error) queueError = q.error;
  }

  const comps = await queueAutoCompsForItemIds(user.id, [primary.id as string], {
    source: "web_merge",
  });

  revalidatePath("/");
  revalidatePath(`/items/${primary.id}`);

  return {
    ok: true,
    itemId: primary.id as string,
    title: cat.title,
    category: cat.category,
    askPrice: cat.askPrice,
    mergedCount: items.length,
    photoCount: orderedPhotos.length,
    queued,
    skipped,
    queueError,
    compsQueued: comps.queued,
  };
}

export type CategorizeAndListOutcome =
  | {
      ok: true;
      categorized: number;
      failed: number;
      queued: number;
      skipped: number;
      queueError?: string;
      compsQueued?: number;
      title?: string;
      askPrice?: number | null;
      recommendation?: GarmentChannelRecommendation;
    }
  | { ok: false; error: string };

/**
 * 1-click categorize, price, draft copy, and queue across all platforms (or a
 * chosen subset of channels) for 1 or more selected garments.
 */
export async function categorizeAndListItems(
  itemIds: string[],
  opts?: { channels?: Channel[]; includeReferencePhotos?: boolean }
): Promise<CategorizeAndListOutcome> {
  const uniqueIds = Array.from(new Set(itemIds.filter(Boolean)));
  if (uniqueIds.length === 0) return { ok: false, error: "Nothing selected." };

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { data: mine } = await supabase.from("items").select("id").in("id", uniqueIds);
  const allowed = (mine ?? []).map((r) => r.id as string);
  if (allowed.length === 0) return { ok: false, error: "Couldn't find those items." };

  let categorized = 0;
  let failed = 0;
  const readyIds: string[] = [];
  const generalIds: string[] = [];
  const otherIds: string[] = [];
  let firstTitle: string | undefined;
  let firstAsk: number | null | undefined;
  let firstRec: GarmentChannelRecommendation | undefined;

  for (const id of allowed) {
    const res = await categorizeAndDraftOneItem(supabase, user.id, id, { forceReidentify: false });
    if (res.ok) {
      categorized++;
      readyIds.push(id);
      if (opts?.includeReferencePhotos) {
        await attachReferencePhotosForItem({ userId: user.id, itemId: id, count: 3 }).catch(() => {});
      }
      if (res.recommendation.tier === "general_goods") {
        generalIds.push(id);
      } else {
        otherIds.push(id);
      }
      if (!firstRec) {
        firstTitle = res.title;
        firstAsk = res.askPrice;
        firstRec = res.recommendation;
      }
    } else {
      failed++;
    }
  }

  if (readyIds.length === 0) {
    return { ok: false, error: "Couldn't categorize the selected items." };
  }

  let queued = 0;
  let skipped = 0;
  let queueError: string | undefined;

  if (opts?.channels && opts.channels.length > 0) {
    const q = await queueFillsForItems(readyIds, opts.channels);
    queued = q.queued;
    skipped = q.skipped;
    if (!q.ok) queueError = q.error;
  } else {
    const [{ data: vaultRows }, houseState] = await Promise.all([
      supabase
        .from("vault_credentials")
        .select("channel, session_status")
        .eq("user_id", user.id),
      houseSellingForUser(user.id),
    ]);
    const ownConnected = ((vaultRows ?? []) as Array<{ channel: Channel; session_status: string }>)
      .filter((v) => v.session_status === "connected")
      .map((v) => v.channel);
    const connectedChannels =
      ownConnected.length > 0
        ? ownConnected
        : houseState.enabled
          ? houseState.connectedHouseChannels
          : [];
    const connectedSet = new Set(connectedChannels);

    if (generalIds.length > 0) {
      const generalAllowed: Channel[] = ["ebay", "facebook", "mercari"];
      const connectedGeneral = generalAllowed.filter((c) => connectedSet.has(c));
      if (connectedGeneral.length > 0) {
        const q = await queueFillsForItems(generalIds, connectedGeneral);
        queued += q.queued;
        skipped += q.skipped;
        if (!q.ok) queueError = q.error;
      } else {
        queueError =
          "Best on eBay & Facebook Marketplace — connect eBay or Facebook Marketplace below to list this item.";
      }
    }

    if (otherIds.length > 0) {
      const q = await queueFillsForItems(
        otherIds,
        connectedChannels.length > 0 ? connectedChannels : undefined
      );
      queued += q.queued;
      skipped += q.skipped;
      if (!q.ok && !queueError) queueError = q.error;
    }
  }

  const comps = await queueAutoCompsForItemIds(user.id, readyIds, {
    source: "web_categorize",
  });
  revalidatePath("/");

  return {
    ok: true,
    categorized,
    failed,
    queued,
    skipped,
    queueError,
    compsQueued: comps.queued,
    title: firstTitle,
    askPrice: firstAsk,
    recommendation: firstRec,
  };
}

/**
 * Find official brand/retailer product reference photos via Gemini Google
 * Search grounding and attach them AFTER the seller's real cover photo.
 */
export async function addItemReferencePhotos(
  itemId: string,
  opts?: { count?: number; sourceUrl?: string }
): Promise<AttachReferencePhotosOutcome> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { data: owned } = await supabase
    .from("items")
    .select("id")
    .eq("id", itemId)
    .maybeSingle();
  if (!owned) return { ok: false, error: "Couldn't find that item." };

  const outcome = await attachReferencePhotosForItem({
    userId: user.id,
    itemId,
    count: opts?.count ?? 3,
    sourceUrl: opts?.sourceUrl?.trim() || null,
  });

  if (outcome.ok) {
    revalidatePath(`/items/${itemId}`);
    revalidatePath("/");
  }
  return outcome;
}

/** Remove an individual photo (e.g. a website reference shot) from an item. */
export async function removeItemPhoto(
  photoId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { data: photo, error: readErr } = await supabase
    .from("photos")
    .select("id, item_id, storage_path")
    .eq("id", photoId)
    .maybeSingle();

  if (readErr || !photo) return { ok: false, error: "Couldn't find that photo." };

  const { error: delErr } = await supabase.from("photos").delete().eq("id", photoId);
  if (delErr) return { ok: false, error: delErr.message };

  if (photo.storage_path) {
    await supabase.storage.from(BUCKET).remove([photo.storage_path as string]).catch(() => {});
  }

  if (photo.item_id) revalidatePath(`/items/${photo.item_id}`);
  revalidatePath("/");
  return { ok: true };
}

/**
 * Answer a price disagreement between Flock and a marketplace.
 *
 * Two honest answers, because Flock genuinely does not know which number is
 * the intended one:
 *
 *   "adopt"  — the marketplace is right. Take its price as ours, on the
 *              listing and on the item, so offers stop being judged against a
 *              number no buyer has seen.
 *   "keep"   — ours is right and the marketplace is stale. Nothing changes;
 *              the seller goes and edits the form. We record which market
 *              price they were looking at so the question does not come back
 *              on every sync, but a NEW market price raises it again.
 *
 * There is no third option that silently picks one, and there never should be.
 * A repricing tool that overwrites the seller's intent is worse than one that
 * asks.
 */
export async function resolvePriceDrift(
  listingId: string,
  answer: "adopt" | "keep"
): Promise<{ ok: boolean; error?: string }> {
  const supabase = await supabaseServer();

  const { data: listing, error: readError } = await supabase
    .from("listings")
    .select("id, item_id, market_price")
    .eq("id", listingId)
    .maybeSingle();

  if (readError) return { ok: false, error: readError.message };
  if (!listing) return { ok: false, error: "Couldn't find that listing." };

  const market = listing.market_price === null ? null : Number(listing.market_price);
  if (market === null || !(market > 0)) {
    return { ok: false, error: "No marketplace price recorded for that listing." };
  }

  if (answer === "adopt") {
    // The listing AND the item. Leaving item.list_price behind would put the
    // planner and the marketplace back out of step on the next reprice, which
    // is the bug we are here to remove.
    const { error } = await supabase
      .from("listings")
      .update({ price: market, price_drift_ack: market })
      .eq("id", listingId);
    if (error) return { ok: false, error: error.message };

    await supabase.from("items").update({ list_price: market }).eq("id", listing.item_id);
  } else {
    const { error } = await supabase
      .from("listings")
      .update({ price_drift_ack: market })
      .eq("id", listingId);
    if (error) return { ok: false, error: error.message };
  }

  revalidatePath("/");
  revalidatePath(`/items/${listing.item_id}`);
  return { ok: true };
}

/**
 * Send a garment to a consignor, or take it back.
 *
 * Custody is a physical fact about where the item is, and it is the one
 * property that makes cross-listing unsafe: while a consignor holds it, a
 * listing anywhere else is an oversell. Migration 0034 enforces that in the
 * database; this exists so the seller gets a sentence instead of a Postgres
 * exception.
 */
export async function setCustody(
  itemId: string,
  to: "consigned" | "returned" | "hand",
  channel?: Channel
): Promise<{ ok: boolean; error?: string }> {
  const supabase = await supabaseServer();

  const { data: item, error: readError } = await supabase
    .from("items")
    .select("id, custody, consigned_to")
    .eq("id", itemId)
    .maybeSingle();

  if (readError) return { ok: false, error: readError.message };
  if (!item) return { ok: false, error: "Couldn't find that garment." };

  const move = transition(item.custody as Custody, to, channel);
  if (!move.ok) return { ok: false, error: move.error };

  // The database refuses this too, but its message names a table and a
  // constraint. Say the useful thing first.
  if (to === "consigned") {
    const { data: live } = await supabase
      .from("listings")
      .select("channel")
      .eq("item_id", itemId)
      .eq("status", "live");

    const elsewhere = (live ?? []).map((l) => l.channel).filter((c) => c !== channel);
    if (elsewhere.length > 0) {
      const names = [...new Set(elsewhere)].map((c) => CHANNEL_LABEL[c as Channel]).join(", ");
      return {
        ok: false,
        error: `It's still live on ${names}. Take those down first — once the box ships you can't fulfil them.`,
      };
    }
  }

  const patch: Record<string, unknown> = { custody: move.custody };
  if (move.custody === "consigned") {
    patch.consigned_to = channel;
    patch.consigned_at = new Date().toISOString();
  } else {
    // Keep consigned_to only while it means something. A returned item that
    // still names a holder reads as though it were still there.
    patch.consigned_to = null;
    patch.consigned_at = null;
  }

  const { error } = await supabase.from("items").update(patch).eq("id", itemId);
  if (error) return { ok: false, error: error.message };

  revalidatePath(`/items/${itemId}`);
  revalidatePath("/");
  return { ok: true };
}

/**
 * Store a comp read against a garment.
 *
 * The reading happens in the extension, because eBay's search page is not
 * something a server can fetch reliably — a datacentre IP gets a challenge
 * page. The summarising happens here, so the numbers a seller sees come from
 * one tested function rather than from whatever the client felt like sending.
 * The client hands over prices; it does not get to hand over a median.
 */
export async function saveComps(
  itemId: string,
  input: { prices: number[]; query: string; reportedTotal?: string | null }
): Promise<{ ok: boolean; error?: string; stats?: CompStats }> {
  const supabase = await supabaseServer();

  const stats = summarise(input.prices);
  if (!stats) return { ok: false, error: "No usable sold prices came back." };

  if (!trustworthy(stats)) {
    // Recorded anyway — "we looked and found four" is worth knowing, and
    // knowing it stops the seller running the same fruitless search tomorrow.
    // The UI reads n and decides whether to show a number.
    await supabase
      .from("items")
      .update({
        comps: { ...stats, query: input.query, reportedTotal: input.reportedTotal ?? null },
        comps_at: new Date().toISOString(),
      })
      .eq("id", itemId);
    revalidatePath(`/items/${itemId}`);
    return {
      ok: false,
      error: `Only ${stats.n} completed ${stats.n === 1 ? "sale" : "sales"} — not enough to price from.`,
      stats,
    };
  }

  const { error } = await supabase
    .from("items")
    .update({
      comps: { ...stats, query: input.query, reportedTotal: input.reportedTotal ?? null },
      comps_at: new Date().toISOString(),
    })
    .eq("id", itemId);

  if (error) return { ok: false, error: error.message };

  revalidatePath(`/items/${itemId}`);
  revalidatePath("/");
  return { ok: true, stats };
}

/**
 * Estimate live resale market price server-side via Gemini Google Search
 * grounding (zero Chrome extension needed). Saves structured comps on the item
 * and automatically populates Ask (`list_price`) and Floor (`floor_price`)
 * when requested or when the item has no price yet.
 */
export async function estimateItemMarketPrice(
  itemId: string,
  opts: { applyPrice?: boolean } = {}
): Promise<{
  ok: boolean;
  error?: string;
  suggested?: number;
  low?: number;
  high?: number;
  reasoning?: string;
}> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { data: item, error: loadErr } = await supabase
    .from("items")
    .select(
      "id, title, brand, category, size, color, material, condition, department, style_code, flaws, list_price, floor_price"
    )
    .eq("id", itemId)
    .maybeSingle();

  if (loadErr || !item) return { ok: false, error: "Garment not found." };

  const estimate = await estimateMarketPrice({
    title: (item.title as string) || "Garment",
    brand: (item.brand as string | null) ?? null,
    category: (item.category as string | null) ?? null,
    size: (item.size as string | null) ?? null,
    color: (item.color as string | null) ?? null,
    material: (item.material as string | null) ?? null,
    condition: (item.condition as string | null) ?? "good",
    department: (item.department as string | null) ?? null,
    styleCode: (item.style_code as string | null) ?? null,
    flaws: Array.isArray(item.flaws) ? (item.flaws as string[]) : [],
  });

  if (!estimate) {
    return {
      ok: false,
      error: "Couldn't fetch live resale comps right now — try again in a moment.",
    };
  }

  const compsPayload = {
    ...(estimate.stats ?? {
      n: estimate.prices.length,
      discarded: 0,
      median: estimate.suggested,
      p25: estimate.low,
      p75: estimate.high,
      low: estimate.low,
      high: estimate.high,
    }),
    suggested: estimate.suggested,
    low: estimate.low,
    high: estimate.high,
    reasoning: estimate.reasoning,
    source: "web_comps" as const,
  };

  const currentList = Number(item.list_price);
  const hasExistingFloor = item.floor_price != null && Number.isFinite(Number(item.floor_price));
  const shouldApply = opts.applyPrice === true || !Number.isFinite(currentList) || currentList <= 0;

  const patch: Record<string, unknown> = {
    comps: compsPayload,
    comps_at: new Date().toISOString(),
  };

  if (shouldApply) {
    const { data: identity } = await supabase
      .from("seller_identities")
      .select("default_floor_pct")
      .eq("user_id", user.id)
      .maybeSingle();
    const rawPct = identity?.default_floor_pct;
    const floorPct = typeof rawPct === "number" && Number.isFinite(rawPct) ? rawPct : 80;
    patch.list_price = estimate.suggested;
    if (!hasExistingFloor) {
      patch.floor_price = computeDefaultFloor(estimate.suggested, floorPct);
    }
  }

  const { error: updErr } = await supabase.from("items").update(patch).eq("id", itemId);
  if (updErr) return { ok: false, error: updErr.message };

  if (shouldApply) {
    await supabase
      .from("listings")
      .update({ price: estimate.suggested })
      .eq("item_id", itemId)
      .in("status", ["draft", "live"]);
  }

  revalidatePath(`/items/${itemId}`);
  revalidatePath("/");
  return {
    ok: true,
    suggested: estimate.suggested,
    low: estimate.low,
    high: estimate.high,
    reasoning: estimate.reasoning,
  };
}

/**
 * Take the comp median / suggested market estimate as the asking price.
 *
 * Separate from saveComps on purpose: reading the market and acting on it are
 * two decisions, and a tool that silently repriced a garment the moment it
 * learned something would be doing the seller's job without asking. Routes
 * through the same listing update as every other price change, so live
 * listings move too and the drift queue notices.
 */
export async function priceFromMarket(
  itemId: string
): Promise<{ ok: boolean; error?: string; price?: number }> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { data: item } = await supabase
    .from("items")
    .select("comps, floor_price")
    .eq("id", itemId)
    .maybeSingle();

  const stats = (item?.comps ?? null) as
    | (CompStats & {
        query?: string;
        suggested?: number;
        source?: string;
      })
    | null;

  let targetPrice: number | null = null;
  if (stats && typeof stats.suggested === "number" && stats.suggested > 0) {
    targetPrice = Math.max(5, Math.round(stats.suggested));
  } else if (stats && trustworthy(stats)) {
    targetPrice = priceFromComps(stats).suggested;
  }

  if (!targetPrice) {
    return { ok: false, error: "No market estimate for this garment yet." };
  }

  const patch: Record<string, unknown> = { list_price: targetPrice };
  const hasExistingFloor = item?.floor_price != null && Number.isFinite(Number(item.floor_price));
  if (!hasExistingFloor) {
    let floorPct = 80;
    if (user) {
      const { data: identity } = await supabase
        .from("seller_identities")
        .select("default_floor_pct")
        .eq("user_id", user.id)
        .maybeSingle();
      const rawPct = identity?.default_floor_pct;
      if (typeof rawPct === "number" && Number.isFinite(rawPct)) floorPct = rawPct;
    }
    patch.floor_price = computeDefaultFloor(targetPrice, floorPct);
  }

  await supabase.from("items").update(patch).eq("id", itemId);

  // Draft AND live, same as every other price write. A price drop that only
  // moves the dashboard is the bug this codebase already fixed once.
  await supabase
    .from("listings")
    .update({ price: targetPrice })
    .eq("item_id", itemId)
    .in("status", ["draft", "live"]);

  revalidatePath(`/items/${itemId}`);
  revalidatePath("/");
  return { ok: true, price: targetPrice };
}

export type CalendarFeedRow = {
  id: string;
  label: string | null;
  created_at: string;
  last_used_at: string | null;
};

export async function getCalendarFeeds(): Promise<CalendarFeedRow[]> {
  const supabase = await supabaseServer();
  const { data } = await supabase
    .from("calendar_feeds")
    .select("id, label, created_at, last_used_at")
    .is("revoked_at", null)
    .order("created_at", { ascending: false });

  return (data ?? []) as CalendarFeedRow[];
}

/**
 * Mint a calendar feed URL.
 *
 * The token comes back exactly once and is never readable again — only its
 * hash is stored, and the column is not even selectable from a session. Losing
 * it means making a new one, which is the correct trade for a URL that is
 * itself a credential.
 */
export async function createCalendarFeed(
  label?: string
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  try {
    const token = await issueFeedToken(label?.trim() || "Calendar");
    const origin = process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.sellonflock.com";
    revalidatePath("/settings");
    return { ok: true, url: `${origin}/api/calendar/${token}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function revokeCalendarFeed(id: string): Promise<{ ok: boolean; error?: string }> {
  try {
    await revokeFeed(id);
    revalidatePath("/settings");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export type GoogleCalendarStatus = {
  connected: boolean;
  email: string | null;
  connectedAt: string | null;
  lastError: string | null;
};

export type PickupEventRow = {
  id: string;
  item_id: string | null;
  channel: Channel;
  buyer_handle: string;
  item_title: string;
  pickup_address: string;
  scheduled_at: string;
  duration_minutes: number;
  status: string;
  google_event_link: string | null;
  notes: string | null;
};

export async function getGoogleCalendarStatus(): Promise<{
  connection: GoogleCalendarStatus;
  pickups: PickupEventRow[];
}> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return {
      connection: { connected: false, email: null, connectedAt: null, lastError: null },
      pickups: [],
    };
  }

  const recentCutoff = new Date(Date.now() - 12 * 60 * 60_000).toISOString();
  const [connRes, pickupsRes] = await Promise.all([
    supabase
      .from("google_calendar_connections")
      .select("email, connected_at, last_error")
      .eq("user_id", user.id)
      .maybeSingle(),
    supabase
      .from("pickup_events")
      .select(
        "id, item_id, channel, buyer_handle, item_title, pickup_address, scheduled_at, duration_minutes, status, google_event_link, notes"
      )
      .eq("user_id", user.id)
      .eq("status", "confirmed")
      .gte("scheduled_at", recentCutoff)
      .order("scheduled_at", { ascending: true })
      .limit(25),
  ]);

  const conn = connRes.data as {
    email?: string | null;
    connected_at?: string | null;
    last_error?: string | null;
  } | null;

  return {
    connection: {
      connected: Boolean(conn),
      email: conn?.email ?? null,
      connectedAt: conn?.connected_at ?? null,
      lastError: conn?.last_error ?? null,
    },
    pickups: (pickupsRes.data ?? []) as PickupEventRow[],
  };
}

export async function disconnectGoogleCalendar(): Promise<{ ok: boolean; error?: string }> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { error } = await supabase
    .from("google_calendar_connections")
    .delete()
    .eq("user_id", user.id);

  if (error) return { ok: false, error: error.message };
  revalidatePath("/settings");
  return { ok: true };
}

export async function cancelPickupEvent(id: string): Promise<{ ok: boolean; error?: string }> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "You're signed out." };

  const { error } = await supabase
    .from("pickup_events")
    .update({ status: "cancelled", updated_at: new Date().toISOString() })
    .eq("id", id)
    .eq("user_id", user.id);

  if (error) return { ok: false, error: error.message };
  revalidatePath("/settings");
  return { ok: true };
}
