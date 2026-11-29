const num = (v: string | undefined, d: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  anthropicKey: process.env.ANTHROPIC_API_KEY || "",
  /** OpenRouter (e.g. DeepSeek). Takes precedence over Anthropic when set. */
  openrouterKey: process.env.OPENROUTER_API_KEY || "",
  openrouterModel: process.env.OPENROUTER_MODEL || "deepseek/deepseek-v4.1-flash",
  openrouterJudgeModel: process.env.OPENROUTER_JUDGE_MODEL || process.env.OPENROUTER_MODEL || "deepseek/deepseek-v4.1-flash",
  /** backup model when the primary times out, is rate-limited or errors */
  openrouterFallbackModel: process.env.OPENROUTER_FALLBACK_MODEL || "openai/gpt-4o-mini",
  agentModel: process.env.AGENT_MODEL || "claude-opus-5-5",
  judgeModel: process.env.JUDGE_MODEL || "claude-haiku-5-5",
  agentEffort: (process.env.AGENT_EFFORT || "low") as "low" | "medium" | "high",
  llmTimeoutMs: num(process.env.LLM_TIMEOUT_MS, 25_000),
  databaseUrl: process.env.DATABASE_URL || "",
  embeddingsProvider: (process.env.EMBEDDINGS_PROVIDER || "local") as "voyage" | "openai" | "local" | "hash",
  /** local = in-process cross-encoder · voyage = rerank-2.5 API · none */
  reranker: (process.env.RERANKER || "local") as "local" | "voyage" | "none",
  voyageKey: process.env.VOYAGE_API_KEY || "",
  openaiKey: process.env.OPENAI_API_KEY || "",
  confidenceAnswer: num(process.env.CONFIDENCE_ANSWER, 0.58),
  confidenceEscalate: num(process.env.CONFIDENCE_ESCALATE, 0.38),
  // The reranker-led confidence has a different scale (cross-encoder probabilities),
  // so it has its own thresholds, picked on the dev set only.
  confidenceAnswerReranked: num(process.env.CONFIDENCE_ANSWER_RERANKED, 0.6),
  confidenceEscalateReranked: num(process.env.CONFIDENCE_ESCALATE_RERANKED, 0.2),
  /** GPU TTS service (tts-server/). When set, /api/tts proxies to it; otherwise Kokoro runs in-process. */
  ttsUrl: (process.env.TTS_URL || "").replace(/\/+$/, ""),
  ttsSecret: process.env.TTS_SECRET || "",
  enableChaos: (process.env.ENABLE_CHAOS ?? "true") !== "false",
  embedDim: 512,
  maxAgentIterations: 8,
};

export type LlmProvider = "openrouter" | "anthropic" | "none";
export const llmProvider = (): LlmProvider => (config.openrouterKey ? "openrouter" : config.anthropicKey ? "anthropic" : "none");
export const llmEnabled = () => llmProvider() !== "none";
/** model names for the active provider */
export const activeModels = () =>
  llmProvider() === "openrouter"
    ? { agent: config.openrouterModel, judge: config.openrouterJudgeModel, backup: config.openrouterFallbackModel }
    : { agent: config.agentModel, judge: config.judgeModel, backup: null as string | null };
