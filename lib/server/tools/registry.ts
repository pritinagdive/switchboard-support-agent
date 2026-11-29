import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import { retrieve, type RetrievalResult } from "../rag/retrieve";
import { CONTRACTS, CUSTOMERS, SIM_TODAY, SUBSCRIPTIONS, daysBetween } from "./mockData";
import type { SessionState } from "../memory/sessionStore";
import type { Channel, Citation, ChaosSettings } from "@/lib/shared/types";
import { isAffirmative } from "../security/redact";
import { clearFailures, lockState, recordFailure, MAX_FAILURES } from "../security/lockout";

// ─────────────────────────────────────────────────────────────────────────────
// Tool registry. Each tool has: a JSON schema for Claude, a zod schema we
// validate against before running (eager input streaming means the server no
// longer validates for us), preconditions enforced in code, and a pure-ish run().
// ─────────────────────────────────────────────────────────────────────────────

export interface ToolContext {
  session: SessionState;
  chaos: ChaosSettings;
  channel: Channel;
  citations: Citation[];
  retrievals: RetrievalResult[];
  escalations: { ticketId: string; queue: string; reason: string }[];
  /** current turn id and the caller's own (redacted) latest message */
  turnId: string;
  userMessage: string;
  /** turn-local secrets (never persisted, never sent to a model) */
  secrets: { pin?: string };
}

const PENDING_TTL_MS = 10 * 60_000;

export class PreconditionError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const requireVerified = (ctx: ToolContext) => {
  if (!ctx.session.customer)
    throw new PreconditionError(
      "IDENTITY_REQUIRED",
      "Identity not verified. Ask the customer for their account email and 4-digit support PIN, then call verify_identity.",
    );
  return ctx.session.customer;
};

