"""Speech recognition: Silero VAD → SenseVoice / Whisper (sherpa-onnx, local) or
Groq Whisper API (cloud), with automatic language detection and optional
speaker identification (CAM++ embeddings + agglomerative clustering).

Audio is streamed through the VAD in fixed blocks, so memory use stays flat
for feature-length movies. Each recognised segment is checkpointed to
``work/asr/segments.jsonl`` so an interrupted job resumes where it stopped.
"""
from __future__ import annotations

import io
import json
import re
import threading
import wave
from pathlib import Path
from typing import TYPE_CHECKING, Iterator

import numpy as np
import soundfile as sf

from ..config import settings
from ..util import PermanentError, RetryableError, log, retry

if TYPE_CHECKING:
    from ..jobs import JobContext

SR = 16000
SENSEVOICE_LANGS = {"zh", "en", "ja", "ko", "yue"}
SUPPORTED_LANGS = {"zh", "en", "ja", "ko", "yue", "vi", "th"}
_cache: dict[str, object] = {}
_cache_lock = threading.Lock()


def _models() -> Path:
    return settings.models_dir


def model_status() -> dict:
    m = _models()
    sv = m / "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17"
    whisper = find_whisper()
    return {
        "silero_vad": (m / "silero_vad.onnx").exists(),
        "sensevoice": (sv / "model.int8.onnx").exists() or (sv / "model.onnx").exists(),
        "whisper": whisper[0] if whisper else "",
        "speaker_embedding": (m / "campplus_spk.onnx").exists(),
        "groq": bool(settings.get("GROQ_API_KEY")),
    }


def find_whisper() -> tuple[str, Path] | None:
    """Prefer the largest local Whisper model present (large-v3 > medium > small > base > tiny)."""
    for size in ("large-v3", "turbo", "medium", "small", "base", "tiny"):
        d = _models() / f"sherpa-onnx-whisper-{size}"
        if d.exists():
            return size, d
    return None


def _threads() -> int:
    import os

    return max(1, min(8, (os.cpu_count() or 2)))


def sensevoice():
    with _cache_lock:
        if "sv" not in _cache:
            import sherpa_onnx

            d = _models() / "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17"
            model = d / "model.int8.onnx"
            if not model.exists():
                model = d / "model.onnx"
            if not model.exists():
                raise PermanentError("SenseVoice model not found. Run scripts/download_models.")
            provider = "cuda" if settings.get("ASR_PROVIDER") == "cuda" else "cpu"
            _cache["sv"] = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=str(model), tokens=str(d / "tokens.txt"), use_itn=True, num_threads=_threads(),
                language="auto", provider=provider,
            )
        return _cache["sv"]


def whisper(language: str = ""):
    key = "wh:" + language
    with _cache_lock:
        if key not in _cache:
            import sherpa_onnx

            found = find_whisper()
            if not found:
                raise PermanentError("No Whisper model found in models/. Run scripts/download_models.")
            size, d = found
            enc = d / f"{size}-encoder.int8.onnx"
            dec = d / f"{size}-decoder.int8.onnx"
            if not enc.exists():
                enc, dec = d / f"{size}-encoder.onnx", d / f"{size}-decoder.onnx"
            _cache[key] = sherpa_onnx.OfflineRecognizer.from_whisper(
                encoder=str(enc), decoder=str(dec), tokens=str(d / f"{size}-tokens.txt"),
                language=language, task="transcribe", num_threads=_threads(),
            )
        return _cache[key]


def speaker_extractor():
    with _cache_lock:
        if "spk" not in _cache:
            import sherpa_onnx

            p = _models() / "campplus_spk.onnx"
            if not p.exists():
                return None
            cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=str(p), num_threads=_threads())
            _cache["spk"] = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)
        return _cache["spk"]


