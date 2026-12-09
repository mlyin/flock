"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/", label: "Closet" },
  { href: "/add", label: "Upload" },
  { href: "/inbox", label: "Inbox" },
  { href: "/settings", label: "Settings" },
];

const IMESSAGE_HREF = "sms:+19293649402?&body=hey";

export default function Nav({
  email,
  name,
  avatar,
  todo,
}: {
  email?: string | null;
  name?: string | null;
  avatar?: string | null;
  todo?: number;
  plan?: { label: string; beta: boolean; active: number; remaining: number | null } | null;
}) {
  const pathname = usePathname();

  return (
    <header className="topbar">
      <Link href="/" className="brandmark">
        <img src="/brand/icon-lime.svg" alt="" width={28} height={28} />
        <strong>Flock</strong>
      </Link>

      <nav className="navlinks" aria-label="Primary">
        {LINKS.map((link) => {
          const active = link.href === "/" ? pathname === "/" : pathname.startsWith(link.href);
          return (
            <Link
              key={link.href}
              href={link.href}
              className={active ? "navlink navlink-on" : "navlink"}
              aria-current={active ? "page" : undefined}
            >
              {link.label}
              {link.href === "/inbox" && todo ? <i className="navdot" aria-hidden /> : null}
            </Link>
          );
        })}
      </nav>

      <div className="navright">
        <a
          href={IMESSAGE_HREF}
          className="imsg-nav-pill"
          title="Text a photo directly to Flock on iMessage"
        >
          <span className="imsg-nav-dot" aria-hidden />
          iMessage
        </a>
        <Link href="/add" className="button button-sm navcta">
          + Upload
        </Link>
        {email && (
          <form action="/auth/signout" method="post" className="navuser">
            {avatar && (
              /* eslint-disable-next-line @next/next/no-img-element */
              <img className="navavatar" src={avatar} alt="" width={22} height={22} />
            )}
            <span title={email}>{name || email}</span>
            <button type="submit" className="navlink">
              Sign out
            </button>
          </form>
        )}
      </div>
    </header>
  );
}
