import Link from "next/link";
import SignIn from "@/components/SignIn";
import { supabaseConfigured } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const IMESSAGE_NUMBER = "+1 (929) 364-9402";
const IMESSAGE_HREF = "sms:+19293649402?&body=WEB";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const next = typeof sp.next === "string" ? sp.next : "/";
  const error = typeof sp.error === "string" ? sp.error : null;

  return (
    <div className="gate gate-modern">
      <div className="gate-card gate-card-modern">
        <Link href="/" className="gate-brand-link">
          <img src="/brand/icon-lime.svg" alt="" width={30} height={30} />
          <div>
            <strong>Flock</strong>
            <span>iMessage &amp; Web Reselling Studio</span>
          </div>
        </Link>

        <h1 className="gate-title">Open your Flock closet</h1>
        <p className="gate-pitch">
          Upload iPhone HEIC or JPEG photos, edit AI drafts and floors, open your cloud
          browser, and manage all 9 marketplaces from any screen.
        </p>

        {error && (
          <div className="notice notice-bad">
            <strong>Sign-in didn&apos;t complete</strong>
            <p>{error}</p>
          </div>
        )}

        {supabaseConfigured() ? (
          <SignIn next={next} />
        ) : (
          <div className="notice notice-warn">
            <strong>Not configured yet</strong>
            <p>
              Supabase environment variables are missing. See <code>.env.example</code>.
            </p>
          </div>
        )}

        <div className="gate-imessage">
          <span className="gate-imessage-dot" aria-hidden />
          <div>
            <strong>Already texting Flock on iMessage?</strong>
            <p>
              Text <code>WEB</code> to{" "}
              <a href={IMESSAGE_HREF} className="link">
                {IMESSAGE_NUMBER}
              </a>{" "}
              for a 1-click sign-in link straight to your closet.
            </p>
          </div>
        </div>

        <p className="gate-fine">
          <Link href="/" className="link">
            ← Back to sellonflock.com
          </Link>{" "}
          · <Link href="/privacy" className="link">Privacy</Link>
        </p>
      </div>
    </div>
  );
}
