"""Job pipelines for both modes. Every step is idempotent: completed work is
detected (stage markers, cached files keyed by content hash) and skipped, so
resume/retry never redoes finished segments."""
from __future__ import annotations

import shutil
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from . import recap as recap_mod
from . import separation, storage, sync
from .asr import engine as asr
from .config import settings
from .jobs import JobContext, Step, register
from .translate import gemini, translator
from .tts import engine as tts
from .util import PermanentError, sha1, write_json
from .video import media, render, subtitles


# ------------------------------------------------------------------ helpers
def _proj(ctx: JobContext) -> dict:
    return storage.get_project(ctx.project_id)


def source_path(proj: dict) -> Path:
    if not proj.get("source"):
        raise PermanentError("Upload a video first.")
    return storage.project_dir(proj["id"]) / proj["source"]["file"]


def asset_path(proj: dict, name: str) -> Path | None:
    if not name:
        return None
    p = storage.project_dir(proj["id"]) / "assets" / Path(name).name
    return p if p.exists() else None


def series_of(proj: dict) -> dict | None:
    if proj.get("series_id"):
        try:
            return storage.get_series(proj["series_id"])
        except KeyError:
            return None
    return None


def voice_for(seg: dict, proj: dict, series: dict | None) -> str:
    st = proj["settings"]
    if seg.get("voice"):
        return seg["voice"]
    spk = (proj.get("speakers") or {}).get(seg.get("speaker", ""), {})
    if spk.get("character_id") and series:
        for c in series.get("characters", []):
            if c.get("id") == spk["character_id"] and c.get("voice"):
                return c["voice"]
    if spk.get("voice"):
        return spk["voice"]
    gender = spk.get("gender", "male")
    return st["default_female_voice"] if gender == "female" else st["default_male_voice"]


# ------------------------------------------------------------------ steps
def step_prepare(ctx: JobContext, params: dict) -> None:
    proj = _proj(ctx)
    src = source_path(proj)
    w = storage.work_dir(proj["id"], "audio")
    info = proj["source"]
    if not info.get("has_audio"):
        ctx.log("Source has no audio track")
    if info.get("has_audio") and not (w / "asr16k.wav").exists():
        ctx.log("FFmpeg: extracting 16 kHz mono PCM for ASR")
        media.extract_asr_audio(src, w / "asr16k.wav", ctx, info["duration"])
    if info.get("has_audio") and not (w / "bg48k.wav").exists():
        ctx.log("FFmpeg: extracting 48 kHz stereo background track")
        media.extract_bg_audio(src, w / "bg48k.wav", ctx)


def step_transcribe(ctx: JobContext, params: dict) -> None:
    proj = _proj(ctx)
    if proj["stages"].get("transcribe", {}).get("done") and not params.get("force_asr"):
        ctx.log("Transcript exists – skipping ASR")
        return
    if not proj["source"].get("has_audio"):
        ctx.log("No audio – skipping ASR")
        return
    st = proj["settings"]
    wav = storage.work_dir(proj["id"], "audio") / "asr16k.wav"
    segs, lang, eng = asr.transcribe(wav, storage.work_dir(proj["id"], "asr"), st.get("asr_engine", ""),
                                     st.get("source_lang", "auto"), ctx, diarize=bool(st.get("diarize", True)))
    genders = asr.speaker_genders(segs)
    with storage.edit_project(proj["id"]) as p:
        p["segments"] = [
            {"id": f"s{i + 1:05d}", "start": s["start"], "end": s["end"], "speaker": s.get("speaker", "SPK_0"),
             "text": s["text"], "lang": s.get("lang", lang), "km": "", "km_status": "", "km_issues": []}
            for i, s in enumerate(segs)
        ]
        spk = p.get("speakers") or {}
        for sid in sorted({s.get("speaker", "SPK_0") for s in segs}):
            spk.setdefault(sid, {"gender": genders.get(sid, "male"), "gender_source": "estimated", "character_id": "", "voice": ""})
        p["speakers"] = spk
        p["detected_lang"] = lang
        p["asr_engine_used"] = eng
        storage.mark_stage(p, "transcribe", engine=eng, lang=lang, count=len(segs))
        storage.invalidate_stages(p, "translate", "tts", "mix", "render")
    ctx.log(f"Transcribed {len(segs)} segments ({eng}, language={lang})")


