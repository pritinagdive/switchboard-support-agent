import type { SessionState } from "../memory/sessionStore";
import type { Route } from "./router";
import type { ToolContext } from "../tools/registry";
import { terms } from "../rag/text";
import { AFFIRMATIVE } from "../security/redact";

// Deterministic planner: the same tool chain, the same guards and the same RAG,
// with templated / extractive language instead of an LLM. It runs when there is
// no API key, and takes over mid-turn when Claude times out or is rate limited,
// so the customer always gets a grounded answer or a clean handoff.

export type CallTool = (name: string, input: Record<string, unknown>) => Promise<{ ok: boolean; value: any; error?: string }>;

interface PlannerIO {
  session: SessionState;
  ctx: ToolContext;
  route: Route;
  message: string;
  callTool: CallTool;
  say: (text: string) => Promise<void>;
  voice: boolean;
}

const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/;
const YES = AFFIRMATIVE;
const NO = /^(no|nope|don'?t|cancel that|stop|never ?mind)\b/i;

type ActionKey = "issue_refund" | "apply_service_credit" | "retry_payment" | "reset_mfa" | "change_seats" | "upgrade_plan" | "cancel_subscription" | "schedule_callback";

function detectAction(text: string): { action: ActionKey; params: Record<string, unknown>; query: string } | null {
  const t = text.toLowerCase();
  if (/refund|money back|reimburs/.test(t)) return { action: "issue_refund", params: {}, query: "refund eligibility annual window approval limit" };
  if (/credit|sla|downtime|outage|uptime/.test(t)) {
    const m = t.match(/(20\d\d)-(\d\d)/);
    const months: Record<string, string> = { january: "01", february: "02", march: "03", april: "04", may: "05", june: "06", july: "07", august: "08", september: "09", october: "10", november: "11", december: "12" };
    const named = Object.keys(months).find((k) => t.includes(k) || t.includes(k.slice(0, 3) + " "));
    const month = m ? `${m[1]}-${m[2]}` : named ? `2026-${months[named]}` : "2026-10";
    return { action: "apply_service_credit", params: { month }, query: "service credit schedule uptime claim" };
  }
  if (/payment|card|declined|past.?due|retry|failed/.test(t)) return { action: "retry_payment", params: {}, query: "failed payments past due grace period retry" };
  if (/mfa|2fa|two.?factor|authenticator|locked out/.test(t)) return { action: "reset_mfa", params: {}, query: "MFA reset security hold" };
  const seats = t.match(/(\d+)\s*(seats?|users?|licen[cs]es?)/);
  if (seats || /seat/.test(t)) return { action: "change_seats", params: { seats: seats ? Number(seats[1]) : undefined }, query: "seat changes prorated" };
  if (/upgrade/.test(t)) return { action: "upgrade_plan", params: { target_tier: /enterprise/.test(t) ? "enterprise" : "pro" }, query: "changing tiers upgrade" };
  if (/cancel|terminate|stop (my|the) (plan|subscription)|auto.?renew/.test(t)) return { action: "cancel_subscription", params: {}, query: "cancellation contract non-renewal" };
  if (/call ?back|callback|csm|call me/.test(t)) return { action: "schedule_callback", params: { when: "the next business day" }, query: "working with the CSM" };
  return null;
}

/** pick the sentences that best cover the query, citing their source */
export function extractiveAnswer(query: string, sources: { ref: string; text: string }[], max = 2, focus = "") {
  const q = new Set(terms(query));
  const f = new Set(terms(focus)); // terms of the latest message count double
  const quantitative = /how (much|many|long|soon)|calculat|price|cost|percent|limit|when|days?|within/i.test(focus || query);
  const cands: { s: string; ref: string; score: number; order: number }[] = [];
  sources.forEach((src, si) =>
    src.text.split(/(?<=[.!?])\s+/).forEach((s, i) => {
      const t = terms(s);
      if (t.length < 4) return;
      const hit = t.reduce((a, x) => a + (f.has(x) ? 2 : q.has(x) ? 1 : 0), 0);
      const numeric = quantitative && /\d/.test(s) ? 0.35 : 0;
      cands.push({ s: s.trim(), ref: src.ref, score: hit / Math.sqrt(t.length) + numeric - si * 0.05, order: si * 100 + i });
    }),
  );
  return cands
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .sort((a, b) => a.order - b.order)
    .map((c) => `${c.s} [${c.ref}]`)
    .join(" ");
}

const money = (n?: number) => (n === undefined ? "" : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

export async function runFallbackPlanner(io: PlannerIO) {
  const { session, route, message, callTool, say, voice } = io;
  const firstName = session.customer?.name.split(" ")[0];

  // ── handoff / smalltalk / out of scope ──
  if (route.intent === "human_handoff") {
    const r = await callTool("escalate_to_human", {
      queue: session.facts.subscription?.tier === "enterprise" ? "enterprise-csm" : "general",
      reason: "Customer asked for a person",
      summary: `Customer asked for a human. Last request: "${message.slice(0, 160)}".`,
    });
    return say(r.ok ? `Of course. I've opened ticket ${r.value.ticketId} with our ${r.value.queue} team, with a summary so you won't need to repeat yourself. Expect a reply within ${r.value.eta}.` : "I'll get you to a person — our team will reach out shortly.");
  }
  if (route.intent === "smalltalk") {
    return say(firstName ? `Happy to help, ${firstName}. What can I do for you?` : "Hi! I'm the Kiln support agent. I can help with billing, plans, refunds, contracts, security and more. What's going on?");
  }
  if (route.intent === "out_of_scope") {
    const r = await callTool("escalate_to_human", { queue: "general", reason: "Out-of-scope question", summary: `Customer asked: "${message.slice(0, 200)}" — outside Kiln support scope.` });
    return say(`That's outside what I can answer here — I only handle Kiln Workspace support like billing, plans, refunds and account security. ${r.ok ? `I've logged it (ticket ${r.value.ticketId}) in case a teammate can point you somewhere useful.` : ""}`);
  }

  // ── pending confirmation ──
  if (session.pendingAction && NO.test(message.trim())) {
    session.pendingAction = undefined;
    return say("No problem — I haven't changed anything. Anything else I can help with?");
  }
  if (session.pendingAction && YES.test(message.trim())) {
    const p = session.pendingAction;
    const r = await callTool("execute_action", { action: p.action, params: p.params, customer_confirmed: true });
    if (!r.ok) return say(`I couldn't complete that just now (${r.error}). I've kept your request and can escalate it to a specialist.`);
    if (r.value.status === "completed") return say(`Done. ${r.value.message} Your confirmation number is ${r.value.confirmation}.`);
    return handleBlocked(io, r.value, p.action);
  }

  // ── account work ──
  const wantsAccount = route.intent === "account_action" || EMAIL.test(message);
  if (wantsAccount) {
    const action = detectAction(message) ?? session.openRequest ?? null;
    if (action) session.openRequest = action;
    const wasVerified = !!session.customer;
    if (!session.customer) {
      const email = message.match(EMAIL)?.[0] ?? findInHistory(session, EMAIL);
      const pin = io.ctx.secrets.pin;
      if (!email || !pin) {
        return say(
          voice
            ? "I can help with that. First, what's the email on your account, and your four-digit support PIN?"
            : "I can help with that. To verify it's you, please share the **email on your account** and your **4-digit support PIN** (Settings › Security). I'll never ask for your password.",
        );
      }
      const v = await callTool("verify_identity", { email, pin: "PROVIDED" });
      if (!v.ok) return say("I couldn't reach our identity service just now. Let me escalate so a specialist can verify you.");
      if (!v.value.verified) {
        if (v.value.locked) {
          await callTool("escalate_to_human", { queue: "security", reason: "Verification locked after repeated failures", summary: `Repeated failed verification for ${email}.` });
          return say("For your security, verification on this account is locked for a while after several failed attempts. I've passed this to our security team.");
        }
        return say(`That email and PIN don't match our records (${v.value.attemptsLeft} attempts left). Could you double-check them?`);
      }
    }
    if (!session.facts.subscription) await callTool("get_subscription", {});
    if (!session.facts.contract) await callTool("get_contract_status", {});
    const sub = session.facts.subscription;
    const con = session.facts.contract;
    const name = session.customer!.name.split(" ")[0];
    if (!sub || !con) return say(`Thanks ${name}, you're verified — but our billing system isn't responding, so I can't see your plan right now. I can escalate this to a specialist if you'd like.`);

    const act = session.openRequest;
    if (!act) {
      const tier = sub.tier[0].toUpperCase() + sub.tier.slice(1);
      const billing = sub.billing === "contract" ? "on an annual contract" : `billed ${sub.billing === "annual" ? "annually" : "monthly"}`;
      const status = con.status === "active" ? `your contract is active until ${con.termEnd}` : `your contract status is ${con.status.replace("_", " ")} (term ends ${con.termEnd})`;
      const summary = `you're on the ${tier} plan, ${billing}, with ${sub.seats} seats, and ${status}.`;
      // already verified earlier in the session (possibly by voice): no need to re-verify
      return say(wasVerified ? `${name}, ${summary} Anything you'd like to change?` : `Thanks ${name}, you're verified — ${summary} What would you like to do?`);
    }
    await callTool("get_tier_guide", { topic: "what support can do" });
    const pol = await callTool("search_policies", { query: act.query });
    const r = await callTool("execute_action", { action: act.action, params: act.params, customer_confirmed: false });
    session.openRequest = undefined;
    if (!r.ok) return say(`You're verified, ${name}, but the action service is unavailable right now. I've noted your request — want me to escalate it?`);
    void pol;
    if (r.value.status === "awaiting_confirmation") {
      const pv = r.value.preview;
      // cite the policy sentence that governs the action; the account-specific
      // proposal comes from tool output (checked by the figure gate), not a source
      const line = await policyLine(io, pv.policy, act.query);
      return say(`Thanks ${name}, you're verified. ${line}${line ? (voice ? " " : "\n\n") : ""}For your account, I can ${pv.if_confirmed_i_will}${voice ? " Shall I go ahead?" : "\n\n**Shall I go ahead?** Reply yes to confirm."}`);
    }
    return handleBlocked(io, r.value, act.action, await policyLine(io, r.value.policy, act.query));
  }

  // ── policy question ──
  const q = route.search_query || message;
  const pol = await callTool("search_policies", { query: q });
  if (!pol.ok) {
    const e = await callTool("escalate_to_human", { queue: "general", reason: "Knowledge base unavailable", summary: `Policy question: "${message.slice(0, 200)}"` });
    return say(`I can't reach our policy library right now, so I don't want to guess. ${e.ok ? `I've opened ticket ${e.value.ticketId}; a specialist will reply within ${e.value.eta}.` : ""}`);
  }
  if (pol.value.band === "low") {
    const e = await callTool("escalate_to_human", { queue: "general", reason: "Low retrieval confidence", summary: `Question: "${message.slice(0, 200)}". No policy matched with confidence ${pol.value.confidence}.` });
    return say(`I couldn't find a policy that answers that with confidence, and I'd rather not guess. ${e.ok ? `I've passed it to a specialist (ticket ${e.value.ticketId}, reply within ${e.value.eta}).` : ""}`);
  }
  const offer = /\b(my|our|mine)\b/i.test(message) ? detectAction(message) : null;
  if (offer && !session.customer) session.openRequest = offer;
  const answer = extractiveAnswer(q, pol.value.sources, voice ? 1 : 2, message) + (offer && !session.customer ? (voice ? " If you'd like me to check your account, tell me your account email and support PIN." : "\n\nWant me to check your account? Share your **account email** and **4-digit support PIN**.") : "");
  const caveat = pol.value.band === "medium" ? (voice ? " If that doesn't fully cover it, I can bring in a specialist." : "\n\nIf that doesn't fully answer it, I can bring in a specialist.") : "";
  return say(`${answer}${caveat}`);
}

async function handleBlocked(io: PlannerIO, v: any, action: string, policy = "") {
  const tail = policy ? ` ${policy}` : "";
  if (v.status === "needs_escalation") {
    const queue = /refund/.test(action) ? "billing-tier2" : io.session.facts.subscription?.tier === "enterprise" ? "enterprise-csm" : "general";
    const e = await io.callTool("escalate_to_human", { queue, reason: v.message, summary: `${action} requested. ${v.message}` });
    const team = { "billing-tier2": "our billing team", "enterprise-csm": "your account team", security: "our security team", general: "a specialist" }[queue] ?? "a specialist";
    return io.say(`${v.customer ?? v.message}${tail} ${e.ok ? `I've passed this to ${team} with a summary (ticket ${e.value.ticketId}); expect a reply within ${e.value.eta}.` : ""}`);
  }
  return io.say(`${v.customer ?? `I'm not able to do that: ${v.message}`}${tail} Is there anything else I can help with?`);
}

/**
 * The cited policy sentence for an action: the chunk named by the policy engine's
 * `policy` field ("refund-policy › Pro annual refunds"), retrieved if not already
 * in this turn's sources, and the sentence in it that best matches the request.
 */
async function policyLine(io: PlannerIO, policy: string | undefined, query: string): Promise<string> {
  if (!policy || policy === "—") return "";
  const [doc, section = ""] = policy.split(" › ");
  const want = new Set(terms(section));
  const pick = () => {
    const cands = io.ctx.retrievals.flatMap((r) => r.results).filter((x) => x.chunk.docId === doc);
    let best: (typeof cands)[number] | undefined;
    let bestScore = -1;
    for (const c of cands) {
      const sc = terms(c.chunk.section).filter((t) => want.has(t)).length;
      if (sc > bestScore) (best = c), (bestScore = sc);
    }
    // only a chunk whose section matches the governing policy counts
    return want.size === 0 || bestScore > 0 ? best : undefined;
  };
  let hit = pick();
  if (!hit) {
    await io.callTool("search_policies", { query: `${doc.replace(/-/g, " ")} ${section}` });
    hit = pick();
  }
  return hit ? extractiveAnswer(`${section} ${section} ${query}`, [{ ref: hit.ref, text: hit.chunk.body }], 1, section) : "";
}

function findInHistory(s: SessionState, re: RegExp) {
  for (let i = s.history.length - 1; i >= 0; i--) {
    const m = s.history[i].role === "user" && s.history[i].text.match(re);
    if (m) return m[0];
  }
  return undefined;
}
