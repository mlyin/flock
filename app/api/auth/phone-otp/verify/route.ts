import { NextResponse, type NextRequest } from "next/server";
import { verifyPhoneAuthCodeHash } from "@/lib/phone-auth";
import { supabaseAdmin, supabaseServer } from "@/lib/supabase/server";
import { normalizePhone } from "@/lib/twilio";
import { nodeTicketSigningSecret } from "@/lib/vault-server";

export const dynamic = "force-dynamic";

const MAX_ATTEMPTS = 5;

export async function POST(request: NextRequest) {
  const secret = nodeTicketSigningSecret();
  if (!secret) {
    return NextResponse.json(
      { ok: false, error: "SMS sign-in is not configured on this server." },
      { status: 503 }
    );
  }

  const body = (await request.json().catch(() => ({}))) as {
    phone?: string;
    code?: string;
    next?: string;
  };

  const phone = normalizePhone(body.phone ?? "");
  const code = (body.code ?? "").replace(/\D/g, "");
  const rawNext = typeof body.next === "string" ? body.next : "/";
  const safeNext = rawNext.startsWith("/") && !rawNext.startsWith("//") ? rawNext : "/";

  if (!phone) {
    return NextResponse.json({ ok: false, error: "Enter a valid phone number." }, { status: 400 });
  }
  if (code.length !== 6) {
    return NextResponse.json({ ok: false, error: "Enter the 6-digit code we texted you." }, { status: 400 });
  }

  const admin = supabaseAdmin();
  const nowIso = new Date().toISOString();

  const { data: row } = await admin
    .from("phone_auth_codes")
    .select("id, user_id, code_hash, attempts, expires_at")
    .eq("phone", phone)
    .is("consumed_at", null)
    .gt("expires_at", nowIso)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!row) {
    return NextResponse.json(
      { ok: false, error: "That code expired or wasn't found. Request a new 6-digit code." },
      { status: 401 }
    );
  }

  if ((row.attempts ?? 0) >= MAX_ATTEMPTS) {
    await admin
      .from("phone_auth_codes")
      .update({ consumed_at: nowIso })
      .eq("id", row.id);
    return NextResponse.json(
      { ok: false, error: "Too many wrong attempts. Request a fresh 6-digit code." },
      { status: 429 }
    );
  }

  const matches = verifyPhoneAuthCodeHash(phone, code, row.code_hash as string, secret);
  if (!matches) {
    await admin
      .from("phone_auth_codes")
      .update({ attempts: (row.attempts ?? 0) + 1 })
      .eq("id", row.id);
    return NextResponse.json(
      { ok: false, error: "Incorrect code — double-check your latest message and try again." },
      { status: 401 }
    );
  }

  // Mark consumed before minting session so a code can never be replayed.
  await admin
    .from("phone_auth_codes")
    .update({ consumed_at: nowIso })
    .eq("id", row.id);

  const { data: userRes, error: userErr } = await admin.auth.admin.getUserById(row.user_id as string);
  const email = userRes?.user?.email;
  if (userErr || !email) {
    return NextResponse.json(
      { ok: false, error: "Could not load your Flock account." },
      { status: 500 }
    );
  }

  const { data: linkData, error: linkErr } = await admin.auth.admin.generateLink({
    type: "magiclink",
    email,
  });
  const tokenHash = linkData?.properties?.hashed_token;
  if (linkErr || !tokenHash) {
    return NextResponse.json(
      { ok: false, error: linkErr?.message ?? "Could not start your session." },
      { status: 500 }
    );
  }

  const supabase = await supabaseServer();
  const { error: verifyErr } = await supabase.auth.verifyOtp({
    token_hash: tokenHash,
    type: "magiclink",
  });
  if (verifyErr) {
    return NextResponse.json({ ok: false, error: verifyErr.message }, { status: 401 });
  }

  return NextResponse.json(
    { ok: true, redirectTo: safeNext },
    { headers: { "cache-control": "no-store" } }
  );
}
