"use client";

import { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  refreshStaleListingsNow,
  runAutopilotCycleNow,
  saveAutomationRules,
  sendOffersToLikersNow,
  shareClosetNow,
  type AutomationRunView,
  type AutopilotStats,
} from "@/app/automation-actions";
import {
  AUTOMATION_KIND_LABEL,
  AUTOMATION_RULE_LIMITS,
  OTL_CHANNELS,
  SHAREABLE_CHANNELS,
  type AutomationRules,
  type AutomationRulesPatch,
  type AutomationRunStatus,
} from "@/lib/automation";
import { CHANNEL_LABEL } from "@/lib/fees";
import ChannelIcon from "./ChannelIcon";

const RUN_STATUS_META: Record<
  AutomationRunStatus,
  { label: string; tone: "ok" | "warn" | "bad" | "muted" }
> = {
  done: { label: "Done", tone: "ok" },
  queued: { label: "Queued", tone: "muted" },
  skipped: { label: "Skipped", tone: "warn" },
  failed: { label: "Failed", tone: "bad" },
};

function formatRelativeTime(iso: string | null, referenceMs: number): string {
  if (!iso) return "Never";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "—";
  const diffSec = Math.max(0, Math.floor((referenceMs - ts) / 1000));
  if (diffSec < 60) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(ts).toISOString().slice(0, 10);
}

function clampInt(raw: string, fallback: number, bounds: { min: number; max: number }): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(bounds.max, Math.max(bounds.min, parsed));
}

