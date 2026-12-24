# AI Movie Studio Khmer — v1.2

Automatic Khmer movie dubbing and Khmer movie recaps, with a FastAPI backend, an FFmpeg pipeline,
local speech recognition (SenseVoice / Whisper via sherpa-onnx), Gemini translation and storytelling,
and Khmer text-to-speech (Edge-TTS Piseth/Sreymom or Azure Speech).

> Only process media you own or have permission to use.

## 1. What it does

**AI Movie Dubbing**: upload → FFmpeg audio extraction → Silero VAD → SenseVoice/Whisper/Groq ASR with
automatic language detection and speaker identification → Gemini translation to natural spoken Khmer
(context-aware, glossary-consistent, strict Khmer validation gate with an automatic repair loop) → editable
dialogue and subtitle table → per-character Khmer voices → duration fitting (atempo up to 1.6×, uses
following silence, never truncates, warns on overflow) → VO track and ducked mix with the original
audio (original voices removed with Spleeter/UVR vocal separation, music and effects kept) → MP4 with burned Khmer subtitles (Kantumruy Pro) in 16:9, 9:16 or 1:1 at 720p or 1080p.

**AI Movie Recap**: scene detection → keyframes and dialogue per scene → Gemini (vision) writes a
grounded Khmer narration script with an opening hook in one of six styles (action, romance, comedy,
drama, revenge, historical/fantasy) → script validation (blocks that cite no real scene are dropped) →
review and edit in the Recap editor (text, order, scenes) → narrator TTS → automatic clip selection
→ assembled recap MP4 with ducked original audio, subtitles, logo, intro and outro.

**Video Cutter** (Khmer interface, no project needed): trim by hand, split a long movie into parts, or insert a short
video such as an ad at chosen times, then export a real MP4. The work happens in the browser. H.264 movies are copied
without re-encoding; only the short video and a few seconds around each insertion are converted. The cutter can also open
a project's uploaded MP4 or its exported MP4 directly.

## 2. Architecture

```
frontend/ (vanilla JS SPA, EN/KM UI, no build step)
   │  REST + chunked resumable upload
backend/app/main.py  (FastAPI)
   ├─ storage.py      projects / series glossary as JSON on disk (atomic .part → rename writes)
   ├─ jobs.py         background job manager: bounded workers, one job per project, pause/resume/cancel,
   │                  persisted state, recovery after restart ("interrupted" → auto re-queue)
   ├─ pipelines.py    idempotent steps (skip finished work; content-hash caches for TTS/tempo/render blocks)
   ├─ asr/engine.py   Silero VAD (streamed) → SenseVoice / Whisper (sherpa-onnx) or Groq Whisper API,
   │                  Whisper language ID, CAM++ speaker embeddings + clustering, pitch-based gender guess,
   │                  JSONL checkpoint per segment
   ├─ translate/      gemini.py (REST, JSON mode, retry/backoff), translator.py (chunks of 25, neighbour
   │                  context, glossary injection, timecode map: timestamps never sent to the AI),
   │                  khmer.py (validation gate + auto-fix)
   ├─ tts/engine.py   edge | azure | test_tone, voice presets, cache by hash
   ├─ separation.py   vocal/music separation (Spleeter 2-stems fast, UVR-MDX quality), 60 s chunks with context
   │                  padding + crossfade, checkpointed per chunk
   ├─ sync.py         fit planning, atempo, overlap detection, disk-backed VO track, sidechain ducking mix
   ├─ recap.py        scenes, map-reduce analysis for long films, grounded script validation, clip selection
   └─ video/          media.py (ffprobe, extraction, scene detection, encoder probe nvenc→qsv→amf→libx264),
                      render.py (layouts, blur/crop/pad, ASS subtitles with HarfBuzz shaping, watermark,
                      intro/outro, recap blocks, concat), subtitles.py (SRT/ASS, Khmer line wrapping)
```

Data lives in `data/` (or `DATA_DIR`): `projects/<id>/source.*`, `work/` (intermediate outputs:
16 kHz ASR audio, 48 kHz background, TTS clips, fitted clips, keyframes, render blocks), `exports/`.

## 3. Test status (what was actually run)

