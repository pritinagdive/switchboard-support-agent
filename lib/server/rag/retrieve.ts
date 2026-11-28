import { config } from "../config";
import { getEmbedder } from "./embed";
import { getStore } from "./store";
import { terms } from "./text";
import type { Chunk } from "./chunker";
import type { RetrievalHit } from "@/lib/shared/types";

export interface RetrievedChunk {
  ref: string;
  chunk: Chunk;
  dense: number;
  lexical: number;
  fused: number;
}

export interface RetrievalResult {
  query: string;
  tiers: string[];
  results: RetrievedChunk[];
  confidence: number;
  band: "high" | "medium" | "low";
  signals: { denseNorm: number; coverage: number; agreement: number };
  hits: RetrievalHit[];
  ms: number;
}

// Weight of the dense signal in the convex fusion. The local hashed embedder is
// noisier than lexical search on policy vocabulary, so it gets less say.
const weights = (id: string) =>
  id.startsWith("local") ? { dense: 0.25, lexical: 0.45, coverage: 0.3 } : { dense: 0.55, lexical: 0.3, coverage: 0.15 };

/**
 * Hybrid retrieval: dense (pgvector cosine) + lexical (Postgres FTS / BM25),
 * fused as a weighted sum of min-max-normalised dense score, lexical score and
 * per-chunk query-term coverage (not RRF: RRF throws
 * away score margins, and on policy vocabulary a decisive lexical margin is the
 * most useful signal we have), then scored for confidence.
 *
 * Confidence is NOT the fusion score (that is relative to the candidate set). It blends
 * three signals that each catch a different failure:
 *   denseNorm  – how close the best chunk is in embedding space, calibrated per embedder
 *   coverage   – share of the query's content terms that actually appear in the top chunks
 *                (catches "nearest neighbour exists but is about something else")
 *   agreement  – do dense and lexical agree on the winner? (catches one-sided flukes)
 */
export async function retrieve(
  query: string,
  opts: { tier?: string | null; k?: number; refOffset?: number } = {},
): Promise<RetrievalResult> {
  const t0 = performance.now();
  const store = await getStore();
  const embedder = getEmbedder();
  const k = opts.k ?? 4;
  const tiers = opts.tier ? ["all", opts.tier] : [];

  const w = weights(embedder.id);
  const qTermsAll = [...new Set(terms(query))];
  const [qv] = await embedder.embed([query], "query");
  const [dense, lexical] = await Promise.all([store.dense(qv, tiers, 24), store.lexical(query, tiers, 12)]);

  const byId = new Map<string, RetrievedChunk>();
  for (const d of dense) byId.set(d.chunk.id, { ref: "", chunk: d.chunk, dense: d.score, lexical: 0, fused: 0 });
  for (const l of lexical) {
    const cur = byId.get(l.chunk.id);
    if (cur) cur.lexical = l.score;
    else byId.set(l.chunk.id, { ref: "", chunk: l.chunk, dense: 0, lexical: l.score, fused: 0 });
  }
  const dMax = Math.max(1e-9, ...dense.map((d) => d.score));
  const dMin = Math.min(...dense.map((d) => d.score), dMax);
  const all = [...byId.values()];
  for (const r of all) {
    const dn = r.dense > 0 ? (r.dense - dMin) / Math.max(1e-9, dMax - dMin) : 0;
    // per-chunk query-term coverage acts as a cheap reranking feature
    const ct = new Set(terms(r.chunk.content));
    const cov = qTermsAll.length ? qTermsAll.filter((t) => ct.has(t)).length / qTermsAll.length : 0;
    r.fused = w.dense * dn + w.lexical * r.lexical + w.coverage * cov;
  }
  all.sort((a, b) => b.fused - a.fused);

  const top = all.slice(0, k);
  const offset = opts.refOffset ?? 0;
  top.forEach((r, i) => (r.ref = `S${offset + i + 1}`));

  // ── confidence ──
  const { lo, hi } = embedder.calibration;
  const bestDense = Math.max(0, ...top.slice(0, 2).map((r) => r.dense));
  const denseNorm = Math.min(1, Math.max(0, (bestDense - lo) / (hi - lo)));
  const qTerms = qTermsAll;
  const topTerms = new Set(terms(top.slice(0, 3).map((r) => r.chunk.content).join(" ")));
  const coverage = qTerms.length ? qTerms.filter((t) => topTerms.has(t)).length / qTerms.length : 0;
  const winner = top[0]?.chunk.id;
  const inDense = dense.slice(0, 3).some((d) => d.chunk.id === winner);
  const inLex = lexical.slice(0, 3).some((l) => l.chunk.id === winner);
  const agreement = inDense && inLex ? 1 : inDense || inLex ? 0.5 : 0;
  const confidence = top.length ? Number((0.45 * denseNorm + 0.4 * coverage + 0.15 * agreement).toFixed(3)) : 0;
  const band = confidence >= config.confidenceAnswer ? "high" : confidence >= config.confidenceEscalate ? "medium" : "low";

  const topIds = new Set(top.map((r) => r.chunk.id));
  const hits: RetrievalHit[] = all.slice(0, 8).map((r) => ({
    ref: topIds.has(r.chunk.id) ? r.ref : "—",
    docId: r.chunk.docId,
    section: r.chunk.section,
    tier: r.chunk.tier,
    dense: Number(r.dense.toFixed(3)),
    lexical: Number(r.lexical.toFixed(3)),
    fused: Number(r.fused.toFixed(3)),
    used: topIds.has(r.chunk.id),
  }));

  return {
    query,
    tiers,
    results: top,
    confidence,
    band,
    signals: { denseNorm: Number(denseNorm.toFixed(3)), coverage: Number(coverage.toFixed(3)), agreement },
    hits,
    ms: Math.round(performance.now() - t0),
  };
}
