"use client";

import { Fragment, type ReactNode } from "react";
import type { Turn, ToolCall } from "@/lib/client/useAgent";
import type { Citation, CitationCheckLite, StepId } from "@/lib/shared/types";

const SEVERITY: Record<CitationCheckLite["status"], number> = { supported: 0, weak: 1, misattributed: 2, phantom: 3, unsupported: 4 };
/** worst check per ref (a ref cited twice takes its weakest result) */
export function checksByRef(checks: CitationCheckLite[]) {
  const m = new Map<string, CitationCheckLite>();
  for (const c of checks) if (!m.has(c.ref) || SEVERITY[c.status] > SEVERITY[m.get(c.ref)!.status]) m.set(c.ref, c);
  return m;
}
const CITE_LABEL: Record<CitationCheckLite["status"], string> = {
  supported: "verified against this source",
  weak: "source only partly supports this",
  misattributed: "re-attributed",
  unsupported: "this source doesn't support the claim",
  phantom: "removed: source was never retrieved",
};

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
          {t.agentText ? <RichText text={t.agentText} citations={t.citations} checks={t.citationChecks} /> : !t.live && !t.error && <span className="label">no reply</span>}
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
      {t.citationChecks.length > 0 && <CitationSummary checks={t.citationChecks} />}
      {t.withheld.length > 0 && (
        <span className="badge warn" title="These figures were not found in the tool results or policy text, so they were never shown or spoken.">
          ⚠ {t.withheld.length} unverified figure{t.withheld.length > 1 ? "s" : ""} withheld
        </span>
      )}
      {t.citations.length > 0 && (
        <div className="sources">
          {t.citations.map((c) => (
            <span key={c.ref} className="source" tabIndex={0} data-check={checksByRef(t.citationChecks).get(c.ref)?.status}>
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
function CitationSummary({ checks }: { checks: CitationCheckLite[] }) {
  const n = (s: CitationCheckLite["status"]) => checks.filter((c) => c.status === s).length;
  const ok = n("supported") + n("weak");
  if (n("unsupported")) return <span className="badge bad">✕ {n("unsupported")} citation{n("unsupported") > 1 ? "s" : ""} unsupported</span>;
  if (n("misattributed") || n("phantom"))
    return (
      <span className="badge warn" title="Citations pointing at the wrong source were re-attributed; citations to sources never retrieved were removed.">
        ◐ citations corrected · {n("misattributed")} re-attributed{n("phantom") ? ` · ${n("phantom")} removed` : ""}
      </span>
    );
  return (
    <span className="badge ok" title="Each cited sentence was checked against the passage it cites.">
      ✓ {ok}/{checks.length} citations checked
    </span>
  );
}

export function RichText({ text, citations, checks = [] }: { text: string; citations: Citation[]; checks?: CitationCheckLite[] }) {
  const byRef = checksByRef(checks);
  const blocks = text.trim().split(/\n{2,}/);
  return (
    <>
      {blocks.map((b, i) => {
        const lines = b.split("\n");
        if (lines.every((l) => /^\s*[-*•]\s+/.test(l)))
          return (
            <ul key={i}>
              {lines.map((l, j) => (
                <li key={j}>{inline(l.replace(/^\s*[-*•]\s+/, ""), citations, byRef)}</li>
              ))}
            </ul>
          );
        return (
          <p key={i}>
            {lines.map((l, j) => (
              <Fragment key={j}>
                {j > 0 && <br />}
                {inline(l, citations, byRef)}
              </Fragment>
            ))}
          </p>
        );
      })}
    </>
  );
}

function inline(s: string, citations: Citation[], checks: Map<string, CitationCheckLite> = new Map()): ReactNode[] {
  const out: ReactNode[] = [];
  // _italic_ only at word boundaries, so identifiers like past_due stay intact
  const re = /(\*\*[^*]+\*\*|`[^`]+`|(?<![A-Za-z0-9])_[^_\n]+_(?![A-Za-z0-9])|\[S\d+\](?:\[S\d+\])*)/g;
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
        const chk = checks.get(ref);
        const shown = chk?.status === "misattributed" && chk.suggested ? chk.suggested : ref;
        const c = citations.find((x) => x.ref === shown);
        const note = chk ? `\n\n${chk.status === "misattributed" ? `Re-attributed from ${ref}: ${chk.reason}` : CITE_LABEL[chk.status]} (support ${chk.score.toFixed(2)})` : "";
        out.push(
          <sup key={k++} className="cite" data-check={chk?.status} title={(c ? `${c.title} › ${c.section}\n\n${c.snippet}` : ref) + note}>
            {chk?.status === "misattributed" ? (
              <>
                <s>{ref}</s>→{shown}
              </>
            ) : (
              ref
            )}
          </sup>,
        );
      }
    last = m.index + tok.length;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}
