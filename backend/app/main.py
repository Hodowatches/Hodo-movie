"""AI Movie Studio Khmer — FastAPI application."""
from __future__ import annotations

import hmac
import json
import logging
import os
import subprocess
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from . import pipelines, storage
from . import recap as recap_mod
from . import separation
from .asr import engine as asr
from .config import settings
from .jobs import PIPELINES, manager
from .translate import gemini, khmer, translator
from .tts import engine as tts
from .util import PermanentError, check_id, sha1
from .video import media, subtitles

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s: %(message)s")

VIDEO_EXT = {".mp4", ".mkv", ".mov", ".avi", ".webm", ".m4v", ".ts", ".flv", ".wmv"}
ASSET_EXT = {".png", ".jpg", ".jpeg", ".webp", ".mp4", ".mov", ".mkv", ".webm"}
MAX_UPLOAD = int(os.environ.get("MAX_UPLOAD_GB", "20")) * 1024**3


@asynccontextmanager
async def lifespan(app: FastAPI):
    if os.environ.get("AIMOVIE_NO_WORKERS") != "1":
        manager.start()
    yield


app = FastAPI(title="AI Movie Studio Khmer", version="1.2.0", lifespan=lifespan)


@app.middleware("http")
async def auth(request: Request, call_next):
    token = settings.app_token
    path = request.url.path
    if token and path.startswith("/api") and path not in ("/api/login", "/api/health"):
        given = request.headers.get("x-app-token") or request.cookies.get("aim_token") or request.query_params.get("token") or ""
        if not hmac.compare_digest(given, token):
            return JSONResponse({"detail": "unauthorized"}, status_code=401)
    resp = await call_next(request)
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["Referrer-Policy"] = "no-referrer"
    return resp


@app.exception_handler(PermanentError)
async def perm_err(_req, exc: PermanentError):
    return JSONResponse({"detail": str(exc)}, status_code=400)


@app.exception_handler(KeyError)
async def not_found(_req, exc: KeyError):
    return JSONResponse({"detail": f"not found: {exc}"}, status_code=404)


@app.exception_handler(ValueError)
async def bad_value(_req, exc: ValueError):
    return JSONResponse({"detail": str(exc)}, status_code=400)


# ------------------------------------------------------------------ system
@app.get("/api/health")
def health():
    return {"ok": True, "app": "ai-movie-studio-khmer", "version": app.version}


@app.post("/api/login")
def login(token: str = Body(..., embed=True)):
    if settings.app_token and not hmac.compare_digest(token, settings.app_token):
        raise HTTPException(401, "wrong token")
    r = JSONResponse({"ok": True})
    r.set_cookie("aim_token", token, httponly=True, samesite="strict")
    return r


@app.get("/api/system")
def system():
    try:
        ver = subprocess.run([settings.ffmpeg, "-version"], capture_output=True, text=True).stdout.split("\n")[0]
    except FileNotFoundError:
        ver = ""
    return {
        "ffmpeg": ver,
        "encoder": media.video_encoder()[0] if ver else "",
        "models": {**asr.model_status(), "separation": separation.available()},
        "tts_providers": tts.providers(),
        "voices": tts.VOICES,
        "pipelines": sorted(PIPELINES),
        "settings": settings.public_view(),
        "styles": list(recap_mod.STYLES),
        "auth": bool(settings.app_token),
        "costs": {
            "gemini": "Paid per token after the free tier (Google AI Studio pricing). Used for translation, glossary suggestions and recap scripts (images + text).",
            "groq": "Groq Whisper is billed per audio hour after the free tier.",
            "azure": "Azure Speech neural TTS is billed per million characters after the free tier.",
            "edge": "Edge-TTS is free but uses an unofficial Microsoft endpoint that can change or rate-limit without notice.",
        },
    }


@app.get("/api/settings")
def get_settings():
    return settings.public_view()


@app.put("/api/settings")
def put_settings(values: dict[str, str] = Body(...)):
    settings.update(values)
    return settings.public_view()


@app.get("/api/gemini/models")
def gemini_models():
    return {"models": gemini.list_models()}


# ------------------------------------------------------------------ series / glossary
@app.get("/api/series")
def series_list():
    return storage.list_series()


