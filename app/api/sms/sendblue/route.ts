import { after } from "next/server";
import { NextResponse } from "next/server";
import {
  markSendblueRead,
  parseSendbluePayload,
  sendSendblueMessage,
  sendSendblueTypingIndicator,
  verifySendblueSignature,
} from "@/lib/sendblue";
import { prepareInboundSms } from "@/lib/sms-server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Sendblue iMessage (blue bubbles) inbound webhook.
 *
 * Verifies `sb-signing-secret` against `SENDBLUE_WEBHOOK_SECRET` when set,
 * ignores outbound echoes (`is_outbound: true`), fires a native iMessage
 * typing indicator while Gemini works, and delivers replies via Sendblue.
 */
export async function POST(request: Request) {
  const expectedSecret = (process.env.SENDBLUE_WEBHOOK_SECRET ?? "").trim();
  if (expectedSecret) {
    const incoming = request.headers.get("sb-signing-secret");
    if (!verifySendblueSignature(incoming, expectedSecret)) {
      return NextResponse.json({ error: "Invalid Sendblue signing secret." }, { status: 401 });
    }
  }

  const body = await request.json().catch(() => null);
  if (!body) {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const parsed = parseSendbluePayload(body);
  if (!parsed) {
    return NextResponse.json({ error: "Missing sender phone or message_handle." }, { status: 400 });
  }
  if ("ignore" in parsed) {
    return NextResponse.json({ ok: true, ignored: parsed.ignore });
  }

  const { immediateReply, asyncWork } = await prepareInboundSms(parsed);

  // Deliver read receipt, immediate ack (and/or typing indicator), and run
  // Gemini agent / vision work inside Next.js `after()` so Sendblue always
  // receives a fast 200 OK.
  if (immediateReply || asyncWork) {
    after(async () => {
      try {
        await markSendblueRead(parsed.from);
        if (asyncWork) {
          await sendSendblueTypingIndicator(parsed.from, "start", 25_000);
        }
        if (immediateReply) {
          const sent = await sendSendblueMessage(parsed.from, immediateReply);
          if (!sent.ok) {
            console.error("[flock/sendblue] immediate reply failed:", sent.error);
          }
        }
        if (asyncWork) {
          await asyncWork();
        }
      } catch (err) {
        console.error("[flock/sendblue] async work failed:", err);
      } finally {
        if (asyncWork) {
          await sendSendblueTypingIndicator(parsed.from, "stop").catch(() => {});
        }
      }
    });
  }

  return NextResponse.json({ ok: true });
}