def step_translate(ctx: JobContext, params: dict) -> None:
    proj = _proj(ctx)
    if not proj["segments"]:
        ctx.log("No dialogue to translate")
        return
    if not gemini.configured():
        raise PermanentError("GEMINI_API_KEY is not configured. Add it in Settings, or type the Khmer lines in the "
                             "editor and run 'Generate voices'.")
    series = series_of(proj)
    segs = proj["segments"]

    def save(updated):
        with storage.edit_project(proj["id"]) as p:
            byid = {s["id"]: s for s in updated}
            for s in p["segments"]:
                u = byid.get(s["id"])
                if u and u.get("km") and s.get("km_status") != "edited":
                    s["km"], s["km_status"], s["km_issues"] = u["km"], u["km_status"], u["km_issues"]

    stats = translator.translate_segments(segs, proj.get("detected_lang") or proj["settings"]["source_lang"], series,
                                          proj.get("speakers") or {}, ctx, only_missing=not params.get("force_translate"),
                                          save=save)
    save(segs)
    with storage.edit_project(proj["id"]) as p:
        storage.mark_stage(p, "translate", **stats)
    if stats["failed"]:
        ctx.warn(f"{stats['failed']} line(s) still fail the Khmer gate – review them in the editor.")
    ctx.log(f"Translation done: {stats}")


def _tts_one(proj: dict, seg: dict, series, out_dir: Path, text_key: str, voice: str, should_stop) -> dict:
    st = proj["settings"]
    rate = seg.get("rate", st["tts_rate"])
    vol = seg.get("volume", st["tts_volume"])
    pitch = seg.get("pitch", st["tts_pitch"])
    return tts.synthesize(seg[text_key], voice, out_dir, provider=st.get("tts_provider") or "", rate=rate,
                          volume=vol, pitch=pitch, should_stop=should_stop)


def step_tts(ctx: JobContext, params: dict) -> None:
    proj = _proj(ctx)
    series = series_of(proj)
    out_dir = storage.work_dir(proj["id"], "tts")
    only = set(params.get("segment_ids") or [])
    todo = [s for s in proj["segments"] if s.get("km") and (not only or s["id"] in only)]
    if not todo:
        raise PermanentError("No Khmer text to voice. Translate or type the Khmer lines first.")
    results: dict[str, dict] = {}
    errors: dict[str, str] = {}
    workers = max(1, settings.get_int("TTS_WORKERS", 4))
    done = 0

    def work(seg):
        v = voice_for(seg, proj, series)
        return seg["id"], v, _tts_one(proj, seg, series, out_dir, "km", v, ctx.should_stop)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = {pool.submit(work, s): s["id"] for s in todo}
        for f in as_completed(futs):
            sid = futs[f]
            try:
                _, v, r = f.result()
                r["voice"] = v
                results[sid] = r
            except InterruptedError:
                pass
            except Exception as e:  # keep going; report per-line failures
                errors[sid] = str(e)
            done += 1
            if done % 10 == 0 or done == len(todo):
                ctx.progress(done / len(todo), f"Voices {done}/{len(todo)}")
                with storage.edit_project(proj["id"]) as p:
                    for s in p["segments"]:
                        if s["id"] in results:
                            s["tts"] = results[s["id"]]
                            s.pop("tts_error", None)
                        if s["id"] in errors:
                            s["tts_error"] = errors[s["id"]]
            if ctx.should_stop():
                for ff_ in futs:
                    ff_.cancel()
    ctx.check()
    with storage.edit_project(proj["id"]) as p:
        for s in p["segments"]:
            if s["id"] in results:
                s["tts"] = results[s["id"]]
                s.pop("tts_error", None)
            if s["id"] in errors:
                s["tts_error"] = errors[s["id"]]
        storage.mark_stage(p, "tts", ok=len(results), failed=len(errors))
        storage.invalidate_stages(p, "mix", "render")
    cached = sum(1 for r in results.values() if r.get("cached"))
    ctx.log(f"Voices ready: {len(results)} ({cached} reused from cache), failed: {len(errors)}")
    if errors and not results:
        raise PermanentError(f"All voice generations failed. First error: {next(iter(errors.values()))}")
    if errors:
        ctx.warn(f"{len(errors)} line(s) failed to generate; use Regenerate on those lines.")


