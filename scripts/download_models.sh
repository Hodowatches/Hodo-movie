#!/usr/bin/env bash
# Downloads the local speech models (~600 MB with Whisper tiny) into ./models
set -euo pipefail
cd "$(dirname "$0")/../models"
B=https://github.com/k2-fsa/sherpa-onnx/releases/download
SIZE="${WHISPER_SIZE:-small}"   # tiny | base | small | medium | large-v3
SEP="${SEPARATION:-spleeter}"     # spleeter | uvr | all | none
[ -f silero_vad.onnx ] || curl -fL -o silero_vad.onnx "$B/asr-models/silero_vad.onnx"
if [ ! -f sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/model.int8.onnx ]; then
  curl -fL -o sv.tar.bz2 "$B/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17.tar.bz2"
  tar -xjf sv.tar.bz2 --wildcards '*model.int8.onnx' '*tokens.txt' && rm sv.tar.bz2
fi
if [ ! -d "sherpa-onnx-whisper-$SIZE" ]; then
  curl -fL -o wh.tar.bz2 "$B/asr-models/sherpa-onnx-whisper-$SIZE.tar.bz2"
  tar -xjf wh.tar.bz2 --wildcards '*int8.onnx' '*tokens.txt' && rm wh.tar.bz2
fi
if [ "$SEP" = spleeter ] || [ "$SEP" = all ]; then
  if [ ! -d sherpa-onnx-spleeter-2stems-fp16 ]; then
    curl -fL -o sp.tar.bz2 "$B/source-separation-models/sherpa-onnx-spleeter-2stems-fp16.tar.bz2"
    tar -xjf sp.tar.bz2 && rm sp.tar.bz2
  fi
fi
if [ "$SEP" = uvr ] || [ "$SEP" = all ]; then
  [ -f UVR-MDX-NET-Voc_FT.onnx ] || curl -fL -o UVR-MDX-NET-Voc_FT.onnx "$B/source-separation-models/UVR-MDX-NET-Voc_FT.onnx"
fi
[ -f campplus_spk.onnx ] || curl -fL -o campplus_spk.onnx "$B/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"
echo "Models ready in $(pwd)"
