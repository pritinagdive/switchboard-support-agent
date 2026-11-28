import { config, llmEnabled } from "@/lib/server/config";
import { getStore, storeError } from "@/lib/server/rag/store";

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
    llm: llmEnabled() ? { engine: "claude", agent: config.agentModel, judge: config.judgeModel, effort: config.agentEffort } : { engine: "fallback", reason: "no ANTHROPIC_API_KEY" },
    rag,
    thresholds: { answer: config.confidenceAnswer, escalate: config.confidenceEscalate },
    chaosEnabled: config.enableChaos,
  });
}
