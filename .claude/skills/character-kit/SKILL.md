---
name: character-kit
description: Generate flat vector "character constructor" kits - a front-facing cut-out character built from rigid parts with round joints, with swappable heads (expressions), hair, hands, tops and bottoms, posed by rotating bones, and laid out as a kit sheet (rest figure, exploded parts, expressions, hair, hands, posed examples) or exported as single posed figures (SVG / pose JSON) for card art. Use whenever someone asks for a character kit, a character constructor or creator, a cut-out or puppet character, a turnaround, a rigged 2D person, swappable faces / hands / outfits, or a flat-style person for a card or illustration ("make a kit", "character sheet", "pose a colonist", "cut-out rig", "flat character").
metadata:
  author: High Frontier fan game (Claude Code), 2026-11-20
  version: "1.0"
---

# Character kit (flat cut-out style)

The owner, 2026-11-20, after skinned and traced figures were rejected ("her butt is
messed up, legs and arms are all wrong, arm sleeves not attached to body, I can see
a seam with skin"), sent stock "character constructor" sheets as the target: a
flat vector person drawn at rest, the same person exploded into parts, a row of
heads with expressions, a set of hands, arm variants and a posed example. "Do some
more research on this art style and make a proper skill for generating kits."
This skill is that style, written down as rules plus the code that follows them.

## The style (what makes it read as a "kit")

These are the conventions the stock kits share (Freepik / GraphicMama /
Creative Market "constructor" and "creation kit" packs, and the cut-out puppet
pipelines in Adobe Character Animator, Duik and Godot's cutout tutorial):

1. **Flat colour, no outlines, no gradients.** (Owner 2026-12-21: fully flat, `look.flat`; see the critique log below.) Each material (skin, shirt,
   trousers, hair, shoes) has exactly two tones: the base and ONE darker shade.
   The shade is a crescent on the side away from a fixed light (screen left).
   No black line art; shapes are separated by colour alone.
2. **Rigid parts, one per bone.** Head, neck, torso, pelvis, upper arm, forearm,
   hand, thigh, shin, foot. Nothing bends inside a part; posing only rotates parts
   about their joints (forward kinematics from the pelvis).
3. **Round joints, centred on the pivot, equal radius on both sides.** A limb
   segment is a capsule whose end circles sit ON the joints. The child's start
   circle has the same radius as the parent's end circle, so at any angle the
   child covers the parent's end exactly: no gap, no notch, no seam. This is the
   single rule that makes a cut-out rig look whole. The kits' exploded view shows
   it: every limb piece has a rounded end where it plugs in.
4. **Overlap hides the rest.** Parts that do not share a colour at a joint
   overlap instead: the sleeve cap (cloth colour) laps over the torso (same
   cloth); thigh tops tuck under the pelvis piece (the trouser top); the neck
   tucks under the torso neckline and the head. Character Animator attaches parts
   the same way (a child must overlap its parent to stay welded).
5. **Clothes belong to the part they cover.** A short sleeve is a flared piece on
   the upper arm with a straight hem; trousers are the pelvis piece plus the
   thigh / shin capsules in cloth colour; shorts are a hem on the thigh.
6. **Proportions: about 6.6 heads, big head, slim limbs, on the landmark
   guide below.** Stylised, not anatomical (stock flat kits sit between 5.5 and
   7 heads). Shoulders a little wider than the hips on men, hips wider and waist
   narrower on women. Short neck. See "Proportion guide".
7. **Simple face.** Dot eyes, short brow strokes, a tiny nose hook, a small
   mouth, optional blush ovals. Expressions are SWAPS of eyes / brows / mouth,
   never a deformation.
8. **Hands and heads are swaps.** Rotation alone cannot make a fist or a
   pointing finger, so each hand pose is its own drawing on the hand bone (the
   Godot cutout docs make the same point: use cel swaps for hands and feet).
9. **Draw order is part of the rig.** Back hair, arms marked behind, legs, pelvis,
   torso, neck, head, front arms, hands. Child-over-parent alone gets this wrong
   (a far arm over the torso), so order by layer, not by hierarchy.
10. **One view per part set.** Front first. A 3/4, side or back view is a new
    set of parts on its own rest skeleton (the kits draw a turnaround), not a
    rotation of the front parts.

## Owner critique log (2026-12-21, "That's All, Fricks!" cast) - follow these

The owner reviewed the first sitcom cast against a stock Freepik constructor kit
(flat man in a cream tee: arms close to the body, hands at the thigh, no shading)
and asked that every character-design critique land in this skill.

- **Flat colour by default for new casts: `look.flat = true`.** No shade
  crescents on the pieces ("it helps keeping the character flat in color").
  Per-piece crescents draw a stripe down every limb and made the arms read wrong.
- **Shading, if any, is a SHADER over the whole figure, never baked into the
  pieces** ("use a shader instead of adding it to the pieces"). Wrap the posed
  figure in one SVG filter (e.g. a soft inner shadow on the side away from the
  light: inverted alpha, offset, blur, composited in; see
  `tools/animatic/thats-all-fricks/index.html#figshade`).
- **No seam lines on flat colour** ("when color, do not add these lines"): no
  sleeve cuff stroke, belt stroke, chest strokes or shoe-sole stroke. They are
  tagged `seam: true` in `cutout.mjs` and `look.flat` drops them. Pattern and
  garment shapes (argyle, a vest's V and hem, print flowers) stay.
- **The forearm's end matches the hand's wrist, by TAPERING THE FOREARM, never
  by growing the hand** ("make sure the ends of the fore arms match the hand
  wrist size", then "hands are way too big" when the first fix scaled the hand
  up to the forearm's width and the palms covered half the thigh). In flat looks
  the hand keeps its size (the style's hand scale x 1.45, about half a head wrist to
  fingertip, fingertips at mid-thigh at rest) and the forearm capsule's
  wrist radius is set to half the hand rig's wrist width (`HAND_WRIST`), so the
  sleeve narrows into the hand. Check both: no step at the wrist, and the hand
  no bigger than the face is tall.
- **Patterns must read at small size, as the pattern** ("why does he have an ex").
  Argyle is a tiled field of diamonds tip to tip in two tones of the vest colour; the
  thin crossing overcheck lines were drawn once across the whole vest and read as a
  big X, so they are gone. Any pattern: check it on a figure about 100 px tall, and
  if a single stroke dominates it, cut it.
- **Arms at rest hug the body, elbows soft, hands at the SIDE of the thigh**
  ("his arms are kinda weird"). Not dead straight, not splayed out, not crossed
  in front of the hips. In animatic code the rest arms are
  `{ upperL: -1, foreL: 9, handL: 4, upperR: 1, foreR: -9, handR: -4 }`.
- **Hats sit OVER the hair; hair never pokes through.** Pair a cap with a short
  style (`buzz`). A backwards cap from the front is the crown plus the strap
  opening on the forehead; the brim is hidden behind the head (a visible brim
  read as a hat lid). `look.hat = 'capBack'`, `hatColor`.
- New swaps added for that cast: `vest` (`plain` / `argyle`, `vestColor`) over a
  long-sleeve shirt, `topPattern: 'hibiscus'` (`patternColor`) for a Hawaiian
  shirt, `hat: 'capBack'`.
- **Sitting facing the camera:** thighs foreshortened (`len` 0.5), knees spread
  apart, shins angled back in to the feet (`reach` with the knee bending
  outward). Knees together or straight legs read as standing in front of the seat.

### "Good Cop, Sad Cop" cast

- New options: tops `shirt` (tieColor, tieLoose) and `cardigan`; `coat: 'trench'`; `holster`;
  `glasses: 'round'`; `moustache`, `stubble`, `eyebags`; `hat: 'police'`; hair `receding`, `sidepart`,
  `topbun`; faces `sad`, `cry`, `hopeful`, `deadpan`.
- **A strap goes all the way down** (owner: "left harness thingy not going all the way down"): any
  harness, brace or belt runs from one edge to another on BOTH sides, never stops mid-chest.
- The neck sits under a shirt collar and tie, or it covers the knot.
- `drawCutout({ only: /regex/ })` draws part of a figure: body, then the table, then the arms on it.
- **Hands to the face, a mug, a held phone:** do not use `reach` with the wrist close to its own
  shoulder, it throws the elbow out sideways. Set the angles: upper about 20 out, fore about 170 back
  up, `len` upper 0.6 to 0.8 (the elbow comes toward us). Hang the prop off the wrist joint.

## Proportion guide (owner, 2026-12-21: "update the skill with this proportion guide to maintain consistency")

The owner sent the classic 8-head figure guides (front and side views, adult
male / female / child, each head unit numbered). The kit keeps the big
stylised head but puts every body landmark where those guides put it, relative
to the body. Measured in heads from the head top, on the rest skeleton
(`skeleton()` in `cutout.mjs`, one head = headTop to headBase):

| Landmark | Guide (8-head) | Kit (6.6-head) | Skeleton joint |
|---|---|---|---|
| Chin | 1 | 1 | `headBase` y -1.92 |
| Shoulders | about 1/3 head under the chin | 1.3 | `sh` y -1.6 |
| Elbow | waist / navel | 2.4 | `el` y -0.52 |
| Crotch | 4 (half the height) | about 3.4 (just over half) | pelvis 0, `hip` 0.14 |
| Wrist | at the crotch | 3.4 | `wr` y 0.5 |
| Fingertips | mid-thigh | 3.9 | `tip` y 1.0 |
| Knee | 6 (half way crotch to sole) | 4.7 | `kn` y 1.8 |
| Ankle / sole | 8 | 6.3 / 6.5 | `an` 3.36, sole `ROOT_TO_SOLE` 3.58 |

Rules that fall out of it:
- **Legs are about half the standing height.** A big head is paid for by a
  shorter torso, never by short legs.
- **Arms hang to the crotch at the wrist and mid-thigh at the fingertips.** If
  the hands end at the hip, the arms are too short; if they reach the knee, too
  long.
- **The hand is about half a head, wrist to fingertip, and never wider than
  the wrist allows** (see the hand rule in the critique log): the forearm tapers
  into it.
- **A child uses the same landmarks on about 5 heads** (guide: crotch at about
  3 of 5). Women and men share the vertical landmarks; only widths differ.
- **`restPose(x, footY, h)` puts the pelvis `ROOT_TO_SOLE` heads above the
  sole.** Import the constant; never hard-code the old 3.26. Code that converts
  metres to heads (an animatic's `hAt`) divides by the figure's full height in
  heads, about 6.57 with hair.
- **Check with the overlay.** `tools/animatic/thats-all-fricks/proportions.html`
  draws each cast member at rest with a head-unit ruler and the landmark ticks;
  render it after any change to the skeleton, a style, or a new build, and
  compare with the table.

## Builds and styles

- **Styles** (`look.style`, `STYLES` in cutout.mjs): `slim` (the first kit, too
  thin for the owner), `classic` (the default: thicker limbs, broader body, head
  1.12x, like the stock constructor kits), `chunky` (rounder, head 1.3x). Always
  get the skeleton with `skeletonFor(look)` so props land on the same joints the
  figure is drawn with.
- **Robot** (`body: 'robot'`, `ROBOT_LOOK`): the same skeleton in plates, with
  visible round joints, a visor and eye lights. Armour suits use it too.
- **Beard** (`look.beard`: short / full): a ring from the sideburns round the
  jaw, the mouth left open on top. Check beards on a big render; they go wrong
  easily.
- **Foreshortening** (`pose.len: { bone: factor }`): a limb pointing at the
  viewer is shortened along its bone (binoculars, a handshake toward the
  camera). A front view cannot bring hands to the face without it.
- **Reach** (`reach(sk, pose, side, [x, y], { limb, bend })`): two-bone IK for
  a hand or foot on a target. Try both `bend` signs and look: one usually
  crosses the body or folds the elbow backwards.

## Hands: the hand rig

`scripts/rig2d/hand.mjs` is a second rig with the body's rules: a skeleton
drawn once at rest (an open right hand, back view, fingers down; a side view
for grips), rigid round-jointed phalanges with matching radii at every joint,
and poses that only rotate bones (`rot`) or shorten a bone folded toward the
viewer (`len`). Joint limits: a thumb's outer joints only curl toward the palm,
and side-view finger joints only curl forward (the owner caught a thumb bent
backwards). `HAND_POSES` are settings of the rig (relaxed, open, wave, fist,
point, pointSide, peace, thumb, ok, hold, pinch, flat). A point with the arm out
sideways uses `pointSide` (the hand turned over, `flip: true`): the index finger
must run along the TOP of the fist, or the hand reads as pointing down (owner:
"why hands pointing down", "index finger should be pointed up"). Pose new hands in
`tools/rig2d/hand.html` (drag joints, fold sliders, copy the JSON). Hands are
FLAT: one colour, no shade crescent, no crease lines (the owner asked whether
hands need shading at all; the kits' hands have none). A thumbs-up is POSED
from the rig, never drawn as a special shape (the owner: "that's violating every
rule"): the hand turned on its side (palm -90), palm to the viewer, each
finger's first bone folded toward the viewer (short), its middle bone turned
back across the palm (flat, the scalloped edge shows them), thumb straight up
and short. A look's
`hands.L` / `hands.R` take a pose name or a pose object. Never draw hands as
loose generated finger sticks; that was rejected twice.

## The code

| File | What it is |
|---|---|
| `scripts/rig2d/cutout.mjs` | The kit. `skeleton(body)` (rest joints + joint radii per build), `fk` / `aim` (forward kinematics, turn a bone toward a point), shape builders (`capsule`, `sleeve`, `blob`), the parts (`buildParts(look)`: head + hair + face, torso, pelvis, arms, hands, legs, shoes), `drawCutout({ id, look, pose, explode })`, `drawHead`, `drawHand`, `OPTIONS` (every swap), `DEFAULT_LOOK`, `POSES` (named poses). Pure ES module. |
| `scripts/rig2d/kit-sheet.mjs` | Lays a kit sheet out: rest figure, exploded parts, the expression row, the hair row, the hand set, posed examples. `node scripts/rig2d/kit-sheet.mjs` writes `docs/design/kits/kit-female.svg` and `kit-male.svg`; `node scripts/rig2d/kit-sheet.mjs look.json out.svg` builds one from a look. |
| `scripts/rig2d/hand.mjs` | The hand rig: rest skeletons (back, side), FK with joint limits, `handPieces(pose)`, `HAND_POSES`. |
| `tools/rig2d/hand.html` | The hand editor: drag a joint, fold sliders per finger, back / side view, copy the pose JSON. |
| `scripts/colonist-art-traced.mjs` | The colonist card FRONTS with people: `FIGS` (each card's people as `{ fid, look, pose(sk) }`) and the backdrop + props per card, hung off the posed joints. |
| `scripts/colonist-art-backs.mjs` | The promoted (purple) sides, second pass: kit people and the redrawn non-human subjects. |
| `scripts/gen-colonist-art.mjs` | Writes every `assets/colonists/<id>-<front|back>.svg` and `data/colonist-art.js`. Later passes override earlier ones per id (`emit` skips an id a later module owns). |
| `tools/rig2d/` | The browser app: the character at rest; drag a joint to rotate its bone (drag the pelvis to move), pose presets, every look option, arms behind, download SVG, copy / apply / load figure JSON (`scripts/rig2d/figures/<name>.json`). |

Units: one head = 1, origin at the pelvis, y down, the figure's LEFT at +x. A pose
is `{ root:[x,y] px, scale px per head, rot:{ bone: local degrees, root: deg },
armsBehind:['L'|'R'] }`; positive degrees turn clockwise on screen, so an arm on
screen right (`...L`) lifts outward with NEGATIVE degrees and the screen-left arm
(`...R`) with positive.

## Run it

```
node scripts/rig2d/kit-sheet.mjs                 # the two default kit sheets
python3 -m http.server 8137                      # then open /tools/rig2d/
```

Render to PNG with headless Chromium (no `rsvg-convert` here): load the SVG into a
page with Playwright (`NODE_PATH=$(npm root -g)`) and screenshot it.

## Making a new kit

1. Pick the look: `{ body, skin, hair, hairStyle, face, top, topColor, collar,
   bottom, bottomColor, shoes, hands:{L,R}, blush }`. Keep to a small palette
   (two tones per material, at most five materials).
2. Build the sheet and LOOK at it before anything else. Check the rest figure for
   seams at every joint, sleeves reading as attached, hips and seat as one piece.
3. Pose figures in the app or in code (`POSES` plus local tweaks). Rotate from
   rest only; never move a joint directly.
4. Save each figure's JSON under `scripts/rig2d/figures/` so it can be rebuilt.

## Adding a part or a swap

- **A new garment / limb piece:** write it in rest coordinates on ONE bone, with
  its round end on the joint (`capsule`) and the same radius as its neighbour at
  that joint. If two colours meet at a joint, make one piece overlap the other
  instead of butting them.
- **A new hand pose:** pose it in `tools/rig2d/hand.html`, copy the JSON, add it
  to `HAND_POSES` in `hand.mjs` and its name to `OPTIONS.hand`. Never hand-draw a
  one-off hand shape.
- **A new expression or hair style:** a case in `faceShapes` / `hairShapes`,
  drawn on the face centre `cy`; hair that falls behind the body goes in `back`.
  Add the name to `OPTIONS`.
- **Views that exist:** front; `look.turn` (-1 to 1) for a three-quarter head on the
  front body; `look.view: 'back'` for an over-the-shoulder foreground; `look.view:
  'side'` (its own `sideSkeleton`, facing screen right, mirror to face left, same joint
  names, so poses, `reach` and lip sync carry over). In side view R is the near limb,
  an arm swings forward with negative degrees, sitting is thigh -88 / shin +90. Side
  hair is drawn for receding, topbun, buzz and bald; beards, hats and jackets are not
  drawn from the side yet. See them all in `tools/animatic/good-cop-sad-cop/views.html`.
- **Holding something** (owner: "his hands arent holding the note pad"): a hand NEXT to
  a sheet is not holding it. "Thumbs go on the inside when holding paper": the thumb is on
  the HOLDER's side. When we see the back of the page someone is reading, draw the page
  first, then the `grip` hand over its edge (fingers only, wrist well outside the edge). A
  thumb shows only on something held up for US to see. A box in profile rests ON the hand.
- **Which way the thumbs point** (owner: "if palm is facing camera, thumbs face in"): hands
  up, fingers up, palms to camera: thumbs point IN toward the head (`palm`). `open` and
  `wave` show the BACK of the hand, thumbs out: right for hands on one's own cheeks, wrong
  for surrendering or waving at the viewer.

## One figure holding another's arm (owner 2026-12-21: "awkward arm position on okafor")

Never shorten the reaching arm to make it fit (`len` is for limbs pointing at the viewer): it
reads as a paddle stuck to the shoulder. Move the BODY to a forearm's length away, so the upper arm
hangs down, the elbow sits by the waist, only the forearm goes out, and the hand lies along the
forearm on the other's upper arm. The hand goes BEHIND the held arm
(owner: "go behind her arm"): draw the holder first, so the fingers show only in the gap past it. Too close, and the elbow folds across the chest.

## Checks before showing anyone

- Run the body-part checklist in the animatic skill's "Quality control" (outfit,
  head and hair, face, arms, hands, legs, feet), zoomed to about 300 px per figure,
  on a rest pose AND on raised-arm, pointing and seated poses: most faults the owner
  found only showed in a pose (a point upside down, a strap showing with the arm up).

- Render the kit sheet and at least three posed figures, and look: no seam or
  notch at any joint at any angle, no part floating free, arms behind are behind.
- Proportions on the guide: render the proportion overlay and check wrist at the
  crotch, fingertips mid-thigh, knee half way down the leg, legs about half the
  height; hands about half a head long; heads about 1/6.6 of the height.
- CLAUDE.md: SVG art goes to the owner as a rendered screenshot first, and only
  goes into the game after sign-off.

## Putting people on cards (colonist art)

1. Add the card to `FIGS` (fronts, `colonist-art-traced.mjs`) or `BACKS`
   (`colonist-art-backs.mjs` / `colonist-art-traced.mjs#BACKS`): one entry per
   person, `{ fid, look, pose: (sk) => pose }`. Get the skeleton with
   `skeletonFor(look)`, never `skeleton(body)` alone, or props land off the body.
2. Frame full figures on the 300 x 330 card at about 46 px a head, feet near
   y 324 (`at(x, foot, h, rot)`). Two people stand about 110 px apart.
3. Hang props off the posed joints: `F.m('<fid>.hand_r')`, `.head`, `.spine_03`
   (the MPFB names map to kit joints). Draw a prop held in a hand AFTER the
   figures and lay the gripping fingers back over it (the Teleoperators rose).
4. `node scripts/gen-colonist-art.mjs`, then render through the GAME's card
   renderer (`renderCard` from `js/game/card-ui.js`, no `type` option, so the
   card carries its real classes), not just the bare SVG.

### Pose cookbook

| Want | How |
|---|---|
| Hand on a target (a hologram, a knee, a screen) | `reach(sk, pose, 'L'|'R', [x, y], { bend })`; try both bend signs, keep the one whose elbow points out and down. |
| Handshake | both figures `reach` the SAME midpoint between them, about waist height, `hold` hands. Move the figures closer if `reach` cannot get there (it clamps). |
| Hands to the face (binoculars, chin) | foreshorten the upper arms (`len: { upperL: 0.5, upperR: 0.5 }`) then `reach`; without it the elbows fly up beside the head. |
| Hands on hips | `POSES.hipsHands` (upper -38 / 38, fore 78 / -78), fists. |
| Wave, cheer, point, shrug, think | `POSES.wave` / `cheer` / `point` / `shrug` / `think`, plus the matching hand pose. |
| Sitting cross-legged (levitating) | thighs -78 / 78, shins 150 / -150, hands `reach` the knees; drop the feet line to about y 300. |
| Stride | `POSES.stride`; a front view cannot sell a walk, so keep it small. |
| Two people meeting | each `reach`es toward the gap between them; draw the light / object over the hands. |
| Silhouettes (a family at dawn) | draw kit figures inside a flat-colour `feColorMatrix` filter with `color-interpolation-filters="sRGB"`. |
| Robots, armour | `ROBOT_LOOK` (same skeleton and poses). Robot hands are rigged hands in the joint colour. |

### What the owner rejected (do not repeat)

- Busts and figures generated procedurally, traced from renders, or fitted to 3D
  poses ("inspired drawings, not filters, not tracing"); anything posed that was
  not drawn at rest first.
- Skinny limbs (use `classic`), seams at joints, sleeves not attached, a broken
  hip / seat.
- Elbows in impossible places; a thumb bending backwards; generated finger
  sticks; shaded or outlined hands; a one-off drawn hand that skips the rig.
- Arms that do not meet in a handshake; a prop floating near a hand instead of
  held.
- A face half-covered by a plate that does not follow the head outline (split
  with a mask of the head, clipped at the centre line).
- Blur behind card text (a faint dark backing only).

## Comparing with the printed cards

Owner check before sign-off: a page with each colonist's printed front, ours,
printed promo side, ours. The printed scans live outside the repo (they are the
publisher's art); build the page in a temporary folder at the repo root, render it
full-page in Chromium, slice it into pages, and keep the result out of git. The
in-repo sheet of only OUR cards is `docs/design/kits/all-colonist-cards.jpg`.

- **Patterns fill the whole garment.** A print (argyle, hibiscus) tiles across
  the entire piece and is CLIPPED to its outline (`clip` on a shape), never a
  small patch in the middle (owner: "its not filling his torso").
- **Prints wrap round the body.** Lay the print on a cylinder (x = A sin(u/A),
  rows bowing slightly down at the front) so the motifs squeeze toward the
  sides; a flat field reads as a sticker (owner: "it needs to wrap around").
  The print must reach every edge of its garment: a plain margin, or a shade
  crescent on an overlay garment, reads as a second shape underneath (owner:
  "look at the sides", "you have a shape underneath"). Overlay garments (a
  vest) are flat, no shade crescent.
- **V-necks show the shirt, not skin.** Under a V-neck overlay the neck stops
  at the collar, the straps hug the neck and slope to a round armhole, and the
  V carries a ribbed band (owner: "the area between neck and shoulder needs
  fixing"). The straps run out UNDER the sleeve cap (within its radius of the
  shoulder joint) so the sleeve laps over the armhole at every arm angle; check a
  raised-arm pose, not just arms down.

## Tailoring (owner: the coat's folds "dont seem cohesive")

Collar, lapel and front edge are ONE garment: draw the front's edge as a single curve and
reuse the same curve as the lapel's inner edge, so nothing steps or gaps. The collar wraps the
neck, meets the lapel at a notch with one thin seam, and the lapel tapers out INTO the front
edge at the waist. No free zigzag shapes laid on top. Do the same in side view.