def background_bed(proj: dict, ctx: JobContext | None) -> tuple[Path | None, float]:
    """Return (background wav, volume). With separation on, original voices are removed first."""
    st = proj["settings"]
    adir = storage.work_dir(proj["id"], "audio")
    bg = adir / "bg48k.wav"
    if not bg.exists():
        return None, 0.0
    eng = st.get("separation", "off")
    if eng in ("spleeter", "uvr"):
        if not separation.available().get(eng):
            if ctx:
                ctx.warn(f"Separation model '{eng}' not installed – using the original soundtrack (voices only ducked).")
            return bg, float(st["bg_volume"])
        out = adir / f"music_{eng}48k.wav"
        separation.separate(bg, out, storage.work_dir(proj["id"], "separation", eng), eng, ctx)
        return out, float(st.get("music_volume", 0.9))
    return bg, float(st["bg_volume"])


def step_separate(ctx: JobContext, params: dict) -> None:
    proj = _proj(ctx)
    bed, _ = background_bed(proj, ctx)
    if bed is not None and "music_" in bed.name:
        ctx.log(f"Music/effects bed ready: {bed.name}")


def step_mix(ctx: JobContext, params: dict) -> None:
    proj = _proj(ctx)
    st = proj["settings"]
    dur = proj["source"]["duration"]
    warnings = sync.plan_fit(proj["segments"], dur, max_tempo=float(st.get("max_atempo", settings.get_float("MAX_ATEMPO", 1.6))))
    tts_dir = storage.work_dir(proj["id"], "tts")
    fit_dir = storage.work_dir(proj["id"], "fit")
    clips = []
    voiced = [s for s in proj["segments"] if s.get("fit") and s.get("tts")]
    for i, s in enumerate(voiced):
        ctx.check()
        clips.append((s["fit"]["start"], sync.fitted_clip(tts_dir, s, fit_dir), 1.0))
        if i % 10 == 0:
            ctx.progress(i / max(1, len(voiced)) * 0.4, f"Duration fit {i}/{len(voiced)}")
    adir = storage.work_dir(proj["id"], "audio")
    vo = sync.build_vo_track(clips, dur, adir / "vo.wav", None)
    ctx.progress(0.6, "Mixing with background audio (ducking)")
    bg, vol = background_bed(proj, ctx)
    sync.mix(vo, bg, adir / "mix.wav", bg_volume=vol, ducking=bool(st["ducking"]), ctx=ctx)
    with storage.edit_project(proj["id"]) as p:
        byid = {s["id"]: s for s in proj["segments"]}
        for s in p["segments"]:
            if s["id"] in byid:
                s["fit"] = byid[s["id"]].get("fit")
                s["flags"] = byid[s["id"]].get("flags", [])
        p["sync_warnings"] = warnings
        storage.mark_stage(p, "mix", warnings=len(warnings))
        storage.invalidate_stages(p, "render")
    for w_ in warnings:
        ctx.warn(f"{w_['id']}: {w_['message']}")
    ctx.log(f"Mixed {len(clips)} voice clips, {len(warnings)} timing warning(s)")


def _layout(proj: dict, params: dict) -> tuple[int, int, str, str]:
    st = proj["settings"]
    layout = params.get("layout") or st["layout"]
    res = int(params.get("resolution") or st["resolution"])
    fit = params.get("fit") or st["fit"]
    w, h = render.target_size(layout, res, proj["source"].get("width", 1920), proj["source"].get("height", 1080))
    return w, h, fit, layout


def _wrap_intro_outro(proj, main: Path, out: Path, w: int, h: int, fit: str, ctx) -> Path:
    st = proj["settings"]
    parts = []
    nd = storage.work_dir(proj["id"], "render")
    for key in ("intro", "outro"):
        p = asset_path(proj, st.get(key, ""))
        if p:
            parts.append((key, render.normalize_clip(p, nd / f"{key}_{w}x{h}_{sha1(p.name, p.stat().st_size)}.mp4", w, h, fit, ctx)))
    if not parts:
        shutil.move(str(main), out)
        return out
    seq = [x for k, x in parts if k == "intro"] + [main] + [x for k, x in parts if k == "outro"]
    return render.concat(seq, out, ctx)


