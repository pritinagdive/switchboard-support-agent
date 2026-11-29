"use client";

import type { ChaosSettings, CustomerCard } from "@/lib/shared/types";

// Fictional demo accounts (".example" domains). The PIN is shown on purpose: this is a sandbox.
export const DEMO_CALLERS = [
  { name: "Maya Chen", line: "Pro · annual · charged 8 days ago", creds: "maya@lumenlabs.example 4821", ask: "I'd like a refund on our annual renewal." },
  { name: "Raj Patel", line: "Enterprise · in notice · Oct SLA breach", creds: "raj@northwind-freight.example 7390", ask: "We had downtime in October — I want our SLA credit." },
  { name: "Sam Okafor", line: "Starter · payment failed", creds: "sam@tinycup.example 1156", ask: "My card was declined, can you sort my account out?" },
  { name: "Lena Duarte", line: "Enterprise · contract expired", creds: "lena@helixbio.example 9034", ask: "Please add 20 seats to our workspace." },
];

export function Rail(props: {
  customer: CustomerCard | null;
  chaos: ChaosSettings;
  setChaos: (c: ChaosSettings) => void;
  chaosEnabled: boolean;
  llmLive: boolean;
  onPick: (text: string) => void;
  onReset: () => void;
  sessionId: string;
}) {
  const c = props.customer;
  const set = (patch: Partial<ChaosSettings>) => props.setChaos({ ...props.chaos, ...patch });
  return (
    <aside className="rail">
      <section>
        <div className="section-h">
          <h2>Caller file</h2>
          <span className="label">{c ? "verified" : "line open"}</span>
        </div>
        {c ? (
          <div className="filecard" key={c.id}>
            {c.tier && <span className={`stamp stamp-in tier-${c.tier}`}>{c.tier}</span>}
            <p className="name">{c.name}</p>
            <dl>
              <dt>Company</dt>
              <dd>{c.company}</dd>
              <dt>Email</dt>
              <dd>{c.email}</dd>
              <dt>Plan</dt>
              <dd>{c.tier ? `${c.tier} · ${c.billing ?? "—"} · ${c.seats ?? "?"} seats` : "not fetched"}</dd>
              <dt>Contract</dt>
              <dd>{c.contractStatus ? <span className={`status-pill status-${c.contractStatus}`}>{c.contractStatus.replace("_", " ")}</span> : "not fetched"}</dd>
              <dt>Term end</dt>
              <dd>{c.termEnd ?? "—"}</dd>
              <dt>Verified</dt>
              <dd>via {c.verifiedVia}</dd>
            </dl>
          </div>
        ) : (
          <div className="filecard empty">
            <div>
              <span className="stamp unverified">Unverified</span>
              <p>The agent verifies callers with account email + 4-digit support PIN before touching an account.</p>
            </div>
          </div>
        )}
      </section>

      <section>
        <div className="section-h">
          <h2>Demo callers</h2>
          <span className="label">patch in</span>
        </div>
        <div className="callers">
          {DEMO_CALLERS.map((d) => (
            <button key={d.name} className="caller" onClick={() => props.onPick(`${d.ask} My email is ${d.creds.split(" ")[0]} and my PIN is ${d.creds.split(" ")[1]}.`)} title={`Sends: ${d.ask}`}>
              <b>{d.name}</b>
              <small>{d.line}</small>
              <small>{d.creds}</small>
              <span className="jack" aria-hidden />
            </button>
          ))}
        </div>
      </section>

      <section>
        <div className="section-h">
          <h2>Fault injection</h2>
          <span className="label">{props.chaosEnabled ? "chaos" : "disabled"}</span>
        </div>
        <div className="faults" aria-disabled={!props.chaosEnabled} style={{ opacity: props.chaosEnabled ? 1 : 0.45 }}>
          <label className="fault">
            <span>
              LLM timeout
              <small>{props.llmLive ? "primary model times out → backup model takes over" : "needs an LLM key (already on fallback)"}</small>
            </span>
            <input type="checkbox" className="toggle" checked={props.chaos.llmTimeout} disabled={!props.chaosEnabled || !props.llmLive} onChange={(e) => set({ llmTimeout: e.target.checked })} />
          </label>
          <label className="fault">
            <span>
              Rate limit 429
              <small>{props.llmLive ? "whole provider rejects → deterministic engine" : "needs an LLM key"}</small>
            </span>
            <input type="checkbox" className="toggle" checked={props.chaos.rateLimit} disabled={!props.chaosEnabled || !props.llmLive} onChange={(e) => set({ rateLimit: e.target.checked })} />
          </label>
          <label className="fault">
            <span>
              Inject hallucination
              <small>agent invents a $250 credit + fake citation → guardrails catch it</small>
            </span>
            <input type="checkbox" className="toggle" checked={!!props.chaos.hallucinate} disabled={!props.chaosEnabled} onChange={(e) => set({ hallucinate: e.target.checked })} />
          </label>
          <label className="fault">
            <span>
              Slow tools
              <small>+0.9–1.8s per call</small>
            </span>
            <input type="checkbox" className="toggle" checked={props.chaos.slowTools} disabled={!props.chaosEnabled} onChange={(e) => set({ slowTools: e.target.checked })} />
          </label>
          <label className="fault" style={{ flexDirection: "column", alignItems: "stretch", gap: 4 }}>
            <span style={{ display: "flex", justifyContent: "space-between" }}>
              Tool failure rate
              <b className="mono" style={{ fontSize: 12 }}>
                {Math.round(props.chaos.toolFailureRate * 100)}%
              </b>
            </span>
            <input type="range" className="slider" min={0} max={1} step={0.05} value={props.chaos.toolFailureRate} disabled={!props.chaosEnabled} onChange={(e) => set({ toolFailureRate: Number(e.target.value) })} />
            <small className="mono" style={{ fontSize: 10, color: "var(--ink-soft)" }}>
              retry ×3 with backoff → circuit breaker → graceful handoff
            </small>
          </label>
        </div>
      </section>

      <section className="rail-foot">
        <button className="btn ghost" onClick={props.onReset}>
          ↺ New caller session
        </button>
        <span>session {props.sessionId.slice(0, 14)}…</span>
      </section>
    </aside>
  );
}
