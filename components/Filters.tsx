import Link from "next/link";
import { CHANNELS, CHANNEL_LABEL, type Channel } from "@/lib/fees";
import ChannelIcon from "./ChannelIcon";

export type FilterParams = {
  status: string;
  channel: string;
  sort: string;
  q: string;
};

const STATUSES = [
  { value: "all", label: "All" },
  { value: "listed", label: "Listed" },
  { value: "unreviewed", label: "Unreviewed" },
  { value: "unlisted", label: "Not listed" },
  { value: "stale", label: "Stale 45d+" },
  { value: "draft", label: "Draft" },
  { value: "sold", label: "Sold" },
];

const STATUS_LABEL: Record<string, string> = Object.fromEntries(
  STATUSES.map((s) => [s.value, s.label])
);

const SORTS = [
  { value: "sku", label: "SKU" },
  { value: "aging", label: "Oldest listed" },
  { value: "profit", label: "Best profit" },
  { value: "price", label: "Highest ask" },
];

function href(current: FilterParams, patch: Partial<FilterParams>) {
  const next = { ...current, ...patch };
  const qs = new URLSearchParams();
  if (next.status && next.status !== "all") qs.set("status", next.status);
  if (next.channel && next.channel !== "all") qs.set("channel", next.channel);
  if (next.sort && next.sort !== "sku") qs.set("sort", next.sort);
  if (next.q && next.q.trim()) qs.set("q", next.q.trim());
  const s = qs.toString();
  return s ? `/?${s}` : "/";
}

export default function Filters({
  params,
  matchCount,
  totalCount,
}: {
  params: FilterParams;
  matchCount?: number;
  totalCount?: number;
}) {
  const activeChips: Array<{ key: string; label: string; clearHref: string }> = [];
  if (params.q.trim()) {
    activeChips.push({
      key: "q",
      label: `Search: “${params.q.trim()}”`,
      clearHref: href(params, { q: "" }),
    });
  }
  if (params.status !== "all") {
    activeChips.push({
      key: "status",
      label: `Status: ${STATUS_LABEL[params.status] ?? params.status}`,
      clearHref: href(params, { status: "all" }),
    });
  }
  if (params.channel !== "all") {
    const label = CHANNEL_LABEL[params.channel as Channel] ?? params.channel;
    activeChips.push({
      key: "channel",
      label: `Channel: ${label}`,
      clearHref: href(params, { channel: "all" }),
    });
  }

  return (
    <div className="filters">
      <form action="/" method="get" className="filter-search-form" role="search" aria-label="Search inventory">
        {params.status !== "all" && <input type="hidden" name="status" value={params.status} />}
        {params.channel !== "all" && <input type="hidden" name="channel" value={params.channel} />}
        {params.sort !== "sku" && <input type="hidden" name="sort" value={params.sort} />}
        <label htmlFor="inventory-search" className="sr-only">
          Search inventory by SKU, brand, title, or color
        </label>
        <input
          id="inventory-search"
          type="search"
          name="q"
          defaultValue={params.q}
          placeholder="Search SKU, brand, item, color…"
          className="filter-search-input"
          autoComplete="off"
        />
        <button type="submit" className="button button-sm button-quiet filter-search-btn">
          Filter
        </button>
      </form>

      <div className="filtergroup" role="group" aria-label="Filter by status">
        <span>Status</span>
        {STATUSES.map((s) => (
          <Link
            key={s.value}
            href={href(params, { status: s.value })}
            className={params.status === s.value ? "pill pill-on" : "pill"}
            aria-current={params.status === s.value ? "true" : undefined}
          >
            {s.label}
          </Link>
        ))}
      </div>

      <div className="filtergroup" role="group" aria-label="Filter by channel">
        <span>Channel</span>
        <Link
          href={href(params, { channel: "all" })}
          className={params.channel === "all" ? "pill pill-on" : "pill"}
          aria-current={params.channel === "all" ? "true" : undefined}
        >
          All
        </Link>
        {CHANNELS.map((c) => (
          <Link
            key={c}
            href={href(params, { channel: c })}
            className={params.channel === c ? "pill pill-on" : "pill"}
            aria-current={params.channel === c ? "true" : undefined}
          >
            <ChannelIcon channel={c} size={14} />
            {CHANNEL_LABEL[c]}
          </Link>
        ))}
      </div>

      <div className="filtergroup" role="group" aria-label="Sort inventory">
        <span>Sort</span>
        {SORTS.map((s) => (
          <Link
            key={s.value}
            href={href(params, { sort: s.value })}
            className={params.sort === s.value ? "pill pill-on" : "pill"}
            aria-current={params.sort === s.value ? "true" : undefined}
          >
            {s.label}
          </Link>
        ))}
      </div>

      {(activeChips.length > 0 || (matchCount !== undefined && totalCount !== undefined)) && (
        <div className="activefilters" aria-live="polite">
          {matchCount !== undefined && totalCount !== undefined && (
            <span className="activefilters-count">
              Showing <strong>{matchCount}</strong> of {totalCount}
            </span>
          )}
          {activeChips.map((chip) => (
            <Link key={chip.key} href={chip.clearHref} className="activechip" title={`Remove ${chip.label}`}>
              <span>{chip.label}</span>
              <span aria-hidden="true">×</span>
            </Link>
          ))}
          {activeChips.length > 0 && (
            <Link href={href(params, { status: "all", channel: "all", q: "" })} className="activefilters-reset">
              Clear all
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
