// Speech chunking for streamed replies (pure function; no browser needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { takeSpeechChunks } from "../lib/client/speechChunks";

function stream(text: string, neural: boolean) {
  let buf = "", first = true;
  const out: string[] = [];
  for (const tok of text.match(/.{1,4}/gs) ?? []) {
    buf += tok;
    const r = takeSpeechChunks(buf, { first, neural });
    out.push(...r.chunks);
    buf = r.rest;
    first = r.first;
  }
  if (buf.trim()) out.push(buf);
  return out.map((s) => s.trim());
}

const REPLY = "Thanks Maya, you're verified and I've pulled up your plan, which renews yearly. A Pro annual charge can be refunded within 14 days. Shall I go ahead?";

test("neural voice starts at the first clause, then speaks whole sentences", () => {
  const out = stream(REPLY, true);
  assert.equal(out[0], "Thanks Maya, you're verified and I've pulled up your plan,");
  assert.equal(out[1], "which renews yearly.");
  assert.equal(out[2], "A Pro annual charge can be refunded within 14 days.");
  assert.equal(out[3], "Shall I go ahead?");
});

test("a long first sentence without an early comma starts after ~8 words", () => {
  const out = stream("When a subscription ends workspace data is kept for 30 days so the customer can reactivate or export it. Anything else?", true);
  assert.equal(out[0], "When a subscription ends workspace data is kept");
  assert.equal(out[1], "for 30 days so the customer can reactivate or export it.");
});

test("browser voice speaks whole sentences only", () => {
  const out = stream(REPLY, false);
  assert.equal(out[0], "Thanks Maya, you're verified and I've pulled up your plan, which renews yearly.");
  assert.equal(out.length, 3);
});

test("amounts and decimals never split a chunk", () => {
  const out = stream("For your account, I can refund $1,701.86 to Visa ending 4242 today. It arrives in 5–7 business days.", true);
  assert.ok(out.some((c) => c.includes("$1,701.86")), JSON.stringify(out));
  assert.ok(out.every((c) => !/\d[.,]$/.test(c)), JSON.stringify(out));
});

test("several sentences arriving in one token are all released; a tiny one joins the next", () => {
  const r = takeSpeechChunks("Done. Your refund is on its way. It takes 5 days. Anything else", { first: false, neural: true });
  assert.deepEqual(r.chunks, ["Done. Your refund is on its way.", "It takes 5 days."]);
  assert.equal(r.rest, "Anything else");
});
