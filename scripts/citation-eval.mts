// Citation-checker eval: hand-written PARAPHRASED claims (how an agent actually
// writes), each paired with its true source chunk and a plausible wrong chunk, plus
// claims that CONTRADICT the passage they cite. Documents are split: the
// "supported" threshold is chosen on TUNE docs and reported on TEST docs.
//   npm run eval:citations
import { loadCorpus } from "../lib/server/rag/store";
import { supportScores, CITE_SUPPORTED } from "../lib/server/agent/citations";
import { checkSentence } from "../lib/server/agent/numberGate";

// [claim, true chunk, plausible wrong chunk]
const PARA: [string, string, string][] = [
  ["Before making changes we confirm who you are using your account email and support PIN.", "account-security-and-mfa#1", "account-security-and-mfa#2"],
  ["On Pro, an MFA reset goes through after a 24-hour security hold.", "account-security-and-mfa#2", "account-security-and-mfa#3"],
  ["If you're on Enterprise, your workspace admin has to reset MFA in your identity provider.", "account-security-and-mfa#3", "account-security-and-mfa#2"],
  ["In notice means you've told us you won't renew, but the contract stays in force until the end date.", "cancellation-and-contracts#1", "cancellation-and-contracts#4"],
  ["You can cancel a monthly plan anytime; it ends at the close of the billing period with no partial refund.", "cancellation-and-contracts#2", "cancellation-and-contracts#3"],
  ["Enterprise customers must give 60 days' notice before the term ends to stop it renewing.", "cancellation-and-contracts#4", "cancellation-and-contracts#5"],
  ["Once an Enterprise contract expires the workspace goes read-only for 30 days, then it's deleted.", "cancellation-and-contracts#5", "data-export-and-retention#2"],
  ["Enterprise comes with SSO, SCIM provisioning and audit logs.", "guide-enterprise#1", "guide-enterprise#3"],
  ["Seat true-ups and renewals are handled by your CSM rather than support.", "guide-enterprise#2", "guide-enterprise#1"],
  ["Starter is capped at 5 seats, so a sixth seat means upgrading to Pro.", "guide-starter#1", "plans-and-tiers#3"],
  ["For Starter owners, support can retry a failed payment or schedule a cancellation.", "guide-starter#2", "guide-pro#2"],
  ["Pro on annual billing works out to $290 per seat per year.", "plans-and-tiers#3", "plans-and-tiers#2"],
  ["Downgrades only kick in at the end of your current billing period.", "plans-and-tiers#5", "cancellation-and-contracts#2"],
  ["Starter costs $12 per seat each month.", "plans-and-tiers#2", "plans-and-tiers#3"],
  ["If uptime drops below 99.0% you'd get a 25% credit.", "sla-and-service-credits#2", "sla-and-service-credits#1"],
  ["You have 30 days after the month ends to claim a credit.", "sla-and-service-credits#3", "data-export-and-retention#2"],
  ["A 50% credit needs sign-off from your CSM.", "sla-and-service-credits#4", "sla-and-service-credits#2"],
  ["If a card payment fails we retry it three times over a week.", "billing-and-invoices#2", "billing-and-invoices#3"],
  ["Past-due workspaces keep full access for 14 days, then become read-only.", "billing-and-invoices#3", "billing-and-invoices#2"],
  ["You can download past invoices as PDFs from Settings › Billing.", "billing-and-invoices#1", "billing-and-invoices#4"],
  ["Tax-exempt customers can upload an exemption certificate.", "billing-and-invoices#4", "billing-and-invoices#1"],
  ["Exports under 10 GB are usually ready within an hour.", "data-export-and-retention#1", "data-export-and-retention#2"],
  ["After cancellation we hold your data for 30 days, then it's permanently deleted.", "data-export-and-retention#2", "data-export-and-retention#3"],
  ["Enterprise can pick a retention period anywhere from 30 days to 7 years.", "data-export-and-retention#3", "data-export-and-retention#2"],
  ["Pro includes 10,000 automation runs a month and a year of version history.", "guide-pro#1", "guide-pro#2"],
  ["Adding seats on Pro is prorated and charged right away.", "guide-pro#2", "guide-pro#1"],
  ["Enterprise P1 incidents get a response within an hour, around the clock.", "incidents-and-status#1", "incidents-and-status#2"],
  ["We publish a post-incident review within 5 business days of a P1.", "incidents-and-status#2", "incidents-and-status#1"],
  ["Duplicate charges are always refunded in full.", "refund-policy#1", "refund-policy#2"],
  ["Annual Pro charges can be refunded within 14 days, minus the days you've used.", "refund-policy#3", "refund-policy#2"],
  ["Refunds over $2,500 need Finance approval.", "refund-policy#5", "refund-policy#6"],
  ["Enterprise invoices aren't refunded through support.", "refund-policy#4", "refund-policy#3"],
  ["Security issues go to the security queue.", "support-scope-and-escalation#3", "support-scope-and-escalation#4"],
  ["The security team replies within 4 hours, any time of day.", "support-scope-and-escalation#4", "support-scope-and-escalation#3"],
  ["Support doesn't cover building custom integrations or legal advice.", "support-scope-and-escalation#1", "support-scope-and-escalation#2"],
];
// claims that CONTRADICT the passage they cite
const CONTRA: [string, string][] = [
  ["Refunds reach your card within 24 hours.", "refund-policy#1"],
  ["Starter includes a 99.9% uptime SLA with service credits.", "sla-and-service-credits#1"],
  ["We keep your data for 90 days after cancellation.", "data-export-and-retention#2"],
  ["Pro customers get a named Customer Success Manager.", "guide-pro#1"],
  ["Enterprise contracts can be cancelled early through support with no fee.", "cancellation-and-contracts#4"],
  ["Agents can approve refunds of up to $10,000.", "refund-policy#5"],
];

