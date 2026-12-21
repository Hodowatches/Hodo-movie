"""Background job manager.

* bounded concurrency (MAX_CONCURRENT_JOBS worker threads)
* one active job per project (avoids two jobs writing the same files)
* cooperative pause / resume / cancel (checked between work units; running
  FFmpeg processes are terminated on cancel/pause)
* job state persisted to data/jobs/*.json; after a restart, jobs that were
  running are marked "interrupted" and re-queued (pipelines skip work that
  is already cached on disk, so completed segments are not reprocessed)
"""
from __future__ import annotations

import queue
import subprocess
import threading
import time
import traceback
from dataclasses import dataclass
from typing import Callable

from .config import settings
from .util import PermanentError, log, new_id, read_json, write_json

ACTIVE = ("queued", "running")


class JobPaused(Exception):
    pass


class JobCancelled(Exception):
    pass


@dataclass
class Step:
    name: str
    fn: Callable[["JobContext", dict], None]
    weight: float = 1.0


PIPELINES: dict[str, list[Step]] = {}


def register(name: str, steps: list[Step]) -> None:
    PIPELINES[name] = steps


class JobContext:
    def __init__(self, manager: "JobManager", job: dict):
        self.m = manager
        self.job = job
        self.project_id: str = job["project_id"]
        self.params: dict = job.get("params") or {}
        self._proc: subprocess.Popen | None = None
        self._step_lo = 0.0
        self._step_hi = 1.0

    # control
    def should_stop(self) -> bool:
        return self.job["_flag"] in ("pause", "cancel")

    def check(self) -> None:
        flag = self.job["_flag"]
        if flag == "cancel":
            raise JobCancelled()
        if flag == "pause":
            raise JobPaused()

    # reporting
    def progress(self, frac: float, message: str = "") -> None:
        frac = max(0.0, min(1.0, frac))
        self.job["progress"] = round(self._step_lo + (self._step_hi - self._step_lo) * frac, 4)
        self.job["step_progress"] = round(frac, 4)
        if message:
            self.job["message"] = message
        self.m._persist(self.job, throttle=True)

    def log(self, message: str) -> None:
        log.info("[%s] %s", self.job["id"], message)
        logs = self.job.setdefault("log", [])
        logs.append({"t": time.time(), "msg": message})
        del logs[:-200]
        self.job["message"] = message
        self.m._persist(self.job, throttle=True)

    def warn(self, message: str) -> None:
        self.job.setdefault("warnings", []).append(message)
        self.log("WARNING: " + message)

    # subprocess
    def run(self, cmd: list[str], timeout: float | None = None, on_line: Callable[[str], None] | None = None) -> str:
        """Run a command; terminated if the job is paused/cancelled. Returns stderr tail."""
        self.check()
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, errors="replace")
        self._proc = proc
        tail: list[str] = []
        start = time.time()
        try:
            assert proc.stderr is not None
            for line in proc.stderr:
                tail.append(line)
                del tail[:-60]
                if on_line:
                    on_line(line)
                if self.should_stop():
                    proc.terminate()
                if timeout and time.time() - start > timeout:
                    proc.kill()
            rc = proc.wait()
        finally:
            self._proc = None
        self.check()
        if rc != 0:
            raise PermanentError(f"{cmd[0]} failed (exit {rc}): {''.join(tail[-12:])}")
        return "".join(tail)


