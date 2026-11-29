// Wire protocol shared by the SSE endpoint and the browser.
// Every turn is a stream of AgentEvents; the UI is a pure fold over them.

export type Channel = "chat" | "voice";
export type Tier = "starter" | "pro" | "enterprise";
export type StepId = "route" | "retrieve" | "tools" | "compose" | "verify";
export type StepStatus = "pending" | "active" | "done" | "skipped" | "error";
export type Engine = "claude" | "fallback";

export interface CitationCheckLite {
  ref: string;
  status: "supported" | "weak" | "misattributed" | "unsupported" | "phantom";
  score: number;
  suggested?: string;
  reason?: string;
}

export interface CustomerCard {
  id: string;
  name: string;
  email: string;
  company: string;
  tier?: Tier;
  billing?: string;
  seats?: number;
  contractStatus?: string;
  termEnd?: string;
  verifiedVia: Channel;
}

export interface Citation {
  ref: string; // "S1"
  docId: string;
  title: string;
  section: string;
  tier: string;
  score: number;
  snippet: string;
}

export interface SpanRecord {
  id: string;
  parentId?: string;
  name: string;
  kind: "llm" | "tool" | "retrieval" | "guard";
  startMs: number; // relative to turn start
  endMs?: number;
  status: "ok" | "error" | "running";
  attrs: Record<string, string | number | boolean | null>;
}

export interface RetrievalHit {
  ref: string;
  docId: string;
  section: string;
  tier: string;
  dense: number;
  lexical: number;
  fused: number;
  rerank: number | null;
  used: boolean;
}

export interface TurnMetrics {
  latencyMs: number;
  ttftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  llmCalls: number;
  toolCalls: number;
}

export interface TurnTrace {
  turnId: string;
  channel: Channel;
  engine: Engine;
  model: string;
  intent?: string;
  spans: SpanRecord[];
  retrieval: { query: string; hits: RetrievalHit[]; confidence: number; band: string; reranker?: string | null; rerankMs?: number }[];
  prompt: { system: string; messages: unknown[] } | null;
  reasoning: string[];
  metrics: TurnMetrics;
}

export type AgentEvent =
  | { type: "turn_start"; turnId: string; channel: Channel; engine: Engine; model: string }
  | { type: "step"; step: StepId; status: StepStatus; detail?: string }
  | {
      type: "tool";
      callId: string;
      name: string;
      status: "start" | "retry" | "ok" | "error";
      input?: unknown;
      output?: unknown;
      ms?: number;
      attempt?: number;
      error?: string;
    }
  | { type: "token"; text: string }
  | { type: "citations"; items: Citation[] }
  | {
      type: "grounding";
      confidence: number;
      band: "high" | "medium" | "low" | "n/a";
      verdict: "supported" | "unsupported" | "partial" | "skipped" | "pending";
      reason?: string;
    }
  | { type: "escalation"; ticketId: string; queue: string; reason: string }
  /** per-citation support check (after the answer); phantom refs were stripped while streaming */
  | { type: "citation_check"; checks: CitationCheckLite[] }
  /** a sentence containing figures not found in the evidence was held back */
  | { type: "withheld"; figures: string[] }
  | { type: "customer"; customer: CustomerCard }
  | {
      type: "degraded";
      cause: "timeout" | "rate_limit" | "overloaded" | "upstream_error" | "no_api_key" | "tool_outage";
      message: string;
    }
  | { type: "span"; span: SpanRecord }
  | { type: "trace"; trace: TurnTrace }
  | { type: "error"; message: string }
  | { type: "done"; turnId: string; text: string; metrics: TurnMetrics; interrupted?: boolean };

export interface ChaosSettings {
  llmTimeout: boolean;
  rateLimit: boolean;
  toolFailureRate: number; // 0..1
  slowTools: boolean;
  /** demo fault: the agent "invents" a credit with a fake citation; guardrails must catch it */
  hallucinate?: boolean;
}

export const DEFAULT_CHAOS: ChaosSettings = {
  llmTimeout: false,
  rateLimit: false,
  toolFailureRate: 0,
  slowTools: false,
  hallucinate: false,
};

export interface ChatRequest {
  sessionId: string;
  message: string;
  channel: Channel;
  chaos?: ChaosSettings;
}

export interface HistoryItem {
  role: "user" | "assistant";
  text: string;
  channel: Channel;
  ts: number;
  interrupted?: boolean;
  turnId?: string;
  citations?: Citation[];
  escalation?: { ticketId: string; queue: string; reason: string };
  grounding?: { confidence: number; band: string; verdict: string };
  citationChecks?: CitationCheckLite[];
}
