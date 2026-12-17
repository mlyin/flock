import { supabaseAdmin } from "@/lib/supabase/server";
import { CORS, json, unauthorized, verifyToken } from "@/lib/exttoken";
import { callerScopeUserIds } from "@/lib/house";
import { brandCandidates } from "@/lib/matching";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

/** The full payload the extension needs to fill one marketplace form. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await verifyToken(request.headers.get("authorization"));
  if (!userId) return unauthorized();

  const { id } = await params;
  const admin = supabaseAdmin();

  // The house node may read house-opted-in sellers' listings; everyone else
  // is scoped to themselves. Degrades to [userId] before 0049 runs.
  const scope = await callerScopeUserIds(userId);

  const { data: listing, error } = await admin
    .from("listings")
    .select("id, channel, status, title, description, price, shipping_price, draft, item_id")
    .eq("id", id)
    .in("user_id", scope) // bearer callers have no session; scope explicitly
    .maybeSingle();

  if (error) return json({ error: error.message }, 500);
  if (!listing) return json({ error: "Not found." }, 404);

  // Columns that exist regardless of which migrations have run.
  const BASE =
    "sku, brand, category, size, color, material, condition, flaws, package_size, depop_category, department, list_price";

  // Columns added by 0012 and 0013.
  const PENDING = "color_primary, material_primary, measurements, sizes, fit, style_code";

  // Asking PostgREST for a column that doesn't exist yet makes it reject the
  // WHOLE select, which took the fill down with it: photos, brand, size and
  // condition all vanished because colour was requested before its migration
  // ran. A migration landing later must never break the feature it improves, so
  // ask for the new columns separately and carry on without them if they aren't
  // there yet.
  let item: Record<string, unknown> | null = null;
  const withNormalised = await admin
    .from("items")
    .select(`${BASE}, ${PENDING}`)
    .eq("id", listing.item_id)
    .single();

  if (withNormalised.error) {
    const fallback = await admin.from("items").select(BASE).eq("id", listing.item_id).single();
    item = fallback.data;
  } else {
    item = withNormalised.data;
  }

  const { data: photos } = await admin
    .from("photos")
    .select("storage_path")
    .eq("item_id", listing.item_id)
    .order("sort_order");

  // Ship-from address, so the extension can complete the marketplace's
  // account-level shipping form instead of stopping there.
  const { data: address } = await admin
    .from("addresses")
    .select("name, line1, line2, city, state, postcode, country, phone")
    .eq("user_id", userId)
    .eq("is_default", true)
    .maybeSingle();

  // Signed because the bucket is private. Long enough to fill a form, not to leak.
  const paths = (photos ?? []).map((p) => p.storage_path);
  const signed = paths.length
    ? (await admin.storage.from("photos").createSignedUrls(paths, 1800)).data ?? []
    : [];

  const draft = (listing.draft ?? {}) as {
    tags?: string[];
    specifics?: Record<string, string>;
    category?: string;
  };

  return json({
    id: listing.id,
    channel: listing.channel,
    // A node checks this before filling: a listing that went live by hand
    // between queue and claim must not be filled a second time.
    status: listing.status,
    title: listing.title,
    description: listing.description,
    // Fall back to the item's asking price. Listings are drafted the moment an
    // item is identified, which is before anyone has priced it — so the row
    // carries 0 until it's re-drafted, and a marketplace form filled with 0 is
    // rejected outright ("Please insert a valid price"). The item's own price
    // is the truer answer and it's already here.
    price: Number(listing.price) || Number((item as { list_price?: number } | null)?.list_price ?? 0),
    shipping_price: Number(listing.shipping_price),
    category: draft.category ?? null,
    tags: draft.tags ?? [],
    specifics: draft.specifics ?? {},
    item: item
      ? { ...item, brandCandidates: brandCandidates(item.brand as string | null) }
      : null,
    address: address ?? null,
    photos: signed.map((s) => s.signedUrl).filter(Boolean),
  });
}
