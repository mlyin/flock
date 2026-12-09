import type { NextConfig } from "next";

const config: NextConfig = {
  // Docker runner copies .next/standalone; Vercel ignores this.
  output: "standalone",
  // sharp resizes photos and heic-convert decodes iPhone HEIC via libheif WASM;
  // neither should be webpack-bundled.
  serverExternalPackages: ["sharp", "heic-convert", "heic-decode"],
};

export default config;
