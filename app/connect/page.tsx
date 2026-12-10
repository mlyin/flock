import Link from "next/link";

export const dynamic = "force-dynamic";

export default function ConnectPage() {
  return (
    <div className="prose">
      <h1>Connect your accounts once in Vault</h1>
      <p className="prose-lead">
        Flock has moved off browser extensions and raw browser logins. Save your marketplace
        credentials once in your encrypted <strong>Marketplace Vault</strong> — your dedicated{" "}
        <strong>Cloud Browser</strong> signs in automatically behind a static US residential IP
        and keeps your sessions alive.
      </p>
      <p>
        Manage your connected marketplaces in{" "}
        <Link href="/vault" className="link">
          Marketplace Vault
        </Link>
        , or text <code>VAULT</code> to <strong>+1 (929) 364-9402</strong> on iMessage.
      </p>
      <div className="l2-hero-actions" style={{ marginTop: 20 }}>
        <Link href="/vault" className="button">
          Open Marketplace Vault
        </Link>
        <a href="sms:+19293649402?&body=VAULT" className="l2-btn l2-btn-blue">
          Text Flock on iMessage
        </a>
      </div>
    </div>
  );
}
