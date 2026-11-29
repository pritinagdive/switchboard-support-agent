import type { NextConfig } from "next";

// onnxruntime-node is loaded dynamically by transformers.js, so the tracer misses it:
// ship its JS and only the linux-x64 native runtime (other platforms are ~250 MB).
const ORT = [
  "./node_modules/onnxruntime-node/package.json",
  "./node_modules/onnxruntime-node/dist/**/*",
  "./node_modules/onnxruntime-node/bin/napi-v6/linux/x64/**/*",
  "./node_modules/onnxruntime-common/**/*",
];
// Retrieval models (bge embeddings + cross-encoder) and the policy corpus.
const RAG = ["./knowledge/**/*", "./models/Xenova/**/*", ...ORT];

const nextConfig: NextConfig = {
  // Each function ships only the models it uses (fetched by `npm run models` before
  // every build), keeping both well under the 250 MB function limit.
  outputFileTracingIncludes: {
    "/api/chat": RAG,
    "/api/health": RAG,
    "/api/session": RAG,
    // server-side neural TTS: Kokoro-82M int8 weights + its voice style files
    "/api/tts": ["./models/onnx-community/**/*", "./node_modules/kokoro-js/voices/**/*", ...ORT],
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
      "node_modules/@huggingface/transformers/.cache/**/*",
    ],
    // the tracer sees the shared ./models dir; keep each function to its own models
    "/api/chat": ["models/onnx-community/**/*", "node_modules/kokoro-js/voices/**/*"],
    "/api/health": ["models/onnx-community/**/*", "node_modules/kokoro-js/voices/**/*"],
    "/api/session": ["models/onnx-community/**/*", "node_modules/kokoro-js/voices/**/*"],
    "/api/tts": ["models/Xenova/**/*", "knowledge/**/*"],
  },
  serverExternalPackages: ["pg", "@huggingface/transformers", "onnxruntime-node", "kokoro-js"],
  turbopack: { root: __dirname },
};

export default nextConfig;
