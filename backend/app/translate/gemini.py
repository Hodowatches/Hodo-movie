"""Minimal Gemini REST client (generateContent) with JSON output, images,
retry with exponential backoff on 429/5xx and removal of <think> blocks."""
from __future__ import annotations

import base64
import json
import re
from pathlib import Path
from typing import Any

import httpx

from ..config import settings
from ..util import PermanentError, RetryableError, retry

BASE = "https://generativelanguage.googleapis.com/v1beta"
_client: httpx.Client | None = None


def set_client(client: httpx.Client | None) -> None:
    """Tests inject an httpx.Client with a MockTransport here."""
    global _client
    _client = client


def _http() -> httpx.Client:
    global _client
    if _client is None:
        _client = httpx.Client(timeout=httpx.Timeout(180, connect=20))
    return _client


def configured() -> bool:
    return bool(settings.get("GEMINI_API_KEY"))


def model_name(vision: bool = False) -> str:
    if vision and settings.get("GEMINI_VISION_MODEL"):
        return settings.get("GEMINI_VISION_MODEL")
    return settings.get("GEMINI_MODEL", "gemini-4-hydrogen")


_THINK = re.compile(r"<(think|thought)>.*?</\1>", re.S | re.I)


def extract_json(text: str) -> Any:
    """Parse model JSON tolerantly: strips <think>, code fences, trailing commas."""
    text = _THINK.sub("", text or "").strip()
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip(), flags=re.M)
    start = min([i for i in (text.find("["), text.find("{")) if i >= 0], default=-1)
    if start > 0:
        text = text[start:]
    text = re.sub(r",\s*([\]}])", r"\1", text)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        # cut at last closing bracket
        for end in range(len(text), 0, -1):
            if text[end - 1] in "]}":
                try:
                    return json.loads(text[:end])
                except json.JSONDecodeError:
                    continue
        raise PermanentError("Gemini returned invalid JSON")


def generate(prompt: str, *, system: str = "", images: list[Path] | None = None, json_mode: bool = True,
             temperature: float = 0.4, vision: bool = False, should_stop=None) -> Any:
    key = settings.get("GEMINI_API_KEY")
    if not key:
        raise PermanentError("GEMINI_API_KEY is not configured (Settings → API keys)")
    parts: list[dict] = []
    for img in images or []:
        parts.append({"inline_data": {"mime_type": "image/jpeg", "data": base64.b64encode(Path(img).read_bytes()).decode()}})
    parts.append({"text": prompt})
    body: dict[str, Any] = {
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": {"temperature": temperature},
    }
    if json_mode:
        body["generationConfig"]["responseMimeType"] = "application/json"
    if system:
        body["systemInstruction"] = {"parts": [{"text": system}]}
    url = f"{BASE}/models/{model_name(vision or bool(images))}:generateContent"

    def call():
        try:
            r = _http().post(url, headers={"x-goog-api-key": key}, json=body)
        except httpx.HTTPError as e:
            raise RetryableError(f"network: {e}") from e
        if r.status_code == 429 or r.status_code >= 500:
            raise RetryableError(f"Gemini HTTP {r.status_code}")
        if r.status_code >= 400:
            raise PermanentError(f"Gemini HTTP {r.status_code}: {r.text[:400]}")
        data = r.json()
        try:
            cand = data["candidates"][0]
            text = "".join(p.get("text", "") for p in cand["content"]["parts"] if not p.get("thought"))
        except (KeyError, IndexError):
            reason = (data.get("promptFeedback") or {}).get("blockReason") or data.get("candidates", [{}])[0].get("finishReason")
            raise PermanentError(f"Gemini returned no text ({reason})")
        return extract_json(text) if json_mode else _THINK.sub("", text).strip()

    return retry(call, attempts=6, base=2.0, should_stop=should_stop)


def list_models() -> list[str]:
    key = settings.get("GEMINI_API_KEY")
    if not key:
        raise PermanentError("GEMINI_API_KEY is not configured")
    r = _http().get(f"{BASE}/models", headers={"x-goog-api-key": key}, params={"pageSize": 200})
    if r.status_code >= 400:
        raise PermanentError(f"Gemini HTTP {r.status_code}: {r.text[:300]}")
    return [m["name"].split("/", 1)[-1] for m in r.json().get("models", [])
            if "generateContent" in m.get("supportedGenerationMethods", [])]
