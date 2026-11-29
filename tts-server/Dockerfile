# Generic GPU image (RunPod, Lambda, any CUDA host):
#   docker build -t switchboard-tts tts-server && docker run --gpus all -e TTS_SECRET=... -p 8000:8000 switchboard-tts
FROM pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime
RUN apt-get update && apt-get install -y --no-install-recommends espeak-ng && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY server.py .
# bake weights + voices so containers start without downloading
RUN python -c "from kokoro import KModel, KPipeline; m=KModel(repo_id='hexgrad/Kokoro-82M'); [list(KPipeline(lang_code=l, repo_id='hexgrad/Kokoro-82M', model=m)('Ready.', voice=v)) for l,v in [('a','af_heart'),('a','af_bella'),('a','af_nicole'),('b','bf_emma'),('a','am_michael'),('a','am_fenrir')]]"
EXPOSE 8000
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8000"]
