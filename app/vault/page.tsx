import Link from "next/link";
import { getNode } from "@/app/node-actions";
import { getVaultCredentials } from "@/app/vault-actions";
import VaultPanel from "@/components/VaultPanel";
import type { Channel } from "@/lib/fees";
import { VAULT_CHANNELS } from "@/lib/vault";

export const dynamic = "force-dynamic";

export default async function VaultPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [credentials, node, sp] = await Promise.all([
    getVaultCredentials(),
    getNode(),
    searchParams,
  ]);
  const hasReadyNode = Boolean(node && node.status === "ready" && !node.tokenRevoked);

  const rawConnect = typeof sp.connect === "string" ? sp.connect : "";
  const initialConnectChannels = rawConnect
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((c): c is Channel => VAULT_CHANNELS.includes(c as Channel));

  return (
    <>
      <div className="pagehead">
        <h1>Marketplace Vault</h1>
        <p>
          Save your marketplace logins once so Flock signs in automatically inside your cloud
          browser and keeps your sessions alive.
        </p>
      </div>

      <VaultPanel
        credentials={credentials}
        hasReadyNode={hasReadyNode}
        initialConnectChannels={initialConnectChannels}
      />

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
