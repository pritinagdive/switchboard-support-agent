/// <reference lib="webworker" />
// Kokoro-82M text-to-speech, running off the main thread so generation never
// stalls the UI, the waveform or barge-in detection.
//
// Messages in:  load {dtype, device} · speak {id, epoch, text, voice, speed} · cancel {epoch}
// Messages out: progress {pct} · ready {device, ms} · audio {id, epoch, samples, sampleRate, ms}
//               · error {id?, message}
import { KokoroTTS } from "kokoro-js";

const MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";
const ctx = self as unknown as DedicatedWorkerGlobalScope;

let tts: KokoroTTS | null = null;
let loading: Promise<KokoroTTS> | null = null;
let epoch = 0; // bumped on cancel; queued jobs from an older epoch are skipped
let chain: Promise<void> = Promise.resolve(); // one generation at a time

const files = new Map<string, { loaded: number; total: number }>();

ctx.onmessage = (e: MessageEvent) => {
  const m = e.data;
  if (m.type === "load") {
    if (!loading) {
      const t0 = performance.now();
      loading = KokoroTTS.from_pretrained(MODEL, {
        dtype: m.dtype ?? "q8",
        device: m.device ?? "wasm",
        progress_callback: (p: { status: string; file?: string; loaded?: number; total?: number }) => {
          if (p.status === "progress" && p.file && p.total) {
            files.set(p.file, { loaded: p.loaded ?? 0, total: p.total });
            let loaded = 0;
            let total = 0;
            for (const f of files.values()) (loaded += f.loaded), (total += f.total);
            ctx.postMessage({ type: "progress", pct: Math.round((100 * loaded) / Math.max(1, total)) });
          }
        },
      });
      loading
        .then((t) => {
          tts = t;
          ctx.postMessage({ type: "ready", device: m.device ?? "wasm", ms: Math.round(performance.now() - t0) });
        })
        .catch((err: Error) => {
          loading = null;
          ctx.postMessage({ type: "error", message: err.message });
        });
    }
    return;
  }
  if (m.type === "cancel") {
    epoch = Math.max(epoch, m.epoch);
    return;
  }
  if (m.type === "speak") {
    chain = chain.then(async () => {
      if (m.epoch < epoch || !tts) return; // cancelled (barge-in) or not loaded
      const t0 = performance.now();
      try {
        const audio = await tts.generate(m.text, { voice: m.voice, speed: m.speed ?? 1 });
        if (m.epoch < epoch) return; // cancelled while generating
        const samples = audio.audio as Float32Array;
        ctx.postMessage(
          { type: "audio", id: m.id, epoch: m.epoch, samples, sampleRate: audio.sampling_rate, ms: Math.round(performance.now() - t0) },
          [samples.buffer],
        );
      } catch (err) {
        ctx.postMessage({ type: "error", id: m.id, message: (err as Error).message });
      }
    });
  }
};