@app.post("/api/series")
def series_create(name: str = Body(..., embed=True)):
    return storage.create_series(name)


@app.get("/api/series/{sid}")
def series_get(sid: str):
    return storage.get_series(sid)


@app.put("/api/series/{sid}")
def series_put(sid: str, data: dict = Body(...)):
    with storage.edit_series(sid) as s:
        for k in ("name", "characters", "glossary", "plot_summary"):
            if k in data:
                s[k] = data[k]
    return storage.get_series(sid)


@app.delete("/api/series/{sid}")
def series_delete(sid: str):
    storage.delete_series(sid)
    return {"ok": True}


# ------------------------------------------------------------------ projects
@app.get("/api/projects")
def projects():
    return storage.list_projects()


@app.post("/api/projects")
def project_create(data: dict = Body(...)):
    return storage.create_project(data.get("name", ""), data.get("mode", "dub"), data.get("series_id"), data.get("settings"))


@app.get("/api/projects/{pid}")
def project_get(pid: str):
    return storage.get_project(pid)


@app.patch("/api/projects/{pid}")
def project_patch(pid: str, data: dict = Body(...)):
    with storage.edit_project(pid) as p:
        if "name" in data:
            p["name"] = str(data["name"])[:200]
        if "series_id" in data:
            if data["series_id"]:
                storage.get_series(data["series_id"])
            p["series_id"] = data["series_id"] or ""
        if "settings" in data and isinstance(data["settings"], dict):
            p["settings"] = storage._deep_merge(p["settings"], data["settings"])
    return storage.get_project(pid)


@app.delete("/api/projects/{pid}")
def project_delete(pid: str):
    for j in manager.list(pid):
        if j["status"] in ("running", "queued"):
            raise HTTPException(409, "Cancel the running job first")
    storage.delete_project(pid)
    return {"ok": True}


# chunked, resumable upload: PUT raw bytes with X-Upload-Offset / X-Upload-Total / X-File-Name
@app.get("/api/projects/{pid}/upload")
def upload_status(pid: str):
    storage.get_project(pid)
    part = storage.project_dir(pid) / "upload.part"
    return {"received": part.stat().st_size if part.exists() else 0}


@app.put("/api/projects/{pid}/upload")
async def upload_chunk(pid: str, request: Request):
    storage.get_project(pid)
    offset = int(request.headers.get("x-upload-offset", "0"))
    total = int(request.headers.get("x-upload-total", "0"))
    name = Path(request.headers.get("x-file-name", "video.mp4")).name
    ext = Path(name).suffix.lower()
    if ext not in VIDEO_EXT:
        raise HTTPException(400, f"Unsupported video type {ext}")
    if total <= 0 or total > MAX_UPLOAD:
        raise HTTPException(400, "Invalid or too large upload")
    part = storage.project_dir(pid) / "upload.part"
    have = part.stat().st_size if part.exists() else 0
    if offset != have:
        return JSONResponse({"received": have, "detail": "offset mismatch"}, status_code=409)
    with open(part, "ab") as f:
        async for chunk in request.stream():
            f.write(chunk)
            if f.tell() > total:
                raise HTTPException(400, "more data than declared")
    have = part.stat().st_size
    if have < total:
        return {"received": have, "complete": False}
    dst = storage.project_dir(pid) / f"source{ext}"
    for old in storage.project_dir(pid).glob("source.*"):
        old.unlink()
    part.replace(dst)
    try:
        info = media.probe(dst)
    except PermanentError:
        dst.unlink(missing_ok=True)
        raise
    if not info.get("has_video"):
        dst.unlink(missing_ok=True)
        raise HTTPException(400, "The file has no video stream")
    import shutil

    shutil.rmtree(storage.project_dir(pid) / "work", ignore_errors=True)
    with storage.edit_project(pid) as p:
        p["source"] = {"file": dst.name, "name": name, "size": have, **info}
        p["segments"], p["scenes"], p["recap"], p["stages"] = [], [], None, {}
    return {"received": have, "complete": True, "source": storage.get_project(pid)["source"]}


