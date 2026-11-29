import { config } from "../config";
import { localRerank, RERANK_MODEL } from "./localModels";

// Second-stage reranking. Hybrid retrieval is a fast, recall-oriented first pass;
// a cross-encoder reads the query and each candidate passage TOGETHER, which is far
// better at "does this passage actually answer this question" than comparing two
// independently computed vectors. Its sigmoid score is also a usable relevance
// probability, which makes it the main input to grounding confidence.

export interface Reranker {
  id: string;
  score(query: string, passages: string[]): Promise<number[]>;
}

const local: Reranker = { id: `cross-encoder:${RERANK_MODEL.split("/")[1]}`, score: localRerank };

const voyage: Reranker = {
  id: "voyage:rerank-2.5",
  async score(query, passages) {
    const res = await fetch("https://api.voyageai.com/v1/rerank", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.voyageKey}` },
      body: JSON.stringify({ model: "rerank-2.5", query, documents: passages }),
    });
    if (!res.ok) throw new Error(`voyage rerank ${res.status}`);
    const json = (await res.json()) as { data: { index: number; relevance_score: number }[] };
    const out = new Array(passages.length).fill(0);
    for (const d of json.data) out[d.index] = d.relevance_score;
    return out;
  },
};

export function getReranker(): Reranker | null {
  if (config.reranker === "none") return null;
  if (config.reranker === "voyage" && config.voyageKey) return voyage;
  return local;
}
