# Flock SMS (Rid.me-style text-to-sell — Gemini + Pixel Clicking)

Text a photo of an item to your Twilio number -> Flock identifies it with **Gemini** (`@google/genai`), checks eBay sold comps, proposes an ask + floor, drives a **VPS Chromium browser purely via Gemini Computer Use pixel-clicking** (zero DOM scripts), auto-counters buyer offers above your floor, and texts back live links and offer escalations.

## Architecture

1. **All AI on the Gemini Interactions API (`@google/genai` >= 3.8.0):**
   - Photo vision ID (`lib/inference.ts`): `gemini-3.8-flash` fast pass -> `gemini-4-hydrogen` careful pass if brand/size/condition confidence < 0.7 (`store: false`, `response_format` JSON Schema).
   - Listing copy (`lib/listing.ts`): `gemini-4-hydrogen`.
   - Buyer negotiation phrasing (`lib/negotiate-reply.ts`), note tidying (`lib/notes.ts`), SMS detail extraction & factual Q&A (`lib/sms-server.ts`): `gemini-3.8-flash`.
   - Browser pixel clicking (`ops/nodes/pixel-worker/worker.mjs`): `ai.interactions.create` with `{ type: "computer_use", environment: "browser", enable_prompt_injection_detection: true }`, `previous_interaction_id`, `thinking_level: "low"`, all 20 browser pixel actions (`0..999` grid -> `1440x900`), and `safety_decision` pause-for-human handling.
2. **Zero DOM scripts:** Each VPS Chromium container exposes loopback-only CDP (`127.0.0.1:<cdp_port>`) to its paired `flock-pixel-worker@<slug>` systemd unit. Photos attach natively via Playwright's `filechooser` event when Gemini clicks the marketplace's Upload button. Works across **Depop, Facebook Marketplace, eBay, Poshmark, Mercari, Grailed, Vinted, Vestiaire, StockX**.
3. **Encrypted Marketplace Vault + persistent cloud browser:** Sellers save marketplace logins once at `/vault` (AES-256-GCM encrypted under `CHANNEL_TOKEN_KEY`; secret columns revoked from `authenticated`). The pixel worker blind-fills credentials locally only on the exact marketplace domain (`{{VAULT_USERNAME}}` / `{{VAULT_PASSWORD}}` / `{{VAULT_TOTP}}`) so passwords never enter Gemini prompts or chat, and Caddy `forward_auth` (`/api/nodes/launch` → `/api/nodes/verify`) removes raw browser Basic Auth popups.
4. **House browser node by default + optional personal node per user:** Friends text photos with zero signup (items tagged with `items.sms_seller_phone`). Text `VAULT` to save accounts, `CODE 123456` for 2FA, `CONNECT MY ACCOUNTS` for an isolated personal container, `USE HOUSE` to switch back, `DROP 10%` / `DROP $15` / `LIQUIDATE` for floor-safe markdowns.
5. **Deterministic money math:** `lib/negotiate.ts` decides accept/counter/decline in code (never the LLM). Auto-counters stay strictly `>= floor` and `<= ask`; floor-clearing offers and unknown buyer questions escalate to the seller via SMS.

## Go-live checklist

1. **Restore Supabase** (`https://supabase.com/dashboard/project/kcudagjttmnklnveitgh`), then run:
   ```bash
   npm run migrate
   npm run audit:db
   ```
2. **Provision 1 US Ubuntu 24.04 VPS** (Hetzner US Ashburn or DigitalOcean NYC3, 4 vCPU / 8 GB RAM) and point `nodes.sellonflock.com` (`A` record, DNS-only) to its IPv4.
3. **Bootstrap or upgrade the VPS node host** (installs Docker, Caddy with `forward_auth`, Node 22, `provisioner.py`, and `pixel-worker`):
   ```bash
   FLOCK_NODES_HOST=nodes.sellonflock.com bash ops/nodes/host-setup.sh
   # For existing nodes already on the box, upgrade Caddy routes to signed-ticket forward_auth:
   bash ops/nodes/upgrade-caddy-routes.sh
   ```
   Add `GEMINI_API_KEY=...` to `/etc/flock-nodes.env` on the VPS so every `flock-pixel-worker@<slug>` service can call Gemini Computer Use.
4. **Set Vercel env vars** and deploy `main`:
   - `GEMINI_API_KEY` (plus optional `GEMINI_FAST_MODEL`, `GEMINI_CAREFUL_MODEL`, `GEMINI_COMPUTER_USE_MODEL`, `GEMINI_COMPUTER_USE_THINKING`)
   - `FLOCK_PIXEL_MODE=on`
   - **Sendblue iMessage (blue bubbles — recommended):** `SENDBLUE_API_KEY_ID`, `SENDBLUE_API_SECRET_KEY`, `SENDBLUE_FROM_NUMBER`, optional `SENDBLUE_WEBHOOK_SECRET` (point Sendblue receive webhook to `https://www.sellonflock.com/api/sms/sendblue`)
   - **Twilio SMS/MMS fallback:** `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`
   - `CHANNEL_TOKEN_KEY` (32-byte base64 — encrypts Marketplace Vault credentials & node passwords)
   - `NODE_PROVISION_URL`, `NODE_PROVISION_SECRET` (also signs `/api/nodes/launch` tickets unless `NODE_TICKET_SECRET` is set)
   - `FLOCK_HOUSE_USER_ID`, `FLOCK_DEFAULT_NODE_PROXY` (`host:port`, IP-whitelisted), `SMS_ALLOWED_PHONES`
5. **Provision the house node & wire Twilio's SMS/MMS webhook**:
   ```bash
   node scripts/bootstrap-house-node.mjs --provision-house --proxy HOST:PORT
   node scripts/bootstrap-house-node.mjs --wire-twilio --number +16466473304
   ```
6. **Connect marketplace accounts once**: open `https://www.sellonflock.com/vault` (or text `VAULT`) to save Depop, Poshmark, eBay, Facebook Marketplace, Mercari, Grailed, and Vinted logins — Flock blind-fills them once in your cloud browser and keeps the sessions alive.
7. **Text a photo** to Flock on iMessage and reply `YES`.
