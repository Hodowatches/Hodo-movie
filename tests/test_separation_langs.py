"""Vocal removal (Spleeter) and Vietnamese/Thai recognition with local models."""
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from backend.app import separation
from backend.app.asr import engine
from backend.app.video import media
from conftest import ROOT, TEST_MOVIE

MEDIA = ROOT / "tests" / "media"


def _rms(x, sr, a, b):
    return float(np.sqrt(np.mean(x[int(a * sr):int(b * sr)] ** 2)))


@pytest.mark.skipif(not separation.available()["spleeter"], reason="spleeter model not installed")
def test_spleeter_removes_voice_keeps_music_chunked_and_resumable(tmp_path, monkeypatch):
    monkeypatch.setattr(separation, "CHUNK", 10.0)  # force several chunks + crossfades
    bg = media.extract_bg_audio(TEST_MOVIE, tmp_path / "bg.wav")
    out = separation.separate(bg, tmp_path / "music.wav", tmp_path / "work", "spleeter")
    a, sr = sf.read(str(bg), dtype="float32")
    m, sr2 = sf.read(str(out), dtype="float32")
    assert sr == sr2 == 48000
    assert abs(len(a) - len(m)) < sr * 0.05  # length preserved
    a, m = a.mean(axis=1), m.mean(axis=1)
    # speech at 2.3–6.6 s is reduced by > 15 dB; the music-only part (0–2 s) stays
    assert _rms(m, sr, 2.5, 6.5) < _rms(a, sr, 2.5, 6.5) / 5.6
    assert abs(_rms(m, sr, 0.2, 2.0) - _rms(a, sr, 0.2, 2.0)) < 0.002
    # no click at the 10 s / 20 s chunk joins
    for t in (10.0, 20.0, 30.0):
        seg = m[int((t - 0.05) * sr):int((t + 0.05) * sr)]
        assert np.max(np.abs(np.diff(seg))) < 0.05


def test_separation_resume_uses_checkpoints(tmp_path, monkeypatch):
    calls = []

    class Fake:
        def process(self, sr, samples):
            calls.append(samples.shape[1])

            class S:
                def __init__(self, d):
                    self.data = d

            class O:
                stems = [S(samples * 0), S(samples * 0.5)]

            return O()

    monkeypatch.setattr(separation, "CHUNK", 10.0)
    monkeypatch.setattr(separation, "_separator", lambda e: Fake())
    bg = media.extract_bg_audio(TEST_MOVIE, tmp_path / "bg.wav")
    work = tmp_path / "w"
    # simulate an interruption after 2 chunks: create checkpoints manually by running partially
    import itertools

    orig = separation._accompaniment
    n = itertools.count()

    def flaky(sep, chunk):
        if next(n) == 2:
            raise InterruptedError("stop")
        return orig(sep, chunk)

    monkeypatch.setattr(separation, "_accompaniment", flaky)
    with pytest.raises(InterruptedError):
        separation.separate(bg, tmp_path / "m.wav", work, "spleeter")
    assert len(list(work.glob("chunk_*.npy"))) == 2
    monkeypatch.setattr(separation, "_accompaniment", orig)
    before = len(calls)
    separation.separate(bg, tmp_path / "m.wav", work, "spleeter")
    assert len(calls) - before == 3  # 5 chunks total, 2 reused
    m, sr = sf.read(str(tmp_path / "m.wav"), dtype="float32")
    a, _ = sf.read(str(bg), dtype="float32")
    assert np.allclose(m[sr * 3:sr * 4], a[sr * 3:sr * 4] * 0.5, atol=2e-3)  # gain 0.5 everywhere, joins included
    assert np.allclose(m[int(sr * 9.5):int(sr * 10.5)], a[int(sr * 9.5):int(sr * 10.5)] * 0.5, atol=2e-3)


@pytest.mark.skipif(not engine.find_whisper() or engine.find_whisper()[0] == "tiny", reason="needs Whisper small or larger")
@pytest.mark.parametrize("lang,file,words", [
    ("vi", "speech_vi.wav", ["Xin chào", "chợ", "quay lại"]),
    ("th", "speech_th.wav", ["สวัสดีครับ", "ทะเล", "ไม่เชื่อ"]),
])
def test_vietnamese_thai_auto_detect(tmp_path, lang, file, words):
    segs, detected, eng = engine.transcribe(MEDIA / file, tmp_path / "asr", engine="sensevoice", language="auto")
    assert detected == lang and eng == "whisper"  # SenseVoice has no vi/th → switched automatically
    text = " ".join(s["text"] for s in segs)
    for w in words:
        assert w in text
    assert len({s["speaker"] for s in segs}) == 2  # two different TTS voices
