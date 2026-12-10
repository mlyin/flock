import Link from "next/link";
import SignIn from "@/components/SignIn";
import { supabaseConfigured } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const IMESSAGE_NUMBER = "(929) 364-9402";
const IMESSAGE_HREF = "sms:+19293649402";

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
      <div className="gate-shell">
        <div className="gate-card gate-card-modern">
          <Link href="/" className="gate-brand-link">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/brand/icon-lime.svg" alt="" width={24} height={24} />
            <strong>Flock</strong>
          </Link>

          <h1 className="gate-title">Sign in to Flock</h1>
          <p className="gate-pitch">
            Manage your closet, upload photos, and review listings across all 9 marketplaces.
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
            <p>
              <strong>Already texting Flock?</strong> Ask{" "}
              <a href={IMESSAGE_HREF} className="gate-imessage-link">
                {IMESSAGE_NUMBER}
              </a>{" "}
              to open your closet and it&apos;ll send a one-click sign-in link.
            </p>
          </div>
        </div>

        <p className="gate-fine">
          <Link href="/">← Back to Flock</Link>
          <span aria-hidden="true">·</span>
          <Link href="/privacy">Privacy</Link>
        </p>
      </div>
    </div>
  );
}
