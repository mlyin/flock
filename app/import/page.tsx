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
        <h1>Bring your closet in</h1>
        <p>
          Import what you already have live across Depop, eBay, Poshmark, Mercari, Vinted, and
          Grailed — with listing URLs attached so sale detection and cross-listing work from day
          one.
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
