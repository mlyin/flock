/**
 * Pure helpers for discovering and extracting official website product
 * reference photos (zero DB / network dependencies — fast to unit-test).
 */

const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
]);

/** True if an IPv4 or IPv6 literal is private, loopback, link-local, or reserved. */
export function isPrivateIpAddress(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!clean) return true;

  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1)
  const mapped = clean.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  const v4Candidate = mapped ? mapped[1] : clean;

  const v4 = v4Candidate.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  // IPv6 loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10)
  if (clean === "::1" || clean === "::" || clean === "0:0:0:0:0:0:0:1") return true;
  if (/^(fc|fd|fe[89ab])[0-9a-f]{0,2}:/i.test(clean)) return true;

  return false;
}

/** Validate that a URL is safe public HTTPS (blocks SSRF targets & non-web schemes). */
export function isSafePublicUrl(rawUrl: string): URL | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  let trimmed = rawUrl.trim();
  if (trimmed.startsWith("//")) trimmed = `https:${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== "443") return null;

  const host = parsed.hostname.toLowerCase();
  if (!host || !host.includes(".")) return null;
  if (BLOCKED_HOSTS.has(host)) return null;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) {
    return null;
  }
  if (isPrivateIpAddress(host)) return null;

  return parsed;
}

/**
 * Derive a Shopify Storefront `/products/<handle>.json` URL when a product page
 * matches the standard Shopify `/products/<handle>` route.
 */
export function shopifyProductJsonUrl(pageUrl: string): string | null {
  const parsed = isSafePublicUrl(pageUrl);
  if (!parsed) return null;
  const m = parsed.pathname.match(/^(?:\/[a-z]{2}(?:-[a-z]{2})?)?(\/products\/[^/?#]+?)\/?$/i);
  if (!m) return null;
  const handlePath = m[1].replace(/\.json$/i, "");
  return `${parsed.origin}${handlePath}.json`;
}

const SKIP_IMAGE_RE =
  /(\.svg(?:\?|$)|\.gif(?:\?|$)|\.ico(?:\?|$)|favicon|sprite|logo|wordmark|badge|payment|visa|mastercard|amex|paypal|klarna|afterpay|shop-?pay|apple-?pay|avatar|placeholder|blank\.|pixel|tracker|analytics|flag|icon[_/-]|social[_/-]|facebook\.com\/tr|1x1)/i;

/** Normalize a candidate image URL, upgrading tiny CDN thumbnails where safe. */
export function normalizeCandidateImageUrl(raw: string, baseUrl: string): string | null {
  if (!raw || typeof raw !== "string") return null;
  let candidate = raw.trim().replace(/&amp;/g, "&");
  if (!candidate || candidate.startsWith("data:") || candidate.startsWith("blob:")) return null;

  let resolved: URL;
  try {
    resolved = new URL(candidate, baseUrl);
  } catch {
    return null;
  }

  if (resolved.protocol === "http:") resolved.protocol = "https:";
  const safe = isSafePublicUrl(resolved.toString());
  if (!safe) return null;

  let href = safe.toString();
  if (SKIP_IMAGE_RE.test(href)) return null;

  // Upgrade common Shopify small thumbnail suffixes (_pico, _icon, _thumb, _small, _compact, _100x, etc.)
  if (/cdn\.shopify\.com|\/cdn\/shop\//i.test(href)) {
    href = href.replace(/_(pico|icon|thumb|small|compact|medium|\d{2,3}x\d{0,3})(\.(?:jpe?g|png|webp))/i, "$2");
    if (safe.searchParams.has("width")) {
      const w = Number(safe.searchParams.get("width"));
      if (Number.isFinite(w) && w > 0 && w < 800) {
        const u = new URL(href);
        u.searchParams.set("width", "1400");
        href = u.toString();
      }
    }
  }

  return href;
}

/** Canonical dedupe key ignoring cache-buster / width query params. */
function canonicalImageKey(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    return `${u.hostname.toLowerCase()}${u.pathname}`;
  } catch {
    return urlStr;
  }
}

/** Extract high-res image URLs from a Shopify `/products/<handle>.json` payload. */
export function extractShopifyImages(payload: unknown, baseUrl: string): string[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  const product = (root.product ?? root) as Record<string, unknown>;
  const images = Array.isArray(product.images) ? product.images : [];
  const seen = new Set<string>();
  const out: string[] = [];

  for (const entry of images) {
    const src =
      typeof entry === "string"
        ? entry
        : entry && typeof entry === "object" && typeof (entry as { src?: unknown }).src === "string"
          ? ((entry as { src: string }).src)
          : null;
    if (!src) continue;
    const norm = normalizeCandidateImageUrl(src, baseUrl);
    if (!norm) continue;
    const key = canonicalImageKey(norm);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
  }
  return out;
}

function collectImageStringsFromJsonLd(node: unknown, out: string[]): void {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const item of node) collectImageStringsFromJsonLd(item, out);
    return;
  }
  if (typeof node !== "object") return;
  const obj = node as Record<string, unknown>;

  const rawType = obj["@type"];
  const types = Array.isArray(rawType) ? rawType : rawType ? [rawType] : [];
  const isProduct = types.some(
    (t) => typeof t === "string" && /\b(Product|ProductGroup|IndividualProduct)\b/i.test(t)
  );

  if (isProduct && obj.image) {
    const imgs = Array.isArray(obj.image) ? obj.image : [obj.image];
    for (const img of imgs) {
      if (typeof img === "string") {
        out.push(img);
      } else if (img && typeof img === "object") {
        const imgObj = img as Record<string, unknown>;
        if (typeof imgObj.url === "string") out.push(imgObj.url);
        else if (typeof imgObj.contentUrl === "string") out.push(imgObj.contentUrl);
      }
    }
  }

  if (obj["@graph"]) collectImageStringsFromJsonLd(obj["@graph"], out);
  if (obj.hasVariant) collectImageStringsFromJsonLd(obj.hasVariant, out);
  if (obj.mainEntity) collectImageStringsFromJsonLd(obj.mainEntity, out);
}

/**
 * Extract product reference image URLs from a product page's HTML in priority
 * order: JSON-LD Product schema → OpenGraph/Twitter → product CDN gallery URLs.
 */
export function extractProductImageUrlsFromHtml(html: string, pageUrl: string): string[] {
  if (!html) return [];
  const rawCandidates: string[] = [];

  // 1. JSON-LD <script type="application/ld+json">
  const ldRe = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = ldRe.exec(html)) !== null) {
    const body = m[1]?.trim();
    if (!body) continue;
    try {
      const parsed = JSON.parse(body);
      collectImageStringsFromJsonLd(parsed, rawCandidates);
    } catch {
      // Ignore malformed JSON-LD blocks on messy retail pages
    }
  }

  // 2. OpenGraph & Twitter image meta tags
  const metaRe = /<meta\s+[^>]*>/gi;
  while ((m = metaRe.exec(html)) !== null) {
    const tag = m[0];
    if (!/(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image(?::src)?)["']/i.test(tag)) {
      continue;
    }
    const content = tag.match(/content=["']([^"']+)["']/i)?.[1];
    if (content) rawCandidates.push(content);
  }

  // 3. Fallback: embedded high-res CDN product image URLs (Shopify / Scene7 / Cloudinary / Demandware / Amazon)
  if (rawCandidates.length < 4) {
    const cdnRe =
      /https?:\/\/[^\s"'<>\\]+(?:cdn\.shopify\.com\/s\/files|\/cdn\/shop\/files|images\.ctfassets\.net|scene7\.com\/is\/image|m\.media-amazon\.com\/images\/I|pisces\.bbystatic\.com\/image2|sephora\.com\/productimages|media\.ulta\.com\/i\/ulta)[^\s"'<>\\]*(?:\.(?:jpe?g|png|webp)|\/images\/I\/[A-Za-z0-9._%-]+\.jpg)[^\s"'<>\\]*/gi;
    const matches = html.match(cdnRe) ?? [];
    for (const url of matches.slice(0, 24)) {
      rawCandidates.push(url.replace(/\\u0026/g, "&").replace(/\\\//g, "/"));
    }
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawCandidates) {
    const norm = normalizeCandidateImageUrl(raw, pageUrl);
    if (!norm) continue;
    const key = canonicalImageKey(norm);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
    if (out.length >= 12) break;
  }

  return out;
}

const RESALE_MARKETPLACE_HOSTS =
  /(^|\.)(ebay\.com|facebook\.com|fb\.com|poshmark\.com|depop\.com|mercari\.com|grailed\.com|vinted\.com|pinterest\.com|youtube\.com|youtu\.be|tiktok\.com|instagram\.com|reddit\.com)$/i;

/** Parse Gemini grounded JSON output for official brand & retailer product pages. */
export function parseProductPageDiscovery(raw: string): {
  productPages: string[];
  directImageUrls: string[];
  sourceName: string | null;
} {
  const empty = { productPages: [], directImageUrls: [], sourceName: null };
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return empty;

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return empty;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return empty;
  }

  const pages: string[] = [];
  const seenPages = new Set<string>();
  const rawPages = Array.isArray(parsed.productPages)
    ? parsed.productPages
    : Array.isArray(parsed.product_pages)
      ? parsed.product_pages
      : [];

  for (const item of rawPages) {
    if (typeof item !== "string") continue;
    const safe = isSafePublicUrl(item);
    if (!safe) continue;
    if (RESALE_MARKETPLACE_HOSTS.test(safe.hostname)) continue;
    const href = safe.toString();
    if (!seenPages.has(href)) {
      seenPages.add(href);
      pages.push(href);
    }
  }

  const directImages: string[] = [];
  const seenImgs = new Set<string>();
  const rawImgs = Array.isArray(parsed.directImageUrls)
    ? parsed.directImageUrls
    : Array.isArray(parsed.imageUrls)
      ? parsed.imageUrls
      : [];

  for (const item of rawImgs) {
    if (typeof item !== "string") continue;
    const norm = normalizeCandidateImageUrl(item, "https://example.com");
    if (!norm) continue;
    const key = canonicalImageKey(norm);
    if (!seenImgs.has(key)) {
      seenImgs.add(key);
      directImages.push(norm);
    }
  }

  const sourceName =
    typeof parsed.sourceName === "string" && parsed.sourceName.trim()
      ? parsed.sourceName.trim().slice(0, 80)
      : null;

  return {
    productPages: pages.slice(0, 5),
    directImageUrls: directImages.slice(0, 8),
    sourceName,
  };
}

/** True when a storage path belongs to an attached website reference photo. */
export function isReferencePhotoPath(storagePath: string | null | undefined): boolean {
  if (!storagePath) return false;
  const base = storagePath.split("/").pop() ?? "";
  return base.startsWith("ref-");
}
