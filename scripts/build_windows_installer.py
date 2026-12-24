"""Builds the zip that people install on Windows: python scripts/build_windows_installer.py out.zip

Only files tracked by git go in, so local keys, projects and models never do.
"""
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TOP = "AI-Movie-Studio-Khmer"
SETUP = ROOT / "installer" / "windows"


def main(out: str) -> None:
    tracked = subprocess.run(["git", "ls-files", "-z", "backend", "frontend"], cwd=ROOT, check=True,
                             capture_output=True).stdout.decode().split("\0")
    files = {f"app/{p}": ROOT / p for p in tracked if p}
    files["app/launcher.py"] = SETUP / "launcher.py"
    for name in ("install.ps1", "start.bat", "unpack.py", "requirements.lock.txt"):
        files[f"setup/{name}"] = SETUP / name
    for name in ("INSTALL.bat", "README-KHMER.txt"):
        files[name] = SETUP / name
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for name, path in sorted(files.items()):
            data = path.read_bytes()
            if path.suffix in (".bat", ".ps1", ".txt") and path.parent == SETUP:
                data = data.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
            if name == "README-KHMER.txt":
                data = b"\xef\xbb\xbf" + data  # so older Notepad shows Khmer
            z.writestr(f"{TOP}/{name}", data)
    print(f"{out}: {len(files)} files, {Path(out).stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    main(sys.argv[1])
