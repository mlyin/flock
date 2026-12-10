# Flock vs. SellRaze — Competitive Parity Matrix & Polish Roadmap

> **Last updated:** 2026-12-10 · Supersedes prior point-in-time notes in `docs/SELLRAZE.md` (Aug 2026) and incorporates Flock's cloud Pixel Worker (`ops/nodes/pixel-worker/worker.mjs`), Marketplace Vault (`/vault`), Conversational iMessage Agent (`lib/sms-agent.ts`), and the three active parity tracks: **Managed Identities (`/identity`)**, **Listing Autopilot (`/autopilot`)**, and **Photo-to-Everywhere Studio (`/add`)**.

---

## 1. Executive Summary

**SellRaze** (YC F25; iOS & Android v5.2x–v5.3x, macOS/Windows companion app, Chrome extension) wins casual and mobile-first resellers on **speed-to-first-listing**: open phone camera → snap photo or barcode → AI fills title/description/price → toggle marketplaces → publish, plus fast cross-channel **auto-delist on sale** (recently tightened in Fall 2026 with a 7-day "Pending" window for unshipped Depop/Facebook orders and improved Vinted/eBay/legacy-FB sale scans). Its weak spots are structural and persistent:
1. **Monthly new-listing metering** (25 / 125 / 250 new listings/mo across Premium $3.75/mo annual, Pro $20/mo, Elite $30/mo) that actively punishes relisting and miscounts drafts.
2. **Brittle account connections & silent side effects** — frequent Facebook/Mercari re-auth loops, eBay Inventory API silently rewriting seller Business Policies account-wide, and opaque disconnects requiring support email.
3. **Retail-polluted comps & confident AI guesses** — pricing pulls retail sites (Amazon/Walmart) rather than secondhand sold comps, and the AI guesses sizes/brands/flaws instead of flagging uncertainty.
4. **Thin lifecycle automation** — SellRaze is primarily a *creation + auto-delist* tool; true Poshmark closet sharing, floor-safe Offers to Likers (OTL), smart per-platform bumping/relisting, and deterministic net-margin negotiation ("AI-haggling" remains listed as *Coming Soon* on App Store) are weak or absent.

**Flock's position once the 3 active tracks land:** Flock reaches **full parity on SellRaze's core hooks** (1-click snap-to-everywhere `/add` studio, zero-install conversational iMessage selling, background removal, 10-marketplace visual pixel execution, auto-delist) while **leapfrogging SellRaze** in five high-value areas SellRaze cannot easily copy:
- **Managed Seller Identities & Assisted Account Creation (`/identity`)** — dedicated per-marketplace alias emails (`handle.channel@mail.sellonflock.com`), automatic 2FA code capture, instant email-triggered sale alerts, and CAPTCHA-compliant 1-click account creation.
- **Floor-Safe Listing Autopilot (`/autopilot`)** — auto-refresh/relist, closet sharing & bumping, Offers to Likers, scheduled markdowns, and deterministic negotiation that **never breaches a seller's floor**.
- **Verified Fee Inversion (`lib/fees.ts`)** — exact dated fee schedules across 10 fashion/resale channels with `askForNet()` / `askPlan()` ("tell Flock what you want to net; it prices each platform backwards").
- **Real eBay Sold Comps (`lib/comps.ts`)** — median + quartiles + 1.5× IQR outlier trimming (`MIN_COMPS = 8`) instead of retail MSRP scrapes.
- **Unmetered AI & Concurrent-Listing Plans (`lib/plan.ts`)** — Lamb (5 live free forever), Hogget ($12/mo, 400 live), Mutton ($29/mo, unlimited live); one garment counts once across all 10 marketplaces, and relisting costs zero credits.

---

## 2. Side-by-Side Feature Parity Matrix

Status legend:
- **Ahead** — Flock measurably beats SellRaze (shipped or landing in current tracks).
- **Parity** — Equivalent seller capability (shipped or landing in current tracks).
- **In Flight** — Actively being built across the 3 parallel tracks (`/identity`, `/autopilot`, `/add` + `worker.mjs`).
- **Gap** — SellRaze has a real advantage Flock has not closed yet.
- **Intentional Diff** — Deliberate strategic choice not to copy SellRaze.

