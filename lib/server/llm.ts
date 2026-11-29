import Anthropic from "@anthropic-ai/sdk";
import { config } from "./config";
import { OpenRouterError } from "./openrouter";

const g = globalThis as unknown as { __anthropic?: Anthropic };

export function getClient(): Anthropic {
  if (!g.__anthropic) {
    g.__anthropic = new Anthropic({
      apiKey: config.anthropicKey,
      // Our own fallback path is the last line of defence; keep SDK retries short so
      // a degraded upstream hands over to it within a predictable budget.
      maxRetries: 1,
      timeout: config.llmTimeoutMs,
    });
  }
  return g.__anthropic;
}

// $ per 1M tokens: [input, output, cacheRead, cacheWrite]
const PRICING: Record<string, [number, number, number, number]> = {
  "claude-opus-5-5": [4, 20, 0.2, 5],
  "claude-sonnet-5-5": [2, 10, 0.1, 2.5],
  "claude-haiku-5-5": [0.1, 0.5, 0.01, 0.125],
};

export interface UsageLike {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export function estimateCost(model: string, u: UsageLike) {
  const p = PRICING[model] ?? PRICING["claude-opus-5-5"];
  const cost =
    (u.input_tokens * p[0] + u.output_tokens * p[1] + (u.cache_read_input_tokens ?? 0) * p[2] + (u.cache_creation_input_tokens ?? 0) * p[3]) / 1e6;
  return Math.round(cost * 1e6) / 1e6;
}

export type UpstreamCause = "timeout" | "rate_limit" | "overloaded" | "upstream_error";

/** Synthetic errors raised by the chaos panel; handled by exactly the same code path as real ones. */
export class InjectedUpstreamError extends Error {
  constructor(public cause: UpstreamCause) {
    super(cause === "timeout" ? "Request timed out (injected)" : "429 rate_limit_error (injected)");
  }
}

export function classifyUpstreamError(e: unknown): { cause: UpstreamCause; message: string; retryable: boolean } {
  if (e instanceof InjectedUpstreamError) return { cause: e.cause, message: e.message, retryable: true };
  if (e instanceof OpenRouterError) {
    if (e.status === 429) return { cause: "rate_limit", message: "LLM rate limit reached (OpenRouter 429)", retryable: true };
    if (e.status === 408 || e.status === 524) return { cause: "timeout", message: "LLM provider timed out", retryable: true };
    if (e.status >= 500) return { cause: "overloaded", message: `LLM provider error (${e.status})`, retryable: true };
    if (e.status === 402) return { cause: "upstream_error", message: "OpenRouter credits exhausted (402)", retryable: false };
    return { cause: "upstream_error", message: `LLM request rejected (${e.status})`, retryable: false };
  }
  if ((e as Error)?.name === "TimeoutError") return { cause: "timeout", message: "LLM did not respond in time", retryable: true };
  if (e instanceof TypeError && /fetch/i.test(e.message)) return { cause: "timeout", message: "Could not reach the LLM provider", retryable: true };
  if (e instanceof Anthropic.APIConnectionTimeoutError) return { cause: "timeout", message: "Claude did not respond in time", retryable: true };
  if (e instanceof Anthropic.RateLimitError) return { cause: "rate_limit", message: "Claude rate limit reached", retryable: true };
  if (e instanceof Anthropic.InternalServerError) return { cause: "overloaded", message: `Claude upstream error (${e.status})`, retryable: true };
  if (e instanceof Anthropic.AuthenticationError) return { cause: "upstream_error", message: "Claude API key rejected", retryable: false };
  if (e instanceof Anthropic.APIError) return { cause: "upstream_error", message: `Claude API error ${e.status ?? ""}`.trim(), retryable: false };
  if (e instanceof Anthropic.APIConnectionError) return { cause: "timeout", message: "Could not reach Claude", retryable: true };
  return { cause: "upstream_error", message: (e as Error)?.message ?? "unknown error", retryable: false };
}
