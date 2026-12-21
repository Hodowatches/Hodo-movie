"""End-to-end tests through the HTTP API with the real FFmpeg + SenseVoice/VAD
pipeline. External AI services are replaced by deterministic fakes:
Gemini → MockTransport, TTS → the offline ``test_tone`` provider."""
import time

import pytest
from fastapi.testclient import TestClient

from backend.app import storage
from backend.app.jobs import JobManager, Step, manager, register
from backend.app.main import app
from backend.app.video import media
from conftest import TEST_MOVIE

client = TestClient(app)


@pytest.fixture(scope="module", autouse=True)
def workers():
    manager.start(workers=2, auto_resume=False)
    yield


def run_job(pid, pipeline, params=None, timeout=900):
    r = client.post(f"/api/projects/{pid}/jobs", json={"pipeline": pipeline, "params": params or {}})
    assert r.status_code == 200, r.text
    job = manager.wait(r.json()["id"], timeout)
    assert job["status"] == "done", job
    return job


def upload(pid, path=TEST_MOVIE, chunk=1 << 20):
    data = path.read_bytes()
    off = 0
    while off < len(data):
        part = data[off:off + chunk]
        r = client.put(f"/api/projects/{pid}/upload", content=part,
                       headers={"x-upload-offset": str(off), "x-upload-total": str(len(data)), "x-file-name": path.name})
        assert r.status_code == 200, r.text
        off += len(part)
    assert r.json()["complete"]
    return r.json()


def test_upload_resume_offset_mismatch():
    pid = client.post("/api/projects", json={"name": "u", "mode": "dub"}).json()["id"]
    data = TEST_MOVIE.read_bytes()
    r = client.put(f"/api/projects/{pid}/upload", content=data[:1000],
                   headers={"x-upload-offset": "0", "x-upload-total": str(len(data)), "x-file-name": "m.mp4"})
    assert r.json() == {"received": 1000, "complete": False}
    # wrong offset → 409 with the server's position so the client can resume
    r = client.put(f"/api/projects/{pid}/upload", content=data[1000:2000],
                   headers={"x-upload-offset": "0", "x-upload-total": str(len(data)), "x-file-name": "m.mp4"})
    assert r.status_code == 409 and r.json()["received"] == 1000
    assert client.get(f"/api/projects/{pid}/upload").json()["received"] == 1000
    r = client.put(f"/api/projects/{pid}/upload", content=data[1000:],
                   headers={"x-upload-offset": "1000", "x-upload-total": str(len(data)), "x-file-name": "m.mp4"})
    assert r.json()["complete"] and r.json()["source"]["duration"] > 40


def test_reject_non_video():
    pid = client.post("/api/projects", json={"name": "x", "mode": "dub"}).json()["id"]
    r = client.put(f"/api/projects/{pid}/upload", content=b"hello",
                   headers={"x-upload-offset": "0", "x-upload-total": "5", "x-file-name": "evil.sh"})
    assert r.status_code == 400


