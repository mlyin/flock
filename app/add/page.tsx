import Link from "next/link";
import ChannelIcon from "@/components/ChannelIcon";
import { type InboxPhoto } from "@/components/InboxClient";
import Uploader from "@/components/Uploader";
import { getNode } from "@/app/node-actions";
import { getVaultCredentials } from "@/app/vault-actions";
import { getUnassignedPhotos, signPhotos } from "@/lib/data";
import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import { houseSellingForUser } from "@/lib/house";
import { currentUser, supabaseServer } from "@/lib/supabase/server";
import "./add-studio.css";

export const dynamic = "force-dynamic";

export default async function AddStudioPage() {
  const user = await currentUser();
  if (!user) return null; // middleware redirects; belt and braces

  const supabase = await supabaseServer();
  const [photos, credentials, node, houseState, unreviewedRes] = await Promise.all([
    getUnassignedPhotos(),
    getVaultCredentials(),
    getNode(),
    houseSellingForUser(user.id),
    supabase
      .from("items")
      .select("id, sku, title, brand, list_price")
      .eq("review_state", "unreviewed")
      .order("created_at", { ascending: false })
      .limit(12),
  ]);

  const signed = await signPhotos(photos.map((p) => p.storage_path));

  const inbox: InboxPhoto[] = photos
    .filter((p) => signed[p.storage_path])
    .map((p) => ({
      id: p.id,
      url: signed[p.storage_path],
      bytes: p.bytes,
      createdAt: p.created_at,
    }));

  const unreviewed = unreviewedRes.data ?? [];
  const ownConnectedChannels: Channel[] = credentials
    .filter((c) => c.sessionStatus === "connected")
    .map((c) => c.channel);
  const connectedChannels: Channel[] =
    ownConnectedChannels.length > 0
      ? ownConnectedChannels
      : houseState.enabled
        ? houseState.connectedHouseChannels
        : [];
  const hasReadyNode =
    Boolean(node && node.status === "ready" && !node.tokenRevoked) ||
    houseState.hasReadyHouseNode;

  return (
    <div className="add-studio">
      <header className="studio-head">
        <div>
          <h1>Photo studio</h1>
          <p>
            Snap or drop photos of anything you want to sell — electronics, wellness gear, home
            goods, or clothes. Flock identifies it, prices it, drafts copy, and routes it to the
            best marketplaces in one click.
          </p>
        </div>

        {(connectedChannels.length > 0 || houseState.enabled) && (
          <Link href={houseState.enabled ? "/" : "/vault"} className="studio-connected-pill">
            {connectedChannels.length > 0 && (
              <span className="studio-connected-icons" aria-hidden>
                {connectedChannels.slice(0, 5).map((ch) => (
                  <ChannelIcon key={ch} channel={ch} size={16} />
                ))}
              </span>
            )}
            <span className="studio-num">
              {houseState.enabled && ownConnectedChannels.length === 0
                ? `Flock House active · ${connectedChannels.length} live`
                : `${connectedChannels.length} marketplace${connectedChannels.length === 1 ? "" : "s"} connected`}
            </span>
          </Link>
        )}
      </header>

      {/* Calm scratch-first banner when 0 marketplaces are connected and not using House */}
      {connectedChannels.length === 0 && !houseState.enabled && (
        <section className="studio-nudge" aria-label="Start from scratch or connect accounts">
          <div className="studio-nudge-copy">
            <strong>
              {credentials.length === 0
                ? "Starting from scratch? Drop a photo first — we’ll recommend where to sell it"
                : "Finish connecting your recommended marketplace accounts"}
            </strong>
            <p>
              No resale accounts yet? Upload an item below and Flock will pick the highest-converting
              platforms for it (eBay &amp; Facebook Marketplace for general items, plus fashion apps
              for clothing) and spin up accounts with one click. Already sell on a few apps? Connect
              them once with Google.
            </p>
          </div>
          <div className="studio-nudge-actions">
            <Link href="/identity" className="studio-btn studio-btn-primary">
              Create accounts for me →
            </Link>
            <Link href="/vault?wizard=1" className="studio-btn studio-btn-secondary">
              I already have accounts →
            </Link>
          </div>
        </section>
      )}

      <Uploader
        userId={user.id}
        waitingPhotos={inbox}
        connectedChannels={connectedChannels}
        hasReadyNode={hasReadyNode}
      />

      {unreviewed.length > 0 && (
        <section className="studio-drafts" aria-label="Drafts waiting for review">
          <div className="studio-drafts-head">
            <h2>
              Drafts waiting for review{" "}
              <span className="studio-num studio-muted">({unreviewed.length})</span>
            </h2>
            <p>Open any item to check details, set a floor price, or publish.</p>
          </div>
          <div className="studio-drafts-list">
            {unreviewed.map((item) => (
              <Link key={item.id} href={`/items/${item.id}`} className="studio-draft-chip">
                <span className="studio-draft-sku">{item.sku}</span>
                <span className="studio-draft-name">
                  {item.brand ? `${item.brand} · ${item.title}` : item.title}
                </span>
                {item.list_price ? (
                  <span className="studio-num studio-muted">
                    ${Math.round(Number(item.list_price))}
                  </span>
                ) : null}
              </Link>
            ))}
          </div>
        </section>
      )}

      {connectedChannels.length > 0 && (
        <footer className="studio-foot">
          <span>
            Ready to post on{" "}
            {connectedChannels.map((ch) => CHANNEL_LABEL[ch]).join(", ")}.
          </span>
          <div className="studio-foot-links">
            <Link href="/vault">Manage logins</Link>
            <span aria-hidden>·</span>
            <Link href="/identity">Managed emails</Link>
            <span aria-hidden>·</span>
            <Link href="/autopilot">Autopilot</Link>
          </div>
        </footer>
      )}
    </div>
  );
}
