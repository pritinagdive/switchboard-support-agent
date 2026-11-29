import fs from "node:fs";
import path from "node:path";
import { chunkDocument, type Chunk } from "./chunker";
import { getEmbedder, hashEmbedder, type Embedder } from "./embed";
import { cosine, fnv1a, terms, tokenize } from "./text";
import { ensureSchema, getPool } from "../db";

export interface ScoredChunk {
  chunk: Chunk;
  score: number;
}

export interface VectorStore {
  kind: "pgvector" | "memory";
  /** the embedder the index was built with (queries must use the same one) */
  embedder: Embedder;
  dense(q: number[], tiers: string[], k: number): Promise<ScoredChunk[]>;
  lexical(query: string, tiers: string[], k: number): Promise<ScoredChunk[]>;
  info(): { chunks: number; embedder: string; kind: string; indexVersion: string };
}

const CHUNKER_VERSION = "sections-v4";

export function loadCorpus(): Chunk[] {
  const dir = path.join(process.cwd(), "knowledge");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  return files.flatMap((f) => chunkDocument(f.replace(/\.md$/, ""), fs.readFileSync(path.join(dir, f), "utf8")));
}

function indexVersion(chunks: Chunk[], embedder: Embedder) {
  return `${CHUNKER_VERSION}:${embedder.id}:${fnv1a(chunks.map((c) => c.id + c.content).join("|")).toString(16)}`;
}

// ── in-memory store (BM25 + brute-force cosine) ──────────────────────────────
class MemoryStore implements VectorStore {
  kind = "memory" as const;
  embedder!: Embedder;
  private vecs: number[][] = [];
  private tf: Map<string, number>[] = [];
  private df = new Map<string, number>();
  private avgLen = 0;
  constructor(
    private chunks: Chunk[],
    private embedderId: string,
    private version: string,
  ) {}
  async build(embedder: Embedder) {
    this.embedder = embedder;
    this.vecs = await embedder.embed(
      this.chunks.map((c) => c.content),
      "document",
    );
    let total = 0;
    for (const c of this.chunks) {
      const t = [...terms(c.content), ...terms(`${c.title} ${c.section}`)];
      total += t.length;
      const m = new Map<string, number>();
      t.forEach((w) => m.set(w, (m.get(w) ?? 0) + 1));
      this.tf.push(m);
      for (const w of m.keys()) this.df.set(w, (this.df.get(w) ?? 0) + 1);
    }
    this.avgLen = total / Math.max(1, this.chunks.length);
    return this;
  }
  private allowed(c: Chunk, tiers: string[]) {
    return tiers.length === 0 || tiers.includes(c.tier);
  }
  async dense(q: number[], tiers: string[], k: number) {
    return this.chunks
      .map((chunk, i) => ({ chunk, score: cosine(q, this.vecs[i]) }))
      .filter((s) => this.allowed(s.chunk, tiers))
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }
  async lexical(query: string, tiers: string[], k: number) {
    const qt = [...new Set(terms(query))];
    const N = this.chunks.length;
    const k1 = 1.2,
      b = 0.75;
    const scored = this.chunks.map((chunk, i) => {
      const tf = this.tf[i];
      const len = [...tf.values()].reduce((s, x) => s + x, 0);
      let s = 0;
      for (const w of qt) {
        const f = tf.get(w) ?? 0;
        if (!f) continue;
        const idf = Math.log(1 + (N - (this.df.get(w) ?? 0) + 0.5) / ((this.df.get(w) ?? 0) + 0.5));
        s += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * len) / this.avgLen));
      }
      return { chunk, score: s };
    });
    const max = Math.max(1e-9, ...scored.map((s) => s.score));
    return scored
      .filter((s) => s.score > 0 && this.allowed(s.chunk, tiers))
      .map((s) => ({ ...s, score: s.score / max }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }
  info() {
    return { chunks: this.chunks.length, embedder: this.embedderId, kind: this.kind, indexVersion: this.version };
  }
}

// ── pgvector store ───────────────────────────────────────────────────────────
const toVec = (v: number[]) => `[${v.map((x) => x.toFixed(6)).join(",")}]`;

type Row = {
  id: string;
  doc_id: string;
  title: string;
  section: string;
  tier: string;
  updated: string;
  content: string;
  body: string;
  tokens: number;
  score: number;
};
const rowToChunk = (r: Row): Chunk => ({
  id: r.id,
  docId: r.doc_id,
  title: r.title,
  section: r.section,
  tier: r.tier,
  updated: r.updated,
  content: r.content,
  body: r.body,
  tokens: r.tokens,
});