const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ticketId = (p: string) => `${p}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;

async function searchAndCite(ctx: ToolContext, query: string, tier: string | null, onlyTierDocs = false) {
  const r = await retrieve(query, { tier, k: 4, refOffset: ctx.citations.length });
  const results = onlyTierDocs && tier ? r.results.filter((x) => x.chunk.tier === tier || x.chunk.tier === "all") : r.results;
  ctx.retrievals.push(r);
  for (const x of results) {
    ctx.citations.push({
      ref: x.ref,
      docId: x.chunk.docId,
      title: x.chunk.title,
      section: x.chunk.section,
      tier: x.chunk.tier,
      score: Number(x.fused.toFixed(3)),
      snippet: x.chunk.body.slice(0, 280),
    });
  }
  return {
    confidence: r.confidence,
    band: r.band,
    guidance:
      r.band === "low"
        ? "LOW CONFIDENCE: the knowledge base does not clearly answer this. Do not guess. Tell the customer you'll route it to a specialist and call escalate_to_human."
        : r.band === "medium"
          ? "MEDIUM CONFIDENCE: answer only what the sources state explicitly, cite them, and offer a human if anything is unclear."
          : "HIGH CONFIDENCE: answer from these sources and cite them.",
    sources: results.map((x) => ({ ref: x.ref, title: x.chunk.title, section: x.chunk.section, tier: x.chunk.tier, text: x.chunk.body })),
  };
}

// ── action policy engine (deterministic: the LLM proposes, code disposes) ──
type ActionResult = {
  status: "completed" | "denied" | "needs_escalation";
  /** future-tense description used for the confirmation prompt */
  proposal?: string;
  /** what to tell the caller (message is internal context for the model/trace) */
  customer?: string;
  confirmation?: string;
  message: string;
  policy: string;
  amount?: number;
};

function runAction(ctx: ToolContext, action: string, params: Record<string, unknown>): ActionResult {
  const s = ctx.session;
  const sub = s.facts.subscription!;
  const con = s.facts.contract!;
  const record = (r: ActionResult) => {
    if (r.status === "completed" && r.confirmation) s.actions.push({ id: r.confirmation, action, status: r.status, ts: Date.now() });
    return r;
  };

  if (con.status === "expired" && action !== "schedule_callback")
    return { status: "needs_escalation", message: "Contract is expired; support cannot change it. Escalate to enterprise-csm for renewal.", customer: `Your contract ended on ${con.termEnd}, so your workspace is read-only and I can't make changes to it from here. Renewals go through your account manager${con.csm ? `, ${con.csm}` : ""}.`, policy: "cancellation-and-contracts › Expired contracts" };

  switch (action) {
    case "issue_refund": {
      if (sub.tier === "enterprise")
        return { status: "denied", message: "Enterprise invoices are not refunded through support; SLA credits or the CSM handle disputes.", customer: "Enterprise invoices aren't refunded through support; billing questions on your contract are handled with service credits or by your account manager.", policy: "refund-policy › Enterprise refunds" };
      if (sub.billing !== "annual")
        return { status: "denied", message: `${sub.tier} ${sub.billing} plans are not refunded for partial periods; only billing errors are refundable, and none is on file.`, customer: `Monthly ${sub.tier === "pro" ? "Pro" : "Starter"} plans aren't refunded for partial months, and I don't see a billing error or duplicate charge on your account.`, policy: "refund-policy › Starter / Pro monthly refunds" };
      const age = daysBetween(sub.lastCharge.date, SIM_TODAY);
      if (age > 14)
        return { status: "denied", message: `The annual charge is ${age} days old; the refund window is 14 days. Auto-renewal can be turned off instead.`, customer: `Your annual charge was ${age} days ago, which is outside the 14-day refund window. I can turn off auto-renewal so it doesn't renew next year.`, policy: "refund-policy › Pro annual refunds" };
      const used = Math.round(((sub.lastCharge.amount * age) / 365) * 100) / 100;
      const max = Math.round((sub.lastCharge.amount - used) * 100) / 100;
      const amount = Math.min(Number(params.amount ?? max) || max, max);
      if (amount > 2500)
        return { status: "needs_escalation", amount, message: `Refund of ${money(amount)} exceeds the $2,500 agent limit; Finance must approve via billing-tier2.`, customer: `A refund of ${money(amount)} is above what I can approve myself, so it needs sign-off from our Finance team.`, policy: "refund-policy › Approval limits" };
      con.status = "active";
      sub.autoRenew = false;
      return record({
        status: "completed",
        amount,
        proposal: `refund ${money(amount)} to ${sub.lastCharge.method} — the ${money(sub.lastCharge.amount)} annual charge minus ${money(used)} for the ${age} days already used. It arrives in 5–7 business days, and auto-renewal is turned off.`,
        confirmation: ticketId("RF"),
        message: `Refund of ${money(amount)} issued to ${sub.lastCharge.method} (${money(sub.lastCharge.amount)} annual charge minus ${money(used)} for ${age} days used). Arrives in 5–7 business days.`,
        policy: "refund-policy › Pro annual refunds",
      });
    }
    case "apply_service_credit": {
      if (sub.tier !== "enterprise")
        return { status: "denied", message: "Service credits apply only to Enterprise contracts.", customer: "Service credits are part of the Enterprise uptime commitment, so they don't apply to your plan.", policy: "sla-and-service-credits" };
      const month = String(params.month ?? "");
      const uptime = con.uptimeByMonth?.[month];
      if (uptime === undefined)
        return { status: "denied", message: `No uptime record for "${month}". Available months: ${Object.keys(con.uptimeByMonth ?? {}).join(", ")}.`, policy: "sla-and-service-credits › Claiming a credit" };
      const pct = uptime >= 99.95 ? 0 : uptime >= 99 ? 10 : uptime >= 95 ? 25 : 50;
      if (pct === 0)
        return { status: "denied", message: `Uptime for ${month} was ${uptime}%, which meets the 99.95% commitment; no credit is due.`, customer: `Your measured uptime for ${month} was ${uptime}%, which meets our 99.95% commitment, so no credit is due for that month.`, policy: "sla-and-service-credits › Service credit schedule" };
      const amount = Math.round(sub.lastCharge.amount * pct) / 100;
      if (pct > 25)
        return { status: "needs_escalation", amount, message: `A ${pct}% credit needs CSM approval.`, customer: `A ${pct}% credit needs approval from your account manager.`, policy: "sla-and-service-credits › Approval limits for credits" };
      return record({
        status: "completed",
        amount,
        proposal: `apply a ${pct}% service credit of ${money(amount)} for ${month} (measured uptime ${uptime}%, below the 99.95% commitment) to your next invoice.`,
        confirmation: ticketId("CR"),
        message: `${pct}% service credit (${money(amount)}) for ${month} (measured uptime ${uptime}%) applied to the next invoice.`,
        policy: "sla-and-service-credits › Service credit schedule",
      });
    }
    case "retry_payment": {
      if (con.status !== "past_due")
        return { status: "denied", message: "There is no failed payment to retry; the account is in good standing.", customer: "There's no failed payment on your account — it's in good standing.", policy: "billing-and-invoices › Failed payments" };
      con.status = "active";
      sub.lastCharge = { ...sub.lastCharge, method: sub.lastCharge.method.replace(" (declined)", "") + " — retry succeeded" };
      return record({ status: "completed", amount: sub.lastCharge.amount, proposal: `retry the ${money(sub.lastCharge.amount)} payment on your card on file now; if it succeeds your workspace is active again immediately.`, confirmation: ticketId("PY"), message: `Payment retry of ${money(sub.lastCharge.amount)} succeeded; the workspace is active again.`, policy: "billing-and-invoices › Past-due accounts" });
    }
    case "reset_mfa": {
      if (sub.tier === "enterprise")
        return { status: "denied", message: "Enterprise users sign in through their identity provider; their workspace admin must reset MFA there.", customer: "Your workspace signs in through your company's identity provider, so your admin resets MFA there — I can't do it from here.", policy: "account-security-and-mfa › MFA resets on Enterprise" };
      return record({ status: "completed", proposal: "queue an MFA reset with a 24-hour security hold and email a cancellation link to your account address.", confirmation: ticketId("MFA"), message: "MFA reset queued with a 24-hour security hold; a cancellation link was emailed to the account address.", policy: "account-security-and-mfa › MFA resets on Starter and Pro" });
    }
    case "change_seats": {
      const seats = Number(params.seats);
      if (!Number.isFinite(seats) || seats < 1) return { status: "denied", message: "Provide the new total seat count.", policy: "guide-pro › Seat changes" };
      if (sub.tier === "enterprise") return { status: "needs_escalation", message: "Enterprise seat true-ups go through the CSM.", customer: "Seat changes on an Enterprise contract go through your account manager.", policy: "guide-enterprise › Working with the CSM" };
      const cap = sub.tier === "starter" ? 5 : 200;
      if (seats > cap) return { status: "denied", message: `${sub.tier} allows at most ${cap} seats${sub.tier === "starter" ? "; upgrading to Pro would allow more" : ""}.`, policy: "plans-and-tiers" };
      const prev = sub.seats;
      sub.seats = seats;
      return record({ status: "completed", proposal: `change your seats from ${prev} to ${seats}${seats > prev ? "; the added seats are prorated and billed today" : "; the reduction takes effect at your next renewal"}.`, confirmation: ticketId("ST"), message: `Seats changed from ${prev} to ${seats}. ${seats > prev ? "The added seats are prorated and billed today." : "The reduction takes effect at the next renewal."}`, policy: "guide-pro › Seat changes" });
    }
    case "upgrade_plan": {
      const target = String(params.target_tier ?? "");
      if (target === "enterprise") return { status: "needs_escalation", message: "Upgrades to Enterprise need a signed order form; hand to the Enterprise sales queue.", customer: "Moving to Enterprise needs a signed order form, so our Enterprise team will take it from here.", policy: "plans-and-tiers › Changing tiers" };
      if (sub.tier === "starter" && target === "pro") {
        sub.tier = "pro";
        sub.pricePerSeat = 29;
        return record({ status: "completed", proposal: "upgrade you to Pro (monthly, $29 per seat), prorated and billed today.", confirmation: ticketId("UP"), message: "Upgraded to Pro (monthly, $29/seat). The difference is prorated and billed today.", policy: "plans-and-tiers › Changing tiers" });
      }
      return { status: "denied", message: `Cannot change from ${sub.tier} to "${target}" through support.`, policy: "plans-and-tiers › Changing tiers" };
    }
    case "cancel_subscription": {
      if (sub.tier === "enterprise") return { status: "needs_escalation", message: "Enterprise contracts can't be cancelled early through support; the CSM negotiates termination.", customer: "Enterprise contracts can't be cancelled early through support; your account manager handles that.", policy: "cancellation-and-contracts › Enterprise non-renewal" };
      sub.autoRenew = false;
      return record({ status: "completed", proposal: sub.billing === "annual" ? `turn off auto-renewal so your plan ends on ${con.termEnd}.` : `cancel at the end of your current period (${con.termEnd}), with no partial refund.`, confirmation: ticketId("CX"), message: sub.billing === "annual" ? `Auto-renewal turned off; the plan stays active until ${con.termEnd}.` : `Cancellation scheduled for the end of the current period (${con.termEnd}); no partial refund.`, policy: "cancellation-and-contracts" });
    }
    case "schedule_callback": {
      return record({ status: "completed", proposal: `request a callback${con.csm ? ` from ${con.csm}, your CSM,` : ""} for ${String(params.when ?? "the next business day")}.`, confirmation: ticketId("CB"), message: `Callback requested${con.csm ? ` from ${con.csm} (CSM)` : ""} for ${String(params.when ?? "the next business day")}.`, policy: "guide-enterprise › Working with the CSM" });
    }
    default:
      return { status: "denied", message: `Unknown action "${action}".`, policy: "—" };
  }
}

