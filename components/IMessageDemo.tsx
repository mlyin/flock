/**
 * Authentic light-mode iOS iMessage thread for the signed-out landing page.
 *
 * Pure Apple Messages visual rhythm: #007AFF outgoing blue bubbles, #E9E9EB
 * incoming light grey bubbles, real garment photo, four concise messages,
 * zero tab bars or synthetic status badges.
 */
export default function IMessageDemo() {
  return (
    <div className="imsg-frame" role="region" aria-label="Example iMessage conversation with Flock">
      <div className="imsg-top">
        <div className="imsg-avatar" aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/icon-lime.svg" alt="" width={30} height={30} />
        </div>
        <div className="imsg-contact">
          <strong>Flock</strong>
          <span>(929) 364-9402</span>
        </div>
      </div>

      <div className="imsg-body">
        <div className="imsg-stamp">Today 10:14 AM</div>

        <div className="imsg-group imsg-group-user">
          <div className="imsg-photo-wrap">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/brand/demo-jacket.jpg"
              alt="Vintage chestnut brown Carhartt Detroit jacket laid flat on oak floorboards"
              width={440}
              height={330}
              className="imsg-photo-img"
            />
          </div>
          <div className="imsg-bubble imsg-bubble-user">
            Size L, light fade on the cuffs
          </div>
        </div>

        <div className="imsg-group imsg-group-flock">
          <div className="imsg-bubble imsg-bubble-flock">
            Carhartt Detroit Jacket, size L. Recent sales average $148 — I&apos;d ask $155 with
            a $120 floor. Want me to put it up?
          </div>
        </div>

        <div className="imsg-group imsg-group-user">
          <div className="imsg-bubble imsg-bubble-user">yeah go for it</div>
          <span className="imsg-delivered">Delivered</span>
        </div>

        <div className="imsg-group imsg-group-flock">
          <div className="imsg-bubble imsg-bubble-flock">
            Live on Depop, Poshmark, eBay, Facebook, Mercari &amp; Grailed. I&apos;ll counter
            offers above $120 and pull the rest down when it sells.
          </div>
        </div>
      </div>

      <div className="imsg-bar" aria-hidden="true">
        <span className="imsg-plus">+</span>
        <span className="imsg-input">iMessage</span>
      </div>
    </div>
  );
}
