Models are downloaded by `scripts/download_models.sh` (Linux/macOS) or `scripts\download_models.ps1` (Windows):

- silero_vad.onnx — Silero VAD
- sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/ — SenseVoice-Small (int8 ONNX)
- sherpa-onnx-whisper-<size>/ — Whisper for Vietnamese/Thai (small by default, ~360 MB int8; WHISPER_SIZE=medium/large-v3 for better accuracy, tiny for low-end PCs)
- sherpa-onnx-spleeter-2stems-fp16/ — Spleeter vocal/music separation (default)
- UVR-MDX-NET-Voc_FT.onnx — UVR separation, higher quality, slower (SEPARATION=uvr or all)
- campplus_spk.onnx — 3D-Speaker CAM++ speaker embedding (speaker identification)

All come from https://github.com/k2-fsa/sherpa-onnx/releases
