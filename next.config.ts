import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Shipped with the API functions: the policy corpus (lazy indexing) and the local
  // embedding + reranker weights (fetched by `npm run models` before every build).
  outputFileTracingIncludes: {
    "/api/**": [
      "./knowledge/**/*",
      "./models/**/*",
      // loaded dynamically by transformers.js, so the tracer misses it: ship the JS and
      // only the linux-x64 native runtime (other platforms are ~250 MB we don't need)
      "./node_modules/onnxruntime-node/package.json",
      "./node_modules/onnxruntime-node/dist/**/*",
      "./node_modules/onnxruntime-node/bin/napi-v6/linux/x64/**/*",
      "./node_modules/onnxruntime-common/**/*",
    ],
  },
  // onnxruntime-node ships binaries for every platform (~290 MB); serverless runs on
  // linux-x64, so drop the rest to stay well under the 250 MB function limit.
  outputFileTracingExcludes: {
    "/api/**": [
      "node_modules/onnxruntime-node/bin/napi-v6/darwin/**/*",
      "node_modules/onnxruntime-node/bin/napi-v6/win32/**/*",
      "node_modules/onnxruntime-node/bin/napi-v6/linux/arm64/**/*",
      "node_modules/onnxruntime-web/**/*",
      "node_modules/@img/sharp-libvips-darwin*/**/*",
    ],
  },
  serverExternalPackages: ["pg", "@huggingface/transformers", "onnxruntime-node"],
  turbopack: { root: __dirname },
  // Cross-origin isolation unlocks SharedArrayBuffer, which lets the on-device voice
  // model (Kokoro, ONNX WebAssembly) run multi-threaded instead of on one core.
  // "credentialless" keeps cross-origin CORS fetches (model files) working.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Embedder-Policy", value: "credentialless" },
        ],
      },
    ];
  },
};

export default nextConfig;
