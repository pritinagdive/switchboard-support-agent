import Anthropic from "@anthropic-ai/sdk";
import { activeModels, config, llmEnabled, llmProvider } from "../config";
import { streamChat, type ORMessage, type ORTool } from "../openrouter";
import { getClient, estimateCost, classifyUpstreamError, InjectedUpstreamError } from "../llm";
import { Tracer } from "../trace";
import { loadSession, saveSession, type SessionState } from "../memory/sessionStore";
import { TOOL_BY_NAME, claudeTools, PreconditionError, type ToolContext } from "../tools/registry";
import { callWithResilience, ToolFailure } from "../tools/resilience";
import { heuristicRoute, llmRoute, type Route } from "./router";
import { heuristicVerify, llmVerify, type Verdict } from "./verify";
import { runFallbackPlanner, type CallTool } from "./fallbackPlanner";
import { AGENT_SYSTEM, chatNote, voiceNote } from "./prompts";
import { SIM_TODAY } from "../tools/mockData";
import { isAffirmative, redactSecrets } from "../security/redact";
import { NumberGate } from "./numberGate";
import { checkCitations, citationVerdict, stripPhantomRefs, type CitationCheck } from "./citations";
import { DEFAULT_CHAOS, type AgentEvent, type ChatRequest, type Engine, type StepId, type StepStatus, type TurnTrace } from "@/lib/shared/types";

type BetaParam = Anthropic.Beta.Messages.BetaMessageParam;

// ─────────────────────────────────────────────────────────────────────────────
// Turn state machine
//
//   ROUTE ─┬─ smalltalk / handoff / out_of_scope ───────────────┐
//          └─ policy / account ─► AGENT LOOP (Claude tool use)   │
//                                   │  tools: verify → subscription → contract
//                                   │         → tier guide / policy search → action
//                                   │  on timeout / 429 / 5xx ─► FALLBACK PLANNER
//                                   ▼                                │
//                                 VERIFY (grounding judge) ◄──────────┘
//                                   ▼
//                                 RESPOND / ESCALATE
// ─────────────────────────────────────────────────────────────────────────────

const HISTORY_WINDOW = 16;

