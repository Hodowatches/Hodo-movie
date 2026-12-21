import json
import os
import re
import sys
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
_tmp = tempfile.mkdtemp(prefix="aimovie_test_")
os.environ["DATA_DIR"] = _tmp
os.environ["AIMOVIE_NO_WORKERS"] = "1"
for k in ("GEMINI_API_KEY", "GROQ_API_KEY", "AZURE_SPEECH_KEY", "APP_TOKEN"):
    os.environ.pop(k, None)

import httpx  # noqa: E402

TEST_MOVIE = ROOT / "tests" / "media" / "test_movie.mp4"


def fake_gemini_handler(calls: list):
    """Deterministic stand-in for the Gemini REST API (no network, no key)."""

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        text = body["contents"][0]["parts"][-1]["text"]
        calls.append(text)
        if "failed validation" in text:
            items = json.loads(text[text.index("["):])
            out = [{"id": i["id"], "km": "ប្រយោគដែលបានកែរួច"} for i in items]
        elif "Translate these lines" in text:
            items = json.loads(text.split("Translate these lines:\n", 1)[1])
            out = []
            for n, i in enumerate(items):
                km = f"នេះជាការបកប្រែលេខ {i['id']}"
                if n == 0 and len(calls) == 1:
                    km = "老板 ការបកប្រែខុស"  # contains CJK → must be repaired by the gate
                out.append({"id": i["id"], "km": km})
        elif "Write the recap" in text:
            ids = [int(x) for x in re.findall(r"scene (\d+) \[", text)]
            out = {
                "title_km": "សង្ខេបរឿងសាកល្បង",
                "summary_en": "test",
                "hook": {"text_km": "តើមានអ្វីកើតឡើង? សូមតាមដាន។", "scene_ids": [ids[-1]], "evidence": "frame"},
                "blocks": [
                    {"text_km": "ដំបូង តួអង្គនិយាយអំពីម៉ោងបើក។", "scene_ids": [ids[0]], "evidence": "dialogue"},
                    {"text_km": "បន្ទាប់មក មេភូមិហៅក្មេងប្រុសម្នាក់។ គាត់ឲ្យមាស។", "scene_ids": [ids[1], 999], "evidence": "dialogue"},
                    {"text_km": "ឈុតនេះមិនមានក្នុងរឿងទេ។", "scene_ids": [999], "evidence": "none"},
                ],
            }
        elif "named characters" in text:
            out = {"characters": [{"original_name": "boy", "khmer_name": "ក្មេងប្រុស", "gender": "male"},
                                  {"original_name": "Dragon King", "khmer_name": "ស្ដេចនាគ"}], "glossary": []}
        else:
            out = []
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": json.dumps(out, ensure_ascii=False)}]}}]})

    return handler


@pytest.fixture
def gemini_mock(monkeypatch):
    from backend.app.config import settings
    from backend.app.translate import gemini

    calls: list = []
    monkeypatch.setitem(settings._values, "GEMINI_API_KEY", "test-key")
    gemini.set_client(httpx.Client(transport=httpx.MockTransport(fake_gemini_handler(calls))))
    yield calls
    gemini.set_client(None)
