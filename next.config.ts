import type { NextConfig } from "next";

const config: NextConfig = {
  // Docker runner copies .next/standalone; Vercel ignores this.
  output: "standalone",
  // sharp resizes photos and heic-convert decodes iPhone HEIC via libheif WASM;
  // neither should be webpack-bundled.
  serverExternalPackages: ["sharp", "heic-convert", "heic-decode"],
  async headers() {
    return [
      {
        source: "/flock.vcf",
        headers: [
          { key: "Content-Type", value: "text/vcard; charset=utf-8" },
          { key: "Content-Disposition", value: 'inline; filename="Flock.vcf"' },
          { key: "Cache-Control", value: "public, max-age=86400" },
        ],
      },
    ];
  },
};

export default config;
