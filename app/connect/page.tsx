import Link from "next/link";

export const dynamic = "force-dynamic";

export default function ConnectPage() {
  return (
    <div className="prose">
      <h1>No Chrome extension needed</h1>
      <p className="prose-lead">
        Flock has moved off browser extensions. Every marketplace listing, buyer reply, and
        delist now runs inside your dedicated <strong>Cloud Browser</strong> using Gemini
        Computer Use visual pixel-clicking behind a static US residential IP.
      </p>
      <p>
        Manage or open your live cloud browser from{" "}
        <Link href="/settings" className="link">
          Settings → Your Cloud Browser
        </Link>
        , or text <code>CONNECT MY ACCOUNTS</code> to <strong>+1 (929) 364-9402</strong> on
        iMessage.
      </p>
      <div className="l2-hero-actions" style={{ marginTop: 20 }}>
        <Link href="/settings" className="button">
          Open Cloud Browser Settings
        </Link>
        <a href="sms:+19293649402?&body=hey" className="l2-btn l2-btn-blue">
          Text Flock on iMessage
        </a>
      </div>
    </div>
  );
}
