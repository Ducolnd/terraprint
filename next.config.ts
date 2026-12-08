import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The editor is a client-side tool; Cache Components adds nothing here and warns under the Bun runtime.
  cacheComponents: false,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
