"""Shade's worker on Modal: one function call per job, and nothing running in between.

    modal deploy services/worker/modal_app.py

The API starts ``run_job``. The work is done by ``python -m shade_worker --job-id``,
the same command that runs anywhere else. Settings come from the Modal Secret
``shade-worker``. See docs/DEPLOY_MODAL_RAILWAY.md.
"""

from __future__ import annotations

import logging
import os
import re
import subprocess
import sys
import time
from pathlib import Path

import modal

HERE = Path(__file__).resolve().parent

SECRET_NAME = "shade-worker"
REQUIRED_SETTINGS = (
    "API_PUBLIC_URL", "WORKER_SHARED_TOKEN",
    "S3_ENDPOINT", "S3_BUCKET", "S3_REGION", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY",
)

MAX_RECOVERY_DELAY_SECONDS = 900
#: After a crash: long enough for the job's lease (WORKER_LEASE_SECONDS, 60) to run out.
CRASH_RECOVERY_SECONDS = 90
#: The first request to a sleeping API can fail while it starts, so try for a while.
TICK_ATTEMPTS = 5
TICK_TIMEOUT_SECONDS = 60.0
TICK_BUDGET_SECONDS = 360
#: How long the worker gets to hand its job back when Modal stops the container.
STOP_GRACE_SECONDS = 20.0

logger = logging.getLogger("shade_modal")

app = modal.App("shade-worker")
# A missing setting fails the deployment, and is checked again on every call.
secret = modal.Secret.from_name(SECRET_NAME, required_keys=list(REQUIRED_SETTINGS))

# The steps of services/worker/Dockerfile.
image = (
    modal.Image.debian_slim(python_version="3.12")
    .env({"NODE_ENV": "production", "STORAGE_DRIVER": "s3", "PYTHONUNBUFFERED": "1"})
    .pip_install_from_requirements(str(HERE / "requirements.txt"))
    .add_local_dir(HERE / "shade_worker", "/root/shade_worker", copy=True, ignore=["**/__pycache__"])
    # Starts the program and loads the OCR models, so a problem fails the build and not a job.
    .run_commands(
        "cd /root && python -m shade_worker --version"
        " && python -c 'from shade_worker.engine.ocr import _engine; _engine()'"
    )
)


def require_settings() -> None:
    missing = [name for name in REQUIRED_SETTINGS if not os.environ.get(name)]
    if missing:
        raise RuntimeError(f"The Modal Secret {SECRET_NAME!r} does not set: {', '.join(missing)}")


def run_worker(job_id: str) -> int:
    """Run the one-shot worker to its end and return its exit status.

    A process of its own, because the worker ends its process to stop a job that
    hangs in native code. Doing that here would look like a container crash, which
    Modal answers by running the same input again, for ever.
    """
    worker = subprocess.Popen([sys.executable, "-m", "shade_worker", "--job-id", job_id], cwd=HERE)
    try:
        return worker.wait()
    except BaseException:
        # Modal is stopping this container. SIGTERM makes the worker hand the job back.
        worker.terminate()
        try:
            worker.wait(STOP_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            worker.kill()
            worker.wait()
        raise


def maintenance_tick() -> None:
    """Have the API recover lost jobs, send due ones and delete expired files."""
    from shade_worker.callbacks import CallbackClient

    url = os.environ.get("API_INTERNAL_URL") or os.environ["API_PUBLIC_URL"]
    client = CallbackClient(url, os.environ["WORKER_SHARED_TOKEN"], "modal-maintenance")
    client.maintenance_tick(attempts=TICK_ATTEMPTS, timeout=TICK_TIMEOUT_SECONDS)


def recovery_delay(seconds: int) -> int:
    if isinstance(seconds, bool) or not isinstance(seconds, int) or seconds < 0:
        raise ValueError("seconds must be a whole number, zero or more")
    return min(seconds, MAX_RECOVERY_DELAY_SECONDS)


@app.function(
    image=image, secrets=[secret], cpu=1.0, memory=4096, timeout=20 * 60, retries=0,
    min_containers=0, max_containers=3,
)
def run_job(job_id: str) -> None:
    """Process one job. The database lease, not Modal, decides whether it may run."""
    require_settings()
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", job_id):
        raise ValueError("job_id is not a Shade job id")
    status = run_worker(job_id)
    if status == 0:
        return
    # The worker may have died without reporting. Without this the job would wait
    # for the hourly run before anyone noticed.
    try:
        recover_after.spawn(CRASH_RECOVERY_SECONDS)
    except Exception:
        logger.exception("Could not schedule a recovery; the hourly run will find the job")
    raise RuntimeError(f"The worker for job {job_id} ended with status {status}")


# Modal's smallest size. Sleeping is billed like work, but at this size 15 minutes
# cost about a fifth of a cent.
@app.function(
    image=image, secrets=[secret], cpu=0.125, memory=128, retries=0, min_containers=0,
    timeout=MAX_RECOVERY_DELAY_SECONDS + TICK_BUDGET_SECONDS,
)
def recover_after(seconds: int) -> None:
    """Ask the API for one maintenance run, after a delay."""
    require_settings()
    time.sleep(recovery_delay(seconds))
    maintenance_tick()


@app.function(
    image=image, secrets=[secret], cpu=0.125, memory=128, retries=0, min_containers=0,
    timeout=TICK_BUDGET_SECONDS, schedule=modal.Cron("0 * * * *", timezone="UTC"),
)
def hourly_maintenance() -> None:
    """The safety net for everything prompt recovery missed."""
    require_settings()
    maintenance_tick()
