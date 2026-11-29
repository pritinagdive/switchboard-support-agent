import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { getClient, estimateCost } from "../llm";
import { config, llmProvider } from "../config";
import { jsonChat } from "../openrouter";
import { ROUTER_SYSTEM } from "./prompts";
import type { HistoryItem } from "@/lib/shared/types";

export const RouteSchema = z.object({
  intent: z.enum(["policy_question", "account_action", "human_handoff", "smalltalk", "out_of_scope"]),
  search_query: z.string().describe("Rewrite of the request as a standalone policy search query, or empty"),
  reason: z.string().describe("One short phrase"),
});
export type Route = z.infer<typeof RouteSchema>;

const ACCOUNT = /\b(my|our)\b.*\b(refund|credit|seat|cancel|invoice|charge|payment|card|mfa|2fa|account|plan|subscription|contract|renew)|\b(refund|reset|retry|cancel|upgrade|downgrade|add|remove)\b.*\b(me|my|our|seats?)\b|@|\bpin\b|\b\d{4}\b|^(yes|yeah|yep|confirm|go ahead|do it|please do)\b/i;
const HUMAN = /\b(human|real person|agent|representative|someone|manager|talk to a person|speak to)\b/i;
const SMALL = /^(hi|hello|hey|thanks|thank you|cheers|good (morning|afternoon|evening)|ok|cool)[!. ]*$/i;
const KILN = /\b(kiln|claim|workspace|plan|tier|starter|pro|enterprise|billing|bill|invoice|refund|credit|sla|uptime|outage|downtime|seat|cancel|contract|renew|mfa|2fa|sso|scim|export|retention|delete|payment|card|charge|account|password|login|locked|support|csm|price|cost)(?:s|es|d|ed|ing|ling|ment)?\b/i; // word forms too: charged, refunds, cancelling

/** Deterministic router used offline and whenever Claude is degraded. */
export function heuristicRoute(message: string, recent: HistoryItem[] = []): Route {
  const m = message.trim();
  const base = classify(m);
  // follow-ups ("and how long do I have to claim it?") inherit the previous question's topic
  const prev = [...recent].reverse().find((h) => h.role === "user")?.text;
  if (prev && (base.intent === "out_of_scope" || base.intent === "policy_question") && /\b(it|that|this|those|them|then|also|what about|and)\b/i.test(m) && m.split(/\s+/).length <= 14) {
    const p = classify(prev);
    if (p.intent === "policy_question" || p.intent === "account_action")
      return { intent: base.intent === "out_of_scope" ? p.intent : base.intent, search_query: `${prev} ${m}`, reason: "follow-up to previous question" };
  }
  return base;
}

function classify(m: string): Route {
  if (HUMAN.test(m)) return { intent: "human_handoff", search_query: "", reason: "asked for a person" };
  if (SMALL.test(m)) return { intent: "smalltalk", search_query: "", reason: "greeting" };
  const question = /\?\s*$/.test(m) || /^(can|could|do|does|is|are|how|what|when|where|which|why|will)\b/i.test(m);
  const credentials = /@|\bpin\b|\b\d{4}\b|^(yes|yeah|yep|confirm|go ahead|do it|please do)\b/i.test(m);
  // "what plan am I on?", "when does my contract renew?" — about the caller's own account
  const status = /\b(am i|i'?m|my|our)\b/i.test(m) && /\b(plan|tier|subscription|seats?|contract|renew\w*|term|billing|account status)\b/i.test(m) && /^(what|which|when|how many|how long|is|are|do|does)\b/i.test(m);
  if (credentials || status || (ACCOUNT.test(m) && !question)) return { intent: "account_action", search_query: m, reason: status ? "question about own account" : "account-specific request" };
  if (KILN.test(m)) return { intent: "policy_question", search_query: m, reason: "policy vocabulary" };
  return { intent: "out_of_scope", search_query: m, reason: "no Kiln support vocabulary" };
}

export async function llmRoute(message: string, recent: HistoryItem[], signal?: AbortSignal) {
  if (llmProvider() === "openrouter") return orRoute(message, recent, signal);
  const client = getClient();
  const context = recent
    .slice(-4)
    .map((h) => `${h.role === "user" ? "Customer" : "Agent"}: ${h.text.slice(0, 300)}`)
    .join("\n");
  const res = await client.messages.parse(
    {
      model: config.judgeModel,
      max_tokens: 400,
      thinking: { type: "disabled" },
      output_config: { effort: "low", format: zodOutputFormat(RouteSchema) },
      system: ROUTER_SYSTEM,
      messages: [{ role: "user", content: `Recent conversation:\n${context || "(none)"}\n\nMessage to classify:\n${message}` }],
    },
    { signal, timeout: Math.min(8000, config.llmTimeoutMs) },
  );
  const route = res.parsed_output ?? heuristicRoute(message, recent);
  return {
    route,
    usage: res.usage,
    cost: estimateCost(config.judgeModel, res.usage),
  };
}

/** Same router on OpenRouter (DeepSeek): JSON mode + zod validation, heuristic if malformed. */
async function orRoute(message: string, recent: HistoryItem[], signal?: AbortSignal) {
  const context = recent
    .slice(-4)
    .map((h) => `${h.role === "user" ? "Customer" : "Agent"}: ${h.text.slice(0, 300)}`)
    .join("\n");
  const r = await jsonChat({
    model: config.openrouterJudgeModel,
    system: `${ROUTER_SYSTEM}\n\nRespond with ONLY a JSON object: {"intent": one of "policy_question"|"account_action"|"human_handoff"|"smalltalk"|"out_of_scope", "search_query": string (standalone policy search query, or ""), "reason": short phrase}.`,
    user: `Recent conversation:\n${context || "(none)"}\n\nMessage to classify:\n${message}`,
    signal,
  });
  const ok = RouteSchema.safeParse(r.parsed);
  return {
    route: ok.success ? ok.data : heuristicRoute(message, recent),
    usage: { input_tokens: r.usage.prompt_tokens, output_tokens: r.usage.completion_tokens, cache_read_input_tokens: 0 },
    cost: r.usage.cost ?? 0,
  };
}
