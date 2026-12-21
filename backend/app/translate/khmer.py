"""Strict Khmer validation gate.

1. Must contain Khmer script (U+1780–U+17FF, U+19E0–U+19FF).
2. No Thai characters (U+0E00–U+0E7F).
3. No CJK / kana / hangul characters (U+4E00–U+9FFF, U+3040–U+30FF, U+AC00–U+D7AF …).
4. No Vietnamese-specific Latin letters; other Latin words allowed only if they
   are whitelisted names/terms (glossary). Auto-fix normalises whitespace,
   removes zero-width junk, quotes, <think> blocks and speaker prefixes.
"""
from __future__ import annotations

import re
import unicodedata

KHMER = re.compile(r"[\u1780-\u17FF\u19E0-\u19FF]")
THAI = re.compile(r"[\u0E00-\u0E7F]")
CJK = re.compile(r"[\u4E00-\u9FFF\u3400-\u4DBF\u3040-\u30FF\uAC00-\uD7AF\u1100-\u11FF\uFF66-\uFF9F]")
VIET = re.compile(r"[ăâđêôơưĂÂĐÊÔƠƯạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]", re.I)
LATIN_WORD = re.compile(r"[A-Za-z][A-Za-z'\-]+")
_THINK = re.compile(r"<(think|thought)>.*?</\1>", re.S | re.I)
_ZW = re.compile(r"[\u200c\u200d\ufeff]")  # keep U+200B (Khmer word separator)


def autofix(text: str) -> str:
    t = _THINK.sub("", text or "")
    t = unicodedata.normalize("NFC", t)
    t = _ZW.sub("", t)
    t = t.strip().strip('"“”«»\'').strip()
    t = re.sub(r"^\s*(km|khmer|ខ្មែរ)\s*[:：]\s*", "", t, flags=re.I)
    t = re.sub(r"[ \t]+", " ", t)
    t = t.replace(" ។", "។").replace(" ៕", "៕")
    return t


def validate(text: str, allowed_latin: set[str] | None = None) -> list[str]:
    """Return a list of issue codes (empty = OK)."""
    issues = []
    t = text or ""
    if not t.strip():
        return ["empty"]
    if not KHMER.search(t):
        issues.append("no_khmer")
    if THAI.search(t):
        issues.append("thai_chars")
    if CJK.search(t):
        issues.append("cjk_chars")
    if VIET.search(t):
        issues.append("vietnamese_chars")
    allowed = {w.lower() for w in (allowed_latin or set())}
    stray = [w for w in LATIN_WORD.findall(t) if w.lower() not in allowed and len(w) > 2]
    if stray and KHMER.search(t):
        # a few untranslated latin words – flag but they may be intentional (brand names)
        issues.append("latin_words:" + ",".join(stray[:5]))
    return issues


def blocking(issues: list[str]) -> bool:
    return any(not i.startswith("latin_words") for i in issues)


KHMER_DIGITS = str.maketrans("0123456789", "០១២៣៤៥៦៧៨៩")


def to_khmer_digits(text: str) -> str:
    return text.translate(KHMER_DIGITS)


def speech_length(text: str) -> int:
    """Approximate count of spoken units (Khmer consonant clusters) for duration estimates."""
    base = len(re.findall(r"[\u1780-\u17A2]", text or ""))
    return base + len(LATIN_WORD.findall(text or "")) * 2
