from __future__ import annotations

import hashlib
import json
import logging
import os
import random
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable, TypeVar

log = logging.getLogger("aimovie")
T = TypeVar("T")


class RetryableError(Exception):
    """Raised for transient failures (HTTP 429/5xx, network errors)."""


class PermanentError(Exception):
    """Raised for failures that retrying will not fix (bad key, bad input)."""


def new_id(prefix: str = "") -> str:
    return prefix + uuid.uuid4().hex[:12]


SAFE_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def check_id(value: str) -> str:
    if not SAFE_ID.match(value or ""):
        raise ValueError("invalid id")
    return value


_file_lock = threading.Lock()


def _file_op(fn: Callable[[], T]) -> T:
    """Windows refuses to replace a file that is being read, and to read one that is being replaced.
    The lock keeps our own threads apart; the retries wait for other programs such as the antivirus."""
    for attempt in range(40):
        try:
            with _file_lock:
                return fn()
        except PermissionError:
            if attempt == 39:
                raise
            time.sleep(0.05)
    raise AssertionError("unreachable")


def write_json(path: Path, data: Any) -> None:
    """Atomic JSON write: write to .part then rename (survives interruption).

    Several threads may save the same file at once, so each write has its own .part file.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{uuid.uuid4().hex[:8]}.part")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    try:
        _file_op(lambda: os.replace(tmp, path))
    except PermissionError:
        tmp.unlink(missing_ok=True)
        raise


def read_json(path: Path, default: Any = None) -> Any:
    try:
        return json.loads(_file_op(lambda: path.read_text(encoding="utf-8")))
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def sha1(*parts: Any) -> str:
    h = hashlib.sha1()
    for p in parts:
        h.update(json.dumps(p, ensure_ascii=False, sort_keys=True).encode("utf-8"))
        h.update(b"\x00")
    return h.hexdigest()[:16]


def retry(
    fn: Callable[[], T],
    *,
    attempts: int = 5,
    base: float = 1.0,
    cap: float = 30.0,
    should_stop: Callable[[], bool] | None = None,
    sleep: Callable[[float], None] = time.sleep,
) -> T:
    """Exponential backoff with full jitter. Only RetryableError is retried."""
    last: Exception | None = None
    for i in range(attempts):
        if should_stop and should_stop():
            raise InterruptedError("stopped")
        try:
            return fn()
        except RetryableError as e:
            last = e
            if i == attempts - 1:
                break
            delay = random.uniform(0, min(cap, base * (2**i)))
            log.warning("retryable error (%s), attempt %d/%d, sleeping %.1fs", e, i + 1, attempts, delay)
            sleep(delay)
    raise PermanentError(f"gave up after {attempts} attempts: {last}")


def fmt_ts(seconds: float, sep: str = ",") -> str:
    if seconds < 0:
        seconds = 0
    ms = int(round(seconds * 1000))
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d}{sep}{ms:03d}"


def parse_ts(value: str) -> float:
    value = value.strip().replace(",", ".")
    parts = value.split(":")
    secs = 0.0
    for p in parts:
        secs = secs * 60 + float(p)
    return secs
