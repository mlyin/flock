import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { supabaseAdmin } from "./supabase/server";
import { normalizePhone } from "./twilio";

/**
 * Server-only 6-digit SMS / iMessage one-time code authentication helpers.
 *
 * Codes are stored strictly as keyed HMAC-SHA256 digests in `phone_auth_codes`
 * (service-role only, RLS enabled, all client grants revoked).
 */

export function generateSixDigitCode(): string {
  return String(randomInt(100_000, 1_000_000));
}

export function hashPhoneAuthCode(phone: string, code: string, secret: string): string {
  return createHmac("sha256", secret).update(`phone-otp:${phone}:${code}`, "utf8").digest("hex");
}

export function verifyPhoneAuthCodeHash(
  phone: string,
  code: string,
  expectedHex: string,
  secret: string
): boolean {
  const actual = hashPhoneAuthCode(phone, code, secret);
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expectedHex, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function maskPhoneDisplay(e164: string): string {
  const digits = e164.replace(/\D/g, "");
  if (digits.length < 4) return e164;
  return `•••-•••-${digits.slice(-4)}`;
}

export type PhoneAuthContact = {
  id: string;
  phone: string;
  user_id: string;
  use_house_node: boolean;
};

/**
 * Resolve the Flock account a phone number is allowed to sign into via web OTP.
 *
 * Mirrors `mintFirstPartyLink`'s safety boundary: personal-account contacts can
 * always sign in, and on the shared house account only the owner phone (or the
 * sole contact when `FLOCK_OWNER_PHONE` is unset) can sign into the house web
 * dashboard & Marketplace Vault.
 */
export async function resolvePhoneAuthContact(
  rawPhone: string
): Promise<
  | { ok: true; contact: PhoneAuthContact }
  | { ok: false; status: number; error: string }
> {
  const phone = normalizePhone(rawPhone);
  if (!phone) {
    return { ok: false, status: 400, error: "Enter a valid 10-digit US phone number." };
  }

  const admin = supabaseAdmin();
  const { data: contact } = await admin
    .from("sms_contacts")
    .select("id, phone, user_id, use_house_node")
    .eq("phone", phone)
    .maybeSingle();

  if (!contact?.user_id) {
    return {
      ok: false,
      status: 404,
      error:
        "We don't have that phone linked yet. Text Flock at (929) 364-9402 once, or sign in with email & password.",
    };
  }

  const houseUserId = (process.env.FLOCK_HOUSE_USER_ID ?? "").trim() || null;
  const isHouseContact = Boolean(
    contact.use_house_node &&
      (houseUserId ? contact.user_id === houseUserId : true)
  );

  if (isHouseContact) {
    const ownerPhone = normalizePhone(process.env.FLOCK_OWNER_PHONE);
    let allowedOwner = Boolean(ownerPhone && ownerPhone === phone);
    if (!ownerPhone) {
      const { count } = await admin
        .from("sms_contacts")
        .select("id", { count: "exact", head: true })
        .eq("user_id", contact.user_id);
      allowedOwner = (count ?? 0) <= 1;
    }
    if (!allowedOwner) {
      return {
        ok: false,
        status: 403,
        error:
          "That number is on a shared account. Ask Flock to set up your own private browser, or sign in with email & password.",
      };
    }
  }

  return {
    ok: true,
    contact: {
      id: contact.id as string,
      phone,
      user_id: contact.user_id as string,
      use_house_node: Boolean(contact.use_house_node),
    },
  };
}
