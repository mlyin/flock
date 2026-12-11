import Link from "next/link";
import { getOneTimeSellerSetup } from "@/app/identity-actions";
import { getNode } from "@/app/node-actions";
import { getOnboardingPreferences, getVaultCredentials } from "@/app/vault-actions";
import OnboardingPicker from "@/components/OnboardingPicker";
import SellerSetupCard from "@/components/SellerSetupCard";
import VaultPanel from "@/components/VaultPanel";
import type { Channel } from "@/lib/fees";
import { VAULT_CHANNELS } from "@/lib/vault";

export const dynamic = "force-dynamic";

export default async function VaultPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [credentials, node, onboarding, sellerSetup, sp] = await Promise.all([
    getVaultCredentials(),
    getNode(),
    getOnboardingPreferences(),
    getOneTimeSellerSetup(),
    searchParams,
  ]);
  const hasReadyNode = Boolean(node && node.status === "ready" && !node.tokenRevoked);

  const rawConnect = typeof sp.connect === "string" ? sp.connect : "";
  const initialConnectChannels = rawConnect
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((c): c is Channel => VAULT_CHANNELS.includes(c as Channel));
  const autoOpenWizard = sp.wizard === "1" || sp.wizard === "true";

  return (
    <>
      <div className="pagehead">
        <h1>Marketplace Vault</h1>
        <p>
          Save your marketplace logins once so Flock signs in automatically inside your cloud
          browser and keeps your sessions alive.
        </p>
      </div>

      <SellerSetupCard initial={sellerSetup} />

      {initialConnectChannels.length === 0 && credentials.length === 0 && !onboarding.onboarded && (
        <OnboardingPicker initialChannels={onboarding.preferredChannels} />
      )}

      <VaultPanel
        credentials={credentials}
        hasReadyNode={hasReadyNode}
        initialConnectChannels={initialConnectChannels}
        autoOpenWizard={autoOpenWizard}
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