class JobManager:
    def __init__(self) -> None:
        self.jobs: dict[str, dict] = {}
        self.q: "queue.Queue[str]" = queue.Queue()
        self.lock = threading.Lock()
        self._last_persist: dict[str, float] = {}
        self.threads: list[threading.Thread] = []
        self.started = False

    @property
    def dir(self):
        d = settings.data_dir / "jobs"
        d.mkdir(parents=True, exist_ok=True)
        return d

    # persistence
    def _persist(self, job: dict, throttle: bool = False) -> None:
        job["updated"] = time.time()
        now = time.time()
        if throttle and now - self._last_persist.get(job["id"], 0) < 1.0:
            return
        self._last_persist[job["id"]] = now
        write_json(self.dir / f"{job['id']}.json", {k: v for k, v in job.items() if not k.startswith("_")})

    def start(self, workers: int | None = None, auto_resume: bool = True) -> None:
        if self.started:
            return
        self.started = True
        n = workers or max(1, settings.get_int("MAX_CONCURRENT_JOBS", 2))
        # recovery after interruption
        for f in sorted(self.dir.glob("*.json")):
            j = read_json(f)
            if not j:
                continue
            j["_flag"] = ""
            if j.get("status") in ACTIVE:
                j["status"] = "interrupted"
                j["message"] = "Server restarted while this job was running"
                self.jobs[j["id"]] = j
                self._persist(j)
                if auto_resume:
                    self.resume(j["id"])
            else:
                self.jobs[j["id"]] = j
        for i in range(n):
            t = threading.Thread(target=self._worker, name=f"job-worker-{i}", daemon=True)
            t.start()
            self.threads.append(t)

    def submit(self, project_id: str, pipeline: str, params: dict | None = None) -> dict:
        if pipeline not in PIPELINES:
            raise ValueError(f"unknown pipeline {pipeline}")
        with self.lock:
            for j in self.jobs.values():
                if j["project_id"] == project_id and j["status"] in ACTIVE + ("paused",):
                    raise RuntimeError("This project already has an active or paused job. Resume or cancel it first.")
            job = {
                "id": new_id("j"),
                "project_id": project_id,
                "pipeline": pipeline,
                "params": params or {},
                "status": "queued",
                "progress": 0.0,
                "step": "",
                "message": "Queued",
                "error": "",
                "warnings": [],
                "log": [],
                "created": time.time(),
                "_flag": "",
            }
            self.jobs[job["id"]] = job
            self._persist(job)
        self.q.put(job["id"])
        return self.public(job)

    def public(self, job: dict) -> dict:
        return {k: v for k, v in job.items() if not k.startswith("_")}

    def get(self, jid: str) -> dict:
        return self.jobs[jid]

    def list(self, project_id: str | None = None) -> list[dict]:
        js = [self.public(j) for j in self.jobs.values() if not project_id or j["project_id"] == project_id]
        return sorted(js, key=lambda j: j["created"], reverse=True)

    def pause(self, jid: str) -> dict:
        j = self.jobs[jid]
        if j["status"] == "queued":
            j["status"] = "paused"
            self._persist(j)
        elif j["status"] == "running":
            j["_flag"] = "pause"
        return self.public(j)

    def resume(self, jid: str) -> dict:
        j = self.jobs[jid]
        if j["status"] in ("paused", "interrupted", "failed"):
            j["status"] = "queued"
            j["_flag"] = ""
            j["error"] = ""
            j["message"] = "Queued (resume)"
            self._persist(j)
            self.q.put(jid)
        return self.public(j)

    def cancel(self, jid: str) -> dict:
        j = self.jobs[jid]
        if j["status"] == "running":
            j["_flag"] = "cancel"
        elif j["status"] in ("queued", "paused", "interrupted", "failed"):
            j["status"] = "cancelled"
            self._persist(j)
        return self.public(j)

    def wait(self, jid: str, timeout: float = 600) -> dict:
        end = time.time() + timeout
        while time.time() < end:
            if self.jobs[jid]["status"] not in ACTIVE:
                return self.public(self.jobs[jid])
            time.sleep(0.1)
        raise TimeoutError(jid)

    def _worker(self) -> None:
        while True:
            jid = self.q.get()
            j = self.jobs.get(jid)
            if not j or j["status"] != "queued":
                continue
            # one running job per project: requeue later if busy
            with self.lock:
                busy = any(
                    o["id"] != jid and o["project_id"] == j["project_id"] and o["status"] == "running"
                    for o in self.jobs.values()
                )
                if not busy:
                    j["status"] = "running"
            if busy:
                time.sleep(0.5)
                self.q.put(jid)
                continue
            self._run(j)

    def _run(self, job: dict) -> None:
        ctx = JobContext(self, job)
        steps = PIPELINES[job["pipeline"]]
        total = sum(s.weight for s in steps) or 1
        job["_flag"] = ""
        job["started"] = time.time()
        self._persist(job)
        acc = 0.0
        try:
            for s in steps:
                ctx._step_lo = acc / total
                ctx._step_hi = (acc + s.weight) / total
                job["step"] = s.name
                ctx.progress(0, f"{s.name}…")
                ctx.check()
                s.fn(ctx, job.get("params") or {})
                acc += s.weight
                ctx.progress(1)
            job["status"] = "done"
            job["progress"] = 1.0
            job["message"] = "Completed" + (f" with {len(job['warnings'])} warning(s)" if job.get("warnings") else "")
        except JobPaused:
            job["status"] = "paused"
            job["message"] = f"Paused during {job['step']}"
        except JobCancelled:
            job["status"] = "cancelled"
            job["message"] = "Cancelled"
        except Exception as e:  # noqa: BLE001
            job["status"] = "failed"
            job["error"] = f"{type(e).__name__}: {e}"
            job["message"] = f"Failed in {job['step']}: {e}"
            log.error("job %s failed\n%s", job["id"], traceback.format_exc())
        finally:
            job["_flag"] = ""
            job["finished"] = time.time()
            self._persist(job)


manager = JobManager()
