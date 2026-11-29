// Citation checks: run with `npm test` (uses the local reranker; no DB or network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCitations, citationVerdict, stripPhantomRefs } from "../lib/server/agent/citations";
import { NumberGate } from "../lib/server/agent/numberGate";
import { runTurn } from "../lib/server/agent/orchestrator";
import type { AgentEvent } from "../lib/shared/types";

const SOURCES = [
  { ref: "S1", text: "Starter is billed monthly and is not refundable for partial months. The only Starter refunds are billing errors and duplicate charges." },
  { ref: "S2", text: "A Pro annual charge can be refunded within 14 days of the charge date. Inside that window the refund is the full annual amount minus a prorated charge for the days already used." },
  { ref: "S3", text: "Support agents may issue a refund of up to $2,500 per request. Refunds above $2,500 must be approved by Finance." },
];

test("a correctly cited paraphrase is verified", async () => {
  const checks = await checkCitations("Annual Pro charges can be refunded within 14 days, minus the days you've used [S2].", SOURCES);
  assert.equal(checks.length, 1);
  assert.equal(checks[0].status, "supported", JSON.stringify(checks[0]));
  assert.equal(citationVerdict(checks), "supported");
});

test("citing the wrong retrieved source is re-attributed to the right one", async () => {
  const checks = await checkCitations("Refunds over $2,500 need approval from Finance [S1].", SOURCES);
  assert.equal(checks[0].status, "misattributed", JSON.stringify(checks[0]));
  assert.equal(checks[0].suggested, "S3");
  assert.equal(citationVerdict(checks), "partial");
});

test("a claim that contradicts its source is unsupported", async () => {
  const checks = await checkCitations("Agents can approve refunds of up to $10,000 [S3].", SOURCES);
  assert.equal(checks[0].status, "unsupported", JSON.stringify(checks[0]));
  assert.equal(citationVerdict(checks), "unsupported");
});

test("an extra citation next to a good one is only marked weak", async () => {
  const checks = await checkCitations("Starter isn't refundable for partial months [S1][S3].", SOURCES);
  const byRef = Object.fromEntries(checks.map((c) => [c.ref, c.status]));
  assert.equal(byRef.S1, "supported");
  assert.equal(byRef.S3, "weak");
  assert.equal(citationVerdict(checks), "partial");
});

test("citations to sources that were never retrieved are removed while streaming", () => {
  const stripped: string[] = [];
  assert.equal(stripPhantomRefs("Refunds take 5–7 days [S9]. See policy [S1].", new Set(["S1"]), (r) => stripped.push(r)), "Refunds take 5–7 days. See policy [S1].");
  assert.deepEqual(stripped, ["S9"]);

  const out: string[] = [];
  const g = new NumberGate(() => "", (t) => out.push(t), undefined, (c) => stripPhantomRefs(c, new Set(["S1"])));
  for (const tok of ["Starter isn't refundable ", "for partial months [S", "4]. Thanks."]) g.push(tok);
  g.flush();
  assert.equal(out.join(""), "Starter isn't refundable for partial months. Thanks.");
});

test("end to end (fallback engine): a cited policy answer gets per-citation checks", async () => {
  const events: AgentEvent[] = [];
  await runTurn({ sessionId: `cite_${Date.now().toString(36)}`, message: "Can I get a refund on a Pro annual plan?", channel: "chat" }, (e) => events.push(e), new AbortController().signal);
  const check = events.find((e) => e.type === "citation_check") as Extract<AgentEvent, { type: "citation_check" }> | undefined;
  assert.ok(check && check.checks.length > 0, "expected citation checks");
  assert.ok(check.checks.every((c) => c.status !== "phantom" && c.status !== "unsupported"), JSON.stringify(check.checks));
});

test("a sentence mixing account facts with a policy citation is weak, not unsupported", async () => {
  const tool = 'get_subscription → {"tier":"pro","billing":"annual","seats":6,"lastCharge":{"date":"2026-11-20","amount":1740,"method":"Visa ending 4242"}} today 2026-11-28';
  const checks = await checkCitations("Your Pro annual plan with 6 seats was charged $1,740 on 2026-11-20 to your Visa ending 4242 [S2].", SOURCES, tool);
  assert.equal(checks[0].status, "weak", JSON.stringify(checks[0]));
  assert.notEqual(citationVerdict(checks), "unsupported");
});