def step_render_dub(ctx: JobContext, params: dict) -> None:
    proj = _proj(ctx)
    st = proj["settings"]
    w, h, fit, layout = _layout(proj, params)
    adir = storage.work_dir(proj["id"], "audio")
    mixwav = adir / "mix.wav"
    if not mixwav.exists():
        raise PermanentError("Mix the audio first.")
    rdir = storage.work_dir(proj["id"], "render")
    sub = st["subtitles"]
    burn = params.get("burn_subtitles", sub.get("enabled", True))
    ass = None
    cues = subtitles.dub_cues(proj["segments"])
    if burn:
        ass = subtitles.write(rdir / f"km_{w}x{h}.ass", subtitles.to_ass(cues, w, h, sub))
    tag = f"{layout.replace(':', 'x')}_{h if layout != '9:16' else w}p"
    ex = storage.exports_dir(proj["id"])
    main = rdir / f"main_{tag}.mp4"
    render.render_dub(source_path(proj), mixwav, main, w=w, h=h, fit=fit, ass=ass,
                      logo=asset_path(proj, st["watermark"].get("file", "")), wm=st["watermark"],
                      duration=proj["source"]["duration"], ctx=ctx)
    final = _wrap_intro_outro(proj, main, ex / f"dub_{tag}.mp4", w, h, fit, ctx)
    subtitles.write(ex / "dub_km.srt", subtitles.to_srt(cues))
    with storage.edit_project(proj["id"]) as p:
        storage.mark_stage(p, "render", file=final.name)
    ctx.log(f"Exported {final.name}")


# ---------------------------------------------------------------- recap steps
def step_scenes(ctx: JobContext, params: dict) -> None:
    proj = _proj(ctx)
    if proj["stages"].get("scenes", {}).get("done") and proj.get("scenes") and not params.get("force_scenes"):
        ctx.log("Scenes exist – skipping")
        return
    scenes = recap_mod.build_scenes(source_path(proj), proj["source"]["duration"], float(proj["settings"]["scene_threshold"]),
                                    storage.work_dir(proj["id"], "recap"), ctx)
    with storage.edit_project(proj["id"]) as p:
        p["scenes"] = scenes
        storage.mark_stage(p, "scenes", count=len(scenes))
    ctx.log(f"Detected {len(scenes)} scenes")


def step_recap_script(ctx: JobContext, params: dict) -> None:
    proj = _proj(ctx)
    if not gemini.configured():
        raise PermanentError("GEMINI_API_KEY is not configured. The recap script needs Gemini (vision). "
                             "You can also write the narration blocks manually in the Recap editor.")
    scenes = proj["scenes"]
    recap_mod.attach_dialogue(scenes, proj["segments"])
    st = proj["settings"]
    script = recap_mod.generate_script(scenes, storage.work_dir(proj["id"], "recap", "keyframes"),
                                       style=params.get("style") or st["narration_style"],
                                       target_minutes=float(params.get("target_minutes") or st["recap_target_minutes"]),
                                       src_lang=proj.get("detected_lang", ""), series=series_of(proj), ctx=ctx)
    with storage.edit_project(proj["id"]) as p:
        p["recap"] = script
        storage.mark_stage(p, "recap_script", blocks=len(script["blocks"]))
        storage.invalidate_stages(p, "recap_render")
    for w_ in script["warnings"]:
        ctx.warn(w_)
    ctx.log(f"Recap script: {len(script['blocks'])} blocks, {len(script['unused_scenes'])} scenes removed")


