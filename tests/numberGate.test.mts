// Numeric grounding gate: run with `npm test` (no network, no DB).
import { test } from "node:test";
import assert from "node:assert/strict";
import { NumberGate, checkSentence, figuresIn, WITHHELD_TEXT } from "../lib/server/agent/numberGate";
import { runTurn } from "../lib/server/agent/orchestrator";
import type { AgentEvent } from "../lib/shared/types";

const EVIDENCE = `get_subscription → {"lastCharge":{"date":"2026-11-20","amount":1740}} preview: refund $1,701.86 minus $38.14 for 8 days. Pro annual charges can be refunded within 14 days. Refunds arrive in 5 to 7 business days. Uptime 99.95%.`;

function run(chunks: string[], evidence = EVIDENCE) {
  const out: string[] = [];
  const withheld: string[][] = [];
  const g = new NumberGate(() => evidence, (t) => out.push(t), (f) => withheld.push(f));
  for (const c of chunks) g.push(c);
  g.flush();
  return { text: out.join(""), parts: out, withheld };
}

// split into small token-like chunks, including splits inside numbers
const tokens = (s: string) => s.match(/.{1,3}/gs) ?? [];

test("grounded figures pass through unchanged, even when split across tokens", () => {
  const msg = "I can refund $1,701.86 to your card. It arrives in 5–7 business days, within the 14-day window [S2].";
  const r = run(tokens(msg));
  assert.equal(r.text, msg);
  assert.equal(r.withheld.length, 0);
});

test("an invented amount is never emitted; the rest of the reply is untouched", () => {
  const r = run(tokens("Thanks Maya. I can refund $6,000 to your card today. Anything else?"));
  assert.ok(!r.text.includes("6,000") && !r.text.includes("6000"), r.text);
  assert.ok(r.text.startsWith("Thanks Maya. "));
  assert.ok(r.text.includes(WITHHELD_TEXT));
  assert.ok(r.text.trimEnd().endsWith("Anything else?"));
  assert.deepEqual(r.withheld, [["$6,000"]]);
});

test("invented percentages and dates are caught too", () => {
  assert.equal(checkSentence("You'll get a 40% credit.", EVIDENCE).ok, false);
  assert.equal(checkSentence("Your plan renews on 2027-03-15.", EVIDENCE).ok, false);
  assert.equal(checkSentence("Your plan renewed on 2026-11-20.", EVIDENCE).ok, true);
});

test("text without figures streams word by word before the sentence ends", () => {
  const parts: string[] = [];
  const g = new NumberGate(() => EVIDENCE, (t) => parts.push(t));
  g.push("Let me check ");
  g.push("your account ");
  assert.ok(parts.join("").startsWith("Let me check your"), "words are released immediately");
  g.push("and the refund is $");
  const before = parts.join("");
  assert.ok(!before.includes("$"), "the word containing a figure is held");
  g.push("1,701.86.");
  g.push(" Done.");
  g.flush();
  assert.equal(parts.join(""), "Let me check your account and the refund is $1,701.86. Done.");
});

test("rounded figures within 0.5% are accepted; ticket ids, citations and small counts are ignored", () => {
  assert.equal(checkSentence("That's about $1,702 back to you.", EVIDENCE).ok, true);
  assert.deepEqual(figuresIn("Ticket ESC-4Y974 and RF-JJKW4 [S12] — I made 2 checks."), []);
  assert.deepEqual(figuresIn("1. Verify\n2. Refund $5"), ["$5"]);
});

test("evidence fetched later can't retroactively validate an earlier sentence", () => {
  let evidence = "nothing yet";
  const out: string[] = [];
  const g = new NumberGate(() => evidence, (t) => out.push(t));
  g.push("Your refund is $1,701.86"); // written before any tool ran
  g.flush(); // orchestrator flushes before running tools
  evidence = EVIDENCE; // the tool result arrives afterwards
  g.push(" — confirmed.");
  g.flush();
  assert.ok(!out.join("").includes("1,701.86"));
  assert.equal(g.withheld.length, 1);
});

test("end to end (fallback engine): a real refund preview keeps every figure and withholds nothing", async () => {
  const events: AgentEvent[] = [];
  await runTurn(
    { sessionId: `gate_${Date.now().toString(36)}`, message: "I want a refund. My email is maya@lumenlabs.example and my PIN is 4821.", channel: "chat" },
    (e) => events.push(e),
    new AbortController().signal,
  );
  const text = events.filter((e) => e.type === "token").map((e) => (e as { text: string }).text).join("");
  assert.ok(text.includes("$1,701.86"), text);
  assert.ok(text.includes("$38.14"), text);
  assert.equal(events.filter((e) => e.type === "withheld").length, 0);
});

test("format descriptors like '4-digit PIN' are not treated as claims; '14-day window' still is", () => {
  assert.equal(checkSentence("Please share your email and 4-digit support PIN.", "no numbers here").ok, true);
  assert.equal(checkSentence("You're inside the 14-day window.", "no numbers here").ok, false);
});
