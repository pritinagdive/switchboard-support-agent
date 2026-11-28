import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The policy corpus is read from disk at runtime (lazy ingest), so ship it with the API routes.
  outputFileTracingIncludes: {
    "/api/**": ["./knowledge/**/*"],
  },
  serverExternalPackages: ["pg"],
  turbopack: { root: __dirname },
};

export default nextConfig;
