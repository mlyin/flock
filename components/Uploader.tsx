"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  addItemReferencePhotos,
  analyzePhotos,
  categorizeAndListItems,
  cleanPhotoBackgrounds,
  deleteInboxPhoto,
  registerPhoto,
} from "@/app/actions";
import { startBulkAssistedAccountCreation } from "@/app/identity-actions";
import { verifyBrowserSessionSignIn } from "@/app/vault-actions";
import ChannelIcon from "@/components/ChannelIcon";
import CloudBrowserModal from "@/components/CloudBrowserModal";
import InboxClient, { type InboxPhoto } from "@/components/InboxClient";
import type { GarmentChannelRecommendation } from "@/lib/channel-recommend";
import { CHANNEL_LABEL, type Channel } from "@/lib/fees";
import { supabaseBrowser } from "@/lib/supabase/client";

const MAX_SINGLE_PHOTOS = 8;

const EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
};

const SHOT_HINTS = [
  { min: 1, label: "Front" },
  { min: 2, label: "Back / Side" },
  { min: 3, label: "Brand / Model / Tag" },
  { min: 4, label: "Accessories or flaws" },
];

function isHeicFile(file: File): boolean {
  const mime = (file.type || "").toLowerCase();
  const name = file.name.toLowerCase();
  return (
    mime === "image/heic" ||
    mime === "image/heif" ||
    name.endsWith(".heic") ||
    name.endsWith(".heif")
  );
}

type LocalShot = {
  tempId: string;
  photoId: string | null;
  previewUrl: string | null;
  name: string;
  heic: boolean;
  status: "uploading" | "uploaded";
};

type StudioCard = {
  key: string;
  photoId: string | null;
  url: string | null;
  name: string;
  heic: boolean;
  uploading: boolean;
};

type StudioOutcome = {
  itemId: string;
  sku: string;
  title?: string;
  askPrice?: number | null;
  queued: number;
  skipped: number;
  photoCount: number;
  compsQueued?: number;
  queueError?: string;
  recommendation?: GarmentChannelRecommendation;
};

export type UploaderProps = {
  userId: string;
  waitingPhotos?: InboxPhoto[];
  connectedChannels?: Channel[];
  hasReadyNode?: boolean;
};