### 2.1 Photo-to-Listing AI Flow

| Capability | SellRaze (2025–2026) | Flock (Current + Active Tracks) | Verdict |
|---|---|---|---|
| **Mobile photo capture** | Native iOS/Android camera app (`4.8★` / `4.7★`); bulk card scanner with smooth camera switching (v5.3x). | **In Flight (`/add`):** Mobile camera capture (`capture="environment"`) + HEIC server normalization (`lib/heic.ts`) + **zero-install iMessage photo texting** (`lib/sms-agent.ts` + Sendblue blue bubbles). Native `mobile/` Expo shell remains unbuilt. | **Parity (web + iMessage) / Gap (native app store distribution)** |
| **Multi-photo single-item flow** | Snap/pick multiple photos of 1 item → immediate AI draft → toggle channels → publish. | **In Flight (`/add`):** Default **Quick Single-Garment Mode** (1–8 photos → live thumbnails → 1-click *"Categorize & list everywhere"* calling `analyzePhotos` + `categorizeAndListItems`), plus *"Identify & review first"* and *"Group photos manually"*. | **Parity** |
| **Multi-item batch / grouping** | Pro/Elite bulk listing creation; users report lagging/crashes on large batches. | `InboxClient.tsx` manual grouping (*"Group & list everywhere"*) + `BulkBar.tsx` 1-click **Merge, Categorize & List Everywhere** (`mergeAndListItems`) + `categorizeAndListItems`. | **Parity** |
| **AI background removal & photo cleanup** | Built-in AI background removal & lighting polish (gated to **Pro $20/mo+**). | Server-side `rembg` (ISNet, Apache-2.0) in `lib/studio-server.ts` (`cleanPhotoBackgrounds`) with persistent *"White background"* toggle in `Uploader.tsx`, **unmetered on all plans** (requires `BG_REMOVAL_URL` env configured on VPS). | **Ahead (pricing/unmetered) — verify VPS `BG_REMOVAL_URL` is live** |
| **Item specifics & tag reading** | Auto-fills title, description, brand, category, size, condition; known to hallucinate gender/size and misread lens smudges as flaws. | Two-tier Gemini vision (`lib/inference.ts`: fast pass → full-res careful pass when `brand`/`size`/`condition` confidence `< 0.7`), extracts **all printed size systems** (`intl`/`us`/`uk`/`eu`/`jp`/`numeric`), `style_code`, `fit`, `department`, normalized `color_primary`/`material_primary`, `flaws[]`, and explicit `questions[]` instead of guessing. | **Ahead** |
| **Per-channel tailored copy** | Single AI SEO title/description pushed across platforms (formatting often breaks across sites). | Per-channel voice copy (`lib/listing.ts` + `app/actions.ts`): dedicated AI copy across eBay, Depop, Vinted, Grailed, **Poshmark, Facebook Marketplace, and Mercari** (plus Vestiaire & basic fallback for all 9 listable channels). | **Ahead** |
| **Pricing & sold comps** | Auto-populates suggested price on scan, but frequently pulls **retail MSRP** (Amazon/Walmart/Nike) rather than resale sold comps. | Real eBay completed sales (`lib/comps.ts`: median, p25/p75, 1.5× IQR fence, `MIN_COMPS = 8`), plus `worker.mjs` visual `comps` task & `CompsCard.tsx`. *Gap: still manual per-item trigger rather than auto-fetched during intake.* | **Ahead on quality / Gap on automatic intake trigger** |
| **Barcode / UPC / ASIN scanning** | Built-in barcode/UPC scan + keyword lookup for retail arbitrage & general goods. | Not built; uses printed inner-tag `style_code` (`lib/inference.ts`) + StockX catalog search (`stockxSearchUrl`). | **Intentional Diff** (secondhand apparel rarely has retail barcodes) |

### 2.2 Marketplaces Supported

