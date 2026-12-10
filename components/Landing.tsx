import Link from "next/link";
import IMessageDemo from "@/components/IMessageDemo";
import DashboardPreview from "@/components/DashboardPreview";
import ChannelIcon from "@/components/ChannelIcon";
import type { Channel } from "@/lib/fees";

const IMESSAGE_DISPLAY = "(929) 364-9402";
const IMESSAGE_HREF = "sms:+19293649402";

const MARKETPLACES: Array<{ channel: Channel; label: string }> = [
  { channel: "depop", label: "Depop" },
  { channel: "poshmark", label: "Poshmark" },
  { channel: "ebay", label: "eBay" },
  { channel: "facebook", label: "Facebook" },
  { channel: "mercari", label: "Mercari" },
  { channel: "grailed", label: "Grailed" },
  { channel: "vinted", label: "Vinted" },
  { channel: "vestiaire", label: "Vestiaire" },
  { channel: "stockx", label: "StockX" },
];

/**
 * Signed-out landing page for sellonflock.com.
 *
 * Editorial light canvas, three tight sections, authentic iOS iMessage thread,
 * real marketplace icons, and plain reseller language.
 */
export default function Landing() {
  return (
    <div className="l2">
      <header className="l2-nav">
        <Link href="/" className="l2-brand">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/icon-lime.svg" alt="" width={24} height={24} />
          <span>Flock</span>
        </Link>

        <Link href="/login" className="l2-signin">
          Sign in
        </Link>
      </header>

      <div className="l2-main">
        {/* Section 1: Hero + Authentic iMessage Thread */}
        <section className="l2-hero">
          <div className="l2-hero-copy">
            <h1>Sell your closet with a text.</h1>
            <p className="l2-lead">
              Text a photo. We list it across 9 marketplaces, handle offers above your floor,
              and pull it down the second it sells.
            </p>

            <div className="l2-actions">
              <a href={IMESSAGE_HREF} className="l2-btn l2-btn-blue">
                Text a photo — {IMESSAGE_DISPLAY}
              </a>
              <Link href="/login" className="l2-text-link">
                or open the web app →
              </Link>
            </div>

            <div className="l2-channels-strip" aria-label="Supported marketplaces">
              <p className="l2-channels-label">Lists across 9 marketplaces</p>
              <ul className="l2-channels-row">
                {MARKETPLACES.map((m) => (
                  <li key={m.channel} className="l2-channel-item">
                    <ChannelIcon channel={m.channel} size={16} />
                    <span>{m.label}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>

          <div className="l2-hero-demo">
            <IMessageDemo />
          </div>
        </section>

        {/* Section 2: How it works + Web Closet */}
        <section className="l2-section">
          <div className="l2-how">
            <div className="l2-step">
              <h2>Snap and text</h2>
              <p>
                Send a photo from your camera roll. Flock reads the brand, size, and wear —
                and asks if anything isn&apos;t clear instead of guessing.
              </p>
            </div>
            <div className="l2-step">
              <h2>Know your real payout</h2>
              <p>
                See recent sold comps and exact net proceeds after each marketplace&apos;s
                fees. Reply <code>YES</code> to list, or adjust your ask and floor anytime.
              </p>
            </div>
            <div className="l2-step">
              <h2>Never double-sell</h2>
              <p>
                Lowballs get countered above your floor. The moment a piece sells on one
                marketplace, every other listing comes down automatically.
              </p>
            </div>
          </div>

          <div className="l2-closet">
            <div className="l2-closet-head">
              <div>
                <h2>Your whole closet in one place.</h2>
                <p>
                  Start over iMessage, or open the web app to upload in batches, edit
                  listings, and see your real profit after fees.
                </p>
              </div>
              <Link href="/login" className="l2-btn l2-btn-ink">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/brand/icon-lime.svg" alt="" width={16} height={16} className="l2-btn-mark" />
                Open web app
              </Link>
            </div>

            <DashboardPreview />
          </div>
        </section>

        {/* Section 3: Closing CTA + Hairline Footer */}
        <section className="l2-closing">
          <h2>Start with one piece.</h2>
          <p>
            Text a photo to <strong>{IMESSAGE_DISPLAY}</strong>, or sign in on the web.
          </p>
          <div className="l2-actions l2-actions-center">
            <a href={IMESSAGE_HREF} className="l2-btn l2-btn-blue">
              Text a photo — {IMESSAGE_DISPLAY}
            </a>
            <Link href="/login" className="l2-btn l2-btn-ink">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/brand/icon-lime.svg" alt="" width={16} height={16} className="l2-btn-mark" />
              Open web app
            </Link>
          </div>
        </section>
      </div>

      <footer className="l2-footer">
        <span className="l2-footer-mark">Flock</span>
        <nav className="l2-footer-links" aria-label="Footer">
          <Link href="/fees">Fees</Link>
          <Link href="/privacy">Privacy</Link>
          <Link href="/support">Support</Link>
        </nav>
      </footer>
    </div>
  );
}
