import { extensionForMedia } from "./twilio";

/**
 * Automatic iPhone HEIC/HEIF -> JPEG conversion for both iMessage/MMS intake
 * and browser photo uploads.
 *
 * Converting HEIC -> JPEG once at ingest solves three constraints together:
 *   1. Supabase Storage `photos` bucket only accepts web-safe image types.
 *   2. Windows/Chrome browsers and marketplace sell forms (Depop, eBay,
 *      Poshmark, Mercari, Grailed, Vinted, FB Marketplace) reliably accept JPEG.
 *   3. `sharp` prebuilt Linux binaries on Vercel ship without libheif.
 */

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"]);

/** Detect ISO BMFF HEIC/HEIF containers by bytes 4..12 (`ftyp` + brand). */
export function isHeicBuffer(buf: Buffer): boolean {
  if (buf.byteLength < 12) return false;
  if (buf.toString("ascii", 4, 8) !== "ftyp") return false;
  const major = buf.toString("ascii", 8, 12).toLowerCase();
  if (HEIC_BRANDS.has(major)) return true;
  // Check compatible brands (bytes 16..min(64, len) in 4-byte chunks)
  const limit = Math.min(buf.byteLength - 4, 64);
  for (let offset = 16; offset <= limit; offset += 4) {
    const brand = buf.toString("ascii", offset, offset + 4).toLowerCase();
    if (HEIC_BRANDS.has(brand)) return true;
  }
  return false;
}

export function isHeicImage(
  buf: Buffer,
  contentType?: string | null,
  filenameOrUrl?: string | null
): boolean {
  const mime = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (mime === "image/heic" || mime === "image/heif" || mime === "image/heic-sequence" || mime === "image/heif-sequence") {
    return true;
  }
  const cleanName = (filenameOrUrl ?? "").split("?")[0].toLowerCase();
  if (cleanName.endsWith(".heic") || cleanName.endsWith(".heif")) {
    return true;
  }
  return isHeicBuffer(buf);
}

export type NormalizedImage = {
  data: Buffer;
  contentType: string;
  ext: string;
  converted: boolean;
};

/**
 * Convert HEIC/HEIF bytes into a standard JPEG buffer; pass JPEG/PNG/WebP/AVIF
 * through unchanged.
 */
export async function normalizeImageUpload(
  data: Buffer,
  contentType?: string | null,
  filenameOrUrl?: string | null
): Promise<NormalizedImage> {
  if (isHeicImage(data, contentType, filenameOrUrl)) {
    const { default: convert } = await import("heic-convert");

    const converted = await convert({
      buffer: data,
      format: "JPEG",
      quality: 0.9,
    });
    const jpegBuf = Buffer.isBuffer(converted)
      ? converted
      : converted instanceof Uint8Array
        ? Buffer.from(converted.buffer, converted.byteOffset, converted.byteLength)
        : Buffer.from(converted);

    return {
      data: jpegBuf,
      contentType: "image/jpeg",
      ext: ".jpg",
      converted: true,
    };
  }

  const cleanMime = (contentType ?? "image/jpeg").split(";")[0].trim().toLowerCase();
  const safeMime =
    cleanMime === "image/png" ||
    cleanMime === "image/webp" ||
    cleanMime === "image/avif" ||
    cleanMime === "image/jpeg"
      ? cleanMime
      : "image/jpeg";

  return {
    data,
    contentType: safeMime,
    ext: extensionForMedia(safeMime),
    converted: false,
  };
}
