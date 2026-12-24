import json
import re
import time
import wave
from pathlib import Path

import httpx
import numpy as np
import pytest

from backend.app import sync
from backend.app.translate import gemini, khmer, translator
from backend.app.util import PermanentError, RetryableError, retry
from backend.app.video import subtitles


# ---------------------------------------------------------------- Khmer gate
def test_khmer_gate_accepts_clean_khmer():
    assert khmer.validate("សួស្តី បងប្រុស! តើបងសុខសប្បាយទេ?") == []


@pytest.mark.parametrize("text,code", [
    ("老板 សួស្តី", "cjk_chars"),
    ("สวัสดี សួស្តី", "thai_chars"),
    ("Xin chào bạn", "no_khmer"),
    ("đi សួស្តី", "vietnamese_chars"),
    ("", "empty"),
])
def test_khmer_gate_rejects(text, code):
    assert any(i.startswith(code) for i in khmer.validate(text))


def test_khmer_gate_latin_names_whitelist():
    assert khmer.validate("លោក John មកហើយ") == ["latin_words:John"]
    assert khmer.validate("លោក John មកហើយ", {"John"}) == []
    assert not khmer.blocking(["latin_words:John"])


def test_autofix():
    assert khmer.autofix('<think>hmm</think> "Khmer: សួស្តី ។"') == "សួស្តី។"


# ---------------------------------------------------------------- subtitles
def test_srt_roundtrip_and_wrap():
    cues = [{"start": 1.0, "end": 2.5, "text": "សួស្តី"}, {"start": 3661.123, "end": 3662, "text": "ជំរាបសួរ"}]
    srt = subtitles.to_srt(cues)
    assert "01:01:01,123 --> 01:01:02,000" in srt
    back = subtitles.parse_srt(srt)
    assert [c["text"] for c in back] == ["សួស្តី", "ជំរាបសួរ"]
    assert abs(back[1]["start"] - 3661.123) < 1e-6
    long = "ខ្ញុំស្រឡាញ់អ្នកខ្លាំងណាស់ហើយខ្ញុំនឹងមិនបោះបង់អ្នកឡើយទោះបីជាមានរឿងអ្វីកើតឡើងក៏ដោយ"
    wrapped = subtitles.wrap_khmer(long, 20)
    assert "\n" in wrapped
    # never splits a coeng (subscript) cluster
    for line in wrapped.split("\n"):
        assert not line.startswith("\u17D2") and not line.endswith("\u17D2")
    assert wrapped.replace("\n", "") == long


def test_ass_contains_font_and_events():
    ass = subtitles.to_ass([{"start": 0, "end": 1, "text": "សួស្តី"}], 1080, 1920, {"font_size": 46})
    assert "Kantumruy Pro" in ass and "PlayResY: 1920" in ass and "Dialogue: 0,0:00:00.00,0:00:01.00" in ass


# ---------------------------------------------------------------- retry
def test_retry_backoff_then_success():
    n = {"i": 0}
    sleeps = []

    def f():
        n["i"] += 1
        if n["i"] < 3:
            raise RetryableError("429")
        return "ok"

    assert retry(f, attempts=5, sleep=sleeps.append) == "ok"
    assert len(sleeps) == 2


def test_retry_gives_up_and_permanent_not_retried():
    with pytest.raises(PermanentError):
        retry(lambda: (_ for _ in ()).throw(RetryableError("x")), attempts=3, sleep=lambda s: None)
    calls = []

    def g():
        calls.append(1)
        raise PermanentError("bad key")

    with pytest.raises(PermanentError):
        retry(g, sleep=lambda s: None)
    assert len(calls) == 1


# ---------------------------------------------------------------- gemini / translation
def test_extract_json_tolerant():
    assert gemini.extract_json('<think>x</think>```json\n[{"id": 1, "km": "ក"},]\n```') == [{"id": 1, "km": "ក"}]


