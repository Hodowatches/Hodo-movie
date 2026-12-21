"""FFmpeg rendering: layouts (16:9, 9:16, 1:1), fit modes (blur/crop/pad),
Khmer subtitles (libass + Kantumruy Pro), watermark/logo, intro/outro,
recap segment assembly and final MP4 export."""
from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

from ..config import settings
from ..util import sha1
from . import media

if TYPE_CHECKING:
    from ..jobs import JobContext

FPS = 30
AR = 48000


def target_size(layout: str, resolution: int, src_w: int = 1920, src_h: int = 1080) -> tuple[int, int]:
    r = 1080 if int(resolution) >= 1080 else 720
    if layout == "9:16":
        return (r, int(r * 16 / 9) // 2 * 2)
    if layout == "1:1":
        return (r, r)
    if layout == "source":
        h = r if src_h <= src_w else int(r * src_h / src_w)
        w = int(h * src_w / src_h) // 2 * 2
        return (w, h // 2 * 2)
    return (int(r * 16 / 9) // 2 * 2, r)


def layout_filter(inp: str, out: str, w: int, h: int, fit: str) -> str:
    """Return a filtergraph chain from [inp] to [out] producing WxH, 30 fps, yuv420p."""
    norm = f"fps={FPS},format=yuv420p,setsar=1"
    if fit == "crop":
        return (f"[{inp}]scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},{norm}[{out}]")
    if fit == "pad":
        return (f"[{inp}]scale={w}:{h}:force_original_aspect_ratio=decrease,"
                f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:black,{norm}[{out}]")
    # blur: blurred cover background + fitted foreground (no black bars)
    return (f"[{inp}]split=2[{out}_a][{out}_b];"
            f"[{out}_a]scale={w // 4}:{h // 4}:force_original_aspect_ratio=increase,crop={w // 4}:{h // 4},"
            f"boxblur=10:2,scale={w}:{h}[{out}_bg];"
            f"[{out}_b]scale={w}:{h}:force_original_aspect_ratio=decrease[{out}_fg];"
            f"[{out}_bg][{out}_fg]overlay=(W-w)/2:(H-h)/2,{norm}[{out}]")


def _esc(path: Path) -> str:
    """Escape a path for use inside an FFmpeg filter argument."""
    s = str(path).replace("\\", "/")
    return s.replace(":", "\\:").replace("'", "\\'").replace(",", "\\,").replace("[", "\\[").replace("]", "\\]")


def subtitle_filter(inp: str, out: str, ass: Path) -> str:
    # shaping=complex (HarfBuzz) is required for correct Khmer: pre-base vowels, coeng subscripts
    return f"[{inp}]ass=filename='{_esc(ass)}':fontsdir='{_esc(settings.fonts_dir)}':shaping=complex[{out}]"


def watermark_inputs_and_filter(wm: dict, logo: Path | None, inp: str, out: str, w: int, idx: int) -> tuple[list[str], str]:
    if not logo or not logo.exists():
        return [], ""
    lw = max(16, int(w * float(wm.get("scale", 0.12))) // 2 * 2)
    op = max(0.0, min(1.0, float(wm.get("opacity", 0.8))))
    m = int(w * 0.03)
    pos = {
        "top-left": f"{m}:{m}",
        "top-right": f"W-w-{m}:{m}",
        "bottom-left": f"{m}:H-h-{m}",
        "bottom-right": f"W-w-{m}:H-h-{m}",
        "center": "(W-w)/2:(H-h)/2",
    }.get(wm.get("position", "top-right"), f"W-w-{m}:{m}")
    f = (f"[{idx}:v]scale={lw}:-1,format=rgba,colorchannelmixer=aa={op:.2f}[wm];"
         f"[{inp}][wm]overlay={pos}:format=auto[{out}]")
    return ["-loop", "1", "-i", str(logo)], f


def encode_args(audio_bitrate: str = "192k") -> list[str]:
    enc, opts = media.video_encoder()
    return ["-c:v", enc, *opts, "-pix_fmt", "yuv420p", "-color_primaries", "bt709", "-color_trc", "bt709",
            "-colorspace", "bt709", "-c:a", "aac", "-b:a", audio_bitrate, "-ar", str(AR), "-ac", "2",
            "-movflags", "+faststart"]


def normalize_clip(src: Path, out: Path, w: int, h: int, fit: str, ctx=None) -> Path:
    """Re-encode intro/outro to the exact output format so they can be concatenated."""
    if out.exists():
        return out
    info = media.probe(src)
    tmp = out.with_name(out.stem + ".part.mp4")
    args = ["-i", str(src)]
    if not info.get("has_audio"):
        args += ["-f", "lavfi", "-i", f"anullsrc=r={AR}:cl=stereo"]
    fc = layout_filter("0:v", "v", w, h, fit)
    amap = "0:a" if info.get("has_audio") else "1:a"
    media.run(media.ff(*args, "-filter_complex", fc, "-map", "[v]", "-map", amap, "-shortest", *encode_args(), str(tmp)), ctx)
    tmp.replace(out)
    return out


def concat(parts: list[Path], out: Path, ctx=None) -> Path:
    if len(parts) == 1:
        if parts[0] != out:
            import shutil

            tmp = out.with_name(out.stem + ".part.mp4")
            shutil.copyfile(parts[0], tmp)
            tmp.replace(out)
        return out
    lst = out.with_suffix(".txt")
    lst.write_text("".join(f"file '{p.resolve().as_posix()}'\n" for p in parts), encoding="utf-8")
    tmp = out.with_name(out.stem + ".part.mp4")
    media.run(media.ff("-f", "concat", "-safe", "0", "-i", str(lst), "-c", "copy", "-movflags", "+faststart", str(tmp)), ctx)
    tmp.replace(out)
    lst.unlink(missing_ok=True)
    return out


def render_dub(src: Path, audio: Path, out: Path, *, w: int, h: int, fit: str, ass: Path | None,
               logo: Path | None, wm: dict, duration: float, ctx: "JobContext | None" = None) -> Path:
    args = ["-i", str(src), "-i", str(audio)]
    chain = [layout_filter("0:v", "v0", w, h, fit)]
    cur = "v0"
    if ass is not None:
        chain.append(subtitle_filter(cur, "v1", ass))
        cur = "v1"
    extra, wf = watermark_inputs_and_filter(wm, logo, cur, "v2", w, 2)
    if wf:
        args += extra
        chain.append(wf)
        cur = "v2"
    tmp = out.with_name(out.stem + ".part.mp4")
    on_line = media.progress_parser(duration, lambda f: ctx.progress(f, f"Rendering video {f * 100:.0f}%")) if ctx else None
    media.run(media.ff(*args, "-filter_complex", ";".join(chain), "-map", f"[{cur}]", "-map", "1:a",
                       "-t", f"{duration:.3f}", *encode_args(), str(tmp)), ctx, on_line)
    tmp.replace(out)
    return out


def render_recap_segment(src: Path, has_audio: bool, clips: list[dict], narration: Path | None, out: Path, *,
                         w: int, h: int, fit: str, ass: Path | None, logo: Path | None, wm: dict,
                         duck: float = 0.18, min_duration: float = 0.0, ctx=None) -> Path:
    """One recap block: concatenated source clips + Khmer narration over ducked original audio."""
    args: list[str] = []
    for c in clips:
        args += ["-ss", f"{c['start']:.3f}", "-t", f"{max(0.1, c['end'] - c['start']):.3f}", "-i", str(src)]
    n = len(clips)
    fc = []
    for i in range(n):
        fc.append(layout_filter(f"{i}:v", f"lv{i}", w, h, fit))
        if has_audio:
            fc.append(f"[{i}:a]aresample={AR},aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS[la{i}]")
        else:
            d = clips[i]["end"] - clips[i]["start"]
            fc.append(f"anullsrc=r={AR}:cl=stereo,atrim=0:{d:.3f}[la{i}]")
    clip_total = sum(c["end"] - c["start"] for c in clips)
    hold = max(0.0, min_duration - clip_total)
    if hold > 0.01:
        # narration longer than available footage: hold the last frame instead of cutting speech
        fc.append("".join(f"[lv{i}][la{i}]" for i in range(n)) + f"concat=n={n}:v=1:a=1[cv0][ca0]")
        fc.append(f"[cv0]tpad=stop_mode=clone:stop_duration={hold:.3f}[cv]")
        fc.append(f"[ca0]apad=pad_dur={hold:.3f}[ca]")
    else:
        fc.append("".join(f"[lv{i}][la{i}]" for i in range(n)) + f"concat=n={n}:v=1:a=1[cv][ca]")
    cur = "cv"
    idx = n
    if narration is not None:
        args += ["-i", str(narration)]
        fc.append(f"[{idx}:a]aresample={AR},pan=stereo|c0=c0|c1=c0,apad[nar]")
        fc.append(f"[ca]volume={duck:.3f}[bgd]")
        fc.append("[bgd][nar]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[aout]")
        idx += 1
        amap = "[aout]"
    else:
        amap = "[ca]"
    if ass is not None:
        fc.append(subtitle_filter(cur, "sv", ass))
        cur = "sv"
    extra, wf = watermark_inputs_and_filter(wm, logo, cur, "wv", w, idx)
    if wf:
        args += extra
        fc.append(wf)
        cur = "wv"
    total = clip_total + hold
    tmp = out.with_name(out.stem + ".part.mp4")
    media.run(media.ff(*args, "-filter_complex", ";".join(fc), "-map", f"[{cur}]", "-map", amap,
                       "-t", f"{total:.3f}", *encode_args(), str(tmp)), ctx)
    tmp.replace(out)
    return out


def segment_hash(*parts) -> str:
    return sha1(*parts)
