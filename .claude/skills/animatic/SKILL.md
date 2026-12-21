---
name: animatic
description: Make a short animated comedy video (an animatic) with the High Frontier colonists - script, storyboard, pre-rendered Blender sets, cut-out paper puppets from the character kit, scratch voices, word-timed lip sync, synthesized sound effects, burned-in subtitles - rendered to MP4 at 16:9 and 9:16 (TikTok / Shorts / Reels). Use whenever someone asks for a sketch, sitcom short, skit, cartoon, animatic, storyboard-to-video, promo clip, TikTok, or wants to change an existing short ("make the animatic", "re-render the short", "fix the lip sync", "vertical version", "Bernal Family").
metadata:
  author: Claude Code
  version: "1.0"
---

# Animatics: Bernal Family shorts

The first short, "Return to Office" (Bernal Family episode 1), was built this way on
2026-12-12, and every rule below is a note the owner made while watching it. The pipeline
lives in `tools/animatic/`; one folder per episode, `tools/animatic/<episode>/`.

**Branch rule:** this work goes on a `nodeploy` branch (`claude/nodeploy-...`): owner
2026-12-12, "this should be a nodeploy branch". None of it is game code, so it must never
trigger a deploy.

## The order of work (each step waits for the owner)

1. **Script.** A two-hander with two colonists from `data/colonists.js` whose card has a
   kit look in `colonist-art-traced.mjs`. Topical, short, punchy; one-minute target. The
   owner asked for "something current" over game-rules jokes, then "something else than
   IT", and a different pair of colonists each episode (see Episodes).
2. **Storyboard** as a published Artifact page (owner approves before anything moves):
   timing strip, one 16:9 frame per panel, shot / action / dialogue in screenplay type /
   sound / voice direction, cast with voice notes, sound palette, subtitle style. Frames
   use the real puppets and the real rendered sets, not sketches.
3. **Animatic**: `tools/animatic/build.sh tools/animatic/<episode>`. Send both MP4s.
4. **Notes from the owner** -> fix -> re-render both cuts (one `build.sh` run).

## Pipeline (tools/animatic)

| File | What it does |
|---|---|
| `setup.sh` | One-time: Python 3.11 env in `.cache/venv` (uv) with `bpy` (Blender 5), `piper-tts`, `numpy`, `faster-whisper`; downloads the two Piper voices to `.cache/voices`. |
| `build.sh <episode> [--sets] [--only wide/vertical]` | Everything below in order, outputs `<episode>/out/<episode>-wide.mp4` and `-vertical.mp4`. About 3 min with sets cached, plus about 5 min when the sets render. |
| `frames.cjs` | Headless Chromium frame renderer: loads the episode page, calls `renderFrame(t)` per frame, JPEG per frame. `VERT=1` for 1080 x 1920. |
| `station/` | Sets ported from Pale-Blue-Dot's station mockup (see below). |
| `<episode>/render_sets.py` | Blender (Cycles, CPU) sets: one function per set, `render(name)` to `sets/<name>.jpg` at 1280 x 720. |
| `<episode>/voices.py` | The SCRIPT: `PANELS = [(board start, board end, [(speaker, subtitle, spoken text)])]`. Piper voices each line; panels stretch to fit the read; writes `vo/*.wav` and `schedule.json`. |
| `<episode>/align.py` | faster-whisper word timestamps per clip. |
| `<episode>/lipsync.py` | Voiced span (on / off) from energy, Whisper word times mapped onto it, and a mouth shape per frame. |
| `<episode>/mix.py` | Synthesized sound track (room tone, effects, plucked bass) + VO, `track.wav`; `ends.json` (cut, end). |
| `<episode>/anim.js` + `index.html` | The picture: plates, puppets, gags, camera, subtitles, both aspect ratios. |
| `storyboard.py <episode> <keyframes> <out.html>` | The storyboard page: one key frame per panel rendered by the episode's own `anim.js` (so the board is exactly what animates), timings + dialogue from `schedule.json`, shot / action / sound / voice notes, cast and sound palette from `<episode>/storyboard.json`. Episode 2 on. |
| `<episode>/storyboard-figs.mjs` | Episode 1 only: posed puppets for its hand-built storyboard page. |

Generated files (`.cache`, `sets/`, `vo/`, `out/`, `track.wav`, `schedule.json`,
`ends.json`) are git-ignored. A new episode: copy `secret-santa/` (the cleaner template:
`voices.py` takes `(min length, lead, tail, lines)` per panel and stores the spoken text in
the schedule), then rewrite the panels in `voices.py`, `anim.js` and `mix.py`, the sets in
`render_sets.py`, and `storyboard.json`.

