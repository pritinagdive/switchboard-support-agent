"use client";

import { Fragment, type ReactNode } from "react";
import type { Turn, ToolCall } from "@/lib/client/useAgent";
import type { Citation, StepId } from "@/lib/shared/types";

const STEPS: { id: StepId; label: string }[] = [
  { id: "route", label: "Route" },
  { id: "retrieve", label: "Retrieve" },
  { id: "tools", label: "Tools" },
  { id: "compose", label: "Compose" },
  { id: "verify", label: "Verify" },
];

const TOOL_LABEL: Record<string, string> = {
  verify_identity: "verify_identity",
  get_subscription: "get_subscription",
  get_contract_status: "get_contract",
  search_policies: "search_policies",
  get_tier_guide: "get_tier_guide",
  execute_action: "execute_action",
  escalate_to_human: "escalate",
};

const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export function Ledger({ turns, thresholds }: { turns: Turn[]; thresholds: { answer: number; escalate: number } }) {
  return (
    <>
      {turns.map((t) => (
        <Fragment key={t.id}>
          <article className="entry user">
            <div className="gutter">
              <span>{time(t.ts)}</span>
              <span className={`chan ${t.channel}`}>{t.channel === "voice" ? "◉ voice" : "⌨ chat"}</span>
            </div>
            <div>
              <div className="who">Caller</div>
              <div className="body">{t.userText}</div>
            </div>
          </article>
          <AgentEntry turn={t} thresholds={thresholds} />
        </Fragment>
      ))}
    </>
  );
}

function AgentEntry({ turn: t, thresholds }: { turn: Turn; thresholds: { answer: number; escalate: number } }) {
  const showPath = !t.restored;
  const engineLabel = t.engine === "claude" ? (t.model ?? "claude").replace("claude-", "claude ").replace(/-(\d)-(\d)$/, " $1.$2") : t.engine === "fallback" ? "fallback engine" : "";
  return (
    <article className="entry agent" aria-live={t.live ? "polite" : undefined}>
      <div className="gutter">
        <span>{t.metrics ? `${(t.metrics.latencyMs / 1000).toFixed(2)}s` : t.live ? "…" : ""}</span>
        {t.metrics?.ttftMs != null && <span title="time to first token">ttft {(t.metrics.ttftMs / 1000).toFixed(2)}s</span>}
      </div>
      <div>
        <div className="who">
          Switchboard
          {engineLabel && <span className="engine">{engineLabel}</span>}
          {t.interrupted && <span className="interrupted-tag">— interrupted</span>}
        </div>
        {showPath && <SignalPath turn={t} />}
        {t.degraded
          .filter((d) => d.cause !== "no_api_key")
          .map((d) => (
            <div key={d.cause} className={`degraded ${d.cause === "tool_outage" ? "" : "alarm"}`}>
              ⚠ {d.message}
            </div>
          ))}
        {t.tools.length > 0 && <Cords tools={t.tools} />}
        <div className="body">
          {t.agentText ? <RichText text={t.agentText} citations={t.citations} /> : !t.live && !t.error && <span className="label">no reply</span>}
          {t.live && <span className="caret" aria-hidden />}
        </div>
        {t.error && <p className="errorline">{t.error}</p>}
        {t.escalations.map((e) => (
          <div key={e.ticketId} className="ticket">
            <span className="tid">{e.ticketId}</span>
            <span>
              Handed to <b>{e.queue}</b>
            </span>
            <small>{e.reason}</small>
          </div>
        ))}
        {(t.grounding || t.citations.length > 0 || t.withheld.length > 0) && !t.live && <Verdict turn={t} thresholds={thresholds} />}
      </div>
    </article>
  );
}

function SignalPath({ turn }: { turn: Turn }) {
  return (
    <div className="signal" role="list" aria-label="Agent progress">
      {STEPS.map((s) => {
        const st = turn.steps[s.id];
        const status = st?.status ?? (turn.live ? "pending" : "skipped");
        return (
          <div key={s.id} className="node" data-s={status} role="listitem" aria-label={`${s.label}: ${status}`}>
            <i className="dot" />
            <span>{s.label}</span>
            {st?.detail && status !== "skipped" && <em>{st.detail}</em>}
          </div>
        );
      })}
    </div>
  );
}

