// Downloads the local embedding + reranker weights into ./models (idempotent: files
// already present are reused). Runs automatically before `next dev` and `next build`.
// Skip with SKIP_MODELS=1 (the app then falls back to hashed embeddings / no reranker).
if (process.env.SKIP_MODELS === "1") process.exit(0);
process.env.MODEL_DOWNLOAD = "on";
const { localEmbed, localRerank, EMBED_MODEL, RERANK_MODEL } = await import("../lib/server/rag/localModels");
const t0 = Date.now();
const [v] = await localEmbed(["warm-up"]);
const [s] = await localRerank("refund window", ["Pro annual charges can be refunded within 14 days."]);
const { synthesize, KOKORO_MODEL } = await import("../lib/server/tts/kokoro");
const audio = await synthesize("Ready.", "af_heart");
console.log(`models ready: ${EMBED_MODEL} (${v.length}-d), ${RERANK_MODEL} (score ${s.toFixed(3)}), ${KOKORO_MODEL} (${audio.samples.length} samples) in ${Date.now() - t0}ms`);
process.exit(0);
