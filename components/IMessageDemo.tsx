"use client";

import { useState } from "react";

type Bubble = {
  from: "user" | "flock";
  text?: string;
  photo?: { label: string; tag: string };
  chips?: string[];
  meta?: string;
};

const SCENARIOS: Array<{ id: string; label: string; bubbles: Bubble[] }> = [
  {
    id: "list",
    label: "1. Snap & list",
    bubbles: [
      {
        from: "user",
        photo: { label: "Carhartt Detroit Jacket · Tag photo", tag: "HEIC · 2 photos" },
        text: "Size L, minor fade on cuffs",
      },
      {
        from: "flock",
        text: "Carhartt J97 Detroit Jacket (Size L, good). eBay sold comps median $148. Suggested ask $155 / floor $120 across Depop, Poshmark, eBay, FB, Mercari, Grailed & Vinted.",
        meta: "Reply YES to list, or change ask/floor",
      },
      { from: "user", text: "YES" },
      {
        from: "flock",
        text: "Cloud browser is listing now — zero DOM scripts, real US residential IP.",
        chips: ["Depop · Live", "Poshmark · Live", "eBay · Live", "FB · Live", "Mercari · Live", "Grailed · Live"],
      },
    ],
  },
  {
    id: "negotiate",
    label: "2. Negotiate",
    bubbles: [
      {
        from: "flock",
        text: "Auto-countered @alex_vintage's $105 offer on Depop at $138 (kept strictly above your $120 floor).",
        meta: "Deterministic fee math · never accepts below floor",
      },
      {
        from: "flock",
        text: "@alex_vintage came up to $132 on Depop (nets $126.90 after fees vs $120 floor). Reply ACCEPT, COUNTER 140, or PASS.",
      },
      { from: "user", text: "ACCEPT" },
      {
        from: "flock",
        text: "Sent acceptance on Depop. Text SOLD once paid to pull down all 6 other listings.",
      },
    ],
  },
  {
    id: "delist",
    label: "3. Auto-delist",
    bubbles: [
      { from: "user", text: "SOLD $132 on Depop" },
      {
        from: "flock",
        text: "Logged $132 sale on Depop ($126.90 net). Cloud browser is taking down your other 6 listings right now.",
        chips: ["Poshmark · Ended", "eBay · Ended", "FB · Marked Sold", "Mercari · Deleted", "Grailed · Deleted", "Vinted · Deleted"],
      },
      { from: "user", text: "WEB" },
      {
        from: "flock",
        text: "Open your Flock browser closet (1-click sign-in): sellonflock.com/auth/callback?token=...",
        meta: "iMessage & web closet stay in sync",
      },
    ],
  },
];

export default function IMessageDemo() {
  const [active, setActive] = useState(0);
  const current = SCENARIOS[active];

  return (
    <div className="imsg-wrap">
      <div className="imsg-tabs" role="tablist" aria-label="Flock iMessage flow">
        {SCENARIOS.map((sc, idx) => (
          <button
            key={sc.id}
            type="button"
            role="tab"
            aria-selected={active === idx}
            className={active === idx ? "imsg-tab imsg-tab-on" : "imsg-tab"}
            onClick={() => setActive(idx)}
          >
            {sc.label}
          </button>
        ))}
      </div>

      <div className="imsg-phone" aria-live="polite">
        <div className="imsg-header">
          <div className="imsg-avatar">
            <img src="/brand/icon-lime.svg" alt="" width={26} height={26} />
          </div>
          <div className="imsg-contact">
            <strong>Flock</strong>
            <span>iMessage · +1 (929) 364-9402</span>
          </div>
          <span className="imsg-blue-pill">Blue bubbles</span>
        </div>

        <div className="imsg-thread">
          {current.bubbles.map((b, i) => (
            <div key={`${current.id}-${i}`} className={`imsg-row imsg-row-${b.from}`}>
              <div className={`imsg-bubble imsg-bubble-${b.from}`}>
                {b.photo && (
                  <div className="imsg-photo">
                    <span className="imsg-photo-badge">{b.photo.tag}</span>
                    <strong>{b.photo.label}</strong>
                  </div>
                )}
                {b.text && <p>{b.text}</p>}
                {b.chips && (
                  <div className="imsg-chips">
                    {b.chips.map((c) => (
                      <span key={c} className="imsg-chip">
                        {c}
                      </span>
                    ))}
                  </div>
                )}
                {b.meta && <span className="imsg-meta">{b.meta}</span>}
              </div>
            </div>
          ))}
        </div>

        <div className="imsg-composer" aria-hidden="true">
          <span className="imsg-plus">+</span>
          <span className="imsg-field">iMessage</span>
          <span className="imsg-send">↑</span>
        </div>
      </div>
    </div>
  );
}