@app.post("/api/projects/{pid}/assets")
async def upload_asset(pid: str, kind: str = Form(...), file: UploadFile = File(...)):
    if kind not in ("logo", "intro", "outro"):
        raise HTTPException(400, "kind must be logo, intro or outro")
    ext = Path(file.filename or "").suffix.lower()
    if ext not in ASSET_EXT:
        raise HTTPException(400, "unsupported file type")
    d = storage.project_dir(pid) / "assets"
    d.mkdir(exist_ok=True)
    name = f"{kind}{ext}"
    with open(d / name, "wb") as f:
        while chunk := await file.read(1 << 20):
            f.write(chunk)
    with storage.edit_project(pid) as p:
        if kind == "logo":
            p["settings"]["watermark"]["file"] = name
        else:
            p["settings"][kind] = name
    return {"file": name}


def _safe_file(base: Path, name: str) -> Path:
    p = (base / Path(name).name).resolve()
    if not str(p).startswith(str(base.resolve())) or not p.is_file():
        raise HTTPException(404, "file not found")
    return p


@app.get("/api/projects/{pid}/media/source")
def media_source(pid: str):
    p = storage.get_project(pid)
    return FileResponse(pipelines.source_path(p))


@app.get("/api/projects/{pid}/media/{kind}/{name}")
def media_file(pid: str, kind: str, name: str):
    check_id(pid)
    bases = {
        "tts": storage.work_dir(pid, "tts"),
        "keyframes": storage.work_dir(pid, "recap", "keyframes"),
        "audio": storage.work_dir(pid, "audio"),
        "exports": storage.exports_dir(pid),
        "assets": storage.project_dir(pid) / "assets",
    }
    if kind not in bases:
        raise HTTPException(404)
    p = _safe_file(bases[kind], name)
    headers = {"Content-Disposition": f'attachment; filename="{p.name}"'} if kind == "exports" else None
    return FileResponse(p, headers=headers)


