"""Context-aware Khmer translation with Gemini.

Timecode map: the model only ever sees {id, speaker, text, max_sec} and must
return {id, km}. Timestamps stay server-side in the project, so AI output can
never shift timing ("zero drift").
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import TYPE_CHECKING, Callable

from ..config import settings
from . import gemini, khmer

if TYPE_CHECKING:
    from ..jobs import JobContext

LANG_NAMES = {"zh": "Chinese (Mandarin)", "yue": "Cantonese", "en": "English", "ja": "Japanese", "ko": "Korean",
              "vi": "Vietnamese", "th": "Thai"}

SYSTEM = """You are a professional Khmer film dubbing translator and script adapter.
Rules:
- Translate into natural, spoken, conversational Khmer suitable for movie dubbing (not formal written Khmer).
- Use Khmer kinship terms and pronouns that fit each speaker's relationship (បង/អូន/លោក/អ្នក/ខ្ញុំ/យើង/ពុក/ម៉ែ …) and keep them consistent.
- Preserve meaning, emotion, tone, humour and the relationship between characters. Do not add or remove plot content.
- Output Khmer script only. Never output Chinese, Japanese, Korean, Thai or Vietnamese characters. Write character names exactly as given in the glossary.
- Keep each line short enough to be spoken in about max_sec seconds (≈ 5–6 Khmer syllables per second).
- Return ONLY JSON: an array of {"id": <id>, "km": "<khmer text>"} with exactly one item per input id. No explanations."""


def glossary_block(series: dict | None, text_blob: str = "") -> str:
    if not series:
        return ""
    lines = []
    chars = series.get("characters", [])
    for c in chars:
        orig = c.get("original_name", "")
        # large casts: only send characters present in this chunk plus main characters
        if len(chars) > 40 and text_blob and orig not in text_blob and c.get("role") not in ("main", "antagonist"):
            continue
        rel = f"; relationships: {c['relationships']}" if c.get("relationships") else ""
        if c.get("vocabulary"):
            rel += f"; typical words: {c['vocabulary']}"
        lines.append(f"- {orig} → {c.get('khmer_name', '')} ({c.get('gender', '')}, {c.get('age', '')}, {c.get('role', '')}{rel})")
    terms = []
    for g in series.get("glossary", []):
        if not text_blob or g.get("source", "") in text_blob:
            terms.append(f"- {g.get('source', '')} → {g.get('khmer', '')}")
    out = ""
    if lines:
        out += "Characters (always use these Khmer names):\n" + "\n".join(lines) + "\n"
    if terms:
        out += "Vocabulary (use these translations):\n" + "\n".join(terms[:200]) + "\n"
    if series.get("plot_summary"):
        out += "Story so far: " + series["plot_summary"][:1500] + "\n"
    return out


def _speaker_label(seg: dict, speaker_map: dict, series: dict | None) -> str:
    cid = (speaker_map.get(seg.get("speaker", "")) or {}).get("character_id")
    if cid and series:
        for c in series.get("characters", []):
            if c.get("id") == cid:
                return f"{c.get('khmer_name') or c.get('original_name')} ({c.get('gender', '')})"
    return seg.get("speaker", "")


def _allowed_latin(series: dict | None) -> set[str]:
    out = set()
    for c in (series or {}).get("characters", []):
        for w in (c.get("khmer_name", "") + " " + c.get("original_name", "")).split():
            out.add(w)
    for g in (series or {}).get("glossary", []):
        for w in g.get("khmer", "").split():
            out.add(w)
    return out


def translate_chunk(chunk: list[dict], before: list[dict], after: list[dict], src_lang: str, series: dict | None,
                    speaker_map: dict, should_stop=None) -> dict[str, str]:
    blob = " ".join(s["text"] for s in chunk)
    ctx_before = "\n".join(f"[{_speaker_label(s, speaker_map, series)}] {s['text']}" + (f" ⇒ {s['km']}" if s.get("km") else "")
                           for s in before)
    ctx_after = "\n".join(f"[{_speaker_label(s, speaker_map, series)}] {s['text']}" for s in after)
    items = [{"id": s["id"], "speaker": _speaker_label(s, speaker_map, series), "text": s["text"],
              "max_sec": round(max(0.6, s["end"] - s["start"]) + 0.3, 1)} for s in chunk]
    import json

    prompt = (
        f"Source language: {LANG_NAMES.get(src_lang, src_lang or 'auto-detect')}\n"
        f"{glossary_block(series, blob)}"
        + (f"Previous dialogue (context only, do not translate):\n{ctx_before}\n" if ctx_before else "")
        + (f"Following dialogue (context only, do not translate):\n{ctx_after}\n" if ctx_after else "")
        + "Translate these lines:\n" + json.dumps(items, ensure_ascii=False)
    )
    data = gemini.generate(prompt, system=SYSTEM, temperature=0.3, should_stop=should_stop)
    if isinstance(data, dict):
        data = data.get("lines") or data.get("items") or data.get("translations") or []
    out = {}
    ids = {s["id"] for s in chunk}
    for row in data if isinstance(data, list) else []:
        if isinstance(row, dict) and str(row.get("id")) in {str(i) for i in ids}:
            sid = next(i for i in ids if str(i) == str(row["id"]))
            out[sid] = khmer.autofix(str(row.get("km", "")))
    return out


REPAIR = """Some Khmer lines failed validation (they contain non-Khmer script, are empty, or are missing).
Rewrite each line in pure natural spoken Khmer. Transliterate names into Khmer script using the glossary.
Return ONLY JSON array of {"id": <id>, "km": "<khmer>"}."""


def repair_lines(bad: list[dict], src_lang: str, series: dict | None, speaker_map: dict, segs_by_id: dict,
                 should_stop=None) -> dict[str, str]:
    import json

    out: dict[str, str] = {}
    for i in range(0, len(bad), 10):  # ≤ 10 lines per repair request
        part = bad[i:i + 10]
        items = []
        for s in part:
            items.append({"id": s["id"], "source": s["text"], "bad_khmer": s.get("km", ""), "issues": s.get("km_issues", []),
                          "context_before": (segs_by_id.get(s.get("_prev")) or {}).get("text", "")})
        prompt = (f"Source language: {LANG_NAMES.get(src_lang, src_lang)}\n{glossary_block(series)}\n" + REPAIR + "\n"
                  + json.dumps(items, ensure_ascii=False))
        data = gemini.generate(prompt, system=SYSTEM, temperature=0.2, should_stop=should_stop)
        for row in data if isinstance(data, list) else []:
            if isinstance(row, dict):
                for s in part:
                    if str(s["id"]) == str(row.get("id")):
                        out[s["id"]] = khmer.autofix(str(row.get("km", "")))
    return out


def translate_segments(segments: list[dict], src_lang: str, series: dict | None, speaker_map: dict,
                       ctx: "JobContext | None" = None, only_missing: bool = True, chunk_size: int = 25,
                       save: Callable[[list[dict]], None] | None = None) -> dict:
    """Translate in chunks of 25 with neighbour context, in parallel workers.

    Results are written back into ``segments`` (km, km_issues, km_status).
    ``save`` is called after each finished chunk so progress survives interruption.
    """
    todo = [s for s in segments if not (only_missing and s.get("km") and s.get("km_status") in ("ok", "edited", "warn"))]
    by_id = {s["id"]: s for s in segments}
    for i, s in enumerate(segments):
        s["_prev"] = segments[i - 1]["id"] if i else None
    index = {s["id"]: i for i, s in enumerate(segments)}
    chunks = [todo[i:i + chunk_size] for i in range(0, len(todo), chunk_size)]
    allowed = _allowed_latin(series)
    workers = max(1, settings.get_int("TRANSLATE_WORKERS", 4))
    stop = ctx.should_stop if ctx else None
    done = 0
    stats = {"translated": 0, "repaired": 0, "failed": 0}

    def job(chunk):
        first, last = index[chunk[0]["id"]], index[chunk[-1]["id"]]
        before = segments[max(0, first - 3):first]
        after = segments[last + 1:last + 3]
        return chunk, translate_chunk(chunk, before, after, src_lang, series, speaker_map, stop)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = [pool.submit(job, c) for c in chunks]
        for f in as_completed(futs):
            chunk, res = f.result()
            for s in chunk:
                s["km"] = res.get(s["id"], "")
                s["km_issues"] = khmer.validate(s["km"], allowed)
                s["km_status"] = "ok" if not s["km_issues"] else ("warn" if not khmer.blocking(s["km_issues"]) else "bad")
                stats["translated"] += 1
            done += 1
            if ctx:
                ctx.progress(done / max(1, len(chunks)) * 0.85, f"Translated {done}/{len(chunks)} chunks")
                ctx.check()
            if save:
                save(segments)

    # repair loop: up to 2 rounds for lines that failed the gate
    for _round in range(2):
        bad = [s for s in segments if s.get("km_status") == "bad"]
        if not bad:
            break
        if ctx:
            ctx.log(f"Khmer gate: repairing {len(bad)} line(s), round {_round + 1}")
        fixed = repair_lines(bad, src_lang, series, speaker_map, by_id, stop)
        for s in bad:
            if s["id"] in fixed and fixed[s["id"]]:
                s["km"] = fixed[s["id"]]
                s["km_issues"] = khmer.validate(s["km"], allowed)
                s["km_status"] = "ok" if not s["km_issues"] else ("warn" if not khmer.blocking(s["km_issues"]) else "bad")
                if s["km_status"] != "bad":
                    stats["repaired"] += 1
        if save:
            save(segments)
    stats["failed"] = sum(1 for s in segments if s.get("km_status") == "bad")
    for s in segments:
        s.pop("_prev", None)
    return stats


SUGGEST = """From this movie dialogue, list the named characters and recurring special terms.
For each character give: original_name (as written in the source), khmer_name (natural Khmer transliteration or Khmer equivalent),
gender (male/female/unknown), age (child/young/adult/elder), role (main/supporting/minor/antagonist), relationships (short, in English).
For terms give: source, khmer. Only include names that literally appear in the dialogue. Do not invent anything.
Return JSON {"characters": [...], "glossary": [...]}"""


def suggest_glossary(segments: list[dict], src_lang: str) -> dict:
    text = "\n".join(f"[{s.get('speaker', '')}] {s['text']}" for s in segments[:600])
    data = gemini.generate(f"Source language: {LANG_NAMES.get(src_lang, src_lang)}\n{SUGGEST}\n\n{text}", temperature=0.2)
    if not isinstance(data, dict):
        return {"characters": [], "glossary": []}
    blob = " ".join(s["text"] for s in segments)
    chars = [c for c in data.get("characters", []) if isinstance(c, dict) and c.get("original_name") and c["original_name"] in blob]
    terms = [g for g in data.get("glossary", []) if isinstance(g, dict) and g.get("source") and g["source"] in blob]
    return {"characters": chars, "glossary": terms}
