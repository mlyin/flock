/**
 * $0 Cloudflare Email Routing Worker for Flock managed marketplace aliases
 * (`*@mail.sellonflock.com`).
 *
 * Setup (Cloudflare Dashboard -> sellonflock.com -> Email -> Email Routing):
 *   1. Enable Email Routing on `mail.sellonflock.com` (free on Cloudflare).
 *   2. Create an Email Worker with this script and bind secret `INBOUND_EMAIL_SECRET`
 *      matching your Vercel `INBOUND_EMAIL_SECRET` env var.
 *   3. Route catch-all `*@mail.sellonflock.com` to this Worker.
 *
 * What it does on every inbound marketplace email:
 *   - Extracts `to`, `from`, `subject`, and plain text body.
 *   - POSTs to `https://www.sellonflock.com/api/inbound/email` so Flock logs it
 *     in the seller's per-platform inbox, auto-extracts 2FA/signup verification
 *     codes, and fires instant sale/offer alerts.
 *   - If Flock returns `{ forwardTo }`, forwards the original email cleanly to
 *     the seller's personal inbox (verified destination address in Cloudflare).
 */
export default {
  async email(message, env) {
    const rawText = await new Response(message.raw).text();
    const subject = message.headers.get("subject") || "(no subject)";
    const endpoint = env.FLOCK_INBOUND_URL || "https://www.sellonflock.com/api/inbound/email";

    let forwardTo = null;
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${env.INBOUND_EMAIL_SECRET}`,
        },
        body: JSON.stringify({
          to: message.to,
          from: message.from,
          subject,
          text: rawText.slice(0, 24000),
        }),
      });
      if (res.ok) {
        const data = await res.json();
        if (typeof data.forwardTo === "string" && data.forwardTo.includes("@")) {
          forwardTo = data.forwardTo;
        }
      }
    } catch (err) {
      console.error("[flock-email-worker] webhook error:", err);
    }

    if (forwardTo) {
      try {
        await message.forward(forwardTo);
      } catch (err) {
        // Forwarding requires a verified destination address in Cloudflare Email Routing;
        // never fail the inbound webhook delivery if forwarding isn't verified yet.
        console.warn("[flock-email-worker] forward skipped:", err);
      }
    }
  },
};