# ------------------------------------------------------------------ VAD
def vad_segments(wav: Path, ctx: "JobContext | None" = None, min_silence: float = 0.35,
                 min_speech: float = 0.25, max_speech: float = 12.0) -> Iterator[tuple[float, np.ndarray]]:
    """Yield (start_seconds, samples) speech chunks using Silero VAD (window 512)."""
    import sherpa_onnx

    model = _models() / "silero_vad.onnx"
    if not model.exists():
        raise PermanentError("silero_vad.onnx missing. Run scripts/download_models.")
    cfg = sherpa_onnx.VadModelConfig()
    cfg.silero_vad.model = str(model)
    cfg.silero_vad.threshold = 0.5
    cfg.silero_vad.min_silence_duration = min_silence
    cfg.silero_vad.min_speech_duration = min_speech
    cfg.silero_vad.max_speech_duration = max_speech
    cfg.silero_vad.window_size = 512
    cfg.sample_rate = SR
    vad = sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=max_speech + 30)
    info = sf.info(str(wav))
    total = info.frames or 1
    read = 0
    block = SR * 30
    with sf.SoundFile(str(wav)) as f:
        if f.samplerate != SR:
            raise PermanentError("ASR audio must be 16 kHz")
        while True:
            data = f.read(block, dtype="float32", always_2d=False)
            if len(data) == 0:
                vad.flush()
            else:
                if data.ndim > 1:
                    data = data.mean(axis=1)
                read += len(data)
            # Silero must be fed window-sized pieces; large buffers overflow its ring buffer.
            for i in range(0, len(data), 512):
                vad.accept_waveform(data[i:i + 512])
                while not vad.empty():
                    seg = vad.front
                    yield seg.start / SR, np.asarray(seg.samples, dtype=np.float32)
                    vad.pop()
            while not vad.empty():
                seg = vad.front
                yield seg.start / SR, np.asarray(seg.samples, dtype=np.float32)
                vad.pop()
            if ctx is not None:
                ctx.progress(read / total * 0.98, f"Speech recognition {read / SR / 60:.1f}/{total / SR / 60:.1f} min")
            if len(data) == 0:
                break


# ------------------------------------------------------------------ text cleanup
_TAG = re.compile(r"<\|[^|]*\|>")


def clean_text(text: str) -> str:
    text = _TAG.sub("", text or "").strip()
    return re.sub(r"\s+", " ", text)


def _norm_lang(lang: str) -> str:
    lang = (lang or "").strip().strip("<|>").lower()
    return {"nospeech": "", "zh-cn": "zh", "cantonese": "yue"}.get(lang, lang)


def recognize(engine: str, samples: np.ndarray, language: str) -> tuple[str, str]:
    """Recognise one VAD chunk with a local engine. Returns (text, detected_lang)."""
    if engine == "sensevoice":
        r = sensevoice()
        s = r.create_stream()
        s.accept_waveform(SR, samples)
        r.decode_stream(s)
        return clean_text(s.result.text), _norm_lang(s.result.lang)
    if engine == "whisper":
        r = whisper("" if language in ("", "auto") else language)
        s = r.create_stream()
        # Default limit (6 tokens/s) truncates Thai/Vietnamese lines; allow dense scripts.
        for k, v in (("max_tokens_per_second", "30"), ("max_context_tokens", "224")):
            try:
                s.set_option(k, v)
            except Exception:  # older sherpa-onnx builds have no per-stream options
                pass
        s.accept_waveform(SR, samples)
        r.decode_stream(s)
        return clean_text(s.result.text), _norm_lang(getattr(s.result, "lang", "") or language)
    raise PermanentError(f"unknown local engine {engine}")


def detect_language(wav: Path, probe_chunks: int = 6) -> str:
    """Detect the dominant spoken language from the first few speech chunks with Whisper LID."""
    votes: dict[str, float] = {}
    if not find_whisper():
        return ""
    used = 0
    for _, samples in vad_segments(wav):
        if len(samples) < SR * 0.8:
            continue
        _, lang = recognize("whisper", samples, "")
        if lang:
            votes[lang] = votes.get(lang, 0) + len(samples)
        used += 1
        if used >= probe_chunks or sum(votes.values()) > SR * 40:
            break
    return max(votes, key=votes.get) if votes else ""


def choose_engine(requested: str, language: str) -> str:
    """SenseVoice does not support Vietnamese/Thai → use Whisper (or Groq) for those."""
    requested = requested or settings.get("ASR_ENGINE", "sensevoice")
    if requested == "sensevoice" and language in ("vi", "th"):
        return "groq" if settings.get("GROQ_API_KEY") else "whisper"
    return requested


# ------------------------------------------------------------------ local pipeline
def transcribe_local(wav: Path, engine: str, language: str, ckpt: Path, ctx: "JobContext | None" = None,
                     diarize: bool = True) -> list[dict]:
    """VAD + local ASR, checkpointed per segment (JSONL)."""
    done: dict[float, dict] = {}
    if ckpt.exists():
        for line in ckpt.read_text(encoding="utf-8").splitlines():
            try:
                d = json.loads(line)
                done[round(d["start"], 3)] = d
            except (ValueError, KeyError):
                pass
    extractor = speaker_extractor() if diarize else None
    emb_dir = ckpt.parent / "emb"
    emb_dir.mkdir(exist_ok=True)
    segs: list[dict] = []
    with open(ckpt, "a", encoding="utf-8") as out:
        for start, samples in vad_segments(wav, ctx):
            if ctx is not None:
                ctx.check()
            key = round(start, 3)
            if key in done:
                segs.append(done[key])
                continue
            text, lang = recognize(engine, samples, language)
            seg = {
                "start": round(start, 3),
                "end": round(start + len(samples) / SR, 3),
                "text": text,
                "lang": lang or language,
                "f0": estimate_f0(samples),
            }
            if extractor is not None and len(samples) >= SR * 0.5:
                st = extractor.create_stream()
                st.accept_waveform(SR, samples)
                st.input_finished()
                emb = np.asarray(extractor.compute(st), dtype=np.float32)
                np.save(emb_dir / f"{int(key * 1000)}.npy", emb)
            out.write(json.dumps(seg, ensure_ascii=False) + "\n")
            out.flush()
            segs.append(seg)
    segs = [s for s in segs if s["text"]]
    if diarize and extractor is not None:
        assign_speakers(segs, emb_dir)
    return segs


