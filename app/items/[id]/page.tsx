import Link from "next/link";
import { notFound } from "next/navigation";
import ReviewForm from "@/components/ReviewForm";
import DeleteItem from "@/components/DeleteItem";
import ListingDrafts from "@/components/ListingDrafts";
import ItemMessages from "@/components/ItemMessages";
import CustodyCard from "@/components/CustodyCard";
import { type StoredComps } from "@/components/CompsCard";
import QuickListCard, { type QuickListJob } from "@/components/QuickListCard";
import { compQuery } from "@/lib/comps";
import ChannelBoard from "@/components/ChannelBoard";
import AskPlanner from "@/components/AskPlanner";
import FillReports from "@/components/FillReports";
import { CHANNELS, CHANNEL_LABEL, computeFees, projectedNet } from "@/lib/fees";
import { LISTABLE } from "@/lib/listing";
import { usd, shortDate, daysSince } from "@/lib/money";
import { daysListedFor, fillReportsFor, getItem, signPhotos } from "@/lib/data";
import { latestInference } from "@/lib/intake";
import { isClothingCategory } from "@/lib/inference";
import { recommendChannelsForGarment } from "@/lib/channel-recommend";
import { houseSellingForUser } from "@/lib/house";
import { currentUser, supabaseServer } from "@/lib/supabase/server";
import { getNode } from "@/app/node-actions";
import { getVaultCredentials } from "@/app/vault-actions";

export const dynamic = "force-dynamic";

