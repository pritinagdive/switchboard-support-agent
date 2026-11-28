import { ensureSchema, getPool } from "../db";
import type { CustomerCard, HistoryItem, TurnMetrics } from "@/lib/shared/types";
import type { MockContract, MockSubscription } from "../tools/mockData";

// One session = one caller, regardless of channel. Chat and voice turns append to
// the same history and share verified identity, so a caller can verify by voice
// and continue in chat (or vice versa) without repeating themselves.

export interface PendingAction {
  action: string;
  /** server-computed parameters from the dry run; the confirmed action uses these, never model input */
  params: Record<string, unknown>;
  summary: string;
  createdAt: number;
  /** turn that produced the preview; confirmation must come in a later caller turn */
  turnId: string;
  /** passed to the (real) backend so a retried or duplicated confirmation can't execute twice */
  idempotencyKey: string;
}

export interface SessionState {
  id: string;
  createdAt: number;
  updatedAt: number;
  customer?: CustomerCard & { customerId: string };
  verifyAttempts: number;
  facts: {
    subscription?: MockSubscription;
    contract?: MockContract;
    subscriptionCheckedAt?: number;
    contractCheckedAt?: number;
    guideTier?: string;
  };
  pendingAction?: PendingAction;
  /** request the caller made before verifying, resumed after verification (fallback engine) */
  openRequest?: { action: string; params: Record<string, unknown>; query: string };
  history: HistoryItem[];
  tickets: { id: string; queue: string; reason: string; ts: number }[];
  actions: { id: string; action: string; status: string; ts: number }[];
  /** results of executed actions by idempotency key (replayed instead of re-executed) */
  idempotency?: Record<string, unknown>;
  /** rolling summary of turns that fell out of the LLM window */
  summary?: string;
  totals: TurnMetrics & { turns: number };
}

export const newSession = (id: string): SessionState => ({
  id,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  verifyAttempts: 0,
  facts: {},
  history: [],
  tickets: [],
  actions: [],
  totals: { turns: 0, latencyMs: 0, ttftMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, llmCalls: 0, toolCalls: 0 },
});

const g = globalThis as unknown as { __sessions?: Map<string, SessionState> };
const mem = (g.__sessions ??= new Map());

export async function loadSession(id: string): Promise<SessionState> {
  const pool = getPool();
  if (pool) {
    try {
      await ensureSchema(pool);
      const { rows } = await pool.query<{ data: SessionState }>("select data from support_sessions where id = $1", [id]);
      if (rows[0]) return { ...newSession(id), ...rows[0].data };
    } catch (e) {
      console.error("[session] postgres read failed, using memory", (e as Error).message);
    }
  }
  return mem.get(id) ?? newSession(id);
}

export async function saveSession(s: SessionState) {
  s.updatedAt = Date.now();
  // keep the stored transcript bounded
  if (s.history.length > 200) s.history = s.history.slice(-200);
  mem.set(s.id, s);
  const pool = getPool();
  if (!pool) return;
  try {
    await pool.query(
      `insert into support_sessions (id, data, updated_at) values ($1, $2, now())
       on conflict (id) do update set data = excluded.data, updated_at = now()`,
      [s.id, JSON.stringify(s)],
    );
  } catch (e) {
    console.error("[session] postgres write failed (kept in memory)", (e as Error).message);
  }
}

export async function deleteSession(id: string) {
  mem.delete(id);
  const pool = getPool();
  if (pool) await pool.query("delete from support_sessions where id = $1", [id]).catch(() => {});
}
