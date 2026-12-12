#!/usr/bin/env bash
# Pre-render an episode's station sets from Pale-Blue-Dot's station mockup.
#   tools/animatic/station/sets.sh <episode-dir> [shot,...]
# <episode>/station/shots.json maps a set name to {glb: "ring:<room>"|"module:<room>"|"station:<look>",
# camera, dressing}; each renders to <episode>/sets/<name>.jpg. Needs the pale-blue-dot repo
# (PBD=/path/to/pale-blue-dot, default ../pale-blue-dot next to this repo).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../../.." && pwd)"
EP="$(cd "$1" && pwd)"; ONLY="${2:-}"
PBD="${PBD:-$(cd "$ROOT/.." && pwd)/pale-blue-dot}"; MOCK="$PBD/docs/mockups"
[ -f "$MOCK/station-interiors.html" ] || { echo "no station mockup at $MOCK (set PBD)"; exit 1; }
PY="$HERE/../.cache/venv/bin/python"; SH="$EP/station/shots.json"; GLB="$HERE/../.cache/station-glb"
names=$(python3 -c "import json,sys; d=json.load(open('$SH')); o='$ONLY'.split(',') if '$ONLY' else list(d); print(' '.join(o))")
jobs=$(python3 -c "import json; d=json.load(open('$SH')); print(' '.join(sorted({d[n]['glb'] for n in '$names'.split()})))")
missing=""; for j in $jobs; do [ -f "$GLB/${j/:/-}.glb" ] || missing="$missing $j"; done
if [ -n "$missing" ]; then
  (cd "$MOCK" && exec python3 -m http.server 8140 >/dev/null 2>&1) & SRV=$!; sleep 1
  NODE_PATH="$(npm root -g)" node "$HERE/export.cjs" "$MOCK" "$GLB" $missing
  kill $SRV
fi
for n in $names; do
  g=$(python3 -c "import json; print(json.load(open('$SH'))['$n']['glb'].replace(':','-'))")
  "$PY" "$HERE/render_station.py" "$GLB/$g.glb" "$EP/sets/$n.jpg" "$SH#$n" 2>&1 | grep -E "rendered|Error|Traceback" || true
done
