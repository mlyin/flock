import { describe, expect, it } from "vitest";
import { isHeicBuffer, isHeicImage, normalizeImageUpload } from "./heic";

describe("HEIC detection and normalization", () => {
  it("detects HEIC via ISO BMFF ftyp magic bytes", () => {
    const heicHeader = Buffer.from([
      0x00, 0x00, 0x00, 0x18,
      0x66, 0x74, 0x79, 0x70, // ftyp
      0x68, 0x65, 0x69, 0x63, // heic
      0x00, 0x00, 0x00, 0x00,
    ]);
    const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

    expect(isHeicBuffer(heicHeader)).toBe(true);
    expect(isHeicBuffer(jpegHeader)).toBe(false);
    expect(isHeicImage(heicHeader, "application/octet-stream", "upload.bin")).toBe(true);
  });

  it("detects HEIC via MIME type or filename extension", () => {
    const dummy = Buffer.from("0123456789abcdef");
    expect(isHeicImage(dummy, "image/heic", "photo.bin")).toBe(true);
    expect(isHeicImage(dummy, "image/heif; charset=binary", "photo.bin")).toBe(true);
    expect(isHeicImage(dummy, "application/octet-stream", "IMG_1234.HEIC?token=1")).toBe(true);
    expect(isHeicImage(dummy, "image/jpeg", "IMG_1234.jpg")).toBe(false);
  });

  it("passes non-HEIC JPEG/PNG/WebP uploads through untouched", async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const out = await normalizeImageUpload(pngBytes, "image/png", "shirt.png");
    expect(out.converted).toBe(false);
    expect(out.contentType).toBe("image/png");
    expect(out.ext).toBe(".png");
    expect(out.data.equals(pngBytes)).toBe(true);
  });
});
