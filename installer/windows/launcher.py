"""Starts the installed studio and opens it in the browser.

Installed layout:  <root>/{app,python,ffmpeg,models,data}/ and <root>/start.bat
An update replaces app/ only, so projects and keys in data/ are kept.
"""
from __future__ import annotations

import json
import os
import socket
import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

APP = Path(__file__).resolve().parent
ROOT = APP.parent
PORTS = range(8000, 8011)
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # never send localhost through a proxy


def studio_at(port: int) -> bool:
    try:
        with _opener.open(f"http://127.0.0.1:{port}/api/health", timeout=2) as r:
            return json.load(r).get("app") == "ai-movie-studio-khmer"
    except (OSError, ValueError, AttributeError):
        return False


def is_free(port: int) -> bool:
    with socket.socket() as s:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            s.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        try:
            s.bind(("127.0.0.1", port))
        except OSError:
            return False
    return True


def main() -> int:
    show = "--no-browser" not in sys.argv
    free = None
    for port in PORTS:
        if is_free(port):
            free = free or port
        elif studio_at(port):
            print(f"The studio is already running: http://127.0.0.1:{port}")
            if show:
                webbrowser.open(f"http://127.0.0.1:{port}")
            return 0
    if free is None:
        print("Could not start: ports 8000-8010 are all in use. Restart the computer and try again.")
        return 1

    exe = ".exe" if os.name == "nt" else ""
    os.environ["DATA_DIR"] = str(ROOT / "data")
    os.environ["MODELS_DIR"] = str(ROOT / "models")
    for name in ("ffmpeg", "ffprobe"):
        tool = ROOT / "ffmpeg" / (name + exe)
        if tool.exists():
            os.environ[name.upper()] = str(tool)
    os.chdir(APP)
    sys.path.insert(0, str(APP))

    url = f"http://127.0.0.1:{free}"
    print("=" * 60)
    print("  AI Movie Studio Khmer")
    print(f"  Open in Edge or Chrome:  {url}")
    print("  KEEP THIS WINDOW OPEN while you work.")
    print("  To stop the studio, close this window.")
    print("=" * 60, flush=True)

    def open_when_ready() -> None:
        for _ in range(240):
            if studio_at(free):
                webbrowser.open(url)
                return
            time.sleep(0.5)

    if show:
        threading.Thread(target=open_when_ready, daemon=True).start()
    import uvicorn

    uvicorn.run("backend.app.main:app", host="127.0.0.1", port=free, log_level="warning")
    return 0


if __name__ == "__main__":
    sys.exit(main())
