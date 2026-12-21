"""Persistent project, series (glossary) storage on the local filesystem.

Layout::

    data/
      projects/<pid>/project.json      project metadata, segments, recap, settings
      projects/<pid>/source.<ext>      uploaded movie (private, never listed publicly)
      projects/<pid>/work/...          intermediate outputs (audio, tts, clips)
      projects/<pid>/exports/...       final files
      series/<sid>.json                reusable character memory + glossary
      jobs/<jid>.json                  job state (for recovery after restart)
"""
from __future__ import annotations

import shutil
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from .config import settings
from .util import check_id, new_id, read_json, write_json

_locks: dict[str, threading.RLock] = {}
_locks_guard = threading.Lock()


def _lock_for(key: str) -> threading.RLock:
    with _locks_guard:
        if key not in _locks:
            _locks[key] = threading.RLock()
        return _locks[key]


DEFAULT_PROJECT_SETTINGS: dict[str, Any] = {
    "source_lang": "auto",  # auto | zh | en | ja | ko | vi | th | yue
    "asr_engine": "",  # "" = server default (sensevoice/whisper/groq)
    "diarize": True,
    "tts_provider": "",  # "" = server default (edge/azure)
    "default_male_voice": "km-KH-PisethNeural",
    "default_female_voice": "km-KH-SreymomNeural",
    "narrator_voice": "km-KH-PisethNeural",
    "tts_rate": 0,  # percent, -50..+50
    "tts_volume": 0,  # percent, -50..+50
    "tts_pitch": 0,  # Hz, -50..+50
    "max_atempo": 1.6,
    "bg_volume": 0.35,  # original audio level under dubbing (0..1) when voices are NOT removed
    "separation": "spleeter",  # off | spleeter | uvr — remove original voices, keep music/effects
    "music_volume": 0.9,  # level of the separated music/effects bed
    "ducking": True,
    "duck_amount": 0.18,  # recap / narrator ducking level
    "layout": "16:9",  # 16:9 | 9:16 | 1:1 | source
    "resolution": 1080,  # 720 | 1080 (short side for 9:16/1:1, height for 16:9)
    "fit": "blur",  # blur | crop | pad
    "subtitles": {
        "enabled": True,
        "font_size": 46,
        "color": "#FFFFFF",
        "outline_color": "#000000",
        "outline": 3,
        "position": "bottom",  # bottom | top | middle
        "margin_v": 60,
        "box": False,
    },
    "watermark": {"file": "", "position": "top-right", "opacity": 0.8, "scale": 0.12},
    "intro": "",
    "outro": "",
    "narration_style": "drama",
    "recap_target_minutes": 3,
    "scene_threshold": 0.3,
}


def projects_dir() -> Path:
    p = settings.data_dir / "projects"
    p.mkdir(parents=True, exist_ok=True)
    return p


def series_dir() -> Path:
    p = settings.data_dir / "series"
    p.mkdir(parents=True, exist_ok=True)
    return p


def project_dir(pid: str) -> Path:
    return projects_dir() / check_id(pid)


def work_dir(pid: str, *sub: str) -> Path:
    p = project_dir(pid) / "work"
    for s in sub:
        p = p / s
    p.mkdir(parents=True, exist_ok=True)
    return p


def exports_dir(pid: str) -> Path:
    p = project_dir(pid) / "exports"
    p.mkdir(parents=True, exist_ok=True)
    return p


def _deep_merge(base: dict, extra: dict) -> dict:
    out = dict(base)
    for k, v in (extra or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


# ---------------------------------------------------------------- projects
def create_project(name: str, mode: str, series_id: str | None = None, settings_: dict | None = None) -> dict:
    if mode not in ("dub", "recap"):
        raise ValueError("mode must be dub or recap")
    pid = new_id("p")
    now = time.time()
    proj = {
        "id": pid,
        "name": name or "Untitled",
        "mode": mode,
        "series_id": series_id or "",
        "created": now,
        "updated": now,
        "source": None,
        "settings": _deep_merge(DEFAULT_PROJECT_SETTINGS, settings_ or {}),
        "detected_lang": "",
        "segments": [],
        "speakers": {},
        "scenes": [],
        "recap": None,
        "exports": [],
        "stages": {},  # stage name -> {"done": bool, "at": ts, "hash": ...}
    }
    project_dir(pid).mkdir(parents=True, exist_ok=True)
    write_json(project_dir(pid) / "project.json", proj)
    return proj


def get_project(pid: str) -> dict:
    data = read_json(project_dir(pid) / "project.json")
    if data is None:
        raise KeyError(pid)
    data["settings"] = _deep_merge(DEFAULT_PROJECT_SETTINGS, data.get("settings") or {})
    return data


def save_project(proj: dict) -> dict:
    proj["updated"] = time.time()
    write_json(project_dir(proj["id"]) / "project.json", proj)
    return proj


@contextmanager
def edit_project(pid: str) -> Iterator[dict]:
    """Read-modify-write a project under a per-project lock."""
    with _lock_for("p:" + pid):
        proj = get_project(pid)
        yield proj
        save_project(proj)


def list_projects() -> list[dict]:
    out = []
    for d in sorted(projects_dir().iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
        data = read_json(d / "project.json")
        if not data:
            continue
        out.append(
            {
                "id": data["id"],
                "name": data["name"],
                "mode": data["mode"],
                "series_id": data.get("series_id", ""),
                "updated": data.get("updated"),
                "source": data.get("source"),
                "segments": len(data.get("segments") or []),
                "stages": data.get("stages", {}),
            }
        )
    return out


def delete_project(pid: str) -> None:
    shutil.rmtree(project_dir(pid), ignore_errors=True)


def mark_stage(proj: dict, stage: str, done: bool = True, **extra: Any) -> None:
    proj.setdefault("stages", {})[stage] = {"done": done, "at": time.time(), **extra}


def invalidate_stages(proj: dict, *stages: str) -> None:
    for s in stages:
        proj.setdefault("stages", {}).pop(s, None)


# ---------------------------------------------------------------- series / glossary
def create_series(name: str) -> dict:
    sid = new_id("s")
    data = {"id": sid, "name": name or "Series", "characters": [], "glossary": [], "plot_summary": "", "created": time.time()}
    write_json(series_dir() / f"{sid}.json", data)
    return data


def get_series(sid: str) -> dict:
    data = read_json(series_dir() / f"{check_id(sid)}.json")
    if data is None:
        raise KeyError(sid)
    data.setdefault("characters", [])
    data.setdefault("glossary", [])
    data.setdefault("plot_summary", "")
    return data


def save_series(data: dict) -> dict:
    data["updated"] = time.time()
    for c in data.get("characters", []):
        c.setdefault("id", new_id("c"))
    write_json(series_dir() / f"{check_id(data['id'])}.json", data)
    return data


@contextmanager
def edit_series(sid: str) -> Iterator[dict]:
    with _lock_for("s:" + sid):
        data = get_series(sid)
        yield data
        save_series(data)


def list_series() -> list[dict]:
    out = []
    for f in sorted(series_dir().glob("*.json")):
        d = read_json(f)
        if d:
            out.append({"id": d["id"], "name": d["name"], "characters": len(d.get("characters", []))})
    return out


def delete_series(sid: str) -> None:
    (series_dir() / f"{check_id(sid)}.json").unlink(missing_ok=True)