**Station sets from Pale-Blue-Dot (owner 2026-12-12: "Port over my station ... so we can use
various scenes from it").** The owner's `pale-blue-dot` repo has a three.js station mockup
(`docs/mockups/station-interiors.html`). It has ring rooms with gravity (lift lobby, gym,
theater, dining hall, medical bay, botany, restroom, showers, sleeping quarters), zero-g
modules (lab, servers, maintenance, life support, comms, bridge, telescope, docking, EVA,
stowage, nodes) and the station exterior. `tools/animatic/station/` turns those rooms into
pre-rendered sets:
- `export.cjs` serves a patched copy of the page, using request interception, so nothing in
  that repo changes. It saves each room as `.glb` with three.js's GLTFExporter, and the
  mockup's camera rides along.
- `render_station.py` imports a room into Blender and makes the unlit lamp faces real
  emitters. It rescales the lamps, adds stars, and turns the room so shots are written in
  room metres: x across, y along, z up, origin on the floor under the mockup camera. Shot
  options:
  - `cam` / `at` / `lens`;
  - `clear: [[x, y, r]]` lifts floor furniture out where the puppets stand;
  - `festive` adds tinsel, string lights and trees, standing on the ring floor by ray cast;
  - `top: [x0, y0, x1, y1, zc]` renders an ortho plan for finding shots;
  - `px`: closest or linear, for the 64 px tiles.
- `sets.sh <episode> [names]` renders `<episode>/station/shots.json` to `<episode>/sets/`.
  Clone pale-blue-dot next to this repo, or set `PBD`.

Framing for the puppets: their feet sit on the 89% line and they stand about 60% of frame
height. So a camera at 1.1 m, level, lens 18, puts them 2.5 m out. Find a spot with open
floor there in the `top` plan, or `clear` it.

**Ring interiors (owner 2026-12-12: "bottom is curved, backdrop and ceiling is not").** A
Bernal module is a section of the spin ring, so EVERY surface shares one axis (Pale-Blue-Dot's
`docs/mockups/station-interiors.html` method): sweep one cross-section `[(r, y)]` round the
axis. Floor = outer radius, ceiling = inner radius, the walls the camera faces are planes of
constant y between them (bottom edge on the floor arc, top edge on the ceiling arc), with
chamfers at the corners and pressure-frame collars as the ribs. Build the walls from small
cells, UV-map them in metres so the plates follow the curve, stand props square to the floor
(`on_floor` / `on_wall`), and keep frames clear of the windows. `secret-santa/render_sets.py`
(`sweep_mesh`) is the reference. Never put a flat wall or ceiling against a curved floor.

**Storyboard workflow (episode 2 on):** voice first (`voices.py`, `align.py`,
`lipsync.py`, `mix.py`) so the strip carries real timings; write `anim.js`; render one key
frame per panel with `frames.cjs` (frame numbers in `<keys>/keys.json`); build the page
with `storyboard.py`; publish it as an Artifact for sign-off.

## Episodes

| # | Folder | Cast | Notes |
|---|---|---|---|
| 1 | `return-to-office/` | Duke (Botany Bay Convicts), Anselm (Vatican Observers) | Return-to-office email at Neptune. 1:16. |
| 2 | `secret-santa/` | Vee (VR Simulcasters), Malcolm (Malcolm) | Livestreamed Secret Santa; festive module set. About 0:38. The owner asked for a non-IT topic and different characters than episode 1. |
| - | `thats-all-fricks/` | Gary, Linda, Kyle, Doug (original, not High Frontier) | 90s sitcom parody; the laugh track is the villain. every reaction and effect is a real CC0 recording (`art/sfx/`); no on-screen sign. About 1:34. |

## Rules the owner set (do not relearn them)

**Characters**
- Puppets come from the character kit (`character-kit` skill, `scripts/rig2d/cutout.mjs`),
  in the SAME looks as the colonist cards (`scripts/colonist-art-traced.mjs` FIGS). Hard
  requirement: "Use paper puppet system". Never hand-draw people.
- Pose by rotating bones and `reach` (IK). A hand to the face needs the upper arm
  foreshortened (`pose.len = { upperR: 0.55, foreR: 0.85 }`) with the elbow bending down
  (bend +1), or the elbow flies out and the arm crosses the chest ("Bad ik pose").
- A held cup stops at the mouth corner, never over the face, and nobody drinks mid-line:
  ease the action out 0.5 s around the character's lines (`talkNear`).
- Lip sync swaps the MOUTH ONLY (`look.mouth`): eyes and brows keep the expression
  ("Eyebrows and eyes should be independent of mouth movement"). Use the full Preston
  Blair set (AI, E, O, U, MBP, FV, L, etc) driven by the spoken text, not an open / shut
  flap ("more mouth shapes for different sounds").
- Soft contact shadows under feet (not under a floating character).

**Sets**
- Backgrounds are pre-rendered 3D (Blender Cycles), puppets composited flat on top
  ("look more pre-rendered").
- Interiors are fully ENCLOSED (walls all round, ceiling, a wall behind the camera) so the
  light bounces ("Make sure the interior is actually enclosed", "proper bounce light").
- NO sunlight inside. The sun lights only what is outside (light linking:
  `sun.light_linking.receiver_collection` / `blocker_collection` = the outside
  collection). Interiors are lit by their own fixtures. ("No sunlight on interior at all.
  Only on Neptune.")
- **House sets (owner critique on the sitcom living room, 2026-12-21).** Stairs run
  along the back wall BEHIND the sofa, at 30-37 degrees (35 used), never a steep
  ladder. The flight climbs toward the side the owner asks for (here: up to the
  RIGHT) and its bottom step stands in OPEN floor with a clear walk-up, so a puppet can
  plausibly reach it: keep the sofa forward of and to one side of the foot of the
  stairs, and nothing (lamp, table) in that path. Treads are FLUSH with the step faces
  (no nosing sticking out past the stair wall), and anything hung on the stair wall
  (a painting) sits fully below the stringer and in front of it, never crossing it.
  Props never pass into walls (check a plant's leaves against the side wall, a floor
  lamp's base against the corner). Keep openings (door, hatch, window) spaced so their
  frames never touch each other or the stairs. Check every set render at full size for
  intersections before sending.
- **Windows and frames (owner, 2026-12-21: "you just make a frame and extrude", "or
  just boolean it").** A frame is ONE solid: a rectangle with a rectangular hole,
  extruded (`frame()` in `thats-all-fricks/render_sets.py`, bmesh), or a box with a
  boolean hole. Never assemble one from many overlapping boxes: the overlaps leave
  black specks and gaps at the corners. A window is: the wall opening (boolean), a
  liner frame through the wall's depth, a casing frame on the wall face that goes ALL
  the way round, a sill, and a sash frame with a meeting rail.
- **The view outside a window is a flat painted backing**, not 3D scenery: draw a
  simple SVG (sky gradient, clouds, tree line, rooftops, hedge), render it to PNG
  (`art/window-view.png`), and put it on a camera-facing plane as pure emission
  (`backing()`), sized so the opening frames the whole picture. 3D houses and trees
  behind a window read as "just a lighter wall" or another room.
- Blender gotchas: a cylinder used as a floor drum needs `end_fill_type='NOTHING'` or its
  cap fills the frame; the AgX transform washes out blues, so planets need deep base
  colours; parent multi-part props to an empty and rotate the empty.

**Period**
- A parody stays true to its era: nothing on screen the period didn't have. A 90s
  sitcom logo is plain chunky lettering with a regular apostrophe, never an emoji or
  icon standing in for a letter (owner: "no rocket emoji, just regular apostrophe, 90s
  didnt have emojis remember").

**Sound and timing**
- The cut follows the voice track. A natural read decides the panel lengths; say so when
  the runtime grows past the brief, and offer line cuts rather than faster speech.
- Every clip has silent head and tail (about 0.2 s / 0.3 s). Subtitles, mouths and gags key
  off the VOICED span (`on` / `off`) and Whisper word times, never the clip start ("Audio
  out of sync with animation"). A gag lands on its word: `wordT(line, word)` in `anim.js`.
- Sound effects for a gag use the same cue time in `mix.py`.
- Scratch voices: Piper `en_GB-northern_english_male-medium` (Duke, length 0.8) and
  `en_GB-alan-medium` (Anselm, 0.92). There is no Australian Piper voice.

**Formats**
- Two cuts every time: 16:9 1280 x 720 and 9:16 1080 x 1920, same track.
- Vertical is a REFRAME, not a crop: the window pans to the speaker (0.45 s ease), screens
  become a portrait phone, gags and insets are placed inside the window clear of faces,
  subtitles are large (60 px bold, black edge) above the TikTok caption / button zone.
- Subtitles: white bold with a hard black edge, two lines (16:9) or three (9:16).

## Checks before sending a video

- Pull frames at the cue words and look: each gag on its word, nothing covering a face,
  subtitles clear of screens and props, vertical window on the right person.
- `ffprobe` both outputs: same duration, audio and video starting at 0.
- The audio cannot be listened to here: say so, and check cue times numerically
  (word times vs the frame where the gag starts).

## Laugh track and sound rules (owner)

- **Every audience reaction is a real recording. Never synthesize one.** The
  owner rejected the synthesized laughs, cheers, oohs and awws as awful
  ("all audience reactions MUST use real audio sample"). Sound effects (doors,
  crashes) are real recordings too. Only the theme music may be synthesized.
- **Applause stays in; no on-screen sign.** A LAUGH / APPLAUSE sign was rejected
  ("get rid of this"); the laugh track is heard, never shown.
- **CC0 only.** Freesound sound pages load even though its search is blocked:
  find candidates with a web search, open each page, read its license link, take
  the `cdn.freesound.org/previews/...-hq.mp3`. CC BY files are out (they need an
  on-screen credit).
- **Cut, do not stretch.** Plot each file's loudness to find bursts (a vintage
  audience recording breaks into clean laugh bursts), cut them into
  `<ep>/art/sfx/` with ffmpeg (fade out), and log source / author / cut in
  `art/sfx/CREDITS.md`. Check a laugh clip has no talking with the faster-whisper
  VAD (`vad_filter=True` finds 0 s of speech); whisper's text is useless on
  noise, it invents words.
