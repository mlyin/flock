# Flock SMS (Rid.me-style text-to-sell)

Text a photo of an item to your Twilio number -> Flock identifies it, checks eBay sold comps, proposes an ask + floor, queues listings to a VPS Chromium browser node, auto-counters buyer offers above your floor, and texts back live links and offer escalations.

## Architecture

1. **Twilio webhook** (`POST /api/sms/inbound`): verifies `X-Twilio-Signature`, deduplicates by `MessageSid`, replies immediately with TwiML, and runs MMS download + Claude vision + drafting inside Next.js `after()` so Twilio never times out.
2. **House browser node by default** (`FLOCK_HOUSE_USER_ID` + `nodes.is_house = true`): friends text photos with zero account setup. Their items live under the house account tagged with `items.sms_seller_phone` so every publish, buyer offer, and delist alert texts the right person back.
3. **Optional personal node per user**: any seller can text `CONNECT MY ACCOUNTS` to spin up their own isolated Supabase user + Docker Chromium container on the VPS (`ops/nodes/provisioner.py`) and switch back anytime with `USE HOUSE`.
4. **Node work queues**:
   - `/api/ext/jobs` — form filling & auto-publish (`fill_jobs`).
   - `/api/ext/tasks` — non-fill tasks (`node_tasks`): eBay sold-comp lookups (`comps`), Depop/marketplace buyer replies (`reply`), cross-channel delist handoffs (`delist`), and on-demand inbox sync (`sync_inbox`).
5. **Deterministic negotiation**: `lib/negotiate.ts` makes every money decision in code (never the LLM). Auto-counters strictly stay `>= floor` and `<= ask`; floor-clearing offers and unknown buyer questions escalate to the seller over SMS.

## Go-live checklist (once VPS + Supabase are ready)

1. **Restore Supabase** project `kcudagjttmnklnveitgh` in the Supabase dashboard, then apply migrations `0037`–`0039`:
   ```bash
   npm run migrate
   npm run audit:db
   ```
2. **Point DNS**: create `A` record `nodes.sellonflock.com` -> your VPS IPv4 (DNS only / grey cloud).
3. **Bootstrap the VPS node host** (Ubuntu 24.04, 4 vCPU / 8 GB RAM):
   ```bash
   # On the VPS (after hardening SSH + installing Docker per docs/VPS.md):
   FLOCK_NODES_HOST=nodes.sellonflock.com bash ops/nodes/host-setup.sh
   ```
   Copy the `NODE_PROVISION_URL` and `NODE_PROVISION_SECRET` it prints into Vercel and `.env.local`.
4. **Ship the packed extension to the VPS**:
   ```bash
   npm run pack:ext
   rsync -a --delete dist/extension/ root@nodes.sellonflock.com:/srv/flock-nodes/extension/
   ```
5. **Set Vercel env vars** and deploy `main`:
   - `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`
   - `CHANNEL_TOKEN_KEY` (32-byte base64 key)
   - `NODE_PROVISION_URL`, `NODE_PROVISION_SECRET`
   - `FLOCK_HOUSE_USER_ID` (printed by step 6)
   - `FLOCK_DEFAULT_NODE_PROXY` (`host:port`, IP-whitelisted at your static ISP proxy provider)
   - `SMS_ALLOWED_PHONES` (optional comma-separated E.164 list for private testing)
6. **Provision the house node & wire Twilio's SMS webhook**:
   ```bash
   node scripts/bootstrap-house-node.mjs --provision-house --proxy HOST:PORT
   node scripts/bootstrap-house-node.mjs --wire-twilio --number +16466473304
   ```
7. **Sign into house marketplace accounts once**: open `https://nodes.sellonflock.com/n/house/` with the credentials printed in step 6 and log into Depop, Facebook Marketplace, eBay, Mercari, Grailed, Vinted, and Poshmark.
8. **Text a photo** to your Twilio number and reply `YES`!
