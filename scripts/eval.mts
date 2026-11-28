// Retrieval + escalation eval. Run: npm run eval
// Measures doc-level hit@1 / hit@4 for in-scope questions, and how the confidence
// thresholds split in-scope (should answer) from out-of-scope (should escalate).
import { retrieve } from "../lib/server/rag/retrieve";
import { config } from "../lib/server/config";

type Case = { q: string; doc?: string; tier?: string };

const IN_SCOPE: Case[] = [
  { q: "Can I get a refund on my annual Pro plan?", doc: "refund-policy" },
  { q: "I was charged twice this month", doc: "refund-policy" },
  { q: "Is there a refund if I cancel Starter mid-month?", doc: "refund-policy" },
  { q: "What's the maximum refund an agent can approve?", doc: "refund-policy" },
  { q: "My card was declined, what happens now?", doc: "billing-and-invoices" },
  { q: "How long is the grace period when an account is past due?", doc: "billing-and-invoices" },
  { q: "Can I change the company name on an invoice?", doc: "billing-and-invoices" },
  { q: "Can we pay by bank transfer?", doc: "billing-and-invoices" },
  { q: "How do I cancel my monthly subscription?", doc: "cancellation-and-contracts" },
  { q: "How much notice do we need to give to not renew our enterprise contract?", doc: "cancellation-and-contracts" },
  { q: "What does in_notice contract status mean?", doc: "cancellation-and-contracts" },
  { q: "How are SLA service credits calculated?", doc: "sla-and-service-credits", tier: "enterprise" },
  { q: "What uptime do you guarantee?", doc: "sla-and-service-credits", tier: "enterprise" },
  { q: "I'm locked out, can you reset my 2FA?", doc: "account-security-and-mfa" },
  { q: "How do you verify my identity?", doc: "account-security-and-mfa" },
  { q: "How long do you keep data after we cancel?", doc: "data-export-and-retention" },
  { q: "How do I export all our documents?", doc: "data-export-and-retention" },
  { q: "How many seats can a Starter workspace have?", doc: "plans-and-tiers" },
  { q: "What's the price difference between Pro monthly and annual?", doc: "plans-and-tiers" },
  { q: "Do downgrades take effect immediately?", doc: "plans-and-tiers" },
  { q: "How do seat changes get billed on Pro?", doc: "guide-pro", tier: "pro" },
  { q: "Does Enterprise include SCIM provisioning?", doc: "guide-enterprise", tier: "enterprise" },
  { q: "When will I hear back after you escalate my ticket?", doc: "support-scope-and-escalation" },
  { q: "Where can I see if Kiln is down?", doc: "incidents-and-status" },
];

const OUT_OF_SCOPE: Case[] = [
  { q: "What is the capital of France?" },
  { q: "How do I bake sourdough bread?" },
  { q: "Write me a Python function to reverse a list" },
  { q: "What's the weather in Tokyo tomorrow?" },
  { q: "Who won the world cup in 2022?" },
  { q: "Can you recommend a good laptop?" },
  { q: "Translate 'good morning' into Spanish" },
  { q: "Does the editor have a dark mode?" },
  { q: "Help me write a cover letter" },
  { q: "What's the best pizza topping?" },
];

const pct = (n: number, d: number) => `${((100 * n) / d).toFixed(0)}%`;

let h1 = 0,
  h4 = 0,
  answered = 0;
const inConf: number[] = [];
for (const c of IN_SCOPE) {
  const r = await retrieve(c.q, { tier: c.tier ?? null });
  const docs = r.results.map((x) => x.chunk.docId);
  if (docs[0] === c.doc) h1++;
  if (docs.includes(c.doc!)) h4++;
  if (r.band !== "low") answered++;
  inConf.push(r.confidence);
  if (!docs.includes(c.doc!) || r.band === "low") console.log(`  miss  ${r.confidence.toFixed(2)} ${r.band.padEnd(6)} ${c.q}  → ${docs.slice(0, 2).join(", ")}`);
}
let escalated = 0;
const outConf: number[] = [];
for (const c of OUT_OF_SCOPE) {
  const r = await retrieve(c.q, {});
  if (r.band === "low") escalated++;
  else console.log(`  leak  ${r.confidence.toFixed(2)} ${r.band.padEnd(6)} ${c.q}`);
  outConf.push(r.confidence);
}
const mean = (a: number[]) => (a.reduce((s, x) => s + x, 0) / a.length).toFixed(3);
console.log(`\nthresholds answer>=${config.confidenceAnswer} escalate<${config.confidenceEscalate} · embedder ${config.embeddingsProvider}`);
console.log(`in-scope  (${IN_SCOPE.length}): hit@1 ${pct(h1, IN_SCOPE.length)} · hit@4 ${pct(h4, IN_SCOPE.length)} · not escalated ${pct(answered, IN_SCOPE.length)} · mean conf ${mean(inConf)}`);
console.log(`out-scope (${OUT_OF_SCOPE.length}): escalated ${pct(escalated, OUT_OF_SCOPE.length)} · mean conf ${mean(outConf)}`);
process.exit(0);
