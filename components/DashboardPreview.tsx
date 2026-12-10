import ChannelIcon from "@/components/ChannelIcon";
import { CHANNEL_LABEL, type Channel } from "@/lib/fees";

/**
 * Editorial preview of the web closet, rendered in crisp markup so it stays
 * sharp at every DPI and matches real marketplace icons and net-payout math.
 *
 * All items below are illustrative sample data and labelled clearly in the
 * caption — never claims about user volume or revenue.
 */

type PreviewRow = {
  item: string;
  meta: string;
  live: Channel[];
  drafted: Channel[];
  ask: string;
  net: string;
  best: string;
};

const ROWS: PreviewRow[] = [
  {
    item: "Carhartt Detroit Jacket",
    meta: "Chestnut · L · good",
    live: ["depop", "poshmark", "ebay", "grailed"],
    drafted: ["vinted", "mercari"],
    ask: "$155",
    net: "$139",
    best: "Depop",
  },
  {
    item: "Alo Yoga Soho Pullover",
    meta: "Ivory · L · excellent",
    live: ["vinted", "poshmark"],
    drafted: ["depop", "mercari"],
    ask: "$80",
    net: "$80",
    best: "Vinted",
  },
  {
    item: "Levi's 501 Original",
    meta: "Indigo · 32×32 · good",
    live: ["depop", "ebay"],
    drafted: ["grailed"],
    ask: "$58",
    net: "$51",
    best: "Depop",
  },
];

export default function DashboardPreview() {
  return (
    <figure className="preview">
      <div className="preview-frame" aria-hidden="true">
        <div className="preview-bar">
          <span className="preview-dot" />
          <span className="preview-dot" />
          <span className="preview-dot" />
          <span className="preview-url">sellonflock.com</span>
        </div>

        <div className="preview-body">
          <div className="preview-tiles">
            <div className="preview-tile">
              <span>Net profit</span>
              <strong className="preview-pos">$412.60</strong>
              <em>$1,240 net less $827 cost</em>
            </div>
            <div className="preview-tile">
              <span>Marketplace fees</span>
              <strong>$96.40</strong>
              <em>7.2% of gross sales</em>
            </div>
            <div className="preview-tile">
              <span>Sell-through</span>
              <strong>48%</strong>
              <em>$610 currently listed</em>
            </div>
          </div>

          <table className="preview-table">
            <thead>
              <tr>
                <th>Item</th>
                <th>Marketplaces</th>
                <th className="num">Ask</th>
                <th className="num">Est. net</th>
              </tr>
            </thead>
            <tbody>
              {ROWS.map((row) => (
                <tr key={row.item}>
                  <td>
                    <strong>{row.item}</strong>
                    <em>{row.meta}</em>
                  </td>
                  <td>
                    <span className="preview-chips">
                      {row.live.map((c) => (
                        <i key={c} className="preview-chip preview-chip-live" title={`${CHANNEL_LABEL[c]} · Live`}>
                          <ChannelIcon channel={c} size={13} />
                          <span>{CHANNEL_LABEL[c].split(" ")[0]}</span>
                        </i>
                      ))}
                      {row.drafted.map((c) => (
                        <i key={c} className="preview-chip" title={`${CHANNEL_LABEL[c]} · Draft`}>
                          <ChannelIcon channel={c} size={13} />
                          <span>{CHANNEL_LABEL[c].split(" ")[0]}</span>
                        </i>
                      ))}
                    </span>
                  </td>
                  <td className="num">{row.ask}</td>
                  <td className="num">
                    <strong className="preview-pos">{row.net}</strong>
                    <em>best on {row.best}</em>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <figcaption>
        Illustrative sample closet. Tinted tags are live listings; dashed tags are drafts waiting to post.
      </figcaption>
    </figure>
  );
}
