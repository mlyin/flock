import { describe, expect, it } from "vitest";
import {
  extractProductImageUrlsFromHtml,
  extractShopifyImages,
  isPrivateIpAddress,
  isReferencePhotoPath,
  isSafePublicUrl,
  parseProductPageDiscovery,
  shopifyProductJsonUrl,
} from "./reference-photos";

describe("reference-photos safety & URL parsing", () => {
  it("blocks localhost, private IPs, metadata endpoints, and non-HTTPS schemes", () => {
    expect(isPrivateIpAddress("127.0.0.1")).toBe(true);
    expect(isPrivateIpAddress("10.0.0.5")).toBe(true);
    expect(isPrivateIpAddress("169.254.169.254")).toBe(true);
    expect(isPrivateIpAddress("192.168.1.10")).toBe(true);
    expect(isPrivateIpAddress("172.16.0.1")).toBe(true);
    expect(isPrivateIpAddress("::1")).toBe(true);
    expect(isPrivateIpAddress("fe80::1")).toBe(true);
    expect(isPrivateIpAddress("8.8.8.8")).toBe(false);

    expect(isSafePublicUrl("http://currentbody.us/products/rf")).toBeNull();
    expect(isSafePublicUrl("https://localhost/admin")).toBeNull();
    expect(isSafePublicUrl("https://169.254.169.254/latest/meta-data/")).toBeNull();
    expect(isSafePublicUrl("https://192.168.0.1/")).toBeNull();
    expect(isSafePublicUrl("file:///etc/passwd")).toBeNull();
    expect(isSafePublicUrl("https://www.currentbody.us/products/rf")?.hostname).toBe(
      "www.currentbody.us"
    );
  });

  it("derives Shopify product JSON URLs from standard /products/<handle> paths", () => {
    expect(
      shopifyProductJsonUrl(
        "https://www.currentbody.us/products/currentbody-skin-radio-frequency-device?variant=123"
      )
    ).toBe("https://www.currentbody.us/products/currentbody-skin-radio-frequency-device.json");
    expect(shopifyProductJsonUrl("https://www.therabody.com/us/en-us/theraface-mask.html")).toBeNull();
  });

  it("extracts high-res product images from JSON-LD, OpenGraph, and Shopify JSON while skipping logos", () => {
    const html = `
      <html><head>
        <meta property="og:image" content="https://cdn.shopify.com/s/files/1/0016/files/hero_small.jpg" />
        <meta name="twitter:image" content="https://cdn.shopify.com/s/files/1/0016/files/brand-logo.png" />
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Product",
            "name": "CurrentBody RF Device",
            "image": [
              "https://www.currentbody.us/cdn/shop/files/rf-1.png?width=1920",
              {"@type": "ImageObject", "url": "https://www.currentbody.us/cdn/shop/files/rf-2.png?width=300"}
            ]
          }
        </script>
      </head><body></body></html>
    `;
    const urls = extractProductImageUrlsFromHtml(
      html,
      "https://www.currentbody.us/products/rf"
    );
    expect(urls).toEqual([
      "https://www.currentbody.us/cdn/shop/files/rf-1.png?width=1920",
      "https://www.currentbody.us/cdn/shop/files/rf-2.png?width=1400",
      "https://cdn.shopify.com/s/files/1/0016/files/hero.jpg",
    ]);

    const shopifyUrls = extractShopifyImages(
      {
        product: {
          images: [
            { src: "https://cdn.shopify.com/s/files/1/0016/files/a.png?v=1" },
            { src: "https://cdn.shopify.com/s/files/1/0016/files/a.png?v=2" },
            { src: "https://cdn.shopify.com/s/files/1/0016/files/b.jpg" },
          ],
        },
      },
      "https://www.currentbody.us"
    );
    expect(shopifyUrls).toHaveLength(2);
  });

  it("parses Gemini product page discovery and filters out resale marketplaces", () => {
    const parsed = parseProductPageDiscovery(`\`\`\`json
      {
        "productPages": [
          "https://www.currentbody.us/products/currentbody-skin-radio-frequency-device",
          "https://www.ebay.com/itm/123456789",
          "https://www.sephora.com/product/currentbody-rf"
        ],
        "sourceName": "CurrentBody"
      }
    \`\`\``);
    expect(parsed.sourceName).toBe("CurrentBody");
    expect(parsed.productPages).toEqual([
      "https://www.currentbody.us/products/currentbody-skin-radio-frequency-device",
      "https://www.sephora.com/product/currentbody-rf",
    ]);
  });

  it("recognizes attached website reference photo storage paths", () => {
    expect(isReferencePhotoPath("user-1/item-2/ref-abc123.jpg")).toBe(true);
    expect(isReferencePhotoPath("user-1/item-2/photo-abc123.jpg")).toBe(false);
    expect(isReferencePhotoPath(null)).toBe(false);
  });
});