def test_translation_keeps_timestamps_and_repairs(gemini_mock):
    segs = [{"id": f"s{i}", "start": i * 2.0, "end": i * 2.0 + 1.5, "speaker": "SPK_0", "text": f"line {i}"} for i in range(30)]
    original_times = [(s["start"], s["end"]) for s in segs]
    series = {"characters": [{"id": "c1", "original_name": "林凡", "khmer_name": "លីន ហ្វាន", "gender": "male"}],
              "glossary": [{"source": "老板", "khmer": "ថៅកែ"}]}
    stats = translator.translate_segments(segs, "zh", series, {})
    assert [(s["start"], s["end"]) for s in segs] == original_times  # zero drift
    assert all(s["km"] and s["km_status"] == "ok" for s in segs)
    assert stats["repaired"] == 1 and stats["failed"] == 0
    assert segs[0]["km"] == "ប្រយោគដែលបានកែរួច"
    # glossary injected into the prompt, chunked by 25
    assert any("លីន ហ្វាន" in c for c in gemini_mock)
    assert sum(1 for c in gemini_mock if "Translate these lines" in c) == 2
    # timestamps never sent to the model
    assert not any('"start"' in c for c in gemini_mock)


def test_gemini_retries_on_429(monkeypatch):
    from backend.app.config import settings

    monkeypatch.setitem(settings._values, "GEMINI_API_KEY", "k")
    n = {"i": 0}

    def h(req):
        n["i"] += 1
        if n["i"] == 1:
            return httpx.Response(429, json={})
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": "[1]"}]}}]})

    monkeypatch.setattr("backend.app.util.random.uniform", lambda a, b: 0.0)
    gemini.set_client(httpx.Client(transport=httpx.MockTransport(h)))
    try:
        assert gemini.generate("x") == [1]
        assert n["i"] == 2
    finally:
        gemini.set_client(None)


# ---------------------------------------------------------------- sync
def _tone(path: Path, dur: float, sr=48000):
    t = np.arange(int(sr * dur)) / sr
    y = (0.3 * np.sin(2 * np.pi * 220 * t) * 32767).astype(np.int16)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(y.tobytes())
    return path


def test_plan_fit_tempo_extend_overflow(tmp_path):
    segs = [
        {"id": "a", "start": 0.0, "end": 1.0, "tts": {"duration": 1.5}},   # uses following silence
        {"id": "b", "start": 2.0, "end": 3.0, "tts": {"duration": 1.3}},   # needs tempo (next at 3.0)
        {"id": "c", "start": 3.0, "end": 4.0, "tts": {"duration": 3.0}},   # cannot fit → overflow
        {"id": "d", "start": 4.5, "end": 5.0, "tts": {"duration": 0.4}},
    ]
    warns = sync.plan_fit(segs, 10.0, max_tempo=1.6)
    f = {s["id"]: s["fit"] for s in segs}
    assert f["a"]["tempo"] == 1.0 and f["a"]["status"] == "extended"
    assert 1.0 < f["b"]["tempo"] <= 1.6 and f["b"]["status"] == "tempo"
    assert f["c"]["tempo"] == 1.6 and f["c"]["status"] == "overflow"
    assert [w["id"] for w in warns] == ["c"]
    assert f["d"]["status"] == "ok"


def test_vo_track_no_truncation_and_tempo(tmp_path):
    a = _tone(tmp_path / "a.wav", 2.0)
    fast = sync.apply_tempo(a, 1.25, tmp_path)
    assert abs(sync.wav_duration(fast) - 1.6) < 0.03
    out = sync.build_vo_track([(0.5, a, 1.0), (1.0, fast, 1.0)], 2.0, tmp_path / "vo.wav")
    # track is long enough to contain the full overlapping clip (start 1.0 + 1.6 s)
    assert sync.wav_duration(out) >= 2.6


def test_source_overlap_flag():
    segs = [{"id": "a", "start": 0, "end": 2}, {"id": "b", "start": 1.5, "end": 3}]
    sync.plan_fit(segs, 5)
    assert "source_overlap" in segs[0]["flags"]