# ------------------------------------------------------------------ speakers
def estimate_f0(samples: np.ndarray) -> float:
    """Rough median pitch (Hz) via autocorrelation on voiced frames — used to
    guess speaker gender for default voice assignment (user can override)."""
    frame = 1024
    hop = 512
    f0s = []
    x = samples.astype(np.float32)
    for i in range(0, max(0, len(x) - frame), hop * 4):
        fr = x[i:i + frame]
        if np.sqrt(np.mean(fr**2)) < 0.02:
            continue
        fr = fr - fr.mean()
        ac = np.correlate(fr, fr, mode="full")[frame - 1:]
        lo, hi = SR // 400, SR // 70
        if ac[0] <= 0:
            continue
        seg = ac[lo:hi] / ac[0]
        peak = float(seg.max())
        if peak < 0.3:
            continue
        # first local peak close to the maximum (avoids octave-down errors)
        for k in range(1, len(seg) - 1):
            if seg[k] >= 0.85 * peak and seg[k] >= seg[k - 1] and seg[k] >= seg[k + 1]:
                f0s.append(SR / (lo + k))
                break
    return round(float(np.median(f0s)), 1) if f0s else 0.0


def assign_speakers(segs: list[dict], emb_dir: Path, threshold: float = 0.55, max_speakers: int = 12) -> None:
    """Average-linkage agglomerative clustering on cosine similarity."""
    idx, embs = [], []
    for i, s in enumerate(segs):
        p = emb_dir / f"{int(round(s['start'], 3) * 1000)}.npy"
        if p.exists():
            e = np.load(p)
            n = np.linalg.norm(e)
            if n > 0:
                idx.append(i)
                embs.append(e / n)
    if not embs:
        for s in segs:
            s["speaker"] = "SPK_0"
        return
    X = np.stack(embs)
    clusters = [[i] for i in range(len(X))]
    cents = [X[i].copy() for i in range(len(X))]
    while len(clusters) > 1:
        C = np.stack([c / (np.linalg.norm(c) or 1) for c in cents])
        sim = C @ C.T
        np.fill_diagonal(sim, -1)
        a, b = np.unravel_index(np.argmax(sim), sim.shape)
        if sim[a, b] < threshold and len(clusters) <= max_speakers:
            break
        a, b = min(a, b), max(a, b)
        clusters[a] += clusters[b]
        cents[a] = X[clusters[a]].mean(axis=0)
        del clusters[b], cents[b]
    # order speakers by amount of speech
    order = sorted(range(len(clusters)), key=lambda k: -len(clusters[k]))
    label = {}
    for rank, k in enumerate(order):
        for m in clusters[k]:
            label[idx[m]] = f"SPK_{rank}"
    last = "SPK_0"
    for i, s in enumerate(segs):
        s["speaker"] = label.get(i, last)
        last = s["speaker"]


def speaker_genders(segs: list[dict]) -> dict[str, str]:
    by: dict[str, list[float]] = {}
    for s in segs:
        if s.get("f0"):
            by.setdefault(s.get("speaker", "SPK_0"), []).append(s["f0"])
    return {k: ("female" if np.median(v) >= 165 else "male") for k, v in by.items()}


# ------------------------------------------------------------------ Groq cloud
GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions"


def _wav_bytes(samples: np.ndarray) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((np.clip(samples, -1, 1) * 32767).astype(np.int16).tobytes())
    return buf.getvalue()


