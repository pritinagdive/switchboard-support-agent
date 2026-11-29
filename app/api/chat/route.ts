import { z } from "zod";
import { runTurn } from "@/lib/server/agent/orchestrator";
import type { AgentEvent } from "@/lib/shared/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const Body = z.object({
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  message: z.string().trim().min(1).max(2000),
  channel: z.enum(["chat", "voice"]),
  chaos: z
    .object({ llmTimeout: z.boolean(), rateLimit: z.boolean(), toolFailureRate: z.number().min(0).max(1), slowTools: z.boolean(), hallucinate: z.boolean() })
    .partial()
    .optional(),
});

// Server-Sent Events over a POST body (EventSource can't POST). Each AgentEvent is
// one `data:` frame; a comment heartbeat keeps proxies from closing idle streams
// while the model thinks. Client disconnect (barge-in) aborts the whole turn.
// Naive per-instance token bucket so a public demo URL can't be used to run up an LLM bill.
const buckets = new Map<string, { tokens: number; at: number }>();
function allow(ip: string, perMinute = 20) {
  const now = Date.now();
  const b = buckets.get(ip) ?? { tokens: perMinute, at: now };
  b.tokens = Math.min(perMinute, b.tokens + ((now - b.at) / 60_000) * perMinute);
  b.at = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  buckets.set(ip, b);
  if (buckets.size > 5000) buckets.clear();
  return true;
}

export async function POST(req: Request) {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  if (!allow(ip)) return Response.json({ error: "rate limited" }, { status: 429, headers: { "retry-after": "10" } });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "invalid request", issues: parsed.error.issues }, { status: 400 });

  const enc = new TextEncoder();
  const abort = new AbortController();
  req.signal.addEventListener("abort", () => abort.abort());

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const write = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(chunk));
        } catch {
          closed = true;
        }
      };
      const emit = (e: AgentEvent) => write(`data: ${JSON.stringify(e)}\n\n`);
      const hb = setInterval(() => write(`: hb\n\n`), 10_000);
      try {
        await runTurn({ ...parsed.data, chaos: parsed.data.chaos as never }, emit, abort.signal);
      } finally {
        clearInterval(hb);
        closed = true;
        try {
          controller.close();
        } catch {}
      }
    },
    cancel() {
      abort.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
