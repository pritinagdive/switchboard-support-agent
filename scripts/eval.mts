// Retrieval + escalation eval.
//   npm run eval            → dev set (may be used for tuning)
//   npm run eval:holdout    → held-out set (never used for tuning)
// Add --signals to print per-question confidence signals (for calibration on DEV only).
import { retrieve } from "../lib/server/rag/retrieve";
import { getStore } from "../lib/server/rag/store";
import { config } from "../lib/server/config";
import { DEV_IN, DEV_OUT, HOLD_IN, HOLD_OUT, type Case } from "./evalsets.mts";

const holdout = process.argv.includes("--holdout");
const showSignals = process.argv.includes("--signals");
const [IN, OUT]: [Case[], Case[]] = holdout ? [HOLD_IN, HOLD_OUT] : [DEV_IN, DEV_OUT];
const pct = (n: number, d: number) => `${Math.round((100 * n) / d)}%`;
const mean = (a: number[]) => (a.reduce((s, x) => s + x, 0) / a.length).toFixed(3);

const store = await getStore();
let h1 = 0, h4 = 0, answered = 0, mrr = 0;
const inConf: number[] = [], outConf: number[] = [], ms: number[] = [];
for (const c of IN) {
  const r = await retrieve(c.q, { tier: c.tier ?? null });
  ms.push(r.ms);
  const docs = r.results.map((x) => x.chunk.docId);
  const rank = docs.indexOf(c.doc!);
  if (rank === 0) h1++;
  if (rank >= 0) { h4++; mrr += 1 / (rank + 1); }
  if (r.band !== "low") answered++;
  inConf.push(r.confidence);
  if (showSignals) console.log(`IN  ${JSON.stringify(r.signals)} conf=${r.confidence} ${c.q}`);
  else if (rank < 0 || r.band === "low") console.log(`  miss  ${r.confidence.toFixed(2)} ${r.band.padEnd(6)} ${c.q}  → ${docs.slice(0, 2).join(", ")}`);
}
let escalated = 0;
for (const c of OUT) {
  const r = await retrieve(c.q, {});
  ms.push(r.ms);
  if (r.band === "low") escalated++;
  outConf.push(r.confidence);
  if (showSignals) console.log(`OUT ${JSON.stringify(r.signals)} conf=${r.confidence} ${c.q}`);
  else if (r.band !== "low") console.log(`  leak  ${r.confidence.toFixed(2)} ${r.band.padEnd(6)} ${c.q}`);
}
ms.sort((a, b) => a - b);
console.log(`\n${holdout ? "HELD-OUT" : "DEV"} · embedder ${store.embedder.id} · reranker ${config.reranker} · conf thresholds per pipeline (see config)`);
console.log(`in-scope  (${IN.length}): hit@1 ${pct(h1, IN.length)} · hit@4 ${pct(h4, IN.length)} · MRR ${(mrr / IN.length).toFixed(3)} · answered ${pct(answered, IN.length)} · mean conf ${mean(inConf)}`);
console.log(`out-scope (${OUT.length}): escalated ${pct(escalated, OUT.length)} · mean conf ${mean(outConf)}`);
console.log(`retrieval latency p50 ${ms[Math.floor(ms.length / 2)]}ms · p95 ${ms[Math.floor(ms.length * 0.95)]}ms`);
process.exit(0);