def step_recap_tts(ctx: JobContext, params: dict) -> None:
    proj = _proj(ctx)
    rc = proj.get("recap") or {}
    blocks = rc.get("blocks") or []
    if not blocks:
        raise PermanentError("No narration blocks. Generate or write the recap script first.")
    st = proj["settings"]
    out_dir = storage.work_dir(proj["id"], "tts")
    results = {}
    for i, b in enumerate(blocks):
        ctx.check()
        voice = b.get("voice") or st["narrator_voice"]
        r = tts.synthesize(b["text_km"], voice, out_dir, provider=st.get("tts_provider") or "",
                           rate=b.get("rate", st["tts_rate"]), volume=st["tts_volume"], pitch=st["tts_pitch"],
                           should_stop=ctx.should_stop)
        r["voice"] = voice
        results[b["id"]] = r
        ctx.progress((i + 1) / len(blocks), f"Narration {i + 1}/{len(blocks)}")
    with storage.edit_project(proj["id"]) as p:
        for b in p["recap"]["blocks"]:
            if b["id"] in results:
                b["tts"] = results[b["id"]]
        storage.mark_stage(p, "recap_tts", count=len(results))


def step_recap_clips(ctx: JobContext, params: dict) -> None:
    proj = _proj(ctx)
    used: set[int] = set()
    with storage.edit_project(proj["id"]) as p:
        for b in p["recap"]["blocks"]:
            if b.get("clips_locked") and b.get("clips"):
                used.update(c.get("scene_id", -1) for c in b["clips"])
                continue
            dur = (b.get("tts") or {}).get("duration", 3.0)
            b["clips"] = recap_mod.select_clips(b, p["scenes"], dur, used)
        storage.mark_stage(p, "recap_clips")
    ctx.log("Scenes matched to narration")


def step_recap_render(ctx: JobContext, params: dict) -> None:
    proj = _proj(ctx)
    st = proj["settings"]
    w, h, fit, layout = _layout(proj, params)
    src = source_path(proj)
    rdir = storage.work_dir(proj["id"], "render", "recap")
    tts_dir = storage.work_dir(proj["id"], "tts")
    blocks = proj["recap"]["blocks"]
    sub = st["subtitles"]
    burn = params.get("burn_subtitles", sub.get("enabled", True))
    logo = asset_path(proj, st["watermark"].get("file", ""))
    parts = []
    cues = []
    t0 = 0.0
    for i, b in enumerate(blocks):
        ctx.check()
        nar = tts_dir / b["tts"]["file"] if b.get("tts") else None
        nd = b["tts"]["duration"] if b.get("tts") else 0
        key = sha1(b["clips"], (b.get("tts") or {}).get("hash"), w, h, fit, burn, sub, st["watermark"], st["duck_amount"])
        out = rdir / f"blk_{i:03d}_{key}.mp4"
        ass = None
        if burn and b.get("text_km"):
            # split narration into sentence cues spread over the narration duration
            sentences = [x.strip() for x in b["text_km"].replace("៕", "។").split("។") if x.strip()]
            total_len = sum(len(x) for x in sentences) or 1
            t, local = 0.0, []
            for s_ in sentences:
                d = max(0.8, nd * len(s_) / total_len) if nd else 2.5
                local.append({"start": t, "end": t + d, "text": s_ + "។"})
                t += d
            ass = subtitles.write(rdir / f"blk_{i:03d}.ass", subtitles.to_ass(local, w, h, sub))
            cues += [{"start": c["start"] + t0, "end": c["end"] + t0, "text": c["text"]} for c in local]
        if not out.exists():
            render.render_recap_segment(src, proj["source"].get("has_audio", True), b["clips"], nar, out, w=w, h=h,
                                        fit=fit, ass=ass, logo=logo, wm=st["watermark"], duck=float(st["duck_amount"]),
                                        min_duration=nd + 0.3, ctx=ctx)
        parts.append(out)
        t0 += media.probe(out)["duration"]
        ctx.progress((i + 1) / len(blocks) * 0.9, f"Rendered block {i + 1}/{len(blocks)}")
    tag = f"{layout.replace(':', 'x')}_{h if layout != '9:16' else w}p"
    joined = rdir / f"recap_joined_{tag}.mp4"
    render.concat(parts, joined, ctx)
    ex = storage.exports_dir(proj["id"])
    final = _wrap_intro_outro(proj, joined, ex / f"recap_{tag}.mp4", w, h, fit, ctx)
    subtitles.write(ex / "recap_km.srt", subtitles.to_srt(cues))
    subtitles.write(ex / "recap_script.txt", recap_mod.script_text(proj["recap"]))
    with storage.edit_project(proj["id"]) as p:
        storage.mark_stage(p, "recap_render", file=final.name)
    ctx.log(f"Exported {final.name}")


