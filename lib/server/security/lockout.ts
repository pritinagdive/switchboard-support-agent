import { ensureSchema, getPool } from "../db";

// Per-ACCOUNT verification lockout. A per-session counter is not enough: opening a
// new session would reset it, and a 4-digit PIN has only 10,000 values. Failures are
// counted against the email address (whether or not it exists, so the lockout itself
// doesn't reveal which emails are customers) and persisted in Postgres when available.

export const MAX_FAILURES = 5;
export const LOCK_MINUTES = 15;

type Entry = { failures: number; lockedUntil: number };
const g = globalThis as unknown as { __lockouts?: Map<string, Entry> };
const mem = (g.__lockouts ??= new Map());

const key = (email: string) => email.trim().toLowerCase();

export async function lockState(email: string): Promise<{ locked: boolean; minutesLeft: number; failures: number }> {
  const k = key(email);
  const pool = getPool();
  let e: Entry | undefined;
  if (pool) {
    try {
      await ensureSchema(pool);
      const { rows } = await pool.query<{ failures: number; locked_until: Date | null }>(
        "select failures, locked_until from verify_lockouts where email = $1",
        [k],
      );
      if (rows[0]) e = { failures: rows[0].failures, lockedUntil: rows[0].locked_until?.getTime() ?? 0 };
    } catch {
      e = mem.get(k);
    }
  } else e = mem.get(k);
  const now = Date.now();
  if (!e) return { locked: false, minutesLeft: 0, failures: 0 };
  const locked = e.lockedUntil > now;
  return { locked, minutesLeft: locked ? Math.ceil((e.lockedUntil - now) / 60_000) : 0, failures: e.failures };
}

export async function recordFailure(email: string): Promise<{ locked: boolean; attemptsLeft: number }> {
  const k = key(email);
  const prev = await lockState(k);
  // a lock that has expired starts a fresh window
  const failures = (prev.locked || prev.failures < MAX_FAILURES ? prev.failures : 0) + 1;
  const lockedUntil = failures >= MAX_FAILURES ? Date.now() + LOCK_MINUTES * 60_000 : 0;
  mem.set(k, { failures, lockedUntil });
  const pool = getPool();
  if (pool) {
    await pool
      .query(
        `insert into verify_lockouts (email, failures, locked_until, updated_at) values ($1, $2, $3, now())
         on conflict (email) do update set failures = excluded.failures, locked_until = excluded.locked_until, updated_at = now()`,
        [k, failures, lockedUntil ? new Date(lockedUntil) : null],
      )
      .catch(() => {});
  }
  return { locked: lockedUntil > 0, attemptsLeft: Math.max(0, MAX_FAILURES - failures) };
}

export async function clearFailures(email: string) {
  const k = key(email);
  mem.delete(k);
  const pool = getPool();
  if (pool) await pool.query("delete from verify_lockouts where email = $1", [k]).catch(() => {});
}
