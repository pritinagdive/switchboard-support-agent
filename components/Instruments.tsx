"use client";

import { useEffect, useMemo, useState } from "react";
import type { Turn } from "@/lib/client/useAgent";
import type { SpanRecord } from "@/lib/shared/types";

const KIND_COLOR: Record<SpanRecord["kind"], string> = {
  llm: "var(--k-llm)",
  retrieval: "var(--k-retrieval)",
  tool: "var(--k-tool)",
  guard: "var(--k-guard)",
};

type Tab = "trace" | "prompt" | "retrieval" | "session";

const fmtMs = (ms: number | null | undefined) => (ms == null ? "—" : ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`);
const fmtUsd = (n: number) => (n === 0 ? "$0" : n < 0.01 ? `$${n.toFixed(5)}` : `$${n.toFixed(4)}`);
const fmtTok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

export function Instruments({ open, onClose, turns, liveSpans, busy }: { open: boolean; onClose: () => void; turns: Turn[]; liveSpans: SpanRecord[]; busy: boolean }) {
  const [tab, setTab] = useState<Tab>("trace");
  const traced = turns.filter((t) => t.trace || t.live);
  const [sel, setSel] = useState<string | null>(null);
  const current = traced.find((t) => t.id === sel) ?? traced[traced.length - 1];
  useEffect(() => {
    if (busy) setSel(null); // follow the live turn
  }, [busy]);

  const spans = current?.trace?.spans ?? (current?.live ? liveSpans : []);
  const m = current?.metrics ?? current?.trace?.metrics;

  return (
    <aside className="drawer" data-open={open} aria-hidden={!open} aria-label="Instruments: traces and metrics">
      <div className="drawer-head">
        <div>
          <span className="label">Observability</span>
          <h3>Instruments</h3>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          {traced.length > 0 && (
            <select value={current?.id ?? ""} onChange={(e) => setSel(e.target.value)} aria-label="Select turn">
              {traced.map((t, i) => (
                <option key={t.id} value={t.id}>
                  turn {i + 1} · {t.userText.slice(0, 26)}
                </option>
              ))}
            </select>
          )}
          <button className="hwbtn" onClick={onClose} aria-label="Close instruments">
            ✕
          </button>
        </div>
      </div>
      <div className="tabs" role="tablist">
        {(["trace", "prompt", "retrieval", "session"] as Tab[]).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </div>
      <div className="drawer-body">
        {!current && tab !== "session" ? (
          <div className="empty-hw">No turns yet. Send a message and watch the trace build live.</div>
        ) : tab === "trace" ? (
          <>
            <div className="tiles">
              <Tile k="latency" v={fmtMs(m?.latencyMs ?? (current?.live ? null : null))} />
              <Tile k="first token" v={fmtMs(m?.ttftMs)} />
              <Tile k="est. cost" v={m ? fmtUsd(m.costUsd) : "—"} />
              <Tile k="tokens in" v={m ? fmtTok(m.inputTokens) : "—"} sub={m && m.cacheReadTokens ? `${fmtTok(m.cacheReadTokens)} cached` : undefined} />
              <Tile k="tokens out" v={m ? fmtTok(m.outputTokens) : "—"} />
              <Tile k="calls" v={m ? `${m.llmCalls}` : "—"} sub={m ? `llm · ${m.toolCalls} tool` : undefined} />
            </div>
            <div className="kv" style={{ marginBottom: 6 }}>
              <span>engine</span>
              <b>{current?.trace?.engine ?? current?.engine ?? "—"}</b>
              <span>model</span>
              <b>{current?.trace?.model ?? current?.model ?? "—"}</b>
              <span>intent</span>
              <b>{current?.trace?.intent?.replace("_", " ") ?? current?.steps.route?.detail ?? "—"}</b>
              <span>channel</span>
              <b>{current?.channel}</b>
            </div>
            <Waterfall spans={spans} total={m?.latencyMs} />
            {current?.trace?.reasoning && current.trace.reasoning.length > 0 && (
              <>
                <div className="hw-h">Reasoning summary (adaptive thinking)</div>
                <div className="codeblock">{current.trace.reasoning.join("\n\n—\n\n")}</div>
              </>
            )}
          </>
        ) : tab === "prompt" ? (
          <PromptView turn={current!} />
        ) : tab === "retrieval" ? (
          <RetrievalView turn={current!} />
        ) : (
          <SessionView turns={turns} />
        )}
      </div>
    </aside>
  );
}

function Tile({ k, v, sub }: { k: string; v: string; sub?: string }) {
  return (
    <div className="tile">
      <div className="v">
        {v}
        {sub && <small>{sub}</small>}
      </div>
      <div className="k">{k}</div>
    </div>
  );
}

function Waterfall({ spans, total }: { spans: SpanRecord[]; total?: number }) {
  const [tip, setTip] = useState<{ x: number; y: number; s: SpanRecord } | null>(null);
  const [now, setNow] = useState(0);
  const running = spans.some((s) => s.status === "running");
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setNow((n) => n + 1), 120);
    return () => clearInterval(id);
  }, [running]);
  void now;
  const end = Math.max(total ?? 0, ...spans.map((s) => s.endMs ?? s.startMs + 50), 1);
  const ticks = [0, end / 2, end];
  if (!spans.length) return <div className="empty-hw">No spans recorded for this turn.</div>;
  return (
    <>
      <div className="hw-h">
        <span>Latency waterfall</span>
        <span className="legend-row">
          {(Object.keys(KIND_COLOR) as SpanRecord["kind"][]).map((k) => (
            <span key={k}>
              <i style={{ background: KIND_COLOR[k] }} />
              {k}
            </span>
          ))}
        </span>
      </div>
      <div className="waterfall" onMouseLeave={() => setTip(null)}>
        {spans.map((s) => {
          const e = s.endMs ?? end;
          const left = (s.startMs / end) * 100;
          const width = Math.max(0.6, ((e - s.startMs) / end) * 100);
          return (
            <div key={s.id} className="wf-row" onMouseMove={(ev) => setTip({ x: ev.clientX, y: ev.clientY, s })}>
              <span className={`nm ${s.kind === "tool" || s.kind === "retrieval" ? "child" : ""}`}>{s.name}</span>
              <span className="wf-track">
                <span
                  className={`wf-bar ${s.status === "running" ? "running" : ""} ${s.status === "error" ? "err" : ""}`}
                  style={{ left: `${left}%`, width: `${width}%`, background: KIND_COLOR[s.kind] }}
                />
              </span>
              <span className="ms">{s.endMs != null ? fmtMs(s.endMs - s.startMs) : "…"}</span>
            </div>
          );
        })}
        <div className="wf-axis">
          <span />
          <div>
            {ticks.map((t, i) => (
              <span key={i}>{fmtMs(t)}</span>
            ))}
          </div>
          <span />
        </div>
      </div>
      {tip && (
        <div className="tooltip" style={{ left: Math.min(tip.x + 14, window.innerWidth - 310), top: tip.y + 14 }}>
          <div>
            <b>{tip.s.name}</b>
            <span>{tip.s.kind}</span>
          </div>
          <div>
            <span>start → end</span>
            {fmtMs(tip.s.startMs)} → {tip.s.endMs != null ? fmtMs(tip.s.endMs) : "running"}
          </div>
          <div>
            <span>status</span>
            {tip.s.status === "error" ? "✕ error" : tip.s.status === "ok" ? "✓ ok" : "● running"}
          </div>
          {Object.entries(tip.s.attrs)
            .filter(([, v]) => v !== null && v !== "")
            .slice(0, 9)
            .map(([k, v]) => (
              <div key={k}>
                <span>{k}</span>
                {k === "cost" ? fmtUsd(Number(v)) : String(v).slice(0, 48)}
              </div>
            ))}
        </div>
      )}
    </>
  );
}

function PromptView({ turn }: { turn: Turn }) {
  const p = turn.trace?.prompt;
  if (!p)
    return (
      <div className="empty-hw">
        {turn.trace?.engine === "fallback" ? "The deterministic engine ran this turn — no LLM prompt was sent." : "Prompt appears when the turn completes."}
      </div>
    );
  return (
    <>
      <div className="hw-h">System prompt (frozen · prompt-cached)</div>
      <div className="codeblock">{p.system}</div>
      <div className="hw-h">
        <span>Messages sent (first agent call)</span>
        <span>{p.messages.length} msgs · PINs masked</span>
      </div>
      <div className="codeblock">
        {(p.messages as { role: string; content: string }[]).map((mm, i) => (
          <div key={i} style={{ marginBottom: 8 }}>
            <span className="role">{mm.role}</span> {mm.content}
          </div>
        ))}
      </div>
    </>
  );
}

function RetrievalView({ turn }: { turn: Turn }) {
  const r = turn.trace?.retrieval ?? [];
  if (!r.length) return <div className="empty-hw">No knowledge-base search ran this turn.</div>;
  return (
    <>
      {r.map((q, i) => (
        <div key={i} style={{ marginBottom: 22 }}>
          <div className="hw-h">Search {i + 1}</div>
          <div className="confline">
            <span>
              query <b>“{q.query}”</b>
            </span>
            <span>
              confidence <b>{q.confidence.toFixed(3)}</b> ({q.band})
            </span>
            {q.reranker && (
              <span>
                reranked by <b>{q.reranker}</b> in {q.rerankMs}ms
              </span>
            )}
          </div>
          <table className="rtable">
            <thead>
              <tr>
                <th>ref</th>
                <th>chunk</th>
                <th className="num">dense</th>
                <th className="num">lexical</th>
                <th className="num">fused</th>
                <th className="num">rerank</th>
              </tr>
            </thead>
            <tbody>
              {q.hits.map((h) => (
                <tr key={h.docId + h.section} className={h.used ? "used" : ""}>
                  <td>{h.ref}</td>
                  <td>
                    {h.docId}
                    <div style={{ color: "var(--hw-soft)" }}>
                      {h.section}
                      {h.tier !== "all" ? ` · ${h.tier}` : ""}
                    </div>
                  </td>
                  <td className="num">{h.dense.toFixed(3)}</td>
                  <td className="num">{h.lexical.toFixed(2)}</td>
                  <td className="num">
                    <span className="minibar" style={{ width: Math.max(2, h.fused * 40) }} />
                    {h.fused.toFixed(3)}
                  </td>
                  <td className="num">{h.rerank === null || h.rerank === undefined ? "—" : h.rerank.toFixed(3)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </>
  );
}

function SessionView({ turns }: { turns: Turn[] }) {
  const done = turns.filter((t) => t.metrics);
  const totals = useMemo(
    () =>
      done.reduce(
        (a, t) => ({
          cost: a.cost + (t.metrics?.costUsd ?? 0),
          inTok: a.inTok + (t.metrics?.inputTokens ?? 0),
          outTok: a.outTok + (t.metrics?.outputTokens ?? 0),
          lat: [...a.lat, t.metrics!.latencyMs],
          tools: a.tools + (t.metrics?.toolCalls ?? 0),
          esc: a.esc + t.escalations.length,
          fallback: a.fallback + (t.engine === "fallback" ? 1 : 0),
        }),
        { cost: 0, inTok: 0, outTok: 0, lat: [] as number[], tools: 0, esc: 0, fallback: 0 },
      ),
    [done],
  );
  if (!done.length) return <div className="empty-hw">Session metrics appear after the first completed turn.</div>;
  const sorted = [...totals.lat].sort((a, b) => a - b);
  const p = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return (
    <>
      <div className="tiles">
        <Tile k="turns" v={String(done.length)} />
        <Tile k="p50 latency" v={fmtMs(p(0.5))} />
        <Tile k="p95 latency" v={fmtMs(p(0.95))} />
        <Tile k="session cost" v={fmtUsd(totals.cost)} />
        <Tile k="tokens" v={fmtTok(totals.inTok + totals.outTok)} sub={`${fmtTok(totals.outTok)} out`} />
        <Tile k="handoffs" v={String(totals.esc)} sub={`${totals.fallback} fallback`} />
      </div>
      <div className="hw-h">
        <span>Latency per turn</span>
        <span>{done.length} turns</span>
      </div>
      <Sparkline values={totals.lat} labels={done.map((t) => t.userText)} />
    </>
  );
}

function Sparkline({ values, labels }: { values: number[]; labels: string[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const w = 480;
  const h = 70;
  const max = Math.max(...values, 1);
  const pts = values.map((v, i) => [values.length === 1 ? w / 2 : (i / (values.length - 1)) * (w - 16) + 8, h - 10 - (v / max) * (h - 22)] as const);
  return (
    <div style={{ position: "relative" }}>
      <svg className="spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" onMouseLeave={() => setHover(null)} role="img" aria-label="Latency per turn">
        <line x1="0" x2={w} y1={h - 10} y2={h - 10} stroke="rgba(233,228,214,.12)" />
        <polyline points={pts.map((p) => p.join(",")).join(" ")} fill="none" stroke="var(--k-llm)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
        {pts.map(([x, y], i) => (
          <g key={i} onMouseEnter={() => setHover(i)}>
            <rect x={x - 12} y={0} width={24} height={h} fill="transparent" />
            <circle cx={x} cy={y} r={hover === i ? 5 : 3.5} fill="var(--hw)" stroke="var(--k-llm)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
          </g>
        ))}
      </svg>
      {hover !== null && (
        <div className="confline" style={{ marginTop: 6 }}>
          <span>
            turn {hover + 1}: <b>{fmtMs(values[hover])}</b> — “{labels[hover].slice(0, 50)}”
          </span>
        </div>
      )}
    </div>
  );
}
