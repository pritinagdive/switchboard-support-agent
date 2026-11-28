import { retrieve } from "../lib/server/rag/retrieve";
// Questions written AFTER tuning, never used to adjust synonyms/weights.
const IN: [string, string][] = [
  ["If I stop paying, when does my workspace become read-only?", "billing-and-invoices"],
  ["Can I get my money back two weeks after the yearly renewal?", "refund-policy"],
  ["Who approves a refund over three thousand dollars?", "refund-policy"],
  ["Will deleted workspaces be recoverable after a month?", "data-export-and-retention"],
  ["Do Starter customers get compensation for outages?", "sla-and-service-credits"],
  ["How quickly does security respond to a hijacked account?", "support-scope-and-escalation"],
  ["Our admin can't sign in through Okta anymore", "account-security-and-mfa"],
  ["What's included if we buy the biggest plan?", "guide-enterprise"],
  ["Can support lower our seat count mid-term on an annual plan?", "guide-pro"],
  ["When is the post-mortem published after a major outage?", "incidents-and-status"],
  ["Is VAT included in the price?", "billing-and-invoices"],
  ["What happens to an Enterprise contract that wasn't renewed?", "cancellation-and-contracts"],
];
const OUT = ["Can I integrate Kiln with Salesforce?", "Is my data stored in the EU?", "Do you offer a student discount?", "How do I write a SQL join?", "What's your CEO's name?", "Can you give me legal advice about my contract?"];
let h1 = 0, h4 = 0, ans = 0;
for (const [q, d] of IN) {
  const r = await retrieve(q, {});
  const docs = r.results.map((x) => x.chunk.docId);
  h1 += +(docs[0] === d); h4 += +docs.includes(d); ans += +(r.band !== "low");
  console.log(`${docs.includes(d) ? "✓" : "✗"} ${docs[0] === d ? "@1" : "  "} ${r.confidence.toFixed(2)} ${r.band.padEnd(6)} ${q} → ${docs[0]}`);
}
let esc = 0;
for (const q of OUT) { const r = await retrieve(q, {}); esc += +(r.band === "low"); console.log(`${r.band === "low" ? "✓ esc" : "✗ ANS"} ${r.confidence.toFixed(2)} ${q} → ${r.results[0]?.chunk.docId}`); }
console.log(`\nHELD-OUT in-scope ${IN.length}: hit@1 ${Math.round(100*h1/IN.length)}% · hit@4 ${Math.round(100*h4/IN.length)}% · answered ${Math.round(100*ans/IN.length)}%`);
console.log(`HELD-OUT out-of-scope / unanswerable ${OUT.length}: escalated ${Math.round(100*esc/OUT.length)}%`);
process.exit(0);
