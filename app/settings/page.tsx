import Link from "next/link";
import AddressBook from "@/components/AddressBook";
import ListingDefaultsForm from "@/components/ListingDefaultsForm";
import { getCalendarFeeds, getListingDefaults } from "@/app/actions";
import CalendarFeed from "@/components/CalendarFeed";
import DeleteAccount from "@/components/DeleteAccount";
import NodeCard from "@/components/NodeCard";
import { getNode, nodeEligibility } from "@/app/node-actions";
import { standing } from "@/lib/plan";
import { CHANNELS, unverifiedChannels } from "@/lib/fees";
import type { AddressRow } from "@/app/actions";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const supabase = await supabaseServer();
  const { data } = await supabase
    .from("addresses")
    .select("*")
    .order("is_default", { ascending: false })
    .order("created_at");

  const where = await standing();
  const unverified = unverifiedChannels();
  const calendarFeeds = await getCalendarFeeds();
  const listingDefaults = await getListingDefaults();
  const node = await getNode();
  const eligibility = await nodeEligibility();

  return (
    <>
      <div className="pagehead">
        <h1>Settings</h1>
        <p>iMessage blue-bubble intake, your Gemini pixel-clicking cloud browser, and reseller defaults.</p>
      </div>

      <div className="sectionhead">
        <h2>iMessage Blue Bubbles</h2>
        <p>Text photos from your iPhone (HEIC supported) to list, negotiate, and delist without opening a laptop</p>
      </div>
      <div className="imsg-settings-card">
        <div>
          <span className="empty-studio-tag empty-studio-tag-blue">Active · Sendblue iMessage</span>
          <strong>+1 (929) 364-9402</strong>
          <p>
            Commands: <code>YES</code> (list everywhere) · <code>ASK 95 FLOOR 75</code> ·{" "}
            <code>ONLY DEPOP POSHMARK</code> · <code>SOLD $85</code> · <code>STATUS</code> ·{" "}
            <code>WEB</code> (1-click login) · <code>CONNECT MY ACCOUNTS</code>
          </p>
        </div>
        <a href="sms:+19293649402?&body=STATUS" className="l2-btn l2-btn-blue">
          Open in Messages
        </a>
      </div>

      <div className="sectionhead">
        <h2>Your Cloud Browser</h2>
        <p>Persistent Chromium behind a dedicated US residential IP — Gemini Computer Use clicks through all 9 marketplaces visually</p>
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
        <p>Written once, appended to every listing Gemini drafts</p>
      </div>
      <ListingDefaultsForm defaults={listingDefaults} />

      <div className="sectionhead">
        <h2>Calendar</h2>
        <p>Subscribe your Mac or iPhone to shipping and offer deadlines</p>
      </div>
      <CalendarFeed feeds={calendarFeeds} />

      <div className="sectionhead">
        <h2>Ship-from addresses</h2>
        <p>Stored once for marketplaces that ask for your origin ZIP or city</p>
      </div>
      <AddressBook addresses={(data ?? []) as AddressRow[]} />

      <div className="sectionhead">
        <h2>Your account</h2>
        <p>Leaving, and taking your data with you</p>
      </div>
      <DeleteAccount hasSubscription={Boolean(where?.plan && where.plan.id !== "lamb")} />
    </>
  );
}
