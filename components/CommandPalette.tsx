"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { applyThemeChoice } from "./ThemeToggle";

type SearchItem = {
  id: string;
  sku: string;
  title: string;
  brand: string | null;
  status: string;
  review_state: string;
  list_price: number | null;
};

type CommandEntry = {
  id: string;
  group: "Items" | "Navigate" | "Filters" | "Appearance";
  label: string;
  hint?: string;
  keywords?: string;
  run: () => void;
};

export function openCommandPalette() {
  window.dispatchEvent(new CustomEvent("flock-open-palette"));
}

/**
 * Keyboard-first Command Palette (⌘K / Ctrl+K / `/`).
 *
 * Implements WCAG 2.2 modal requirements: focus trap, Esc dismissal, arrow-key
 * navigation, return-focus to trigger, and bottom-sheet layout on compact
 * mobile viewports (<600px).
 */
export default function CommandPalette() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [items, setItems] = useState<SearchItem[]>([]);
  const [loadingItems, setLoadingItems] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const close = useCallback(() => {
    setOpen(false);
    setQuery("");
    setActiveIndex(0);
    const prev = previousFocusRef.current;
    if (prev && typeof prev.focus === "function") {
      window.requestAnimationFrame(() => prev.focus());
    }
  }, []);

  const show = useCallback(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    setOpen(true);
    setActiveIndex(0);
  }, []);

  // Global keyboard shortcuts: Cmd/Ctrl+K or `/` (outside inputs).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((was) => {
          if (was) {
            close();
            return false;
          }
          previousFocusRef.current = document.activeElement as HTMLElement | null;
          setActiveIndex(0);
          return true;
        });
        return;
      }

      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        const editable = (e.target as HTMLElement | null)?.isContentEditable;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || editable) return;
        e.preventDefault();
        show();
      }
    };

    const onOpenEvent = () => show();
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("flock-open-palette", onOpenEvent);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("flock-open-palette", onOpenEvent);
    };
  }, [close, show]);

  // Focus input when opened.
  useEffect(() => {
    if (!open) return;
    const id = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, [open]);

  // Fetch matching items while open (debounced).
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoadingItems(true);
      try {
        const qs = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : "";
        const res = await fetch(`/api/items/search${qs}`, { signal: controller.signal });
        if (res.ok) {
          const data = (await res.json()) as { items?: SearchItem[] };
          setItems(Array.isArray(data.items) ? data.items : []);
        }
      } catch {
        // aborted or offline
      } finally {
        setLoadingItems(false);
      }
    }, query.trim() ? 140 : 0);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query]);

  const go = useCallback(
    (href: string, external = false) => {
      close();
      if (external) {
        window.open(href, "_blank", "noopener");
      } else {
        router.push(href);
      }
    },
    [close, router]
  );

  const staticCommands = useMemo<CommandEntry[]>(
    () => [
      { id: "nav-closet", group: "Navigate", label: "Closet & Inventory", hint: "/", keywords: "home items dashboard", run: () => go("/") },
      { id: "nav-upload", group: "Navigate", label: "Snap & List Photos", hint: "/add", keywords: "add new garment photo upload", run: () => go("/add") },
      { id: "nav-autopilot", group: "Navigate", label: "Listing Autopilot", hint: "/autopilot", keywords: "refresh relist share bump offers likers markdown negotiate", run: () => go("/autopilot") },
      { id: "nav-inbox", group: "Navigate", label: "Inbox & Buyer Offers", hint: "/inbox", keywords: "messages offers counter", run: () => go("/inbox") },
      { id: "nav-vault", group: "Navigate", label: "Marketplace Vault", hint: "/vault", keywords: "passwords accounts logins connect depop ebay poshmark", run: () => go("/vault") },
      { id: "nav-identity", group: "Navigate", label: "Seller Identities & Managed Emails", hint: "/identity", keywords: "create account alias email signup handle", run: () => go("/identity") },
      { id: "nav-settings", group: "Navigate", label: "Settings & Cloud Browser", hint: "/settings", keywords: "node browser imessage address calendar", run: () => go("/settings") },
      { id: "nav-browser", group: "Navigate", label: "Watch Cloud Browser ↗", hint: "Live Chrome", keywords: "node selkies chrome desktop", run: () => go("/api/nodes/launch", true) },
      { id: "nav-fees", group: "Navigate", label: "Marketplace Fee Table", hint: "/fees", keywords: "rates commission take rate", run: () => go("/fees") },
      { id: "nav-import", group: "Navigate", label: "Import Existing Listings", hint: "/import", keywords: "sync depop import", run: () => go("/import") },

      { id: "flt-unreviewed", group: "Filters", label: "Filter: Unreviewed drafts", hint: "Needs check", keywords: "review draft new", run: () => go("/?status=unreviewed") },
      { id: "flt-stale", group: "Filters", label: "Filter: Stale items (45d+)", hint: "Aging stock", keywords: "old aging stale drop price", run: () => go("/?status=stale") },
      { id: "flt-unlisted", group: "Filters", label: "Filter: Not listed anywhere", hint: "Ready to post", keywords: "unlisted draft", run: () => go("/?status=unlisted") },
      { id: "flt-listed", group: "Filters", label: "Filter: Live listings", hint: "Active", keywords: "live listed", run: () => go("/?status=listed") },
      { id: "flt-sold", group: "Filters", label: "Filter: Sold history", hint: "Profit ledger", keywords: "sold revenue profit", run: () => go("/?status=sold") },

      { id: "theme-dark", group: "Appearance", label: "Switch to Dark theme", hint: "Dark", keywords: "theme night mode", run: () => { applyThemeChoice("dark"); close(); } },
      { id: "theme-light", group: "Appearance", label: "Switch to Light theme", hint: "Light", keywords: "theme day mode", run: () => { applyThemeChoice("light"); close(); } },
      { id: "theme-system", group: "Appearance", label: "Use System color theme", hint: "Auto", keywords: "theme os auto", run: () => { applyThemeChoice("system"); close(); } },
    ],
    [go, close]
  );

  const entries = useMemo<CommandEntry[]>(() => {
    const q = query.trim().toLowerCase();
    const itemEntries: CommandEntry[] = items.map((it) => ({
      id: `item-${it.id}`,
      group: "Items",
      label: `${it.sku} · ${it.brand ? `${it.brand} ` : ""}${it.title}`,
      hint:
        it.list_price != null
          ? `$${Math.round(Number(it.list_price))} · ${it.review_state === "unreviewed" ? "unreviewed" : it.status}`
          : it.review_state === "unreviewed"
            ? "unreviewed"
            : it.status,
      run: () => go(`/items/${it.id}`),
    }));

    const filteredStatic = q
      ? staticCommands.filter((c) =>
          `${c.label} ${c.hint ?? ""} ${c.keywords ?? ""} ${c.group}`.toLowerCase().includes(q)
        )
      : staticCommands;

    return q ? [...itemEntries, ...filteredStatic] : [...filteredStatic.slice(0, 8), ...itemEntries, ...filteredStatic.slice(8)];
  }, [items, query, staticCommands, go]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!open) return null;

  const onDialogKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => (entries.length ? (i + 1) % entries.length : 0));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) => (entries.length ? (i - 1 + entries.length) % entries.length : 0));
      return;
    }
    if (e.key === "Enter" && entries[activeIndex]) {
      e.preventDefault();
      entries[activeIndex].run();
      return;
    }
    // Simple focus trap inside modal dialog.
    if (e.key === "Tab" && dialogRef.current) {
      const focusable = [
        ...dialogRef.current.querySelectorAll<HTMLElement>(
          'input, button, a[href], [tabindex]:not([tabindex="-1"])'
        ),
      ].filter((el) => !el.hasAttribute("disabled"));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  return (
    <div
      className="cmdk-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        ref={dialogRef}
        className="cmdk-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Quick command palette"
        onKeyDown={onDialogKeyDown}
      >
        <div className="cmdk-input-row">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className="cmdk-search-icon"
          >
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
          </svg>
          <input
            ref={inputRef}
            type="search"
            className="cmdk-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search garments by SKU/brand, jump to page, or switch theme…"
            aria-label="Search commands and garments"
            autoComplete="off"
            spellCheck={false}
          />
          <button type="button" className="cmdk-esc" onClick={close} aria-label="Close command palette">
            Esc
          </button>
        </div>

        <div className="cmdk-list" role="listbox" aria-label="Results">
          {entries.length === 0 ? (
            <div className="cmdk-empty" role="status" aria-live="polite">
              {loadingItems ? "Searching your closet…" : `No commands or garments match “${query}”.`}
            </div>
          ) : (
            entries.map((entry, idx) => {
              const prevGroup = idx > 0 ? entries[idx - 1].group : null;
              const isSelected = idx === activeIndex;
              return (
                <div key={entry.id}>
                  {entry.group !== prevGroup && (
                    <div className="cmdk-group" aria-hidden="true">
                      {entry.group}
                    </div>
                  )}
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={isSelected ? "cmdk-item cmdk-item-active" : "cmdk-item"}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={entry.run}
                  >
                    <span className="cmdk-item-label">{entry.label}</span>
                    {entry.hint && <span className="cmdk-item-hint">{entry.hint}</span>}
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="cmdk-foot" aria-hidden="true">
          <span>↑↓ Navigate</span>
          <span>↵ Select</span>
          <span>Esc Close</span>
        </div>
      </div>
    </div>
  );
}
