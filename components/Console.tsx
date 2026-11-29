"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAgent } from "@/lib/client/useAgent";
import { useVoice } from "@/lib/client/useVoice";
import { DEFAULT_CHAOS, type Channel, type ChaosSettings } from "@/lib/shared/types";
import { Ledger } from "./Ledger";
import { VoiceDeck } from "./VoiceDeck";
import { Instruments } from "./Instruments";
import { Rail } from "./Rail";

interface Health {
  llm: { engine: "llm" | "fallback"; provider?: string; agent?: string; reason?: string };
  rag: { ok: boolean; kind?: string; chunks?: number; embedder?: string; fallbackReason?: string | null };
  thresholds: { answer: number; escalate: number };
  chaosEnabled: boolean;
}

const DIALS = [
  { k: "Policy", q: "Can I get a refund on a Pro annual plan?" },
  { k: "Tier-specific", q: "What does the Enterprise SLA cover and how are credits calculated?" },
  { k: "Account action", q: "I want to add 4 more seats to my workspace." },
  { k: "Out of scope", q: "Can you help me write a cover letter?" },
];

export default function Console() {
  const [mode, setMode] = useState<Channel>("chat");
  const [drawer, setDrawer] = useState(false);
  const [input, setInput] = useState("");
  const [chaos, setChaos] = useState<ChaosSettings>(DEFAULT_CHAOS);
  const [health, setHealth] = useState<Health | null>(null);
  const ledgerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const chaosRef = useRef(chaos);
  chaosRef.current = chaos;
  const voiceRef = useRef<ReturnType<typeof useVoice> | null>(null);
  const turnChannel = useRef<Channel>("chat");

  const agent = useAgent({
    onToken: (t) => {
      if (turnChannel.current === "voice") voiceRef.current?.speakToken(t);
    },
    onTurnEnd: ({ interrupted }) => {
      if (turnChannel.current === "voice" && !interrupted) voiceRef.current?.flushSpeech();
    },
  });

  const send = useCallback(
    (text: string, channel: Channel) => {
      turnChannel.current = channel;
      if (channel === "voice") voiceRef.current?.setThinking();
      else voiceRef.current?.stopSpeaking();
      void agent.send(text, channel, chaosRef.current);
    },
    [agent],
  );

  const voice = useVoice({
    onUtterance: (text) => send(text, "voice"),
    onBargeIn: () => agent.interrupt(),
  });
  voiceRef.current = voice;

  useEffect(() => {
    fetch("/api/health")
      .then((r) => r.json())
      .then(setHealth)
      .catch(() => setHealth(null));
  }, []);

  // keep the newest line in view
  useEffect(() => {
    const el = ledgerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [agent.turns]);

  // Space interrupts while the agent talks (when not typing)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code === "Space" && mode === "voice" && document.activeElement?.tagName !== "INPUT" && (voice.state === "speaking" || voice.state === "thinking")) {
        e.preventDefault();
        voice.bargeIn();
      }
      if (e.key === "Escape") setDrawer(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, voice]);

  const switchMode = (m: Channel) => {
    setMode(m);
    // this click is the user gesture that lets the page play audio
    voice.setEnabled(m === "voice");
    if (m === "chat" && voice.state !== "off") voice.stop();
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim()) return;
    // typed while in Voice mode: still a voice turn, so the answer is spoken
    send(input, mode);
    setInput("");
  };

  const last = agent.turns[agent.turns.length - 1];
  const lastDegraded = last?.degraded.find((d) => d.cause !== "no_api_key" && d.cause !== "tool_outage");
  const llmLamp = !health ? "off" : agent.busy && last?.engine === "llm" ? "signal" : lastDegraded && last?.live ? "alarm" : health.llm.engine === "llm" ? (lastDegraded ? "amber" : "go") : "amber";
  const ragLamp = !health ? "off" : !health.rag.ok ? "alarm" : health.rag.kind === "pgvector" ? "go" : "amber";
  const voiceLamp = voice.state === "off" ? "off" : voice.state === "speaking" ? "signal" : "go";
  const lastSentence = last?.channel === "voice" ? (last.agentText.replace(/\[S\d+\]/g, "").split(/(?<=[.!?])\s+/).filter(Boolean).slice(-1)[0] ?? "") : "";
  const thresholds = health?.thresholds ?? { answer: 0.58, escalate: 0.38 };

  return (
    <div className="console">
      <header className="topbar">
        <div className="wordmark">
          <h1>
            Switchboard<em>.</em>
          </h1>
          <span className="label">Kiln support desk · line 01</span>
        </div>
        <div className="lamps" aria-label="System status">
          <div className="lamp" data-s={llmLamp}>
            <i />
            <b>LLM</b>
            <span>{health ? (health.llm.engine === "llm" ? (health.llm.agent ?? "llm").replace(/^[a-z-]+\//, "").replace("claude-", "") : "fallback engine") : "…"}</span>
          </div>
          <div className="lamp" data-s={ragLamp}>
            <i />
            <b>Vector</b>
            <span>{health?.rag.ok ? `${health.rag.kind} · ${health.rag.chunks} chunks` : "…"}</span>
          </div>
          <div className="lamp" data-s={voiceLamp}>
            <i />
            <b>Voice</b>
            <span>{voice.state === "off" ? "idle" : voice.state}</span>
          </div>
        </div>
        <div className="modeswitch" data-mode={mode} role="group" aria-label="Channel">
          <span className="thumb" aria-hidden />
          <button aria-pressed={mode === "chat"} onClick={() => switchMode("chat")}>
            ⌨ Chat
          </button>
          <button aria-pressed={mode === "voice"} onClick={() => switchMode("voice")}>
            ◉ Voice
          </button>
        </div>
        <button className="btn solid" onClick={() => setDrawer((d) => !d)} aria-expanded={drawer}>
          Instruments {agent.turns.length > 0 && <span className="count">{agent.turns.length}</span>}
        </button>
      </header>

      <Rail
        customer={agent.customer}
        chaos={chaos}
        setChaos={setChaos}
        chaosEnabled={health?.chaosEnabled ?? true}
        llmLive={health?.llm.engine === "llm"}
        onPick={(t) => (mode === "voice" ? send(t, "voice") : (setInput(t), inputRef.current?.focus()))}
        onReset={() => {
          voice.stopSpeaking();
          void agent.reset();
        }}
        sessionId={agent.sessionId.current || "—"}
      />

      <main className="desk">
        {mode === "voice" && (
          <VoiceDeck
            state={voice.state}
            interim={voice.interim}
            error={voice.error}
            supported={voice.supported}
            onToggle={() => (voice.state === "off" ? voice.start() : voice.stop())}
            onInterrupt={voice.bargeIn}
            getWaveform={voice.getWaveform}
            agentLevel={voice.agentLevel}
            getAgentWaveform={voice.getAgentWaveform}
            lastAgentLine={lastSentence}
            engine={voice.engine}
            setEngine={voice.setEngine}
            tts={voice.tts}
            ttsVoice={voice.ttsVoice}
            setTtsVoice={voice.setTtsVoice}
            preview={voice.preview}
          />
        )}
        <div className="ledger" ref={ledgerRef}>
          <div className="ledger-inner">
            {agent.turns.length === 0 ? (
              <div className="welcome">
                <span className="label">Kiln Workspace · customer support</span>
                <h2>
                  Every call, <em>patched through</em> and accounted for.
                </h2>
                <p>
                  An agent that answers from policy, checks your account before acting, and hands off cleanly when it isn't sure. Type below, or flip to{" "}
                  <b>Voice</b> and talk — it&apos;s the same conversation either way. Open <b>Instruments</b> to watch every prompt, tool call, token and cent.
                </p>
                <div className="dialcards">
                  {DIALS.map((d) => (
                    <button key={d.q} className="dialcard" onClick={() => send(d.q, mode === "voice" ? "voice" : "chat")}>
                      <span className="label">{d.k}</span>
                      <span>{d.q}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <>
                <div className="dayline label">Call log · {new Date(agent.turns[0].ts).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })}</div>
                <Ledger turns={agent.turns} thresholds={thresholds} />
              </>
            )}
          </div>
        </div>
        <div className="composer">
          <div className="composer-inner">
            <form onSubmit={submit}>
              <label className="field">
                <span className="prompt-glyph">›</span>
                <input
                  ref={inputRef}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder={mode === "voice" ? "Speaking is optional — you can type into the same call" : "Describe the issue, or ask about a policy…"}
                  aria-label="Message"
                  maxLength={2000}
                />
              </label>
              {agent.busy ? (
                <button type="button" className="btn" onClick={() => (voice.stopSpeaking(), agent.interrupt())}>
                  ■ Stop
                </button>
              ) : (
                <button type="submit" className="btn solid" disabled={!input.trim()}>
                  Transmit ⏎
                </button>
              )}
            </form>
            <div className="hint">
              <div className="chips">
                {["What's your refund policy for Starter?", "I'm locked out — reset my 2FA", "Talk to a human"].map((c) => (
                  <button key={c} className="chip" onClick={() => send(c, mode)} disabled={agent.busy}>
                    {c}
                  </button>
                ))}
              </div>
              <span className="label">{health?.llm.engine === "fallback" ? "offline engine · add an LLM key" : "streaming · SSE"}</span>
            </div>
          </div>
        </div>
      </main>

      <Instruments open={drawer} onClose={() => setDrawer(false)} turns={agent.turns} liveSpans={agent.liveSpans} busy={agent.busy} />
    </div>
  );
}