def groq_transcribe_chunk(samples: np.ndarray, language: str, client=None) -> dict:
    import httpx

    key = settings.get("GROQ_API_KEY")
    if not key:
        raise PermanentError("GROQ_API_KEY is not configured")
    files = {"file": ("chunk.wav", _wav_bytes(samples), "audio/wav")}
    data = {"model": settings.get("GROQ_MODEL", "whisper-large-v3"), "response_format": "verbose_json",
            "temperature": "0"}
    if language and language != "auto":
        data["language"] = language

    def call():
        c = client or httpx.Client(timeout=120)
        try:
            r = c.post(GROQ_URL, headers={"Authorization": f"Bearer {key}"}, data=data, files=files)
        except httpx.HTTPError as e:
            raise RetryableError(str(e)) from e
        if r.status_code == 429 or r.status_code >= 500:
            raise RetryableError(f"Groq HTTP {r.status_code}")
        if r.status_code >= 400:
            raise PermanentError(f"Groq HTTP {r.status_code}: {r.text[:300]}")
        return r.json()

    return retry(call)


_GROQ_LANG = {"chinese": "zh", "english": "en", "japanese": "ja", "korean": "ko", "vietnamese": "vi", "thai": "th",
              "cantonese": "yue"}


def transcribe_groq(wav: Path, language: str, ckpt: Path, ctx: "JobContext | None" = None, client=None,
                    diarize: bool = True) -> list[dict]:
    """Group VAD chunks into ≤ 60 s requests (well under Groq's 25 MB limit)."""
    done = {}
    if ckpt.exists():
        for line in ckpt.read_text(encoding="utf-8").splitlines():
            d = json.loads(line)
            done[d["batch_start"]] = d["segments"]
    segs: list[dict] = []
    batch: list[tuple[float, np.ndarray]] = []

    def flush(out):
        if not batch:
            return
        b0 = round(batch[0][0], 3)
        if b0 in done:
            segs.extend(done[b0])
            batch.clear()
            return
        # concatenate with 0.3 s silence; keep a map back to original time
        gap = np.zeros(int(SR * 0.3), dtype=np.float32)
        pieces, offsets, cur = [], [], 0.0
        for st, sm in batch:
            offsets.append((cur, st, len(sm) / SR))
            pieces += [sm, gap]
            cur += len(sm) / SR + 0.3
        res = groq_transcribe_chunk(np.concatenate(pieces), language, client)
        lang = _GROQ_LANG.get(str(res.get("language", "")).lower(), str(res.get("language", ""))[:3])
        new = []
        for g in res.get("segments", []) or []:
            mid = (g["start"] + g["end"]) / 2
            for cs, orig, dur in offsets:
                if cs - 0.15 <= mid <= cs + dur + 0.15:
                    st = orig + max(0.0, g["start"] - cs)
                    en = orig + min(dur, g["end"] - cs)
                    if g.get("text", "").strip():
                        new.append({"start": round(st, 3), "end": round(max(en, st + 0.2), 3),
                                    "text": clean_text(g["text"]), "lang": lang or language, "f0": 0.0})
                    break
        out.write(json.dumps({"batch_start": b0, "segments": new}, ensure_ascii=False) + "\n")
        out.flush()
        segs.extend(new)
        batch.clear()

    with open(ckpt, "a", encoding="utf-8") as out:
        total = 0.0
        for st, sm in vad_segments(wav, ctx):
            if ctx is not None:
                ctx.check()
            batch.append((st, sm))
            total += len(sm) / SR
            if total >= 60:
                flush(out)
                total = 0.0
        flush(out)
    for s in segs:
        s.setdefault("speaker", "SPK_0")
    return segs


def transcribe(wav: Path, work: Path, engine: str = "", language: str = "auto", ctx: "JobContext | None" = None,
               diarize: bool = True, groq_client=None) -> tuple[list[dict], str, str]:
    """Return (segments, detected_language, engine_used)."""
    language = (language or "auto").lower()
    if language not in SUPPORTED_LANGS and language != "auto":
        raise PermanentError(f"Unsupported source language {language}")
    lang = language
    if language == "auto":
        if ctx:
            ctx.log("Detecting spoken language (Whisper LID)")
        lang = detect_language(wav) or "auto"
        if ctx:
            ctx.log(f"Detected language: {lang}")
    eng = choose_engine(engine, lang)
    work.mkdir(parents=True, exist_ok=True)
    ckpt = work / f"segments.{eng}.{lang}.jsonl"
    log.info("ASR engine=%s lang=%s", eng, lang)
    if eng == "groq":
        segs = transcribe_groq(wav, "" if lang == "auto" else lang, ckpt, ctx, groq_client, diarize)
    else:
        segs = transcribe_local(wav, eng, "" if lang == "auto" else lang, ckpt, ctx, diarize)
    if lang == "auto":
        votes: dict[str, float] = {}
        for s in segs:
            if s.get("lang"):
                votes[s["lang"]] = votes.get(s["lang"], 0) + s["end"] - s["start"]
        lang = max(votes, key=votes.get) if votes else ""
    return segs, lang, eng
