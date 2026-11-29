import { activeModels, config, llmEnabled, llmProvider } from "@/lib/server/config";
import { getStore, storeError } from "@/lib/server/rag/store";
import { getReranker } from "@/lib/server/rag/rerank";
import { thresholdsFor } from "@/lib/server/rag/retrieve";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  let rag: Record<string, unknown>;
  try {
    const s = await getStore();
    rag = { ok: true, ...s.info(), fallbackReason: storeError() ?? null };
  } catch (e) {
    rag = { ok: false, error: (e as Error).message };
  }
  return Response.json({
    llm: llmEnabled()
      ? { engine: "llm", provider: llmProvider(), agent: activeModels().agent, judge: activeModels().judge, effort: config.agentEffort }
      : { engine: "fallback", reason: "no LLM key (OPENROUTER_API_KEY or ANTHROPIC_API_KEY)" },
    rag,
    reranker: getReranker()?.id ?? null,
    thresholds: thresholdsFor(getReranker() !== null),
    chaosEnabled: config.enableChaos,
  });
}
