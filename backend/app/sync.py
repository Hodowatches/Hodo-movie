"""Audio synchronisation: timestamp placement, duration fitting (atempo),
gap management, overlap detection, VO track assembly and ducked mixing.

Dialogue is never truncated. If a line cannot fit even at the maximum tempo
it is placed in full, marked ``overflow`` and reported to the user so they
can shorten the Khmer text or adjust timing manually.
"""
from __future__ import annotations

import wave
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np
import soundfile as sf

from .util import sha1
from .video.media import ff, run

if TYPE_CHECKING:
    from .jobs import JobContext

SR = 48000
GUARD = 0.05  # seconds kept free before the next line


def plan_fit(segments: list[dict], media_duration: float, max_tempo: float = 1.6, min_tempo: float = 1.0) -> list[dict]:
    """Compute placement + tempo for every segment that has TTS audio.

    Each segment may use its own slot plus the silence that follows it up to
    the next line. Writes ``fit`` = {start, tempo, out_dur, status, warning}.
    """
    segs = sorted([s for s in segments if s.get("tts") and s["tts"].get("duration")], key=lambda s: s["start"] + s.get("offset", 0))
    warnings = []
    for i, s in enumerate(segs):
        start = max(0.0, s["start"] + float(s.get("offset", 0) or 0))
        nxt = segs[i + 1]["start"] + float(segs[i + 1].get("offset", 0) or 0) if i + 1 < len(segs) else media_duration
        slot = max(0.2, s["end"] - s["start"])
        available = max(0.2, nxt - start - GUARD)
        d = s["tts"]["duration"]
        user_tempo = float(s.get("tempo_override") or 0)
        status, warning = "ok", ""
        if user_tempo:
            tempo = user_tempo
        elif d <= available:
            tempo = 1.0
        else:
            tempo = d / available
            if tempo > max_tempo:
                tempo = max_tempo
        tempo = max(min_tempo if not user_tempo else 0.5, min(2.0, tempo))
        out_dur = d / tempo
        if out_dur > available + 1e-3:
            status = "overflow"
            warning = (f"Speech is {out_dur:.2f}s but only {available:.2f}s is free before the next line "
                       f"(even at {tempo:.2f}x). Shorten the Khmer text or adjust timing.")
            warnings.append({"id": s["id"], "message": warning})
        elif out_dur > slot + 0.05:
            status = "extended"  # uses following silence – fine
        if tempo > 1.0 + 1e-3 and status in ("ok", "extended"):
            status = "tempo"
        s["fit"] = {"start": round(start, 3), "tempo": round(tempo, 3), "out_dur": round(out_dur, 3),
                    "available": round(available, 3), "status": status, "warning": warning}
    # overlapping source dialogue (two speakers at once)
    allsegs = sorted(segments, key=lambda s: s["start"])
    for a, b in zip(allsegs, allsegs[1:]):
        if b["start"] < a["end"] - 0.1:
            a.setdefault("flags", [])
            if "source_overlap" not in a["flags"]:
                a["flags"].append("source_overlap")
    return warnings


def apply_tempo(src: Path, tempo: float, out_dir: Path) -> Path:
    if abs(tempo - 1.0) < 1e-3:
        return src
    out = out_dir / f"{src.stem}_t{int(round(tempo * 1000))}.wav"
    if out.exists():
        return out
    # chain atempo filters to stay inside its 0.5–2.0 range
    chain, t = [], tempo
    while t > 2.0:
        chain.append("atempo=2.0")
        t /= 2.0
    while t < 0.5:
        chain.append("atempo=0.5")
        t /= 0.5
    chain.append(f"atempo={t:.4f}")
    tmp = out.with_name(out.stem + ".part.wav")
    run(ff("-i", str(src), "-filter:a", ",".join(chain), "-ar", str(SR), "-ac", "1", "-acodec", "pcm_s16le", str(tmp)))
    tmp.replace(out)
    return out


def _read_mono(path: Path) -> np.ndarray:
    data, sr = sf.read(str(path), dtype="float32", always_2d=False)
    if data.ndim > 1:
        data = data.mean(axis=1)
    if sr != SR:
        raise ValueError(f"{path} is {sr} Hz, expected {SR}")
    return data


def build_vo_track(clips: list[tuple[float, Path, float]], duration: float, out: Path, ctx: "JobContext | None" = None) -> Path:
    """Sample-accurate placement of (start, wav, gain) clips onto one mono track.

    Uses a disk-backed buffer so feature-length movies do not need GBs of RAM.
    """
    n = int(round(duration * SR)) + SR
    buf_path = out.with_suffix(".buf")
    buf = np.memmap(buf_path, dtype=np.float32, mode="w+", shape=(n,))
    for k, (start, path, gain) in enumerate(sorted(clips, key=lambda c: c[0])):
        y = _read_mono(path) * gain
        a = int(round(start * SR))
        b = min(n, a + len(y))
        if b > a:
            buf[a:b] += y[: b - a]
        if ctx and k % 20 == 0:
            ctx.progress(k / max(1, len(clips)) * 0.5, "Placing voice clips")
    tmp = out.with_name(out.stem + ".part.wav")
    with sf.SoundFile(str(tmp), "w", samplerate=SR, channels=1, subtype="PCM_16") as f:
        step = SR * 60
        for i in range(0, n, step):
            f.write(np.clip(buf[i:i + step], -1.0, 1.0))
    del buf
    buf_path.unlink(missing_ok=True)
    tmp.replace(out)
    return out


def mix(vo: Path, bg: Path | None, out: Path, *, bg_volume: float = 0.35, ducking: bool = True,
        duck_ratio: float = 8.0, ctx: "JobContext | None" = None, duration: float | None = None) -> Path:
    """Mix Khmer VO over the original soundtrack with sidechain ducking."""
    tmp = out.with_name(out.stem + ".part.wav")
    if bg is None or bg_volume <= 0:
        run(ff("-i", str(vo), "-ac", "2", "-ar", str(SR), "-acodec", "pcm_s16le", str(tmp)), ctx)
    else:
        if ducking:
            fc = (f"[1:a]aresample={SR},pan=stereo|c0=c0|c1=c0,asplit=2[vo][sc];"
                  f"[0:a]aresample={SR},aformat=channel_layouts=stereo,volume={bg_volume:.3f}[bg];"
                  f"[bg][sc]sidechaincompress=threshold=0.03:ratio={duck_ratio}:attack=20:release=250[duck];"
                  f"[duck][vo]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[out]")
        else:
            fc = (f"[1:a]aresample={SR},pan=stereo|c0=c0|c1=c0[vo];"
                  f"[0:a]aresample={SR},aformat=channel_layouts=stereo,volume={bg_volume:.3f}[bg];"
                  f"[bg][vo]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[out]")
        run(ff("-i", str(bg), "-i", str(vo), "-filter_complex", fc, "-map", "[out]", "-acodec", "pcm_s16le", str(tmp)), ctx)
    tmp.replace(out)
    return out


def fitted_clip(tts_dir: Path, seg: dict, fit_dir: Path) -> Path:
    src = tts_dir / seg["tts"]["file"]
    return apply_tempo(src, seg["fit"]["tempo"], fit_dir)


def wav_duration(path: Path) -> float:
    with wave.open(str(path)) as w:
        return w.getnframes() / float(w.getframerate())


def plan_hash(segments: list[dict]) -> str:
    return sha1([(s["id"], (s.get("tts") or {}).get("hash"), s.get("fit")) for s in segments])
