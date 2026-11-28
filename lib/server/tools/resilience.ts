import type { ChaosSettings } from "@/lib/shared/types";

// Tool-call resilience: timeout → retry with jittered exponential backoff →
// per-tool circuit breaker. Chaos settings inject faults at the same seam a
// real upstream failure would surface, so the recovery path is the real one.

export class ToolFailure extends Error {
  constructor(
    message: string,
    public kind: "transient" | "timeout" | "circuit_open" | "fatal",
  ) {
    super(message);
  }
}

interface Breaker {
  failures: number;
  openUntil: number;
}
const g = globalThis as unknown as { __breakers?: Map<string, Breaker> };
const breakers = (g.__breakers ??= new Map());

const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 20_000;
const TOOL_TIMEOUT_MS = 2_500;
const MAX_ATTEMPTS = 3;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function breakerState(name: string) {
  const b = breakers.get(name);
  if (!b) return "closed";
  return b.openUntil > Date.now() ? "open" : b.failures > 0 ? "half-open" : "closed";
}

export async function callWithResilience<T>(
  name: string,
  fn: () => Promise<T>,
  opts: { chaos: ChaosSettings; onRetry?: (attempt: number, err: string) => void; signal?: AbortSignal; pure?: boolean; maxAttempts?: number },
): Promise<{ value: T; attempts: number }> {
  const b = breakers.get(name) ?? { failures: 0, openUntil: 0 };
  breakers.set(name, b);
  if (b.openUntil > Date.now()) {
    throw new ToolFailure(`${name} circuit open (cooling down after repeated failures)`, "circuit_open");
  }

  let lastErr: ToolFailure | null = null;
  // Writes are never retried automatically: if a call times out after the side
  // effect happened, a retry would execute it twice. They rely on idempotency keys.
  const maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (opts.signal?.aborted) throw new ToolFailure("aborted", "fatal");
    try {
      const value = await withTimeout(async () => {
        // ── fault injection ──
        if (opts.chaos.slowTools) await sleep(900 + Math.random() * 900);
        if (!opts.pure && Math.random() < opts.chaos.toolFailureRate) {
          throw new ToolFailure(`${name}: upstream 503 (injected)`, "transient");
        }
        return fn();
      }, TOOL_TIMEOUT_MS);
      b.failures = 0;
      return { value, attempts: attempt };
    } catch (e) {
      lastErr = e instanceof ToolFailure ? e : new ToolFailure((e as Error).message, "transient");
      if (lastErr.kind === "fatal") throw lastErr;
      if (attempt < maxAttempts) {
        opts.onRetry?.(attempt, lastErr.message);
        await sleep(120 * 2 ** (attempt - 1) + Math.random() * 80);
      }
    }
  }
  b.failures += 1;
  if (b.failures >= BREAKER_THRESHOLD) b.openUntil = Date.now() + BREAKER_COOLDOWN_MS;
  throw lastErr!;
}

async function withTimeout<T>(fn: () => Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([
    fn().finally(() => clearTimeout(t)),
    new Promise<T>((_, rej) => {
      t = setTimeout(() => rej(new ToolFailure(`timed out after ${ms}ms`, "timeout")), ms);
    }),
  ]);
}