| Area | Status |
|---|---|
| FFmpeg extraction, probing, scene detection, rendering 16:9 / 9:16 / 1:1, 720p | Tested (real FFmpeg 6.1) |
| 1080p rendering | Tested once via the UI (default setting) |
| Silero VAD + SenseVoice ASR, auto language detection, speaker clustering | Tested on a 4-language test clip (zh/en/ko/ja) |
| Whisper small (local) for Vietnamese / Thai | Tested on real vi/th speech (Edge-TTS voices): language auto-detected, engine switched from SenseVoice to Whisper automatically, 2 speakers separated, about 1 wrong word per language |
| Vocal removal (Spleeter, UVR) | Tested: speech reduced by more than 15 dB (Spleeter, about 20 dB; UVR about 27 dB), music unchanged, no clicks at chunk joins, resume after interruption reuses finished chunks |
| Groq Whisper API | Tested with a mocked HTTP server only (no key; api.groq.com blocked in the build sandbox) |
| Gemini translation, repair loop, glossary suggestions, recap scripts | Tested with a mocked Gemini API only (no key provided). Real model quality is untested |
| Khmer gate, SRT/ASS, Khmer subtitle shaping | Tested (rendered frames checked visually) |
| Edge-TTS Piseth / Sreymom + presets | Tested for real (live Microsoft service) and used in a full real dub render |
| Azure Speech | Tested with a mocked HTTP server only (no key) |
| Sync: tempo fit, overflow warning, no truncation, ducked mix | Tested |
| Jobs: pause/resume (continues where it stopped), cancel, recovery after restart | Tested |
| Chunked resumable upload, path traversal block, secrets never returned, APP_TOKEN auth | Tested |
| Web UI (create, upload, ASR, SRT import, voices, mix, render, timeline, recap editor, export, settings, Khmer UI, mobile) | Driven in headless Chrome |
| Video Cutter inside the studio: trim, split, insert and export, from disk and from a project | Driven in headless Chromium on Linux with a stand-in for the save dialog; every movie frame and the sound of the exports compared with the source. Not tested on Windows |
| Windows one-click installer | `.github/workflows/windows-installer.yml` runs it on Windows Server 2022 and 2025 without Python, FFmpeg or the Visual C++ runtime, then runs the tests with what it installed. Message boxes and SmartScreen are not covered |
| Docker image | Written, not executed (no Docker daemon in the build environment) |
| GPU (CUDA/NVENC) | Code paths present; untested (no GPU) |

Run the tests: `pip install -r requirements-dev.txt && pytest -q` (36 tests; add `EDGE_TTS_TEST=1` to include the live Edge-TTS check).

## 4. Installation

### Linux / macOS (local or cloud VM)
```bash
sudo apt install ffmpeg            # or: brew install ffmpeg
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
./scripts/download_models.sh       # ~1 GB: SenseVoice, Whisper small, Spleeter, VAD, speaker ID
                                   # options: WHISPER_SIZE=medium|large-v3|tiny  SEPARATION=uvr|all|none
cp .env.example .env               # add keys here or later in Settings
./run.sh                           # http://127.0.0.1:8000
```

