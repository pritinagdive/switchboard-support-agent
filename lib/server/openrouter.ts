import { config } from "./config";

// OpenRouter (OpenAI-compatible) client used to run the agent on DeepSeek.
// Streaming chat completions with function calling; OpenRouter reports the
// exact cost of each call in `usage.cost`, which feeds the Instruments drawer.

const URL = "https://openrouter.ai/api/v1/chat/completions";

export type ORMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ORToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ORToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ORTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ORUsage {
  prompt_tokens: number;
  completion_tokens: number;
  cost?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

export interface ORResult {
  content: string;
  reasoning: string;
  toolCalls: ORToolCall[];
  finishReason: string | null;
  usage: ORUsage;
  model: string;
}

/** HTTP failure from OpenRouter, classified like the Anthropic SDK errors. */
export class OpenRouterError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function withBackup(model: string) {
  const b = config.openrouterFallbackModel;
  return b && b !== model ? [model, b] : [model];
}

function headers() {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${config.openrouterKey}`,
    "x-title": "Switchboard support agent",
  };
}

async function post(body: Record<string, unknown>, signal: AbortSignal | undefined, timeoutMs: number) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const res = await fetch(URL, {
    method: "POST",
    headers: headers(),
    // OpenRouter tries the next model in `models` if the first one errors
    body: JSON.stringify({ ...body, models: withBackup(body.model as string), usage: { include: true } }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new OpenRouterError(res.status, `OpenRouter ${res.status}: ${text.slice(0, 200)}`);
  }
  return res;
}

/** Streaming completion; text deltas go to onText as they arrive. */
export async function streamChat(opts: {
  model: string;
  messages: ORMessage[];
  tools?: ORTool[];
  maxTokens?: number;
  reasoning?: { effort?: "low" | "medium" | "high"; enabled?: boolean; exclude?: boolean };
  onText?: (t: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ORResult> {
  const res = await post(
    {
      model: opts.model,
      messages: opts.messages,
      tools: opts.tools,
      tool_choice: opts.tools?.length ? "auto" : undefined,
      max_tokens: opts.maxTokens ?? 4000,
      reasoning: opts.reasoning,
      stream: true,
    },
    opts.signal,
    opts.timeoutMs ?? config.llmTimeoutMs,
  );

  const out: ORResult = { content: "", reasoning: "", toolCalls: [], finishReason: null, usage: { prompt_tokens: 0, completion_tokens: 0 }, model: opts.model };
  const calls = new Map<number, ORToolCall>();
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue; // ": OPENROUTER PROCESSING" keep-alives etc.
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let chunk: {
        model?: string;
        error?: { code?: number; message?: string };
        usage?: ORUsage;
        choices?: { delta?: { content?: string; reasoning?: string; tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string | null }[];
      };
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      if (chunk.error) throw new OpenRouterError(chunk.error.code ?? 502, `OpenRouter stream error: ${chunk.error.message ?? "unknown"}`);
      if (chunk.model) out.model = chunk.model;
      if (chunk.usage) out.usage = chunk.usage;
      const c = chunk.choices?.[0];
      if (!c) continue;
      const d = c.delta ?? {};
      if (d.content) {
        out.content += d.content;
        opts.onText?.(d.content);
      }
      if (d.reasoning) out.reasoning += d.reasoning;
      for (const tc of d.tool_calls ?? []) {
        const cur = calls.get(tc.index) ?? { id: "", type: "function" as const, function: { name: "", arguments: "" } };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.function.name += tc.function.name;
        if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
        calls.set(tc.index, cur);
      }
      if (c.finish_reason) out.finishReason = c.finish_reason;
    }
  }
  out.toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([i, c]) => ({ ...c, id: c.id || `call_${i}` }));
  return out;
}

/** Small JSON-only completion (router / grounding judge). */
export async function jsonChat(opts: { model: string; system: string; user: string; signal?: AbortSignal; timeoutMs?: number }) {
  const res = await post(
    {
      model: opts.model,
      messages: [
        { role: "system", content: opts.system },
        { role: "user", content: opts.user },
      ],
      response_format: { type: "json_object" },
      reasoning: { enabled: false },
      max_tokens: 600,
      temperature: 0,
    },
    opts.signal,
    opts.timeoutMs ?? 8000,
  );
  const json = (await res.json()) as { choices: { message: { content: string } }[]; usage?: ORUsage };
  const raw = json.choices?.[0]?.message?.content ?? "";
  const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    parsed = null;
  }
  return { parsed, usage: json.usage ?? { prompt_tokens: 0, completion_tokens: 0 } };
}