| Marketplace | SellRaze Status (2025–2026) | Flock Status (Code-Verified) | Notes / Action |
|---|---|---|---|
| **eBay** | Working (official Inventory API via OAuth; **overwrites seller Business Policies** & locks Seller Hub edits). | `worker.mjs` (`SELL_URL.ebay`) + `fill-ebay.js` + verified fees (`lib/fees.ts`) + sold comps (`lib/comps.ts`). | **Parity** via Pixel Worker; re-applying for official API remains a clean upside. |
| **Poshmark** | Working in app (added after 2024; confirmed in Aug 2026 reviews). | `worker.mjs` (`SELL_URL.poshmark`) + dedicated AI copy (`lib/listing.ts`) + unlocked in `FILLABLE` (`lib/fees.ts`) + verified fees + Vault + **In Flight:** Autopilot share/OTL/refresh. | **Parity → Ahead (Autopilot)** |
| **Depop** | Working (v5.3x patched price-update false errors & added 7d pending sale state). | Live-proven DOM filler + `worker.mjs` + verified 0% US fee + inbox reader + closet importer + Autopilot OTL/relist. | **Ahead** |
| **Mercari** | Working (some login/phone verification loops reported in reviews). | `worker.mjs` (`SELL_URL.mercari`) + dedicated AI copy + DOM fill-only (reCAPTCHA-safe) + verified 10% fee + Autopilot promote/OTL. | **Parity** |
| **Facebook Marketplace** | Working (v5.3x improved legacy sale scans & 7d pending state; historically worst-reviewed integration due to re-auth loops). | Live-verified DOM filler + `worker.mjs` (`SELL_URL.facebook`) + dedicated AI copy + verified 10% shipped / 0% local fee + persistent Selkies browser session. | **Parity / Ahead on session persistence** |
| **Vinted** | Working (v5.2x–v5.3x fixed shipping steps, bulk upload, and Vinted-triggered auto-delist). | DOM filler + `worker.mjs` (`SELL_URL.vinted`) + verified 0% seller fee. | **Parity** |
| **Grailed** | Marketing mention only; no confirmed working crosslist/fee model. | DOM filler + `worker.mjs` (`SELL_URL.grailed`) + verified tiered 6%/9% fee + Autopilot 7d bump & 10% drop. | **Ahead** |
| **Vestiaire Collective** | Not supported. | `worker.mjs` (`SELL_URL.vestiaire`) + unlocked in `FILLABLE` (`lib/fees.ts`) + verified 12% ($10–$2,000) + 3% fee. | **Ahead** |
| **StockX** | Not supported (markets GOAT instead). | `worker.mjs` (`SELL_URL.stockx`) + unlocked in `FILLABLE` (`lib/fees.ts`) + style-code search + verified Level 1 fees ($5 US ship). *Polish: add `PUBLISHED_RE.stockx` if needed.* | **Ahead** |
| **The RealReal** | Not supported. | Consignment custody DB trigger (`0034_custody_guard.sql`, `lib/custody.ts`), 7-band clothing payout projection, packing-list filler + `worker.mjs`. | **Ahead** (unique moat) |
| **Amazon / GOAT / Whatnot / Shopify** | Advertised on site/FAQ (Whatnot confirmed by some sellers; Amazon/GOAT/Shopify mostly general-goods / sneaker / storefront). | Not built. | **Intentional Diff** (Flock = fashion/resale depth; GOAT is the only future candidate for sneaker closets) |

### 2.3 1-Click Crosslisting & Bulk Actions

