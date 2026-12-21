FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl bzip2 libsndfile1 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY scripts ./scripts
RUN mkdir -p models && ./scripts/download_models.sh
COPY backend ./backend
COPY frontend ./frontend
ENV HOST=0.0.0.0 PORT=8000 DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8000
RUN useradd -m app && mkdir -p /data && chown app /data
USER app
CMD ["sh", "-c", "python -m uvicorn backend.app.main:app --host $HOST --port $PORT"]