export default async function ItemPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const item = await getItem(id);
  if (!item) notFound();

  const days = daysListedFor(item);
  const held = daysSince(item.acquired_at);
  const signed = await signPhotos(item.photos.map((p) => p.storage_path));

  const supabase = await supabaseServer();
  const { data: defaultAddress } = await supabase
    .from("addresses").select("id").eq("is_default", true).maybeSingle();

  const unreviewed = item.review_state === "unreviewed";
  const inference = unreviewed ? await latestInference(item.id) : null;
  const reports = await fillReportsFor(item.id);
  const user = await currentUser();
  const [node, houseState, vaultCreds] = await Promise.all([
    getNode(),
    user
      ? houseSellingForUser(user.id)
      : Promise.resolve({
          enabled: false,
          hasReadyHouseNode: false,
          canOptIn: false,
          connectedHouseChannels: [],
        }),
    getVaultCredentials(),
  ]);
  const hasNode =
    Boolean(node && (node.status === "ready" || node.status === "paused") && !node.tokenRevoked) ||
    houseState.hasReadyHouseNode;
  const ownConnectedChannels = vaultCreds
    .filter((c) => c.sessionStatus === "connected")
    .map((c) => c.channel);
  const connectedChannels =
    ownConnectedChannels.length > 0
      ? ownConnectedChannels
      : houseState.enabled
        ? houseState.connectedHouseChannels
        : [];
  const broadComps = compQuery(item, { narrow: false });
  const rec = recommendChannelsForGarment({
    title: item.title,
    brand: item.brand,
    category: item.category,
    condition: item.condition,
    department: null,
    material: item.material,
    estimatedPrice: item.list_price,
    styleCode: item.style_code,
  });
  const isGeneralItem = rec.tier === "general_goods";
  const isClothing = isClothingCategory(item.category);

  const fields = (inference?.fields ?? {}) as { questions?: string[] };
  const confidence = (inference?.confidence ?? {}) as Record<string, number>;

  const channelRows = CHANNELS.map((channel) => {
    const listing = item.listings.find((l) => l.channel === channel);
    return {
      channel,
      listingId: listing?.id ?? null,
      status: listing?.status ?? null,
      url: listing?.url ?? null,
      price: listing?.price ?? null,
      net: listing?.price != null ? projectedNet(channel, listing.price) : null,
    };
  });

  const listingIds = item.listings.map((l) => l.id);
  const { data: openJobsRaw } = listingIds.length
    ? await supabase
        .from("fill_jobs")
        .select("id, channel, status, error, requested_at")
        .in("listing_id", listingIds)
        .in("status", ["queued", "running", "filled", "needs_seller", "failed"])
        .order("requested_at", { ascending: false })
    : { data: [] };

  // Keep only the latest open/failed job per non-live channel.
  const liveChannels = new Set(item.listings.filter((l) => l.status === "live").map((l) => l.channel));
  const seenJobChannels = new Set<string>();
  const activeJobs: QuickListJob[] = [];
  for (const row of openJobsRaw ?? []) {
    const ch = row.channel as QuickListJob["channel"];
    if (liveChannels.has(ch) || seenJobChannels.has(ch)) continue;
    seenJobChannels.add(ch);
    activeJobs.push({
      id: row.id as string,
      channel: ch,
      status: row.status as QuickListJob["status"],
      error: (row.error as string | null) ?? null,
    });
  }

  const liveCount = item.listings.filter((l) => l.status === "live").length;
  const draftCount = item.listings.filter((l) => l.status === "draft" && l.channel !== "therealreal").length;

  return (
    <>
      <div className="sectionhead">
        <h2>
          <Link href="/">← Inventory</Link>
        </h2>
      </div>

      {item.custody === "consigned" && (
        <CustodyCard
          itemId={item.id}
          custody={item.custody}
          consignedTo={item.consigned_to}
          consignedAt={item.consigned_at}
          liveChannels={item.listings.filter((l) => l.status === "live").map((l) => l.channel)}
        />
      )}

      <div className="detail">
        <div>
          {item.photos.length > 0 ? (
            <div className="shots shots-detail">
              {item.photos.map((photo) => {
                const url = signed[photo.storage_path];
                if (!url) return null;
                return (
                  <a key={photo.id} className="shot" href={url} target="_blank" rel="noreferrer">
                    <img src={url} alt={photo.role} />
                    <span className="shot-meta">
                      <span className="shot-name">{photo.role}</span>
                    </span>
                  </a>
                );
              })}
            </div>
          ) : (
            <div className="hero" style={{ background: item.swatch ?? "var(--surface)" }}>
              <span>No photo yet</span>
            </div>
          )}

          <dl className="spec">
            <div>
              <dt>Brand</dt>
              <dd>{item.brand ?? "—"}</dd>
            </div>
            {isClothing ? (
              <div>
                <dt>Size</dt>
                <dd>{item.size ?? "—"}</dd>
              </div>
            ) : (
              <div>
                <dt>Category</dt>
                <dd>{item.category || "—"}</dd>
              </div>
            )}
            {!isClothing && item.style_code && (
              <div>
                <dt>Model</dt>
                <dd>{item.style_code}</dd>
              </div>
            )}
            <div>
              <dt>Condition</dt>
              <dd>{item.condition}</dd>
            </div>
            <div>
              <dt>Colour</dt>
              <dd>{item.color ?? "—"}</dd>
            </div>
            <div>
              <dt>SKU</dt>
              <dd>{item.sku}</dd>
            </div>
          </dl>
        </div>

        <div>
          <h1>{item.title}</h1>
          <div className="detail-sub">
            <span className={`badge badge-${unreviewed ? "draft" : item.status}`}>
              {unreviewed ? "draft" : item.status}
            </span>
            {days !== null && <span>listed {days}d ago</span>}
            {held !== null && days === null && <span>added {held === 0 ? "today" : `${held}d ago`}</span>}
            {item.sale && <span>sold on {CHANNEL_LABEL[item.sale.channel]}</span>}
          </div>

          <QuickListCard
            itemId={item.id}
            listPrice={item.list_price}
            floorPrice={item.floor_price}
            comps={(item.comps ?? null) as StoredComps | null}
            broadUrl={broadComps?.url ?? null}
            rows={channelRows}
            activeJobs={activeJobs}
            hasNode={hasNode}
            connectedChannels={connectedChannels}
            recommendedChannels={rec.listableRecommended}
            isGeneralItem={isGeneralItem}
            canOptInHouse={houseState.canOptIn}
            houseChannels={houseState.connectedHouseChannels}
            sold={Boolean(item.sale)}
          />

          {item.sale && (
            <>
              <div className="sectionhead">
                <h2>What you actually made</h2>
                <p>Sold {shortDate(item.sale.sold_at)}</p>
              </div>
              <div className="ledger">
                <div className="ledger-row">
                  <span>Sold price</span>
                  <span>{usd(item.sale.sold_price)}</span>
                </div>
                {item.sale.shipping_collected > 0 && (
                  <div className="ledger-row">
                    <span>Postage collected</span>
                    <span>{usd(item.sale.shipping_collected)}</span>
                  </div>
                )}
                {item.sale.fees.map((fee) => (
                  <div key={fee.id} className="ledger-row ledger-fee">
                    <span>{fee.label}</span>
                    <span>−{usd(fee.amount)}</span>
                  </div>
                ))}
                {item.sale.shipping_cost > 0 && (
                  <div className="ledger-row ledger-fee">
                    <span>Label cost</span>
                    <span>−{usd(item.sale.shipping_cost)}</span>
                  </div>
                )}
                <div className="ledger-row ledger-total">
                  <span>Net proceeds</span>
                  <span>{usd(item.sale.net)}</span>
                </div>
                <div className="ledger-row ledger-fee">
                  <span>Cost basis</span>
                  <span>−{usd(item.cost_basis)}</span>
                </div>
                <div className="ledger-row ledger-total">
                  <span>Profit</span>
                  <span className={item.sale.profit >= 0 ? "num-pos" : "num-neg"}>
                    {usd(item.sale.profit)}
                  </span>
                </div>
              </div>
            </>
          )}

          <details className="foldout">
            <summary>
              <span>Edit details &amp; price</span>
              <span className="muted">
                {[item.brand, item.size, item.list_price ? usd(item.list_price) : null]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </summary>
            <ReviewForm
              item={item}
              confidence={confidence}
              questions={fields.questions ?? []}
              reviewed={!unreviewed}
            />
          </details>

          <details className="foldout">
            <summary>
              <span>Individual marketplaces &amp; manual links</span>
              <span className="muted">
                {liveCount > 0 ? `${liveCount} live` : `${draftCount} ready`}
              </span>
            </summary>
            <ChannelBoard
              item={item.id}
              hasNode={hasNode}
              connectedChannels={connectedChannels}
              canOptInHouse={houseState.canOptIn}
              houseChannels={houseState.connectedHouseChannels}
              catalog={{ style_code: item.style_code, brand: item.brand, title: item.title }}
              rows={channelRows}
            />
          </details>

          <details className="foldout">
            <summary>
              <span>Listing copy</span>
              <span className="muted">Per-platform titles &amp; descriptions</span>
            </summary>
            <ListingDrafts
              itemId={item.id}
              addressSet={Boolean(defaultAddress)}
              listings={item.listings
                .filter((l) => LISTABLE.includes(l.channel) && l.channel !== "therealreal")
                .map((l) => ({
                  id: l.id,
                  channel: l.channel,
                  title: l.title,
                  description: l.description,
                  price: l.price,
                  draft: l.draft,
                }))}
            />
          </details>

          {!item.sale && (
            <details className="foldout">
              <summary>
                <span>Fee breakdown &amp; profit planner</span>
                <span className="muted">
                  {item.askingPrice ? `at ${usd(item.askingPrice)}` : "compare channel nets"}
                </span>
              </summary>
              <AskPlanner
                itemId={item.id}
                costBasis={item.cost_basis}
                targetProfit={item.target_profit}
                listPrice={item.list_price}
                listedOn={item.listings.filter((l) => l.status === "live").map((l) => l.channel)}
              />
              {item.askingPrice && (
                <div className="ledger" style={{ marginTop: 12 }}>
                  {CHANNELS.filter((ch) => ch !== "therealreal").map((channel) => {
                    const ask = item.askingPrice!;
                    const fees = computeFees(channel, { soldPrice: ask, shippingCollected: 0 });
                    const total = fees.reduce((s, f) => s + f.amount, 0);
                    return (
                      <div key={channel} className="ledger-row">
                        <span>{CHANNEL_LABEL[channel]}</span>
                        <span>
                          {usd(projectedNet(channel, ask))}
                          <span className="muted"> · {usd(total)} fees</span>
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </details>
          )}

          {reports.length > 0 && (
            <details className="foldout">
              <summary>
                <span>Fill activity</span>
                <span className="muted">{reports.length} run{reports.length === 1 ? "" : "s"}</span>
              </summary>
              <FillReports reports={reports} />
            </details>
          )}

          <details className="foldout">
            <summary>
              <span>Messages &amp; danger zone</span>
              <span className="muted">Buyer threads · delete item</span>
            </summary>
            <ItemMessages itemId={item.id} />
            <div className="dangerzone">
              <DeleteItem itemId={item.id} sku={item.sku} />
            </div>
          </details>
        </div>
      </div>
    </>
  );
}
