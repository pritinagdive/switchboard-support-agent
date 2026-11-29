import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { getClient, estimateCost } from "../llm";
import { config, llmProvider } from "../config";
import { jsonChat } from "../openrouter";
import { terms } from "../rag/text";

// Secondary verification: after the answer streams, check every factual claim
// against the evidence the agent actually saw (retrieved chunks + tool outputs).
// Claude mode uses a small judge model; fallback mode uses a lexical/numeric check.

export const VerdictSchema = z.object({
  verdict: z.enum(["supported", "partial", "unsupported"]),
  unsupported_claims: z.array(z.string()).describe("Claims not backed by the evidence, quoted briefly"),
});
export type Verdict = z.infer<typeof VerdictSchema>;

const JUDGE_SYSTEM = `You are a strict grounding checker for a customer-support assistant. Given EVIDENCE (policy excerpts and account tool outputs) and an ANSWER, decide whether every factual claim in the ANSWER (policies, amounts, dates, limits, statuses, promises) is supported by the EVIDENCE. Greetings, questions back to the customer, offers to escalate and restatements of what the customer said need no support.
- supported: all factual claims are backed
- partial: minor details are unbacked but the core answer is right
- unsupported: a core claim is not in the evidence or contradicts it`;

export async function llmVerify(answer: string, evidence: string, signal?: AbortSignal) {
  if (llmProvider() === "openrouter") {
    const r = await jsonChat({
      model: config.openrouterJudgeModel,
      system: `${JUDGE_SYSTEM}\n\nRespond with ONLY a JSON object: {"verdict": "supported"|"partial"|"unsupported", "unsupported_claims": string[]}.`,
      user: `EVIDENCE:\n${evidence.slice(0, 12000)}\n\nANSWER:\n${answer}`,
      signal,
    });
    const ok = VerdictSchema.safeParse(r.parsed);
    return {
      verdict: ok.success ? ok.data : heuristicVerify(answer, evidence),
      usage: { input_tokens: r.usage.prompt_tokens, output_tokens: r.usage.completion_tokens },
      cost: r.usage.cost ?? 0,
    };
  }
  const client = getClient();
  const res = await client.messages.parse(
    {
      model: config.judgeModel,
      max_tokens: 600,
      thinking: { type: "disabled" },
      output_config: { effort: "low", format: zodOutputFormat(VerdictSchema) },
      system: JUDGE_SYSTEM,
      messages: [{ role: "user", content: `EVIDENCE:\n${evidence.slice(0, 12000)}\n\nANSWER:\n${answer}` }],
    },
    { signal, timeout: 8000 },
  );
  return { verdict: res.parsed_output ?? heuristicVerify(answer, evidence), usage: res.usage, cost: estimateCost(config.judgeModel, res.usage) };
}

/** Numbers must appear in the evidence; claim sentences must overlap it lexically. */
export function heuristicVerify(answer: string, evidence: string): Verdict {
  const ev = evidence.toLowerCase().replace(/,/g, "");
  const evTerms = new Set(terms(evidence));
  const sentences = answer
    .replace(/\[S\d+\]/g, "")
    .replace(/\*\*/g, "")
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 25 && !/\?$/.test(s));
  const bad: string[] = [];
  let checked = 0;
  for (const s of sentences) {
    if (/\b(escalat|ticket|specialist|happy to help|let me|would you like|could you|shall i|reply yes|you're verified|thanks|thank you|want me to|share your|bring in|if that doesn't)\b/i.test(s)) continue;
    // only sentences that assert something checkable: numbers, money, dates or policy terms
    if (!/\d|\$|%|\b(refund|credit|polic|within|days?|tier|plan|contract|seat|limit|eligible|charge|invoice|mfa|retention|cancel|renew)/i.test(s)) continue;
    checked++;
    const nums = s.replace(/,/g, "").match(/\d+(\.\d+)?/g) ?? [];
    const numsOk = nums.every((n) => ev.includes(n));
    const t = terms(s);
    const overlap = t.length ? t.filter((x) => evTerms.has(x)).length / t.length : 1;
    if (!numsOk || overlap < 0.45) bad.push(s.slice(0, 120));
  }
  if (!checked) return { verdict: "supported", unsupported_claims: [] };
  const ratio = bad.length / checked;
  return { verdict: ratio === 0 ? "supported" : ratio <= 0.34 ? "partial" : "unsupported", unsupported_claims: bad };
}
