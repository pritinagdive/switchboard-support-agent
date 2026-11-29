import "../rag/localModels"; // sets the shared transformers.js model cache dir (./models)
import { KokoroTTS } from "kokoro-js";

// Server-side neural TTS: Kokoro-82M (int8 ONNX) on the server CPU via onnxruntime-node.
// Callers download nothing: the browser receives finished audio and just plays it.
// Weights are fetched at build time (`npm run models`) and shipped with the function.

export const KOKORO_MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";

export const VOICES = {
  af_heart: { label: "Heart", note: "US · warm" },
  af_bella: { label: "Bella", note: "US · bright" },
  af_nicole: { label: "Nicole", note: "US · soft" },
  bf_emma: { label: "Emma", note: "UK" },
  am_michael: { label: "Michael", note: "US · male" },
  am_fenrir: { label: "Fenrir", note: "US · male" },
} as const;
export type VoiceId = keyof typeof VOICES;
export const isVoice = (v: unknown): v is VoiceId => typeof v === "string" && v in VOICES;

const g = globalThis as unknown as { __kokoro?: Promise<KokoroTTS> };

export function getKokoro() {
  g.__kokoro ??= KokoroTTS.from_pretrained(KOKORO_MODEL, { dtype: "q8", device: "cpu" }).catch((e) => {
    g.__kokoro = undefined;
    throw e;
  });
  return g.__kokoro;
}

export async function synthesize(text: string, voice: VoiceId, speed = 1) {
  const tts = await getKokoro();
  const audio = await tts.generate(text, { voice, speed });
  return { samples: audio.audio as Float32Array, sampleRate: audio.sampling_rate as number };
}

/** 16-bit PCM mono WAV — universally decodable by browsers (decodeAudioData / <audio>). */
export function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + n * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true); // PCM chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  str(36, "data");
  v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), true);
  }
  return buf;
}