const chunks = new Map(loadCorpus().map((c) => [c.id, c.body]));
const docs = [...new Set([...chunks.keys()].map((k) => k.split("#")[0]))].sort();
const tuneDocs = new Set(docs.filter((_, i) => i % 2 === 0));
const split = (id: string) => (tuneDocs.has(id.split("#")[0]) ? "tune" : "test");

// same scoring as the checker: support score, capped if a figure isn't in the passage
async function score(claim: string, id: string) {
  const [s] = await supportScores(claim, [chunks.get(id)!]);
  return checkSentence(claim, chunks.get(id)!).ok ? s : Math.min(s, 0.19);
}

type P = { label: 0 | 1; score: number; split: string; kind: "pos" | "wrong" | "contra" };
const pairs: P[] = [];
for (const [claim, good, bad] of PARA) {
  pairs.push({ label: 1, score: await score(claim, good), split: split(good), kind: "pos" });
  pairs.push({ label: 0, score: await score(claim, bad), split: split(good), kind: "wrong" });
}
for (const [claim, id] of CONTRA) pairs.push({ label: 0, score: await score(claim, id), split: split(id), kind: "contra" });

const auc = (ps: P[]) => {
  const pos = ps.filter((p) => p.label), neg = ps.filter((p) => !p.label);
  let w = 0;
  for (const a of pos) for (const b of neg) w += a.score > b.score ? 1 : a.score === b.score ? 0.5 : 0;
  return pos.length && neg.length ? w / (pos.length * neg.length) : NaN;
};
const at = (ps: P[], t: number) => {
  const pos = ps.filter((p) => p.label), neg = ps.filter((p) => !p.label);
  const tp = pos.filter((p) => p.score >= t).length, fp = neg.filter((p) => p.score >= t).length;
  return { recall: tp / pos.length, fpr: fp / neg.length, acc: (tp + neg.length - fp) / ps.length };
};
const tune = pairs.filter((p) => p.split === "tune"), test = pairs.filter((p) => p.split === "test");
let bestT = 0.5, bestAcc = -1;
for (let t = 0.05; t <= 0.95; t += 0.01) {
  const m = at(tune, t);
  if (m.acc > bestAcc + 1e-9) { bestAcc = m.acc; bestT = Number(t.toFixed(2)); }
}
const fmt = (m: ReturnType<typeof at>) => `supported claims accepted ${(100 * m.recall).toFixed(0)}% · bad citations accepted ${(100 * m.fpr).toFixed(0)}%`;
console.log(`pairs: ${tune.length} tune / ${test.length} test (docs split ${tuneDocs.size}/${docs.length - tuneDocs.size})`);
console.log(`AUC test: right-vs-wrong source ${auc(test.filter((p) => p.kind !== "contra")).toFixed(3)} · right-vs-contradiction ${auc(test.filter((p) => p.kind !== "wrong")).toFixed(3)}`);
console.log(`threshold chosen on TUNE: ${bestT} (current CITE_SUPPORTED = ${CITE_SUPPORTED})`);
for (const t of [...new Set([bestT, CITE_SUPPORTED])]) {
  const m = at(test, t);
  const contra = test.filter((p) => p.kind === "contra");
  console.log(`  @${t.toFixed(2)} TEST: ${fmt(m)} · contradictions accepted ${contra.filter((p) => p.score >= t).length}/${contra.length}`);
}
if (process.argv.includes("--detail"))
  for (const p of pairs) if ((p.label && p.score < CITE_SUPPORTED) || (!p.label && p.score >= CITE_SUPPORTED)) console.log(`  ${p.kind.padEnd(6)} ${p.split} ${p.score.toFixed(2)}`);
process.exit(0);
EOF