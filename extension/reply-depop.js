/**
 * Sends a single text reply on an open Depop conversation page (/messages/<id>/).
 *
 * Conservative on purpose: it only submits if a visible message textarea and an
 * enabled Send button are clearly present in the conversation pane. If Depop
 * changed its composer DOM or the session signed out, it reports needs_seller
 * rather than clicking an unknown button.
 */

function setNativeValue(el, value) {
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, "value");
  if (desc?.set) {
    desc.set.call(el, value);
  } else {
    el.value = value;
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function findComposer() {
  const candidates = [...document.querySelectorAll("textarea, input[type='text']")].filter((el) => {
    if (el.offsetParent === null || el.disabled || el.readOnly) return false;
    if (el.closest("nav, header")) return false;
    const hint = `${el.getAttribute("placeholder") ?? ""} ${el.getAttribute("aria-label") ?? ""}`.toLowerCase();
    return /message|reply|write|type|send/.test(hint) || el.tagName === "TEXTAREA";
  });
  return candidates[candidates.length - 1] ?? null;
}

function findSendButton(composer) {
  const form = composer.closest("form") ?? composer.parentElement?.parentElement ?? document;
  const buttons = [...form.querySelectorAll("button")].filter((b) => b.offsetParent !== null && !b.disabled);
  const byType = buttons.find((b) => b.getAttribute("type") === "submit");
  if (byType) return byType;
  return (
    buttons.find((b) => {
      const label = `${b.textContent ?? ""} ${b.getAttribute("aria-label") ?? ""}`.trim().toLowerCase();
      return /^(send|reply)$/.test(label) || /\bsend\b/.test(label);
    }) ?? null
  );
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type !== "depop-send-reply") return;

  (async () => {
    try {
      const text = String(message.text ?? "").trim();
      if (!text) {
        sendResponse({ ok: false, status: "failed", error: "Empty reply text." });
        return;
      }

      const composer = findComposer();
      if (!composer) {
        sendResponse({
          ok: false,
          status: "needs_seller",
          error: "Depop message input didn't appear — check login or send manually.",
        });
        return;
      }

      composer.focus();
      setNativeValue(composer, text);
      await new Promise((r) => setTimeout(r, 300));

      const button = findSendButton(composer);
      if (!button || button.disabled) {
        sendResponse({
          ok: false,
          status: "needs_seller",
          error: "Reply typed into Depop, but Send button wasn't enabled. Send manually in the node.",
        });
        return;
      }

      button.click();
      await new Promise((r) => setTimeout(r, 1200));

      // Verify composer cleared (strongest signal that React accepted and sent it).
      const stillHasText = String(composer.value ?? "").trim() === text;
      if (stillHasText) {
        sendResponse({
          ok: false,
          status: "needs_seller",
          error: "Clicked Send on Depop, but the draft text stayed in the box. Check the tab.",
        });
        return;
      }

      sendResponse({ ok: true, status: "done" });
    } catch (err) {
      sendResponse({
        ok: false,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();

  return true;
});
