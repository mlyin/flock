import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Privacy — Flock",
  description: "How Flock handles your account, photos, iMessage threads, and cloud browser sessions.",
};

export default function PrivacyPage() {
  return (
    <div className="prose">
      <h1>Privacy</h1>
      <p className="prose-lead">
        Flock helps you photograph, price, cross-list, negotiate, and delist your own items via
        iMessage and the web app at sellonflock.com.
      </p>

      <h2>What we store</h2>
      <ul>
        <li>
          <strong>Your account &amp; contact number.</strong> Your email address (for web
          magic-link sign-in) and phone number (when you text Flock via Sendblue iMessage or
          Twilio SMS).
        </li>
        <li>
          <strong>Your closet &amp; photos.</strong> Garment details, asking and floor prices,
          listings, sales, and photos held in private Supabase Storage served only through
          short-lived signed links. iPhone HEIC photos are converted server-side to JPEG on
          upload.
        </li>
        <li>
          <strong>AI processing (Google Gemini API).</strong> Photos, text descriptions, and
          browser screenshots during visual listing/negotiation runs are processed by Google&apos;s
          Gemini API to identify garments, draft listing copy, and drive visual pixel-clicking
          inside your cloud browser.
        </li>
        <li>
          <strong>Cloud browser sessions.</strong> When you sign into marketplaces inside your
          Flock cloud browser, cookies stay inside your isolated container volume. Chromium&apos;s
          password manager is disabled by policy — Flock never stores your marketplace passwords.
        </li>
      </ul>

      <h2>What we don&apos;t do</h2>
      <ul>
        <li>We do not sell your data or use it for advertising or profiling.</li>
        <li>We never accept a binding buyer offer below your floor without your explicit confirmation.</li>
        <li>We never attempt to bypass 2FA, identity verification, or CAPTCHAs — the agent pauses and asks you to step in on the live browser screen.</li>
      </ul>

      <h2>Deleting your data</h2>
      <p>
        You can delete your account anytime from <strong>Settings → Your account</strong>,
        which removes your inventory, photos, listings, sales, and messages.
      </p>

      <h2>Contact</h2>
      <p>
        <a href="mailto:mlyin03@gmail.com" className="link">
          mlyin03@gmail.com
        </a>
      </p>

      <p className="prose-fine">Last updated 9 December 2026.</p>
    </div>
  );
}
