import { describe, expect, it } from "vitest";
import { flockContactCardUrl, parseSendbluePayload, verifySendblueSignature } from "./sendblue";

describe("verifySendblueSignature", () => {
  it("matches exact signing secret in constant time", () => {
    expect(verifySendblueSignature("sec_abc123", "sec_abc123")).toBe(true);
    expect(verifySendblueSignature(" sec_abc123 ", "sec_abc123")).toBe(true);
    expect(verifySendblueSignature("sec_wrong", "sec_abc123")).toBe(false);
    expect(verifySendblueSignature("", "sec_abc123")).toBe(false);
    expect(verifySendblueSignature(null, "sec_abc123")).toBe(false);
  });
});

describe("parseSendbluePayload", () => {
  it("parses an inbound iMessage with photo attachment", () => {
    const parsed = parseSendbluePayload({
      content: "Alo pullover size M",
      is_outbound: false,
      message_handle: "99DCC379-DD76-4712-BA65-11EFB33B8CD6",
      from_number: "+16015948002",
      to_number: "+15122164639",
      media_url: "https://storage.googleapis.com/sendblue-media/photo.png",
      service: "iMessage",
    });

    expect(parsed).toEqual({
      sid: "sb:99DCC379-DD76-4712-BA65-11EFB33B8CD6",
      from: "+16015948002",
      to: "+15122164639",
      body: "Alo pullover size M",
      media: [
        {
          url: "https://storage.googleapis.com/sendblue-media/photo.png",
          contentType: "image/png",
        },
      ],
    });
  });

  it("ignores outbound echoes so we never reply to ourselves", () => {
    expect(
      parseSendbluePayload({
        content: "Text a photo...",
        is_outbound: true,
        message_handle: "OUT-123",
        from_number: "+15122164639",
        number: "+16015948002",
      })
    ).toEqual({ ignore: "outbound" });
  });

  it("ignores delivery status callbacks, empty payloads, and tapback reactions", () => {
    expect(
      parseSendbluePayload({
        content: "Photo",
        is_outbound: false,
        status: "DELIVERED",
        message_handle: "ST-1",
        from_number: "+16015948002",
        media_url: "https://storage.googleapis.com/sendblue-media/photo.png",
      })
    ).toEqual({ ignore: "status" });

    expect(
      parseSendbluePayload({
        content: "",
        is_outbound: false,
        status: "RECEIVED",
        message_handle: "EMPTY-1",
        from_number: "+16015948002",
      })
    ).toEqual({ ignore: "empty" });

    expect(
      parseSendbluePayload({
        content: 'Loved "Got your photo — identifying the item and checking prices now..."',
        is_outbound: false,
        status: "RECEIVED",
        message_handle: "TAP-1",
        from_number: "+16015948002",
      })
    ).toEqual({ ignore: "tapback" });
  });

  it("rejects non-HTTPS media URLs and missing handles", () => {
    const parsed = parseSendbluePayload({
      content: "hey",
      is_outbound: false,
      message_handle: "MSG-1",
      from_number: "6015948002",
      media_url: "http://insecure.example.com/a.jpg",
    });
    expect(parsed).toEqual({
      sid: "sb:MSG-1",
      from: "+16015948002",
      to: "",
      body: "hey",
      media: [],
    });
    expect(parseSendbluePayload({ content: "no handle", from_number: "+16015948002" })).toBeNull();
  });

  it("builds a clean HTTPS vCard URL ending in .vcf", () => {
    expect(flockContactCardUrl()).toMatch(/^https:\/\/.+\/flock\.vcf$/);
  });
});
