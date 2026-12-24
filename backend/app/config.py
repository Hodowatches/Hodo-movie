"""Application settings.

All credentials come from environment variables or from a private
``data/secrets.env`` file that the Settings page writes. Secrets are never
sent to the browser; the API only reports whether a key is configured.
"""
from __future__ import annotations

import os
import re
import threading
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

SECRET_KEYS = ("GEMINI_API_KEY", "GROQ_API_KEY", "AZURE_SPEECH_KEY")
PUBLIC_KEYS = (
    "AZURE_SPEECH_REGION",
    "GEMINI_MODEL",
    "GEMINI_VISION_MODEL",
    "ASR_ENGINE",
    "TTS_PROVIDER",
    "MAX_CONCURRENT_JOBS",
    "TTS_WORKERS",
    "TRANSLATE_WORKERS",
    "MAX_ATEMPO",
)

_lock = threading.Lock()


def _read_env_file(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    if not path.exists():
        return out
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        v = v.strip()
        if v[:1] in ('"', "'") and v[:1] in v[1:]:
            v = v[1 : v.index(v[0], 1)]  # quoted value: keep everything inside the quotes
        else:
            v = re.split(r"\s+#", v, maxsplit=1)[0].strip()  # drop an inline "  # comment"
        out[k.strip()] = v
    return out


@dataclass
class Settings:
    data_dir: Path = field(default_factory=lambda: Path(os.environ.get("DATA_DIR", ROOT / "data")))
    models_dir: Path = field(default_factory=lambda: Path(os.environ.get("MODELS_DIR", ROOT / "models")))
    frontend_dir: Path = ROOT / "frontend"
    fonts_dir: Path = ROOT / "frontend" / "fonts"
    ffmpeg: str = os.environ.get("FFMPEG", "ffmpeg")
    ffprobe: str = os.environ.get("FFPROBE", "ffprobe")
    # Optional shared password for cloud deployments (header X-App-Token or ?token=)
    app_token: str = os.environ.get("APP_TOKEN", "")

    def __post_init__(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self._values: dict[str, str] = {}
        self.reload()

    @property
    def secrets_file(self) -> Path:
        return self.data_dir / "secrets.env"

    def reload(self) -> None:
        with _lock:
            vals = _read_env_file(ROOT / ".env")
            vals.update(_read_env_file(self.secrets_file))
            for k in SECRET_KEYS + PUBLIC_KEYS:
                if os.environ.get(k):
                    vals.setdefault(k, os.environ[k])
                    # real environment variables win over files
                    vals[k] = os.environ[k]
            self._values = vals

    def get(self, key: str, default: str = "") -> str:
        return self._values.get(key, default) or default

    def get_int(self, key: str, default: int) -> int:
        try:
            return int(self.get(key, str(default)))
        except ValueError:
            return default

    def get_float(self, key: str, default: float) -> float:
        try:
            return float(self.get(key, str(default)))
        except ValueError:
            return default

    def update(self, values: dict[str, str]) -> None:
        """Persist settings to data/secrets.env (mode 600). Empty string removes a key."""
        with _lock:
            current = _read_env_file(self.secrets_file)
            for k, v in values.items():
                if k not in SECRET_KEYS + PUBLIC_KEYS:
                    continue
                if v is None:
                    continue
                if v == "":
                    current.pop(k, None)
                else:
                    current[k] = str(v).replace("\n", "")
            tmp = self.secrets_file.with_suffix(".tmp")
            tmp.write_text("".join(f"{k}={v}\n" for k, v in current.items()), encoding="utf-8")
            try:
                os.chmod(tmp, 0o600)
            except OSError:
                pass
            os.replace(tmp, self.secrets_file)
        self.reload()

    def public_view(self) -> dict:
        return {
            "keys": {k: bool(self.get(k)) for k in SECRET_KEYS},
            "values": {k: self.get(k) for k in PUBLIC_KEYS},
            "defaults": {
                "GEMINI_MODEL": "gemini-4-hydrogen",
                "ASR_ENGINE": "sensevoice",
                "TTS_PROVIDER": "edge",
                "MAX_CONCURRENT_JOBS": "2",
                "TTS_WORKERS": "4",
                "TRANSLATE_WORKERS": "4",
                "MAX_ATEMPO": "1.6",
            },
        }


settings = Settings()