function ToggleSwitch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`ap-switch${checked ? " ap-switch-on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="ap-switch-thumb" aria-hidden="true" />
    </button>
  );
}

export default function AutopilotPanel({
  initialRules,
  recentRuns,
  stats,
  hasReadyNode,
  nodeStatus,
  nodeUrl,
  serverNowMs,
}: {
  initialRules: AutomationRules;
  recentRuns: AutomationRunView[];
  stats: AutopilotStats;
  hasReadyNode: boolean;
  nodeStatus: string | null;
  nodeUrl: string | null;
  serverNowMs: number;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [savedRules, setSavedRules] = useState<AutomationRules>(initialRules);
  const [draft, setDraft] = useState<AutomationRules>(initialRules);
  const [numText, setNumText] = useState({
    refreshIntervalDays: String(initialRules.refreshIntervalDays),
    shareCadenceHours: String(initialRules.shareCadenceHours),
    offerDiscountPct: String(initialRules.offerDiscountPct),
    priceDropPct: String(initialRules.priceDropPct),
    priceDropEveryDays: String(initialRules.priceDropEveryDays),
    autoAcceptPctOfAsk: String(initialRules.autoAcceptPctOfAsk),
  });
  const [savingSection, setSavingSection] = useState<string | null>(null);
  const [activeAction, setActiveAction] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);

  useEffect(() => {
    setSavedRules((prev) =>
      prev.lastRunAt === initialRules.lastRunAt ? prev : { ...prev, lastRunAt: initialRules.lastRunAt }
    );
  }, [initialRules.lastRunAt]);

  type NumKey = keyof typeof numText;
  const syncNumText = (rules: AutomationRules) =>
    setNumText({
      refreshIntervalDays: String(rules.refreshIntervalDays),
      shareCadenceHours: String(rules.shareCadenceHours),
      offerDiscountPct: String(rules.offerDiscountPct),
      priceDropPct: String(rules.priceDropPct),
      priceDropEveryDays: String(rules.priceDropEveryDays),
      autoAcceptPctOfAsk: String(rules.autoAcceptPctOfAsk),
    });

  const handleNumChange = (key: NumKey, raw: string) => {
    setNumText((prev) => ({ ...prev, [key]: raw }));
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) {
      const bounds = AUTOMATION_RULE_LIMITS[key];
      if (parsed >= bounds.min && parsed <= bounds.max) {
        setDraft((d) => ({ ...d, [key]: parsed }));
      }
    }
  };

  const handleNumBlur = (key: NumKey) => {
    const clamped = clampInt(numText[key], draft[key], AUTOMATION_RULE_LIMITS[key]);
    setDraft((d) => ({ ...d, [key]: clamped }));
    setNumText((prev) => ({ ...prev, [key]: String(clamped) }));
  };

  const savePatch = (section: string, patch: AutomationRulesPatch, label: string) => {
    setSavingSection(section);
    setBanner(null);
    startTransition(async () => {
      const res = await saveAutomationRules(patch);
      setSavingSection(null);
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      setSavedRules(res.rules);
      setDraft(res.rules);
      syncNumText(res.rules);
      setBanner({ tone: "ok", text: `Saved ${label} settings.` });
      router.refresh();
    });
  };

  const runAction = (key: string, fn: () => Promise<void>) => {
    setActiveAction(key);
    setBanner(null);
    startTransition(async () => {
      try {
        await fn();
      } finally {
        setActiveAction(null);
      }
    });
  };

  const handleRefreshStale = () =>
    runAction("refresh", async () => {
      const res = await refreshStaleListingsNow();
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      setBanner({
        tone: "ok",
        text:
          res.queued > 0
            ? `Queued ${res.queued} stale listing${res.queued === 1 ? "" : "s"} for refresh${res.skipped > 0 ? ` (${res.skipped} already fresh or queued)` : ""}.`
            : "All live listings are fresh within your refresh cadence.",
      });
      router.refresh();
    });

  const handleShareCloset = () =>
    runAction("share", async () => {
      const res = await shareClosetNow();
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      setBanner({
        tone: "ok",
        text:
          res.queued > 0
            ? `Queued closet sharing & bumping on ${res.channels.map((c) => CHANNEL_LABEL[c]).join(", ")}.`
            : res.skipped > 0
              ? "Closet share tasks are already queued for your active marketplaces."
              : "No active Poshmark, Depop, Grailed, or Mercari listings found to share yet.",
      });
      router.refresh();
    });

  const handleSendOffers = () =>
    runAction("offers", async () => {
      const res = await sendOffersToLikersNow({
        discountPct: draft.offerDiscountPct,
        shippingDiscount: draft.offerShippingDiscount,
      });
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      const clampText =
        res.clampedCount > 0
          ? ` (${res.clampedCount} held at floor price)`
          : "";
      setBanner({
        tone: "ok",
        text:
          res.queued > 0
            ? `Queued ${res.queued} floor-protected Offer${res.queued === 1 ? "" : "s"} to Likers${clampText}${res.skipped > 0 ? ` · ${res.skipped} skipped` : ""}.`
            : "No eligible listings ready for Offer to Likers (items at floor, missing a floor price, or on cooldown are protected).",
      });
      router.refresh();
    });

  const handleFullCycle = () =>
    runAction("cycle", async () => {
      const res = await runAutopilotCycleNow();
      if (!res.ok) {
        setBanner({ tone: "bad", text: res.error });
        return;
      }
      setBanner({ tone: "ok", text: res.summary });
      router.refresh();
    });

  const refreshDirty =
    draft.autoRefreshEnabled !== savedRules.autoRefreshEnabled ||
    draft.refreshIntervalDays !== savedRules.refreshIntervalDays;

  const shareDirty =
    draft.autoShareEnabled !== savedRules.autoShareEnabled ||
    draft.shareCadenceHours !== savedRules.shareCadenceHours;

  const otlDirty =
    draft.autoOfferLikersEnabled !== savedRules.autoOfferLikersEnabled ||
    draft.offerDiscountPct !== savedRules.offerDiscountPct ||
    draft.offerShippingDiscount !== savedRules.offerShippingDiscount;

  const dropDirty =
    draft.autoPriceDropEnabled !== savedRules.autoPriceDropEnabled ||
    draft.priceDropPct !== savedRules.priceDropPct ||
    draft.priceDropEveryDays !== savedRules.priceDropEveryDays;

  const negotiateDirty =
    draft.autoNegotiateEnabled !== savedRules.autoNegotiateEnabled ||
    draft.autoAcceptPctOfAsk !== savedRules.autoAcceptPctOfAsk ||
    draft.autoDelistOnSale !== savedRules.autoDelistOnSale;

  return (
    <div className="ap-shell">
      {/* Top summary bar */}
      <section className="ap-summary-grid" aria-label="Autopilot overview">
        <div className="ap-stat-card">
          <span className="ap-stat-label">Live listings</span>
          <div className="ap-stat-value-row">
            <span className="ap-stat-value">{stats.liveCount}</span>
          </div>
          {stats.activeChannels.length > 0 ? (
            <div className="ap-stat-channels" aria-label="Active marketplaces">
              {stats.activeChannels.map((ch) => (
                <ChannelIcon key={ch} channel={ch} size={16} alt />
              ))}
            </div>
          ) : (
            <p className="ap-stat-sub">Publish listings to start autopilot</p>
          )}
        </div>

        <div className="ap-stat-card">
          <span className="ap-stat-label">Stale for refresh</span>
          <div className="ap-stat-value-row">
            <span
              className={`ap-stat-value${stats.staleCount > 0 ? " ap-stat-value-warn" : ""}`}
            >
              {stats.staleCount}
            </span>
          </div>
          <p className="ap-stat-sub">
            Older than {savedRules.refreshIntervalDays}{" "}
            {savedRules.refreshIntervalDays === 1 ? "day" : "days"}
          </p>
        </div>

        <div className="ap-stat-card">
          <span className="ap-stat-label">Floor-protected offers ready</span>
          <div className="ap-stat-value-row">
            <span
              className={`ap-stat-value${stats.eligibleForOffersCount > 0 ? " ap-stat-value-ok" : ""}`}
            >
              {stats.eligibleForOffersCount}
            </span>
          </div>
          <p className="ap-stat-sub">
            {stats.missingFloorCount > 0
              ? `${stats.missingFloorCount} live item${stats.missingFloorCount === 1 ? "" : "s"} need a floor price`
              : `At ${savedRules.offerDiscountPct}% off · never below floor`}
          </p>
        </div>

        <div className="ap-stat-card">
          <span className="ap-stat-label">Cloud browser</span>
          <div className="ap-stat-value-row">
            {hasReadyNode ? (
              <span className="ap-pill ap-pill-ok">
                <span aria-hidden="true">✓</span> Online &amp; ready
              </span>
            ) : (
              <span className="ap-pill ap-pill-warn">
                <span aria-hidden="true">○</span>{" "}
                {nodeStatus === "paused" ? "Paused" : "Offline"}
              </span>
            )}
          </div>
          <p className="ap-stat-sub">
            {stats.queuedTasksCount > 0
              ? `${stats.queuedTasksCount} autopilot task${stats.queuedTasksCount === 1 ? "" : "s"} queued`
              : hasReadyNode
                ? `Last cycle: ${formatRelativeTime(savedRules.lastRunAt, serverNowMs)}`
                : "Bring browser online in Settings to execute tasks"}
          </p>
        </div>
      </section>

      {/* 1-click instant action bar */}
      <section className="ap-action-bar" aria-label="Instant autopilot actions">
        <div className="ap-action-head">
          <h2>Run right now</h2>
          <span className="ap-action-meta">
            {savedRules.lastRunAt
              ? `Last full cycle ${formatRelativeTime(savedRules.lastRunAt, serverNowMs)}`
              : "Floor-safe · runs inside your cloud browser"}
          </span>
        </div>

        <div className="ap-action-buttons">
          <button
            type="button"
            className="ap-btn ap-btn-primary"
            disabled={pending}
            onClick={handleFullCycle}
          >
            {activeAction === "cycle" ? "Running cycle…" : "Run full autopilot cycle"}
          </button>

          <button
            type="button"
            className="ap-btn"
            disabled={pending}
            onClick={handleRefreshStale}
          >
            {activeAction === "refresh" ? "Queuing refreshes…" : "Refresh stale listings"}
            {stats.staleCount > 0 && <span className="ap-btn-count">{stats.staleCount}</span>}
          </button>

          <button
            type="button"
            className="ap-btn"
            disabled={pending}
            onClick={handleShareCloset}
          >
            {activeAction === "share" ? "Queuing shares…" : "Bump & share closet"}
          </button>

          <button
            type="button"
            className="ap-btn"
            disabled={pending}
            onClick={handleSendOffers}
          >
            {activeAction === "offers" ? "Queuing offers…" : "Send offers to likers"}
            {stats.eligibleForOffersCount > 0 && (
              <span className="ap-btn-count">{stats.eligibleForOffersCount}</span>
            )}
          </button>
        </div>
      </section>

      {banner && (
        <div
          className={`ap-banner ${banner.tone === "bad" ? "ap-banner-bad" : "ap-banner-ok"}`}
          role="status"
          aria-live="polite"
        >
          <span className="ap-banner-symbol" aria-hidden="true">
            {banner.tone === "bad" ? "✕" : "✓"}
          </span>
          <span>{banner.text}</span>
        </div>
      )}

      {/* Interactive rule cards */}
      <div className="ap-section-header">
        <h2>Autopilot rules</h2>
        <p>Every rule respects your floor price and human-paced marketplace limits.</p>
      </div>

      <section className="ap-rules-grid" aria-label="Autopilot rules">
        {/* 1. Auto-Refresh & Relist */}
        <article className="ap-rule-card">
          <div className="ap-rule-head">
            <div className="ap-rule-title-wrap">
              <div className="ap-rule-title-row">
                <h3 className="ap-rule-title">Auto-Refresh &amp; Relist</h3>
              </div>
              <p className="ap-rule-desc">
                Re-surfaces aging live listings to the top of marketplace search feeds without
                changing your photos or consuming listing credits.
              </p>
            </div>
            <ToggleSwitch
              checked={draft.autoRefreshEnabled}
              disabled={pending}
              label="Enable Auto-Refresh and Relist"
              onChange={(next) => setDraft((d) => ({ ...d, autoRefreshEnabled: next }))}
            />
          </div>

          <div className="ap-controls">
            <label className="ap-inline-field" htmlFor="ap-refresh-days">
              <span>Refresh listings older than</span>
              <input
                id="ap-refresh-days"
                type="number"
                className="ap-num-input"
                min={AUTOMATION_RULE_LIMITS.refreshIntervalDays.min}
                max={AUTOMATION_RULE_LIMITS.refreshIntervalDays.max}
                value={numText.refreshIntervalDays}
                onChange={(e) => handleNumChange("refreshIntervalDays", e.target.value)}
                onBlur={() => handleNumBlur("refreshIntervalDays")}
              />
              <span>days</span>
            </label>
          </div>

          <p className="ap-platform-note">
            Poshmark Copy/Replace resets &ldquo;Just In&rdquo; at 60d+ (under 60d use Share);
            Grailed free-bumps every 7d for the first 30d; Depop stale items relist cleanly
            without deprecated edit-save loops.
          </p>

          <div className="ap-rule-foot">
            <span className="ap-rule-state">
              {draft.autoRefreshEnabled
                ? `Active · every ${draft.refreshIntervalDays}d`
                : "Paused — manual refresh still available"}
            </span>
            <button
              type="button"
              className={`ap-btn ap-save-btn${refreshDirty ? " ap-btn-primary" : ""}`}
              disabled={pending || !refreshDirty}
              onClick={() =>
                savePatch(
                  "refresh",
                  {
                    autoRefreshEnabled: draft.autoRefreshEnabled,
                    refreshIntervalDays: draft.refreshIntervalDays,
                  },
                  "Auto-Refresh & Relist"
                )
              }
            >
              {savingSection === "refresh" ? "Saving…" : refreshDirty ? "Save" : "Saved"}
            </button>
          </div>
        </article>

        {/* 2. Closet Sharing & Bumping */}
        <article className="ap-rule-card">
          <div className="ap-rule-head">
            <div className="ap-rule-title-wrap">
              <div className="ap-rule-title-row">
                <h3 className="ap-rule-title">Closet Sharing &amp; Bumping</h3>
              </div>
              <p className="ap-rule-desc">
                Human-paced closet sharing and feed bumps across active social resale channels so
                buyers keep seeing your pieces.
              </p>
            </div>
            <ToggleSwitch
              checked={draft.autoShareEnabled}
              disabled={pending}
              label="Enable Closet Sharing and Bumping"
              onChange={(next) => setDraft((d) => ({ ...d, autoShareEnabled: next }))}
            />
          </div>

          <div className="ap-controls">
            <label className="ap-inline-field" htmlFor="ap-share-hours">
              <span>Share &amp; bump every</span>
              <input
                id="ap-share-hours"
                type="number"
                className="ap-num-input"
                min={AUTOMATION_RULE_LIMITS.shareCadenceHours.min}
                max={AUTOMATION_RULE_LIMITS.shareCadenceHours.max}
                value={numText.shareCadenceHours}
                onChange={(e) => handleNumChange("shareCadenceHours", e.target.value)}
                onBlur={() => handleNumBlur("shareCadenceHours")}
              />
              <span>hours</span>
            </label>
          </div>

          <div className="ap-channel-row" aria-label="Supported sharing channels">
            {SHAREABLE_CHANNELS.map((ch) => {
              const live = stats.shareableActiveChannels.includes(ch);
              return (
                <span
                  key={ch}
                  className={`ap-channel-chip${live ? " ap-channel-chip-live" : ""}`}
                >
                  <ChannelIcon channel={ch} size={15} />
                  <span>{CHANNEL_LABEL[ch]}</span>
                </span>
              );
            })}
          </div>

          <div className="ap-rule-foot">
            <span className="ap-rule-state">
              {draft.autoShareEnabled
                ? `Active · every ${draft.shareCadenceHours}h (up to 10 items/run)`
                : "Paused"}
            </span>
            <button
              type="button"
              className={`ap-btn ap-save-btn${shareDirty ? " ap-btn-primary" : ""}`}
              disabled={pending || !shareDirty}
              onClick={() =>
                savePatch(
                  "share",
                  {
                    autoShareEnabled: draft.autoShareEnabled,
                    shareCadenceHours: draft.shareCadenceHours,
                  },
                  "Closet Sharing & Bumping"
                )
              }
            >
              {savingSection === "share" ? "Saving…" : shareDirty ? "Save" : "Saved"}
            </button>
          </div>
        </article>

        {/* 3. Offers to Likers */}
        <article className="ap-rule-card">
          <div className="ap-rule-head">
            <div className="ap-rule-title-wrap">
              <div className="ap-rule-title-row">
                <h3 className="ap-rule-title">Offers to Likers</h3>
                <span className="ap-pill ap-pill-ok">Never below floor</span>
              </div>
              <p className="ap-rule-desc">
                Sends private discounts to likers and watchers at an exact, code-verified price.
                Items without a floor or already at floor are always skipped.
              </p>
            </div>
            <ToggleSwitch
              checked={draft.autoOfferLikersEnabled}
              disabled={pending}
              label="Enable Offers to Likers"
              onChange={(next) => setDraft((d) => ({ ...d, autoOfferLikersEnabled: next }))}
            />
          </div>

          <div className="ap-controls">
            <label className="ap-inline-field" htmlFor="ap-otl-pct">
              <span>Discount</span>
              <input
                id="ap-otl-pct"
                type="number"
                className="ap-num-input"
                min={AUTOMATION_RULE_LIMITS.offerDiscountPct.min}
                max={AUTOMATION_RULE_LIMITS.offerDiscountPct.max}
                value={numText.offerDiscountPct}
                onChange={(e) => handleNumChange("offerDiscountPct", e.target.value)}
                onBlur={() => handleNumBlur("offerDiscountPct")}
              />
              <span>% off ask</span>
            </label>

            <label className="ap-check-row" htmlFor="ap-otl-ship">
              <input
                id="ap-otl-ship"
                type="checkbox"
                checked={draft.offerShippingDiscount}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, offerShippingDiscount: e.target.checked }))
                }
              />
              <span>Include shipping discount (optional on Poshmark)</span>
            </label>
          </div>

          <div className="ap-channel-row" aria-label="Supported Offer-to-Likers channels">
            {OTL_CHANNELS.map((ch) => {
              const live = stats.otlActiveChannels.includes(ch);
              return (
                <span
                  key={ch}
                  className={`ap-channel-chip${live ? " ap-channel-chip-live" : ""}`}
                >
                  <ChannelIcon channel={ch} size={15} />
                  <span>{CHANNEL_LABEL[ch]}</span>
                </span>
              );
            })}
          </div>

          <p className="ap-platform-note">
            Poshmark, Mercari &amp; Grailed require ≥ 10% off (eBay ≥ 5% under $200, ≥ 3% above);
            items where the platform minimum breaches your floor are skipped. Depop offers last 14
            days and cannot be cancelled, so Autopilot enforces a 14-day Depop cooldown.
          </p>

          <div className="ap-rule-foot">
            <span className="ap-rule-state">
              {draft.autoOfferLikersEnabled
                ? `Active · ${draft.offerDiscountPct}% off${draft.offerShippingDiscount ? " + shipping discount" : ""}`
                : "Paused"}
            </span>
            <button
              type="button"
              className={`ap-btn ap-save-btn${otlDirty ? " ap-btn-primary" : ""}`}
              disabled={pending || !otlDirty}
              onClick={() =>
                savePatch(
                  "otl",
                  {
                    autoOfferLikersEnabled: draft.autoOfferLikersEnabled,
                    offerDiscountPct: draft.offerDiscountPct,
                    offerShippingDiscount: draft.offerShippingDiscount,
                  },
                  "Offers to Likers"
                )
              }
            >
              {savingSection === "otl" ? "Saving…" : otlDirty ? "Save" : "Saved"}
            </button>
          </div>
        </article>

        {/* 4. Scheduled Stale Markdowns */}
        <article className="ap-rule-card">
          <div className="ap-rule-head">
            <div className="ap-rule-title-wrap">
              <div className="ap-rule-title-row">
                <h3 className="ap-rule-title">Scheduled Stale Markdowns</h3>
                <span className="ap-pill ap-pill-ok">Floor protected</span>
              </div>
              <p className="ap-rule-desc">
                Gently steps down asking prices on aging listings so stale inventory moves without
                manual repricing — and halts cleanly the moment a garment hits its floor.
              </p>
            </div>
            <ToggleSwitch
              checked={draft.autoPriceDropEnabled}
              disabled={pending}
              label="Enable Scheduled Stale Markdowns"
              onChange={(next) => setDraft((d) => ({ ...d, autoPriceDropEnabled: next }))}
            />
          </div>

          <div className="ap-controls">
            <label className="ap-inline-field" htmlFor="ap-drop-pct">
              <span>Drop by</span>
              <input
                id="ap-drop-pct"
                type="number"
                className="ap-num-input"
                min={AUTOMATION_RULE_LIMITS.priceDropPct.min}
                max={AUTOMATION_RULE_LIMITS.priceDropPct.max}
                value={numText.priceDropPct}
                onChange={(e) => handleNumChange("priceDropPct", e.target.value)}
                onBlur={() => handleNumBlur("priceDropPct")}
              />
              <span>%</span>
            </label>

            <label className="ap-inline-field" htmlFor="ap-drop-days">
              <span>every</span>
              <input
                id="ap-drop-days"
                type="number"
                className="ap-num-input"
                min={AUTOMATION_RULE_LIMITS.priceDropEveryDays.min}
                max={AUTOMATION_RULE_LIMITS.priceDropEveryDays.max}
                value={numText.priceDropEveryDays}
                onChange={(e) => handleNumChange("priceDropEveryDays", e.target.value)}
                onBlur={() => handleNumBlur("priceDropEveryDays")}
              />
              <span>days</span>
            </label>
          </div>

          <p className="ap-platform-note">
            Only runs on listings with an explicit floor price set. Once a listing reaches its
            floor, future markdown cycles skip it automatically.
          </p>

          <div className="ap-rule-foot">
            <span className="ap-rule-state">
              {draft.autoPriceDropEnabled
                ? `Active · −${draft.priceDropPct}% every ${draft.priceDropEveryDays}d`
                : "Paused"}
            </span>
            <button
              type="button"
              className={`ap-btn ap-save-btn${dropDirty ? " ap-btn-primary" : ""}`}
              disabled={pending || !dropDirty}
              onClick={() =>
                savePatch(
                  "drop",
                  {
                    autoPriceDropEnabled: draft.autoPriceDropEnabled,
                    priceDropPct: draft.priceDropPct,
                    priceDropEveryDays: draft.priceDropEveryDays,
                  },
                  "Scheduled Stale Markdowns"
                )
              }
            >
              {savingSection === "drop" ? "Saving…" : dropDirty ? "Save" : "Saved"}
            </button>
          </div>
        </article>

        {/* 5. Smart Negotiation & Auto-Delist */}
        <article className="ap-rule-card ap-rule-card-wide">
          <div className="ap-rule-head">
            <div className="ap-rule-title-wrap">
              <div className="ap-rule-title-row">
                <h3 className="ap-rule-title">Smart Negotiation &amp; Auto-Delist</h3>
                <span className="ap-pill ap-pill-ok">Deterministic math</span>
              </div>
              <p className="ap-rule-desc">
                Counter-offers and accept thresholds are computed in pure arithmetic against your
                floor and real marketplace fees — never guessed by an AI model.
              </p>
            </div>
          </div>

          <div className="ap-split-grid">
            <div className="ap-subpanel">
              <div className="ap-subpanel-head">
                <div>
                  <h4 className="ap-subpanel-title">Smart buyer negotiation</h4>
                  <p className="ap-subpanel-desc">
                    Auto-counter offers below target (always between floor and ask) and escalate
                    missing floors or extreme lowballs to you.
                  </p>
                </div>
                <ToggleSwitch
                  checked={draft.autoNegotiateEnabled}
                  disabled={pending}
                  label="Enable Smart Buyer Negotiation"
                  onChange={(next) => setDraft((d) => ({ ...d, autoNegotiateEnabled: next }))}
                />
              </div>

              <label className="ap-inline-field" htmlFor="ap-accept-pct">
                <span>Auto-accept threshold</span>
                <input
                  id="ap-accept-pct"
                  type="number"
                  className="ap-num-input"
                  min={AUTOMATION_RULE_LIMITS.autoAcceptPctOfAsk.min}
                  max={AUTOMATION_RULE_LIMITS.autoAcceptPctOfAsk.max}
                  value={numText.autoAcceptPctOfAsk}
                  onChange={(e) => handleNumChange("autoAcceptPctOfAsk", e.target.value)}
                  onBlur={() => handleNumBlur("autoAcceptPctOfAsk")}
                />
                <span>% of ask (and ≥ floor)</span>
              </label>
            </div>

            <div className="ap-subpanel">
              <div className="ap-subpanel-head">
                <div>
                  <h4 className="ap-subpanel-title">Instant cross-channel auto-delist</h4>
                  <p className="ap-subpanel-desc">
                    The second a piece sells on one marketplace, Flock queues removal across every
                    sibling channel to prevent overselling.
                  </p>
                </div>
                <ToggleSwitch
                  checked={draft.autoDelistOnSale}
                  disabled={pending}
                  label="Enable Instant Auto-Delist on Sale"
                  onChange={(next) => setDraft((d) => ({ ...d, autoDelistOnSale: next }))}
                />
              </div>

              <p className="ap-platform-note">
                Safeguard: includes SMS/alert fallback if any marketplace needs manual confirmation
                plus a 7-day pending-order buffer so unshipped sales never cause double-sell
                strikes.
              </p>
            </div>
          </div>

          <div className="ap-rule-foot">
            <span className="ap-rule-state">
              Negotiation {draft.autoNegotiateEnabled ? `on (≥ ${draft.autoAcceptPctOfAsk}% ask)` : "off"} ·
              Auto-delist {draft.autoDelistOnSale ? "on" : "off"}
            </span>
            <button
              type="button"
              className={`ap-btn ap-save-btn${negotiateDirty ? " ap-btn-primary" : ""}`}
              disabled={pending || !negotiateDirty}
              onClick={() =>
                savePatch(
                  "negotiate",
                  {
                    autoNegotiateEnabled: draft.autoNegotiateEnabled,
                    autoAcceptPctOfAsk: draft.autoAcceptPctOfAsk,
                    autoDelistOnSale: draft.autoDelistOnSale,
                  },
                  "Smart Negotiation & Auto-Delist"
                )
              }
            >
              {savingSection === "negotiate" ? "Saving…" : negotiateDirty ? "Save" : "Saved"}
            </button>
          </div>
        </article>
      </section>

      {/* Recent Autopilot Activity Feed */}
      <div className="ap-section-header">
        <h2>Recent autopilot activity</h2>
        <p>Latest 30 refreshes, shares, offers, and floor-safe markdowns</p>
      </div>

      <section className="ap-feed-card" aria-label="Recent autopilot activity">
        {recentRuns.length === 0 ? (
          <div className="ap-feed-empty">
            No autopilot runs yet. Trigger a quick action above or enable a rule to see activity
            here.
          </div>
        ) : (
          <ul className="ap-feed-list">
            {recentRuns.map((run) => {
              const statusMeta = RUN_STATUS_META[run.status] ?? RUN_STATUS_META.queued;
              return (
                <li key={run.id} className="ap-feed-item">
                  <div className="ap-feed-left">
                    <span className="ap-feed-icon" aria-hidden="true">
                      {run.channel ? (
                        <ChannelIcon channel={run.channel} size={15} />
                      ) : (
                        <span className="ap-feed-dot" />
                      )}
                    </span>
                    <div className="ap-feed-body">
                      <span className="ap-feed-summary">{run.summary}</span>
                      <span className="ap-feed-meta">
                        {AUTOMATION_KIND_LABEL[run.kind]}
                        {run.channel ? ` · ${CHANNEL_LABEL[run.channel]}` : ""}
                      </span>
                    </div>
                  </div>
                  <div className="ap-feed-right">
                    <span className={`ap-pill ap-pill-${statusMeta.tone}`}>{statusMeta.label}</span>
                    <time className="ap-feed-time" dateTime={run.createdAt}>
                      {formatRelativeTime(run.createdAt, serverNowMs)}
                    </time>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Calm footer matching Vault */}
      <div className="syncbar">
        <div>
          <strong>Want to watch Autopilot run or check your marketplace logins?</strong>
          <p>
            Tasks execute inside your dedicated cloud browser with your cached marketplace sessions.
          </p>
        </div>
        <div className="syncbar-actions">
          {nodeUrl ? (
            <a
              href="/api/nodes/launch"
              target="_blank"
              rel="noreferrer"
              className="button button-sm button-quiet"
            >
              Watch cloud browser ↗
            </a>
          ) : (
            <Link href="/settings" className="button button-sm button-quiet">
              Set up cloud browser
            </Link>
          )}
          <Link href="/vault" className="button button-sm button-quiet">
            Marketplace Vault
          </Link>
          <Link href="/" className="button button-sm">
            Back to closet
          </Link>
        </div>
      </div>
    </div>
  );
}
