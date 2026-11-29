"use client";

// Plays speech synthesised on OUR server (/api/tts, Kokoro-82M). The browser
// downloads no model: each chunk of the reply is POSTed as text and comes back as
// a WAV that is decoded and played. Requests are fired as soon as chunks arrive
// (up to 3 in flight) and played strictly in order.
//
// Never silent: if a chunk's audio fails (network, server error, decode error,
// audio blocked), that chunk is spoken with the browser's own speechSynthesis.

export const SERVER_VOICES = [
  { id: "af_heart", label: "Heart", note: "US · warm" },
  { id: "af_bella", label: "Bella", note: "US · bright" },
  { id: "af_nicole", label: "Nicole", note: "US · soft" },
  { id: "bf_emma", label: "Emma", note: "UK" },
  { id: "am_michael", label: "Michael", note: "US · male" },
  { id: "am_fenrir", label: "Fenrir", note: "US · male" },
] as const;
export type ServerVoiceId = (typeof SERVER_VOICES)[number]["id"];

export type ServerVoiceStatus = "idle" | "warming" | "ready" | "degraded";

interface Item {
  text: string;
  ctrl: AbortController;
  result: Promise<AudioBuffer | null>; // null → speak with the browser voice
  ttsMs?: number;
}

export interface ServerVoiceCallbacks {
  onStatus?: (s: ServerVoiceStatus, info: { warmMs?: number; error?: string; lastTtsMs?: number; fallbacks?: number }) => void;
  onStart?: () => void;
  onIdle?: () => void;
}

const MAX_IN_FLIGHT = 3;

export class ServerVoice {
  status: ServerVoiceStatus = "idle";
  voice: ServerVoiceId = "af_heart";
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private queue: Item[] = [];
  private playing = false;
  private current: AudioBufferSourceNode | null = null;
  private epoch = 0;
  private fallbacks = 0;
  private lastTtsMs?: number;

  constructor(
    private cb: ServerVoiceCallbacks = {},
    private browserSpeak: (text: string) => Promise<void> = async () => {},
  ) {}

  /** Call from a click/tap: browsers only allow audio output after a user gesture. */
  unlock() {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.connect(this.ctx.destination);
    }
    if (this.ctx.state !== "running") void this.ctx.resume();
    // play a few ms of silence inside the gesture: unlocks iOS/Safari output too
    const b = this.ctx.createBuffer(1, 240, 24000);
    const s = this.ctx.createBufferSource();
    s.buffer = b;
    s.connect(this.ctx.destination);
    s.start();
  }

  get audioRunning() {
    return this.ctx?.state === "running";
  }

  /** Warm the server model so the first real sentence isn't a cold start. */
  async warm() {
    if (this.status === "ready" || this.status === "warming") return;
    this.setStatus("warming");
    try {
      const r = await fetch("/api/tts");
      const j = (await r.json()) as { ready: boolean; warmMs: number };
      this.setStatus(j.ready ? "ready" : "degraded", { warmMs: j.warmMs, error: j.ready ? undefined : "server voice unavailable" });
    } catch (e) {
      this.setStatus("degraded", { error: (e as Error).message });
    }
  }

  get busy() {
    return this.playing || this.queue.length > 0;
  }

  speak(text: string) {
    const ctrl = new AbortController();
    const item: Item = { text, ctrl, result: Promise.resolve(null) };
    this.queue.push(item); // queue first so the in-flight cap sees it
    item.result = this.fetchAudio(item);
    if (!this.playing) void this.pump(this.epoch);
  }

  /** Barge-in: abort pending requests, stop audio now, drop the queue. */
  stop() {
    this.epoch++;
    for (const it of this.queue) it.ctrl.abort();
    this.queue = [];
    try {
      this.current?.stop();
    } catch {
      /* already stopped */
    }
    this.current = null;
    this.playing = false;
    window.speechSynthesis?.cancel();
  }

  waveform(out: Float32Array<ArrayBuffer>) {
    if (!this.analyser || !this.current) return false;
    this.analyser.getFloatTimeDomainData(out);
    return true;
  }

  private setStatus(s: ServerVoiceStatus, info: { warmMs?: number; error?: string } = {}) {
    this.status = s;
    this.cb.onStatus?.(s, { ...info, lastTtsMs: this.lastTtsMs, fallbacks: this.fallbacks });
  }

  private async fetchAudio(item: Item): Promise<AudioBuffer | null> {
    // simple in-flight cap: wait while too many earlier items are unresolved
    const idx = () => this.queue.indexOf(item);
    while (idx() >= MAX_IN_FLIGHT) await new Promise((r) => setTimeout(r, 60));
    try {
      const t0 = performance.now();
      const res = await fetch("/api/tts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: item.text, voice: this.voice }),
        signal: item.ctrl.signal,
      });
      if (!res.ok) throw new Error(`tts ${res.status}`);
      const bytes = await res.arrayBuffer();
      item.ttsMs = Number(res.headers.get("x-tts-ms")) || Math.round(performance.now() - t0);
      if (!this.ctx) throw new Error("audio not unlocked");
      return await this.ctx.decodeAudioData(bytes);
    } catch (e) {
      if ((e as Error).name === "AbortError") return null;
      console.warn("[voice] server audio failed, using browser voice for this chunk:", (e as Error).message);
      return null;
    }
  }

  private async pump(epoch: number) {
    this.playing = true;
    let first = true;
    while (this.queue.length && epoch === this.epoch) {
      const item = this.queue[0];
      const buf = await item.result;
      if (epoch !== this.epoch) return;
      if (first) {
        this.cb.onStart?.();
        first = false;
      }
      if (buf && this.ctx && this.ctx.state === "running") {
        this.lastTtsMs = item.ttsMs;
        if (this.status !== "ready") this.setStatus("ready");
        else this.cb.onStatus?.("ready", { lastTtsMs: this.lastTtsMs, fallbacks: this.fallbacks });
        await this.playBuffer(buf);
      } else if (!item.ctrl.signal.aborted) {
        // never silent: speak this chunk with the browser's voice
        this.fallbacks++;
        this.setStatus("degraded", { error: this.ctx?.state !== "running" ? "audio output blocked" : "server voice failed for a chunk" });
        await this.browserSpeak(item.text);
      }
      if (epoch !== this.epoch) return;
      this.queue.shift();
    }
    this.playing = false;
    if (epoch === this.epoch) this.cb.onIdle?.();
  }

  private playBuffer(buf: AudioBuffer) {
    return new Promise<void>((resolve) => {
      const src = this.ctx!.createBufferSource();
      src.buffer = buf;
      src.connect(this.analyser!);
      src.onended = () => {
        if (this.current === src) this.current = null;
        resolve();
      };
      this.current = src;
      src.start();
    });
  }
}
