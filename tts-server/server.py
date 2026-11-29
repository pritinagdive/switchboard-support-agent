"""
Switchboard TTS service — Kokoro-82M on a GPU.

POST /tts     {"text": str, "voice": str, "speed": float} -> audio/wav (16-bit, 24 kHz mono)
GET  /health  -> {"ready", "device", "warm_ms"}   (also warms the model)

Auth: `Authorization: Bearer $TTS_SECRET` when TTS_SECRET is set (always set it in
production; only the Switchboard web app should be able to call this).
"""
import hmac
import io
import os
import threading
import time

import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse, Response
from kokoro import KModel, KPipeline
from pydantic import BaseModel, Field

SAMPLE_RATE = 24_000
VOICES = {"af_heart", "af_bella", "af_nicole", "bf_emma", "am_michael", "am_fenrir"}
SECRET = os.environ.get("TTS_SECRET", "")
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"

app = FastAPI(title="switchboard-tts", docs_url=None, redoc_url=None)

_lock = threading.Lock()
_model: KModel | None = None
_pipes: dict[str, KPipeline] = {}


def pipeline(voice: str) -> KPipeline:
    """One shared model on the GPU; one G2P pipeline per accent (US 'a', UK 'b')."""
    global _model
    lang = "b" if voice.startswith("b") else "a"
    with _lock:
        if _model is None:
            _model = KModel(repo_id="hexgrad/Kokoro-82M").to(DEVICE).eval()
        if lang not in _pipes:
            _pipes[lang] = KPipeline(lang_code=lang, repo_id="hexgrad/Kokoro-82M", model=_model)
        return _pipes[lang]


def synthesize(text: str, voice: str, speed: float) -> np.ndarray:
    pipe = pipeline(voice)
    parts = []
    with torch.inference_mode():
        for result in pipe(text, voice=voice, speed=speed):
            audio = result.audio
            if audio is not None:
                parts.append(audio.detach().cpu().numpy() if hasattr(audio, "detach") else np.asarray(audio))
    return np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32)


def check_auth(authorization: str | None):
    if not SECRET:
        return
    token = (authorization or "").removeprefix("Bearer ").strip()
    if not hmac.compare_digest(token, SECRET):
        raise HTTPException(status_code=401, detail="unauthorized")


class TTSRequest(BaseModel):
    text: str = Field(min_length=1, max_length=600)
    voice: str = "af_heart"
    speed: float = Field(default=1.0, ge=0.7, le=1.3)


@app.post("/tts")
def tts(req: TTSRequest, authorization: str | None = Header(default=None)):
    check_auth(authorization)
    voice = req.voice if req.voice in VOICES else "af_heart"
    t0 = time.perf_counter()
    audio = synthesize(req.text.strip(), voice, req.speed)
    buf = io.BytesIO()
    sf.write(buf, audio, SAMPLE_RATE, format="WAV", subtype="PCM_16")
    return Response(
        content=buf.getvalue(),
        media_type="audio/wav",
        headers={
            "x-tts-ms": str(round((time.perf_counter() - t0) * 1000)),
            "x-audio-ms": str(round(len(audio) / SAMPLE_RATE * 1000)),
            "x-tts-voice": voice,
            "x-tts-device": DEVICE,
            "cache-control": "no-store",
        },
    )


@app.get("/health")
def health(authorization: str | None = Header(default=None)):
    check_auth(authorization)
    t0 = time.perf_counter()
    synthesize("Hi.", "af_heart", 1.0)
    return JSONResponse({"ready": True, "device": DEVICE, "warm_ms": round((time.perf_counter() - t0) * 1000)})
