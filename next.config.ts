import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Browser panels need the backend address and publishable key at build time (Amplify skill, backend-page-with-login §4).
  // Separate names keep the server's runtime AMPLIFY_BACKEND_* reads from being replaced by build-time values.
  env: {
    MUDLEASE_BACKEND_URL: process.env.AMPLIFY_BACKEND_URL,
    MUDLEASE_PUBLISHABLE_KEY: process.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY,
  },
  cacheComponents: true,
  partialPrefetching: true,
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
