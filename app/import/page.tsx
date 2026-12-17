import ImportClient from "@/components/ImportClient";
import { getExternalListings } from "@/app/actions";
import { getClosetImportState } from "@/app/import-actions";

export const dynamic = "force-dynamic";

/**
 * Onboarding for a seller who already has a closet online.
 *
 * The alternative — "re-photograph two hundred garments" — is why sellers
 * bounce off cross-listers on day one.
 */
export default async function ImportPage() {
  const [listings, importState] = await Promise.all([
    getExternalListings(),
    getClosetImportState(),
  ]);

  return (
    <>
      <div className="pagehead">
        <h1>Sync &amp; import your closet</h1>
        <p>
          Pull everything you already have live across eBay, Facebook Marketplace, Depop, Poshmark,
          Mercari, Vinted, and Grailed — duplicates across platforms merge onto one Closet row with
          photos attached, ready to cross-list.
        </p>
      </div>

      <ImportClient
        listings={listings}
        importState={importState}
        depopUsername=""
      />
    </>
  );
}