export default function Uploader({
  userId,
  waitingPhotos = [],
  connectedChannels = [],
  hasReadyNode = false,
}: UploaderProps) {
  const cameraInput = useRef<HTMLInputElement>(null);
  const galleryInput = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const objectUrls = useRef<Set<string>>(new Set());

  const [mode, setMode] = useState<"single" | "batch">("single");
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [uploadStage, setUploadStage] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [studio, setStudio] = useState(false);
  const [includeRefPhotos, setIncludeRefPhotos] = useState(false);

  const [localShots, setLocalShots] = useState<LocalShot[]>([]);
  const [removedIds, setRemovedIds] = useState<string[]>([]);
  const [claimedIds, setClaimedIds] = useState<string[]>([]);

  const [actionPhase, setActionPhase] = useState<
    "idle" | "identifying" | "listing" | "reviewing"
  >("idle");
  const [actionError, setActionError] = useState<string | null>(null);
  const [studioSuccess, setStudioSuccess] = useState<StudioOutcome | null>(null);
  const [allowedRecChannels, setAllowedRecChannels] = useState<Channel[]>([]);
  const [recNotice, setRecNotice] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const [recModalChannels, setRecModalChannels] = useState<Channel[]>([]);
  const [creatingAccounts, startCreateAccounts] = useTransition();
  const [acting, startAction] = useTransition();

  const router = useRouter();

  // Hydrate persisted background-removal & website reference photo preferences safely after mount.
  useEffect(() => {
    try {
      setStudio(localStorage.getItem("flock:studio") === "on");
      setIncludeRefPhotos(localStorage.getItem("flock:refphotos") === "on");
    } catch {
      // ignore storage restrictions
    }
  }, []);

  // Revoke local preview object URLs on unmount to avoid leaking memory.
  useEffect(() => {
    const urls = objectUrls.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  // Prune local optimistic entries once the server's signed waitingPhotos includes them.
  useEffect(() => {
    if (waitingPhotos.length === 0) return;
    const serverIds = new Set(waitingPhotos.map((p) => p.id));
    setLocalShots((prev) => {
      let changed = false;
      const next: LocalShot[] = [];
      for (const shot of prev) {
        if (shot.photoId && serverIds.has(shot.photoId)) {
          if (shot.previewUrl) {
            URL.revokeObjectURL(shot.previewUrl);
            objectUrls.current.delete(shot.previewUrl);
          }
          changed = true;
          continue;
        }
        next.push(shot);
      }
      return changed ? next : prev;
    });
  }, [waitingPhotos]);

  const visibleServerPhotos = useMemo(() => {
    const hidden = new Set([...removedIds, ...claimedIds]);
    return [...waitingPhotos]
      .filter((p) => !hidden.has(p.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }, [waitingPhotos, removedIds, claimedIds]);

  const allCards = useMemo<StudioCard[]>(() => {
    const hidden = new Set([...removedIds, ...claimedIds]);
    const seenIds = new Set<string>();
    const list: StudioCard[] = [];

    for (const p of visibleServerPhotos) {
      seenIds.add(p.id);
      list.push({
        key: p.id,
        photoId: p.id,
        url: p.url,
        name: "Uploaded photo",
        heic: false,
        uploading: false,
      });
    }

    for (const shot of localShots) {
      if (shot.photoId && (seenIds.has(shot.photoId) || hidden.has(shot.photoId))) continue;
      list.push({
        key: shot.tempId,
        photoId: shot.photoId,
        url: shot.previewUrl,
        name: shot.name,
        heic: shot.heic,
        uploading: shot.status === "uploading",
      });
    }

    return list;
  }, [visibleServerPhotos, localShots, removedIds, claimedIds]);

  const singleCards = allCards.slice(0, MAX_SINGLE_PHOTOS);
  const overflowCount = Math.max(0, allCards.length - MAX_SINGLE_PHOTOS);
  const readySingleIds = singleCards
    .map((c) => c.photoId)
    .filter((id): id is string => Boolean(id));
  const anyUploading = busy || singleCards.some((c) => c.uploading);

  async function upload(files: FileList | File[]) {
    const incoming = Array.from(files);
    if (incoming.length === 0) return;

    const supabase = supabaseBrowser();
    const problems: string[] = [];
    const uploadedIds: string[] = [];

    setStudioSuccess(null);
    setActionError(null);
    setBusy(true);
    setErrors([]);
    setProgress({ done: 0, total: incoming.length });

    // Create optimistic local thumbnails immediately so the seller sees shots right away.
    const stagedEntries: Array<{ file: File; tempId: string; heic: boolean }> = [];
    const initialLocals: LocalShot[] = [];

    for (const file of incoming) {
      const heic = isHeicFile(file);
      const supported = heic || Boolean(EXT[file.type]);
      if (!supported) {
        problems.push(`${file.name} isn't a supported image type.`);
        setProgress((p) => ({ ...p, done: p.done + 1 }));
        continue;
      }

      const tempId = `local-${crypto.randomUUID()}`;
      let previewUrl: string | null = null;
      if (!heic) {
        previewUrl = URL.createObjectURL(file);
        objectUrls.current.add(previewUrl);
      }

      stagedEntries.push({ file, tempId, heic });
      initialLocals.push({
        tempId,
        photoId: null,
        previewUrl,
        name: file.name,
        heic,
        status: "uploading",
      });
    }

    if (initialLocals.length > 0) {
      setLocalShots((prev) => [...prev, ...initialLocals]);
    }

    const dropLocal = (tempId: string) => {
      setLocalShots((prev) => {
        const target = prev.find((s) => s.tempId === tempId);
        if (target?.previewUrl) {
          URL.revokeObjectURL(target.previewUrl);
          objectUrls.current.delete(target.previewUrl);
        }
        return prev.filter((s) => s.tempId !== tempId);
      });
    };

    const markLocalUploaded = (tempId: string, photoId: string) => {
      setLocalShots((prev) =>
        prev.map((s) => (s.tempId === tempId ? { ...s, photoId, status: "uploaded" } : s))
      );
    };

    for (const entry of stagedEntries) {
      const { file, tempId, heic } = entry;

      if (heic) {
        const form = new FormData();
        form.append("file", file);
        const res = await fetch("/api/photos/upload", { method: "POST", body: form });
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          photoId?: string;
          error?: string;
        };
        if (!res.ok || !body.ok || !body.photoId) {
          problems.push(`${file.name}: ${body.error ?? "HEIC upload failed."}`);
          dropLocal(tempId);
        } else {
          uploadedIds.push(body.photoId);
          markLocalUploaded(tempId, body.photoId);
        }
        setProgress((p) => ({ ...p, done: p.done + 1 }));
        continue;
      }

      const ext = EXT[file.type] ?? "jpg";
      const key = `${userId}/inbox/${crypto.randomUUID()}.${ext}`;
      const { error } = await supabase.storage.from("photos").upload(key, file, {
        contentType: file.type,
        upsert: false,
      });

      if (error) {
        problems.push(`${file.name}: ${error.message}`);
        dropLocal(tempId);
      } else {
        const recorded = await registerPhoto(key, file.size);
        if (!recorded.ok || !recorded.photoId) {
          problems.push(`${file.name}: ${recorded.ok ? "Couldn't register photo." : recorded.error}`);
          dropLocal(tempId);
        } else {
          uploadedIds.push(recorded.photoId);
          markLocalUploaded(tempId, recorded.photoId);
        }
      }

      setProgress((p) => ({ ...p, done: p.done + 1 }));
    }

    if (studio && uploadedIds.length > 0) {
      setUploadStage(
        `Cleaning backgrounds — ${uploadedIds.length} photo${uploadedIds.length === 1 ? "" : "s"}…`
      );
      const outcome = await cleanPhotoBackgrounds(uploadedIds);
      if (!outcome.ok) {
        problems.push(outcome.error);
      } else if (outcome.failed > 0) {
        problems.push(
          `${outcome.failed} photo${outcome.failed === 1 ? "" : "s"} kept the original background.`
        );
      }
      setUploadStage(null);
    }

    setErrors(problems);
    setBusy(false);
    if (cameraInput.current) cameraInput.current.value = "";
    if (galleryInput.current) galleryInput.current.value = "";
    router.refresh();
  }

  function handleRemovePhoto(card: StudioCard) {
    if (!card.photoId || acting) return;
    const id = card.photoId;
    setRemovedIds((prev) => [...prev, id]);
    setLocalShots((prev) => {
      const target = prev.find((s) => s.photoId === id);
      if (target?.previewUrl) {
        URL.revokeObjectURL(target.previewUrl);
        objectUrls.current.delete(target.previewUrl);
      }
      return prev.filter((s) => s.photoId !== id);
    });
    startAction(async () => {
      await deleteInboxPhoto(id);
      router.refresh();
    });
  }

  function handleListEverywhere() {
    if (readySingleIds.length === 0 || anyUploading || acting) return;
    const ids = [...readySingleIds];
    setActionError(null);
    setStudioSuccess(null);
    setActionPhase("identifying");

    startAction(async () => {
      const analyzed = await analyzePhotos(ids);
      if (!analyzed.ok) {
        setActionPhase("idle");
        setActionError(analyzed.error);
        return;
      }

      setActionPhase("listing");
      const listed = await categorizeAndListItems([analyzed.itemId], {
        includeReferencePhotos: includeRefPhotos,
      });
      setActionPhase("idle");
      setClaimedIds((prev) => [...prev, ...ids]);
      setLocalShots((prev) => prev.filter((s) => !s.photoId || !ids.includes(s.photoId)));
      router.refresh();

      const analyzedComps = analyzed.compsQueued ?? 0;
      const fallbackRec = analyzed.recommendation;

      if (!listed.ok) {
        setAllowedRecChannels(fallbackRec?.listableRecommended ?? []);
        setRecNotice(null);
        setStudioSuccess({
          itemId: analyzed.itemId,
          sku: analyzed.sku,
          title: analyzed.title,
          queued: 0,
          skipped: 0,
          photoCount: ids.length,
          compsQueued: analyzedComps,
          queueError: listed.error,
          recommendation: fallbackRec,
        });
        return;
      }

      const finalRec = listed.recommendation ?? fallbackRec;
      setAllowedRecChannels(finalRec?.listableRecommended ?? []);
      setRecNotice(null);
      setStudioSuccess({
        itemId: analyzed.itemId,
        sku: analyzed.sku,
        title: listed.title ?? analyzed.title,
        askPrice: listed.askPrice,
        queued: listed.queued,
        skipped: listed.skipped,
        photoCount: ids.length,
        compsQueued: analyzedComps + (listed.compsQueued ?? 0),
        queueError: listed.queueError,
        recommendation: finalRec,
      });
    });
  }

  function toggleRecChannel(ch: Channel) {
    setAllowedRecChannels((prev) =>
      prev.includes(ch) ? prev.filter((c) => c !== ch) : [...prev, ch]
    );
  }

  function handleCreateRecommendedAccounts() {
    const connectedSet = new Set(connectedChannels);
    const toCreate = allowedRecChannels.filter(
      (ch) => !connectedSet.has(ch) && ch !== "therealreal"
    );
    if (toCreate.length === 0) return;

    startCreateAccounts(async () => {
      setRecNotice(null);
      const res = await startBulkAssistedAccountCreation(toCreate);
      if (!res.ok) {
        setRecNotice({ tone: "bad", text: res.error });
        return;
      }
      const queuedNames = res.queued.map((q) => CHANNEL_LABEL[q.channel]).join(", ");
      setRecNotice({
        tone: "ok",
        text: queuedNames
          ? `Spinning up ${queuedNames} under @${res.handle} with dedicated Flock emails.`
          : "Your selected marketplaces are already connected.",
      });
      if (res.hasReadyNode && res.queued.length > 0) {
        setRecModalChannels(res.queued.map((q) => q.channel));
      }
      router.refresh();
    });
  }

  function handleIdentifyAndReview() {
    if (readySingleIds.length === 0 || anyUploading || acting) return;
    const ids = [...readySingleIds];
    setActionError(null);
    setStudioSuccess(null);
    setActionPhase("reviewing");

    startAction(async () => {
      const analyzed = await analyzePhotos(ids);
      if (!analyzed.ok) {
        setActionPhase("idle");
        setActionError(analyzed.error);
        return;
      }
      if (includeRefPhotos) {
        await addItemReferencePhotos(analyzed.itemId, { count: 3 }).catch(() => {});
      }
      setClaimedIds((prev) => [...prev, ...ids]);
      setLocalShots((prev) => prev.filter((s) => !s.photoId || !ids.includes(s.photoId)));
      router.push(`/items/${analyzed.itemId}`);
    });
  }

  function onDragEnter(e: React.DragEvent) {
    e.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  }

  function onDragOver(e: React.DragEvent) {
    e.preventDefault();
  }

  function onDragLeave(e: React.DragEvent) {
    e.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    if (e.dataTransfer.files?.length) {
      void upload(e.dataTransfer.files);
    }
  }

  const toggleStudioBg = (checked: boolean) => {
    setStudio(checked);
    try {
      localStorage.setItem("flock:studio", checked ? "on" : "off");
    } catch {
      // ignore storage restrictions
    }
  };

  const toggleRefPhotos = (checked: boolean) => {
    setIncludeRefPhotos(checked);
    try {
      localStorage.setItem("flock:refphotos", checked ? "on" : "off");
    } catch {
      // ignore storage restrictions
    }
  };

  return (
    <section className="studio-card" aria-label="Photo-to-Everywhere Studio">
      {/* Mode bar: Single Garment (default) vs Manual Multi-Garment Grouping */}
      <div className="studio-modebar">
        <div className="studio-tabs" role="tablist" aria-label="Upload mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "single"}
            className={`studio-tab ${mode === "single" ? "studio-tab-active" : ""}`}
            onClick={() => setMode("single")}
          >
            Single item
            {singleCards.length > 0 && (
              <span className="studio-tab-count">{singleCards.length}/8</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "batch"}
            className={`studio-tab ${mode === "batch" ? "studio-tab-active" : ""}`}
            onClick={() => setMode("batch")}
          >
            Group photos manually
            {allCards.length > 0 && (
              <span className="studio-tab-count">{allCards.length}</span>
            )}
          </button>
        </div>

        <div className="studio-switches">
          <label className="studio-switch">
            <input
              type="checkbox"
              checked={includeRefPhotos}
              onChange={(e) => toggleRefPhotos(e.target.checked)}
              disabled={busy || acting}
            />
            <span className="studio-switch-track" aria-hidden />
            <span className="studio-switch-text">Website reference photos</span>
          </label>

          <label className="studio-switch">
            <input
              type="checkbox"
              checked={studio}
              onChange={(e) => toggleStudioBg(e.target.checked)}
              disabled={busy || acting}
            />
            <span className="studio-switch-track" aria-hidden />
            <span className="studio-switch-text">Clean white background</span>
          </label>
        </div>
      </div>

      {/* Hidden inputs: rear mobile camera capture + multi-photo gallery/HEIC */}
      <input
        ref={cameraInput}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        onChange={(e) => e.target.files?.length && void upload(e.target.files)}
      />
      <input
        ref={galleryInput}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/avif,image/heic,image/heif,.heic,.heif"
        multiple
        hidden
        onChange={(e) => e.target.files?.length && void upload(e.target.files)}
      />

      {/* Dropzone & Camera / Gallery capture controls */}
      <div
        className={`studio-dropzone ${dragging ? "studio-dropzone-active" : ""} ${
          mode === "batch" ? "studio-dropzone-compact" : ""
        }`}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <div className="studio-dropzone-copy">
          <strong>
            {dragging
              ? "Drop photos to add them"
              : mode === "single"
                ? "Snap or drop 1–8 photos of anything you want to sell"
                : "Upload photos from multiple items"}
          </strong>
          <p>
            {mode === "single"
              ? "Include front, back/side, brand/model or tag, included accessories, and any flaws. iPhone HEIC, JPEG, PNG & WebP supported."
              : "Drop a full sourcing batch here, then select which shots belong to each item below."}
          </p>
        </div>

        <div className="studio-capture-actions">
          <button
            type="button"
            className="studio-btn studio-btn-secondary studio-btn-camera"
            onClick={() => cameraInput.current?.click()}
            disabled={busy || acting}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
              <path
                d="M4 8.5A2.5 2.5 0 0 1 6.5 6H8l1.4-1.8A1.5 1.5 0 0 1 10.6 3.5h2.8a1.5 1.5 0 0 1 1.2.7L16 6h1.5A2.5 2.5 0 0 1 20 8.5v9A2.5 2.5 0 0 1 17.5 20h-11A2.5 2.5 0 0 1 4 17.5v-9Z"
                stroke="currentColor"
                strokeWidth="1.7"
              />
              <circle cx="12" cy="13" r="3.5" stroke="currentColor" strokeWidth="1.7" />
            </svg>
            Take photo
          </button>

          <button
            type="button"
            className="studio-btn studio-btn-secondary"
            onClick={() => galleryInput.current?.click()}
            disabled={busy || acting}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
              <path
                d="M12 16V5m0 0-4 4m4-4 4 4M4 17v1.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V17"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            {busy
              ? (uploadStage ?? `Uploading ${progress.done}/${progress.total}…`)
              : singleCards.length > 0
                ? "Add more photos"
                : "Choose photos"}
          </button>
        </div>
      </div>

      {/* Upload errors */}
      {errors.length > 0 && (
        <div className="studio-alert studio-alert-bad" role="alert">
          <strong>
            {errors.length} photo{errors.length === 1 ? "" : "s"} had an issue
          </strong>
          {errors.map((message, idx) => (
            <p key={`${idx}-${message}`}>{message}</p>
          ))}
        </div>
      )}

      {/* QUICK SINGLE-GARMENT MODE (DEFAULT) */}
      {mode === "single" && (
        <div className="studio-single">
          {/* Guided shot checklist */}
          <div className="studio-hints" aria-label="Recommended photo angles">
            {SHOT_HINTS.map((hint) => {
              const done = singleCards.length >= hint.min;
              return (
                <span
                  key={hint.label}
                  className={`studio-hint ${done ? "studio-hint-done" : ""}`}
                >
                  <span className="studio-hint-dot" aria-hidden>
                    {done ? "✓" : hint.min}
                  </span>
                  {hint.label}
                </span>
              );
            })}
          </div>

          {/* Overflow callout if seller has >8 waiting photos */}
          {overflowCount > 0 && (
            <div className="studio-overflow">
              <span>
                Showing the first {MAX_SINGLE_PHOTOS} of{" "}
                <strong className="studio-num">{allCards.length}</strong> waiting photos as one
                garment. Shooting multiple pieces?
              </span>
              <button
                type="button"
                className="studio-link-btn"
                onClick={() => setMode("batch")}
              >
                Group photos manually →
              </button>
            </div>
          )}

          {/* Success banner after 1-click Categorize & list everywhere */}
          {studioSuccess && (
            <div className="studio-result studio-result-ok" role="status" aria-live="polite">
              <div className="studio-result-main">
                <span className="studio-result-tick" aria-hidden>
                  ✓
                </span>
                <div>
                  <strong>
                    {studioSuccess.sku} —{" "}
                    {studioSuccess.queued > 0
                      ? `queued across ${studioSuccess.queued} marketplace${studioSuccess.queued === 1 ? "" : "s"}`
                      : "identified, priced & drafted for every marketplace"}
                  </strong>
                  <p className="studio-muted">
                    {studioSuccess.queueError
                      ? studioSuccess.queueError
                      : studioSuccess.queued > 0
                        ? `Created from ${studioSuccess.photoCount} photo${studioSuccess.photoCount === 1 ? "" : "s"}. Your cloud browser is filling your listings automatically.`
                        : `Created from ${studioSuccess.photoCount} photo${studioSuccess.photoCount === 1 ? "" : "s"} with channel-tailored titles, descriptions, and pricing.`}
                  </p>
                  {(studioSuccess.compsQueued ?? 0) > 0 && (
                    <p style={{ marginTop: 4, color: "var(--st-sage)", fontWeight: 500 }}>
                      Fetching live eBay sold comps in the background — completed sales will appear
                      on the garment page shortly.
                    </p>
                  )}
                </div>
              </div>

              {studioSuccess.recommendation && (
                <div className="studio-rec-box">
                  <div className="studio-rec-head">
                    <strong>Recommended marketplaces for this piece</strong>
                    <p className="studio-muted">{studioSuccess.recommendation.headline}</p>
                  </div>

                  <div className="studio-rec-chips" role="group" aria-label="Recommended marketplaces">
                    {studioSuccess.recommendation.listableRecommended.map((ch) => {
                      const isConnected = connectedChannels.includes(ch);
                      const isAllowed = allowedRecChannels.includes(ch);
                      const reason = studioSuccess.recommendation?.reasons[ch];
                      return (
                        <button
                          key={ch}
                          type="button"
                          className={`studio-rec-chip ${isAllowed ? "studio-rec-chip-on" : ""}`}
                          aria-pressed={isAllowed}
                          onClick={() => toggleRecChannel(ch)}
                          title={reason}
                        >
                          <ChannelIcon channel={ch} size={16} />
                          <span className="studio-rec-chip-text">
                            <span className="studio-rec-chip-name">{CHANNEL_LABEL[ch]}</span>
                            {reason && <span className="studio-rec-chip-reason">{reason}</span>}
                          </span>
                          <span
                            className={`studio-rec-badge ${
                              isConnected ? "studio-rec-badge-ok" : "studio-rec-badge-new"
                            }`}
                          >
                            {isConnected ? "Connected" : isAllowed ? "Allow" : "Off"}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {recNotice && (
                    <p
                      className={
                        recNotice.tone === "bad" ? "studio-rec-msg studio-rec-msg-bad" : "studio-rec-msg studio-rec-msg-ok"
                      }
                      role="status"
                      aria-live="polite"
                    >
                      {recNotice.tone === "bad" ? "✕ " : "✓ "}
                      {recNotice.text}
                    </p>
                  )}

                  {(() => {
                    const missingSelected = allowedRecChannels.filter(
                      (ch) => !connectedChannels.includes(ch) && ch !== "therealreal"
                    );
                    if (missingSelected.length === 0) return null;
                    return (
                      <div className="studio-rec-actions">
                        <button
                          type="button"
                          className="studio-btn studio-btn-primary"
                          disabled={creatingAccounts}
                          onClick={handleCreateRecommendedAccounts}
                        >
                          {creatingAccounts
                            ? "Setting up accounts…"
                            : `Create ${missingSelected.length} new account${missingSelected.length === 1 ? "" : "s"} for me →`}
                        </button>
                        <Link
                          href={`/vault?connect=${missingSelected.join(",")}&wizard=1`}
                          className="studio-btn studio-btn-secondary"
                        >
                          Already have accounts? Connect with Google →
                        </Link>
                      </div>
                    );
                  })()}
                </div>
              )}

              <div className="studio-result-actions">
                <Link
                  href={`/items/${studioSuccess.itemId}`}
                  className="studio-btn studio-btn-primary"
                >
                  Open item →
                </Link>
                {hasReadyNode && studioSuccess.queued > 0 && (
                  <a
                    href="/api/nodes/launch"
                    target="_blank"
                    rel="noreferrer"
                    className="studio-btn studio-btn-secondary"
                  >
                    Watch cloud browser ↗
                  </a>
                )}
                <Link href="/" className="studio-btn studio-btn-ghost">
                  View inventory
                </Link>
                <button
                  type="button"
                  className="studio-btn studio-btn-ghost"
                  onClick={() => setStudioSuccess(null)}
                >
                  Next item
                </button>
              </div>
            </div>
          )}

          {/* Live thumbnail tray */}
          {singleCards.length > 0 && (
            <>
              <div className="studio-tray" aria-label="Staged garment photos">
                {singleCards.map((card, index) => (
                  <div
                    key={card.key}
                    className={`studio-thumb ${card.uploading ? "studio-thumb-loading" : ""}`}
                  >
                    {card.url ? (
                      <img src={card.url} alt={`Garment photo ${index + 1}`} />
                    ) : (
                      <div className="studio-thumb-placeholder">
                        <span>{card.heic ? "HEIC" : "Photo"}</span>
                        <em>{card.uploading ? "Converting…" : "Ready"}</em>
                      </div>
                    )}

                    <span className="studio-thumb-index">
                      {index === 0 ? "Cover" : `${index + 1}`}
                    </span>

                    {card.uploading ? (
                      <span className="studio-thumb-status">Uploading…</span>
                    ) : (
                      card.photoId && (
                        <button
                          type="button"
                          className="studio-thumb-remove"
                          onClick={() => handleRemovePhoto(card)}
                          disabled={acting}
                          aria-label={`Remove photo ${index + 1}`}
                          title="Remove photo"
                        >
                          ×
                        </button>
                      )
                    )}
                  </div>
                ))}

                {singleCards.length < MAX_SINGLE_PHOTOS && (
                  <button
                    type="button"
                    className="studio-thumb-add"
                    onClick={() => galleryInput.current?.click()}
                    disabled={busy || acting}
                  >
                    <span className="studio-thumb-add-plus" aria-hidden>
                      +
                    </span>
                    <span>Add angle</span>
                  </button>
                )}
              </div>

              {/* Live 2-step AI progress state */}
              {acting && actionPhase !== "idle" && (
                <div className="studio-progress" role="status" aria-live="polite">
                  <img src="/brand/loader.svg" alt="" width={44} height={44} />
                  <div className="studio-progress-copy">
                    <strong>
                      {actionPhase === "listing"
                        ? "Step 2 of 2 — Pricing, drafting copy & queueing across marketplaces…"
                        : actionPhase === "reviewing"
                          ? `Reading ${readySingleIds.length} photo${readySingleIds.length === 1 ? "" : "s"} & opening review…`
                          : `Step 1 of 2 — Identifying ${readySingleIds.length} photo${readySingleIds.length === 1 ? "" : "s"}…`}
                    </strong>
                    <span className="studio-muted">
                      {actionPhase === "listing"
                        ? "Writing tailored listings for eBay, Facebook Marketplace, Mercari, Depop & more."
                        : "Extracting brand, model, category, condition, and market price."}
                    </span>
                  </div>
                </div>
              )}

              {actionError && (
                <div className="studio-alert studio-alert-bad" role="alert">
                  <strong>Couldn&apos;t process garment</strong>
                  <p>{actionError}</p>
                </div>
              )}

              {/* Primary 1-Click Action Bar */}
              <div className="studio-actionbar">
                <div className="studio-actionbar-meta">
                  <strong className="studio-num">
                    {readySingleIds.length} of {MAX_SINGLE_PHOTOS} photos ready
                  </strong>
                  <span className="studio-muted">
                    {connectedChannels.length > 0
                      ? `Creates 1 item, drafts copy & routes general goods to eBay/Facebook (or all connected apps for clothing).`
                      : "Creates 1 item with AI title, category, price & channel-ready copy for every marketplace."}
                  </span>
                </div>

                <div className="studio-actionbar-btns">
                  <button
                    type="button"
                    className="studio-btn studio-btn-primary studio-btn-lg"
                    onClick={handleListEverywhere}
                    disabled={anyUploading || acting || readySingleIds.length === 0}
                  >
                    {actionPhase === "identifying"
                      ? "Identifying item…"
                      : actionPhase === "listing"
                        ? "Queueing listings…"
                        : "Categorize & list everywhere ✨"}
                  </button>

                  <button
                    type="button"
                    className="studio-btn studio-btn-secondary"
                    onClick={handleIdentifyAndReview}
                    disabled={anyUploading || acting || readySingleIds.length === 0}
                  >
                    {actionPhase === "reviewing" ? "Identifying…" : "Identify & review first"}
                  </button>

                  <button
                    type="button"
                    className="studio-btn studio-btn-ghost"
                    onClick={() => setMode("batch")}
                    disabled={acting}
                  >
                    Group photos manually
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* MANUAL BATCH GROUPING MODE */}
      {mode === "batch" && (
        <div className="studio-batch-wrap">
          <InboxClient photos={visibleServerPhotos} hasReadyNode={hasReadyNode} />
        </div>
      )}

      <CloudBrowserModal
        open={recModalChannels.length > 0}
        channels={recModalChannels}
        mode="create_account"
        onClose={() => {
          setRecModalChannels([]);
          router.refresh();
        }}
        onVerifyChannel={async (ch) => {
          await verifyBrowserSessionSignIn(ch);
          router.refresh();
        }}
      />
    </section>
  );
}
