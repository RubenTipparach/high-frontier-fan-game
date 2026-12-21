#!/usr/bin/env bash
# Build an animatic end to end:
#   tools/animatic/build.sh <episode-dir> [--sets] [--only wide|vertical]
# Steps: (re)render the Blender sets if missing or --sets, voice every line
# (Piper), time the words (Whisper), lip sync, mix the sound track, render every
# frame in headless Chromium (16:9 and 9:16, 4 workers each), encode with ffmpeg.
# Outputs <episode>/out/<name>-wide.mp4 and <name>-vertical.mp4.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
EP="$(cd "$1" && pwd)"; shift
NAME="$(basename "$EP")"
PY="$HERE/.cache/venv/bin/python"
SETS=0; ONLY=""
while [ $# -gt 0 ]; do case "$1" in --sets) SETS=1 ;; --only) ONLY="$2"; shift ;; esac; shift; done
[ -x "$PY" ] || "$HERE/setup.sh"

if [ -f "$EP/render_sets.py" ] && { [ $SETS = 1 ] || ! ls "$EP"/sets/*.jpg >/dev/null 2>&1; }; then   # flat-drawn episodes have none; any rendered set means skip
  "$PY" "$EP/render_sets.py" "$EP/sets"
fi
# sets ported from Pale-Blue-Dot's station mockup (station/README in the skill)
if [ -f "$EP/station/shots.json" ]; then
  for n in $(python3 -c "import json; print(' '.join(json.load(open('$EP/station/shots.json'))))"); do
    if [ $SETS = 1 ] || [ ! -s "$EP/sets/$n.jpg" ]; then "$HERE/station/sets.sh" "$EP" "$n"; fi
  done
fi
VPY="$PY"; grep -q kokoro_onnx "$EP/voices.py" && VPY="$HERE/.cache/vkok/bin/python"   # the realistic voices have their own env
"$VPY" "$EP/voices.py"
"$PY" "$EP/align.py"
"$PY" "$EP/lipsync.py"
"$PY" "$EP/mix.py"

PORT=8142
( cd "$REPO" && python3 -m http.server $PORT >/dev/null 2>&1 & echo $! > "$EP/.server.pid" )
trap 'kill $(cat "$EP/.server.pid") 2>/dev/null; rm -f "$EP/.server.pid"' EXIT
sleep 1
URL="http://localhost:$PORT/${EP#$REPO/}/index.html"
END=$(python3 -c "import json;print(json.load(open('$EP/ends.json'))['end'])")
N=$(python3 -c "print(int($END*24))")
Q=$(( (N + 3) / 4 ))
export NODE_PATH="$(npm root -g)"
mkdir -p "$EP/out"
render() {   # $1 = wide|vertical
  local dir="$EP/out/frames-$1" q="" vert=""
  [ "$1" = vertical ] && { q="?v"; vert=1; }
  rm -rf "$dir"
  for k in 0 1 2 3; do
    a=$((k * Q)); b=$(( (k + 1) * Q < N ? (k + 1) * Q : N ))
    VERT=$vert node "$HERE/frames.cjs" "$URL$q" "$dir" 24 $a $b &
  done
  wait
  ffmpeg -y -loglevel error -framerate 24 -i "$dir/%05d.jpg" -i "$EP/track.wav" -c:v libx264 -pix_fmt yuv420p \
    -crf 20 -preset medium -c:a aac -b:a 160k -shortest -movflags +faststart "$EP/out/$NAME-$1.mp4"
  echo "wrote $EP/out/$NAME-$1.mp4"
}
[ "$ONLY" = vertical ] || render wide
[ "$ONLY" = wide ] || render vertical