# ---------------------------------------------------------------- ASR with mocked Groq
def test_groq_transcription_mocked(tmp_path, monkeypatch):
    from backend.app.asr import engine
    from backend.app.config import settings
    from backend.app.video import media
    from conftest import TEST_MOVIE

    monkeypatch.setitem(settings._values, "GROQ_API_KEY", "k")
    wav = media.extract_asr_audio(TEST_MOVIE, tmp_path / "a.wav")
    seen = []

    def h(req):
        seen.append(req)
        assert req.headers["authorization"] == "Bearer k"
        return httpx.Response(200, json={"language": "chinese", "segments": [{"start": 0.0, "end": 2.0, "text": "你好"}]})

    segs = engine.transcribe_groq(wav, "", tmp_path / "g.jsonl", client=httpx.Client(transport=httpx.MockTransport(h)))
    assert segs and segs[0]["text"] == "你好" and segs[0]["lang"] == "zh"
    assert segs[0]["start"] > 1.5  # mapped back to the first VAD chunk's real position
    # checkpoint: second run makes no new requests
    n = len(seen)
    engine.transcribe_groq(wav, "", tmp_path / "g.jsonl", client=httpx.Client(transport=httpx.MockTransport(h)))
    assert len(seen) == n


def test_azure_tts_mocked(tmp_path, monkeypatch):
    from backend.app.config import settings
    from backend.app.tts import engine as tts

    monkeypatch.setitem(settings._values, "AZURE_SPEECH_KEY", "k")
    monkeypatch.setitem(settings._values, "AZURE_SPEECH_REGION", "southeastasia")
    _tone(tmp_path / "src.wav", 1.0)
    body = (tmp_path / "src.wav").read_bytes()
    seen = []

    def h(req):
        seen.append(req.content.decode())
        assert "southeastasia.tts.speech.microsoft.com" in str(req.url)
        return httpx.Response(200, content=body)

    tts.set_azure_client(httpx.Client(transport=httpx.MockTransport(h)))
    try:
        r = tts.synthesize("សួស្តី <ok>", "sreymom-bright", tmp_path / "out", provider="azure", rate=10)
    finally:
        tts.set_azure_client(None)
    assert abs(r["duration"] - 1.0) < 0.02
    assert 'name="km-KH-SreymomNeural"' in seen[0] and "&lt;ok&gt;" in seen[0] and 'pitch="+12Hz"' in seen[0]
    assert 'rate="+15%"' in seen[0]
    # cached on second call
    assert tts.synthesize("សួស្តី <ok>", "sreymom-bright", tmp_path / "out", provider="azure", rate=10)["cached"]


def test_video_cutter_is_served_and_can_read_ranges():
    from fastapi.testclient import TestClient

    from backend.app import storage
    from backend.app.main import app

    c = TestClient(app)
    assert c.get("/").headers["cache-control"] == "no-cache"
    page = c.get("/cutter/index.html").text
    for name in re.findall(r'(?:src|href)="([\w.-]+\.(?:js|css))"', page):
        assert c.get(f"/cutter/{name}").status_code == 200, name
    assert c.get("/cutter/licenses/ffmpeg-LGPL-2.1.txt").status_code == 200
    pid = c.post("/api/projects", json={"name": "x"}).json()["id"]
    (storage.exports_dir(pid) / "a.mp4").write_bytes(bytes(range(100)))
    r = c.get(f"/api/projects/{pid}/media/exports/a.mp4", headers={"Range": "bytes=10-19"})
    assert r.status_code == 206 and r.content == bytes(range(10, 20))
    assert r.headers["content-range"] == "bytes 10-19/100"


def test_write_json_same_file_from_many_threads(tmp_path):
    from concurrent.futures import ThreadPoolExecutor

    from backend.app.util import read_json, write_json

    f = tmp_path / "job.json"
    write_json(f, {"n": -1})

    def work(n):
        for _ in range(20):
            write_json(f, {"n": n, "pad": "x" * 5000})
            assert "n" in read_json(f)

    with ThreadPoolExecutor(8) as ex:
        list(ex.map(work, range(8)))
    assert [p.name for p in tmp_path.iterdir()] == ["job.json"]
