"use client";

import { useCallback, useEffect, useReducer, useRef } from "react";
import type {
  AgentEvent,
  CitationCheckLite,
  Channel,
  ChaosSettings,
  Citation,
  CustomerCard,
  Engine,
  HistoryItem,
  StepId,
  StepStatus,
  TurnMetrics,
  TurnTrace,
} from "@/lib/shared/types";

export interface ToolCall {
  callId: string;
  name: string;
  status: "start" | "retry" | "ok" | "error";
  input?: unknown;
  output?: unknown;
  ms?: number;
  attempt?: number;
  error?: string;
}

export interface Turn {
  id: string;
  userText: string;
  channel: Channel;
  ts: number;
  agentText: string;
  engine?: Engine;
  model?: string;
  steps: Partial<Record<StepId, { status: StepStatus; detail?: string }>>;
  tools: ToolCall[];
  citations: Citation[];
  grounding?: { confidence: number; band: string; verdict: string; reason?: string };
  escalations: { ticketId: string; queue: string; reason: string }[];
  /** figures that failed the numeric grounding gate and were never shown/spoken */
  withheld: string[];
  citationChecks: CitationCheckLite[];
  degraded: { cause: string; message: string }[];
  error?: string;
  metrics?: TurnMetrics;
  trace?: TurnTrace;
  live: boolean;
  interrupted?: boolean;
  restored?: boolean;
}

interface State {
  turns: Turn[];
  customer: CustomerCard | null;
  busy: boolean;
  liveSpans: TurnTrace["spans"];
}

type Action =
  | { t: "begin"; turn: Turn }
  | { t: "event"; e: AgentEvent }
  | { t: "end"; interrupted?: boolean; error?: string }
  | { t: "restore"; turns: Turn[]; customer: CustomerCard | null }
  | { t: "reset" };

const patchLast = (s: State, f: (t: Turn) => Turn): State => {
  if (!s.turns.length) return s;
  const turns = s.turns.slice();
  turns[turns.length - 1] = f(turns[turns.length - 1]);
  return { ...s, turns };
};

function reducer(s: State, a: Action): State {
  switch (a.t) {
    case "begin":
      return { ...s, busy: true, liveSpans: [], turns: [...s.turns, a.turn] };
    case "restore":
      return { ...s, turns: a.turns, customer: a.customer };
    case "reset":
      return { turns: [], customer: null, busy: false, liveSpans: [] };
    case "end":
      return patchLast({ ...s, busy: false }, (t) => ({
        ...t,
        live: false,
        interrupted: a.interrupted || t.interrupted,
        error: a.error ?? t.error,
        steps: a.interrupted
          ? Object.fromEntries(Object.entries(t.steps).map(([k, v]) => [k, v?.status === "active" ? { ...v, status: "error" as StepStatus } : v]))
          : t.steps,
      }));
    case "event": {
      const e = a.e;
      if (e.type === "customer") return { ...s, customer: e.customer };
      if (e.type === "span") {
        const others = s.liveSpans.filter((x) => x.id !== e.span.id);
        return { ...s, liveSpans: [...others, e.span].sort((x, y) => x.startMs - y.startMs) };
      }
      return patchLast(s, (t) => {
        switch (e.type) {
          case "turn_start":
            return { ...t, engine: e.engine, model: e.model };
          case "step":
            return { ...t, steps: { ...t.steps, [e.step]: { status: e.status, detail: e.detail ?? t.steps[e.step]?.detail } } };
          case "tool": {
            const i = t.tools.findIndex((x) => x.callId === e.callId);
            const next: ToolCall = { ...(i >= 0 ? t.tools[i] : {}), ...e } as ToolCall;
            const tools = t.tools.slice();
            if (i >= 0) tools[i] = next;
            else tools.push(next);
            return { ...t, tools };
          }
          case "token":
            return { ...t, agentText: t.agentText + e.text };
          case "citations":
            return { ...t, citations: e.items };
          case "grounding":
            return { ...t, grounding: { confidence: e.confidence, band: e.band, verdict: e.verdict, reason: e.reason } };
          case "escalation":
            return t.escalations.some((x) => x.ticketId === e.ticketId) ? t : { ...t, escalations: [...t.escalations, e] };
          case "degraded":
            return t.degraded.some((d) => d.cause === e.cause) ? t : { ...t, degraded: [...t.degraded, { cause: e.cause, message: e.message }], engine: e.cause === "tool_outage" ? t.engine : "fallback" };
          case "error":
            return { ...t, error: e.message };
          case "citation_check":
            return { ...t, citationChecks: e.checks };
          case "withheld":
            return { ...t, withheld: [...t.withheld, ...e.figures] };
          case "trace":
            return { ...t, trace: e.trace, engine: e.trace.engine, model: e.trace.model };
          case "done":
            return { ...t, metrics: e.metrics, live: false, interrupted: e.interrupted };
          default:
            return t;
        }
      });
    }
  }
}

