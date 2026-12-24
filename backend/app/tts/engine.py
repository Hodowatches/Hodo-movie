"""Khmer text-to-speech providers.

* ``edge``  – Microsoft Edge read-aloud voices via the open-source edge-tts
  package (no API key; unofficial endpoint — check Microsoft's terms for your use).
* ``azure`` – Azure AI Speech REST API (needs AZURE_SPEECH_KEY + AZURE_SPEECH_REGION, billed per character).
* ``test_tone`` – DEVELOPMENT ONLY. Produces a tone whose length matches the
  expected speech duration so the sync/mix/render pipeline can be tested
  without network access. It is clearly labelled and never selected by default.

All providers return a 48 kHz mono 16-bit WAV; files are cached by a hash of
(provider, text, voice, rate, volume, pitch), so regenerating only touches
segments whose text or voice settings changed.
"""
from __future__ import annotations

import asyncio
import math
import threading
import wave
from pathlib import Path

import httpx
import numpy as np

from ..config import settings
from ..translate import khmer
from ..util import PermanentError, RetryableError, retry, sha1
from ..video.media import ff, run

SR = 48000

# One lock per output file: identical lines voiced in parallel must not share a temp file (Windows refuses it).
_file_locks: dict[str, threading.Lock] = {}
_file_locks_guard = threading.Lock()

VOICES = [
    {"id": "km-KH-PisethNeural", "name": "Piseth", "gender": "male", "base": "km-KH-PisethNeural", "pitch": 0},
    {"id": "km-KH-SreymomNeural", "name": "Sreymom", "gender": "female", "base": "km-KH-SreymomNeural", "pitch": 0},
    # Presets: pitch/rate variations so several characters of the same gender sound distinct.
    {"id": "piseth-deep", "name": "Piseth (deep / elder)", "gender": "male", "base": "km-KH-PisethNeural", "pitch": -12, "rate": -5},
    {"id": "piseth-young", "name": "Piseth (young)", "gender": "male", "base": "km-KH-PisethNeural", "pitch": 10, "rate": 5},
    {"id": "sreymom-soft", "name": "Sreymom (soft / elder)", "gender": "female", "base": "km-KH-SreymomNeural", "pitch": -8, "rate": -5},
    {"id": "sreymom-bright", "name": "Sreymom (bright / young)", "gender": "female", "base": "km-KH-SreymomNeural", "pitch": 12, "rate": 5},
    {"id": "child", "name": "Child (Sreymom high)", "gender": "child", "base": "km-KH-SreymomNeural", "pitch": 25, "rate": 8},
]
VOICE_BY_ID = {v["id"]: v for v in VOICES}


def resolve_voice(voice_id: str) -> dict:
    return VOICE_BY_ID.get(voice_id) or {"id": voice_id, "name": voice_id, "base": voice_id, "pitch": 0}


def providers() -> list[dict]:
    return [
        {"id": "edge", "name": "Microsoft Edge-TTS", "needs_key": False, "ready": True,
         "note": "Free, no key. Uses Microsoft's online read-aloud service (needs internet; unofficial API)."},
        {"id": "azure", "name": "Azure AI Speech", "needs_key": True,
         "ready": bool(settings.get("AZURE_SPEECH_KEY") and settings.get("AZURE_SPEECH_REGION")),
         "note": "Official paid API (per character). Set AZURE_SPEECH_KEY and AZURE_SPEECH_REGION."},
        {"id": "test_tone", "name": "Test tone (development only)", "needs_key": False, "ready": True,
         "note": "Not speech. Generates placeholder tones to test timing and rendering offline."},
    ]


def _pct(v: float) -> str:
    v = int(round(v))
    return f"{'+' if v >= 0 else ''}{v}%"


def _hz(v: float) -> str:
    v = int(round(v))
    return f"{'+' if v >= 0 else ''}{v}Hz"


def _to_wav(src: Path, dst: Path) -> None:
    tmp = dst.with_name(dst.stem + ".part.wav")
    run(ff("-i", str(src), "-ac", "1", "-ar", str(SR), "-acodec", "pcm_s16le", str(tmp)))
    tmp.replace(dst)


def wav_duration(path: Path) -> float:
    with wave.open(str(path)) as w:
        return w.getnframes() / float(w.getframerate())


# ------------------------------------------------------------------ providers
def _edge(text: str, voice: str, rate: str, volume: str, pitch: str, out_mp3: Path) -> None:
    try:
        import edge_tts
    except ImportError as e:  # pragma: no cover
        raise PermanentError("edge-tts is not installed") from e

    import os

    # aiohttp ignores HTTP(S)_PROXY by default, so pass it explicitly (corporate / cloud proxies)
    proxy = os.environ.get("EDGE_TTS_PROXY") or os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or None

    async def go():
        c = edge_tts.Communicate(text, voice, rate=rate, volume=volume, pitch=pitch, proxy=proxy)
        await c.save(str(out_mp3))

    try:
        asyncio.run(go())
    except edge_tts.exceptions.NoAudioReceived as e:
        raise RetryableError(f"Edge-TTS returned no audio: {e}") from e  # usually a brief service dropout
    except Exception as e:  # network / websocket problems are retryable
        raise RetryableError(f"Edge-TTS: {type(e).__name__}: {e}") from e
    if not out_mp3.exists() or out_mp3.stat().st_size < 200:
        raise RetryableError("Edge-TTS produced an empty file")


