import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Cloud Browser — Flock",
  description: "Flock runs in a persistent cloud browser via Gemini visual clicking — no Chrome extension required.",
};

export default function InstallPage() {
  return (
    <div className="prose">
      <h1>Flock runs in the cloud now</h1>
      <p className="prose-lead">
        You no longer need to install an unpacked Chrome extension. Flock pairs iMessage blue
        bubbles with a persistent cloud Chromium browser that visually clicks through Depop,
        Poshmark, eBay, Facebook Marketplace, Mercari, Grailed, Vinted, Vestiaire, and StockX.
      </p>
      <div className="l2-hero-actions" style={{ marginTop: 20 }}>
        <a href="sms:+19293649402?&body=hey" className="l2-btn l2-btn-blue">
          Text +1 (929) 364-9402
        </a>
        <Link href="/login" className="button">
          Open Web App
        </Link>
      </div>
    </div>
  );
}
