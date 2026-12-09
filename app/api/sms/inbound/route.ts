import { after } from "next/server";
import {
  formEntriesToParams,
  parseTwilioPayload,
  twimlResponse,
  verifyTwilioSignature,
} from "@/lib/twilio";
import { prepareInboundSms } from "@/lib/sms-server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Twilio Messaging (SMS/MMS) webhook.
 *
 * Verifies X-Twilio-Signature against TWILIO_AUTH_TOKEN before touching the
 * database or models. Returns TwiML immediately and runs heavy MMS vision /
 * drafting inside Next.js `after()` so Twilio never hits its 15s timeout.
 */
export async function POST(request: Request) {
  const form = await request.formData().catch(() => null);
  if (!form) return new Response("Invalid form payload.", { status: 400 });

  const params = formEntriesToParams(form.entries());

  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (authToken) {
    // Reconstruct the external URL Twilio signed against (respecting Vercel/Caddy proxy headers).
    const proto = request.headers.get("x-forwarded-proto") ?? "https";
    const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
    const parsed = new URL(request.url);
    const signedUrl = host ? `${proto}://${host}${parsed.pathname}${parsed.search}` : request.url;

    const sig = request.headers.get("x-twilio-signature");
    const ok =
      verifyTwilioSignature(signedUrl, params, sig, authToken) ||
      verifyTwilioSignature(request.url, params, sig, authToken);

    if (!ok) {
      return new Response("Invalid Twilio signature.", { status: 403 });
    }
  }

  const inbound = parseTwilioPayload(params);
  if (!inbound) {
    return new Response("Missing From or MessageSid.", { status: 400 });
  }

  const { immediateReply, asyncWork } = await prepareInboundSms(inbound);

  if (asyncWork) {
    after(async () => {
      try {
        await asyncWork();
      } catch (err) {
        console.error("[flock/sms] async work failed:", err);
      }
    });
  }

  return twimlResponse(immediateReply);
}
