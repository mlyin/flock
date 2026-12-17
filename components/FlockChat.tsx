"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { WebChatMessage } from "@/lib/sms-server";
import "./flock-chat.css";

function formatMsgTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) {
      return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    }
    return d.toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function renderLinkedText(text: string) {
  const parts = text.split(/(https?:\/\/[^\s<>()]+)/gi);
  return parts.map((part, idx) => {
    if (/^https?:\/\//i.test(part)) {
      return (
        <a key={idx} href={part} target="_blank" rel="noreferrer" className="fchat-link">
          {part}
        </a>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

type PendingPhoto = {
  id: string;
  file: File;
  previewUrl: string;
};

const QUICK_PROMPTS = [
  "What's live in my closet right now?",
  "Check my eBay and Facebook messages",
  "Drop prices 10% across all live items",
  "Add website reference photos to my latest draft",
];

export default function FlockChat({
  initialMessages,
  phone,
  hasImessage,
}: {
  initialMessages: WebChatMessage[];
  phone: string;
  hasImessage: boolean;
}) {
  const router = useRouter();
  const [messages, setMessages] = useState<WebChatMessage[]>(initialMessages);
  const [draft, setDraft] = useState("");
  const [photos, setPhotos] = useState<PendingPhoto[]>([]);
  const [sending, setSending] = useState(false);
  const [mirrorToSms, setMirrorToSms] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const threadRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const prevCountRef = useRef(initialMessages.length);

  // Auto-scroll to bottom on mount and whenever new messages arrive.
  useEffect(() => {
    const el = threadRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, []);

  useEffect(() => {
    if (messages.length !== prevCountRef.current || sending) {
      prevCountRef.current = messages.length;
      const el = threadRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, sending]);

  // Live 3-second sync polling so iPhone iMessages and background posting/buyer
  // updates show up automatically without refreshing.
  useEffect(() => {
    let alive = true;
    const poll = async () => {
      if (document.visibilityState !== "visible" || sending) return;
      try {
        const res = await fetch("/api/chat", { cache: "no-store" });
        if (!res.ok || !alive) return;
        const data = (await res.json()) as { messages?: WebChatMessage[] };
        if (alive && Array.isArray(data.messages)) {
          setMessages(data.messages);
        }
      } catch {
        // Ignore transient offline hiccups.
      }
    };
    const id = window.setInterval(() => {
      void poll();
    }, 3000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [sending]);

  const addFiles = (incoming: FileList | File[]) => {
    const next: PendingPhoto[] = [];
    for (const file of Array.from(incoming)) {
      if (photos.length + next.length >= 8) break;
      if (
        !file.type.startsWith("image/") &&
        !/\.(heic|heif|jpg|jpeg|png|webp|avif)$/i.test(file.name)
      ) {
        continue;
      }
      next.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        file,
        previewUrl: URL.createObjectURL(file),
      });
    }
    if (next.length > 0) {
      setPhotos((prev) => [...prev, ...next]);
    }
  };

  const removePhoto = (id: string) => {
    setPhotos((prev) => {
      const target = prev.find((p) => p.id === id);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((p) => p.id !== id);
    });
  };

  const send = async (overrideText?: string) => {
    if (sending) return;
    const text = (overrideText ?? draft).trim();
    const attached = overrideText ? [] : photos;
    if (!text && attached.length === 0) return;

    setError(null);
    setSending(true);
    const optimisticId = `opt-${Date.now()}`;
    const optimisticUrls = attached.map((p) => p.previewUrl);

    setMessages((prev) => [
      ...prev,
      {
        id: optimisticId,
        direction: "inbound",
        body: text,
        mediaUrls: optimisticUrls,
        createdAt: new Date().toISOString(),
      },
    ]);

    if (!overrideText) {
      setDraft("");
      setPhotos([]);
    }

    try {
      let res: Response;
      if (attached.length > 0) {
        const form = new FormData();
        form.append("body", text);
        form.append("mirrorToSms", String(mirrorToSms));
        for (const p of attached) {
          form.append("files", p.file, p.file.name || "photo.jpg");
        }
        res = await fetch("/api/chat", { method: "POST", body: form });
      } else {
        res = await fetch("/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ body: text, mirrorToSms }),
        });
      }

      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        messages?: WebChatMessage[];
        error?: string;
      };

      if (!res.ok || !data.ok) {
        setError(data.error || "Could not send message. Please try again.");
        setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
        if (!overrideText) setDraft(text);
        return;
      }

      for (const u of optimisticUrls) URL.revokeObjectURL(u);
      if (Array.isArray(data.messages)) {
        setMessages(data.messages);
      }
      router.refresh();
    } catch {
      setError("Network error while sending. Please try again.");
      setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
      if (!overrideText) setDraft(text);
    } finally {
      setSending(false);
      textareaRef.current?.focus();
    }
  };

  return (
    <section
      className={dragging ? "fchat-shell fchat-dragging" : "fchat-shell"}
      aria-label="Flock Chat"
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (e.dataTransfer.files?.length) addFiles(e.dataTransfer.files);
      }}
    >
      <header className="fchat-head">
        <div className="fchat-head-id">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/icon-lime.svg" alt="" width={34} height={34} className="fchat-avatar" />
          <div>
            <h1 className="fchat-title">Flock</h1>
            <p className="fchat-sub">
              {hasImessage
                ? `Synced live with iMessage (${phone})`
                : "Drop photos or text normally to list, reprice, and handle buyers"}
            </p>
          </div>
        </div>

        <div className="fchat-head-actions">
          {hasImessage && (
            <label className="fchat-mirror-toggle" title="Also send Flock replies to your iPhone iMessage">
              <input
                type="checkbox"
                checked={mirrorToSms}
                onChange={(e) => setMirrorToSms(e.target.checked)}
              />
              <span>Also ping iPhone</span>
            </label>
          )}
          <a href="sms:+19293649402" className="button button-sm button-quiet">
            Open in iMessage
          </a>
        </div>
      </header>

      <div ref={threadRef} className="fchat-thread" role="log" aria-live="polite">
        {messages.length === 0 ? (
          <div className="fchat-empty">
            <strong>Text Flock right here</strong>
            <p>
              Drop photos of anything you want to sell, ask what&apos;s live, check buyer messages,
              or adjust prices. Everything stays synced with your iPhone thread.
            </p>
            <div className="fchat-prompts">
              {QUICK_PROMPTS.map((q) => (
                <button
                  key={q}
                  type="button"
                  className="fchat-prompt-chip"
                  disabled={sending}
                  onClick={() => void send(q)}
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg) => {
            const isUser = msg.direction === "inbound";
            return (
              <div
                key={msg.id}
                className={isUser ? "fchat-row fchat-row-user" : "fchat-row fchat-row-flock"}
              >
                <div className={isUser ? "fchat-bubble fchat-bubble-user" : "fchat-bubble fchat-bubble-flock"}>
                  {msg.mediaUrls.length > 0 && (
                    <div className="fchat-media-grid">
                      {msg.mediaUrls.map((url, idx) => (
                        <a key={idx} href={url} target="_blank" rel="noreferrer" className="fchat-media-link">
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={url} alt="Uploaded item" className="fchat-media-img" />
                        </a>
                      ))}
                    </div>
                  )}
                  {msg.body && <p className="fchat-text">{renderLinkedText(msg.body)}</p>}
                </div>
                <span className="fchat-time">{formatMsgTime(msg.createdAt)}</span>
              </div>
            );
          })
        )}

        {sending && (
          <div className="fchat-row fchat-row-flock">
            <div className="fchat-bubble fchat-bubble-flock fchat-typing" aria-label="Flock is typing">
              <span />
              <span />
              <span />
            </div>
          </div>
        )}
      </div>

      {error && (
        <div className="fchat-error" role="alert">
          {error}
        </div>
      )}

      {photos.length > 0 && (
        <div className="fchat-tray" aria-label="Attached photos">
          {photos.map((p) => (
            <div key={p.id} className="fchat-tray-item">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={p.previewUrl} alt={p.file.name} />
              <button
                type="button"
                className="fchat-tray-remove"
                aria-label={`Remove ${p.file.name}`}
                onClick={() => removePhoto(p.id)}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}

      <form
        className="fchat-composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*,.heic,.heif"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files?.length) addFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <button
          type="button"
          className="fchat-attach"
          disabled={sending || photos.length >= 8}
          onClick={() => fileInputRef.current?.click()}
          title="Attach photos (JPG, PNG, HEIC)"
          aria-label="Attach photos"
        >
          +
        </button>

        <textarea
          ref={textareaRef}
          className="fchat-input"
          rows={1}
          placeholder="Message Flock or drop photos (HEIC supported)..."
          value={draft}
          disabled={sending}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={(e) => {
            const pastedFiles: File[] = [];
            for (const item of Array.from(e.clipboardData.items)) {
              if (item.kind === "file") {
                const f = item.getAsFile();
                if (f) pastedFiles.push(f);
              }
            }
            if (pastedFiles.length > 0) addFiles(pastedFiles);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />

        <button
          type="submit"
          className="fchat-send"
          disabled={sending || (!draft.trim() && photos.length === 0)}
        >
          {sending ? "..." : "Send"}
        </button>
      </form>
    </section>
  );
}
