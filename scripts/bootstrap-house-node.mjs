/**
 * Provision the shared house browser node and/or wire the Twilio SMS webhook.
 *
 * Usage:
 *   node scripts/bootstrap-house-node.mjs --status
 *   node scripts/bootstrap-house-node.mjs --provision-house [--proxy host:port] [--user <uuid>]
 *   node scripts/bootstrap-house-node.mjs --wire-twilio [--number +16466473304]
 *
 * Reads .env.local automatically. Never echoes secrets.
 */

import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const ROOT = path.resolve(import.meta.dirname, "..");

function loadEnv() {
  const file = path.join(ROOT, ".env.local");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#") || !t.includes("=")) continue;
    const i = t.indexOf("=");
    const k = t.slice(0, i).trim();
    const v = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
    if (!(k in process.env)) process.env[k] = v;
  }
}

function argVal(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function generateToken() {
  const raw = randomBytes(18).toString("base64url").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return (raw + randomBytes(9).toString("hex").toUpperCase())
    .slice(0, 24)
    .match(/.{1,6}/g)
    .join("-");
}

loadEnv();

const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || "https://www.sellonflock.com").replace(/\/$/, "");

async function wireTwilio() {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const targetNum = argVal("--number") || process.env.TWILIO_FROM_NUMBER;
  if (!sid || !token || !targetNum) {
    throw new Error("Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER (or --number).");
  }
  const auth = "Basic " + Buffer.from(`${sid}:${token}`).toString("base64");
  const listRes = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(targetNum)}`,
    { headers: { authorization: auth } }
  );
  if (!listRes.ok) throw new Error(`Twilio list failed (${listRes.status})`);
  const { incoming_phone_numbers: nums = [] } = await listRes.json();
  if (nums.length === 0) throw new Error(`Number ${targetNum} not found in Twilio account.`);

  const phoneSid = nums[0].sid;
  const webhookUrl = `${siteUrl}/api/sms/inbound`;
  const form = new URLSearchParams({ SmsUrl: webhookUrl, SmsMethod: "POST" });

  const updRes = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/IncomingPhoneNumbers/${phoneSid}.json`,
    {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    }
  );
  if (!updRes.ok) throw new Error(`Twilio update failed (${updRes.status}): ${await updRes.text()}`);
  const updated = await updRes.json();
  console.log(`Twilio SMS/MMS webhook updated on ${updated.phone_number} -> ${updated.sms_url}`);
  console.log(`Voice webhook untouched: ${updated.voice_url || "(none)"}`);
}

async function provisionHouse() {
  const supaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supaKey = process.env.SUPABASE_SECRET_KEY;
  const provUrl = process.env.NODE_PROVISION_URL;
  const provSecret = process.env.NODE_PROVISION_SECRET;
  const encKeyB64 = process.env.CHANNEL_TOKEN_KEY;
  if (!supaUrl || !supaKey) throw new Error("Supabase env vars missing.");
  if (!provUrl || !provSecret) throw new Error("NODE_PROVISION_URL / NODE_PROVISION_SECRET missing.");
  if (!encKeyB64) throw new Error("CHANNEL_TOKEN_KEY missing.");

  const admin = createClient(supaUrl, supaKey, { auth: { persistSession: false, autoRefreshToken: false } });
  let userId = argVal("--user") || process.env.FLOCK_HOUSE_USER_ID;
  if (!userId) {
    const { data: profiles } = await admin.from("profiles").select("id").limit(2);
    if (profiles?.length === 1) {
      userId = profiles[0].id;
    } else {
      throw new Error("Pass --user <auth.users UUID> or set FLOCK_HOUSE_USER_ID.");
    }
  }

  const proxy = argVal("--proxy") || process.env.FLOCK_DEFAULT_NODE_PROXY || null;
  const slug = "house";
  const token = generateToken();
  const hash = createHash("sha256").update(token).digest("hex");

  const { data: tokenRow, error: tokErr } = await admin
    .from("extension_tokens")
    .insert({ user_id: userId, token_hash: hash, label: "Flock house browser node" })
    .select("id")
    .single();
  if (tokErr || !tokenRow) throw new Error(tokErr?.message || "Token insert failed.");

  const res = await fetch(`${provUrl.replace(/\/$/, "")}/provision`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${provSecret}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      slug,
      tz: "America/New_York",
      proxy,
      token,
      apiBase: siteUrl,
    }),
  });
  if (!res.ok) throw new Error(`Provisioner returned ${res.status}: ${await res.text()}`);
  const prov = await res.json();

  // Encrypt password using the same AES-256-GCM envelope as lib/secrets.ts
  const { createCipheriv } = await import("node:crypto");
  const key = Buffer.from(encKeyB64, "base64");
  if (key.length !== 32) throw new Error("CHANNEL_TOKEN_KEY must decode to 32 bytes.");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(prov.password, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const passwordEnc = `v1:${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;

  const { error: nodeErr } = await admin.from("nodes").upsert(
    {
      user_id: userId,
      host: prov.host,
      slug,
      url: prov.url,
      port: prov.port,
      password_enc: passwordEnc,
      proxy,
      auto_submit: true,
      is_house: true,
      token_id: tokenRow.id,
      status: "ready",
      error: null,
    },
    { onConflict: "user_id" }
  );
  if (nodeErr) throw new Error(`Node DB upsert failed: ${nodeErr.message}`);

  console.log("\nHouse browser node provisioned!");
  console.log(`  FLOCK_HOUSE_USER_ID=${userId}`);
  console.log(`  URL:      ${prov.url}`);
  console.log(`  Username: ${slug}`);
  console.log(`  Password: ${prov.password}`);
  console.log("\nOpen that URL in Chrome and sign into Depop, Facebook Marketplace, eBay, Mercari, Grailed, Vinted, Poshmark once.");
}

async function status() {
  console.log("Site URL:           ", siteUrl);
  console.log("Supabase configured:", Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SECRET_KEY));
  console.log("Twilio configured:  ", Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER));
  console.log("Provisioner ready:  ", Boolean(process.env.NODE_PROVISION_URL && process.env.NODE_PROVISION_SECRET));
  console.log("House user ID set:  ", Boolean(process.env.FLOCK_HOUSE_USER_ID));
}

if (process.argv.includes("--wire-twilio")) {
  await wireTwilio();
} else if (process.argv.includes("--provision-house")) {
  await provisionHouse();
} else {
  await status();
}
