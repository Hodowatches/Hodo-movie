"""FFmpeg / FFprobe helpers."""
from __future__ import annotations

import json
import re
import subprocess
from functools import lru_cache
from pathlib import Path
from typing import TYPE_CHECKING, Callable

from ..config import settings
from ..util import PermanentError

if TYPE_CHECKING:
    from ..jobs import JobContext


def ff(*args: str) -> list[str]:
    return [settings.ffmpeg, "-hide_banner", "-nostdin", "-y", *args]


def run(cmd: list[str], ctx: "JobContext | None" = None, on_line: Callable[[str], None] | None = None) -> str:
    if ctx is not None:
        return ctx.run(cmd, on_line=on_line)
    p = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
    if p.returncode != 0:
        raise PermanentError(f"{Path(cmd[0]).name} failed: {p.stderr[-1500:]}")
    return p.stderr


def probe(path: Path) -> dict:
    p = subprocess.run(
        [settings.ffprobe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)],
        capture_output=True,
        text=True,
    )
    if p.returncode != 0:
        raise PermanentError(f"Not a readable media file: {p.stderr[-500:]}")
    data = json.loads(p.stdout)
    v = next((s for s in data["streams"] if s.get("codec_type") == "video"), None)
    a = next((s for s in data["streams"] if s.get("codec_type") == "audio"), None)
    dur = float(data["format"].get("duration") or 0)
    info = {"duration": dur, "has_video": v is not None, "has_audio": a is not None}
    if v:
        fps = v.get("avg_frame_rate") or v.get("r_frame_rate") or "0/1"
        n, d = (fps.split("/") + ["1"])[:2]
        rot = 0
        for sd in v.get("side_data_list", []) or []:
            if "rotation" in sd:
                rot = int(sd["rotation"])
        w, h = int(v["width"]), int(v["height"])
        if abs(rot) in (90, 270):
            w, h = h, w
        info.update(width=w, height=h, fps=round(float(n) / float(d), 3) if float(d) else 0, vcodec=v.get("codec_name"))
    if a:
        info.update(sample_rate=int(a.get("sample_rate", 0)), channels=int(a.get("channels", 0)), acodec=a.get("codec_name"))
    return info


_TIME_RE = re.compile(r"time=(\d+):(\d+):(\d+(?:\.\d+)?)")


def progress_parser(duration: float, cb: Callable[[float], None]) -> Callable[[str], None]:
    def on_line(line: str) -> None:
        m = _TIME_RE.search(line)
        if m and duration > 0:
            t = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
            cb(min(1.0, t / duration))

    return on_line


def extract_asr_audio(src: Path, dst: Path, ctx=None, duration: float = 0) -> Path:
    """16 kHz mono PCM s16le WAV — the format SenseVoice/Whisper/VAD expect."""
    on_line = progress_parser(duration, lambda f: ctx.progress(f, "Extracting audio")) if ctx and duration else None
    tmp = dst.with_name(dst.stem + ".part.wav")
    run(ff("-i", str(src), "-vn", "-ac", "1", "-ar", "16000", "-acodec", "pcm_s16le", str(tmp)), ctx, on_line)
    tmp.replace(dst)
    return dst


def extract_bg_audio(src: Path, dst: Path, ctx=None) -> Path:
    """48 kHz stereo WAV of the original soundtrack (used as background bed)."""
    tmp = dst.with_name(dst.stem + ".part.wav")
    run(ff("-i", str(src), "-vn", "-ac", "2", "-ar", "48000", "-acodec", "pcm_s16le", str(tmp)), ctx)
    tmp.replace(dst)
    return dst


def detect_scenes(src: Path, threshold: float = 0.3, ctx=None, duration: float = 0, min_len: float = 1.0) -> list[dict]:
    """Scene cut detection with FFmpeg's scene score. Returns [{id,start,end}]."""
    out: list[float] = []

    def on_line(line: str) -> None:
        m = re.search(r"pts_time:([0-9.]+)", line)
        if m:
            out.append(float(m.group(1)))
        if ctx and duration:
            t = _TIME_RE.search(line)
            if t:
                sec = int(t.group(1)) * 3600 + int(t.group(2)) * 60 + float(t.group(3))
                ctx.progress(min(1, sec / duration), "Detecting scenes")

    cmd = ff(
        "-i", str(src), "-an", "-sn",
        "-vf", f"scale=320:-2,select='gt(scene\\,{threshold})',showinfo",
        "-f", "null", "-",
    )
    if ctx:
        ctx.run(cmd, on_line=on_line)
    else:
        p = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
        for line in p.stderr.splitlines():
            on_line(line)
    cuts = [0.0] + sorted(t for t in out if t > 0)
    if not duration:
        duration = probe(src)["duration"]
    scenes: list[dict] = []
    bounds = cuts + [duration]
    for a, b in zip(bounds, bounds[1:]):
        if scenes and (b - a) < min_len:
            scenes[-1]["end"] = round(b, 3)  # merge tiny shots into previous
            continue
        if b - a <= 0.05:
            continue
        scenes.append({"id": len(scenes), "start": round(a, 3), "end": round(b, 3)})
    if not scenes and duration:
        scenes = [{"id": 0, "start": 0.0, "end": round(duration, 3)}]
    return scenes


def split_long_scenes(scenes: list[dict], max_len: float = 12.0) -> list[dict]:
    out: list[dict] = []
    for s in scenes:
        a, b = s["start"], s["end"]
        n = max(1, int((b - a) // max_len) + (1 if (b - a) % max_len > 0.5 else 0))
        step = (b - a) / n
        for i in range(n):
            out.append({"start": round(a + i * step, 3), "end": round(a + (i + 1) * step, 3)})
    for i, s in enumerate(out):
        s["id"] = i
    return out


def keyframe(src: Path, t: float, dst: Path, width: int = 384) -> Path:
    run(ff("-ss", f"{t:.3f}", "-i", str(src), "-frames:v", "1", "-vf", f"scale={width}:-2", "-q:v", "4", str(dst)))
    return dst


@lru_cache(maxsize=1)
def video_encoder() -> tuple[str, list[str]]:
    """Probe hardware encoders (NVENC → QSV → AMF) and fall back to libx264."""
    candidates = [
        ("h264_nvenc", ["-preset", "p4", "-cq", "23"]),
        ("h264_qsv", ["-global_quality", "23"]),
        ("h264_amf", ["-quality", "balanced"]),
    ]
    for name, opts in candidates:
        p = subprocess.run(
            ff("-f", "lavfi", "-i", "color=black:s=256x256:d=0.2", "-c:v", name, *opts, "-f", "null", "-"),
            capture_output=True,
            text=True,
        )
        if p.returncode == 0:
            return name, opts
    return "libx264", ["-preset", "veryfast", "-crf", "20"]
