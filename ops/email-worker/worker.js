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
 *   - Parses RFC822 headers + MIME parts (plain text + HTML, decoding
 *     quoted-printable and base64) so SMTP headers never pollute snippets
 *     or hide verification codes/links.
 *   - POSTs `{ to, from, subject, text, html }` to
 *     `https://www.sellonflock.com/api/inbound/email` so Flock logs it
 *     in the seller's per-platform inbox, auto-extracts 2FA/signup verification
 *     codes, and fires instant sale/offer alerts.
 *   - If Flock returns `{ forwardTo }`, forwards the original email cleanly to
 *     the seller's personal inbox (verified destination address in Cloudflare).
 */

function decodeQuotedPrintable(input) {
  const unfolded = input.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < unfolded.length; i++) {
    if (unfolded[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(unfolded.charCodeAt(i) & 0xff);
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes));
}

function decodeBase64Utf8(input) {
  try {
    const cleaned = input.replace(/\s+/g, "");
    const bin = atob(cleaned);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return input;
  }
}

function splitHeadersAndBody(raw) {
  const m = raw.match(/\r?\n\r?\n/);
  if (!m || m.index === undefined) return { headers: "", body: raw };
  return {
    headers: raw.slice(0, m.index),
    body: raw.slice(m.index + m[0].length),
  };
}

function getHeader(headers, name) {
  const unfolded = headers.replace(/\r?\n[ \t]+/g, " ");
  const re = new RegExp(`^${name}\\s*:\\s*(.+)$`, "im");
  const m = unfolded.match(re);
  return m ? m[1].trim() : "";
}

function decodeBody(body, transferEncoding) {
  const enc = (transferEncoding || "").toLowerCase();
  if (enc.includes("quoted-printable")) return decodeQuotedPrintable(body);
  if (enc.includes("base64")) return decodeBase64Utf8(body);
  return body;
}

function extractMimeBodies(raw, depth = 0) {
  if (depth > 5) return { text: "", html: "" };
  const { headers, body } = splitHeadersAndBody(raw);
  const contentType = getHeader(headers, "content-type") || "text/plain";
  const encoding = getHeader(headers, "content-transfer-encoding");
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^\s;]+))/i);

  if (boundaryMatch && /multipart\//i.test(contentType)) {
    const boundary = boundaryMatch[1] || boundaryMatch[2];
    const parts = body.split(`--${boundary}`);
    let text = "";
    let html = "";
    for (const part of parts.slice(1)) {
      if (part.startsWith("--")) break;
      const trimmed = part.replace(/^\r?\n/, "");
      const sub = extractMimeBodies(trimmed, depth + 1);
      if (!text && sub.text) text = sub.text;
      if (!html && sub.html) html = sub.html;
    }
    return { text, html };
  }

  const decoded = decodeBody(body, encoding).trim();
  if (/text\/html/i.test(contentType)) return { text: "", html: decoded };
  if (/text\/plain/i.test(contentType) || !headers) return { text: decoded, html: "" };
  return { text: "", html: "" };
}

export default {
  async email(message, env) {
    const rawEmail = await new Response(message.raw).text();
    const subject = message.headers.get("subject") || "(no subject)";
    const endpoint = env.FLOCK_INBOUND_URL || "https://www.sellonflock.com/api/inbound/email";
    const parsed = extractMimeBodies(rawEmail);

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
          text: (parsed.text || "").slice(0, 24000),
          html: (parsed.html || "").slice(0, 48000),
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
