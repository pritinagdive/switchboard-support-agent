import { getReranker } from "../rag/rerank";
import { terms } from "../rag/text";
import { checkSentence } from "./numberGate";

// Citation checks.
//
// A citation is a promise: "this sentence is backed by that passage". Models break
// it in three ways: citing a source that was never retrieved (phantom), citing the
// wrong one of the retrieved sources (misattributed), or citing a source for a
// claim no source makes (unsupported). We check every cited sentence against every
// source the agent saw this turn:
//   • phantom refs are stripped while streaming (cheap, synchronous)
//   • after the answer, each cited claim is scored against each source with the
//     cross-encoder (+ lexical overlap); figures must appear in the cited source or
//     in tool output
//   • a citation that fails but another source passes is re-attributed;
//     a claim no source supports is marked unsupported and the answer is flagged.

export type CitationStatus = "supported" | "weak" | "misattributed" | "unsupported" | "phantom";

export interface CitationCheck {
  ref: string; // as written by the model
  sentence: string;
  status: CitationStatus;
  score: number; // support of the cited ref (0..1)
  suggested?: string; // better ref, for misattributed
  bestScore?: number;
  reason?: string;
}

export interface Source {
  ref: string;
  text: string;
}

/**
 * Thresholds on the support score. CITE_SUPPORTED was chosen on the TUNE half of
 * `npm run eval:citations` (paraphrased claims, docs split) and reported on TEST.
 * CITE_WEAK (partly supported) is set at half of it, not separately calibrated.
 */
export const CITE_SUPPORTED = 0.8;
export const CITE_WEAK = 0.4;

const REF = /\[(S\d+)\]/g;

export function refsIn(s: string) {
  return [...s.matchAll(REF)].map((m) => m[1]);
}

/** Remove citation tags that point at sources the agent was never given. */
export function stripPhantomRefs(text: string, valid: Set<string>, onStrip?: (ref: string) => void) {
  return text.replace(/\s?\[(S\d+)\]/g, (m, ref: string) => {
    if (valid.has(ref)) return m;
    onStrip?.(ref);
    return "";
  });
}

const claimText = (s: string) =>
  s
    .replace(REF, "")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Sentences that carry at least one citation tag. */
export function citedSentences(answer: string): { sentence: string; claim: string; refs: string[] }[] {
  // split after sentence punctuation, keeping tags that follow the full stop
  // ("…export it. [S1]") with the sentence they belong to
  return answer
    .split(/(?<=[.!?](?:\s*\[S\d+\])*)\s+(?!\[S\d+\])|\n+/)
    .map((s) => s.trim())
    .filter((s) => /\[S\d+\]/.test(s))
    .map((s) => ({ sentence: s, claim: claimText(s), refs: [...new Set(refsIn(s))] }))
    .filter((x) => x.claim.length > 0 && x.refs.length > 0);
}

export function lexicalSupport(claim: string, passage: string) {
  const c = [...new Set(terms(claim))];
  if (!c.length) return 0;
  const p = new Set(terms(passage));
  return c.filter((t) => p.has(t)).length / c.length;
}

/** Support score in 0..1: cross-encoder relevance blended with lexical overlap. */
export async function supportScores(claim: string, passages: string[]): Promise<number[]> {
  const lex = passages.map((p) => lexicalSupport(claim, p));
  const rr = getReranker();
  if (!rr) return lex;
  try {
    const ce = await rr.score(claim, passages);
    return ce.map((x, i) => 0.7 * x + 0.3 * lex[i]);
  } catch {
    return lex;
  }
}

export async function checkCitations(answer: string, sources: Source[], toolEvidence = ""): Promise<CitationCheck[]> {
  const byRef = new Map(sources.map((s) => [s.ref, s.text]));
  const out: CitationCheck[] = [];
  for (const { sentence, claim, refs } of citedSentences(answer)) {
    const valid = refs.filter((r) => byRef.has(r));
    for (const r of refs.filter((r) => !byRef.has(r)))
      out.push({ ref: r, sentence, status: "phantom", score: 0, reason: "source was never retrieved this turn" });
    if (!valid.length) continue;

    const scores = await supportScores(claim, sources.map((s) => s.text));
    const scoreOf = (ref: string) => scores[sources.findIndex((s) => s.ref === ref)] ?? 0;
    let bestIdx = 0;
    scores.forEach((x, i) => (x > scores[bestIdx] ? (bestIdx = i) : 0));
    const best = sources[bestIdx];

    // figures in the claim must be in the cited passage or in account tool output
    const refScore = (ref: string) => {
      const figures = checkSentence(claim, `${byRef.get(ref)}\n${toolEvidence}`);
      return { score: figures.ok ? scoreOf(ref) : Math.min(scoreOf(ref), CITE_WEAK - 0.01), figures };
    };
    // the claim is backed if ANY of its cited sources backs it
    const claimBacked = valid.some((r) => refScore(r).score >= CITE_SUPPORTED);

    for (const ref of valid) {
      const { score, figures } = refScore(ref);
      const check: CitationCheck = { ref, sentence, score: Number(score.toFixed(3)), status: "supported" };
      if (score >= CITE_SUPPORTED) check.status = "supported";
      else if (claimBacked) {
        check.status = "weak";
        check.reason = "extra citation: another cited source already backs this claim";
      } else if (best && best.ref !== ref && scores[bestIdx] >= CITE_SUPPORTED) {
        check.status = "misattributed";
        check.suggested = best.ref;
        check.bestScore = Number(scores[bestIdx].toFixed(3));
        check.reason = `${best.ref} supports this claim; ${ref} doesn't`;
      } else if (score >= CITE_WEAK) {
        check.status = "weak";
        check.reason = "cited source only partly supports this claim";
      } else if (figures.ok && toolEvidence && lexicalSupport(claim, toolEvidence) >= 0.5) {
        // a sentence mixing account facts (from tool output) with a policy citation:
        // backed by the account record, loosely cited — not a hallucination
        check.status = "weak";
        check.reason = "account facts from tool output; the cited policy only covers part of the sentence";
      } else {
        check.status = "unsupported";
        check.reason = figures.ok ? "no retrieved source supports this claim" : `figure(s) ${figures.unverified.join(", ")} not in the cited source`;
      }
      out.push(check);
    }
  }
  return out;
}

/** Overall effect on the answer's grounding verdict. */
export function citationVerdict(checks: CitationCheck[]): "supported" | "partial" | "unsupported" | null {
  if (!checks.length) return null;
  if (checks.some((c) => c.status === "unsupported")) return "unsupported";
  if (checks.some((c) => c.status !== "supported")) return "partial";
  return "supported";
}
