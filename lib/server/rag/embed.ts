import { config } from "../config";
import { fnv1a, terms } from "./text";
import { BGE_QUERY_PREFIX, localEmbed } from "./localModels";

// Pluggable embeddings. All providers emit L2-normalised vectors of config.embedDim
// (512) so the pgvector column never changes shape; the provider id is stored next
// to every row and a mismatch triggers a re-index.

export interface Embedder {
  id: string;
  embed(texts: string[], kind: "document" | "query"): Promise<number[][]>;
  /** typical cosine range for a relevant hit, used to calibrate confidence */
  calibration: { lo: number; hi: number };
}

const normalise = (v: number[]) => {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
};

/**
 * Deterministic "hashed n-gram" embedding: unigrams + bigrams + character
 * trigrams, feature-hashed with a sign bit into 512 dims, log-tf weighted.
 * It is lexical-semantic rather than truly semantic, but with the domain synonym
 * map it handles paraphrase well enough for a policy corpus, costs nothing, needs
 * no network and is reproducible in tests.
 */
export const hashEmbedder: Embedder = {
  id: "local-hash-ngram-v2",
  calibration: { lo: 0.12, hi: 0.5 },
  async embed(texts) {
    const D = config.embedDim;
    return texts.map((text) => {
      const v = new Array(D).fill(0);
      const t = terms(text);
      const feats = new Map<string, number>();
      const add = (f: string, w: number) => feats.set(f, (feats.get(f) ?? 0) + w);
      t.forEach((w, i) => {
        add(`u:${w}`, 1);
        if (i + 1 < t.length) add(`b:${w}_${t[i + 1]}`, 0.6);
        if (w.length > 4) for (let j = 0; j + 3 <= w.length; j++) add(`c:${w.slice(j, j + 3)}`, 0.15);
      });
      for (const [f, tf] of feats) {
        const h = fnv1a(f);
        const sign = h & 1 ? 1 : -1;
        v[(h >>> 1) % D] += sign * (1 + Math.log(tf));
      }
      return normalise(v);
    });
  },
};

const voyageEmbedder: Embedder = {
  id: "voyage-3.5-lite@512",
  calibration: { lo: 0.35, hi: 0.75 },
  async embed(texts, kind) {
    const res = await fetch("https://api.voyageai.com/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.voyageKey}` },
      body: JSON.stringify({
        model: "voyage-3.5-lite",
        input: texts,
        input_type: kind,
        output_dimension: config.embedDim,
      }),
    });
    if (!res.ok) throw new Error(`voyage ${res.status}`);
    const json = (await res.json()) as { data: { embedding: number[] }[] };
    return json.data.map((d) => normalise(d.embedding));
  },
};

const openaiEmbedder: Embedder = {
  id: "openai-text-embedding-3-small@512",
  calibration: { lo: 0.25, hi: 0.65 },
  async embed(texts) {
    const res = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.openaiKey}` },
      body: JSON.stringify({ model: "text-embedding-3-small", input: texts, dimensions: config.embedDim }),
    });
    if (!res.ok) throw new Error(`openai ${res.status}`);
    const json = (await res.json()) as { data: { embedding: number[] }[] };
    return json.data.map((d) => normalise(d.embedding));
  },
};

/**
 * bge-small-en-v1.5 run in-process (ONNX int8). 384-d vectors are zero-padded to the
 * table's 512 dims — padding doesn't change cosine similarity of normalised vectors.
 * Queries get bge's retrieval instruction prefix; passages don't.
 */
export const bgeEmbedder: Embedder = {
  id: "bge-small-en-v1.5-q8",
  calibration: { lo: 0.55, hi: 0.85 },
  async embed(texts, kind) {
    const vecs = await localEmbed(kind === "query" ? texts.map((t) => BGE_QUERY_PREFIX + t) : texts);
    return vecs.map((v) => (v.length < config.embedDim ? [...v, ...new Array(config.embedDim - v.length).fill(0)] : v.slice(0, config.embedDim)));
  },
};

/** Preferred embedder from config. The store falls back to the hashed embedder if it can't load. */
export function getEmbedder(): Embedder {
  if (config.embeddingsProvider === "voyage" && config.voyageKey) return voyageEmbedder;
  if (config.embeddingsProvider === "openai" && config.openaiKey) return openaiEmbedder;
  if (config.embeddingsProvider === "hash") return hashEmbedder;
  return bgeEmbedder;
}