| Capability | SellRaze | Flock (Current + Active Tracks) | Verdict |
|---|---|---|---|
| **1-click crosslist from photo** | Photo → review → toggle marketplaces → 1 tap Publish. | **In Flight (`/add`):** Drop/snap 1–8 photos → 1 click *"Categorize & list everywhere"* → Gemini ID + price + copy + cloud browser queue. Also conversational over iMessage (*"yeah send it"*). | **Parity / Ahead (iMessage)** |
| **Bulk multi-item actions** | Bulk creation (Pro/Elite), bulk price edits (resilient to interruption as of v5.3x). Bulk cross-listing of *existing* items reported unavailable even on Elite. | `BulkBar.tsx` + `BulkController.tsx`: 1-click **Merge, Categorize & List Everywhere**, **List Separately Everywhere**, and **Floor-Safe Bulk Price Drops** (`bulkDropPrices`, reports changed/floored/skipped). | **Ahead** |
| **Import existing closet** | Import existing listings/purchases from eBay, Vinted, etc. | `/import` (`ImportClient.tsx`, `lib/reconcile.ts`) imports **Depop** listings with safe confirmable adoption (`adoptExternalListing` / `adoptAllUnmatched`). No eBay/Poshmark/Mercari/Vinted importer yet. | **Gap** (expand `/import` beyond Depop via pixel worker) |
| **Listing defaults / templates** | Saved shipping/return defaults per channel. | `lib/defaults.ts` (`0027_listing_defaults.sql`, `ListingDefaultsForm.tsx`): global preamble/footer + per-channel templates merged into AI & basic drafts. | **Parity** |

### 2.4 Listing Lifecycle & Autopilot

| Capability | SellRaze (2025–2026) | Flock (Current + Active Tracks) | Verdict |
|---|---|---|---|
| **Auto-delist on sale** | Headline feature; v5.3x sped up cross-platform delisting and added a 7-day "Pending" buffer for unshipped FB/Depop orders. | `recordSale` + `delist_tasks` (`0025`) + `sale_candidates` (`0028`, `lib/vanished.ts`) + `worker.mjs` `delist` handler + **In Flight:** `automation_rules.auto_delist_on_sale` (`/autopilot`) + instant email sale-alert detection (`alias_inbox_messages` `event_kind = 'sale'`). | **Parity → Ahead once email sale webhook auto-queues delist** |
| **Auto-relist / refresh stale listings** | Limited; monthly new-listing meter actively penalizes delete-and-relist. | **In Flight (`/autopilot` + `worker.mjs`):** `auto_refresh_enabled` (configurable days), `findStaleListingsForRefresh`, `refresh_listing` worker task, `last_refreshed_at` tracking, zero listing credits consumed. | **Ahead** |
| **Poshmark / Depop / Grailed closet sharing & bumping** | Not a core native strength (sellers pair SellRaze with PosherVA/Nifty for sharing loops). | **In Flight (`/autopilot` + `worker.mjs`):** `auto_share_enabled` (configurable hour cadence) + 1-click *"Bump & share closet"* (`share_closet` task across `poshmark`, `depop`, `grailed`, `mercari`). | **Ahead** |
| **Offers to Likers / Watchers (OTL)** | Basic/partial; no verified floor-safe multi-channel OTL scheduler. | **In Flight (`/autopilot` + `worker.mjs`):** `auto_offer_likers_enabled`, `computeOfferToLikersPrice` (strictly clamped to `floor_price`), optional `shippingDiscount`, `send_offers` worker task across `poshmark`, `depop`, `mercari`, `ebay`, `grailed`. | **Ahead** |
| **Scheduled automatic price drops** | Manual bulk price updates; no verified floor-protected scheduled markdown engine. | **In Flight (`/autopilot` + cron):** `auto_price_drop_enabled` (% drop every N days, floor-clamped via `computeScheduledMarkdown`), plus on-demand `bulkDropPrices` and iMessage *"drop everything 10%"* (`reprice_items`). | **Ahead** |
| **Buyer messaging & AI negotiation** | Unified message hub + "AI-haggling, anti-spam, auto-responses" still marked *Coming Soon* on App Store. | Deterministic net-margin offer engine (`lib/offers.ts`, `lib/negotiate.ts` — model has zero vote on money), AI reply phrasing (`lib/negotiate-reply.ts`), 7-channel pixel `reply` task (`worker.mjs`), iMessage buyer response flow (`respond_to_buyer`), **In Flight:** `auto_negotiate_enabled` + `auto_accept_pct_of_ask` in `/autopilot`. *Gap: inbound message reading is still Depop-only until `sync_inbox` + `alias_inbox_messages` bridge all channels.* | **Ahead on math & negotiation / Gap on non-Depop inbound thread reading** |

