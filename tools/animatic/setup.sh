#!/usr/bin/env bash
# One-time setup for the animatic pipeline: a Python 3.11 env with Blender (bpy),
# Piper TTS, numpy and faster-whisper, plus the Piper voices (libritts_r is many speakers: the studio audience). Everything
# lands in tools/animatic/.cache (git-ignored). Safe to re-run.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
C="$HERE/.cache"
mkdir -p "$C/voices"
if [ ! -x "$C/venv/bin/python" ]; then
  uv venv -q -p 3.11 "$C/venv"
fi
VIRTUAL_ENV="$C/venv" uv pip install -q bpy piper-tts numpy faster-whisper
cd "$C/voices"
for v in en/en_GB/northern_english_male/medium/en_GB-northern_english_male-medium \
         en/en_GB/alan/medium/en_GB-alan-medium \
         en/en_US/amy/medium/en_US-amy-medium \
         en/en_US/joe/medium/en_US-joe-medium \
         en/en_US/bryce/medium/en_US-bryce-medium \
         en/en_US/hfc_male/medium/en_US-hfc_male-medium \
         en/en_US/ryan/medium/en_US-ryan-medium \
         en/en_US/john/medium/en_US-john-medium \
         en/en_US/hfc_female/medium/en_US-hfc_female-medium \
         en/en_US/libritts_r/medium/en_US-libritts_r-medium; do
  b=$(basename "$v")
  [ -s "$b.onnx" ] || curl -sSL -o "$b.onnx" "https://huggingface.co/rhasspy/piper-voices/resolve/main/$v.onnx"
  [ -s "$b.onnx.json" ] || curl -sSL -o "$b.onnx.json" "https://huggingface.co/rhasspy/piper-voices/resolve/main/$v.onnx.json"
done
"$C/venv/bin/python" -c "import bpy, piper, numpy, faster_whisper; print('animatic env ok, Blender', bpy.app.version_string)"
