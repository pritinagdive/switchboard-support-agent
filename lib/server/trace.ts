import type { AgentEvent, SpanRecord, TurnMetrics } from "@/lib/shared/types";

/** Per-turn tracer: records spans relative to turn start and streams them live. */
export class Tracer {
  readonly t0 = performance.now();
  readonly spans: SpanRecord[] = [];
  metrics: TurnMetrics = { latencyMs: 0, ttftMs: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, llmCalls: 0, toolCalls: 0 };
  private n = 0;

  constructor(private emit: (e: AgentEvent) => void) {}

  now() {
    return Math.round(performance.now() - this.t0);
  }

  start(name: string, kind: SpanRecord["kind"], attrs: SpanRecord["attrs"] = {}, parentId?: string) {
    const span: SpanRecord = { id: `sp${++this.n}`, parentId, name, kind, startMs: this.now(), status: "running", attrs };
    this.spans.push(span);
    this.emit({ type: "span", span: { ...span } });
    return span.id;
  }

  end(id: string, status: "ok" | "error" = "ok", attrs: SpanRecord["attrs"] = {}) {
    const span = this.spans.find((s) => s.id === id);
    if (!span) return;
    span.endMs = this.now();
    span.status = status;
    Object.assign(span.attrs, attrs);
    this.emit({ type: "span", span: { ...span } });
  }

  markFirstToken() {
    if (this.metrics.ttftMs === null) this.metrics.ttftMs = this.now();
  }

  addUsage(u: { input: number; output: number; cacheRead: number; cost: number }) {
    this.metrics.inputTokens += u.input;
    this.metrics.outputTokens += u.output;
    this.metrics.cacheReadTokens += u.cacheRead;
    this.metrics.costUsd = Math.round((this.metrics.costUsd + u.cost) * 1e6) / 1e6;
    this.metrics.llmCalls += 1;
  }

  finish() {
    this.metrics.latencyMs = this.now();
    return this.metrics;
  }
}
