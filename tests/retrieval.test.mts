// Retrieval pipeline: bge embeddings + hybrid first stage + cross-encoder rerank.
// Needs the local model files (`npm run models`); no DB or network at test time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { retrieve } from "../lib/server/rag/retrieve";
import { localRerank } from "../lib/server/rag/localModels";

test("cross-encoder scores the answering passage far above unrelated ones", async () => {
  const [good, bad1, bad2] = await localRerank("Can I get a refund on my annual Pro plan?", [
    "A Pro annual charge can be refunded within 14 days of the charge date.",
    "Invoices are issued on the billing date and emailed to the billing contact.",
    "Enterprise includes SAML/OIDC single sign-on.",
  ]);
  assert.ok(good > 0.9 && bad1 < 0.1 && bad2 < 0.1, `${good} ${bad1} ${bad2}`);
});

test("reranked retrieval puts the right policy section first", async () => {
  const cases: [string, string][] = [
    ["Can I get a refund on my annual Pro plan?", "refund-policy"],
    ["How long is the grace period when an account is past due?", "billing-and-invoices"],
    ["How much notice do we need to give to not renew our enterprise contract?", "cancellation-and-contracts"],
  ];
  for (const [q, doc] of cases) {
    const r = await retrieve(q);
    assert.equal(r.reranker !== null, true, "reranker should run");
    assert.equal(r.results[0].chunk.docId, doc, q);
    assert.notEqual(r.band, "low", q);
  }
});

test("off-topic questions get near-zero confidence and escalate", async () => {
  for (const q of ["What is the capital of France?", "Write me a Python function to reverse a list"]) {
    const r = await retrieve(q);
    assert.equal(r.band, "low", q);
    assert.ok(r.confidence < 0.1, `${q}: ${r.confidence}`);
  }
});

test("tier filter keeps Enterprise-only policy away from Starter customers", async () => {
  const r = await retrieve("How are SLA service credits calculated?", { tier: "starter" });
  assert.ok(r.results.every((x) => x.chunk.tier === "all" || x.chunk.tier === "starter"));
});
