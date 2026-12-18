import Link from "next/link";
import Landing from "@/components/Landing";
import { currentUser } from "@/lib/supabase/server";
import ChannelActions from "@/components/ChannelActions";
import ClosetAnalytics from "@/components/ClosetAnalytics";
import Filters from "@/components/Filters";
import ChannelViewToggle from "@/components/ChannelViewToggle";
import { CHANNEL_LABEL } from "@/lib/fees";
import ChannelIcon from "@/components/ChannelIcon";
import { usd, usdShort, pct } from "@/lib/money";
import {
  AGING_DAYS,
  bestProjection,
  filterAndSortItems,
  getItems,
  isStaleItem,
  isUnlistedItem,
  openDelistTasks,
  priceDrift,
  shelfAge,
  syncHealth,
  signPhotos,
  summarize,
} from "@/lib/data";
import DelistQueue from "@/components/DelistQueue";
import PriceDrift from "@/components/PriceDrift";
import SaleQuestions from "@/components/SaleQuestions";
import SyncHealth from "@/components/SyncHealth";
import { assessVaultSessions, filterReauthAlerts } from "@/lib/session-health";
import { getSaleCandidates } from "@/app/actions";
import { getNode, openFillJobs } from "@/app/node-actions";
import { getOnboardingPreferences, getVaultCredentials } from "@/app/vault-actions";
import BulkController from "@/components/BulkController";
import OnboardingPicker from "@/components/OnboardingPicker";
import PendingFills from "@/components/PendingFills";
import RelistStaleButton from "@/components/RelistStaleButton";
import SyncAllPlatformsButton from "@/components/SyncAllPlatformsButton";
import VaultPanel from "@/components/VaultPanel";
import { isImportableChannel } from "@/lib/closet-import";

export const dynamic = "force-dynamic";

function badgeMeta(status: string, reviewState: string, aging: boolean) {
  if (aging) return { cls: "badge badge-aging", symbol: "!", label: "stale" };
  if (reviewState === "unreviewed") return { cls: "badge badge-draft", symbol: "◌", label: "unreviewed" };
  if (status === "listed") return { cls: "badge badge-listed", symbol: "●", label: "listed" };
  if (status === "sold") return { cls: "badge badge-sold", symbol: "✓", label: "sold" };
  return { cls: `badge badge-${status}`, symbol: "○", label: status };
}

