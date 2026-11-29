"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { takeSpeechChunks } from "./speechChunks";
import { KokoroVoice, gpuAvailable, type KokoroMode, type KokoroStatus, type KokoroVoiceId } from "./kokoroVoice";

// Real-time voice:
//   • Web Speech API recognition (continuous, interim results) → live transcript
//   • getUserMedia + AnalyserNode → real mic waveform and energy-based barge-in
//   • Kokoro-82M neural TTS in a Web Worker, fed sentence-by-sentence while tokens
//     stream (falls back to the browser's speechSynthesis while loading / if unavailable)
// Barge-in: if the caller's mic energy stays above an adaptive threshold while the
// agent is speaking, TTS is cancelled and the in-flight turn is aborted server-side.

export type VoiceState = "off" | "listening" | "thinking" | "speaking" | "interrupted";

type SR = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onspeechstart?: (() => void) | null;
};

const getSR = (): (new () => SR) | null => {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: new () => SR; webkitSpeechRecognition?: new () => SR };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

const cleanForSpeech = (t: string) =>
  t
    .replace(/\[S\d+\]/g, "")
    .replace(/(\d)\s*[–—]\s*(\d)/g, "$1 to $2") // "5–7 days" → "5 to 7 days"
    .replace(/(\d)%/g, "$1 percent")
    .replace(/›/g, ",")
    .replace(/[*_`#>]/g, "")
    .replace(/\s+—\s+/g, ", ")
    .replace(/\s{2,}/g, " ")
    .trim();

export function useVoice(opts: { onUtterance: (text: string) => void; onBargeIn: () => void }) {
  const [state, setStateRaw] = useState<VoiceState>("off");
  const [interim, setInterim] = useState("");
  const [lastFinal, setLastFinal] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [supported, setSupported] = useState({ recognition: true, synthesis: true });

  const stateRef = useRef<VoiceState>("off");
  const setState = (s: VoiceState) => {
    stateRef.current = s;
    setStateRaw(s);
  };
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const rec = useRef<SR | null>(null);
  const active = useRef(false);
  const audio = useRef<{ ctx: AudioContext; analyser: AnalyserNode; stream: MediaStream; buf: Float32Array<ArrayBuffer> } | null>(null);
  const callerLevel = useRef(0);
  const agentLevel = useRef(0);
  const noiseFloor = useRef(0.01);
  const loudSince = useRef<number | null>(null);
  const pending = useRef("");
  const finalTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ttsBuf = useRef("");
  const speakingCount = useRef(0);
  const voiceRef = useRef<SpeechSynthesisVoice | null>(null);
  const raf = useRef<number>(0);
  const agentBuf = useRef<Float32Array<ArrayBuffer> | null>(typeof window !== "undefined" ? new Float32Array(1024) : null);
  const muteRecognitionUntil = useRef(0);

  // ── neural voice (Kokoro) ──
  type Engine = "kokoro" | "browser";
  const [engine, setEngineState] = useState<Engine>("kokoro");
  const engineRef = useRef<Engine>("kokoro");
  const [kokoro, setKokoro] = useState<{ status: KokoroStatus; pct?: number; error?: string; loadMs?: number; lastGenMs?: number }>({ status: "idle" });
  const [kokoroVoice, setKokoroVoiceState] = useState<KokoroVoiceId>("af_heart");
  const [kokoroMode, setKokoroModeState] = useState<KokoroMode>("cpu");
  const modeRef = useRef<KokoroMode>("cpu");
  const firstChunk = useRef(true); // the first chunk of a reply is cut short to start audio sooner
  // default to the fast GPU engine where WebGPU exists (decided after mount: no SSR mismatch)
  useEffect(() => {
    if (gpuAvailable()) {
      modeRef.current = "gpu";
      setKokoroModeState("gpu");
    }
  }, []);
  const kv = useRef<KokoroVoice | null>(null);
  if (!kv.current && typeof window !== "undefined")
    kv.current = new KokoroVoice({
      onStatus: (status, info) => setKokoro((k) => ({ ...k, status, ...info })),
      onStart: () => {
        if (active.current && stateRef.current !== "interrupted") setState("speaking");
      },
      onIdle: () => {
        if (active.current && stateRef.current === "speaking" && speakingCount.current === 0) {
          muteRecognitionUntil.current = performance.now() + 350;
          setState("listening");
        }
      },
      onSentence: ({ genMs }) => setKokoro((k) => ({ ...k, lastGenMs: genMs })),
    });
  const useKokoro = () => engineRef.current === "kokoro" && kv.current?.status === "ready";

  useEffect(() => {
    setSupported({ recognition: !!getSR(), synthesis: typeof window !== "undefined" && "speechSynthesis" in window });
    const pick = () => {
      const vs = window.speechSynthesis?.getVoices() ?? [];
      voiceRef.current =
        vs.find((v) => /Samantha|Google US English|Aria|Jenny|Ava/i.test(v.name) && v.lang.startsWith("en")) ??
        vs.find((v) => v.lang === "en-US") ??
        vs.find((v) => v.lang.startsWith("en")) ??
        null;
    };
    pick();
    window.speechSynthesis?.addEventListener?.("voiceschanged", pick);
    return () => window.speechSynthesis?.removeEventListener?.("voiceschanged", pick);
  }, []);

  // ── TTS ──
  const stopSpeaking = useCallback(() => {
    ttsBuf.current = "";
    firstChunk.current = true;
    speakingCount.current = 0;
    kv.current?.stop();
    window.speechSynthesis?.cancel();
    agentLevel.current = 0;
  }, []);

  const enqueue = useCallback((raw: string) => {
    const text = cleanForSpeech(raw);
    if (!text) return;
    if (useKokoro() && kv.current!.speak(text)) return;
    if (!window.speechSynthesis) return;
    const u = new SpeechSynthesisUtterance(text);
    if (voiceRef.current) u.voice = voiceRef.current;
    u.rate = 1.04;
    u.onstart = () => {
      if (active.current && stateRef.current !== "interrupted") setState("speaking");
      agentLevel.current = 0.6;
    };
    u.onboundary = () => {
      agentLevel.current = 0.45 + Math.random() * 0.55;
    };
    u.onend = u.onerror = () => {
      speakingCount.current = Math.max(0, speakingCount.current - 1);
      if (speakingCount.current === 0 && active.current && stateRef.current === "speaking") {
        // brief guard so the tail of our own audio isn't transcribed as the caller
        muteRecognitionUntil.current = performance.now() + 350;
        setState("listening");
      }
    };
    speakingCount.current += 1;
    window.speechSynthesis.speak(u);
  }, []);

  const speakToken = useCallback(
    (t: string) => {
      if (!active.current) return;
      ttsBuf.current += t;
      const r = takeSpeechChunks(ttsBuf.current, { first: firstChunk.current, neural: !!useKokoro() });
      r.chunks.forEach((c) => enqueue(c));
      ttsBuf.current = r.rest;
      firstChunk.current = r.first;
    },
    [enqueue],
  );

  const flushSpeech = useCallback(() => {
    firstChunk.current = true;
    if (!active.current) return;
    if (ttsBuf.current.trim()) enqueue(ttsBuf.current);
    ttsBuf.current = "";
    if (speakingCount.current === 0 && !kv.current?.busy && stateRef.current !== "interrupted") setState("listening");
  }, [enqueue]);

  const setThinking = useCallback(() => {
    if (active.current) setState("thinking");
  }, []);

  const bargeIn = useCallback(() => {
    stopSpeaking();
    optsRef.current.onBargeIn();
    setState("interrupted");
    setTimeout(() => active.current && stateRef.current === "interrupted" && setState("listening"), 900);
  }, [stopSpeaking]);

  // ── analyser loop: levels + barge-in detection ──
  const loop = useCallback(() => {
    const a = audio.current;
    if (a) {
      a.analyser.getFloatTimeDomainData(a.buf);
      let sum = 0;
      for (let i = 0; i < a.buf.length; i++) sum += a.buf[i] * a.buf[i];
      const rms = Math.sqrt(sum / a.buf.length);
      callerLevel.current = rms;
      const speaking = stateRef.current === "speaking";
      // real output level for the agent trace when the neural voice is playing
      if (kv.current?.busy && agentBuf.current && kv.current.waveform(agentBuf.current)) {
        let s2 = 0;
        for (let i = 0; i < agentBuf.current.length; i++) s2 += agentBuf.current[i] * agentBuf.current[i];
        agentLevel.current = Math.min(1, Math.sqrt(s2 / agentBuf.current.length) * 6);
      }
      if (!speaking) noiseFloor.current = noiseFloor.current * 0.995 + Math.min(rms, 0.05) * 0.005;
      const threshold = Math.max(speaking ? 0.075 : 0.03, noiseFloor.current * (speaking ? 5 : 3));
      if (speaking && rms > threshold) {
        loudSince.current ??= performance.now();
        if (performance.now() - loudSince.current > 260) {
          loudSince.current = null;
          bargeIn();
        }
      } else loudSince.current = null;
    }
    agentLevel.current *= 0.93;
    raf.current = requestAnimationFrame(loop);
  }, [bargeIn]);

  const startRecognition = useCallback(() => {
    const Ctor = getSR();
    if (!Ctor) return;
    const r = new Ctor();
    r.continuous = true;
    r.interimResults = true;
    r.lang = "en-US";
    r.onresult = (e) => {
      // ignore our own TTS bleeding into the mic unless the caller barged in
      if (stateRef.current === "speaking" || performance.now() < muteRecognitionUntil.current) return;
      let interimText = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) pending.current += " " + res[0].transcript;
        else interimText += res[0].transcript;
      }
      setInterim((pending.current + " " + interimText).trim());
      if (finalTimer.current) clearTimeout(finalTimer.current);
      if (pending.current.trim()) {
        // endpointing: a short pause after a final result ends the caller's turn
        finalTimer.current = setTimeout(() => {
          const text = pending.current.trim();
          pending.current = "";
          setInterim("");
          if (text.length > 1) {
            setLastFinal(text);
            optsRef.current.onUtterance(text);
          }
        }, interimText ? 1100 : 650);
      }
    };
    r.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        setError("Microphone permission was denied.");
        active.current = false;
        setState("off");
      }
    };
    r.onend = () => {
      if (active.current) {
        try {
          r.start();
        } catch {
          /* already started */
        }
      }
    };
    rec.current = r;
    try {
      r.start();
    } catch {
      /* noop */
    }
  }, []);

  const start = useCallback(async () => {
    setError(null);
    // must happen inside the click: unlock audio output, start loading the voice
    kv.current?.unlock();
    if (engineRef.current === "kokoro") kv.current?.load(modeRef.current);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      src.connect(analyser);
      audio.current = { ctx, analyser, stream, buf: new Float32Array(analyser.fftSize) };
    } catch {
      setError("Microphone unavailable — check browser permissions.");
      return;
    }
    active.current = true;
    setState("listening");
    startRecognition();
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(loop);
  }, [loop, startRecognition]);

  const stop = useCallback(() => {
    active.current = false;
    stopSpeaking();
    rec.current?.abort();
    rec.current = null;
    if (finalTimer.current) clearTimeout(finalTimer.current);
    pending.current = "";
    setInterim("");
    cancelAnimationFrame(raf.current);
    audio.current?.stream.getTracks().forEach((t) => t.stop());
    audio.current?.ctx.close().catch(() => {});
    audio.current = null;
    callerLevel.current = 0;
    setState("off");
  }, [stopSpeaking]);

  useEffect(() => () => stop(), [stop]);

  const setEngine = useCallback((e: Engine) => {
    engineRef.current = e;
    setEngineState(e);
    if (e === "kokoro") {
      kv.current?.unlock();
      kv.current?.load(modeRef.current);
    }
  }, []);
  const setKokoroMode = useCallback((m: KokoroMode) => {
    modeRef.current = m;
    setKokoroModeState(m);
    kv.current?.unlock();
    kv.current?.load(m);
  }, []);
  const setKokoroVoice = useCallback((v: KokoroVoiceId) => {
    if (kv.current) kv.current.voice = v;
    setKokoroVoiceState(v);
  }, []);
  /** Speak a short sample (voice picker preview). */
  const preview = useCallback(() => {
    kv.current?.unlock();
    const text = "Hi, this is Switchboard. How can I help with your Kiln account today?";
    if (useKokoro()) kv.current!.speak(text);
    else if (window.speechSynthesis) window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
  }, []);
  const getAgentWaveform = useCallback((out: Float32Array<ArrayBuffer>) => !!kv.current?.waveform(out), []);

  const getWaveform = useCallback((out: Float32Array<ArrayBuffer>) => {
    const a = audio.current;
    if (!a) return false;
    a.analyser.getFloatTimeDomainData(out);
    return true;
  }, []);

  return {
    state,
    interim,
    lastFinal,
    error,
    supported,
    start,
    stop,
    speakToken,
    flushSpeech,
    stopSpeaking,
    setThinking,
    bargeIn,
    getWaveform,
    getAgentWaveform,
    callerLevel,
    agentLevel,
    engine,
    setEngine,
    kokoro,
    kokoroVoice,
    setKokoroVoice,
    kokoroMode,
    setKokoroMode,
    preview,
  };
}