### 2.5 Onboarding, Account Connection & Identity UX

| Capability | SellRaze | Flock (Current + Active Tracks) | Verdict |
|---|---|---|---|
| **Connecting existing accounts** | In-app webview login (`Profile > Integrations`) + OAuth (eBay) + Chrome extension cookies. High complaint volume on FB/Mercari login loops & re-auth friction. | `OnboardingPicker.tsx` → `/vault` (`VaultPanel.tsx`): **1-time Google/Apple SSO** directly in persistent cloud Chrome (zero passwords stored) OR **AES-256-GCM Encrypted Vault** with domain-locked blind-fill (`VAULT_ALLOWED_HOSTS`) + TOTP + iMessage 2FA resume. | **Ahead** |
| **Dedicated per-marketplace alias emails** | None. | **In Flight (`/identity`):** 1-click provision `<handle>.<channel>@mail.sellonflock.com` for all 10 marketplaces on $0 Cloudflare Email Routing, independent forwarding & auto-code toggles, per-channel inbox tabs (`alias_inbox_messages`). | **Ahead (category-first)** |
| **Auto 2FA code capture** | None (manual re-auth). | **In Flight (`/identity`):** `app/api/inbound/email/route.ts` parses 4–8 digit verification codes, auto-queues `sign_in` resume task, and texts seller via SMS. | **Ahead (category-first)** |
| **1-click assisted account creation** | None (sellers must manually register on every marketplace first). | **In Flight (`/identity` + `worker.mjs`):** `startAssistedAccountCreation(channel)` provisions alias + strong random 20-char encrypted Vault password, opens signup in cloud Chrome, fills legitimate seller fields, and **pauses cleanly** for CAPTCHA/phone OTP/payout verification. | **Ahead (category-first)** |
| **Clean disconnect & policy safety** | Disconnecting can require emailing support; eBay Business Policies stay mutated after uninstall. | 1-click Vault credential removal with confirmation; never rewrites seller eBay policies; Chromium managed policy disables browser password saving (`docs/SELLRAZE-MECHANISM.md`). | **Ahead** |

### 2.6 Analytics, Profit Math, Inventory & Pricing

| Capability | SellRaze | Flock (Current + Active Tracks) | Verdict |
|---|---|---|---|
| **Net profit & fee math** | Opaque "Potential earnings" card; zero verified per-channel fee transparency. | `lib/fees.ts`: 10 verified, dated, source-linked schedules + `projectedNet()` + piecewise-exact `askForNet()` / `askPlan()` inversion (`/fees`, `AskPlanner.tsx`). | **Ahead** |
| **Inventory & shelf-age analytics** | Dashboard showing gross inventory value, active counts, imported purchases. | `ClosetAnalytics.tsx`: Fresh (0–14d) / Active (15–44d) / Stale (45d+) shelf-age bar + realized per-channel net & actual take rate + `CommandPalette` (⌘K) + `/api/export` formula-safe UTF-8 CSV. | **Ahead** |
| **SKU & physical custody** | Basic inventory list (reviewers complain *"literally no way to manage inventory"*). | Editable SKU (`0017`), cost basis / ask / floor triad, exclusive consignment custody (`0034`), price-drift detector (`lib/drift.ts`), `.ics` dispatch deadline calendar (`lib/calendar.ts`, verified ship windows for 6 channels). | **Ahead** |
| **Shipping labels & home pickup** | Discounted labels (Pro+) + free door pickup advertised (Premium+). *Refuted in reviews: 0/421 praised pickup; multiple reports of broken $10.50 default shipping & stale Depop label addresses.* | Package-size field + ship-from address book + forwarding marketplace-issued labels; own-label custody intentionally deferred (`docs/FEATURES.md` L2). | **Intentional Diff** |
| **Pricing & monetization** | Free trial only → Premium $3.75/mo (25 new/mo, annual) → Pro $20/mo (125 new/mo, bulk + AI photo) → Elite $30/mo (250 new/mo). | **Lamb $0** (5 live forever, no card) → **Hogget $12/mo** (400 live) → **Mutton $29/mo** (unlimited live). Unmetered AI, unmetered relists, 1 garment counts once across all channels. | **Ahead** |