const newId = () => (crypto.randomUUID?.() ?? Math.random().toString(36).slice(2) + Date.now().toString(36)).replace(/-/g, "").slice(0, 24);

export function useAgent(opts: { onToken?: (t: string) => void; onTurnEnd?: (t: { interrupted: boolean }) => void } = {}) {
  const [state, dispatch] = useReducer(reducer, { turns: [], customer: null, busy: false, liveSpans: [] });
  const sessionId = useRef<string>("");
  const ctrl = useRef<AbortController | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  // restore session (memory survives reloads and channel switches)
  useEffect(() => {
    let id = localStorage.getItem("switchboard.session");
    if (!id) {
      id = `sb_${newId()}`;
      localStorage.setItem("switchboard.session", id);
    }
    sessionId.current = id;
    fetch(`/api/session?id=${id}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { history: HistoryItem[]; customer: CustomerCard | null } | null) => {
        if (!d?.history?.length) return;
        const turns: Turn[] = [];
        for (const h of d.history) {
          if (h.role === "user") turns.push(blankTurn(h.text, h.channel, h.ts, h.turnId, true));
          else if (turns.length) {
            const t = turns[turns.length - 1];
            t.agentText = h.text;
            t.interrupted = h.interrupted;
            t.citations = h.citations ?? [];
            if (h.escalation) t.escalations = [h.escalation];
            if (h.grounding) t.grounding = h.grounding;
            if (h.citationChecks) t.citationChecks = h.citationChecks;
          }
        }
        dispatch({ t: "restore", turns, customer: d.customer });
      })
      .catch(() => {});
  }, []);

  const interrupt = useCallback(() => {
    if (ctrl.current) {
      ctrl.current.abort();
      ctrl.current = null;
    }
  }, []);

  const send = useCallback(async (message: string, channel: Channel, chaos: ChaosSettings) => {
    const text = message.trim();
    if (!text) return;
    interrupt();
    const ac = new AbortController();
    ctrl.current = ac;
    dispatch({ t: "begin", turn: blankTurn(text, channel, Date.now()) });
    let interrupted = false;
    let error: string | undefined;
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: sessionId.current, message: text, channel, chaos }),
        signal: ac.signal,
      });
      if (!res.ok || !res.body) throw new Error(res.status === 429 ? "Too many requests — slow down a little." : `Request failed (${res.status})`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const ev = JSON.parse(line.slice(6)) as AgentEvent;
            if (ev.type === "token") optsRef.current.onToken?.(ev.text);
            dispatch({ t: "event", e: ev });
          }
        }
      }
    } catch (e) {
      if ((e as Error).name === "AbortError") interrupted = true;
      else error = (e as Error).message || "Connection lost";
    } finally {
      if (ctrl.current === ac) ctrl.current = null;
      dispatch({ t: "end", interrupted, error });
      optsRef.current.onTurnEnd?.({ interrupted });
    }
  }, [interrupt]);

  const reset = useCallback(async () => {
    interrupt();
    // switch to the new session synchronously so a message sent right away can't
    // land in the old one; delete the old session in the background
    const old = sessionId.current;
    const id = `sb_${newId()}`;
    localStorage.setItem("switchboard.session", id);
    sessionId.current = id;
    dispatch({ t: "reset" });
    if (old) void fetch(`/api/session?id=${old}`, { method: "DELETE" }).catch(() => {});
  }, [interrupt]);

  return { ...state, send, interrupt, reset, sessionId };
}

function blankTurn(userText: string, channel: Channel, ts: number, id?: string, restored = false): Turn {
  return {
    id: id ?? `local_${ts}`,
    userText,
    channel,
    ts,
    agentText: "",
    steps: {},
    tools: [],
    citations: [],
    escalations: [],
    withheld: [],
    citationChecks: [],
    degraded: [],
    live: !restored,
    restored,
  };
}
