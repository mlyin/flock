import { describe, expect, it } from "vitest";
import {
  computeTwilioSignature,
  extensionForMedia,
  isImageMedia,
  isPhoneAllowed,
  normalizePhone,
  parseTwilioPayload,
  twimlResponse,
  verifyTwilioSignature,
} from "./twilio";

describe("normalizePhone", () => {
  it("normalizes 10-digit US, 11-digit 1-prefixed, and E.164 numbers", () => {
    expect(normalizePhone("(646) 647-3304")).toBe("+16466473304");
    expect(normalizePhone("1-443-586-1836")).toBe("+14435861836");
    expect(normalizePhone("+16015948002")).toBe("+16015948002");
    expect(normalizePhone("+44 20 7946 0958")).toBe("+442079460958");
  });

  it("rejects empty or malformed numbers", () => {
    expect(normalizePhone("")).toBeNull();
    expect(normalizePhone("12345")).toBeNull();
    expect(normalizePhone("not-a-phone")).toBeNull();
  });
});

describe("isPhoneAllowed", () => {
  it("allows any number when allowlist is blank", () => {
    expect(isPhoneAllowed("+16466473304", "")).toBe(true);
    expect(isPhoneAllowed("+16466473304", undefined)).toBe(true);
  });

  it("enforces normalized E.164 allowlist entries", () => {
    const env = "(601) 594-8002, +16466473304";
    expect(isPhoneAllowed("+16015948002", env)).toBe(true);
    expect(isPhoneAllowed("646-647-3304", env)).toBe(true);
    expect(isPhoneAllowed("+12125550199", env)).toBe(false);
  });
});

describe("Twilio webhook signature verification", () => {
  // Official Twilio signature test vector from Twilio security docs.
  const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
  const params = {
    CallSid: "CA1234567890ABCDE",
    Caller: "+14158675309",
    Digits: "1234",
    From: "+14158675309",
    To: "+18005551212",
  };
  const authToken = "12345";
  const expectedSig = "RSOYDt4T1cUTdK1PDd93/VVr8B8=";

  it("matches Twilio's documented HMAC-SHA1 vector", () => {
    expect(computeTwilioSignature(url, params, authToken)).toBe(expectedSig);
    expect(verifyTwilioSignature(url, params, expectedSig, authToken)).toBe(true);
  });

  it("rejects tampered params, URL, token, or missing signature", () => {
    expect(verifyTwilioSignature(url, { ...params, Body: "injected" }, expectedSig, authToken)).toBe(false);
    expect(verifyTwilioSignature("https://evil.com/myapp.php", params, expectedSig, authToken)).toBe(false);
    expect(verifyTwilioSignature(url, params, expectedSig, "wrong-token")).toBe(false);
    expect(verifyTwilioSignature(url, params, null, authToken)).toBe(false);
  });
});

describe("parseTwilioPayload", () => {
  it("parses multi-photo MMS payloads", () => {
    const parsed = parseTwilioPayload({
      MessageSid: "SM12345",
      From: "+16015948002",
      To: "+16466473304",
      Body: "  Alo pullover size M  ",
      NumMedia: "2",
      MediaUrl0: "https://api.twilio.com/media/0",
      MediaContentType0: "image/jpeg",
      MediaUrl1: "https://api.twilio.com/media/1",
      MediaContentType1: "image/png",
    });

    expect(parsed).toEqual({
      sid: "SM12345",
      from: "+16015948002",
      to: "+16466473304",
      body: "Alo pullover size M",
      media: [
        { url: "https://api.twilio.com/media/0", contentType: "image/jpeg" },
        { url: "https://api.twilio.com/media/1", contentType: "image/png" },
      ],
    });
  });

  it("returns null when required fields are missing", () => {
    expect(parseTwilioPayload({ Body: "hi" })).toBeNull();
  });
});

describe("media and TwiML helpers", () => {
  it("maps media types cleanly", () => {
    expect(isImageMedia("image/jpeg")).toBe(true);
    expect(isImageMedia("video/mp4")).toBe(false);
    expect(extensionForMedia("image/png; charset=binary")).toBe(".png");
    expect(extensionForMedia("image/heic")).toBe(".heic");
  });

  it("escapes XML special characters in TwiML", async () => {
    const res = twimlResponse('Ask $80 <Depop & "FB">');
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/xml");
    const xml = await res.text();
    expect(xml).toContain("Ask $80 &lt;Depop &amp; &quot;FB&quot;&gt;");
  });

  it("returns an empty Response element when no immediate reply is given", async () => {
    const xml = await twimlResponse(null).text();
    expect(xml).toContain("<Response/>");
  });
});