def test_dub_end_to_end(gemini_mock):
    sid = client.post("/api/series", json={"name": "Test series"}).json()["id"]
    client.put(f"/api/series/{sid}", json={"characters": [
        {"original_name": "boy", "khmer_name": "ក្មេងប្រុស", "gender": "male", "age": "child", "role": "main",
         "relationships": "son of the chief", "voice": "child", "vocabulary": "បង, ពុក"}],
        "glossary": [{"source": "gold", "khmer": "មាស"}]})
    pid = client.post("/api/projects", json={"name": "Dub test", "mode": "dub", "series_id": sid,
                                             "settings": {"tts_provider": "test_tone", "resolution": 720}}).json()["id"]
    upload(pid)

    run_job(pid, "transcribe")
    p = client.get(f"/api/projects/{pid}").json()
    assert len(p["segments"]) == 6
    assert p["detected_lang"] == "zh" and p["asr_engine_used"] == "sensevoice"
    assert "开" in p["segments"][0]["text"] or "饭" in p["segments"][0]["text"]
    assert p["segments"][0]["speaker"] == p["segments"][-1]["speaker"]  # same speaker recognised twice
    assert len(p["speakers"]) >= 3

    # speaker → character mapping uses the character's voice
    char_id = client.get(f"/api/series/{sid}").json()["characters"][0]["id"]
    spk = p["segments"][1]["speaker"]
    client.put(f"/api/projects/{pid}/speakers", json={spk: {"character_id": char_id}})

    run_job(pid, "translate")
    p = client.get(f"/api/projects/{pid}").json()
    assert all(s["km"] and s["km_status"] in ("ok", "warn") for s in p["segments"])
    assert any("ក្មេងប្រុស" in c for c in gemini_mock)  # glossary injected

    # manual edit + Khmer gate on edit
    s0 = p["segments"][0]["id"]
    r = client.put(f"/api/projects/{pid}/segments", json=[{"id": s0, "km": "នេះជាអត្ថបទដែលបានកែដោយដៃ ហើយវាវែងណាស់" + " វែងណាស់" * 20}])
    assert r.status_code == 200
    assert next(s for s in r.json() if s["id"] == s0)["km_status"] == "edited"

    job = run_job(pid, "dub_from_text", {"layout": "16:9", "resolution": 720})
    p = client.get(f"/api/projects/{pid}").json()
    seg1 = next(s for s in p["segments"] if s["speaker"] == spk)
    assert seg1["tts"]["voice"] == "child"
    assert all(s.get("fit") for s in p["segments"])
    over = [s for s in p["segments"] if s["fit"]["status"] == "overflow"]
    assert over and over[0]["id"] == s0  # the long manual line is reported, not cut
    assert any("Shorten" in w for w in job["warnings"])

    ex = {e["name"] for e in client.get(f"/api/projects/{pid}/exports").json()}
    assert "dub_16x9_720p.mp4" in ex and "dub_km.srt" in ex
    info = media.probe(storage.exports_dir(pid) / "dub_16x9_720p.mp4")
    assert (info["width"], info["height"]) == (1280, 720) and info["has_audio"]
    assert abs(info["duration"] - p["source"]["duration"]) < 0.3

    # vertical 9:16 for TikTok/Reels with burned subtitles, and 1:1
    run_job(pid, "render_dub", {"layout": "9:16", "resolution": 720})
    info = media.probe(storage.exports_dir(pid) / "dub_9x16_720p.mp4")
    assert (info["width"], info["height"]) == (720, 1280)
    run_job(pid, "render_dub", {"layout": "1:1", "resolution": 720, "fit": "crop"})
    assert media.probe(storage.exports_dir(pid) / "dub_1x1_720p.mp4")["width"] == 720

    run_job(pid, "export_audio")
    files = client.post(f"/api/projects/{pid}/exports/text").json()["files"]
    ex = {e["name"] for e in client.get(f"/api/projects/{pid}/exports").json()}
    for f in ("dub_audio.mp3", "dub_audio.wav", "dub_voice_only.mp3", "music_effects_only.mp3", "original.srt",
              "transcript.json", "project.json"):
        assert f in ex, f
    assert "dialogue_km.txt" in files
    r = client.get(f"/api/projects/{pid}/media/exports/dub_km.srt")
    assert r.status_code == 200 and "-->" in r.text
    # path traversal blocked
    assert client.get(f"/api/projects/{pid}/media/exports/..%2Fproject.json").status_code == 404

    # regenerate a single line (cache reuse when nothing changed)
    r = client.post(f"/api/projects/{pid}/segments/{p['segments'][2]['id']}/tts")
    assert r.status_code == 200 and r.json()["cached"]

    # waveform for the timeline
    wf = client.get(f"/api/projects/{pid}/waveform?kind=mix&points=200").json()
    assert len(wf["peaks"]) > 100


