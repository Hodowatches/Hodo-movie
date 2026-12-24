# Downloads the local speech models into .\models (uses curl.exe from Windows and python for unpacking: tar.exe on Windows 10 has no bzip2)
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..\models")
$B = "https://github.com/k2-fsa/sherpa-onnx/releases/download"
$Size = if ($env:WHISPER_SIZE) { $env:WHISPER_SIZE } else { "small" }
$Sep = if ($env:SEPARATION) { $env:SEPARATION } else { "spleeter" }
if (-not (Test-Path "silero_vad.onnx")) { curl.exe -fL -o silero_vad.onnx "$B/asr-models/silero_vad.onnx" }
if (-not (Test-Path "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17\model.int8.onnx")) {
  curl.exe -fL -o sv.tar.bz2 "$B/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17.tar.bz2"
  python -m tarfile -e sv.tar.bz2; if ($LASTEXITCODE) { throw "Could not unpack sv.tar.bz2" }; Remove-Item sv.tar.bz2
  Remove-Item "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17\model.onnx" -ErrorAction SilentlyContinue
}
if (-not (Test-Path "sherpa-onnx-whisper-$Size")) {
  curl.exe -fL -o wh.tar.bz2 "$B/asr-models/sherpa-onnx-whisper-$Size.tar.bz2"; python -m tarfile -e wh.tar.bz2; if ($LASTEXITCODE) { throw "Could not unpack wh.tar.bz2" }; Remove-Item wh.tar.bz2
}
if (($Sep -eq "spleeter" -or $Sep -eq "all") -and -not (Test-Path "sherpa-onnx-spleeter-2stems-fp16")) {
  curl.exe -fL -o sp.tar.bz2 "$B/source-separation-models/sherpa-onnx-spleeter-2stems-fp16.tar.bz2"; python -m tarfile -e sp.tar.bz2; if ($LASTEXITCODE) { throw "Could not unpack sp.tar.bz2" }; Remove-Item sp.tar.bz2
}
if (($Sep -eq "uvr" -or $Sep -eq "all") -and -not (Test-Path "UVR-MDX-NET-Voc_FT.onnx")) {
  curl.exe -fL -o UVR-MDX-NET-Voc_FT.onnx "$B/source-separation-models/UVR-MDX-NET-Voc_FT.onnx"
}
if (-not (Test-Path "campplus_spk.onnx")) { curl.exe -fL -o campplus_spk.onnx "$B/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx" }
Write-Host "Models ready."
