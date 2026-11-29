"use client";

// Main-thread side of the Kokoro voice: talks to the worker, schedules the returned
// audio gaplessly on a Web Audio timeline, exposes a real output waveform for the
// scope, and can stop everything instantly for barge-in.

export const KOKORO_VOICES = [
  { id: "af_heart", label: "Heart", note: "US · warm" },
  { id: "af_bella", label: "Bella", note: "US · bright" },
  { id: "af_nicole", label: "Nicole", note: "US · soft" },
  { id: "bf_emma", label: "Emma", note: "UK" },
  { id: "am_michael", label: "Michael", note: "US · male" },
  { id: "am_fenrir", label: "Fenrir", note: "US · male" },
] as const;
export type KokoroVoiceId = (typeof KOKORO_VOICES)[number]["id"];

export type KokoroStatus = "idle" | "loading" | "ready" | "error" | "unsupported";
/** cpu = int8 model on multi-threaded WebAssembly (~90 MB) · gpu = fp32 model on WebGPU (~330 MB, much faster) */
export type KokoroMode = "cpu" | "gpu";
export const gpuAvailable = () => typeof navigator !== "undefined" && "gpu" in navigator;

export interface KokoroCallbacks {
  onStatus?: (s: KokoroStatus, info: { pct?: number; error?: string; loadMs?: number }) => void;
  onStart?: () => void; // first audio of a burst starts playing
  onIdle?: () => void; // nothing queued, generating or playing
  onSentence?: (info: { genMs: number; audioMs: number }) => void;
}

export class KokoroVoice {
  status: KokoroStatus = "idle";
  private worker: Worker | null = null;
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private out: GainNode | null = null;
  private epoch = 0;
  private seq = 0;
  private pendingGen = 0; // sent to worker, not yet returned
  private playing = new Set<AudioBufferSourceNode>();
  private playhead = 0; // next free time on the audio timeline
  private started = false;
  voice: KokoroVoiceId = "af_heart";
  mode: KokoroMode | null = null;

  constructor(private cb: KokoroCallbacks = {}) {}

  static supported() {
    return typeof window !== "undefined" && typeof Worker !== "undefined" && typeof WebAssembly !== "undefined" && "AudioContext" in window;
  }

  /** Start downloading/compiling the model (first time ~90 MB, then served from the browser cache). */
  load(mode: KokoroMode = "cpu") {
    if (!KokoroVoice.supported()) return this.setStatus("unsupported");
    if (mode === "gpu" && !gpuAvailable()) mode = "cpu";
    if (this.worker && this.mode === mode) return;
    if (this.worker) {
      // switching engines: drop the old model
      this.stop();
      this.worker.terminate();
      this.worker = null;
    }
    this.mode = mode;
    // pre-bundled by scripts/build-worker.mts (runs before dev/build) from ./kokoro.worker.ts
    this.worker = new Worker("/workers/kokoro.worker.js", { type: "module" });
    this.worker.onmessage = (e) => this.onMessage(e.data);
    this.worker.onerror = (e) => this.setStatus("error", { error: e.message || "worker failed to start" });
    this.setStatus("loading", { pct: 0 });
    this.worker.postMessage(mode === "gpu" ? { type: "load", dtype: "fp32", device: "webgpu" } : { type: "load", dtype: "q8", device: "wasm" });
  }

  /** Must be called from a user gesture at least once (browser autoplay rules). */
  unlock() {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.out = this.ctx.createGain();
      this.out.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
    }
    void this.ctx.resume();
  }

  get busy() {
    return this.pendingGen > 0 || this.playing.size > 0;
  }

  speak(text: string) {
    if (this.status !== "ready" || !this.worker) return false;
    this.unlock();
    this.pendingGen++;
    this.worker.postMessage({ type: "speak", id: ++this.seq, epoch: this.epoch, text, voice: this.voice, speed: 1 });
    return true;
  }

  /** Barge-in: drop queued generations and silence playback immediately. */
  stop() {
    this.epoch++;
    this.worker?.postMessage({ type: "cancel", epoch: this.epoch });
    this.pendingGen = 0;
    for (const s of this.playing) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    this.playing.clear();
    this.playhead = 0;
    this.started = false;
  }

  /** Real output waveform for the scope. Returns false when silent. */
  waveform(out: Float32Array<ArrayBuffer>) {
    if (!this.analyser || !this.playing.size) return false;
    this.analyser.getFloatTimeDomainData(out);
    return true;
  }

  dispose() {
    this.stop();
    this.worker?.terminate();
    this.worker = null;
    void this.ctx?.close();
    this.ctx = null;
  }

  private setStatus(s: KokoroStatus, info: { pct?: number; error?: string; loadMs?: number } = {}) {
    this.status = s;
    this.cb.onStatus?.(s, info);
  }

  private onMessage(m: { type: string; [k: string]: unknown }) {
    if (m.type === "progress") return this.setStatus("loading", { pct: m.pct as number });
    if (m.type === "ready") return this.setStatus("ready", { loadMs: m.ms as number });
    if (m.type === "error") {
      if (m.id === undefined) {
        // WebGPU can be present but unusable (blocklisted driver, no adapter): retry on CPU
        if (this.mode === "gpu") {
          this.worker?.terminate();
          this.worker = null;
          return this.load("cpu");
        }
        return this.setStatus("error", { error: String(m.message) });
      }
      this.pendingGen = Math.max(0, this.pendingGen - 1);
      return this.maybeIdle();
    }
    if (m.type === "audio") {
      if ((m.epoch as number) !== this.epoch) return; // from before a barge-in
      this.pendingGen = Math.max(0, this.pendingGen - 1);
      this.play(m.samples as Float32Array, m.sampleRate as number, m.ms as number);
    }
  }

  private play(samples: Float32Array, sampleRate: number, genMs: number) {
    if (!this.ctx || !this.out || !samples.length) return this.maybeIdle();
    const buf = this.ctx.createBuffer(1, samples.length, sampleRate);
    buf.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.out);
    const at = Math.max(this.ctx.currentTime + 0.02, this.playhead);
    src.start(at);
    this.playhead = at + buf.duration + 0.08; // short breath between sentences
    this.playing.add(src);
    if (!this.started) {
      this.started = true;
      this.cb.onStart?.();
    }
    this.cb.onSentence?.({ genMs, audioMs: Math.round(buf.duration * 1000) });
    src.onended = () => {
      this.playing.delete(src);
      this.maybeIdle();
    };
  }

  private maybeIdle() {
    if (!this.busy) {
      this.started = false;
      this.playhead = 0;
      this.cb.onIdle?.();
    }
  }
}
