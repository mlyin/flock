import { supabaseAdmin } from "@/lib/supabase/server";
import { CORS, json, unauthorized, verifyToken } from "@/lib/exttoken";
import { callerScopeUserIds } from "@/lib/house";
import { closeOpenJobsForListing } from "@/lib/nodes-server";
import { notifySmsListingPublished } from "@/lib/sms-server";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

/**
 * The extension reports back after the user has submitted the form themselves.
 * We only ever record what happened — nothing here posts anything.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await verifyToken(request.headers.get("authorization"));
  if (!userId) return unauthorized();

  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as { url?: string; external_id?: string };
  // Only accept a marketplace URL, so a compromised extension can't turn this
  // into a way to write arbitrary links into someone's inventory.
  let url: string | null = null;
  if (body.url) {
    try {
      const parsed = new URL(body.url);
      const allowed = [
        // Every channel a listing can come back from. This lagged the channel
        // enum, so a real published URL from a newer marketplace was silently
        // dropped and the listing stayed link-less.
        "depop.com", "www.depop.com",
        "mercari.com", "www.mercari.com",
        "vinted.com", "www.vinted.com",
        "grailed.com", "www.grailed.com",
        "poshmark.com", "www.poshmark.com",
        "ebay.com", "www.ebay.com",
        "facebook.com", "www.facebook.com",
        "stockx.com", "www.stockx.com",
        "therealreal.com", "www.therealreal.com",
        "vestiairecollective.com", "www.vestiairecollective.com",
        "us.vestiairecollective.com",
        "ebay.com", "www.ebay.com",
        "poshmark.com", "www.poshmark.com",
      ];
      if (parsed.protocol === "https:" && allowed.includes(parsed.hostname)) url = parsed.toString();
    } catch {
      // ignore an unparseable url; the status update still matters
    }
  }

  // The plan cap applies here too. This route has no session and renders no
  // page, so it can't be governed by hiding a button — and it is the path the
  // extension uses, which is the one that runs unattended. `standing()` reads
  // the session, so the count is done directly against the admin client and
  // scoped by hand, the same way every other bearer route has to.
  const admin = supabaseAdmin();

  // The house node may record publishes for house-opted-in sellers' listings;
  // everyone else is scoped to themselves. Degrades to [userId] before 0049.
  const scope = await callerScopeUserIds(userId);

  const { data: already } = await admin
    .from("listings")
    .select("status, item_id, user_id")
    .eq("id", id)
    .in("user_id", scope)
    .maybeSingle();

  if (!already) return json({ error: "Not found." }, 404);

  // The listing's real owner. For a personal node this equals the caller; for
  // the house node it's the house-opted-in seller the listing belongs to, so
  // the plan cap, item status and SMS attribution all apply to the seller.
  const ownerId = already.user_id as string;

  // A listing that's already live holds its slot; re-recording a URL for it
  // must not be refused as though the seller were spending a new one.
  if (already.status !== "live") {
    const { data: profile } = await admin
      .from("profiles")
      .select("plan, beta")
      .eq("id", ownerId)
      .maybeSingle();

    const { data: plan } = await admin
      .from("plans")
      .select("label, active_listings")
      .eq("id", profile?.beta ? "mutton" : (profile?.plan ?? "lamb"))
      .maybeSingle();

    if (plan?.active_listings != null) {
      // Distinct GARMENTS, not listing rows.
      //
      // lib/plan.ts counts `new Set(...map(l => l.item_id)).size` and says
      // why: one garment on three marketplaces is one against the cap, because
      // charging three times for one garment punishes the exact behaviour a
      // cross-lister exists to encourage. This route counted rows, so a Lamb
      // seller with three garments each live on Depop, Vinted and Grailed was
      // refused at nine — with a message quoting a limit of five they had not
      // reached. The cap has to mean the same thing on both sides or the
      // extension and the dashboard disagree about whether the seller is full.
      const { data: live } = await admin
        .from("listings")
        .select("item_id")
        .eq("user_id", ownerId)
        .eq("status", "live");

      const garments = new Set((live ?? []).map((l) => l.item_id));
      // A garment already live somewhere spends no new slot by going live on
      // one more channel — same rule as roomForOneMore.
      const count = garments.has(already?.item_id ?? null) ? garments.size - 1 : garments.size;

      if (count >= plan.active_listings) {
        // 409, not 403: nothing is wrong with the request or the token — the
        // account simply has no room, and the extension shows this text.
        return json(
          {
            error: `That's live on the marketplace, but Flock can't track it: ${count} listings are already live, which is the limit on ${plan.label}. End one in Flock, or move up a tier.`,
          },
          409
        );
      }
    }
  }

  const { error } = await admin
    .from("listings")
    .update({
      status: "live",
      url,
      external_id: body.external_id ?? null,
      posted_at: new Date().toISOString(),
      posted_via: "extension",
    })
    .eq("id", id)
    .eq("user_id", ownerId);

  if (error) return json({ error: error.message }, 500);

  // The marketplace's word closes any open fill job for this listing. A node
  // reporting "I pressed submit" gets `filled`; this route, fed by the tab
  // navigating to the live listing, is what upgrades it (the seller's own
  // markListed does the same, with a URL they pasted). Best-effort — a job
  // that fails to close is a stale row on the dashboard, not a wrong listing
  // state.
  await closeOpenJobsForListing(ownerId, id, "published");

  // Anything with a live listing is no longer a draft garment.
  //
  // BOTH queries scope by user_id, and the read is why. supabaseAdmin()
  // bypasses row-level security, so this route is responsible for its own
  // tenant scoping — and the read above was not scoped. The UPDATE on
  // `listings` was, so it correctly affected zero rows for someone else's
  // listing id; then this read resolved that id to its owner's item_id anyway
  // and the items UPDATE flipped a stranger's garment to "listed". Any valid
  // extension token plus a guessed listing uuid was enough, and the route
  // still answered { ok: true }.
  const { data: listing } = await admin
    .from("listings")
    .select("item_id")
    .eq("id", id)
    .eq("user_id", ownerId)
    .maybeSingle();

  if (listing) {
    await admin
      .from("items")
      .update({ status: "listed" })
      .eq("id", listing.item_id)
      .eq("user_id", ownerId);
  }

  await notifySmsListingPublished(ownerId, id, url);

  return json({ ok: true });
}
