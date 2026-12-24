"""unpack.py ARCHIVE FOLDER MEMBER... - unpacks .tar.bz2 (tar.exe on Windows 10 cannot)."""
import sys
import tarfile

archive, folder, *members = sys.argv[1:]
want = set(members)
with tarfile.open(archive, "r|bz2") as t:
    for m in t:
        if m.name in want:
            print("   ", m.name.rsplit("/", 1)[-1], flush=True)
            t.extract(m, folder, filter="data")
            want.remove(m.name)
            if not want:
                break
if want:
    sys.exit(f"missing from {archive}: {sorted(want)}")
