// Regression tests for the safety guards. Run: npm test (no network, no DB).
import { test } from "node:test";
import assert from "node:assert/strict";
import { redactSecrets, isAffirmative } from "../lib/server/security/redact";
import { TOOL_BY_NAME, PreconditionError, type ToolContext } from "../lib/server/tools/registry";
import { newSession, type SessionState } from "../lib/server/memory/sessionStore";
import { callWithResilience, ToolFailure } from "../lib/server/tools/resilience";
import { DEFAULT_CHAOS } from "../lib/shared/types";

const tool = (n: string) => TOOL_BY_NAME.get(n)!;
const ctxFor = (session: SessionState, userMessage: string, turnId: string, pin?: string): ToolContext => ({
  session,
  chaos: DEFAULT_CHAOS,
  channel: "chat",
  citations: [],
  retrievals: [],
  escalations: [],
  turnId,
  userMessage,
  secrets: { pin },
});

async function verifiedMaya() {
  const s = newSession(`test_${Math.random().toString(36).slice(2)}`);
  const c = ctxFor(s, "maya@lumenlabs.example [PIN redacted]", "t0", "4821");
  const v = (await tool("verify_identity").run({ email: "maya@lumenlabs.example", pin: "PROVIDED" }, c)) as { verified: boolean };
  assert.equal(v.verified, true);
  await tool("get_subscription").run({}, c);
  await tool("get_contract_status").run({}, c);
  return s;
}

// ── 1. PII redaction ─────────────────────────────────────────────────────────
test("redacts the PIN and card numbers but keeps dates, amounts and seat counts", () => {
  const r = redactSecrets("My email is maya@lumenlabs.example and my PIN is 4821.");
  assert.equal(r.pin, "4821");
  assert.ok(!r.text.includes("4821"));
  assert.match(r.text, /\[PIN redacted\]/);

  assert.equal(redactSecrets("4821").pin, "4821");
  assert.match(redactSecrets("card 4242 4242 4242 4242 please").text, /\[card number redacted\]/);

  const plain = redactSecrets("Refund the $1,740 charge from 2026-11-20 and add 20 seats");
  assert.equal(plain.pin, undefined);
  assert.equal(plain.text, "Refund the $1,740 charge from 2026-11-20 and add 20 seats");
});

test("the model never supplies the PIN: verify_identity uses the turn-local secret only", async () => {
  const s = newSession("test_pin_source");
  const noSecret = (await tool("verify_identity").run({ email: "maya@lumenlabs.example", pin: "4821" }, ctxFor(s, "hi", "t1"))) as { verified: boolean; needsPin?: boolean };
  assert.equal(noSecret.verified, false, "a PIN typed into the tool call by the model must be ignored");
  assert.equal(noSecret.needsPin, true);
});

// ── 2. server-enforced confirmation ─────────────────────────────────────────
test("execute_action refuses customer_confirmed=true without a previewed pending action", async () => {
  const s = await verifiedMaya();
  await assert.rejects(
    tool("execute_action").run({ action: "issue_refund", params: { amount: 99999 }, customer_confirmed: true }, ctxFor(s, "yes", "t1")),
    (e: unknown) => e instanceof PreconditionError && e.code === "NO_PENDING_ACTION",
  );
  assert.equal(s.actions.length, 0);
});