export default async function Inventory({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Signed out, this is the landing page. Unconditionally — this used to be
  // skipped when Supabase was unconfigured, which showed the inventory to
  // anyone the moment an env var went missing.
  const user = await currentUser();
  if (!user) return <Landing />;

  const sp = await searchParams;
  const params = {
    status: typeof sp.status === "string" ? sp.status : "all",
    channel: typeof sp.channel === "string" ? sp.channel : "all",
    sort: typeof sp.sort === "string" ? sp.sort : "sku",
    q: typeof sp.q === "string" ? sp.q : "",
  };

  // Single Postgres round-trip; filter & sort in pure memory via lib/inventory.ts.
  const all = await getItems();
  const summary = summarize(all);
  const items = filterAndSortItems(all, params);

  // One signing call for the whole page rather than one per row.
  const heroes = new Map(
    all.map((i) => [i.id, i.photos.find((p) => p.role === "hero") ?? i.photos[0]])
  );
  const signed = await signPhotos(
    [...heroes.values()].filter(Boolean).map((p) => p!.storage_path)
  );

  const [node, vaultCreds, onboarding] = await Promise.all([
    getNode(),
    getVaultCredentials(),
    getOnboardingPreferences(),
  ]);
  const hasNode = Boolean(
    node && (node.status === "ready" || node.status === "paused") && !node.tokenRevoked
  );
  const hasReadyNode = Boolean(node && node.status === "ready" && !node.tokenRevoked);
  const connectedVault = vaultCreds.filter((c) => c.sessionStatus === "connected").length;
  const connectedSyncCount = new Set([
    ...vaultCreds
      .filter((c) => c.sessionStatus === "connected" && isImportableChannel(c.channel))
      .map((c) => c.channel),
    ...all.flatMap((it) =>
      it.listings
        .filter((l) => l.status === "live" && isImportableChannel(l.channel))
        .map((l) => l.channel)
    ),
  ]).size;
  const needs2faVault = vaultCreds.filter((c) => c.sessionStatus === "needs_2fa").length;
  // Derived strictly from non-secret vault_credentials metadata (never secret columns).
  const sessionAlerts = filterReauthAlerts(
    assessVaultSessions(
      vaultCreds.map((c) => ({
        channel: c.channel,
        session_status: c.sessionStatus,
        last_login_at: c.lastLoginAt,
        last_error: c.lastError,
        updated_at: c.updatedAt,
      })),
      new Date()
    )
  );

  if (all.length === 0) {
    return (
      <div className="empty-studio">
        <div className="empty-studio-head">
          <h1>Set up your closet once, then just text photos</h1>
          <p>
            Save your marketplace logins in your encrypted Vault so Flock signs in once and keeps
            your sessions alive — or skip for now and test with a photo first.
          </p>
        </div>

        <div className="empty-studio-step">
          <div className="empty-studio-step-head">
            <span className="empty-studio-step-num">Step 1</span>
            <h2>Pick where you sell &amp; sign in once</h2>
          </div>
          {!onboarding.onboarded && vaultCreds.length === 0 ? (
            <OnboardingPicker initialChannels={onboarding.preferredChannels} />
          ) : (
            <VaultPanel credentials={vaultCreds} hasReadyNode={hasReadyNode} compact />
          )}
        </div>

        <div className="empty-studio-step">
          <div className="empty-studio-step-head">
            <span className="empty-studio-step-num">Step 2</span>
            <h2>Send your first item</h2>
          </div>
          <div className="empty-studio-grid">
            <div className="empty-studio-card">
              <strong>Text a photo on iMessage</strong>
              <p>
                Send any garment photo to <strong>(929) 364-9402</strong> and chat naturally —
                Flock prices, lists across your marketplaces, and handles offers.
              </p>
              <a href="sms:+19293649402" className="l2-btn l2-btn-blue l2-btn-sm">
                Text (929) 364-9402
              </a>
            </div>

            <div className="empty-studio-card">
              <strong>Upload from your browser</strong>
              <p>
                Drop phone or desktop photos to review titles, prices, and exact net payouts
                before posting.
              </p>
              <Link href="/add" className="button button-sm">
                Upload photos
              </Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // What actually needs a human, surfaced instead of buried in a status column.
  const unreviewed = all.filter((i) => i.review_state === "unreviewed").length;
  const unlisted = all.filter((i) => isUnlistedItem(i)).length;
  const stale = all.filter((i) => isStaleItem(i)).length;

  const todo = [
    unreviewed && { href: "/?status=unreviewed", n: unreviewed, label: "to review", tone: "act" },
    unlisted && { href: "/?status=unlisted", n: unlisted, label: "not listed anywhere", tone: "act" },
    stale && { href: "/?status=stale", n: stale, label: `sitting over ${AGING_DAYS} days`, tone: "warn" },
  ].filter(Boolean) as { href: string; n: number; label: string; tone: string }[];

  // Above everything, including the heading. A listing still up for something
  // that sold is the only thing on this page that gets worse while you read it.
  const [delist, saleQuestions, drifts, health, fillJobs] = await Promise.all([
    openDelistTasks(),
    getSaleCandidates(),
    priceDrift(),
    syncHealth(),
    node ? openFillJobs() : Promise.resolve([]),
  ]);

  return (
    <>
      {!onboarding.onboarded && vaultCreds.length === 0 && (
        <OnboardingPicker initialChannels={onboarding.preferredChannels} />
      )}

      <div className="syncbar">
        <div>
          <strong>
            Marketplace Vault &amp; Cloud Browser{" "}
            <span className="syncbar-state">
              {needs2faVault > 0
                ? `${needs2faVault} needs 2FA`
                : vaultCreds.length > 0
                  ? `${connectedVault}/${vaultCreds.length} connected`
                  : hasNode
                    ? node?.status
                    : "not set up"}
            </span>
          </strong>
          <p>
            {vaultCreds.length === 0
              ? "Save your Depop, Poshmark, eBay & FB logins once in Vault so Flock signs in automatically — or text photos to (929) 364-9402."
              : "Text photos to (929) 364-9402 or upload here — your Vault sessions and closet stay in sync."}
          </p>
        </div>
        <div className="syncbar-actions">
          <Link href="/vault" className="button button-sm">
            {vaultCreds.length === 0 ? "Connect accounts (Vault)" : "Manage Vault"}
          </Link>
          {hasReadyNode ? (
            <SyncAllPlatformsButton connectedCount={connectedSyncCount} compact />
          ) : (
            <Link href="/import" className="button button-sm button-quiet">
              Sync platforms
            </Link>
          )}
          {node?.url ? (
            <a
              href="/api/nodes/launch"
              target="_blank"
              rel="noreferrer"
              className="button button-sm button-quiet"
            >
              Watch browser ↗
            </a>
          ) : (
            <Link href="/settings" className="button button-sm button-quiet">
              Cloud browser settings
            </Link>
          )}
          <Link href="/add" className="button button-sm button-quiet">
            Upload photos
          </Link>
        </div>
      </div>

      {/* Above the queues: a queue you can't see because nothing is syncing is
          worse than an empty one. */}
      <SyncHealth
        health={health}
        sessionAlerts={sessionAlerts}
        hasReadyNode={hasReadyNode}
      />
      {/* What the node filled, what it left for a person, and what failed. */}
      <PendingFills jobs={fillJobs} node={node} />
      <SaleQuestions candidates={saleQuestions} />
      <DelistQueue tasks={delist} />
      <PriceDrift drifts={drifts} />

      <div className="pagehead">
        <h1>Inventory</h1>
        <p>
          {summary.itemsTotal - (summary.byStatus.sold ?? 0)} on hand ·{" "}
          {summary.byStatus.listed ?? 0} live · {summary.byStatus.sold ?? 0} sold
        </p>
      </div>

      {todo.length > 0 && (
        <div className="todo" aria-label="Items needing attention">
          {todo.map((t) => (
            <Link key={t.label} href={t.href} className={`todochip todochip-${t.tone}`}>
              <b>{t.n}</b> {t.label}
            </Link>
          ))}
        </div>
      )}

      {/* Four calm analytical KPIs (within 3-5 standard): realized profit, live projected net, fees paid, sell-through. */}
      <div className="tiles">
        <div className="tile tile-hero">
          <span className="tile-label">Realized profit</span>
          <div className={`tile-value ${summary.profit >= 0 ? "tile-value-pos" : "tile-value-neg"}`}>
            {usd(summary.profit)}
          </div>
          <div className="tile-sub">
            {usd(summary.netProceeds)} net less {usdShort(summary.costOfGoodsSold)} cost
          </div>
        </div>
        <div className="tile">
          <span className="tile-label">Live value (est. net)</span>
          <div className="tile-value">{usdShort(summary.potentialLiveNet)}</div>
          <div className="tile-sub">
            {summary.liveCount} live · {summary.potentialLiveProfit >= 0 ? "+" : ""}
            {usdShort(summary.potentialLiveProfit)} est. profit
          </div>
        </div>
        <div className="tile">
          <span className="tile-label">Lost to fees</span>
          <div className="tile-value">{usdShort(summary.feesPaid)}</div>
          <div className="tile-sub">
            {pct(summary.grossRevenue ? summary.feesPaid / summary.grossRevenue : 0)} of{" "}
            {usdShort(summary.grossRevenue)} gross
          </div>
        </div>
        <div className="tile">
          <span className="tile-label">Sell-through</span>
          <div className="tile-value">{pct(summary.sellThrough)}</div>
          <div className="tile-sub">{usdShort(summary.inventoryAtCost)} still tied up</div>
        </div>
      </div>

      <ClosetAnalytics summary={summary} />

      <div className="filterbar">
        <Filters params={params} matchCount={items.length} totalCount={all.length} />
        <ChannelViewToggle />
      </div>

      {/* Seven columns on a laptop, stacked cards on a phone. Same markup. */}
      <BulkController hasNode={hasNode}>
        <div className="tablewrap">
          <table className="grid grid-lean">
            <thead>
              <tr>
                <th scope="col" style={{ width: 32 }}>
                  <input
                    type="checkbox"
                    data-bulk-all="true"
                    aria-label={`Select all ${items.length} visible items`}
                  />
                </th>
                <th scope="col" style={{ width: 64 }}>
                  <span className="sr-only">Photo</span>
                </th>
                <th scope="col">Item</th>
                <th scope="col">Channels</th>
                <th scope="col" className="num">Payout</th>
                <th scope="col" className="num">Age</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const shelf = shelfAge(item);
                const aging = isStaleItem(item);
                const projection = item.sale ? null : bestProjection(item);
                const net = item.sale ? item.sale.net : projection?.net ?? null;
                const profit = item.sale
                  ? item.sale.profit
                  : net === null
                    ? null
                    : net - item.cost_basis;
                const hero = heroes.get(item.id);
                const url = hero ? signed[hero.storage_path] : undefined;
                const badge = badgeMeta(item.status, item.review_state, aging);

                return (
                  <tr key={item.id}>
                    <td data-cell="pick">
                      <input
                        type="checkbox"
                        data-bulk-id={item.id}
                        aria-label={`Select ${item.sku} ${item.title}`}
                      />
                    </td>
                    <td data-cell="thumb">
                      {url ? (
                        <Link href={`/items/${item.id}`} className="rowthumb">
                          <img src={url} alt="" />
                        </Link>
                      ) : (
                        <span
                          className="rowthumb rowthumb-empty"
                          style={{ background: item.swatch ?? "var(--rule)" }}
                          aria-hidden="true"
                        />
                      )}
                    </td>

                    <td data-cell="item">
                      <Link href={`/items/${item.id}`} className="cell-title">
                        {item.title}
                      </Link>
                      <div className="cell-meta">
                        <span className="cell-sku">{item.sku}</span>
                        <span>{item.brand ?? "unbranded"}</span>
                        <span>{item.size}</span>
                        <span>{item.condition}</span>
                      </div>
                    </td>

                    <td data-cell="channels" data-label="Channels">
                      <ChannelActions
                        itemId={item.id}
                        states={item.listings.map((l) => ({
                          channel: l.channel,
                          listingId: l.id,
                          status: l.status,
                          url: l.url,
                        }))}
                        custody={item.custody}
                        consignedTo={item.consigned_to}
                      />
                    </td>

                    <td className="num" data-cell="payout" data-label="Payout">
                      {net !== null ? (
                        <>
                          <span
                            title={
                              projection
                                ? `Estimated payout after fees on ${CHANNEL_LABEL[projection.channel]}${item.askingPrice ? ` (listed at ${usd(item.askingPrice)})` : ""}`
                                : `Actual payout received on ${CHANNEL_LABEL[item.sale!.channel]}`
                            }
                          >
                            {projection ? "~" : ""}
                            {usd(net)}
                            {projection && <ChannelIcon channel={projection.channel} size={13} />}
                          </span>
                          <div className="cell-sub">
                            {item.sale ? (
                              <>
                                {usd(item.sale.sold_price)} sold
                                {item.cost_basis > 0 && profit !== null && (
                                  <span className={profit >= 0 ? "num-pos" : "num-neg"}>
                                    {" · "}
                                    {profit >= 0 ? "+" : ""}
                                    {usd(profit)}
                                  </span>
                                )}
                              </>
                            ) : item.askingPrice ? (
                              <>
                                {usd(item.askingPrice)} ask
                                {item.cost_basis > 0 && profit !== null && (
                                  <span className={profit >= 0 ? "num-pos" : "num-neg"}>
                                    {" · "}
                                    {profit >= 0 ? "+" : ""}
                                    {usd(profit)}
                                  </span>
                                )}
                              </>
                            ) : null}
                          </div>
                        </>
                      ) : item.askingPrice ? (
                        <>
                          <span>{usd(item.askingPrice)}</span>
                          <div className="cell-sub">ask</div>
                        </>
                      ) : (
                        <span className="muted">-</span>
                      )}
                    </td>

                    <td className="num" data-cell="age" data-label="Age">
                      {shelf === null ? (
                        <span className="muted">-</span>
                      ) : (
                        <span
                          className={shelf.kind === "to-sell" ? "muted" : undefined}
                          title={shelf.kind === "to-sell" ? "Days to sell" : "Days listed"}
                        >
                          {shelf.days}d
                        </span>
                      )}
                    </td>

                    <td data-cell="status">
                      <div className="status-cell-stack">
                        <span className={badge.cls}>
                          <span aria-hidden="true">{badge.symbol}</span> {badge.label}
                        </span>
                        {aging && <RelistStaleButton itemId={item.id} />}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {items.length === 0 && (
          <div className="notice" role="status">
            <strong>Nothing matches that filter</strong>
            <p>Try clearing your search or status filter to view the rest of your closet.</p>
            <div style={{ marginTop: 12 }}>
              <Link href="/" className="button button-sm">
                Reset all filters
              </Link>
            </div>
          </div>
        )}
      </BulkController>
    </>
  );
}
