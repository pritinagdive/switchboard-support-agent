"""
Deploy the TTS service on Modal (GPU, scales to zero when idle):

    modal secret create switchboard-tts TTS_SECRET=<long random string>
    modal deploy tts-server/modal_app.py                       # GPU (T4) — needs a payment method on Modal
    TTS_GPU=none modal deploy tts-server/modal_app.py          # 4 dedicated CPU cores instead

Modal prints the URL; set it as TTS_URL (and the same TTS_SECRET) on the web app.
"""
import os
import pathlib

import modal

HERE = pathlib.Path(__file__).parent
GPU = os.environ.get("TTS_GPU", "T4")  # "T4", "L4", ... or "none" for CPU-only
HARDWARE = {"cpu": 4.0, "memory": 4096} if GPU.lower() == "none" else {"gpu": GPU}
VOICES = ["af_heart", "af_bella", "af_nicole", "bf_emma", "am_michael", "am_fenrir"]

# Bake model weights, voices and the spaCy/G2P assets into the image so a cold
# start never downloads anything.
WARM = (
    "from kokoro import KModel, KPipeline; "
    "m = KModel(repo_id='hexgrad/Kokoro-82M'); "
    "a = KPipeline(lang_code='a', repo_id='hexgrad/Kokoro-82M', model=m); "
    "b = KPipeline(lang_code='b', repo_id='hexgrad/Kokoro-82M', model=m); "
    + "; ".join(f"list(({'b' if v.startswith('b') else 'a'})('Ready.', voice='{v}'))" for v in VOICES)
)

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("espeak-ng")
    .pip_install_from_requirements(str(HERE / "requirements.txt"))
    .run_commands(f'python -c "{WARM}"')
    .add_local_file(str(HERE / "server.py"), "/root/server.py")
)

app = modal.App("switchboard-tts")


@app.function(
    image=image,
    **HARDWARE,  # Kokoro-82M is tiny: a T4 synthesises a sentence in well under 0.3 s
    secrets=[modal.Secret.from_name("switchboard-tts")],
    scaledown_window=300,  # stay warm 5 min after the last request, then scale to zero
    timeout=60,
)
@modal.concurrent(max_inputs=8)
@modal.asgi_app()
def web():
    import sys

    sys.path.insert(0, "/root")
    from server import app as fastapi_app

    return fastapi_app