@app.get("/api/projects/{pid}/waveform")
def waveform(pid: str, kind: str = "bg48k", points: int = 2000):
    """Peak envelope for the timeline (computed once and cached)."""
    import numpy as np
    import soundfile as sf

    if kind not in ("bg48k", "vo", "mix"):
        raise HTTPException(400)
    wav = storage.work_dir(pid, "audio") / f"{kind}.wav"
    if not wav.exists():
        return {"peaks": [], "duration": 0}
    cache = wav.with_suffix(f".peaks{points}.json")
    if cache.exists() and cache.stat().st_mtime >= wav.stat().st_mtime:
        return JSONResponse(content=json.loads(cache.read_text()))
    info = sf.info(str(wav))
    hop = max(1, info.frames // points)
    peaks = []
    with sf.SoundFile(str(wav)) as f:
        for blk in f.blocks(blocksize=hop, dtype="float32", always_2d=True):
            peaks.append(round(float(np.abs(blk).max()), 3))
    data = {"peaks": peaks[:points], "duration": info.frames / info.samplerate}
    cache.write_text(json.dumps(data))
    return data


# ------------------------------------------------------------------ segments / speakers / recap edits
EDITABLE = ("start", "end", "speaker", "text", "km", "voice", "offset", "rate", "volume", "pitch", "tempo_override")


@app.put("/api/projects/{pid}/segments")
def segments_put(pid: str, rows: list[dict] = Body(...), replace: bool = False):
    """Update edited fields by id. With replace=true the list becomes the full segment list (add/delete/split)."""
    series = None
    with storage.edit_project(pid) as p:
        if p.get("series_id"):
            try:
                series = storage.get_series(p["series_id"])
            except KeyError:
                series = None
        allowed = translator._allowed_latin(series)
        byid = {s["id"]: s for s in p["segments"]}
        out = []
        for r in rows:
            sid = r.get("id") or f"s{sha1(r.get('start'), r.get('text'))[:5]}n"
            s = byid.get(sid) or {"id": sid, "start": 0, "end": 0, "speaker": "SPK_0", "text": "", "km": ""}
            for k in EDITABLE:
                if k in r:
                    s[k] = r[k]
            s["start"], s["end"] = float(s["start"]), float(s["end"])
            if s["end"] <= s["start"]:
                raise ValueError(f"{sid}: end must be after start")
            if "km" in r:
                s["km"] = khmer.autofix(r["km"] or "")
                s["km_issues"] = khmer.validate(s["km"], allowed) if s["km"] else []
                s["km_status"] = "edited" if s["km"] and not khmer.blocking(s["km_issues"]) else ("bad" if s["km"] else "")
            out.append(s)
        if replace:
            p["segments"] = sorted(out, key=lambda s: s["start"])
        else:
            for s in out:
                byid[s["id"]] = s
            p["segments"] = sorted(byid.values(), key=lambda s: s["start"])
        storage.invalidate_stages(p, "mix", "render")
    return storage.get_project(pid)["segments"]


@app.post("/api/projects/{pid}/segments/{sid}/tts")
def segment_tts(pid: str, sid: str):
    """Regenerate / preview one dialogue line synchronously."""
    p = storage.get_project(pid)
    seg = next((s for s in p["segments"] if s["id"] == sid), None)
    if not seg or not seg.get("km"):
        raise HTTPException(400, "segment has no Khmer text")
    series = pipelines.series_of(p)
    voice = pipelines.voice_for(seg, p, series)
    r = pipelines._tts_one(p, seg, series, storage.work_dir(pid, "tts"), "km", voice, None)
    r["voice"] = voice
    with storage.edit_project(pid) as pp:
        for s in pp["segments"]:
            if s["id"] == sid:
                s["tts"] = r
                s.pop("tts_error", None)
        storage.invalidate_stages(pp, "mix", "render")
    slot = seg["end"] - seg["start"]
    return {**r, "slot": round(slot, 3), "fits": r["duration"] <= slot * float(p["settings"]["max_atempo"])}


@app.post("/api/tts/preview")
def tts_preview(data: dict = Body(...)):
    text = (data.get("text") or "សួស្តី! នេះគឺជាសំឡេងសាកល្បងសម្រាប់ AI Movie Studio Khmer។").strip()[:500]
    d = settings.data_dir / "previews"
    r = tts.synthesize(text, data.get("voice", "km-KH-PisethNeural"), d, provider=data.get("provider") or "",
                       rate=float(data.get("rate", 0)), volume=float(data.get("volume", 0)), pitch=float(data.get("pitch", 0)))
    return FileResponse(d / r["file"], media_type="audio/wav")


@app.put("/api/projects/{pid}/speakers")
def speakers_put(pid: str, data: dict = Body(...)):
    with storage.edit_project(pid) as p:
        for k, v in data.items():
            cur = p["speakers"].get(k, {})
            cur.update({kk: vv for kk, vv in v.items() if kk in ("gender", "character_id", "voice", "label")})
            if "gender" in v:
                cur["gender_source"] = "user"
            p["speakers"][k] = cur
        storage.invalidate_stages(p, "tts", "mix", "render")
    return storage.get_project(pid)["speakers"]


@app.post("/api/projects/{pid}/import-srt")
async def import_srt(pid: str, target: str = Form("km"), file: UploadFile = File(...)):
    """Import an SRT: target=original creates segments; target=km fills Khmer text by time overlap."""
    text = (await file.read()).decode("utf-8-sig", errors="replace")
    cues = subtitles.parse_srt(text)
    with storage.edit_project(pid) as p:
        if target == "original" or not p["segments"]:
            key = "text" if target == "original" else "km"
            p["segments"] = [{"id": f"s{i + 1:05d}", "start": c["start"], "end": c["end"], "speaker": "SPK_0",
                              "text": c["text"] if key == "text" else "", "km": c["text"] if key == "km" else "",
                              "km_status": "edited" if key == "km" else "", "km_issues": []} for i, c in enumerate(cues)]
            p["speakers"].setdefault("SPK_0", {"gender": "male", "character_id": "", "voice": ""})
            storage.mark_stage(p, "transcribe", engine="srt", count=len(cues))
        else:
            for s in p["segments"]:
                best, ov = None, 0.0
                for c in cues:
                    o = min(s["end"], c["end"]) - max(s["start"], c["start"])
                    if o > ov:
                        best, ov = c, o
                if best:
                    s["km"] = khmer.autofix(best["text"].replace("\n", " "))
                    s["km_issues"] = khmer.validate(s["km"])
                    s["km_status"] = "edited"
    return {"imported": len(cues)}


@app.put("/api/projects/{pid}/recap")
def recap_put(pid: str, data: dict = Body(...)):
    with storage.edit_project(pid) as p:
        rc = p.get("recap") or {"title_km": "", "summary_en": "", "blocks": [], "warnings": [], "unused_scenes": []}
        if "title_km" in data:
            rc["title_km"] = data["title_km"]
        if "blocks" in data:
            valid = {s["id"] for s in p["scenes"]}
            old = {b["id"]: b for b in rc.get("blocks", [])}
            blocks = []
            for i, b in enumerate(data["blocks"]):
                ob = old.get(b.get("id"), {})
                nb = {**ob, **{k: b[k] for k in ("text_km", "scene_ids", "kind", "voice", "clips", "clips_locked", "evidence") if k in b}}
                nb["id"] = b.get("id") or f"r{i:03d}u"
                nb["scene_ids"] = [int(x) for x in nb.get("scene_ids", []) if int(x) in valid]
                nb["text_km"] = khmer.autofix(nb.get("text_km", ""))
                nb["issues"] = khmer.validate(nb["text_km"])
                if ob.get("text_km") != nb["text_km"]:
                    nb.pop("tts", None)
                if ob.get("scene_ids") != nb["scene_ids"] and not b.get("clips"):
                    nb.pop("clips", None)
                    nb["clips_locked"] = False
                blocks.append(nb)
            rc["blocks"] = blocks
        p["recap"] = rc
        storage.invalidate_stages(p, "recap_render")
    return storage.get_project(pid)["recap"]


@app.post("/api/projects/{pid}/glossary/suggest")
def glossary_suggest(pid: str):
    p = storage.get_project(pid)
    if not p["segments"]:
        raise HTTPException(400, "Transcribe first")
    return translator.suggest_glossary(p["segments"], p.get("detected_lang", ""))


@app.post("/api/validate-khmer")
def validate_khmer(text: str = Body(..., embed=True)):
    fixed = khmer.autofix(text)
    return {"text": fixed, "issues": khmer.validate(fixed)}


# ------------------------------------------------------------------ jobs
@app.post("/api/projects/{pid}/jobs")
def job_submit(pid: str, data: dict = Body(...)):
    storage.get_project(pid)
    try:
        return manager.submit(pid, data.get("pipeline", ""), data.get("params") or {})
    except RuntimeError as e:
        raise HTTPException(409, str(e))


@app.get("/api/jobs")
def jobs(project_id: str | None = None):
    return manager.list(project_id)


@app.get("/api/jobs/{jid}")
def job_get(jid: str):
    return manager.public(manager.get(jid))


@app.post("/api/jobs/{jid}/{action}")
def job_action(jid: str, action: str):
    if action not in ("pause", "resume", "cancel"):
        raise HTTPException(400)
    return getattr(manager, action)(jid)


# ------------------------------------------------------------------ exports
@app.get("/api/projects/{pid}/exports")
def exports(pid: str):
    d = storage.exports_dir(pid)
    return [{"name": f.name, "size": f.stat().st_size, "mtime": f.stat().st_mtime}
            for f in sorted(d.iterdir(), key=lambda f: f.stat().st_mtime, reverse=True) if f.is_file() and ".part" not in f.name]


@app.post("/api/projects/{pid}/exports/text")
def exports_text(pid: str):
    return {"files": pipelines.write_text_exports(storage.get_project(pid))}


@app.delete("/api/projects/{pid}/exports/{name}")
def export_delete(pid: str, name: str):
    _safe_file(storage.exports_dir(pid), name).unlink()
    return {"ok": True}


# ------------------------------------------------------------------ frontend
@app.get("/")
def index():
    # always revalidated, so the browser picks up new ?v= asset links after an update
    return FileResponse(settings.frontend_dir / "index.html", headers={"Cache-Control": "no-cache"})


app.mount("/", StaticFiles(directory=str(settings.frontend_dir)), name="static")


def run() -> None:  # pragma: no cover
    import uvicorn

    uvicorn.run("backend.app.main:app", host=os.environ.get("HOST", "127.0.0.1"), port=int(os.environ.get("PORT", "8000")))


if __name__ == "__main__":  # pragma: no cover
    run()
