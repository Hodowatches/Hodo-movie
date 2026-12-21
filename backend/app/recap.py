"""AI Movie Recap: scene analysis → grounded Khmer narration → clip selection.

Grounding rules enforced in code (not only in the prompt):
* every narration block must reference existing scene ids, otherwise it is dropped;
* every block carries an ``evidence`` note the model must fill from dialogue/frames;
* clips are always cut from the referenced scenes (or their direct neighbours).
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import TYPE_CHECKING

from .translate import gemini, khmer
from .translate.translator import LANG_NAMES, glossary_block
from .video import media

if TYPE_CHECKING:
    from .jobs import JobContext

STYLES = {
    "action": "Fast, punchy, energetic narration with short sentences and strong verbs; build tension towards fights and chases.",
    "romance": "Warm, emotional, tender narration focusing on feelings, longing and the relationship between the leads.",
    "comedy": "Light, playful, witty narration with funny observations; keep jokes faithful to what happens on screen.",
    "drama": "Serious, emotional storytelling that explains motives, conflicts and consequences clearly.",
    "revenge": "Dark, intense narration emphasising injustice, the hidden plan and the satisfying payback.",
    "historical": "Epic storyteller voice for historical / wuxia / fantasy films; explain ranks, sects, powers and the world clearly.",
}

SYSTEM = """You are a top Khmer movie-recap YouTuber writing narration scripts in natural spoken Khmer.
STRICT RULES:
- Only describe events that are visible in the provided frames or stated in the provided dialogue. Never invent events, names, relationships or endings that are not in the source material. If something is unclear, stay vague rather than guessing.
- Every block must cite the scene ids it describes and an English 'evidence' note quoting what in the dialogue/frames supports it.
- Write Khmer script only (no Chinese, Thai or Vietnamese characters). Use Khmer names from the glossary when given.
- Start with a strong opening hook (1–2 sentences) that teases the central conflict without spoiling the ending.
- Keep blocks in chronological order of the film, except the hook which may reference a striking later scene.
- Skip scenes that are not important for the story (transitions, credits, repeated shots).
Return ONLY JSON."""


def attach_dialogue(scenes: list[dict], segments: list[dict]) -> None:
    for sc in scenes:
        sc["dialogue"] = []
    j = 0
    for s in sorted(segments, key=lambda s: s["start"]):
        mid = (s["start"] + s["end"]) / 2
        while j < len(scenes) - 1 and scenes[j]["end"] <= mid:
            j += 1
        if scenes:
            scenes[j]["dialogue"].append((s.get("speaker", ""), s.get("km") or s.get("text", "")))


def build_scenes(src: Path, duration: float, threshold: float, work: Path, ctx: "JobContext | None" = None) -> list[dict]:
    scenes = media.detect_scenes(src, threshold, ctx, duration)
    scenes = media.split_long_scenes(scenes, max_len=15.0)
    kdir = work / "keyframes"
    kdir.mkdir(parents=True, exist_ok=True)
    for i, sc in enumerate(scenes):
        f = kdir / f"scene_{sc['id']:05d}.jpg"
        if not f.exists():
            media.keyframe(src, (sc["start"] + sc["end"]) / 2, f)
        sc["thumb"] = f.name
        if ctx:
            ctx.progress(i / max(1, len(scenes)), f"Keyframes {i + 1}/{len(scenes)}")
            ctx.check()
    return scenes


def _scene_table(scenes: list[dict]) -> str:
    rows = []
    for sc in scenes:
        d = " | ".join(f"{sp}: {t}" for sp, t in sc.get("dialogue", [])[:8])
        rows.append(f"scene {sc['id']} [{sc['start']:.1f}-{sc['end']:.1f}s] {d}")
    return "\n".join(rows)


def _pick_images(scenes: list[dict], kdir: Path, limit: int) -> tuple[list[Path], list[int]]:
    if len(scenes) <= limit:
        chosen = scenes
    else:
        step = len(scenes) / limit
        chosen = [scenes[int(i * step)] for i in range(limit)]
    return [kdir / sc["thumb"] for sc in chosen if (kdir / sc["thumb"]).exists()], [sc["id"] for sc in chosen]


def summarize_chunk(scenes: list[dict], kdir: Path, src_lang: str, should_stop=None) -> list[dict]:
    """Map step for long films: grounded event list for a range of scenes."""
    imgs, ids = _pick_images(scenes, kdir, 24)
    prompt = (f"The images are keyframes of scenes {ids} in order. Dialogue language: {LANG_NAMES.get(src_lang, src_lang)}.\n"
              "List the important story events in this part of the film. Only what is visible or said.\n"
              'Return JSON {"events": [{"scene_ids": [..], "event": "<English>", "importance": 1-5}]}\n\n' + _scene_table(scenes))
    data = gemini.generate(prompt, images=imgs, system=SYSTEM, temperature=0.3, should_stop=should_stop)
    valid = {sc["id"] for sc in scenes}
    out = []
    for e in (data or {}).get("events", []) if isinstance(data, dict) else []:
        ids_ = [int(i) for i in e.get("scene_ids", []) if str(i).lstrip("-").isdigit() and int(i) in valid]
        if ids_ and e.get("event"):
            out.append({"scene_ids": ids_, "event": str(e["event"]), "importance": e.get("importance", 3)})
    return out


def generate_script(scenes: list[dict], kdir: Path, *, style: str, target_minutes: float, src_lang: str,
                    series: dict | None, ctx: "JobContext | None" = None) -> dict:
    stop = ctx.should_stop if ctx else None
    words_budget = int(target_minutes * 60 * 4.5)  # ≈ 4.5 Khmer syllables per second of narration
    style_txt = STYLES.get(style, STYLES["drama"])
    schema = ('{"title_km": "...", "summary_en": "<2-3 sentence grounded summary>", '
              '"hook": {"text_km": "...", "scene_ids": [..], "evidence": "..."}, '
              '"blocks": [{"text_km": "<2-4 sentences>", "scene_ids": [..], "evidence": "..."}]}')
    events_txt = ""
    if len(scenes) > 120:
        # map-reduce for long films
        events: list[dict] = []
        chunks = [scenes[i:i + 80] for i in range(0, len(scenes), 80)]
        for k, ch in enumerate(chunks):
            if ctx:
                ctx.progress(k / len(chunks) * 0.7, f"Analysing part {k + 1}/{len(chunks)}")
                ctx.check()
            events += summarize_chunk(ch, kdir, src_lang, stop)
        events_txt = "Grounded story events (from earlier analysis):\n" + "\n".join(
            f"- scenes {e['scene_ids']}: {e['event']} (importance {e['importance']})" for e in events)
        imgs, ids = _pick_images(scenes, kdir, 30)
        table = "\n".join(f"scene {sc['id']} [{sc['start']:.0f}-{sc['end']:.0f}s]" for sc in scenes)
    else:
        imgs, ids = _pick_images(scenes, kdir, 60)
        table = _scene_table(scenes)
    prompt = (
        f"Narration style: {style} — {style_txt}\n"
        f"Target narration length: about {target_minutes:g} minutes (~{words_budget} Khmer syllables in total).\n"
        f"Original dialogue language: {LANG_NAMES.get(src_lang, src_lang or 'unknown')}.\n"
        f"{glossary_block(series)}"
        f"The attached images are keyframes of scenes {ids}, in that order.\n"
        f"{events_txt}\nScenes with dialogue:\n{table}\n\n"
        f"Write the recap. Output JSON exactly like: {schema}"
    )
    data = gemini.generate(prompt, images=imgs, system=SYSTEM, temperature=0.6, vision=True, should_stop=stop)
    return validate_script(data, scenes)


def validate_script(data, scenes: list[dict]) -> dict:
    valid = {sc["id"] for sc in scenes}
    warnings: list[str] = []
    if not isinstance(data, dict):
        raise ValueError("recap script is not a JSON object")

    def clean_ids(ids):
        out = []
        for i in ids or []:
            try:
                i = int(i)
            except (TypeError, ValueError):
                continue
            if i in valid and i not in out:
                out.append(i)
        return out

    blocks = []
    hook = data.get("hook") or {}
    if hook.get("text_km"):
        ids = clean_ids(hook.get("scene_ids"))
        if ids:
            blocks.append({"kind": "hook", "text_km": khmer.autofix(hook["text_km"]), "scene_ids": ids,
                           "evidence": hook.get("evidence", "")})
        else:
            warnings.append("Hook dropped: it referenced no existing scene.")
    for n, b in enumerate(data.get("blocks") or []):
        if not isinstance(b, dict) or not b.get("text_km"):
            continue
        ids = clean_ids(b.get("scene_ids"))
        if not ids:
            warnings.append(f"Block {n + 1} dropped: it referenced no existing scene (possible invented content).")
            continue
        blocks.append({"kind": "story", "text_km": khmer.autofix(b["text_km"]), "scene_ids": ids,
                       "evidence": b.get("evidence", "")})
    for i, b in enumerate(blocks):
        b["id"] = f"r{i:03d}"
        b["issues"] = khmer.validate(b["text_km"])
        if khmer.blocking(b["issues"]):
            warnings.append(f"{b['id']}: Khmer gate issues {b['issues']}")
    used = {i for b in blocks for i in b["scene_ids"]}
    return {"title_km": khmer.autofix(data.get("title_km", "")), "summary_en": data.get("summary_en", ""),
            "blocks": blocks, "warnings": warnings, "unused_scenes": sorted(valid - used)}


def select_clips(block: dict, scenes: list[dict], narration_dur: float, used: set[int], min_clip: float = 1.2) -> list[dict]:
    """Cut source clips for one narration block, covering its narration duration.

    Prefer the block's own scenes (middle portions); if too short, extend into
    neighbouring scenes that are not already used.
    """
    by_id = {s["id"]: s for s in scenes}
    ids = [i for i in block.get("scene_ids", []) if i in by_id]
    if not ids:
        # block without scenes (e.g. written manually): continue after the last used scene
        free = [s["id"] for s in scenes if s["id"] not in used and s["id"] > max(used, default=-1)]
        free = free or [s["id"] for s in scenes if s["id"] not in used] or [scenes[0]["id"]]
        ids = [free[0]]
        block["scene_ids"] = ids
    total = sum(by_id[i]["end"] - by_id[i]["start"] for i in ids)
    need = narration_dur + 0.4
    # extend with neighbours after the last scene, then before the first one
    nxt, prv = max(ids) + 1, min(ids) - 1
    while total < need and (nxt in by_id or prv in by_id):
        for cand in (nxt, prv):
            if cand in by_id and cand not in ids and (cand not in used or total < need * 0.5):
                ids.append(cand)
                total += by_id[cand]["end"] - by_id[cand]["start"]
                if total >= need:
                    break
        nxt, prv = nxt + 1, prv - 1
    ids = sorted(ids) if block.get("kind") != "hook" else ids
    clips = []
    if total <= need:
        clips = [{"start": by_id[i]["start"], "end": by_id[i]["end"], "scene_id": i} for i in ids]
    else:
        ratio = need / total
        for i in ids:
            sc = by_id[i]
            ln = sc["end"] - sc["start"]
            take = min(ln, max(min_clip, ln * ratio))
            mid = (sc["start"] + sc["end"]) / 2
            a = max(sc["start"], mid - take / 2)
            clips.append({"start": round(a, 3), "end": round(min(sc["end"], a + take), 3), "scene_id": i})
    have = sum(c["end"] - c["start"] for c in clips)
    if have < need and clips:
        # last resort: hold on the last clip a little longer (bounded by its scene end)
        c = clips[-1]
        sc = by_id[c["scene_id"]]
        c["end"] = round(min(sc["end"], c["end"] + (need - have)), 3)
        have = sum(c["end"] - c["start"] for c in clips)
    block["clip_shortfall"] = round(max(0.0, need - have), 2)
    used.update(ids)
    return clips


def script_text(recap: dict) -> str:
    out = []
    if recap.get("title_km"):
        out.append(recap["title_km"])
        out.append("")
    for b in recap.get("blocks", []):
        out.append(b["text_km"])
        out.append("")
    return "\n".join(out).strip() + "\n"


def dump(recap: dict) -> str:
    return json.dumps(recap, ensure_ascii=False, indent=2)