// ── registry ─────────────────────────────────────────────────────────────────
export interface ToolDef {
  name: string;
  label: string;
  description: string;
  input_schema: Anthropic.Tool["input_schema"];
  zod: z.ZodType<Record<string, unknown>>;
  /** pure tools (local lookups) are never fault-injected */
  pure?: boolean;
  /** tools with side effects: executed at most once per call, never auto-retried */
  mutating?: boolean;
  run: (input: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

const ACTIONS = ["issue_refund", "apply_service_credit", "retry_payment", "reset_mfa", "change_seats", "upgrade_plan", "cancel_subscription", "schedule_callback"] as const;
const QUEUES = ["billing-tier2", "security", "enterprise-csm", "general"] as const;

export const TOOLS: ToolDef[] = [
  {
    name: "verify_identity",
    label: "Verify identity",
    description:
      "Verify the caller with their account email and 4-digit support PIN. Required before any account-specific tool. Never ask for passwords or card numbers. The PIN is redacted from your view: when the customer has given it, pass pin \"PROVIDED\" and the server supplies the real value.",
    input_schema: {
      type: "object",
      properties: { email: { type: "string" }, pin: { type: "string", description: 'Always "PROVIDED" — the server substitutes the PIN the customer gave' } },
      required: ["email", "pin"],
      additionalProperties: false,
    },
    zod: z.object({ email: z.string().min(3), pin: z.string().min(1).max(20) }),
    async run(input, ctx) {
      const email = String(input.email).trim().toLowerCase();
      // The real PIN only ever comes from the caller's own message this turn.
      const pin = ctx.secrets.pin;
      if (!pin) return { verified: false, needsPin: true, message: "No PIN was provided in the customer's latest message. Ask them for their 4-digit support PIN." };
      const lock = await lockState(email);
      if (lock.locked || ctx.session.verifyAttempts >= MAX_FAILURES)
        return { verified: false, locked: true, message: `Verification is locked for this account for ${lock.minutesLeft || 15} minutes after repeated failures. Escalate to the security queue.` };
      const c = CUSTOMERS.find((x) => x.email === email && x.pin === pin);
      if (!c) {
        ctx.session.verifyAttempts += 1;
        const f = await recordFailure(email);
        return f.locked
          ? { verified: false, locked: true, message: "Too many failed attempts; verification for this account is locked. Escalate to the security queue." }
          : { verified: false, attemptsLeft: f.attemptsLeft, message: "Email and PIN do not match. Do not reveal which one is wrong." };
      }
      await clearFailures(email);
      ctx.session.verifyAttempts = 0;
      ctx.session.customer = { customerId: c.id, id: c.id, name: c.name, email: c.email, company: c.company, verifiedVia: ctx.channel };
      return { verified: true, customer: { name: c.name, company: c.company, role: c.role } };
    },
  },
  {
    name: "get_subscription",
    label: "Subscription tier",
    description: "Look up the verified customer's subscription: tier, billing cycle, seats, last charge and auto-renew.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    zod: z.object({}).passthrough(),
    async run(_i, ctx) {
      const c = requireVerified(ctx);
      const sub = ctx.session.facts.subscription ?? structuredClone(SUBSCRIPTIONS[c.customerId]);
      ctx.session.facts.subscription = sub;
      ctx.session.facts.subscriptionCheckedAt = Date.now();
      Object.assign(ctx.session.customer!, { tier: sub.tier, billing: sub.billing, seats: sub.seats });
      return sub;
    },
  },
  {
    name: "get_contract_status",
    label: "Contract status",
    description: "Look up the verified customer's contract status (active, past_due, in_notice, expired), term dates, CSM and monthly uptime (Enterprise).",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    zod: z.object({}).passthrough(),
    async run(_i, ctx) {
      const c = requireVerified(ctx);
      const con = ctx.session.facts.contract ?? structuredClone(CONTRACTS[c.customerId]);
      ctx.session.facts.contract = con;
      ctx.session.facts.contractCheckedAt = Date.now();
      Object.assign(ctx.session.customer!, { contractStatus: con.status, termEnd: con.termEnd });
      return { ...con, today: SIM_TODAY };
    },
  },
  {
    name: "search_policies",
    label: "Search policies",
    description:
      "Hybrid search over Kiln support policies. Returns numbered sources [S#] with a grounding confidence. If the customer's tier is known, results are filtered to their tier automatically. Call this before answering any policy question.",
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "A focused search query in policy vocabulary" } },
      required: ["query"],
      additionalProperties: false,
    },
    zod: z.object({ query: z.string().min(2) }),
    async run(input, ctx) {
      return searchAndCite(ctx, String(input.query), ctx.session.facts.subscription?.tier ?? null);
    },
  },
  {
    name: "get_tier_guide",
    label: "Tier playbook",
    description:
      "Pull the tier-specific guide (entitlements and what support may do) for the verified customer's tier. Requires get_subscription first.",
    input_schema: {
      type: "object",
      properties: { topic: { type: "string", description: "What you need from the guide, e.g. 'what support can do', 'seat changes'" } },
      required: ["topic"],
      additionalProperties: false,
    },
    zod: z.object({ topic: z.string() }),
    async run(input, ctx) {
      requireVerified(ctx);
      const tier = ctx.session.facts.subscription?.tier;
      if (!tier) throw new PreconditionError("SUBSCRIPTION_REQUIRED", "Call get_subscription first so the tier is known.");
      ctx.session.facts.guideTier = tier;
      return { tier, ...(await searchAndCite(ctx, `${tier} tier guide ${String(input.topic)}`, tier, true)) };
    },
  },
  {
    name: "execute_action",
    label: "Execute action",
    description:
      "Execute an account action for the verified customer. Two steps: first call with customer_confirmed=false to get a server-computed preview, tell the customer exactly what will happen and ask them to confirm; then, in a LATER turn after the customer says yes, call again with customer_confirmed=true (the server executes the previewed parameters and checks the customer's reply itself). Requires verify_identity, get_subscription and get_contract_status. A needs_escalation result means call escalate_to_human.",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS] },
        params: {
          type: "object",
          description: "issue_refund:{amount?} · apply_service_credit:{month:'YYYY-MM'} · change_seats:{seats} · upgrade_plan:{target_tier} · schedule_callback:{when}",
          additionalProperties: true,
        },
        customer_confirmed: { type: "boolean" },
      },
      required: ["action", "params", "customer_confirmed"],
      additionalProperties: false,
    },
    zod: z.object({ action: z.enum(ACTIONS), params: z.record(z.string(), z.unknown()), customer_confirmed: z.boolean() }),
    mutating: true,
    async run(input, ctx) {
      requireVerified(ctx);
      const missing = [
        !ctx.session.facts.subscription && "get_subscription",
        !ctx.session.facts.contract && "get_contract_status",
      ].filter(Boolean);
      if (missing.length)
        throw new PreconditionError("PRECONDITION_FAILED", `Before executing actions you must call: ${missing.join(", ")}.`);
      const action = String(input.action);
      const params = (input.params ?? {}) as Record<string, unknown>;
      if (!input.customer_confirmed) {
        // Dry run against a copy of the account so the agent can quote exact amounts.
        const shadow: ToolContext = { ...ctx, session: structuredClone(ctx.session) };
        const preview = runAction(shadow, action, params);
        if (preview.status === "completed") {
          ctx.session.pendingAction = {
            action,
            params: { ...params, amount: preview.amount ?? params.amount },
            summary: preview.message,
            createdAt: Date.now(),
            turnId: ctx.turnId,
            idempotencyKey: `${ctx.session.id}:${action}:${Date.now().toString(36)}`,
          };
          return {
            status: "awaiting_confirmation",
            preview: { if_confirmed_i_will: preview.proposal ?? preview.message, amount: preview.amount, policy: preview.policy },
            message: "Nothing has been executed. Tell the customer exactly what will happen (amount, method, timing) and ask them to confirm.",
          };
        }
        return preview; // denied / needs_escalation: nothing to confirm
      }
      // ── confirmation is enforced by the server, not taken on the model's word ──
      const p = ctx.session.pendingAction;
      if (!p)
        throw new PreconditionError("NO_PENDING_ACTION", "Nothing has been previewed. Call execute_action with customer_confirmed=false, show the customer the preview and wait for their yes.");
      if (p.action !== action)
        throw new PreconditionError("CONFIRMATION_MISMATCH", `The customer was shown a preview for ${p.action}, not ${action}. Preview the new action first.`);
      if (Date.now() - p.createdAt > PENDING_TTL_MS) {
        ctx.session.pendingAction = undefined;
        throw new PreconditionError("CONFIRMATION_EXPIRED", "The preview expired. Preview the action again and ask the customer to confirm.");
      }
      if (p.turnId === ctx.turnId || !isAffirmative(ctx.userMessage))
        throw new PreconditionError("CONFIRMATION_REQUIRED", "The customer has not confirmed in their own latest message. Ask them to confirm the previewed action and stop.");
      // idempotency: a duplicate confirmation replays the stored result instead of executing again
      const done = (ctx.session.idempotency ??= {});
      if (done[p.idempotencyKey]) return { ...(done[p.idempotencyKey] as object), replayed: true };
      const result = runAction(ctx, p.action, p.params); // server-stored params, not model input
      done[p.idempotencyKey] = result;
      const keys = Object.keys(done);
      if (keys.length > 50) delete done[keys[0]];
      ctx.session.pendingAction = undefined;
      return { ...result, idempotencyKey: p.idempotencyKey };
    },
  },
  {
    name: "escalate_to_human",
    label: "Escalate to human",
    description:
      "Create a handoff ticket for a human specialist with a summary so the customer never repeats themselves. Use for low-confidence or out-of-scope questions, approvals above agent limits, tool outages, or when the customer asks for a person.",
    input_schema: {
      type: "object",
      properties: {
        queue: { type: "string", enum: [...QUEUES] },
        reason: { type: "string" },
        summary: { type: "string", description: "2–3 sentence summary of the issue and what was already checked" },
      },
      required: ["queue", "reason", "summary"],
      additionalProperties: false,
    },
    zod: z.object({ queue: z.enum(QUEUES), reason: z.string(), summary: z.string() }),
    pure: true,
    mutating: true,
    async run(input, ctx) {
      const queue = String(input.queue);
      const id = ticketId("ESC");
      const eta = { "billing-tier2": "2 business days", security: "4 hours", "enterprise-csm": "2 business days", general: "1 business day" }[queue] ?? "1 business day";
      ctx.session.tickets.push({ id, queue, reason: String(input.reason), ts: Date.now() });
      ctx.escalations.push({ ticketId: id, queue, reason: String(input.reason) });
      return { ticketId: id, queue, eta, message: `Ticket ${id} created in ${queue}; expected reply within ${eta}.` };
    },
  },
];

export const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

export const claudeTools = (): Anthropic.Tool[] =>
  TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema, eager_input_streaming: true }));