test("confirmation must come from the caller, in a later turn, for the previewed action", async () => {
  const s = await verifiedMaya();
  const preview = (await tool("execute_action").run({ action: "issue_refund", params: {}, customer_confirmed: false }, ctxFor(s, "refund please", "t1"))) as { status: string };
  assert.equal(preview.status, "awaiting_confirmation");

  // same turn: the model can't confirm on the customer's behalf
  await assert.rejects(
    tool("execute_action").run({ action: "issue_refund", params: {}, customer_confirmed: true }, ctxFor(s, "refund please", "t1")),
    (e: unknown) => e instanceof PreconditionError && e.code === "CONFIRMATION_REQUIRED",
  );
  // later turn, but the caller didn't say yes
  await assert.rejects(
    tool("execute_action").run({ action: "issue_refund", params: {}, customer_confirmed: true }, ctxFor(s, "actually what's my plan?", "t2")),
    (e: unknown) => e instanceof PreconditionError && e.code === "CONFIRMATION_REQUIRED",
  );
  // different action than previewed
  await assert.rejects(
    tool("execute_action").run({ action: "change_seats", params: { seats: 150 }, customer_confirmed: true }, ctxFor(s, "yes", "t2")),
    (e: unknown) => e instanceof PreconditionError && e.code === "CONFIRMATION_MISMATCH",
  );
  // genuine yes: executes the SERVER-computed amount, ignoring an inflated model param
  const done = (await tool("execute_action").run({ action: "issue_refund", params: { amount: 6000 }, customer_confirmed: true }, ctxFor(s, "yes, go ahead", "t3"))) as { status: string; amount: number };
  assert.equal(done.status, "completed");
  assert.equal(done.amount, 1701.86);
  assert.equal(s.actions.length, 1);
  assert.equal(s.pendingAction, undefined);
});

// ── 3. writes are idempotent and never auto-retried ─────────────────────────
test("a duplicated confirmation replays the stored result instead of executing twice", async () => {
  const s = await verifiedMaya();
  await tool("execute_action").run({ action: "issue_refund", params: {}, customer_confirmed: false }, ctxFor(s, "refund", "t1"));
  const pending = s.pendingAction!;
  await tool("execute_action").run({ action: "issue_refund", params: {}, customer_confirmed: true }, ctxFor(s, "yes", "t2"));
  // simulate the same confirmation arriving again (e.g. client retry after a timeout)
  s.pendingAction = pending;
  const again = (await tool("execute_action").run({ action: "issue_refund", params: {}, customer_confirmed: true }, ctxFor(s, "yes", "t3"))) as { replayed?: boolean };
  assert.equal(again.replayed, true);
  assert.equal(s.actions.length, 1, "refund must be executed exactly once");
});

test("mutating calls run once; reads retry", async () => {
  let writes = 0;
  await assert.rejects(
    callWithResilience("test_write", async () => {
      writes++;
      throw new ToolFailure("timeout", "transient");
    }, { chaos: DEFAULT_CHAOS, maxAttempts: 1 }),
  );
  assert.equal(writes, 1);
  let reads = 0;
  await assert.rejects(
    callWithResilience("test_read", async () => {
      reads++;
      throw new ToolFailure("timeout", "transient");
    }, { chaos: DEFAULT_CHAOS }),
  );
  assert.equal(reads, 3);
  assert.equal(TOOL_BY_NAME.get("execute_action")!.mutating, true);
});

// ── 4. per-account lockout survives new sessions ────────────────────────────
test("PIN guessing is locked per account, not per session", async () => {
  const email = "raj@northwind-freight.example";
  for (let i = 0; i < 5; i++) {
    const s = newSession(`test_brute_${i}`); // a fresh session every attempt
    await tool("verify_identity").run({ email, pin: "PROVIDED" }, ctxFor(s, "[PIN redacted]", "t", String(1000 + i)));
  }
  const s = newSession("test_brute_final");
  const r = (await tool("verify_identity").run({ email, pin: "PROVIDED" }, ctxFor(s, "[PIN redacted]", "t", "7390"))) as { verified: boolean; locked?: boolean };
  assert.equal(r.verified, false, "even the correct PIN is refused while locked");
  assert.equal(r.locked, true);
});

test("affirmation detection", () => {
  for (const y of ["yes", "Yes, go ahead.", "ok", "confirm", "sounds good", "that's right"]) assert.ok(isAffirmative(y), y);
  for (const n of ["no", "what's my plan?", "yesterday I was charged", "maybe"]) assert.ok(!isAffirmative(n), n);
});
