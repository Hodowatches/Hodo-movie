"""Real Microsoft Edge-TTS call (needs internet). Run with: EDGE_TTS_TEST=1 pytest tests/test_edge_network.py"""
import os

import pytest

from backend.app.tts import engine as tts

pytestmark = pytest.mark.skipif(os.environ.get("EDGE_TTS_TEST") != "1", reason="set EDGE_TTS_TEST=1 to call Edge-TTS")


@pytest.mark.parametrize("voice", ["km-KH-PisethNeural", "km-KH-SreymomNeural"])
def test_edge_khmer_voice(tmp_path, voice):
    r = tts.synthesize("សួស្តី! តើអ្នកសុខសប្បាយទេ?", voice, tmp_path, provider="edge")
    assert r["duration"] > 0.8