# ---------------------------------------------------------------- exports
def step_export_audio(ctx: JobContext, params: dict) -> None:
    proj = _proj(ctx)
    ex = storage.exports_dir(proj["id"])
    adir = storage.work_dir(proj["id"], "audio")
    if proj["mode"] == "recap":
        final = sorted(ex.glob("recap_*.mp4"), key=lambda p: p.stat().st_mtime)
        if not final:
            raise PermanentError("Render the recap first.")
        src = final[-1]
    else:
        src = adir / "mix.wav"
        if not src.exists():
            raise PermanentError("Mix the audio first.")
    prefix = proj["mode"]
    media.run(media.ff("-i", str(src), "-vn", "-ac", "2", "-ar", "48000", "-acodec", "pcm_s16le", str(ex / f"{prefix}_audio.wav")), ctx)
    media.run(media.ff("-i", str(src), "-vn", "-ac", "2", "-ar", "48000", "-b:a", "192k", str(ex / f"{prefix}_audio.mp3")), ctx)
    if proj["mode"] == "dub" and (adir / "vo.wav").exists():
        media.run(media.ff("-i", str(adir / "vo.wav"), "-b:a", "192k", str(ex / "dub_voice_only.mp3")), ctx)
    for bed in adir.glob("music_*48k.wav"):
        media.run(media.ff("-i", str(bed), "-b:a", "192k", str(ex / "music_effects_only.mp3")), ctx)
    ctx.log("Audio exported (WAV + MP3)")


def write_text_exports(proj: dict) -> list[str]:
    ex = storage.exports_dir(proj["id"])
    out = []
    if proj["segments"]:
        subtitles.write(ex / "original.srt", subtitles.to_srt(proj["segments"], "text"))
        out.append("original.srt")
        if any(s.get("km") for s in proj["segments"]):
            subtitles.write(ex / "dub_km.srt", subtitles.to_srt(subtitles.dub_cues(proj["segments"])))
            out.append("dub_km.srt")
            subtitles.write(ex / "dialogue_km.txt", "\n".join(s["km"] for s in proj["segments"] if s.get("km")) + "\n")
            out.append("dialogue_km.txt")
        write_json(ex / "transcript.json", [{k: s.get(k) for k in ("id", "start", "end", "speaker", "text", "lang", "km")}
                                            for s in proj["segments"]])
        out.append("transcript.json")
    if proj.get("recap"):
        subtitles.write(ex / "recap_script.txt", recap_mod.script_text(proj["recap"]))
        out.append("recap_script.txt")
    write_json(ex / "project.json", proj)
    out.append("project.json")
    return out


register("transcribe", [Step("prepare", step_prepare, 1), Step("transcribe", step_transcribe, 4)])
register("translate", [Step("translate", step_translate, 1)])
register("tts", [Step("tts", step_tts, 1)])
register("mix", [Step("separate", step_separate, 2), Step("mix", step_mix, 1)])
register("separate", [Step("separate", step_separate, 1)])
register("render_dub", [Step("render", step_render_dub, 1)])
register("export_audio", [Step("export_audio", step_export_audio, 1)])
register("dub_all", [Step("prepare", step_prepare, 1), Step("transcribe", step_transcribe, 4),
                     Step("translate", step_translate, 2), Step("tts", step_tts, 3),
                     Step("separate", step_separate, 2), Step("mix", step_mix, 1),
                     Step("render", step_render_dub, 3)])
register("dub_from_text", [Step("tts", step_tts, 3), Step("separate", step_separate, 2), Step("mix", step_mix, 1),
                           Step("render", step_render_dub, 3)])
register("recap_analyze", [Step("prepare", step_prepare, 1), Step("transcribe", step_transcribe, 3),
                           Step("scenes", step_scenes, 2), Step("recap_script", step_recap_script, 2)])
register("recap_render", [Step("recap_tts", step_recap_tts, 2), Step("recap_clips", step_recap_clips, 0.2),
                          Step("recap_render", step_recap_render, 4)])
register("scenes", [Step("scenes", step_scenes, 1)])
