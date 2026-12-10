"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { openCommandPalette } from "./CommandPalette";
import ThemeToggle from "./ThemeToggle";

const LINKS = [
  { href: "/", label: "Closet", icon: "closet" as const },
  { href: "/add", label: "Upload", icon: "upload" as const },
  { href: "/inbox", label: "Inbox", icon: "inbox" as const },
  { href: "/vault", label: "Vault", icon: "vault" as const },
  { href: "/settings", label: "Settings", icon: "settings" as const },
];

const IMESSAGE_HREF = "sms:+19293649402";

function NavIcon({ kind }: { kind: (typeof LINKS)[number]["icon"] }) {
  switch (kind) {
    case "closet":
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M3 10h18M9 10v10" />
        </svg>
      );
    case "upload":
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 16V4m0 0-4 4m4-4 4 4" />
          <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
        </svg>
      );
    case "inbox":
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      );
    case "vault":
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="4" y="11" width="16" height="10" rx="2" />
          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
        </svg>
      );
    case "settings":
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      );
  }
}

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
    <>
      <header className="topbar">
        <Link href="/" className="brandmark">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/icon-lime.svg" alt="" width={24} height={24} />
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
          <button
            type="button"
            className="cmdk-trigger"
            onClick={openCommandPalette}
            aria-label="Open quick command palette (Command K)"
            title="Search & quick jump (⌘K or /)"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.3-4.3" />
            </svg>
            <span className="cmdk-trigger-text">Search</span>
            <kbd className="cmdk-kbd">⌘K</kbd>
          </button>

          <ThemeToggle />

          <a
            href={IMESSAGE_HREF}
            className="imsg-nav-link"
            title="Text a photo to Flock on iMessage"
          >
            Text Flock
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

      {/* Apple HIG / Material 3 Compact Breakpoint (<600px) thumb-zone bottom bar */}
      <nav className="bottomnav" aria-label="Mobile navigation">
        {LINKS.map((link) => {
          const active = link.href === "/" ? pathname === "/" : pathname.startsWith(link.href);
          return (
            <Link
              key={link.href}
              href={link.href}
              className={active ? "bottomnav-item bottomnav-item-on" : "bottomnav-item"}
              aria-current={active ? "page" : undefined}
            >
              <span className="bottomnav-icon">
                <NavIcon kind={link.icon} />
                {link.href === "/inbox" && todo ? <i className="bottomnav-dot" aria-hidden /> : null}
              </span>
              <span className="bottomnav-label">{link.label}</span>
            </Link>
          );
        })}
      </nav>
    </>
  );
}
