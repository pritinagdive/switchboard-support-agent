import { Pool } from "pg";
import { config } from "./config";

// One pool per warm serverless instance. Neon's pooler endpoint handles fan-in.
const g = globalThis as unknown as { __pgPool?: Pool; __pgReady?: Promise<void> };

export function getPool(): Pool | null {
  if (!config.databaseUrl) return null;
  if (!g.__pgPool) {
    // TLS is configured explicitly (verified against public CAs) instead of via
    // sslmode/channel_binding URL params, whose libpq semantics pg is changing.
    const url = new URL(config.databaseUrl);
    const disable = url.searchParams.get("sslmode") === "disable";
    for (const k of ["sslmode", "channel_binding", "uselibpqcompat"]) url.searchParams.delete(k);
    g.__pgPool = new Pool({
      connectionString: url.toString(),
      max: 4,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 8_000,
      ssl: disable ? undefined : { rejectUnauthorized: true },
    });
    g.__pgPool.on("error", () => {
      /* idle client errors are recoverable; next query reconnects */
    });
  }
  return g.__pgPool;
}

const SCHEMA = `
create extension if not exists vector;
create table if not exists kb_chunks_v3 (
  id text primary key,
  doc_id text not null,
  title text not null,
  section text not null,
  tier text not null,
  updated text,
  content text not null,
  body text not null,
  tokens int not null,
  embed_model text not null,
  embedding vector(512) not null,
  tsv tsvector generated always as (
    setweight(to_tsvector('english', section), 'A') ||
    setweight(to_tsvector('english', body), 'B') ||
    setweight(to_tsvector('english', title), 'D')
  ) stored
);
create index if not exists kb3_tsv_idx on kb_chunks_v3 using gin (tsv);
create index if not exists kb3_tier_idx on kb_chunks_v3 (tier);
create index if not exists kb3_embedding_idx on kb_chunks_v3 using hnsw (embedding vector_cosine_ops);
create table if not exists kb_meta (key text primary key, value text not null);
create table if not exists verify_lockouts (
  email text primary key,
  failures int not null,
  locked_until timestamptz,
  updated_at timestamptz not null default now()
);
create table if not exists support_sessions (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
`;

export async function ensureSchema(pool: Pool) {
  if (!g.__pgReady) {
    g.__pgReady = (async () => {
      const c = await pool.connect();
      try {
        await c.query("select pg_advisory_lock(424242)");
        await c.query(SCHEMA);
      } finally {
        await c.query("select pg_advisory_unlock(424242)").catch(() => {});
        c.release();
      }
    })().catch((e) => {
      g.__pgReady = undefined;
      throw e;
    });
  }
  return g.__pgReady;
}
