import path from "node:path";
import { env, pipeline, AutoTokenizer, AutoModelForSequenceClassification, type FeatureExtractionPipeline } from "@huggingface/transformers";

// Open-source models run in-process via transformers.js (ONNX, int8-quantised):
//   • embeddings: BAAI bge-small-en-v1.5 (384-d, strong on retrieval benchmarks for its size)
//   • reranker:   ms-marco-MiniLM-L-6-v2 cross-encoder (scores query+passage jointly)
// Weights are fetched once by `npm run models` (also run before `next build`) into
// ./models and shipped with the serverless function, so production never downloads
// at request time.

export const EMBED_MODEL = "Xenova/bge-small-en-v1.5";
export const RERANK_MODEL = "Xenova/ms-marco-MiniLM-L-6-v2";
/** bge expects this instruction on queries (not on passages) */
export const BGE_QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";

env.cacheDir = path.join(process.cwd(), "models");
env.allowRemoteModels = process.env.MODEL_DOWNLOAD === "on";

const g = globalThis as unknown as {
  __embedPipe?: Promise<FeatureExtractionPipeline>;
  __rerank?: Promise<{ tok: Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>; model: Awaited<ReturnType<typeof AutoModelForSequenceClassification.from_pretrained>> }>;
};

export function embedPipe() {
  g.__embedPipe ??= pipeline("feature-extraction", EMBED_MODEL, { dtype: "q8" }) as Promise<FeatureExtractionPipeline>;
  return g.__embedPipe;
}

export async function localEmbed(texts: string[]): Promise<number[][]> {
  const pipe = await embedPipe();
  const out = await pipe(texts, { pooling: "cls", normalize: true });
  return out.tolist() as number[][];
}

function reranker() {
  g.__rerank ??= (async () => ({
    tok: await AutoTokenizer.from_pretrained(RERANK_MODEL),
    model: await AutoModelForSequenceClassification.from_pretrained(RERANK_MODEL, { dtype: "q8" }),
  }))();
  return g.__rerank;
}

/** Cross-encoder relevance in 0..1 (sigmoid of the logit) for each passage. */
export async function localRerank(query: string, passages: string[]): Promise<number[]> {
  if (!passages.length) return [];
  const { tok, model } = await reranker();
  const inputs = tok(new Array(passages.length).fill(query), { text_pair: passages, padding: true, truncation: true, max_length: 512 });
  const { logits } = await model(inputs);
  return (logits.tolist() as number[][]).map((row) => 1 / (1 + Math.exp(-row[0])));
}
