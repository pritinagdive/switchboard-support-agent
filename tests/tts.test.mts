// Server-side TTS (Kokoro on our server). Uses the local model files; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeWav, synthesize, isVoice } from "../lib/server/tts/kokoro";
import { POST } from "../app/api/tts/route";

test("WAV encoder writes a valid 16-bit mono header", () => {
  const wav = new DataView(encodeWav(new Float32Array([0, 0.5, -0.5, 1]), 24000));
  const tag = (o: number) => String.fromCharCode(...[0, 1, 2, 3].map((i) => wav.getUint8(o + i)));
  assert.equal(tag(0), "RIFF");
  assert.equal(tag(8), "WAVE");
  assert.equal(wav.getUint16(22, true), 1); // mono
  assert.equal(wav.getUint32(24, true), 24000);
  assert.equal(wav.getUint16(34, true), 16);
  assert.equal(wav.getUint32(40, true), 8); // 4 samples × 2 bytes
  assert.equal(wav.getInt16(46, true), Math.round(0.5 * 0x7fff));
});

test("Kokoro on the server produces real (non-silent) speech", async () => {
  const { samples, sampleRate } = await synthesize("Your refund is on its way.", "af_heart");
  const seconds = samples.length / sampleRate;
  let sq = 0;
  for (const x of samples) sq += x * x;
  const rms = Math.sqrt(sq / samples.length);
  assert.equal(sampleRate, 24000);
  assert.ok(seconds > 1 && seconds < 5, `duration ${seconds}`);
  assert.ok(rms > 0.02, `rms ${rms} — audio is silent`);
});

test("TTS route returns audio/wav, validates input and voices", async () => {
  const ok = await POST(new Request("http://x/api/tts", { method: "POST", body: JSON.stringify({ text: "Hello there.", voice: "am_michael" }) }));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "audio/wav");
  assert.equal(ok.headers.get("x-tts-voice"), "am_michael");
  assert.ok((await ok.arrayBuffer()).byteLength > 20_000);

  const unknownVoice = await POST(new Request("http://x/api/tts", { method: "POST", body: JSON.stringify({ text: "Hi.", voice: "../../etc/passwd" }) }));
  assert.equal(unknownVoice.headers.get("x-tts-voice"), "af_heart", "unknown voices fall back to the default");

  const empty = await POST(new Request("http://x/api/tts", { method: "POST", body: JSON.stringify({ text: "" }) }));
  assert.equal(empty.status, 400);
  assert.equal(isVoice("af_heart"), true);
});
