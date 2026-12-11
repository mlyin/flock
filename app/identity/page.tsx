import Link from "next/link";
import "@/app/identity.css";
import { getOneTimeSellerSetup, getSellerIdentityWorkspace } from "@/app/identity-actions";
import IdentityManager from "@/components/IdentityManager";
import SellerSetupCard from "@/components/SellerSetupCard";

export const dynamic = "force-dynamic";

export default async function IdentityPage() {
  const [workspace, sellerSetup] = await Promise.all([
    getSellerIdentityWorkspace(),
    getOneTimeSellerSetup(),
  ]);

  return (
    <>
      <div className="pagehead">
        <h1>Seller Identities</h1>
        <p>
          Give every resale marketplace its own managed alias email, automatic 2FA code capture,
          and 1-click assisted account setup — all backed by your encrypted Vault.
        </p>
      </div>

      <SellerSetupCard initial={sellerSetup} />

      <IdentityManager initial={workspace} />

      <div className="syncbar" style={{ marginTop: 24 }}>
        <div>
          <strong>Watching an assisted signup or handling a CAPTCHA?</strong>
          <p>
            Your cloud Chrome opens with a signed Flock session ticket — complete any human
            verification step once and Flock caches your session automatically.
          </p>
        </div>
        <div className="syncbar-actions">
          {workspace.nodeUrl ? (
            <a
              href="/api/nodes/launch"
              target="_blank"
              rel="noreferrer"
              className="button button-sm button-quiet"
            >
              Watch cloud browser ↗
            </a>
          ) : (
            <Link href="/settings" className="button button-sm button-quiet">
              Set up cloud browser
            </Link>
          )}
          <Link href="/vault" className="button button-sm button-quiet">
            Marketplace Vault
          </Link>
          <Link href="/" className="button button-sm">
            Back to closet
          </Link>
        </div>
      </div>
    </>
  );
}