### Windows (one click, for people who are not developers)
Build the package with `python scripts/build_windows_installer.py AI-Movie-Studio-Khmer.zip` and send the zip. The person
extracts it and double-clicks **INSTALL**. It needs no administrator rights, Python or FFmpeg: it downloads its own copies
(about 1.1 GB with the speech models, checked against fixed SHA-256 sums) into `C:\AI Movie Studio`, or onto the drive with the
most space when C: has less than 20 GB free, and puts a shortcut on the Desktop. Running INSTALL again continues an interrupted
install or updates the program; projects and keys in `data\` stay. Khmer steps are in `README-KHMER.txt` inside the zip.

### Windows (from the source folder)
1. Install Python 3.10+ from python.org and FFmpeg: `winget install Gyan.FFmpeg`.
2. Double-click `install_windows.bat` (creates `.venv`, installs packages, downloads models).
3. Double-click `run_windows.bat`; the browser opens at http://127.0.0.1:8000.

### Cloud server (Docker)
```bash
cp .env.example .env    # set APP_TOKEN to a long random password, plus your API keys
docker compose up -d --build
```
Put it behind HTTPS (Caddy, Nginx or a cloud load balancer) and raise the proxy's request-body limit
(uploads arrive in 8 MB chunks, so 16 MB is enough). Use `MAX_CONCURRENT_JOBS` to match CPU cores
(each job uses several threads). Persistent data is in the `aimovie-data` volume.

## 5. API keys and costs

| Service | Used for | Key | Cost |
|---|---|---|---|
| Google Gemini | translation, glossary suggestions, recap script (vision) | `GEMINI_API_KEY` | free tier, then per token; recap sends up to 60 keyframes per request |
| Groq | optional cloud Whisper ASR | `GROQ_API_KEY` | free tier, then per audio hour |
| Azure Speech | optional official Khmer TTS | `AZURE_SPEECH_KEY`, `AZURE_SPEECH_REGION` | free tier, then per million characters |
| Edge-TTS | default Khmer TTS | none | free, but an unofficial Microsoft endpoint that can change or rate-limit; check Microsoft's terms for commercial use |

Keys stay on the server (`.env` or `data/secrets.env`, mode 600). The browser only sees whether a key
is configured.

## 6. Using it

1. **New project**: choose Dubbing or Recap, and optionally a Series (character memory shared across episodes).
2. **Upload** the movie (resumable; up to `MAX_UPLOAD_GB`, default 20 GB).
3. Dubbing: **Run full dubbing**, or step by step. Review lines in **Dialogue & subtitles** (filter
   "Only problems"). "Remove original voices" in project settings is on by default (Spleeter). Map speakers to characters and voices in **Speakers & characters**, drag voice
   blocks on the **Timeline** for manual timing, then **Sync & mix** and **Render**.
4. Recap: **Analyze movie**, edit blocks and scenes in the **Recap editor**, then **Render recap**.
   Without a Gemini key you can still write the blocks yourself after scene detection.
5. **Export**: MP4, MP3/WAV (mix and voice only), SRT (Khmer and original), TXT (narration script or
   Khmer dialogue), JSON (transcript and full project).

6. **Video Cutter** (left menu): choose a movie from the computer, or press **Cut / insert video** next to a project's
   movie or exported MP4. Use Chrome or Edge on a computer. Keep the studio's browser tab open until an export finishes;
   moving between projects is fine.

## 7. Known limitations (v1.0)

- Vocal separation removes most but not all of the original dialogue; loud shouting or singing can leak
  through faintly. UVR is cleaner than Spleeter but runs at roughly real-time speed on CPU (a 2-hour film
  takes about 1–2 hours), while Spleeter takes a few minutes.
- Speaker gender is estimated from pitch. Check it in Speakers & characters.
- Khmer subtitle wrapping breaks at spaces, or between letter clusters when a line has no spaces. It never
  splits a cluster, but it can split a word.
- SenseVoice does not support Vietnamese or Thai; those languages switch to Whisper (or Groq when a
  key is set) automatically. Whisper small on CPU runs at about 3–5× real time; use `medium`/`large-v3` or
  Groq for the best accuracy on difficult audio.
- Speaker identification quality depends on audio. Overlapping speech is flagged, not separated.
- Video Cutter: opens standard MP4/MOV only (no MKV, no fragmented MP4) and not Dolby AC-3/E-AC-3 sound. Movies that are
  not 8-bit H.264 are fully re-encoded when a video is inserted, which is slow. Its own labels are always in Khmer.
  Choosing a save folder needs `127.0.0.1`/`localhost` or HTTPS.

## 8. Video Cutter source

`frontend/cutter/` is a page of its own, shown in a frame: `mp4.js` (parser and lossless cutter), `insert.js` (Insert Video
engine), `app.js` (interface), `aac-worker.js` (AAC encoder), `studio.js` (opens project files; studio only).
`node scripts/build_cutter.js out.html` builds the standalone single-file version from the same source.
Browser tests are in `tests/cutter/` (Node, Playwright, NumPy and FFmpeg).

`aac-worker.js` is [@mediabunny/aac-encoder](https://github.com/Vanilagy/mediabunny) 1.66.8 (MPL-2.0), which contains
FFmpeg's libavcodec (LGPL-2.1+). The licences are in `frontend/cutter/licenses/`.