function argsOf(c: ToolCall) {
  if (!c.input || typeof c.input !== "object") return "";
  return Object.entries(c.input as Record<string, unknown>)
    .map(([k, v]) => `${k}=${k === "pin" ? "••••" : typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("  ");
}

function Cords({ tools }: { tools: ToolCall[] }) {
  return (
    <div className="cords" aria-label="Tool calls">
      {tools.map((c, i) => (
        <details key={c.callId} className="cord" data-s={c.status}>
          <summary>
            <span className="n">{String(i + 1).padStart(2, "0")}</span>
            <span className="fn">{TOOL_LABEL[c.name] ?? c.name}</span>
            <span className="args" title={argsOf(c)}>
              {argsOf(c)}
            </span>
            <span className="st">
              {c.status === "start" && "● patching…"}
              {c.status === "retry" && `↻ retry ${c.attempt}`}
              {c.status === "ok" && `✓ ${c.ms ?? 0}ms${c.attempt && c.attempt > 1 ? ` · ${c.attempt} tries` : ""}`}
              {c.status === "error" && `✕ ${c.error?.slice(0, 40) ?? "failed"}`}
            </span>
          </summary>
          {c.output !== undefined ? <pre>{JSON.stringify(c.output, null, 2)}</pre> : c.error ? <pre>{c.error}</pre> : null}
        </details>
      ))}
    </div>
  );
}

function Verdict({ turn: t, thresholds }: { turn: Turn; thresholds: { answer: number; escalate: number } }) {
  const g = t.grounding;
  const verdictBadge =
    g?.verdict === "supported" ? (
      <span className="badge ok">✓ verified</span>
    ) : g?.verdict === "partial" ? (
      <span className="badge warn" title={g.reason}>
        ◐ partly verified
      </span>
    ) : g?.verdict === "unsupported" ? (
      <span className="badge bad" title={g.reason}>
        ✕ unverified · flagged
      </span>
    ) : g?.verdict === "skipped" ? (
      <span className="badge muted">— no check needed</span>
    ) : null;
  return (
    <div className="verdict">
      {g && g.band !== "n/a" && g.confidence > 0 && (
        <div className="meter" data-band={g.band} title="Retrieval grounding confidence (best search this turn)">
          <span className="label">Grounding</span>
          <span className="bar">
            <span className="fill" style={{ width: `${Math.round(g.confidence * 100)}%` }} />
            <span className="tick" style={{ left: `${thresholds.escalate * 100}%` }} title="escalate below" />
            <span className="tick" style={{ left: `${thresholds.answer * 100}%` }} title="answer above" />
          </span>
          <b>
            {g.confidence.toFixed(2)} · {g.band}
          </b>
        </div>
      )}
      {verdictBadge}
      {t.withheld.length > 0 && (
        <span className="badge warn" title="These figures were not found in the tool results or policy text, so they were never shown or spoken.">
          ⚠ {t.withheld.length} unverified figure{t.withheld.length > 1 ? "s" : ""} withheld
        </span>
      )}
      {t.citations.length > 0 && (
        <div className="sources">
          {t.citations.map((c) => (
            <span key={c.ref} className="source" tabIndex={0}>
              <b>{c.ref}</b>
              {c.title} › {c.section.replace(/ \(\d\/\d\)$/, "")}
              {c.tier !== "all" && <em style={{ fontStyle: "normal", color: "var(--signal)" }}> · {c.tier}</em>}
              <span className="tip" role="tooltip">
                {c.snippet}
                {c.snippet.length >= 280 ? "…" : ""}
              </span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** Tiny, safe markdown: paragraphs, bullets, **bold**, _italic_, `code`, [S#] citations. */
export function RichText({ text, citations }: { text: string; citations: Citation[] }) {
  const blocks = text.trim().split(/\n{2,}/);
  return (
    <>
      {blocks.map((b, i) => {
        const lines = b.split("\n");
        if (lines.every((l) => /^\s*[-*•]\s+/.test(l)))
          return (
            <ul key={i}>
              {lines.map((l, j) => (
                <li key={j}>{inline(l.replace(/^\s*[-*•]\s+/, ""), citations)}</li>
              ))}
            </ul>
          );
        return (
          <p key={i}>
            {lines.map((l, j) => (
              <Fragment key={j}>
                {j > 0 && <br />}
                {inline(l, citations)}
              </Fragment>
            ))}
          </p>
        );
      })}
    </>
  );
}

function inline(s: string, citations: Citation[]): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|_[^_]+_|\[S\d+\](?:\[S\d+\])*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith("**")) out.push(<strong key={k++}>{tok.slice(2, -2)}</strong>);
    else if (tok.startsWith("`")) out.push(<code key={k++}>{tok.slice(1, -1)}</code>);
    else if (tok.startsWith("_")) out.push(<em key={k++}>{tok.slice(1, -1)}</em>);
    else
      for (const ref of tok.match(/S\d+/g) ?? []) {
        const c = citations.find((x) => x.ref === ref);
        out.push(
          <sup key={k++} className="cite" title={c ? `${c.title} › ${c.section}\n\n${c.snippet}` : ref}>
            {ref}
          </sup>,
        );
      }
    last = m.index + tok.length;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}
