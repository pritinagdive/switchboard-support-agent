const num = (v: string | undefined, d: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  anthropicKey: process.env.ANTHROPIC_API_KEY || "",
  agentModel: process.env.AGENT_MODEL || "claude-opus-5-5",
  judgeModel: process.env.JUDGE_MODEL || "claude-haiku-5-5",
  agentEffort: (process.env.AGENT_EFFORT || "low") as "low" | "medium" | "high",
  llmTimeoutMs: num(process.env.LLM_TIMEOUT_MS, 25_000),
  databaseUrl: process.env.DATABASE_URL || "",
  embeddingsProvider: (process.env.EMBEDDINGS_PROVIDER || "local") as "voyage" | "openai" | "local",
  voyageKey: process.env.VOYAGE_API_KEY || "",
  openaiKey: process.env.OPENAI_API_KEY || "",
  confidenceAnswer: num(process.env.CONFIDENCE_ANSWER, 0.58),
  confidenceEscalate: num(process.env.CONFIDENCE_ESCALATE, 0.38),
  enableChaos: (process.env.ENABLE_CHAOS ?? "true") !== "false",
  embedDim: 512,
  maxAgentIterations: 8,
};

export const llmEnabled = () => Boolean(config.anthropicKey);
