import Link from "next/link";
import { notFound } from "next/navigation";
import ReviewForm from "@/components/ReviewForm";
import DeleteItem from "@/components/DeleteItem";
import ListingDrafts from "@/components/ListingDrafts";
import ItemMessages from "@/components/ItemMessages";
import CustodyCard from "@/components/CustodyCard";
import CompsCard, { type StoredComps } from "@/components/CompsCard";
import { compQuery } from "@/lib/comps";
import ChannelBoard from "@/components/ChannelBoard";
import AskPlanner from "@/components/AskPlanner";
import FillReports from "@/components/FillReports";
import { CHANNELS, CHANNEL_ACCESS, CHANNEL_LABEL, computeFees, projectedNet } from "@/lib/fees";
import { LISTABLE } from "@/lib/listing";
import { usd, shortDate, daysSince } from "@/lib/money";
import { daysListedFor, fillReportsFor, getItem, signPhotos } from "@/lib/data";
import { latestInference } from "@/lib/intake";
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
  // Two searches: with the size and without. Size moves resale price but cuts
  // the result count hard, so the card tries the precise one and widens if it
  // comes back too thin to be evidence.
  const narrowComps = compQuery(item, { narrow: true });
  const broadComps = compQuery(item, { narrow: false });

  const fields = (inference?.fields ?? {}) as { questions?: string[] };
  const confidence = (inference?.confidence ?? {}) as Record<string, number>;

  return (
    <>
      <div className="sectionhead">
        <h2>
          <Link href="/">← Inventory</Link>
        </h2>
      </div>

      <CompsCard
        itemId={item.id}
        narrowUrl={narrowComps?.url ?? null}
        broadUrl={broadComps?.url ?? null}
        query={broadComps?.query ?? narrowComps?.query ?? null}
        stored={(item.comps ?? null) as StoredComps | null}
        storedAt={item.comps_at ? shortDate(item.comps_at) : null}
        currentListPrice={item.list_price}
      />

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
              <dt>SKU</dt>
              <dd>{item.sku}</dd>
            </div>
            <div>
              <dt>Brand</dt>
              <dd>{item.brand ?? "—"}</dd>
            </div>
            <div>
              <dt>Category</dt>
              <dd>{item.category}</dd>
            </div>
            <div>
              <dt>Size</dt>
              <dd>{item.size ?? "—"}</dd>
            </div>
            <div>
              <dt>Colour</dt>
              <dd>{item.color ?? "—"}</dd>
            </div>
            <div>
              <dt>Material</dt>
              <dd>{item.material ?? "—"}</dd>
            </div>
            <div>
              <dt>Condition</dt>
              <dd>{item.condition}</dd>
            </div>
            <div>
              <dt>Cost basis</dt>
              <dd>{usd(item.cost_basis)}</dd>
            </div>
            <div>
              <dt>Sourced</dt>
              <dd>
                {item.source ?? "—"}
                {held !== null && <span className="muted"> · {held}d ago</span>}
              </dd>
            </div>
          </dl>
        </div>

        <div>
          <h1>{item.title}</h1>
          <div className="detail-sub">
            <span className={`badge badge-${unreviewed ? "draft" : item.status}`}>
              {unreviewed ? "unreviewed" : item.status}
            </span>
            {days !== null && <span>listed {days} days ago</span>}
            {item.sale && <span>sold on {CHANNEL_LABEL[item.sale.channel]}</span>}
          </div>

          {/* Where it's live, and the link to it. Sits above the edit form
              because "where is this posted" is the question you open the page
              with far more often than "let me change the size". */}
          <div className="sectionhead">
            <h2>Channels</h2>
            <p>Post in one click, or pick individual marketplaces below.</p>
          </div>
          <ChannelBoard
            item={item.id}
            hasNode={hasNode}
            connectedChannels={connectedChannels}
            canOptInHouse={houseState.canOptIn}
            houseChannels={houseState.connectedHouseChannels}
            catalog={{ style_code: item.style_code, brand: item.brand, title: item.title }}
            rows={CHANNELS.map((channel) => {
              const listing = item.listings.find((l) => l.channel === channel);
              return {
                channel,
                listingId: listing?.id ?? null,
                status: listing?.status ?? null,
                url: listing?.url ?? null,
                price: listing?.price ?? null,
                net: listing?.price != null ? projectedNet(channel, listing.price) : null,
              };
            })}
          />

          {/* Open while the read is unconfirmed, because that IS the job then.
              Once confirmed it folds away: the questions you open this page with
              are "where is it listed" and "what did it make", and a twelve-field
              form sitting between the channels and the listing copy pushed both
              off the screen. Still one page, still one click — but shut. */}
          <details className="foldout" open={unreviewed}>
            <summary>
              <span>{unreviewed ? "Unreviewed draft — check this" : "Details"}</span>
              <span className="muted">
                {/* The model id used to sit here. It told the seller nothing
                    they could act on — which model read the tag doesn't change
                    whether the tag was read right — and "check this" in the
                    heading already carries the only signal that matters. The
                    garment's own facts are more use in the same space. */}
                {[item.brand, item.size, item.color].filter(Boolean).join(" · ")}
              </span>
            </summary>
            <ReviewForm
              item={item}
              confidence={confidence}
              questions={fields.questions ?? []}
              reviewed={!unreviewed}
            />
          </details>

          {!unreviewed && (
            <ListingDrafts
              itemId={item.id}
              addressSet={Boolean(defaultAddress)}
              listings={item.listings
                .filter((l) => LISTABLE.includes(l.channel))
                .map((l) => ({
                  id: l.id,
                  channel: l.channel,
                  title: l.title,
                  description: l.description,
                  price: l.price,
                  draft: l.draft,
                }))}
            />
          )}

          {item.listings.some((l) => l.status !== "draft") && (
            <>
              <div className="sectionhead">
                <h2>Live listings</h2>
                <p>One row per channel. Net is what you&apos;d clear at that price.</p>
              </div>
              <div className="tablewrap">
                <table className="grid" style={{ minWidth: 620 }}>
                  <thead>
                    <tr>
                      <th>Channel</th>
                      <th>Access</th>
                      <th className="num">Price</th>
                      <th className="num">Postage</th>
                      <th className="num">Net</th>
                      <th>Status</th>
                      <th>Posted</th>
                    </tr>
                  </thead>
                  <tbody>
                    {item.listings.filter((l) => l.status !== "draft").map((listing) => (
                      <tr key={listing.id}>
                        <td style={{ fontWeight: 600 }}>{CHANNEL_LABEL[listing.channel]}</td>
                        <td className="cell-sku">{CHANNEL_ACCESS[listing.channel]}</td>
                        <td className="num">{usd(listing.price)}</td>
                        <td className="num muted">
                          {listing.shipping_price ? usd(listing.shipping_price) : "included"}
                        </td>
                        <td className="num">
                          {usd(
                            projectedNet(listing.channel, listing.price, {
                              shippingCollected: listing.shipping_price,
                              shippingCost: listing.shipping_price,
                            })
                          )}
                        </td>
                        <td>
                          <span className={`badge badge-${listing.status === "live" ? "listed" : "draft"}`}>
                            {listing.status}
                          </span>
                        </td>
                        <td className="cell-sku">{shortDate(listing.posted_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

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

          <FillReports reports={reports} />

          {!item.sale && (
            <AskPlanner
              itemId={item.id}
              costBasis={item.cost_basis}
              targetProfit={item.target_profit}
              listPrice={item.list_price}
              // Live only. Every channel gets a draft the moment an item is
              // identified, so passing all listings marked every row "listed"
              // on a page whose own form says nothing is listed anywhere yet.
              listedOn={item.listings.filter((l) => l.status === "live").map((l) => l.channel)}
            />
          )}

          {!item.sale && item.askingPrice && (
            <>
              <div className="sectionhead">
                <h2>If it sold today at {usd(item.askingPrice)}</h2>
                <p>Fees only, postage excluded, so the channels compare like for like.</p>
              </div>
              <div className="ledger">
                {CHANNELS.map((channel) => {
                  const ask = item.askingPrice!;
                  const fees = computeFees(channel, { soldPrice: ask, shippingCollected: 0 });
                  const total = fees.reduce((s, f) => s + f.amount, 0);
                  const alreadyOn = item.listings.some((l) => l.channel === channel);
                  return (
                    <div key={channel} className="ledger-row">
                      <span>
                        {CHANNEL_LABEL[channel]}
                        {!alreadyOn && <span className="muted"> · not listed here</span>}
                      </span>
                      <span>
                        {usd(projectedNet(channel, ask))}
                        <span className="muted"> · {usd(total)} fees</span>
                      </span>
                    </div>
                  );
                })}
              </div>
            </>
          )}
          {/* Last thing on the page, deliberately: destructive and rarely
              wanted, so it should never be next to something routine. */}
          <div className="dangerzone">
            <DeleteItem itemId={item.id} sku={item.sku} />
          </div>

        </div>
      </div>
      <ItemMessages itemId={item.id} />
    </>
  );
}
