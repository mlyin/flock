import Link from "next/link";
import IMessageDemo from "@/components/IMessageDemo";
import DashboardPreview from "@/components/DashboardPreview";

const IMESSAGE_DISPLAY = "+1 (929) 364-9402";
const IMESSAGE_HREF = "sms:+19293649402?&body=hey";

const MARKETPLACES = [
  { name: "Depop", note: "Visual pixel agent" },
  { name: "Poshmark", note: "Visual pixel agent" },
  { name: "eBay", note: "Sold comps + listing" },
  { name: "Facebook Marketplace", note: "Visual pixel agent" },
  { name: "Mercari", note: "Visual pixel agent" },
  { name: "Grailed", note: "Visual pixel agent" },
  { name: "Vinted", note: "Visual pixel agent" },
  { name: "Vestiaire Collective", note: "Visual pixel agent" },
  { name: "StockX", note: "Visual pixel agent" },
];

/**
 * Signed-out landing page at www.sellonflock.com.
 *
 * iMessage-first positioning (Rid.me x Instinct feel) paired with Flock's full
 * browser studio. Every claim matches what actually runs in production today:
 * Sendblue blue-bubble iMessage, automatic iPhone HEIC -> JPEG conversion,
 * Gemini vision + Computer Use pixel-clicking inside a persistent US-IP cloud
 * browser, deterministic fee/floor negotiation, and instant web closet sync.
 */
export default function Landing() {
  return (
    <div className="l2">
      <header className="l2-nav">
        <Link href="/" className="l2-brand">
          <img src="/brand/icon-lime.svg" alt="" width={30} height={30} />
          <strong>Flock</strong>
        </Link>

        <nav className="l2-nav-links" aria-label="Landing">
          <a href="#how">How it works</a>
          <a href="#channels">Marketplaces</a>
          <a href="#webapp">Web app</a>
          <Link href="/fees">Fee math</Link>
        </nav>

        <div className="l2-nav-cta">
          <Link href="/login" className="l2-btn l2-btn-ghost">
            Open Web App
          </Link>
          <a href={IMESSAGE_HREF} className="l2-btn l2-btn-blue">
            Text Flock
          </a>
        </div>
      </header>

      <section className="l2-hero">
        <div className="l2-hero-copy">
          <div className="l2-eyebrow">
            <span className="l2-dot" aria-hidden />
            Live on iMessage · Blue bubbles · Web closet included
          </div>
          <h1>
            Text a photo.
            <br />
            <span className="l2-grad">Sell it everywhere.</span>
          </h1>
          <p className="l2-lead">
            Snap any piece on your iPhone and text it to Flock — or drop HEIC photos into the
            web app. Gemini reads the tags, checks eBay sold comps, posts across 9 marketplaces
            through a real cloud browser, negotiates offers above your floor, and delists
            everywhere when it sells.
          </p>

          <div className="l2-hero-actions">
            <a href={IMESSAGE_HREF} className="l2-btn l2-btn-blue l2-btn-lg">
              Text {IMESSAGE_DISPLAY}
            </a>
            <Link href="/login" className="l2-btn l2-btn-lime l2-btn-lg">
              Open Web App →
            </Link>
          </div>

          <p className="l2-fine">
            No Chrome extension. No Mac mini. Supports iPhone HEIC photos out of the box.
          </p>
        </div>

        <IMessageDemo />
      </section>

      <section id="how" className="l2-section">
        <div className="l2-section-head">
          <span className="l2-kicker">How it works</span>
          <h2>Three texts from closet to cash</h2>
          <p>
            Start in blue bubbles on your phone, or work directly inside the full browser
            closet — both write to the exact same inventory and cloud browser.
          </p>
        </div>

        <div className="l2-steps">
          <article className="l2-card">
            <span className="l2-step-num">01</span>
            <h3>Snap &amp; text (or upload HEIC)</h3>
            <p>
              Text iPhone photos straight from your Camera Roll — HEIC converts automatically.
              Gemini reads brand, size, material, and flaws, and asks if anything isn&apos;t
              legible instead of guessing.
            </p>
          </article>

          <article className="l2-card">
            <span className="l2-step-num">02</span>
            <h3>Approve the ask &amp; floor</h3>
            <p>
              Flock checks eBay sold comps and calculates exact net payout after every
              marketplace&apos;s real fee rate. Reply <code>YES</code> — or tweak with{" "}
              <code>ask 120 floor 95</code>.
            </p>
          </article>

          <article className="l2-card">
            <span className="l2-step-num">03</span>
            <h3>Cloud browser lists, counters &amp; delists</h3>
            <p>
              Your persistent cloud Chromium browser (on a dedicated US residential IP)
              visually clicks through each sell form with Gemini Computer Use, auto-counters
              lowballs above your floor, and takes down duplicates on <code>SOLD</code>.
            </p>
          </article>
        </div>
      </section>

      <section id="channels" className="l2-section l2-section-alt">
        <div className="l2-section-head">
          <span className="l2-kicker">Pure visual pixel clicking</span>
          <h2>9 marketplaces. Zero brittle DOM scripts.</h2>
          <p>
            No fragile Chrome extensions that break every time Depop or Facebook updates a
            button. Flock sees the live screen and clicks like a human inside your signed-in
            cloud browser session.
          </p>
        </div>

        <div className="l2-channels">
          {MARKETPLACES.map((m) => (
            <div key={m.name} className="l2-channel">
              <strong>{m.name}</strong>
              <span>{m.note}</span>
            </div>
          ))}
        </div>
      </section>

      <section id="webapp" className="l2-section">
        <div className="l2-section-head">
          <span className="l2-kicker">iMessage + Full Browser Studio</span>
          <h2>Text on the go. Inspect everything on desktop.</h2>
          <p>
            Text <code>WEB</code> to Flock anytime for a 1-click magic sign-in link — or sign
            in with your email on <strong>sellonflock.com</strong> to batch-upload HEIC
            photos, watch your live cloud browser, review AI drafts, and track true net
            profit.
          </p>
        </div>

        <div className="l2-preview-frame">
          <DashboardPreview />
        </div>

        <div className="l2-two">
          <div className="l2-card">
            <h3>House accounts by default — or bring your own</h3>
            <p>
              Friends can text photos and list immediately with zero setup. Want listings on
              your own Depop, Poshmark, or eBay accounts? Text <code>CONNECT MY ACCOUNTS</code>{" "}
              to spin up your own private cloud browser container.
            </p>
          </div>
          <div className="l2-card">
            <h3>Deterministic money math</h3>
            <p>
              The AI writes copy and clicks buttons — it never invents prices or accepts below
              your floor. Every fee calculation and offer decision runs in tested deterministic
              code, and binding accepts always confirm with you first.
            </p>
          </div>
        </div>
      </section>

      <section className="l2-foot">
        <h2>Ready to clear out your closet?</h2>
        <p>
          Text your first garment photo to <strong>{IMESSAGE_DISPLAY}</strong> or open the web
          closet right now.
        </p>
        <div className="l2-hero-actions l2-hero-actions-center">
          <a href={IMESSAGE_HREF} className="l2-btn l2-btn-blue l2-btn-lg">
            Text Flock on iMessage
          </a>
          <Link href="/login" className="l2-btn l2-btn-lime l2-btn-lg">
            Sign in to Web App
          </Link>
        </div>
        <div className="l2-foot-links">
          <Link href="/login">Web App</Link>
          <Link href="/fees">Fee Table</Link>
          <Link href="/privacy">Privacy</Link>
          <Link href="/support">Support</Link>
        </div>
      </section>
    </div>
  );
}
