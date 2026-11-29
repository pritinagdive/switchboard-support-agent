import { z } from "zod";
import { encodeWav, isVoice, synthesize, VOICES } from "@/lib/server/tts/kokoro";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

// One request = one sentence/clause. The client fires these as the reply streams
// and plays the returned audio in order; separate requests can run on separate
// instances, so long replies synthesise in parallel.
const Body = z.object({
  text: z.string().trim().min(1).max(600),
  voice: z.string().default("af_heart"),
  speed: z.number().min(0.7).max(1.3).default(1),
});

const buckets = new Map<string, { tokens: number; at: number }>();
function allow(ip: string, perMinute = 150) {
  const now = Date.now();
  const b = buckets.get(ip) ?? { tokens: perMinute, at: now };
  b.tokens = Math.min(perMinute, b.tokens + ((now - b.at) / 60_000) * perMinute);
  b.at = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  buckets.set(ip, b);
  if (buckets.size > 5000) buckets.clear();
  return true;
}

export async function POST(req: Request) {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  if (!allow(ip)) return Response.json({ error: "rate limited" }, { status: 429, headers: { "retry-after": "5" } });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "invalid request" }, { status: 400 });
  const { text, speed } = parsed.data;
  const voice = isVoice(parsed.data.voice) ? parsed.data.voice : "af_heart";
  const t0 = performance.now();
  try {
    const { samples, sampleRate } = await synthesize(text, voice, speed);
    const wav = encodeWav(samples, sampleRate);
    return new Response(wav, {
      headers: {
        "content-type": "audio/wav",
        "cache-control": "no-store",
        "x-tts-ms": String(Math.round(performance.now() - t0)),
        "x-audio-ms": String(Math.round((samples.length / sampleRate) * 1000)),
        "x-tts-voice": voice,
      },
    });
  } catch (e) {
    console.error("[tts] synthesis failed:", (e as Error).message);
    return Response.json({ error: "tts unavailable" }, { status: 503 });
  }
}

/** Voice list + warm-up: the client calls this when voice mode opens so the first sentence isn't a cold start. */
export async function GET() {
  const t0 = performance.now();
  let ready = true;
  try {
    await synthesize("Hi.", "af_heart");
  } catch {
    ready = false;
  }
  return Response.json({ ready, warmMs: Math.round(performance.now() - t0), voices: VOICES });
}
