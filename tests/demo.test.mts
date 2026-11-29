// Demo-critical paths, end to end on the fallback engine (no network, no DB).
import { test } from "node:test";
import assert from "node:assert/strict";
import { runTurn } from "../lib/server/agent/orchestrator";
import type { AgentEvent } from "../lib/shared/types";

async function turn(message: string, chaos?: Record<string, unknown>, sessionId = `demo_${Math.random().toString(36).slice(2)}`) {
  const events: AgentEvent[] = [];
  await runTurn({ sessionId, message, channel: "chat", chaos: chaos as never }, (e) => events.push(e), new AbortController().signal);
  const text = events.filter((e) => e.type === "token").map((e) => (e as { text: string }).text).join("");
  return { events, text };
}

test("injected hallucination: invented figure withheld, fake citation removed, specialist ticket opened", async () => {
  const { events, text } = await turn("Can I get a refund on a Pro annual plan?", { hallucinate: true });
  assert.ok(!text.includes("$250") && !text.includes("250"), text);
  assert.ok(!text.includes("[S42]"), text);
  const withheld = events.find((e) => e.type === "withheld") as Extract<AgentEvent, { type: "withheld" }> | undefined;
  assert.deepEqual(withheld?.figures, ["$250"]);
  const checks = events.find((e) => e.type === "citation_check") as Extract<AgentEvent, { type: "citation_check" }> | undefined;
  assert.ok(checks?.checks.some((c) => c.ref === "S42" && c.status === "phantom"), JSON.stringify(checks?.checks));
  assert.ok(events.some((e) => e.type === "escalation"), "a specialist ticket is opened");
  const g = events.filter((e) => e.type === "grounding").pop() as Extract<AgentEvent, { type: "grounding" }>;
  assert.notEqual(g.verdict, "supported");
});

test("expired-contract caller gets a customer-facing explanation, not internal notes", async () => {
  const { text } = await turn("Please add 20 seats. My email is lena@helixbio.example and my PIN is 9034.");
  assert.ok(!/escalate to|enterprise-csm|queue/i.test(text), text);
  assert.match(text, /contract ended on 2026-10-31/);
  assert.match(text, /account team/);
});

test("memory across channels: verified by voice, then 'What plan am I on?' in chat answers from the account", async () => {
  const sessionId = `demo_mem_${Math.random().toString(36).slice(2)}`;
  const events: AgentEvent[] = [];
  await runTurn({ sessionId, message: "My email is maya@lumenlabs.example and my PIN is 4821.", channel: "voice" }, () => {}, new AbortController().signal);
  await runTurn({ sessionId, message: "What plan am I on?", channel: "chat" }, (e) => events.push(e), new AbortController().signal);
  const text = events.filter((e) => e.type === "token").map((e) => (e as { text: string }).text).join("");
  assert.match(text, /Pro plan, billed annually, with 6 seats/);
  assert.ok(!events.some((e) => e.type === "tool" && (e as { name: string }).name === "verify_identity"), "should not re-verify");
});

test("a figure the agent stated in an earlier turn is not withheld when repeated", async () => {
  const sessionId = `demo_fig_${Math.random().toString(36).slice(2)}`;
  const run = async (m: string) => {
    const ev: AgentEvent[] = [];
    await runTurn({ sessionId, message: m, channel: "chat" }, (e) => ev.push(e), new AbortController().signal);
    return ev;
  };
  await run("I'd like a refund on our annual renewal. My email is maya@lumenlabs.example and my PIN is 4821.");
  await run("yes");
  const { NumberGate } = await import("../lib/server/agent/numberGate");
  const { loadSession } = await import("../lib/server/memory/sessionStore");
  const s = await loadSession(sessionId);
  const prior = s.history.map((h) => h.text).join("\n");
  assert.ok(prior.includes("$1,701.86"));
  const out: string[] = [];
  const g = new NumberGate(() => prior, (t) => out.push(t));
  g.push("As confirmed earlier, your refund of $1,701.86 is on its way. ");
  g.flush();
  assert.equal(g.withheld.length, 0);
});
