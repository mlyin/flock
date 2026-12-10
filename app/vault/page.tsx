import Link from "next/link";
import { getNode } from "@/app/node-actions";
import { getVaultCredentials } from "@/app/vault-actions";
import VaultPanel from "@/components/VaultPanel";

export const dynamic = "force-dynamic";

export default async function VaultPage() {
  const [credentials, node] = await Promise.all([getVaultCredentials(), getNode()]);
  const hasReadyNode = Boolean(node && node.status === "ready" && !node.tokenRevoked);

  return (
    <>
      <div className="pagehead">
        <h1>Marketplace Vault</h1>
        <p>
          Save your marketplace logins once so Flock signs in automatically inside your cloud
          browser and keeps your sessions alive.
        </p>
      </div>

      <VaultPanel credentials={credentials} hasReadyNode={hasReadyNode} />

      <div className="syncbar" style={{ marginTop: 24 }}>
        <div>
          <strong>Need to watch your cloud browser or finish a CAPTCHA?</strong>
          <p>
            Opens directly with a signed Flock session ticket — no separate browser password popup.
          </p>
        </div>
        <div className="syncbar-actions">
          {node?.url ? (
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
          <Link href="/" className="button button-sm">
            Back to closet
          </Link>
        </div>
      </div>
    </>
  );
}