class PgStore implements VectorStore {
  kind = "pgvector" as const;
  constructor(
    public embedder: Embedder,
    private count: number,
    private embedderId: string,
    private version: string,
  ) {}
  async dense(q: number[], tiers: string[], k: number) {
    const pool = getPool()!;
    const { rows } = await pool.query<Row>(
      `select id, doc_id, title, section, tier, updated, content, body, tokens,
              1 - (embedding <=> $1::vector) as score
         from kb_chunks_v3
        where ($2::text[] is null or tier = any($2))
        order by embedding <=> $1::vector
        limit $3`,
      [toVec(q), tiers.length ? tiers : null, k],
    );
    return rows.map((r) => ({ chunk: rowToChunk(r), score: Number(r.score) }));
  }
  async lexical(query: string, tiers: string[], k: number) {
    // OR-query over the raw tokens; Postgres applies its own english stemmer.
    const words = [...new Set(tokenize(query).filter((w) => /^[a-z0-9]{2,}$/.test(w)))];
    const extra = terms(query).filter((w) => /^[a-z0-9]{2,}$/.test(w));
    const q = [...new Set([...words, ...extra])].join(" | ");
    if (!q) return [];
    const pool = getPool()!;
    const { rows } = await pool.query<Row>(
      `with q as (select to_tsquery('english', $1) as tsq)
       select id, doc_id, title, section, tier, updated, content, body, tokens,
              ts_rank_cd(tsv, q.tsq, 32) as score
         from kb_chunks_v3, q
        where tsv @@ q.tsq and ($2::text[] is null or tier = any($2))
        order by score desc
        limit $3`,
      [q, tiers.length ? tiers : null, k],
    );
    const max = Math.max(1e-9, ...rows.map((r) => Number(r.score)));
    return rows.map((r) => ({ chunk: rowToChunk(r), score: Number(r.score) / max }));
  }
  info() {
    return { chunks: this.count, embedder: this.embedderId, kind: this.kind, indexVersion: this.version };
  }
}

async function buildPgStore(chunks: Chunk[], embedder: Embedder, version: string): Promise<PgStore> {
  const pool = getPool()!;
  await ensureSchema(pool);
  const meta = await pool.query<{ value: string }>(`select value from kb_meta where key = 'index_version'`);
  if (meta.rows[0]?.value !== version) {
    // (Re)index under an advisory lock so concurrent cold starts don't race.
    const vecs = await embedder.embed(
      chunks.map((c) => c.content),
      "document",
    );
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query("select pg_advisory_xact_lock(434343)");
      const again = await c.query<{ value: string }>(`select value from kb_meta where key = 'index_version'`);
      if (again.rows[0]?.value !== version) {
        await c.query("delete from kb_chunks_v3");
        for (let i = 0; i < chunks.length; i++) {
          const ch = chunks[i];
          await c.query(
            `insert into kb_chunks_v3 (id, doc_id, title, section, tier, updated, content, body, tokens, embed_model, embedding)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::vector)`,
            [ch.id, ch.docId, ch.title, ch.section, ch.tier, ch.updated, ch.content, ch.body, ch.tokens, embedder.id, toVec(vecs[i])],
          );
        }
        await c.query(
          `insert into kb_meta (key, value) values ('index_version', $1)
           on conflict (key) do update set value = excluded.value`,
          [version],
        );
      }
      await c.query("commit");
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
  const n = await pool.query<{ n: string }>("select count(*)::text as n from kb_chunks_v3");
  return new PgStore(embedder, Number(n.rows[0].n), embedder.id, version);
}

const g = globalThis as unknown as { __store?: Promise<VectorStore>; __storeError?: string };

/** Lazily builds (and if needed re-indexes) the store. Falls back to memory if Postgres is unreachable. */
export function getStore(): Promise<VectorStore> {
  if (!g.__store) {
    g.__store = (async () => {
      let embedder = getEmbedder();
      try {
        await embedder.embed(["warm-up"], "query");
      } catch (e) {
        console.error(`[rag] embedder ${embedder.id} unavailable (${(e as Error).message}); falling back to ${hashEmbedder.id}`);
        g.__storeError = `embedder fallback: ${(e as Error).message}`.slice(0, 200);
        embedder = hashEmbedder;
      }
      const chunks = loadCorpus();
      const version = indexVersion(chunks, embedder);
      if (getPool()) {
        try {
          return await buildPgStore(chunks, embedder, version);
        } catch (e) {
          g.__storeError = (e as Error).message;
          console.error("[rag] pgvector unavailable, using in-memory store:", g.__storeError);
        }
      }
      return new MemoryStore(chunks, embedder.id, version).build(embedder);
    })().catch((e) => {
      g.__store = undefined;
      throw e;
    });
  }
  return g.__store;
}

export const storeError = () => g.__storeError;