_azure_client: httpx.Client | None = None


def set_azure_client(c: httpx.Client | None) -> None:
    global _azure_client
    _azure_client = c


def _xml(s: str) -> str:
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


def _azure(text: str, voice: str, rate: str, volume: str, pitch: str, out_wav: Path) -> None:
    key, region = settings.get("AZURE_SPEECH_KEY"), settings.get("AZURE_SPEECH_REGION")
    if not key or not region:
        raise PermanentError("AZURE_SPEECH_KEY / AZURE_SPEECH_REGION not configured")
    ssml = (f'<speak version="1.0" xml:lang="km-KH" xmlns="http://www.w3.org/2001/10/synthesis">'
            f'<voice name="{_xml(voice)}"><prosody rate="{rate}" volume="{volume}" pitch="{pitch}">{_xml(text)}</prosody></voice></speak>')
    client = _azure_client or httpx.Client(timeout=60)
    try:
        r = client.post(
            f"https://{region}.tts.speech.microsoft.com/cognitiveservices/v1",
            headers={"Ocp-Apim-Subscription-Key": key, "Content-Type": "application/ssml+xml",
                     "X-Microsoft-OutputFormat": "riff-48khz-16bit-mono-pcm", "User-Agent": "ai-movie-studio-khmer"},
            content=ssml.encode("utf-8"),
        )
    except httpx.HTTPError as e:
        raise RetryableError(str(e)) from e
    if r.status_code == 429 or r.status_code >= 500:
        raise RetryableError(f"Azure HTTP {r.status_code}")
    if r.status_code >= 400:
        raise PermanentError(f"Azure HTTP {r.status_code}: {r.text[:200]}")
    tmp = out_wav.with_suffix(".raw.wav")
    tmp.write_bytes(r.content)
    _to_wav(tmp, out_wav)
    tmp.unlink(missing_ok=True)


def _test_tone(text: str, voice: dict, rate_pct: float, out_wav: Path) -> None:
    units = max(1, khmer.speech_length(text) or len(text) // 2)
    dur = units / 5.5 / (1 + rate_pct / 100.0)  # ≈ 5.5 syllables per second
    dur = max(0.4, dur)
    n = int(SR * dur)
    t = np.arange(n) / SR
    f = 180 if voice.get("gender") == "male" else 300
    f *= 2 ** ((voice.get("pitch", 0)) / 60)
    # syllable-like envelope
    env = 0.5 * (1 - np.cos(2 * math.pi * 5.5 * t)) * np.minimum(1, np.minimum(t, dur - t) * 20)
    y = 0.3 * np.sin(2 * math.pi * f * t) * env
    with wave.open(str(out_wav), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((y * 32767).astype(np.int16).tobytes())


def synthesize(text: str, voice_id: str, out_dir: Path, *, provider: str = "", rate: float = 0, volume: float = 0,
               pitch: float = 0, should_stop=None) -> dict:
    """Synthesize one line (cached). Returns {file, duration, hash, provider}."""
    text = (text or "").strip()
    if not text:
        raise PermanentError("empty text")
    provider = provider or settings.get("TTS_PROVIDER", "edge")
    v = resolve_voice(voice_id)
    rate_total = rate + v.get("rate", 0)
    pitch_total = pitch + v.get("pitch", 0)
    h = sha1(provider, text, v["base"], rate_total, volume, pitch_total)
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"{h}.wav"
    with _file_locks_guard:
        lock = _file_locks.setdefault(str(out), threading.Lock())
    with lock:
        return _synthesize_file(text, v, provider, rate_total, volume, pitch_total, h, out, should_stop)


def _synthesize_file(text: str, v: dict, provider: str, rate_total: float, volume: float, pitch_total: float, h: str,
                     out: Path, should_stop) -> dict:
    out_dir = out.parent
    if out.exists() and out.stat().st_size > 100:
        return {"file": out.name, "duration": round(wav_duration(out), 3), "hash": h, "provider": provider, "cached": True}
    if provider == "edge":
        mp3 = out_dir / f"{h}.part.mp3"

        def call():
            _edge(text, v["base"], _pct(rate_total), _pct(volume), _hz(pitch_total), mp3)

        retry(call, attempts=5, base=1.5, should_stop=should_stop)
        _to_wav(mp3, out)
        mp3.unlink(missing_ok=True)
    elif provider == "azure":
        retry(lambda: _azure(text, v["base"], _pct(rate_total), _pct(volume), _hz(pitch_total), out),
              attempts=5, base=1.5, should_stop=should_stop)
    elif provider == "test_tone":
        tmp = out_dir / f"{h}.part.wav"
        _test_tone(text, v, rate_total, tmp)
        tmp.replace(out)
    else:
        raise PermanentError(f"unknown TTS provider {provider}")
    return {"file": out.name, "duration": round(wav_duration(out), 3), "hash": h, "provider": provider, "cached": False}
