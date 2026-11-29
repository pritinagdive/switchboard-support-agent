"use client";

import { useEffect, useRef, type MutableRefObject } from "react";
import type { VoiceState } from "@/lib/client/useVoice";
import { SERVER_VOICES, type ServerVoiceId, type ServerVoiceStatus } from "@/lib/client/serverVoice";

const STATE_LABEL: Record<VoiceState, string> = {
  off: "line idle",
  listening: "listening…",
  thinking: "thinking…",
  speaking: "speaking",
  interrupted: "go ahead —",
};

export function VoiceDeck(props: {
  state: VoiceState;
  interim: string;
  error: string | null;
  supported: { recognition: boolean; synthesis: boolean };
  onToggle: () => void;
  onInterrupt: () => void;
  getWaveform: (out: Float32Array<ArrayBuffer>) => boolean;
  agentLevel: MutableRefObject<number>;
  getAgentWaveform: (out: Float32Array<ArrayBuffer>) => boolean;
  lastAgentLine?: string;
  engine: "server" | "browser";
  setEngine: (e: "server" | "browser") => void;
  tts: { status: ServerVoiceStatus; warmMs?: number; error?: string; lastTtsMs?: number; fallbacks?: number };
  ttsVoice: ServerVoiceId;
  setTtsVoice: (v: ServerVoiceId) => void;
  preview: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const stateRef = useRef(props.state);
  stateRef.current = props.state;
  const { getWaveform, agentLevel, getAgentWaveform } = props;

  // Oscilloscope: real caller waveform (orange) + synthesised agent envelope (paper).
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const ctx = c.getContext("2d")!;
    const buf = new Float32Array(1024);
    const abuf = new Float32Array(1024);
    let raf = 0;
    let phase = 0;
    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const w = c.clientWidth;
      const h = c.clientHeight;
      if (c.width !== w * dpr) {
        c.width = w * dpr;
        c.height = h * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      // graticule
      ctx.strokeStyle = "rgba(185,243,107,0.07)";
      ctx.lineWidth = 1;
      for (let x = 0; x <= w; x += w / 10) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
      for (let y = 0; y <= h; y += h / 6) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }
      const mid = h / 2;
      // agent voice: the real output waveform when the neural voice plays,
      // otherwise a synthetic envelope (browser speechSynthesis can't be tapped)
      ctx.strokeStyle = "rgba(233,228,214,0.85)";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      if (getAgentWaveform(abuf)) {
        const st = abuf.length / w;
        for (let x = 0; x < w; x++) {
          const y = mid + Math.max(-1, Math.min(1, abuf[Math.floor(x * st)] * 3)) * h * 0.42;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
      } else {
        const a = agentLevel.current;
        phase += 0.12;
        for (let x = 0; x <= w; x += 2) {
          const env = Math.sin((x / w) * Math.PI);
          const y = mid + Math.sin(x * 0.045 + phase) * Math.sin(x * 0.011 - phase * 0.4) * a * env * h * 0.38;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
      // caller waveform
      const live = getWaveform(buf);
      ctx.strokeStyle = "#f0531c";
      ctx.lineWidth = 2;
      ctx.shadowColor = "rgba(240,83,28,0.7)";
      ctx.shadowBlur = 8;
      ctx.beginPath();
      const step = buf.length / w;
      for (let x = 0; x < w; x++) {
        const v = live ? buf[Math.floor(x * step)] : 0;
        const y = mid + Math.max(-1, Math.min(1, v * 4)) * h * 0.42;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.shadowBlur = 0;
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [getWaveform, agentLevel, getAgentWaveform]);

  const on = props.state !== "off";
  const unsupported = !props.supported.recognition;
  return (
    <section className="voicedeck" aria-label="Voice line">
      <div className="scope">
        <canvas ref={canvas} aria-hidden />
        <div className="legend">
          <span>
            <i style={{ background: "#f0531c" }} />
            caller mic
          </span>
          <span>
            <i style={{ background: "#e9e4d6" }} />
            agent voice
          </span>
        </div>
      </div>
      <div className="voicestate">
        <div>
          <span className="label">Line status</span>
          <div className="state" data-s={props.state}>
            {STATE_LABEL[props.state]}
          </div>
        </div>
        <div className="voice-controls">
          <button className="micbtn" data-on={on} onClick={props.onToggle} disabled={unsupported} aria-label={on ? "Hang up voice line" : "Open voice line"}>
            {on ? "HANG UP" : "DIAL IN"}
          </button>
          {(props.state === "speaking" || props.state === "thinking") && (
            <button className="hwbtn" onClick={props.onInterrupt} title="Space bar">
              interrupt
            </button>
          )}
        </div>
      </div>
      <div className="live-transcript" aria-live="polite">
        {props.interim ? (
          <span className="interim">“{props.interim}”</span>
        ) : props.state === "speaking" && props.lastAgentLine ? (
          <span>{props.lastAgentLine}</span>
        ) : (
          <span className="placeholder">
            {unsupported
              ? "This browser has no speech recognition — use Chrome, Edge or Safari, or type below."
              : on
                ? "Speak naturally. Talk over the agent at any time to interrupt."
                : "Dial in to talk to the agent. Same session, same memory as chat."}
          </span>
        )}
      </div>
      <div className="voice-picker">
        <span className="label">Voice</span>
        <div className="seg" role="group" aria-label="Voice engine">
          <button aria-pressed={props.engine === "server"} onClick={() => props.setEngine("server")}>
            Neural · server
          </button>
          <button aria-pressed={props.engine === "browser"} onClick={() => props.setEngine("browser")}>
            Browser
          </button>
        </div>
        {props.engine === "server" && (
          <>
            <select value={props.ttsVoice} onChange={(e) => props.setTtsVoice(e.target.value as ServerVoiceId)} aria-label="Neural voice">
              {SERVER_VOICES.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label} — {v.note}
                </option>
              ))}
            </select>
            <span className="kstatus" data-s={props.tts.status === "degraded" ? "error" : props.tts.status}>
              {props.tts.status === "idle" && "Kokoro-82M on our server · nothing to download"}
              {props.tts.status === "warming" && "waking the server voice…"}
              {props.tts.status === "ready" &&
                `ready${props.tts.lastTtsMs ? ` · last clip synthesised in ${(props.tts.lastTtsMs / 1000).toFixed(1)}s` : props.tts.warmMs ? ` · warmed in ${(props.tts.warmMs / 1000).toFixed(1)}s` : ""}`}
              {props.tts.status === "degraded" && `${props.tts.error ?? "server voice issue"} · browser voice filling in`}
            </span>
          </>
        )}
        <button className="hwbtn" onClick={props.preview}>
          ▶ preview
        </button>
      </div>
      <div className="voice-note">
        <span>{props.error ?? `Web Speech recognition · ${props.engine === "server" ? "Kokoro-82M (server)" : "speechSynthesis"} · energy-based barge-in`}</span>
        <span>Space = interrupt · headphones reduce echo</span>
      </div>
    </section>
  );
}