def test_recap_end_to_end(gemini_mock):
    pid = client.post("/api/projects", json={"name": "Recap", "mode": "recap",
                                             "settings": {"tts_provider": "test_tone", "narration_style": "action"}}).json()["id"]
    upload(pid)
    client.post(f"/api/projects/{pid}/assets", data={"kind": "logo"},
                files={"file": ("logo.png", _png(), "image/png")})
    job = run_job(pid, "recap_analyze")
    p = client.get(f"/api/projects/{pid}").json()
    assert len(p["scenes"]) >= 6
    rc = p["recap"]
    kinds = [b["kind"] for b in rc["blocks"]]
    assert kinds[0] == "hook" and len(rc["blocks"]) == 3  # invented block (scene 999) dropped
    assert any("dropped" in w for w in job["warnings"])
    assert all(999 not in b["scene_ids"] for b in rc["blocks"])
    assert any("action" in c.lower() for c in gemini_mock if "Write the recap" in c)

    # user edits narration before export
    blocks = rc["blocks"]
    blocks[1]["text_km"] = "តួអង្គបាននិយាយអំពីម៉ោងបើកហាង។"
    client.put(f"/api/projects/{pid}/recap", json={"blocks": blocks})

    run_job(pid, "recap_render", {"layout": "9:16", "resolution": 720})
    p = client.get(f"/api/projects/{pid}").json()
    for b in p["recap"]["blocks"]:
        assert b["clips"] and b["tts"]
        assert sum(c["end"] - c["start"] for c in b["clips"]) + 0.5 >= b["tts"]["duration"] or b["clip_shortfall"] >= 0
    out = storage.exports_dir(pid) / "recap_9x16_720p.mp4"
    info = media.probe(out)
    assert (info["width"], info["height"]) == (720, 1280)
    nar = sum(b["tts"]["duration"] for b in p["recap"]["blocks"])
    assert info["duration"] >= nar  # narration never cut
    ex = {e["name"] for e in client.get(f"/api/projects/{pid}/exports").json()}
    assert {"recap_km.srt", "recap_script.txt"} <= ex
    run_job(pid, "export_audio")


def test_job_pause_resume_cancel_and_recovery(tmp_path):
    progress = {"n": 0}

    def slow(ctx, params):
        for i in range(progress["n"], 30):
            ctx.check()
            progress["n"] = i + 1
            ctx.progress((i + 1) / 30)
            time.sleep(0.02)

    register("_slow", [Step("slow", slow)])
    pid = client.post("/api/projects", json={"name": "j", "mode": "dub"}).json()["id"]
    j = manager.submit(pid, "_slow")
    while progress["n"] < 5:
        time.sleep(0.01)
    manager.pause(j["id"])
    for _ in range(200):
        if manager.get(j["id"])["status"] == "paused":
            break
        time.sleep(0.01)
    assert manager.get(j["id"])["status"] == "paused"
    at = progress["n"]
    assert 5 <= at < 30
    # second job for the same project is refused while paused
    with pytest.raises(RuntimeError):
        manager.submit(pid, "_slow")
    manager.resume(j["id"])
    assert manager.wait(j["id"], 30)["status"] == "done"
    assert progress["n"] == 30  # continued, not restarted from 0

    progress["n"] = 0
    j2 = manager.submit(pid, "_slow")
    while progress["n"] < 3:
        time.sleep(0.01)
    manager.cancel(j2["id"])
    assert manager.wait(j2["id"], 30)["status"] == "cancelled"

    # recovery: a job persisted as running is marked interrupted on restart
    from backend.app.util import write_json

    write_json(manager.dir / "jfake.json", {"id": "jfake", "project_id": pid, "pipeline": "_slow", "status": "running",
                                            "progress": 0.4, "created": time.time(), "params": {}})
    m2 = JobManager()
    m2.jobs = {}
    m2.start(workers=1, auto_resume=False)
    assert m2.get("jfake")["status"] == "interrupted"


def test_settings_never_expose_secrets():
    r = client.put("/api/settings", json={"GEMINI_API_KEY": "super-secret-value", "GEMINI_MODEL": "gemini-2.5-flash"})
    assert r.status_code == 200
    body = client.get("/api/system").text + client.get("/api/settings").text
    assert "super-secret-value" not in body
    assert client.get("/api/settings").json()["keys"]["GEMINI_API_KEY"] is True
    client.put("/api/settings", json={"GEMINI_API_KEY": ""})
    assert client.get("/api/settings").json()["keys"]["GEMINI_API_KEY"] is False


def test_app_token(monkeypatch):
    from backend.app.config import settings

    monkeypatch.setattr(settings, "app_token", "pw")
    assert client.get("/api/projects").status_code == 401
    assert client.get("/api/projects", headers={"x-app-token": "pw"}).status_code == 200
    assert client.get("/api/health").status_code == 200


def test_glossary_suggest_filters_invented_names(gemini_mock):
    pid = next(p["id"] for p in client.get("/api/projects").json() if p["name"] == "Dub test")
    r = client.post(f"/api/projects/{pid}/glossary/suggest")
    assert r.status_code == 200
    names = [c["original_name"] for c in r.json()["characters"]]
    assert "boy" in names and "Dragon King" not in names


def _png():
    import struct
    import zlib

    raw = b"".join(b"\x00" + b"\xff\x00\x00\x80" * 32 for _ in range(32))

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)

    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 32, 32, 8, 6, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")