---

## 3. High-Impact Polish Items by Active Track

These are specific, verified product & platform details that each active track can incorporate right now for maximum real-world conversion and reliability.

### 3.1 For `@worker-ux-dev` (`ops/nodes/pixel-worker/worker.mjs` & `/add` Photo Studio)

1. **Encode real 2026 per-channel rules into `worker.mjs` prompts (avoid wasted steps & flags):**
   - **`refresh_listing`:**
     - **Depop:** Simple *Edit → Save* was **deprecated by Depop** and no longer bumps search timestamps (and repetitive mass edit-saves risk account flags). Instruct Gemini for Depop to prefer **Copy/Relist** (or only edit+save if explicitly requested for a minor tweak) and warn if the item is < 14 days old.
     - **Poshmark:** Poshmark's official *Copy Listing → Replace Original* only resets the **"Just In"** timestamp when the listing is **≥ 60 days old** (while preserving likers!). Under 60 days, Poshmark's visibility lever is **Share to Followers**, not Copy. Mention this directly in the Poshmark `refresh_listing` prompt.
     - **Grailed:** Free **Bump** is strictly gated to **once every 7 days** for the first 30 days; past 30 days, Grailed requires a **≥ 10% price drop** (do NOT drop price inside `refresh_listing` without an explicit floor-safe price from the payload — return `DONE: bump on cooldown / >30d requires price drop` instead!).
   - **`send_offers`:**
     - **Poshmark:** Shipping discount became **optional** in 2025/2026! Explicitly instruct Gemini: *"If `shippingDiscount` is false, select NO shipping discount so seller margin is protected; if true, select the lowest discounted shipping tier."*
     - **Depop:** Depop offers last **14 days** and **cannot be cancelled or edited once sent** — enforce exact `offerPrice` strictly before clicking Send.
     - **Mercari / eBay / Poshmark:** Minimum discount thresholds are enforced by the platforms (**Poshmark ≥ 10%**, **Mercari OTL ≥ 10%** / **Promote ≥ 5%**, **eBay Send Offer ≥ 5%** under $200 or ≥ 3% for $200–$1,000). If the UI rejects the offer as too close to list price, stop cleanly with `BLOCKED: platform minimum discount not met at floor-safe price`.
   - **`PUBLISHED_RE` completeness:** Add `stockx` confirmation pattern (if applicable) alongside the existing 8 channels.
