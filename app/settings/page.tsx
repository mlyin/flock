import Link from "next/link";
import AddressBook from "@/components/AddressBook";
import ListingDefaultsForm from "@/components/ListingDefaultsForm";
import { getCalendarFeeds, getGoogleCalendarStatus, getListingDefaults } from "@/app/actions";
import CalendarFeed from "@/components/CalendarFeed";
import DeleteAccount from "@/components/DeleteAccount";
import NodeCard from "@/components/NodeCard";
import PasswordSettings from "@/components/PasswordSettings";
import VaultPanel from "@/components/VaultPanel";
import { getNode, nodeEligibility } from "@/app/node-actions";
import { getVaultCredentials } from "@/app/vault-actions";
import { standing } from "@/lib/plan";
import { CHANNELS, unverifiedChannels } from "@/lib/fees";
import type { AddressRow } from "@/app/actions";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function SettingsPage({
  searchParams,
}: {
  searchParams?: Promise<{ calendar?: string }>;
}) {
  const sp = (await searchParams) ?? {};
  const supabase = await supabaseServer();
  const [{ data }, { data: authData }] = await Promise.all([
    supabase
      .from("addresses")
      .select("*")
      .order("is_default", { ascending: false })
      .order("created_at"),
    supabase.auth.getUser(),
  ]);

  const where = await standing();
  const unverified = unverifiedChannels();
  const [calendarFeeds, googleCalState, listingDefaults, node, eligibility, vaultCredentials] =
    await Promise.all([
      getCalendarFeeds(),
      getGoogleCalendarStatus(),
      getListingDefaults(),
      getNode(),
      nodeEligibility(),
      getVaultCredentials(),
    ]);
  const hasReadyNode = Boolean(node && node.status === "ready" && !node.tokenRevoked);

  return (
    <>
      <div className="pagehead">
        <h1>Settings</h1>
        <p>Manage iMessage, your Marketplace Vault, cloud browser, and listing defaults.</p>
      </div>

      <div className="sectionhead">
        <h2>iMessage</h2>
        <p>Text photos from your iPhone to list, handle offers, and delist</p>
      </div>
      <div className="imsg-settings-card">
        <div>
          <strong>(929) 364-9402</strong>
          <p>
            Just text normally — send garment photos, tell Flock where you want to sell, adjust
            prices, check what&apos;s live, or let it know when something sells.
          </p>
        </div>
        <div className="syncbar-actions">
          <a href="/flock.vcf" className="button button-sm button-quiet">
            Save contact
          </a>
          <a href="sms:+19293649402" className="l2-btn l2-btn-blue l2-btn-sm">
            Open in Messages
          </a>
        </div>
      </div>

      <div className="sectionhead">
        <h2>Marketplace Vault</h2>
        <p>Save marketplace logins once — Flock encrypts them and signs in automatically</p>
      </div>
      <VaultPanel credentials={vaultCredentials} hasReadyNode={hasReadyNode} />

      <div className="sectionhead">
        <h2>Cloud browser</h2>
        <p>Your dedicated cloud Chrome container (signed-in sessions live here)</p>
      </div>
      <NodeCard node={node} eligibility={eligibility} />

      <div className="settingslinks">
        <a href="/api/export" className="settingslink">
          <strong>Export closet (CSV)</strong>
          <span>Every garment, listing and sale — fee-adjusted, for bookkeeping</span>
        </a>
        <Link href="/fees" className="settingslink">
          <strong>Fee table</strong>
          <span>
            What each marketplace actually keeps.{" "}
            {unverified.length === 0
              ? "Every rate verified directly"
              : `${unverified.length} of ${CHANNELS.length} rates still unverified`}
          </span>
        </Link>
      </div>

      <div className="sectionhead">
        <h2>Standing listing text</h2>
        <p>Written once, added to every new listing</p>
      </div>
      <ListingDefaultsForm defaults={listingDefaults} />

      <div className="sectionhead">
        <h2>Calendar &amp; pickups</h2>
        <p>Auto-book finalized local pickups to Google Calendar or subscribe to deadlines</p>
      </div>
      <CalendarFeed
        feeds={calendarFeeds}
        googleCalendar={googleCalState.connection}
        pickups={googleCalState.pickups}
        calendarNotice={typeof sp.calendar === "string" ? sp.calendar : null}
      />

      <div className="sectionhead">
        <h2>Ship-from addresses</h2>
        <p>Stored once for marketplaces that ask for your origin ZIP or city</p>
      </div>
      <AddressBook addresses={(data ?? []) as AddressRow[]} />

      <div className="sectionhead">
        <h2>Your account</h2>
        <p>Password sign-in, or leaving and taking your data with you</p>
      </div>
      <PasswordSettings email={authData.user?.email ?? null} />
      <DeleteAccount hasSubscription={Boolean(where?.plan && where.plan.id !== "lamb")} />
    </>
  );
}
