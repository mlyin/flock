import { NextResponse, type NextRequest } from "next/server";
import {
  generateSixDigitCode,
  hashPhoneAuthCode,
  maskPhoneDisplay,
  resolvePhoneAuthContact,
} from "@/lib/phone-auth";
import { supabaseAdmin } from "@/lib/supabase/server";
import { sendSms } from "@/lib/twilio";
import { nodeTicketSigningSecret } from "@/lib/vault-server";

export const dynamic = "force-dynamic";

const CODE_TTL_MS = 10 * 60 * 1000;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_CODES_PER_WINDOW = 5;

export async function POST(request: NextRequest) {
  const secret = nodeTicketSigningSecret();
  if (!secret) {
    return NextResponse.json(
      { ok: false, error: "SMS sign-in is not configured on this server." },
      { status: 503 }
    );
  }

  const body = (await request.json().catch(() => ({}))) as { phone?: string };
  const resolved = await resolvePhoneAuthContact(body.phone ?? "");
  if (!resolved.ok) {
    return NextResponse.json({ ok: false, error: resolved.error }, { status: resolved.status });
  }

  const { contact } = resolved;
  const admin = supabaseAdmin();
  const windowStart = new Date(Date.now() - RATE_WINDOW_MS).toISOString();

  const { count: recentCount } = await admin
    .from("phone_auth_codes")
    .select("id", { count: "exact", head: true })
    .eq("phone", contact.phone)
    .gte("created_at", windowStart);

  if ((recentCount ?? 0) >= MAX_CODES_PER_WINDOW) {
    return NextResponse.json(
      { ok: false, error: "Too many codes requested. Wait a couple minutes and try again." },
      { status: 429 }
    );
  }

  const code = generateSixDigitCode();
  const codeHash = hashPhoneAuthCode(contact.phone, code, secret);
  const nowIso = new Date().toISOString();
  const expiresIso = new Date(Date.now() + CODE_TTL_MS).toISOString();

  // Invalidate any earlier unconsumed codes for this phone.
  await admin
    .from("phone_auth_codes")
    .update({ consumed_at: nowIso })
    .eq("phone", contact.phone)
    .is("consumed_at", null);

  const { error: insertErr } = await admin.from("phone_auth_codes").insert({
    phone: contact.phone,
    user_id: contact.user_id,
    code_hash: codeHash,
    expires_at: expiresIso,
  });

  if (insertErr) {
    return NextResponse.json(
      { ok: false, error: "Could not issue a sign-in code right now. Please try again." },
      { status: 500 }
    );
  }

  const sent = await sendSms(
    contact.phone,
    `Your Flock sign-in code is ${code}. It expires in 10 minutes.`
  );

  if (!sent.ok) {
    return NextResponse.json(
      { ok: false, error: `Couldn't text your code (${sent.error}). Try email & password instead.` },
      { status: 502 }
    );
  }

  return NextResponse.json(
    { ok: true, maskedPhone: maskPhoneDisplay(contact.phone) },
    { headers: { "cache-control": "no-store" } }
  );
}