2. **SellRaze-beating UX touches for `/add` Photo-to-Everywhere Studio:**
   - **Shot-checklist pills** above the dropzone (*Front · Back · Brand/Size tag · Flaws*) that softly check off or guide the seller — directly prevents SellRaze's #1 complaint (AI misreading gender/size or missing flaws from a single blurry shot) without adding any friction.
   - **Cover photo badge & reorder/remove** on live thumbnails (showing `Cover` on photo #1 so the seller knows which shot leads on Depop/Poshmark/eBay).
   - **Inline White Studio Background toggle** preserved right inside Quick Single-Garment Mode (using existing `cleanPhotoBackgrounds` + `localStorage("flock:studio")`).
   - **Multi-stage live status indicator** during the 1-click *"Categorize & list everywhere"* flow (`Uploading → Reading brand & size → Drafting 9 channels → Queuing cloud browser`) followed by an inline **result card** displaying the identified title, brand, size, suggested ask/floor, queued platform count, and 1-click **"Open item"** + **"List another"** buttons (matching SellRaze's dopamine-hit confirmation without leaving `/add`).

### 3.2 For `@automation-dev` (`/autopilot`, `lib/automation.ts`, `app/automation-actions.ts`, cron)

1. **Per-channel minimum discount & cooldown awareness in `lib/automation.ts`:**
   - Surface platform minimum rules clearly in `computeOfferToLikersPrice` (or channel metadata helper) and in the `/autopilot` UI:
     - **Poshmark & Mercari OTL:** require **≥ 10%** off (so if user sets `offer_discount_pct = 5`, warn or clamp per-channel — and never drop below `floorPrice`; if 10% off would breach `floorPrice`, **skip** cleanly with reason `"10% Poshmark minimum would breach floor"`).
     - **eBay Send Offer:** requires **≥ 5%** off under $200 (≥ 3% at $200–$1,000).
     - **Depop OTL:** offers stay active **14 days** and are non-cancellable — enforce a cooldown check against `listings.last_offer_sent_at` (e.g. skip Depop listings offered within the last 14 days, and skip Poshmark/Mercari/eBay listings offered within the last 24 hours) so the cron never spams duplicate offers!
2. **Smart Refresh age guidance:**
   - In `/autopilot` UI for *Auto-Refresh & Relist*, note the real platform thresholds (e.g., *"Poshmark resets 'Just In' at 60d+; Grailed free-bumps every 7d for the first 30d; Depop stale items relist cleanly"*), preventing sellers from setting a 1-day refresh loop that trips marketplace spam detectors.
3. **Auto-Delist reliability safeguard (SellRaze v5.3x lesson):**
   - SellRaze's biggest category risk (and v5.3x focus) is missed or premature delists causing double-sales or account strikes. Next to the `auto_delist_on_sale` toggle, clearly state Flock's safety guarantee: **instant cross-channel delist on confirmed sale + SMS/alert fallback if any sibling channel needs manual confirmation**.

### 3.3 For `@identity-dev` (`/identity`, `lib/identity.ts`, `app/api/inbound/email/route.ts`)

1. **Broaden `parseMarketplaceEmail()` patterns so inbound aliases double as universal Sale & Offer triggers:**
   - Every major marketplace emails instantly on **verification codes**, **sales**, **offers**, and **buyer messages**. Ensure `parseMarketplaceEmail` reliably classifies real subject/body patterns across all 10 platforms:
     - **Sales (`sale`):** *"You made a sale"* (Poshmark), *"You sold"* / *"Sold your item"* (Depop, Mercari, Vinted), *"Your item sold"* / *"Order confirmed"* (eBay), *"Congratulations! Your item sold"* (Grailed), *"New order"* / *"You have a new Marketplace order"* (Facebook), *"Sale confirmed"* (StockX/Vestiaire).
     - **Offers (`offer`):** *"sent you an offer"*, *"made an offer"*, *"New offer"*, *"Counteroffer"*, *"Best Offer"* — extracting the dollar offer amount when present.
     - **Verification (`verification`):** 4–8 digit numeric codes across `"verification code"`, `"security code"`, `"one-time"`, `"passcode"`, `"confirm your email"`, `"sign-in code"` (while avoiding false positives on ZIP codes, years like `2026`, or order IDs!).
2. **Turn SellRaze's trust deficit into `/identity`'s trust centerpiece:**
   - Include a 1-click **Copy handle** button alongside **Copy alias email** in the per-marketplace card (Poshmark, Depop, and Grailed signups require a handle separately).
   - Add a calm compliance callout beside **"Create account for me ✨"**: *"Pre-fills your name, handle, dedicated email, and Vault password in your cloud browser — and pauses cleanly for any CAPTCHA, SMS check, or payout step."*
   - Highlight unread verification codes with a prominent **Copy code** chip right inside the inbox feed so even if auto-resume needs a hand, the seller never hunts through Gmail.

### 3.4 For `@coordinator` (Cross-Track Integration & High-Leverage Fixes)

1. **FIXED — Unlock Poshmark, Vestiaire & StockX in `FILLABLE` + dedicated Poshmark/Facebook/Mercari AI copy:**
   - Resolved immediately in `lib/fees.ts` (`FILLABLE` now includes Poshmark, Vestiaire, and StockX for `queueFills()`) and in `lib/listing.ts` + `app/actions.ts` (dedicated AI copy for Poshmark, Facebook Marketplace, and Mercari).
2. **Wire the 3 tracks together after merge (massive multiplier):**
   - **Identity → Autopilot (Sub-minute Auto-Delist):** When `app/api/inbound/email/route.ts` detects `event_kind === "sale"` for a user with `automation_rules.auto_delist_on_sale = true`, create a `sale_candidates` row (or trigger `delist` node tasks when matched unambiguously) so sales on *any* of the 10 marketplaces trigger delist within seconds — even with the browser closed.
   - **Identity → Inbox (Universal Offer/Message Trigger):** When `event_kind` is `"offer"` or `"buyer_message"`, queue a `sync_inbox` pixel-worker task for that channel so Flock's unified `/inbox` covers all 10 marketplaces, closing the Depop-only inbox gap.
   - **VPS `BG_REMOVAL_URL` check:** Verify `rembg` (`danielgatis/rembg` with `isnet-general-use`) is running and `BG_REMOVAL_URL` is set in production so `/add`'s *"White background"* toggle works out of the box on day one.
3. **Update public surfaces (`lib/plan.ts`):**
   - Refresh `lib/plan.ts` once the 3 tracks deploy: remove stale `soon: true` flags on Bulk Relist and Cloud Browser, and highlight Managed Alias Identities & Floor-Safe Autopilot.

---

## 4. What Flock Should Keep *NOT* Copying from SellRaze

1. **Monthly new-listing metering** (25/125/250 caps) — punishes healthy relisting habits and causes billing disputes when counters drift. Keep Flock's **concurrent live garment** cap.
2. **Paywalling AI identification or background removal** — SellRaze's mid-2026 scan paywall triggered a wave of 1-star reviews. Keep AI ID and server-side `rembg` unmetered across all tiers.
3. **Mutating marketplace account settings** — never overwrite eBay shipping/business policies without explicit consent.
4. **Shipping label / door-pickup custody** — zero evidence of review demand (`0/421` reviews mentioned pickup), severe breakage reports when addresses/rates misfire, and unnecessary payment custody liability. Forward native marketplace labels until real sellers demand otherwise.
5. **Confident guessing on money-moving fields** — never infer unprinted brands, sizes, or style codes; keep Flock's `questions[]` honesty model and exact-match rule.
6. **Unverifiable "Authenticity Check" marketing** — keep Flock's claims 100% backed by code and verifiable UI.

---

## 5. Prioritized Post-Track Roadmap (Top 6 Remaining High-ROI Unlocks)

*(Completed already: unlocked Poshmark, Vestiaire & StockX in `FILLABLE` and added dedicated Poshmark/Facebook/Mercari AI copy in `lib/listing.ts` + `app/actions.ts`.)*

1. **Email-to-Delist & Email-to-Inbox bridge** (`app/api/inbound/email/route.ts` → `sale_candidates` / `delist` / `sync_inbox`) — delivers instant browser-closed auto-delist and 10-channel inbox triggers with zero polling overhead.
2. **Auto-fetch eBay Sold Comps during intake** (`analyzePhotos` / `categorizeAndListItems` queuing `comps` task or live comp preview) — upgrades 1-click pricing from LLM judgment to verified sold medians automatically.
3. **Verify & deploy `rembg` (`BG_REMOVAL_URL`) on VPS** — activates unmetered studio white backgrounds in `/add` without per-image API costs.
4. **Multi-channel Closet Importer (`/import`)** — extend `ImportClient` beyond Depop to eBay, Poshmark, Mercari, and Vinted via the pixel worker so migrating SellRaze/Vendoo sellers don't re-photograph 200 existing items.
5. **Per-channel Session Health & 1-Tap Re-auth Push Alerts** (`docs/SELLRAZE-MECHANISM.md` §8) — proactive session check on node ticks + SMS/push link to `/api/nodes/launch` before a listing fails.
6. **Native Mobile Camera Companion (Decide & Scope)** — Flock's iMessage agent + `/add` PWA studio cover 90% of mobile capture today; revisit a dedicated iOS camera-to-queue app once organic acquisition demands App Store discovery.
