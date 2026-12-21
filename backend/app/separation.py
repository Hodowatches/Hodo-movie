"""Vocal / music separation so original voices can be removed under the Khmer dub.

Engines (sherpa-onnx, local, CPU):
* ``spleeter`` – Spleeter 2-stems (fp16). Fast (≈40× real time on 4 CPU cores); removes most dialogue.
* ``uvr``      – UVR-MDX-NET-Voc_FT. Cleaner result, much slower (≈0.5–1× real time on CPU).

Long movies are processed in 60 s chunks with a 1 s crossfade; each finished
chunk is checkpointed (``work/separation/<engine>/chunk_*.npy``) so an
interrupted job resumes without redoing finished chunks.
"""
from __future__ import annotations

import threading
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np
import soundfile as sf

from .config import settings
from .util import PermanentError
from .video.media import ff, run

if TYPE_CHECKING:
    from .jobs import JobContext

SR = 44100
CHUNK = 60.0
OVERLAP = 1.0
PAD = 3.0  # context seconds added on each side of a chunk (and of the file)
_cache: dict[str, object] = {}
_lock = threading.Lock()


def available() -> dict[str, bool]:
    m = settings.models_dir
    return {
        "spleeter": (m / "sherpa-onnx-spleeter-2stems-fp16" / "vocals.fp16.onnx").exists(),
        "uvr": (m / "UVR-MDX-NET-Voc_FT.onnx").exists(),
    }


def _separator(engine: str):
    with _lock:
        if engine in _cache:
            return _cache[engine]
        import os

        import sherpa_onnx as so

        m = settings.models_dir
        mc = so.OfflineSourceSeparationModelConfig(num_threads=max(1, min(8, os.cpu_count() or 2)))
        if engine == "spleeter":
            d = m / "sherpa-onnx-spleeter-2stems-fp16"
            if not (d / "vocals.fp16.onnx").exists():
                raise PermanentError("Spleeter model missing. Run scripts/download_models.")
            mc.spleeter = so.OfflineSourceSeparationSpleeterModelConfig(
                vocals=str(d / "vocals.fp16.onnx"), accompaniment=str(d / "accompaniment.fp16.onnx"))
        elif engine == "uvr":
            p = m / "UVR-MDX-NET-Voc_FT.onnx"
            if not p.exists():
                raise PermanentError("UVR model missing. Run scripts/download_models with SEPARATION=uvr.")
            mc.uvr = so.OfflineSourceSeparationUvrModelConfig(model=str(p))
        else:
            raise PermanentError(f"unknown separation engine {engine}")
        _cache[engine] = so.OfflineSourceSeparation(so.OfflineSourceSeparationConfig(model=mc))
        return _cache[engine]


def _accompaniment(sep, chunk: np.ndarray) -> np.ndarray:
    """chunk: (n, 2) float32 → accompaniment (n, 2)."""
    out = sep.process(SR, np.ascontiguousarray(chunk.T))
    acc = np.asarray(out.stems[1].data, dtype=np.float32).T
    n = len(chunk)
    if len(acc) < n:
        acc = np.pad(acc, ((0, n - len(acc)), (0, 0)))
    return acc[:n]


def separate(src_audio: Path, dst48k: Path, work: Path, engine: str = "spleeter", ctx: "JobContext | None" = None) -> Path:
    """Write the music/effects bed (original voices removed) as a 48 kHz stereo WAV."""
    if dst48k.exists():
        return dst48k
    work.mkdir(parents=True, exist_ok=True)
    in44 = work / "input44k.wav"
    if not in44.exists():
        tmp = work / "input44k.part.wav"
        run(ff("-i", str(src_audio), "-ac", "2", "-ar", str(SR), "-acodec", "pcm_s16le", str(tmp)), ctx)
        tmp.replace(in44)
    sep = _separator(engine)
    info = sf.info(str(in44))
    total = info.frames
    step = int(CHUNK * SR)
    ov = int(OVERLAP * SR)
    starts = list(range(0, total, step))
    acc44 = work / "accompaniment44k.part.wav"
    fade_in = np.linspace(0, 1, ov, dtype=np.float32)[:, None]
    pad = int(PAD * SR)
    with sf.SoundFile(str(in44)) as f, sf.SoundFile(str(acc44), "w", samplerate=SR, channels=2, subtype="PCM_16") as out:
        tail = None  # last `ov` samples of the previous chunk, not yet written
        for k, a in enumerate(starts):
            if ctx is not None:
                ctx.check()
            ck = work / f"chunk_{k:05d}.npy"
            lo = max(0, a - ov)
            hi = min(total, a + step)
            if ck.exists():
                acc = np.load(ck)
            else:
                # extra context on both sides: the models produce artefacts at the edges of what they see
                rlo, rhi = max(0, lo - pad), min(total, hi + pad)
                f.seek(rlo)
                data = f.read(rhi - rlo, dtype="float32", always_2d=True)
                if data.shape[1] == 1:
                    data = np.repeat(data, 2, axis=1)
                data = np.pad(data[:, :2], ((pad - (lo - rlo), pad - (rhi - hi)), (0, 0)))
                acc = _accompaniment(sep, data)[pad:pad + (hi - lo)]
                np.save(ck, acc)
            body = acc
            if tail is not None and a > 0:
                head = acc[:ov] * fade_in + tail * (1 - fade_in)
                body = np.concatenate([head, acc[ov:]])
            last = k == len(starts) - 1
            if last:
                out.write(np.clip(body, -1, 1))
            else:
                out.write(np.clip(body[:-ov], -1, 1))
                tail = body[-ov:]
            if ctx is not None:
                ctx.progress((k + 1) / len(starts) * 0.95, f"Removing original voices ({engine}) {k + 1}/{len(starts)}")
    tmp = dst48k.with_name(dst48k.stem + ".part.wav")
    run(ff("-i", str(acc44), "-ar", "48000", "-ac", "2", "-acodec", "pcm_s16le", str(tmp)), ctx)
    tmp.replace(dst48k)
    for p in work.glob("chunk_*.npy"):
        p.unlink()
    acc44.unlink(missing_ok=True)
    in44.unlink(missing_ok=True)
    return dst48k
