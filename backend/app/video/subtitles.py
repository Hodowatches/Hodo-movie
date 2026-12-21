"""SRT / ASS / JSON subtitle generation with Khmer-aware line wrapping."""
from __future__ import annotations

import re
from pathlib import Path

from ..util import fmt_ts, parse_ts

COENG = "\u17D2"
_KH_BASE = re.compile(r"[\u1780-\u17B3]")


def _clusters(text: str) -> list[str]:
    """Split into orthographic clusters (base consonant/vowel + dependent signs + coeng subscripts)."""
    out: list[str] = []
    for ch in text:
        if out and (not _KH_BASE.match(ch) or out[-1].endswith(COENG)):
            out[-1] += ch
        else:
            out.append(ch)
    return out


def wrap_khmer(text: str, max_chars: int = 28, max_lines: int = 2) -> str:
    """Wrap at spaces / U+200B when possible, otherwise between clusters, with balanced line lengths."""
    text = re.sub(r"\s+", " ", (text or "").strip())
    if len(text) <= max_chars:
        return text
    first = _wrap(text, max_chars)
    n = first.count("\n") + 1
    target = -(-len(text) // n) + 2
    for width in range(target, max_chars + 1):
        cand = _wrap(text, width)
        if cand.count("\n") + 1 <= n:
            return cand
    return first


def _wrap(text: str, max_chars: int) -> str:
    tokens = re.split(r"([ \u200b])", text)
    words = [t for t in tokens if t not in (" ", "\u200b", "")]
    lines: list[str] = []
    cur = ""
    for w in words:
        if len(w) > max_chars:  # very long unspaced Khmer run → break by clusters
            if cur:
                cur += " "
            for c in _clusters(w):
                if len(cur) + len(c) > max_chars and cur:
                    lines.append(cur)
                    cur = ""
                cur += c
            continue
        cand = (cur + " " + w).strip() if cur else w
        if len(cand) > max_chars and cur:
            lines.append(cur)
            cur = w
        else:
            cur = cand
    if cur:
        lines.append(cur)
    # long lines are allowed to take a third line rather than be cut
    return "\n".join(lines)


def to_srt(cues: list[dict], key: str = "text") -> str:
    out = []
    n = 0
    for c in cues:
        txt = (c.get(key) or "").strip()
        if not txt:
            continue
        n += 1
        out.append(f"{n}\n{fmt_ts(c['start'])} --> {fmt_ts(c['end'])}\n{txt}\n")
    return "\n".join(out)


def parse_srt(text: str) -> list[dict]:
    cues = []
    for block in re.split(r"\n\s*\n", text.replace("\r", "").strip()):
        lines = block.strip().split("\n")
        for i, line in enumerate(lines):
            if "-->" in line:
                a, b = [x.strip().split(" ")[0] for x in line.split("-->")]
                cues.append({"start": parse_ts(a), "end": parse_ts(b), "text": "\n".join(lines[i + 1:]).strip()})
                break
    return cues


def _ass_color(hex_color: str, alpha: int = 0) -> str:
    h = (hex_color or "#FFFFFF").lstrip("#")
    if len(h) != 6:
        h = "FFFFFF"
    r, g, b = h[0:2], h[2:4], h[4:6]
    return f"&H{alpha:02X}{b}{g}{r}".upper()


def _ass_time(t: float) -> str:
    t = max(0.0, t)
    cs = int(round(t * 100))
    h, cs = divmod(cs, 360000)
    m, cs = divmod(cs, 6000)
    s, cs = divmod(cs, 100)
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def to_ass(cues: list[dict], width: int, height: int, style: dict, key: str = "text") -> str:
    size = int(style.get("font_size", 46) * height / 1080)
    if width < height:  # vertical: font relative to width
        size = int(style.get("font_size", 46) * width / 1080 * 1.15)
    outline = max(0, int(style.get("outline", 3) * height / 1080 + 0.5))
    margin_v = int(style.get("margin_v", 60) * height / 1080)
    align = {"bottom": 2, "middle": 5, "top": 8}.get(style.get("position", "bottom"), 2)
    border_style = 3 if style.get("box") else 1
    back = _ass_color("#000000", 0x60) if style.get("box") else _ass_color("#000000", 0x80)
    max_chars = max(10, int(width * 0.86 / (size * 0.62)))
    head = (
        "[Script Info]\nScriptType: v4.00+\nWrapStyle: 2\nScaledBorderAndShadow: yes\n"
        f"PlayResX: {width}\nPlayResY: {height}\n\n"
        "[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
        "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, "
        "Alignment, MarginL, MarginR, MarginV, Encoding\n"
        f"Style: Default,Kantumruy Pro,{size},{_ass_color(style.get('color', '#FFFFFF'))},&H000000FF,"
        f"{_ass_color(style.get('outline_color', '#000000'))},{back},-1,0,0,0,100,100,0,0,{border_style},{outline},1,"
        f"{align},40,40,{margin_v},1\n\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )
    lines = []
    for c in cues:
        txt = (c.get(key) or "").strip()
        if not txt:
            continue
        txt = wrap_khmer(txt, max_chars).replace("\n", "\\N").replace("{", "(").replace("}", ")")
        lines.append(f"Dialogue: 0,{_ass_time(c['start'])},{_ass_time(c['end'])},Default,,0,0,0,,{txt}")
    return head + "\n".join(lines) + "\n"


def dub_cues(segments: list[dict], key: str = "km") -> list[dict]:
    """Cue timing follows the actual placed speech (fit) when available, never overlapping the next cue."""
    rows = []
    for s in sorted(segments, key=lambda s: s["start"]):
        f = s.get("fit") or {}
        start = f.get("start", s["start"])
        end = max(s["end"], start + f.get("out_dur", 0))
        rows.append({"start": start, "end": end, "text": s.get(key) or "", "id": s["id"]})
    for a, b in zip(rows, rows[1:]):
        if a["end"] > b["start"] - 0.02:
            a["end"] = max(a["start"] + 0.3, b["start"] - 0.02)
    return rows


def write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path