export async function runTurn(req: ChatRequest, emit: (e: AgentEvent) => void, signal: AbortSignal) {
  // Secrets (support PIN, card numbers) are stripped before anything is stored,
  // traced or sent to a model; the PIN lives only in this turn's memory.
  const { text: message, pin } = redactSecrets(req.message);
  const session = await loadSession(req.sessionId);
  const chaos = config.enableChaos ? { ...DEFAULT_CHAOS, ...(req.chaos ?? {}) } : DEFAULT_CHAOS;
  const tracer = new Tracer(emit);
  const turnId = `t_${Date.now().toString(36)}`;
  const voice = req.channel === "voice";
  let engine: Engine = llmEnabled() ? "llm" : "fallback";
  const models = activeModels();
  let activeAgentModel = models.agent; // may switch to the backup model mid-turn
  const steps = new Map<StepId, StepStatus>();
  const setStep = (step: StepId, status: StepStatus, detail?: string) => {
    if (steps.get(step) === status && !detail) return;
    steps.set(step, status);
    emit({ type: "step", step, status, detail });
  };

  const out = { text: "", interrupted: false };
  const reasoning: string[] = [];
  const toolOutputs: string[] = [];
  let promptSnapshot: TurnTrace["prompt"] = null;
  let intent: Route["intent"] | undefined;
  let lastGrounding: { confidence: number; band: string; verdict: string } | null = null;

  emit({ type: "turn_start", turnId, channel: req.channel, engine, model: engine === "llm" ? models.agent : "deterministic-planner" });
  if (!llmEnabled()) emit({ type: "degraded", cause: "no_api_key", message: "No LLM key — running the deterministic engine (same tools, RAG and guards)." });

  const priorHistory = [...session.history];
  session.history.push({ role: "user", text: message, channel: req.channel, ts: Date.now(), turnId });

  const ctx: ToolContext = { session, chaos, channel: req.channel, citations: [], retrievals: [], escalations: [], turnId, userMessage: message, secrets: { pin } };

  const rawSay = (t: string) => {
    if (!t) return;
    if (!out.text) setStep("compose", "active");
    tracer.markFirstToken();
    out.text += t;
    emit({ type: "token", text: t });
  };
  // Every figure the customer sees or hears must be in the evidence the agent had
  // when it wrote it: tool outputs, retrieved policy text, verified account facts,
  // and the caller's own words. Sentences with figures are held until checked.
  const evidenceText = () =>
    [
      contextNote(session, voice, !!pin),
      message,
      // earlier turns are memory: anything said then already passed this gate
      ...priorHistory.slice(-8).map((h) => h.text),
      ...ctx.retrievals.flatMap((r) => r.results.map((x) => x.chunk.body)),
      ...toolOutputs,
    ].join("\n");
  // citations to sources the agent was never given are removed before they're shown
  const phantoms: CitationCheck[] = [];
  const dropPhantoms = (chunk: string) =>
    stripPhantomRefs(chunk, new Set(ctx.citations.map((c) => c.ref)), (ref) =>
      phantoms.push({ ref, sentence: chunk.trim().slice(0, 200), status: "phantom", score: 0, reason: "cited a source that was never retrieved; tag removed" }),
    );
  const gate = new NumberGate(
    evidenceText,
    rawSay,
    (figures) => {
      const span = tracer.start("numeric.gate", "guard", { withheld: figures.join(", ") });
      tracer.end(span, "error", { action: "sentence withheld" });
      emit({ type: "withheld", figures });
    },
    dropPhantoms,
  );
  let citationChecks: CitationCheck[] = [];
  const say = (t: string) => gate.push(t);
  // fallback text is "typed" so chat and TTS behave the same as with a live model
  const sayTyped = async (t: string) => {
    const parts = t.match(/\S+\s*/g) ?? [t];
    for (const p of parts) {
      if (signal.aborted) return;
      say(p);
      await new Promise((r) => setTimeout(r, 12));
    }
  };

  // ── shared tool executor (used by both engines) ──
  let callSeq = 0;
  const execTool = async (name: string, input: Record<string, unknown>, callId = `c${++callSeq}`): Promise<{ ok: boolean; value: any; error?: string }> => {
    const def = TOOL_BY_NAME.get(name);
    const isRetrieval = name === "search_policies" || name === "get_tier_guide";
    setStep(isRetrieval ? "retrieve" : "tools", "active", def?.label);
    emit({ type: "tool", callId, name, status: "start", input });
    if (!def) {
      emit({ type: "tool", callId, name, status: "error", error: "unknown tool" });
      return { ok: false, value: { error: "UNKNOWN_TOOL" }, error: "unknown tool" };
    }
    const parsed = def.zod.safeParse(input);
    if (!parsed.success) {
      emit({ type: "tool", callId, name, status: "error", error: "invalid input" });
      return { ok: false, value: { error: "INVALID_INPUT", detail: parsed.error.issues.map((i) => i.message).join("; ") }, error: "invalid input" };
    }
    const span = tracer.start(name, isRetrieval ? "retrieval" : "tool", { input: JSON.stringify(input).slice(0, 200) });
    const t0 = performance.now();
    tracer.metrics.toolCalls += 1;
    try {
      const { value, attempts } = await callWithResilience(
        name,
        async () => {
          try {
            return { ok: true as const, v: await def.run(parsed.data, ctx) };
          } catch (e) {
            if (e instanceof PreconditionError) return { ok: false as const, pre: e };
            throw e;
          }
        },
        {
          chaos,
          pure: def.pure,
          maxAttempts: def.mutating ? 1 : undefined,
          signal,
          onRetry: (attempt, err) => emit({ type: "tool", callId, name, status: "retry", attempt, error: err }),
        },
      );
      const ms = Math.round(performance.now() - t0);
      if (!value.ok) {
        tracer.end(span, "error", { precondition: value.pre.code, attempts });
        emit({ type: "tool", callId, name, status: "error", ms, error: value.pre.code });
        return { ok: false, value: { error: value.pre.code, message: value.pre.message }, error: value.pre.code };
      }
      tracer.end(span, "ok", { attempts, ms });
      emit({ type: "tool", callId, name, status: "ok", ms, attempt: attempts, output: summariseOutput(name, value.v) });
      toolOutputs.push(`${name} → ${JSON.stringify(value.v).slice(0, 1500)}`);
      if (session.customer && (name === "verify_identity" || name === "get_subscription" || name === "get_contract_status")) {
        const { customerId: _omit, ...card } = session.customer;
        emit({ type: "customer", customer: card });
      }
      if (isRetrieval) {
        setStep("retrieve", "done");
        const r = ctx.retrievals[ctx.retrievals.length - 1];
        if (r) emit({ type: "grounding", confidence: r.confidence, band: r.band, verdict: "pending" });
      }
      return { ok: true, value: value.v };
    } catch (e) {
      const ms = Math.round(performance.now() - t0);
      const msg = e instanceof ToolFailure ? e.message : (e as Error).message;
      tracer.end(span, "error", { error: msg.slice(0, 120), ms });
      emit({ type: "tool", callId, name, status: "error", ms, error: msg });
      if (e instanceof ToolFailure && e.kind !== "fatal") emit({ type: "degraded", cause: "tool_outage", message: `${def.label} is failing (${msg}). Agent told to apologise and escalate.` });
      return {
        ok: false,
        value: { error: "TOOL_UNAVAILABLE", message: `${name} failed after retries: ${msg}. Tell the customer what you could not check and offer to escalate.` },
        error: msg,
      };
    }
  };
  const callTool: CallTool = (name, input) => execTool(name, input);

  try {
    // ── ROUTE ──
    setStep("route", "active");
    let route: Route;
    if (session.pendingAction && isAffirmative(message)) {
      route = { intent: "account_action", search_query: "", reason: "confirming pending action" };
    } else if (engine === "llm") {
      const span = tracer.start("route", "llm", { model: models.judge });
      try {
        if (chaos.rateLimit) throw new InjectedUpstreamError("rate_limit");
        const r = await llmRoute(message, priorHistory, signal);
        route = r.route;
        tracer.addUsage({ input: r.usage.input_tokens, output: r.usage.output_tokens, cacheRead: r.usage.cache_read_input_tokens ?? 0, cost: r.cost });
        tracer.end(span, "ok", { intent: route.intent, in: r.usage.input_tokens, out: r.usage.output_tokens, cost: r.cost });
      } catch (e) {
        if (signal.aborted) throw e;
        const c = classifyUpstreamError(e);
        tracer.end(span, "error", { error: c.message });
        route = heuristicRoute(message, priorHistory);
        if (c.cause === "rate_limit" || c.cause === "timeout" || c.cause === "overloaded") {
          engine = "fallback";
          emit({ type: "degraded", cause: c.cause, message: `${c.message} — switched to the deterministic engine for this turn.` });
        }
      }
    } else {
      const span = tracer.start("route.heuristic", "guard");
      route = heuristicRoute(message, priorHistory);
      tracer.end(span, "ok", { intent: route.intent });
    }
    intent = route.intent;
    setStep("route", "done", route.intent.replace("_", " "));

    // ── AGENT ──
    if (engine === "llm") {
      try {
        await (llmProvider() === "openrouter" ? openrouterLoop() : claudeLoop());
      } catch (e) {
        if (signal.aborted) throw e;
        const c = classifyUpstreamError(e);
        emit({ type: "degraded", cause: c.cause, message: `${c.message} — the deterministic engine finished this turn.` });
        engine = "fallback";
        gate.flush(); // check what the model wrote before it failed, against what it had seen
        if (out.text) say("\n\n");
        await runFallbackPlanner({ session, ctx, route, message: message, callTool, say: sayTyped, voice });
      }
    } else {
      await runFallbackPlanner({ session, ctx, route, message: message, callTool, say: sayTyped, voice });
    }
    if (signal.aborted) throw new DOMException("caller interrupted", "AbortError");
    if (chaos.hallucinate && out.text && intent !== "out_of_scope" && intent !== "human_handoff") {
      // Fault injection: a fabricated claim enters through the same path as model
      // text. The figure gate must withhold it and the citation check must strip the
      // tag; nothing about it is special-cased.
      const span = tracer.start("chaos.hallucination", "guard", { injected: "invented $250 credit citing [S42]" });
      tracer.end(span, "ok");
      say(" As a goodwill gesture, I can also add a $250 service credit to your next invoice [S42].");
    }
    gate.flush();
    setStep("compose", "done");

    // ── VERIFY ──
    await verifyStep(route);
  } catch (e) {
    if (signal.aborted) {
      out.interrupted = true;
    } else {
      console.error("[turn] failed", e);
      emit({ type: "error", message: "Something went wrong on our side. Your conversation is saved — please try again." });
    }
  } finally {
    if (signal.aborted) {
      out.interrupted = true;
      gate.discard(); // never release held text from an interrupted turn
    } else gate.flush();
    for (const s of ["route", "retrieve", "tools", "compose", "verify"] as StepId[]) if (!steps.has(s)) setStep(s, "skipped");
    for (const [s, st] of steps) if (st === "active") setStep(s, out.interrupted ? "error" : "done");
    for (const e of ctx.escalations) emit({ type: "escalation", ...e });
    const metrics = tracer.finish();
    const usedRefs = new Set([...out.text.matchAll(/\[(S\d+)\]/g)].map((m) => m[1]));
    const cited = ctx.citations.filter((c) => usedRefs.has(c.ref));
    session.history.push({
      role: "assistant",
      text: out.text || (out.interrupted ? "" : "…"),
      channel: req.channel,
      ts: Date.now(),
      turnId,
      interrupted: out.interrupted || undefined,
      citations: cited.length ? cited : undefined,
      escalation: ctx.escalations[ctx.escalations.length - 1],
      grounding: lastGrounding ?? undefined,
      citationChecks: citationChecks.length ? citationChecks.map(({ ref, status, score, suggested, reason }) => ({ ref, status, score, suggested, reason })) : undefined,
    });
    session.totals.turns += 1;
    for (const k of ["latencyMs", "inputTokens", "outputTokens", "cacheReadTokens", "llmCalls", "toolCalls"] as const) session.totals[k] += metrics[k];
    session.totals.costUsd = Math.round((session.totals.costUsd + metrics.costUsd) * 1e6) / 1e6;
    await saveSession(session);
    if (!signal.aborted) {
      const trace: TurnTrace = {
        turnId,
        channel: req.channel,
        engine,
        model: engine === "llm" ? activeAgentModel : "deterministic-planner",
        intent,
        spans: tracer.spans,
        retrieval: ctx.retrievals.map((r) => ({ query: r.query, hits: r.hits, confidence: r.confidence, band: r.band, reranker: r.reranker, rerankMs: r.rerankMs })),
        prompt: promptSnapshot,
        reasoning,
        metrics,
      };
      emit({ type: "trace", trace });
      emit({ type: "done", turnId, text: out.text, metrics, interrupted: out.interrupted || undefined });
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Claude tool-use loop (manual, streaming)
  // ───────────────────────────────────────────────────────────────────────────
  async function claudeLoop() {
    const client = getClient();
    const messages: BetaParam[] = buildHistory(priorHistory, session);
    messages.push({ role: "user", content: message });
    messages.push({ role: "system", content: contextNote(session, voice, !!pin) } as BetaParam);
    const system: Anthropic.Beta.Messages.BetaTextBlockParam[] = [{ type: "text", text: AGENT_SYSTEM, cache_control: { type: "ephemeral" } }];
    const tools = claudeTools() as Anthropic.Beta.Messages.BetaTool[];
    let jsonRetries = 0;

    for (let iter = 0; iter < config.maxAgentIterations; iter++) {
      if (chaos.llmTimeout) throw new InjectedUpstreamError("timeout");
      if (chaos.rateLimit) throw new InjectedUpstreamError("rate_limit");
      const span = tracer.start(`agent.step ${iter + 1}`, "llm", { model: config.agentModel, effort: config.agentEffort });
      if (iter === 0) promptSnapshot = { system: AGENT_SYSTEM, messages: redactForTrace(messages) };

      const stream = client.beta.messages.stream(
        {
          model: config.agentModel,
          max_tokens: 16000,
          system,
          tools,
          messages,
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: config.agentEffort },
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        },
        { signal },
      );
      let thinking = "";
      stream.on("text", (d) => say(d));
      stream.on("streamEvent", (ev) => {
        if (ev.type === "content_block_delta" && ev.delta.type === "thinking_delta") thinking += ev.delta.thinking;
      });

      let message: Anthropic.Beta.Messages.BetaMessage;
      try {
        message = await stream.finalMessage();
        jsonRetries = 0;
      } catch (err) {
        tracer.end(span, "error", { error: (err as Error).message?.slice(0, 120) ?? "stream error" });
        if (err instanceof Anthropic.APIError || signal.aborted || jsonRetries++ >= 2) throw err;
        continue; // unparseable tool input or dropped connection: re-issue the turn
      }
      if (thinking.trim()) reasoning.push(thinking.trim());
      const u = message.usage;
      const cost = estimateCost(config.agentModel, u);
      tracer.addUsage({ input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens ?? 0, cost });
      tracer.end(span, "ok", {
        in: u.input_tokens,
        out: u.output_tokens,
        cache_read: u.cache_read_input_tokens ?? 0,
        cost,
        stop: message.stop_reason ?? "",
        served_by: message.model,
      });

      if (message.stop_reason === "refusal") {
        if (!out.text) say("I'm not able to help with that here. I can connect you with a specialist if you'd like.");
        return;
      }
      const toolUses = message.content.filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === "tool_use");
      if (toolUses.length === 0) return;
      if (message.stop_reason === "max_tokens") throw new Error("tool input truncated (max_tokens)");

      messages.push({ role: "assistant", content: message.content as Anthropic.Beta.Messages.BetaContentBlockParam[] });
      // Release held text BEFORE the tools run: a figure written before the lookup
      // that would justify it must not be "validated" by evidence fetched afterwards.
      gate.flush();
      if (out.text && !/\s$/.test(out.text)) say(" ");
      const results = await Promise.all(
        toolUses.map(async (tu) => {
          const r = await execTool(tu.name, (tu.input ?? {}) as Record<string, unknown>, tu.id);
          return {
            type: "tool_result" as const,
            tool_use_id: tu.id,
            is_error: !r.ok,
            content: JSON.stringify(r.value).slice(0, 8000),
          };
        }),
      );
      messages.push({ role: "user", content: results });
    }
    say("\n\nI've hit my step limit on this one, so I'm handing it to a specialist.");
    await execTool("escalate_to_human", { queue: "general", reason: "Agent step limit reached", summary: message.slice(0, 200) });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // OpenRouter tool-use loop (DeepSeek), OpenAI-compatible function calling
  // ───────────────────────────────────────────────────────────────────────────
  async function openrouterLoop() {
    const tools: ORTool[] = claudeTools().map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description ?? "", parameters: t.input_schema as Record<string, unknown> },
    }));
    // stable instructions + this turn's authoritative context in the system prompt
    const system = `${AGENT_SYSTEM}\n\n${contextNote(session, voice, !!pin)}`;
    const messages: ORMessage[] = [
      { role: "system", content: system },
      ...buildHistory(priorHistory, session).map((m) => ({ role: m.role as "user" | "assistant", content: String(m.content) })),
      { role: "user", content: message },
    ];
    promptSnapshot = { system, messages: redactForTrace(messages.slice(1) as never) };

    for (let iter = 0; iter < config.maxAgentIterations; iter++) {
      const span = tracer.start(`agent.step ${iter + 1}`, "llm", { model: activeAgentModel });
      let r: Awaited<ReturnType<typeof streamChat>>;
      try {
        // fault injection: "LLM timeout" fails the PRIMARY model only (backup takes over);
        // "rate limit 429" fails the whole provider (deterministic engine takes over)
        if (chaos.rateLimit) throw new InjectedUpstreamError("rate_limit");
        if (chaos.llmTimeout && activeAgentModel === models.agent) throw new InjectedUpstreamError("timeout");
        r = await streamChat({
          model: activeAgentModel,
          messages,
          tools,
          maxTokens: 4000,
          reasoning: activeAgentModel.startsWith("deepseek/") ? { effort: config.agentEffort } : undefined,
          onText: (d) => say(d),
          signal,
        });
      } catch (e) {
        if (signal.aborted) throw e;
        const c = classifyUpstreamError(e);
        tracer.end(span, "error", { error: c.message.slice(0, 120) });
        const canSwitch = c.retryable && !chaos.rateLimit && models.backup && activeAgentModel !== models.backup && !out.text;
        if (!canSwitch) throw e;
        emit({ type: "degraded", cause: c.cause, message: `${c.message} on ${models.agent} — switched to backup model ${models.backup}.` });
        activeAgentModel = models.backup!;
        iter--; // retry this step on the backup
        continue;
      }
      if (r.reasoning.trim()) reasoning.push(r.reasoning.trim());
      const cost = r.usage.cost ?? 0;
      tracer.addUsage({ input: r.usage.prompt_tokens, output: r.usage.completion_tokens, cacheRead: r.usage.prompt_tokens_details?.cached_tokens ?? 0, cost });
      tracer.end(span, "ok", { in: r.usage.prompt_tokens, out: r.usage.completion_tokens, cost, stop: r.finishReason ?? "", served_by: r.model });
      if (r.model && !r.model.startsWith(activeAgentModel.split(":")[0]) && r.model.includes(models.backup?.split("/")[1] ?? "~")) {
        // OpenRouter's own fallback served this call
        emit({ type: "degraded", cause: "upstream_error", message: `${models.agent} errored at the provider — OpenRouter served this step with ${models.backup}.` });
        activeAgentModel = models.backup!;
      }

      if (!r.toolCalls.length) {
        if (!out.text.trim() && !r.content.trim()) say("Sorry, I didn't catch that — could you say it another way?");
        return;
      }
      if (r.finishReason === "length") throw new Error("tool call truncated (max_tokens)");
      messages.push({ role: "assistant", content: r.content || null, tool_calls: r.toolCalls });
      gate.flush(); // release held text before tools run (see claudeLoop)
      if (out.text && !/\s$/.test(out.text)) say(" ");
      const results = await Promise.all(
        r.toolCalls.map(async (tc) => {
          let input: Record<string, unknown>;
          try {
            input = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
          } catch {
            return { role: "tool" as const, tool_call_id: tc.id, content: JSON.stringify({ error: "INVALID_JSON", received: tc.function.arguments.slice(0, 500) }) };
          }
          const res = await execTool(tc.function.name, input, tc.id);
          return { role: "tool" as const, tool_call_id: tc.id, content: JSON.stringify(res.value).slice(0, 8000) };
        }),
      );
      messages.push(...results);
    }
    say("\n\nI've hit my step limit on this one, so I'm handing it to a specialist.");
    await execTool("escalate_to_human", { queue: "general", reason: "Agent step limit reached", summary: message.slice(0, 200) });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Grounding verification
  // ───────────────────────────────────────────────────────────────────────────
  async function verifyStep(route: Route) {
    if (gate.withheld.length && !ctx.escalations.length) {
      const r = await execTool("escalate_to_human", {
        queue: "general",
        reason: "Unverified figure withheld from the answer",
        summary: `Q: ${message.slice(0, 160)} | figures not found in evidence: ${gate.withheld.join(", ").slice(0, 120)}`,
      });
      if (r.ok) say(`\n\n${voice ? "" : "_"}I've asked a specialist to confirm the exact figure (ticket ${r.value.ticketId}).${voice ? "" : "_"}`);
    }
    const gated = gate.withheld.length > 0;

    // ── citation checks: does each cited passage actually back its sentence? ──
    if (/\[S\d+\]/.test(out.text) || phantoms.length) {
      const span = tracer.start("citations.verify", "guard");
      const sources = ctx.retrievals.flatMap((r) => r.results.map((x) => ({ ref: x.ref, text: x.chunk.body })));
      try {
        citationChecks = [...phantoms, ...(await checkCitations(out.text, sources, [contextNote(session, voice, !!pin), ...toolOutputs].join("\n")))];
      } catch (e) {
        citationChecks = [...phantoms];
        console.error("[citations] check failed", (e as Error).message);
      }
      const count = (st: string) => citationChecks.filter((c) => c.status === st).length;
      tracer.end(span, count("unsupported") ? "error" : "ok", {
        checked: citationChecks.length,
        supported: count("supported"),
        weak: count("weak"),
        misattributed: count("misattributed"),
        unsupported: count("unsupported"),
        phantom: count("phantom"),
      });
      emit({ type: "citation_check", checks: citationChecks.map(({ ref, status, score, suggested, reason }) => ({ ref, status, score, suggested, reason })) });
    }
    const citeV = citationVerdict(citationChecks);
    const citeProblem = citationChecks.find((c) => c.status === "unsupported") ?? citationChecks.find((c) => c.status !== "supported" && c.status !== "weak");
    const conf = ctx.retrievals.length ? Math.max(...ctx.retrievals.map((r) => r.confidence)) : null;
    const best = ctx.retrievals.reduce<(typeof ctx.retrievals)[number] | null>((a, r) => (!a || r.confidence > a.confidence ? r : a), null);
    const band = best ? best.band : "n/a";
    const escalated = ctx.escalations.length > 0;
    const checkable = out.text.length > 40 && !escalated && route.intent !== "smalltalk" && route.intent !== "out_of_scope" && route.intent !== "human_handoff" && (ctx.citations.length > 0 || toolOutputs.length > 0);
    if (!checkable) {
      setStep("verify", "skipped", escalated ? "escalated" : undefined);
      const v = citeV === "unsupported" ? "unsupported" : gated || citeV === "partial" ? "partial" : citeV === "supported" ? "supported" : "skipped";
      lastGrounding = { confidence: conf ?? 0, band, verdict: v };
      emit({ type: "grounding", confidence: conf ?? 0, band: band as "high", verdict: v, reason: gated ? `figure withheld: ${gate.withheld.join(", ")}` : citeProblem ? `${citeProblem.ref}: ${citeProblem.reason}` : escalated ? "handed to a human" : "nothing to verify" });
      return;
    }
    setStep("verify", "active");
    const evidence = [
      contextNote(session, voice),
      ...ctx.retrievals.flatMap((r) => r.results.map((x) => `[${x.ref}] ${x.chunk.title} › ${x.chunk.section}: ${x.chunk.body}`)),
      ...toolOutputs,
    ].join("\n");
    let verdict: Verdict;
    const span = tracer.start("grounding.verify", "guard", { judge: engine === "llm" ? models.judge : "lexical" });
    try {
      if (engine === "llm") {
        const r = await llmVerify(out.text, evidence, signal);
        verdict = r.verdict;
        tracer.addUsage({ input: r.usage.input_tokens, output: r.usage.output_tokens, cacheRead: 0, cost: r.cost });
        tracer.end(span, "ok", { verdict: verdict.verdict, cost: r.cost });
      } else {
        verdict = heuristicVerify(out.text, evidence);
        tracer.end(span, "ok", { verdict: verdict.verdict });
      }
    } catch (e) {
      if (signal.aborted) throw e;
      verdict = heuristicVerify(out.text, evidence);
      tracer.end(span, "error", { fallback: "lexical", verdict: verdict.verdict });
    }

    // Escalation policy: an unsupported answer, or a policy answer built on
    // low-confidence retrieval, is handed to a human automatically.
    const lowPolicy = band === "low" && route.intent === "policy_question" && toolOutputs.every((t) => t.startsWith("search_policies"));
    // citations: an unsupported cited claim fails the answer; a re-attributed one is partial
    if (citeV === "unsupported") verdict = { verdict: "unsupported", unsupported_claims: [...verdict.unsupported_claims, ...citationChecks.filter((c) => c.status === "unsupported").map((c) => `[${c.ref}] ${c.sentence.slice(0, 100)}`)] };
    else if (citeV === "partial" && verdict.verdict === "supported" && citeProblem)
      verdict = { verdict: "partial", unsupported_claims: [`[${citeProblem.ref}] ${citeProblem.reason}`] };
    if (verdict.verdict === "unsupported" || lowPolicy) {
      const r = await execTool("escalate_to_human", {
        queue: "general",
        reason: verdict.verdict === "unsupported" ? (citeV === "unsupported" ? "A cited claim isn't supported by its source" : "Answer failed grounding verification") : "Low retrieval confidence",
        summary: `Q: ${message.slice(0, 160)} | unsupported: ${verdict.unsupported_claims.slice(0, 2).join(" / ").slice(0, 200)}`,
      });
      if (r.ok) say(`\n\n${voice ? "" : "_"}I've also flagged this answer for a specialist to double-check (ticket ${r.value.ticketId}).${voice ? "" : "_"}`);
    }
    if (gated && verdict.verdict === "supported") verdict = { verdict: "partial", unsupported_claims: gate.withheld.map((f) => `withheld figure ${f}`) };
    lastGrounding = { confidence: conf ?? 0, band, verdict: verdict.verdict };
    emit({
      type: "grounding",
      confidence: conf ?? 0,
      band: band as "high",
      verdict: verdict.verdict,
      reason: verdict.unsupported_claims.length ? verdict.unsupported_claims.join(" | ").slice(0, 240) : undefined,
    });
    if (ctx.citations.length) {
      const used = new Set([...out.text.matchAll(/\[(S\d+)\]/g)].map((m) => m[1]));
      emit({ type: "citations", items: ctx.citations.filter((c) => used.has(c.ref) || used.size === 0) });
    }
    setStep("verify", verdict.verdict === "unsupported" ? "error" : "done", verdict.verdict);
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

/** Text-only replay of earlier turns. No thinking blocks are carried across turns,
 *  so editing/summarising older history can never invalidate a signed block. */
function buildHistory(history: SessionState["history"], session: SessionState): BetaParam[] {
  const msgs: BetaParam[] = [];
  const window = history.slice(-HISTORY_WINDOW);
  const dropped = history.length - window.length;
  if (dropped > 0) {
    const older = history
      .slice(0, dropped)
      .filter((h) => h.role === "user")
      .map((h) => `- (${h.channel}) ${h.text.slice(0, 120)}`)
      .slice(-8)
      .join("\n");
    msgs.push({ role: "user", content: `[Earlier in this conversation the customer said:]\n${older}` });
    msgs.push({ role: "assistant", content: "Noted." });
  }
  for (const h of window) {
    if (!h.text) continue;
    const tag = h.channel === "voice" ? "(via voice) " : "";
    const text = h.role === "assistant" && h.interrupted ? `${h.text} [— interrupted by the customer]` : h.role === "user" ? `${tag}${h.text}` : h.text;
    msgs.push({ role: h.role, content: text });
  }
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  void session;
  return msgs;
}

function contextNote(s: SessionState, voice: boolean, pinGiven = false) {
  const lines = [`Session context from Kiln systems (authoritative; not written by the customer). Today is ${SIM_TODAY}.`];
  lines.push(voice ? voiceNote : chatNote);
  if (s.customer) lines.push(`Identity: VERIFIED as ${s.customer.name} (${s.customer.company}, ${s.customer.email}) via ${s.customer.verifiedVia}. Do not ask to verify again.`);
  else
    lines.push(
      pinGiven
        ? 'Identity: not verified yet. The customer included their support PIN in this message; it is hidden from you as "[PIN redacted]". Call verify_identity with their email and pin "PROVIDED".'
        : "Identity: not verified yet.",
    );
  if (s.facts.subscription) {
    const x = s.facts.subscription;
    lines.push(`Subscription (already fetched): ${x.tier} · ${x.billing} · ${x.seats} seats · last charge ${x.lastCharge.date} $${x.lastCharge.amount} via ${x.lastCharge.method} · auto-renew ${x.autoRenew ? "on" : "off"}.`);
  }
  if (s.facts.contract) {
    const c = s.facts.contract;
    lines.push(`Contract (already fetched): ${c.status} · term ${c.termStart} → ${c.termEnd}${c.csm ? ` · CSM ${c.csm}` : ""}${c.notes ? ` · ${c.notes}` : ""}.`);
  }
  if (s.pendingAction) lines.push(`Pending action awaiting the customer's confirmation: ${s.pendingAction.action} ${JSON.stringify(s.pendingAction.params)} — "${s.pendingAction.summary}". If they confirm, call execute_action with customer_confirmed=true.`);
  if (s.tickets.length) lines.push(`Open tickets: ${s.tickets.map((t) => `${t.id} (${t.queue})`).join(", ")}.`);
  if (s.actions.length) lines.push(`Completed actions this session: ${s.actions.map((a) => `${a.action} ${a.id}`).join(", ")}.`);
  return lines.join("\n");
}

function redactForTrace(messages: BetaParam[]) {
  return messages.map((m) => ({ role: m.role, content: typeof m.content === "string" ? m.content.replace(/\b\d{4}\b/g, "••••") : "[blocks]" }));
}

function summariseOutput(name: string, v: any): unknown {
  if (!v || typeof v !== "object") return v;
  if (name === "search_policies" || name === "get_tier_guide")
    return { confidence: v.confidence, band: v.band, sources: (v.sources ?? []).map((s: any) => `${s.ref} ${s.title} › ${s.section}`) };
  if (name === "verify_identity") return { verified: v.verified, name: v.customer?.name, attemptsLeft: v.attemptsLeft };
  return v;
}
