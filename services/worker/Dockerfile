# Build from the repository root: docker build -f services/worker/Dockerfile .
FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app

COPY services/worker/requirements.txt ./
RUN pip install -r requirements.txt
COPY services/worker/shade_worker shade_worker
# Starts the program and loads the OCR models, so a problem fails the build and not a job.
RUN python -m shade_worker --version && python -c "from shade_worker.engine.ocr import _engine; _engine()"

# The same user id as `node` in the API image: they share /data with STORAGE_DRIVER=local.
RUN useradd --uid 1000 --create-home shade && mkdir -p /data && chown shade:shade /data
USER shade
# No HTTP port. The supervisor restarts crashed consumers and drains on SIGTERM.
ENTRYPOINT ["python", "-m", "shade_worker"]
