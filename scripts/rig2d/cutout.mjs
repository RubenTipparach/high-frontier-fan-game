// Cut-out character kit (owner 2026-11-20: rebuild the human rig in the flat
// "character constructor" style - rigid parts with round joints, swappable heads,
// hands and clothes, posed by rotating bones from a front-facing rest pose).
//
// The style, as used by flat vector character kits:
//  - FLAT fills, no outlines, no gradients. Each material has ONE shade tone,
//    drawn as a crescent on the side away from the light (light from screen left).
//  - RIGID parts, one per bone. A limb segment is a capsule whose round ends are
//    circles CENTRED ON THE JOINTS, with the same radius on both sides of a joint,
//    so a rotation never opens a gap or a seam (the child's end circle covers the
//    parent's exactly).
//  - Sleeves, trouser tops and collars are parts of the limb or torso they
//    cover; a sleeve's round cap overlaps the torso in the same cloth colour.
//  - Stylised proportions: about 6.3 heads, big head, dot eyes, small mouth.
//  - Hands, heads (expressions) and hair are SWAPS, not deformations.
//
// Units: one head = 1, origin at the pelvis, y down, the figure's LEFT at +x.
// Pure ES module (no DOM, no Node): the browser app and the build both import it.

const f2 = (n) => (+n).toFixed(2).replace(/\.?0+$/, '') || '0';
const P = (p) => `${f2(p[0])},${f2(p[1])}`;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
const mul = (a, k) => [a[0] * k, a[1] * k];
const len = (a) => Math.hypot(a[0], a[1]);
const unit = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l]; };
const perp = (a) => [-a[1], a[0]];
const rot = ([x, y], deg) => { const r = (deg * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r); return [x * c - y * s, x * s + y * c]; };

export function shade(hex, k = 0.84) {
  const n = parseInt(hex.slice(1), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v * k));
  return '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
}

// ---- skeleton ----------------------------------------------------------------------
export const BONES = {
  spine: ['pelvis', 'chest'], upperChest: ['chest', 'neck'], neckB: ['neck', 'headBase'], head: ['headBase', 'headTop'],
  clavL: ['neck', 'shL'], upperL: ['shL', 'elL'], foreL: ['elL', 'wrL'], handL: ['wrL', 'tipL'],
  clavR: ['neck', 'shR'], upperR: ['shR', 'elR'], foreR: ['elR', 'wrR'], handR: ['wrR', 'tipR'],
  pelL: ['pelvis', 'hipL'], thighL: ['hipL', 'knL'], shinL: ['knL', 'anL'], footL: ['anL', 'toeL'],
  pelR: ['pelvis', 'hipR'], thighR: ['hipR', 'knR'], shinR: ['knR', 'anR'], footR: ['anR', 'toeR'],
};
export const PARENT = {
  spine: null, upperChest: 'spine', neckB: 'upperChest', head: 'neckB',
  clavL: 'upperChest', upperL: 'clavL', foreL: 'upperL', handL: 'foreL',
  clavR: 'upperChest', upperR: 'clavR', foreR: 'upperR', handR: 'foreR',
  pelL: null, thighL: 'pelL', shinL: 'thighL', footL: 'shinL',
  pelR: null, thighR: 'pelR', shinR: 'thighR', footR: 'shinR',
};
const ORDER = Object.keys(PARENT);

// Body build -> rest joints + limb radii. female / male differ in shoulders,
// waist and hips; everything else is shared so heads and hands fit both.
// Body styles (owner 2026-11-20: "humans are a bit too skinny, try different art
// styles"): slim = the first kit; classic = the stock constructor kits (thicker
// limbs, broader body, bigger head); chunky = the rounder, big-headed kits.
export const STYLES = {
  slim: { limb: 1, shoulder: 0, hip: 0, torso: 1, head: 1, hand: 1, foot: 1 },
  classic: { limb: 1.38, shoulder: 0.07, hip: 0.04, torso: 1.16, head: 1.12, hand: 1.15, foot: 1.15 },
  chunky: { limb: 1.7, shoulder: 0.12, hip: 0.07, torso: 1.3, head: 1.3, hand: 1.3, foot: 1.3 },
};
export function skeleton(body = 'female', style = 'slim') {
  const m = body === 'male' || body === 'robot';
  const ST = body === 'robot' ? STYLES.slim : (STYLES[style] || STYLES.slim);
  const sh = (m ? 0.6 : 0.52) + ST.shoulder, hip = (m ? 0.22 : 0.25) + ST.hip;
  const J = {
    pelvis: [0, 0], chest: [0, -1.2], neck: [0, -1.74], headBase: [0, -1.92], headTop: [0, -2.92],
  };
  for (const [s, k] of [['L', 1], ['R', -1]]) {
    // proportions checked against the owner's 8-head figure guides (2026-12-21):
    // elbow at the waist, wrist at the crotch, fingertips at mid-thigh, knee half
    // way from crotch to sole, legs about half the standing height
    J['sh' + s] = [k * sh, -1.6]; J['el' + s] = [k * (sh + 0.1), -0.52]; J['wr' + s] = [k * (sh + 0.15), 0.5]; J['tip' + s] = [k * (sh + 0.17), 1.0];
    J['hip' + s] = [k * hip, 0.14]; J['kn' + s] = [k * (hip + 0.02), 1.8]; J['an' + s] = [k * (hip + 0.03), 3.36]; J['toe' + s] = [k * (hip + 0.13), 3.52];
  }
  const R = m
    ? { sh: 0.155, el: 0.12, wr: 0.095, hip: 0.22, kn: 0.165, an: 0.11 }
    : { sh: 0.14, el: 0.11, wr: 0.085, hip: 0.22, kn: 0.155, an: 0.1 };
  for (const k of Object.keys(R)) R[k] *= ST.limb;
  return { body: body === 'robot' ? 'robot' : m ? 'male' : 'female', J, R, ST };
}

// Forward kinematics. pose = { root:[x,y] px, scale px/head, rot:{ bone: local deg, root: deg } }
export function fk(sk, pose) {
  const world = {}, J = { pelvis: pose.root };
  const r0 = (pose.rot && pose.rot.root) || 0;
  for (const b of ORDER) {
    const [a, c] = BONES[b];
    const ang = (PARENT[b] ? world[PARENT[b]] : r0) + ((pose.rot && pose.rot[b]) || 0);
    world[b] = ang;
    const k = (pose.len && pose.len[b]) || 1;
    J[c] = add(J[a], mul(rot(sub(sk.J[c], sk.J[a]), ang), pose.scale * k));
  }
  world.root = r0;
  return { joints: J, world };
}
export function aim(sk, pose, b, p) {
  const { joints } = fk(sk, pose);
  const [a, c] = BONES[b];
  const cur = sub(joints[c], joints[a]), want = sub(p, joints[a]);
  const d = (Math.atan2(want[1], want[0]) - Math.atan2(cur[1], cur[0])) * 180 / Math.PI;
  return (((pose.rot && pose.rot[b]) || 0) + d + 540) % 360 - 180;
}
// pelvis to sole, in heads (the rest skeleton's ankle + the shoe)
export const ROOT_TO_SOLE = 3.58;
export function restPose(cx = 150, footY = 318, h = 46) {
  return { root: [cx, footY - ROOT_TO_SOLE * h], scale: h, rot: {}, armsBehind: [] };
}

// ---- shape builders (rest coordinates) ---------------------------------------------
// Capsule between two joint circles (radii ra at a, rb at b): the limb segment.
export function capsule(a, b, ra, rb) {
  const d = sub(b, a), L = len(d) || 1e-6, u = unit(d), n = perp(u);
  const c = Math.max(-0.99, Math.min(0.99, (ra - rb) / L)), s = Math.sqrt(1 - c * c);
  const dir = (sg) => add(mul(u, c), mul(n, sg * s));
  const pa1 = add(a, mul(dir(1), ra)), pa2 = add(a, mul(dir(-1), ra));
  const pb1 = add(b, mul(dir(1), rb)), pb2 = add(b, mul(dir(-1), rb));
  const big = c > 0 ? [0, 1] : [1, 0];   // [arc at b, arc at a]
  return `M${P(pa1)}L${P(pb1)}A${f2(rb)},${f2(rb)} 0 ${big[0]} 0 ${P(pb2)}L${P(pa2)}A${f2(ra)},${f2(ra)} 0 ${big[1]} 0 ${P(pa1)}Z`;
}
// A sleeve / short leg: round cap at a, straight hem at fraction t toward b, a
// little wider than the limb (cloth stands off the skin).
export function sleeve(a, b, ra, rb, t, flare = 1.12) {
  const d = sub(b, a), L = len(d) || 1e-6, u = unit(d), n = perp(u);
  const rA = ra * flare, rT = (ra + (rb - ra) * t) * flare, hem = add(a, mul(u, L * t));
  const c = Math.max(-0.99, Math.min(0.99, (rA - rT) / (L * t))), s = Math.sqrt(1 - c * c);
  const dir = (sg) => add(mul(u, c), mul(n, sg * s));
  const pa1 = add(a, mul(dir(1), rA)), pa2 = add(a, mul(dir(-1), rA));
  const h1 = add(hem, mul(n, rT)), h2 = add(hem, mul(n, -rT));
  return `M${P(pa1)}L${P(h1)}Q${P(add(hem, mul(u, 0.03)))} ${P(h2)}L${P(pa2)}A${f2(rA)},${f2(rA)} 0 1 0 ${P(pa1)}Z`;
}
// Smooth closed curve through points (Catmull-Rom).
export function blob(pts) {
  const n = pts.length;
  let d = `M${P(pts[0])}`;
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n], p1 = pts[i], p2 = pts[(i + 1) % n], p3 = pts[(i + 2) % n];
    d += `C${P(add(p1, mul(sub(p2, p0), 1 / 6)))} ${P(sub(p2, mul(sub(p3, p1), 1 / 6)))} ${P(p2)}`;
  }
  return d + 'Z';
}
const mirror = (pts, k) => pts.map(([x, y]) => [x * k, y]);
const sym = (half) => [...half, ...half.slice().reverse().map(([x, y]) => [-x, y])];   // half from top-centre down the +x side
const f3 = (n) => (+n).toFixed(3).replace(/\.?0+$/, '') || '0';   // small dots need the precision: a rounded radius can bend the arcs into a figure-8
const ell = (cx, cy, rx, ry) => `M${f3(cx - rx)},${f3(cy)}a${f3(rx)},${f3(ry)} 0 1 0 ${f3(2 * rx)},0a${f3(rx)},${f3(ry)} 0 1 0 ${f3(-2 * rx)},0Z`;

// ---- looks -------------------------------------------------------------------------
export const DEFAULT_LOOK = {
  style: 'classic', body: 'female', skin: '#f2c4a0', hair: '#2b2222', hairStyle: 'bob', face: 'smile',
  top: 'tee', topColor: '#efe4d3', collar: '#ffffff', bottom: 'trousers', bottomColor: '#5b2f2b', shoes: '#26262b',
  hands: { L: 'relaxed', R: 'relaxed' }, blush: true,
};
export const OPTIONS = {
  body: ['female', 'male', 'robot'],
  style: ['slim', 'classic', 'chunky'],
  hairStyle: ['tuft', 'bob', 'long', 'bun', 'ponytail', 'buzz', 'curly', 'bald', 'receding', 'sidepart', 'topbun'],
  view: ['', 'side', 'back'],            // side: its own skeleton, facing screen right (sideSkeleton); back: for over-the-shoulder foregrounds
  face: ['smile', 'grin', 'neutral', 'wink', 'frown', 'surprised', 'shout', 'smirk', 'sleepy', 'sad', 'cry', 'hopeful', 'deadpan'],
  beard: ['', 'short', 'full'],
  mouth: ['', 'AI', 'E', 'O', 'U', 'MBP', 'FV', 'L', 'etc'],   // lip-sync swaps (eyes / brows untouched)
  top: ['tee', 'polo', 'longsleeve', 'jacket', 'jumpsuit', 'shirt', 'cardigan'],   // shirt: collared, with a tie (tieColor, tieLoose); cardigan: open over a blouse (collar)
  bottom: ['trousers', 'shorts', 'skirt'],
  vest: ['', 'plain', 'argyle'],          // a sweater vest over the top (vestColor)
  hat: ['', 'capBack', 'police'],         // a baseball cap worn backwards, a peaked police cap (hatColor)
  coat: ['', 'trench'],                   // a long open coat over the top (coatColor): sleeves, lapels, skirts to the knee
  holster: [false, true],                 // shoulder-holster straps and a belt badge
  glasses: ['', 'round'],                 // glassesColor
  moustache: [false, true], stubble: [false, true], eyebags: [false, true],
  topPattern: ['', 'hibiscus'],
  flat: [false, true],                    // no shade crescents: flat colour only           // a print on the top (patternColor): a Hawaiian shirt
  hand: ['relaxed', 'open', 'wave', 'palm', 'grip', 'fist', 'point', 'peace', 'thumb', 'ok', 'hold', 'pinch', 'flat'],   // HAND_POSE_NAMES
};

// ---- parts -------------------------------------------------------------------------
// Each part: { bone, layer, shapes:[{ d, fill, shade? }] } in rest coordinates.
// shade: true draws the crescent of the darker tone on the shadow side.
function headParts(sk, look) {
  const skin = look.skin, hair = look.hair, J = sk.J;
  const cy = J.headBase[1] - 0.47;           // face centre
  const face = blob([[0, cy - 0.5], [0.3, cy - 0.44], [0.4, cy - 0.12], [0.37, cy + 0.2], [0.24, cy + 0.4], [0, cy + 0.47], [-0.24, cy + 0.4], [-0.37, cy + 0.2], [-0.4, cy - 0.12], [-0.3, cy - 0.44]]);
  // look.turn (-1 to 1): a three-quarter look to one side. The features slide that way
  // and narrow, the nose leads, the far ear goes behind the head.
  const T = look.turn || 0, tf = T ? `translate(${f2(0.105 * T)},0) scale(${f2(1 - 0.1 * Math.abs(T))},1)` : '';
  const slide = (shapes) => (tf ? shapes.map((q) => ({ ...q, tf })) : shapes);
  const ears = (T > 0.3 ? '' : ell(0.39 - 0.03 * Math.abs(T), cy + 0.02, 0.07, 0.1)) + (T < -0.3 ? '' : ell(-0.39 + 0.03 * Math.abs(T), cy + 0.02, 0.07, 0.1));
  const back = [], front = [];
  const H = hairShapes(look.hairStyle, cy, look.body);
  if (H.back) back.push({ d: H.back, fill: hair, shade: true });
  const out = [{ d: ears, fill: skin }, { d: (T > 0.3 ? '' : ell(0.4, cy + 0.03, 0.03, 0.05)) + (T < -0.3 ? '' : ell(-0.4, cy + 0.03, 0.03, 0.05)) || 'M0,0', fill: shade(skin, 0.86) }, { d: face, fill: skin, shade: true }];
  if (look.beard) {
    // a full beard: from the sideburns round the jaw, the mustache over the lip,
    // the mouth left open (drawn on top)
    const Y = (v) => cy + v;
    const outer = [[0.4, Y(-0.12)], [0.39, Y(0.14)], [0.32, Y(0.38)], [0.16, Y(0.54)], [0, Y(0.58)], [-0.16, Y(0.54)], [-0.32, Y(0.38)], [-0.39, Y(0.14)], [-0.4, Y(-0.12)]];
    const inner = look.beard === 'short'
      ? [[-0.34, Y(-0.1)], [-0.3, Y(0.14)], [-0.16, Y(0.2)], [0, Y(0.18)], [0.16, Y(0.2)], [0.3, Y(0.14)], [0.34, Y(-0.1)]]
      : [[-0.33, Y(-0.1)], [-0.27, Y(0.12)], [-0.14, Y(0.17)], [0, Y(0.15)], [0.14, Y(0.17)], [0.27, Y(0.12)], [0.33, Y(-0.1)]];
    out.push({ d: blob([...outer, ...inner]), fill: hair, shade: true });
    out.push({ tf, d: ell(0, cy + 0.26, 0.1, 0.05), fill: shade(skin, 0.8) });
  }
  const Yh = (v) => cy + v;
  if (look.stubble) out.push({ d: blob([[-0.375, Yh(0.1)], [-0.2, Yh(0.15)], [0, Yh(0.13)], [0.2, Yh(0.15)], [0.375, Yh(0.1)], [0.35, Yh(0.24)], [0.24, Yh(0.4)], [0, Yh(0.47)], [-0.24, Yh(0.4)], [-0.35, Yh(0.24)]]), fill: '#3a3a44', opacity: 0.13, clip: face });
  out.push(...slide(faceShapes(look.face, cy, skin, look.blush, look.mouth)));
  if (look.eyebags) out.push(...slide([-1, 1].map((k) => ({ d: `M${f2(k * 0.21)},${f2(Yh(0.09))}Q${f2(k * 0.15)},${f2(Yh(0.125))} ${f2(k * 0.09)},${f2(Yh(0.09))}`, stroke: shade(skin, 0.76), width: 0.022 }))));
  if (look.moustache) out.push({ tf, d: `M0,${f2(Yh(0.155))}C0.07,${f2(Yh(0.13))} 0.17,${f2(Yh(0.17))} 0.19,${f2(Yh(0.29))}C0.12,${f2(Yh(0.235))} 0.05,${f2(Yh(0.225))} 0,${f2(Yh(0.225))}C-0.05,${f2(Yh(0.225))} -0.12,${f2(Yh(0.235))} -0.19,${f2(Yh(0.29))}C-0.17,${f2(Yh(0.17))} -0.07,${f2(Yh(0.13))} 0,${f2(Yh(0.155))}Z`, fill: look.moustacheColor || hair });
  if (H.front) out.push({ d: H.front, fill: hair, shade: true });
  if (H.extra) out.push(...H.extra.map((d) => ({ d, fill: shade(hair, 0.82) })));
  if (look.hat === 'capBack') {
    // a cap worn backwards: the crown hugs the skull, the strap opening sits on
    // the forehead (hair showing through)
    const hc = look.hatColor || '#2f5fae', top = cy - 0.5, Y = (v) => cy + v;
    // (the brim points away from us, hidden behind the head)
    out.push({ d: blob([[0, top - 0.09], [0.3, top - 0.03], [0.43, Y(-0.3)], [0.44, Y(-0.16)], [0.2, Y(-0.21)], [0, Y(-0.22)], [-0.2, Y(-0.21)], [-0.44, Y(-0.16)], [-0.43, Y(-0.3)], [-0.3, top - 0.03]]), fill: hc, shade: true });
    out.push({ d: blob([[-0.14, Y(-0.215)], [-0.11, Y(-0.33)], [0, Y(-0.37)], [0.11, Y(-0.33)], [0.14, Y(-0.215)]]), fill: hair });
    out.push({ d: `M-0.13,${f2(Y(-0.3))}L0.13,${f2(Y(-0.3))}`, stroke: shade(hc, 0.7), width: 0.03 });
    out.push({ d: ell(0, top - 0.08, 0.04, 0.025), fill: shade(hc, 0.7) });
  }
  if (look.glasses) {
    const gc = look.glassesColor || '#2a2a30', ring = (x) => ell(x, Yh(0.025), 0.115, 0.105);
    out.push({ tf, d: ring(-0.155) + ring(0.155), fill: '#dfeefa', opacity: 0.22 });
    out.push({ tf, d: `${ring(-0.155)}${ring(0.155)}M-0.04,${f2(Yh(0.01))}Q0,${f2(Yh(-0.015))} 0.04,${f2(Yh(0.01))}M-0.27,${f2(Yh(0.0))}L-0.38,${f2(Yh(-0.02))}M0.27,${f2(Yh(0.0))}L0.38,${f2(Yh(-0.02))}`, stroke: gc, width: 0.03 });
  }
  if (look.hat === 'police') {
    // a peaked cap, front on: the wide soft crown, the band, the badge, the shiny peak
    const hc = look.hatColor || '#1e2c4a', top = cy - 0.5;
    out.push({ d: blob([[0, top - 0.24], [0.34, top - 0.2], [0.56, top - 0.06], [0.52, top + 0.05], [0.4, top + 0.13], [0, top + 0.15], [-0.4, top + 0.13], [-0.52, top + 0.05], [-0.56, top - 0.06], [-0.34, top - 0.2]]), fill: hc });
    out.push({ d: `M-0.41,${f2(top + 0.09)}Q0,${f2(top + 0.05)} 0.41,${f2(top + 0.09)}L0.42,${f2(top + 0.22)}Q0,${f2(top + 0.17)} -0.42,${f2(top + 0.22)}Z`, fill: shade(hc, 0.62) });
    out.push({ d: `M-0.4,${f2(top + 0.2)}Q0,${f2(top + 0.14)} 0.4,${f2(top + 0.2)}Q0.3,${f2(top + 0.36)} 0,${f2(top + 0.37)}Q-0.3,${f2(top + 0.36)} -0.4,${f2(top + 0.2)}Z`, fill: '#12151d' });
    out.push({ d: `M0,${f2(top - 0.15)}L0.09,${f2(top - 0.1)}L0.07,${f2(top + 0.03)}L0,${f2(top + 0.09)}L-0.07,${f2(top + 0.03)}L-0.09,${f2(top - 0.1)}Z`, fill: '#d9b85a' });
  }
  return { back, front: out };
}

// Mouth-only swaps for lip sync (look.mouth), drawn on the mouth line `my`: the
// classic cartoon set (Preston Blair). AI a/i, E e, O o, U u/w/oo, MBP m/b/p,
// FV f/v, L l/th, etc the other consonants. The eyes and brows never change.
const TEETH = '#ffffff', TONGUE = '#e07a7a';
const MOUTHS = {
  AI: (my, c) => [{ d: ell(0, my + 0.035, 0.085, 0.072), fill: c }, { d: `M-0.06,${f2(my - 0.02)}L0.06,${f2(my - 0.02)}L0.052,${f2(my + 0.006)}L-0.052,${f2(my + 0.006)}Z`, fill: TEETH }],
  E: (my, c) => [{ d: `M-0.1,${f2(my - 0.02)}Q0,${f2(my - 0.04)} 0.1,${f2(my - 0.02)}Q0.07,${f2(my + 0.07)} 0,${f2(my + 0.07)}Q-0.07,${f2(my + 0.07)} -0.1,${f2(my - 0.02)}Z`, fill: c },
    { d: `M-0.08,${f2(my - 0.022)}Q0,${f2(my - 0.036)} 0.08,${f2(my - 0.022)}L0.074,${f2(my + 0.006)}Q0,${f2(my - 0.006)} -0.074,${f2(my + 0.006)}Z`, fill: TEETH }],
  O: (my, c) => [{ d: ell(0, my + 0.03, 0.055, 0.066), fill: c }],
  U: (my, c) => [{ d: ell(0, my + 0.018, 0.032, 0.036), fill: c }],
  MBP: (my, c) => [{ stroke: c, width: 0.042, d: `M-0.07,${f2(my + 0.004)}Q0,${f2(my + 0.016)} 0.07,${f2(my + 0.004)}` }],
  FV: (my, c) => [{ d: `M-0.052,${f2(my - 0.014)}L0.052,${f2(my - 0.014)}L0.05,${f2(my + 0.012)}L-0.05,${f2(my + 0.012)}Z`, fill: TEETH },
    { stroke: c, width: 0.032, d: `M-0.065,${f2(my + 0.016)}Q0,${f2(my + 0.032)} 0.065,${f2(my + 0.016)}` }],
  L: (my, c) => [{ d: ell(0, my + 0.026, 0.066, 0.05), fill: c }, { d: ell(0, my + 0.004, 0.036, 0.018), fill: TONGUE },
    { d: `M-0.046,${f2(my - 0.018)}L0.046,${f2(my - 0.018)}L0.04,${f2(my - 0.004)}L-0.04,${f2(my - 0.004)}Z`, fill: TEETH }],
  etc: (my, c) => [{ d: ell(0, my + 0.016, 0.072, 0.032), fill: c },
    { d: `M-0.056,${f2(my - 0.012)}L0.056,${f2(my - 0.012)}L0.05,${f2(my + 0.004)}L-0.05,${f2(my + 0.004)}Z`, fill: TEETH }],
};
MOUTHS.open = MOUTHS.AI; MOUTHS.mid = MOUTHS.etc; MOUTHS.closed = MOUTHS.MBP;
function faceShapes(expr, cy, skin, blush, mouthSwap) {
  const ink = '#2a1f1c', mouth = '#9b3f3f', y = cy + 0.02, out = [];
  const dot = (x, r = 0.042) => ell(x, y, r * 0.85, r);
  const stroke = (d, w = 0.035, col = ink) => ({ stroke: col, width: w, d });
  const brow = (dy = 0, tilt = 0) => [stroke(`M-0.22,${f2(y - 0.13 + dy + tilt)}Q-0.15,${f2(y - 0.17 + dy)} -0.08,${f2(y - 0.13 + dy - tilt)}`, 0.03),
    stroke(`M0.22,${f2(y - 0.13 + dy + tilt)}Q0.15,${f2(y - 0.17 + dy)} 0.08,${f2(y - 0.13 + dy - tilt)}`, 0.03)];
  const my = cy + 0.25;
  if (blush) out.push({ d: ell(0.24, cy + 0.15, 0.07, 0.04) + ell(-0.24, cy + 0.15, 0.07, 0.04), fill: '#ee8f88', opacity: 0.5 });
  out.push({ d: `M-0.02,${f2(cy + 0.07)}Q0.04,${f2(cy + 0.13)} -0.01,${f2(cy + 0.15)}`, stroke: shade(skin, 0.72), width: 0.025 });
  const eyes = (kind) => {
    if (kind === 'closed') return [stroke(`M-0.2,${f2(y)}Q-0.15,${f2(y + 0.04)} -0.1,${f2(y)}`), stroke(`M0.2,${f2(y)}Q0.15,${f2(y + 0.04)} 0.1,${f2(y)}`)];
    if (kind === 'happy') return [stroke(`M-0.2,${f2(y + 0.02)}Q-0.15,${f2(y - 0.04)} -0.1,${f2(y + 0.02)}`), stroke(`M0.2,${f2(y + 0.02)}Q0.15,${f2(y - 0.04)} 0.1,${f2(y + 0.02)}`)];
    if (kind === 'wink') return [{ d: dot(-0.15), fill: ink }, stroke(`M0.2,${f2(y + 0.01)}Q0.15,${f2(y - 0.04)} 0.1,${f2(y + 0.01)}`)];
    if (kind === 'wide') return [{ d: ell(-0.15, y, 0.05, 0.06), fill: ink }, { d: ell(0.15, y, 0.05, 0.06), fill: ink }];
    if (kind === 'sleepy') return [{ d: `M-0.2,${f2(y)}A0.05,0.05 0 0 0 -0.1,${f2(y)}Z`, fill: ink }, { d: `M0.1,${f2(y)}A0.05,0.05 0 0 0 0.2,${f2(y)}Z`, fill: ink }];
    // half-shut: a straight heavy lid over the dot (deadpan)
    if (kind === 'half') return [...[-0.15, 0.15].flatMap((x) => [{ d: `M${f2(x - 0.042)},${f2(y)}A0.042,0.048 0 0 0 ${f2(x + 0.042)},${f2(y)}Z`, fill: ink }, stroke(`M${f2(x - 0.065)},${f2(y - 0.004)}L${f2(x + 0.065)},${f2(y - 0.004)}`, 0.026)])];
    return [{ d: dot(-0.15), fill: ink }, { d: dot(0.15), fill: ink }];
  };
  const tears = () => [-1, 1].map((k) => ({ d: `M${f2(k * 0.15 - 0.03)},${f2(y + 0.06)}L${f2(k * 0.15 + 0.03)},${f2(y + 0.06)}L${f2(k * 0.18 + 0.032)},${f2(y + 0.32)}A0.032,0.032 0 0 1 ${f2(k * 0.18 - 0.032)},${f2(y + 0.32)}Z`, fill: '#8fd0f2', opacity: 0.9 }));
  const E = {
    smile: () => [...eyes(), ...brow(), stroke(`M-0.08,${f2(my - 0.01)}Q0,${f2(my + 0.06)} 0.08,${f2(my - 0.01)}`, 0.03, mouth)],
    grin: () => [...eyes('happy'), ...brow(-0.02), { d: `M-0.11,${f2(my - 0.03)}Q0,${f2(my - 0.01)} 0.11,${f2(my - 0.03)}Q0.07,${f2(my + 0.1)} 0,${f2(my + 0.1)}Q-0.07,${f2(my + 0.1)} -0.11,${f2(my - 0.03)}Z`, fill: mouth }, { d: `M-0.08,${f2(my - 0.02)}Q0,${f2(my)} 0.08,${f2(my - 0.02)}L0.07,${f2(my + 0.01)}Q0,${f2(my + 0.02)} -0.07,${f2(my + 0.01)}Z`, fill: '#fff' }],
    neutral: () => [...eyes(), ...brow(), stroke(`M-0.06,${f2(my)}L0.06,${f2(my)}`, 0.028, mouth)],
    wink: () => [...eyes('wink'), ...brow(), stroke(`M-0.07,${f2(my)}Q0.01,${f2(my + 0.05)} 0.09,${f2(my - 0.03)}`, 0.03, mouth)],
    frown: () => [...eyes(), ...brow(0.01, -0.03), stroke(`M-0.07,${f2(my + 0.03)}Q0,${f2(my - 0.03)} 0.07,${f2(my + 0.03)}`, 0.03, mouth)],
    surprised: () => [...eyes('wide'), ...brow(-0.05), { d: ell(0, my + 0.02, 0.045, 0.06), fill: mouth }],
    shout: () => [...eyes('closed'), ...brow(0, -0.04), { d: `M-0.09,${f2(my - 0.04)}Q0,${f2(my - 0.06)} 0.09,${f2(my - 0.04)}Q0.06,${f2(my + 0.12)} 0,${f2(my + 0.12)}Q-0.06,${f2(my + 0.12)} -0.09,${f2(my - 0.04)}Z`, fill: mouth }],
    smirk: () => [...eyes(), ...brow(0, 0.02), stroke(`M-0.06,${f2(my + 0.01)}Q0.04,${f2(my + 0.02)} 0.09,${f2(my - 0.03)}`, 0.03, mouth)],
    sleepy: () => [...eyes('sleepy'), ...brow(0.02), stroke(`M-0.05,${f2(my)}Q0,${f2(my + 0.03)} 0.05,${f2(my)}`, 0.028, mouth)],
  };
  // sad: the brows' inner ends lift. cry: the same with shut eyes, tears, a wobbling open mouth
  E.sad = () => [...eyes(), ...brow(-0.02, 0.045), stroke(`M-0.07,${f2(my + 0.035)}Q0,${f2(my - 0.015)} 0.07,${f2(my + 0.035)}`, 0.03, mouth)];
  E.cry = () => [...eyes('closed'), ...tears(), ...brow(-0.02, 0.06), { d: `M-0.11,${f2(my + 0.08)}Q-0.09,${f2(my - 0.03)} 0,${f2(my - 0.03)}Q0.09,${f2(my - 0.03)} 0.11,${f2(my + 0.08)}Q0.05,${f2(my + 0.05)} 0,${f2(my + 0.075)}Q-0.05,${f2(my + 0.05)} -0.11,${f2(my + 0.08)}Z`, fill: mouth }];
  E.hopeful = () => [...eyes('wide'), ...brow(-0.05, 0.045), stroke(`M-0.08,${f2(my)}Q0,${f2(my + 0.06)} 0.08,${f2(my)}`, 0.03, mouth)];
  E.deadpan = () => [...eyes('half'), ...brow(0.02, 0), stroke(`M-0.06,${f2(my)}L0.06,${f2(my)}`, 0.028, mouth)];
  const face = (E[expr] || E.smile)();
  // look.mouth: a mouth-only swap (lip sync). The expression keeps its own eyes
  // and brows; only the mouth pieces are replaced.
  if (mouthSwap && MOUTHS[mouthSwap]) {
    const isMouth = (p) => p.fill === mouth || p.stroke === mouth || p.fill === '#fff';
    return [...out, ...face.filter((p) => !isMouth(p)), ...MOUTHS[mouthSwap](my, mouth)];
  }
  return [...out, ...face];
}

function hairShapes(style, cy, body) {
  const top = cy - 0.5, Y = (v) => cy + v;
  // a cap that follows the skull and leaves the forehead (fringe line at fy)
  const cap = (fy, side = 0.42, sideY = -0.05, puff = 0.06) => blob([[0, top - puff], [0.3, top - puff * 0.6 + 0.04], [side, Y(-0.25)], [side + 0.01, Y(sideY)], [0.34, Y(sideY - 0.02)], [0.3, Y(fy + 0.06)], [0.1, Y(fy)], [-0.12, Y(fy - 0.02)], [-0.3, Y(fy + 0.05)], [-0.34, Y(sideY - 0.02)], [-side - 0.01, Y(sideY)], [-side, Y(-0.25)], [-0.3, top - puff * 0.6 + 0.04]]);
  switch (style) {
    case 'tuft': return { front: cap(-0.27, 0.42, -0.06, 0.04) + `M-0.36,${f2(top + 0.12)}C-0.36,${f2(top - 0.12)} -0.1,${f2(top - 0.2)} 0.08,${f2(top - 0.12)}C0.18,${f2(top - 0.26)} 0.34,${f2(top - 0.26)} 0.42,${f2(top - 0.2)}C0.34,${f2(top - 0.14)} 0.32,${f2(top - 0.08)} 0.36,${f2(top - 0.02)}C0.44,${f2(top - 0.02)} 0.48,${f2(top + 0.06)} 0.44,${f2(top + 0.16)}C0.36,${f2(top + 0.04)} 0.0,${f2(top + 0.0)} -0.36,${f2(top + 0.12)}Z` };
    case 'buzz': return { front: cap(-0.33, 0.405, -0.12, 0.0) };
    case 'bald': return {};
    // receding: a high forehead, two bays at the temples, thick over the ears
    case 'receding': return { front: `M-0.43,${f2(Y(0.06))}C-0.5,${f2(Y(-0.18))} -0.42,${f2(top - 0.0)} -0.2,${f2(top - 0.07)}C-0.05,${f2(top - 0.12)} 0.12,${f2(top - 0.11)} 0.24,${f2(top - 0.05)}C0.44,${f2(top + 0.04)} 0.5,${f2(Y(-0.18))} 0.43,${f2(Y(0.06))}L0.35,${f2(Y(-0.02))}C0.37,${f2(Y(-0.16))} 0.36,${f2(Y(-0.3))} 0.27,${f2(Y(-0.38))}C0.2,${f2(Y(-0.33))} 0.12,${f2(Y(-0.3))} 0.02,${f2(Y(-0.3))}C-0.1,${f2(Y(-0.3))} -0.2,${f2(Y(-0.34))} -0.27,${f2(Y(-0.4))}C-0.36,${f2(Y(-0.3))} -0.37,${f2(Y(-0.16))} -0.35,${f2(Y(-0.02))}Z` };
    case 'sidepart': return { front: cap(-0.27, 0.42, -0.08, 0.05) + `M-0.4,${f2(Y(-0.2))}C-0.42,${f2(top - 0.1)} -0.1,${f2(top - 0.2)} 0.16,${f2(top - 0.13)}C0.36,${f2(top - 0.08)} 0.45,${f2(top + 0.06)} 0.42,${f2(Y(-0.2))}C0.3,${f2(Y(-0.36))} 0.1,${f2(Y(-0.3))} -0.18,${f2(Y(-0.4))}C-0.26,${f2(Y(-0.34))} -0.34,${f2(Y(-0.28))} -0.4,${f2(Y(-0.2))}Z` };
    case 'curly': {
      const cs = [[0, -0.6, 0.17], [0.2, -0.56, 0.16], [-0.2, -0.56, 0.16], [0.36, -0.42, 0.14], [-0.36, -0.42, 0.14], [0.44, -0.22, 0.12], [-0.44, -0.22, 0.12], [0.09, -0.38, 0.12], [-0.12, -0.36, 0.12], [0.27, -0.34, 0.1], [-0.28, -0.32, 0.1], [0.47, -0.03, 0.1], [-0.47, -0.03, 0.1]];
      return { front: cs.map(([x, y, r]) => ell(x, Y(y), r, r)).join('') };
    }
    case 'bun': return { front: cap(-0.27, 0.42, -0.05) + ell(0, top - 0.12, 0.17, 0.15) };
    case 'topbun': return { front: cap(-0.27, 0.42, -0.05), extra: [ell(0, top - 0.13, 0.17, 0.15)] };   // the bun in the darker tone: joined to 'cap' as one path it cut a hole
    case 'ponytail': return { back: blob([[0.28, Y(-0.42)], [0.5, Y(-0.3)], [0.62, Y(0.0)], [0.62, Y(0.4)], [0.52, Y(0.72)], [0.46, Y(0.4)], [0.4, Y(0.05)], [0.3, Y(-0.2)]]), front: cap(-0.26, 0.43, 0.05) + ell(0.4, Y(-0.3), 0.07, 0.07) };
    case 'long': return {
      back: blob([[0, top - 0.06], [0.42, top + 0.12], [0.48, Y(0.1)], [0.5, Y(0.6)], [0.4, Y(0.8)], [0.2, Y(0.62)], [0.0, Y(0.55)], [-0.2, Y(0.62)], [-0.4, Y(0.8)], [-0.5, Y(0.6)], [-0.48, Y(0.1)], [-0.42, top + 0.12]]),
      front: blob([[0.02, top - 0.06], [0.32, top + 0.03], [0.45, Y(-0.18)], [0.46, Y(0.3)], [0.38, Y(0.55)], [0.34, Y(0.1)], [0.3, Y(-0.18)], [0.12, Y(-0.3)], [0.04, Y(-0.38)], [-0.14, Y(-0.25)], [-0.3, Y(-0.18)], [-0.35, Y(0.1)], [-0.39, Y(0.55)], [-0.47, Y(0.3)], [-0.45, Y(-0.18)], [-0.32, top + 0.03]]),
    };
    case 'bob':
    default: return {
      back: blob([[0, top - 0.04], [0.44, top + 0.14], [0.5, Y(0.12)], [0.48, Y(0.36)], [0.0, Y(0.33)], [-0.48, Y(0.36)], [-0.5, Y(0.12)], [-0.44, top + 0.14]]),
      front: blob([[0.03, top - 0.06], [0.33, top + 0.03], [0.47, Y(-0.12)], [0.49, Y(0.3)], [0.4, Y(0.36)], [0.36, Y(0.0)], [0.3, Y(-0.22)], [0.0, Y(-0.25)], [-0.25, Y(-0.3)], [-0.36, Y(-0.12)], [-0.38, Y(0.1)], [-0.42, Y(0.36)], [-0.5, Y(0.3)], [-0.47, Y(-0.12)], [-0.33, top + 0.03]]),
    };
  }
}

// Hand shapes in local coords: origin at the wrist, +y along the hand bone,
// +x toward the body for the RIGHT hand (mirrored for the left). One head = 1.
import { handPieces, HAND_POSES, HAND_POSE_NAMES } from './hand.mjs';
export { HAND_POSES };
export const HAND_SCALE = 0.85;   // the hand shapes are drawn at this size about the wrist
// ---- hands: the hand rig (scripts/rig2d/hand.mjs), 100 units = 0.42 head -----------
const HU = 0.0042;
// the hand rig's wrist width (hand units, back view): flat looks size the hand from
// it so the forearm's end and the wrist are the same width (owner: "make sure the
// ends of the fore arms match the hand wrist size")
const HAND_WRIST = 30.5;
// The hand as kit shapes: one silhouette in one colour with a faint shade, gap
// and crease lines, and the thumb on top when it crosses in front. `kind` is a
// pose name or a hand pose object ({ view, rot, len, thumbFront }).
export function handShapes(kind, fill) {
  // flat, like the kits' hands: one colour, no shade, no crease lines (owner
  // 2026-11-20: "do we even need shading there?")
  const pose = typeof kind === 'object' ? kind : (HAND_POSES[kind] || HAND_POSES.relaxed);
  const { body, front, over = [] } = handPieces(pose);
  const out = [{ ds: body, fill, flat: true, unit: HU }];
  // fingers folded over the palm: the same flat colour, a fine outline
  // folded fingers stay in the same flat colour: the scalloped edge of the
  // fist carries them (owner: "flat shaded hands are best")
  if (over.length) out.push({ ds: over, fill, flat: true, unit: HU });
  if (front.length) out.push({ ds: front, fill, flat: true, unit: HU });
  return out;
}

// a five-petal print flower (Hawaiian shirt), centred at x, y
function flower(x, y, r, c) {
  let d = '';
  for (let k = 0; k < 5; k++) { const a = (k * 72 - 90) * Math.PI / 180; d += ell(x + Math.cos(a) * r * 0.55, y + Math.sin(a) * r * 0.55, r * 0.42, r * 0.42); }
  return [{ d, fill: c }, { d: ell(x, y, r * 0.25, r * 0.25), fill: shade(c, 0.7) }];
}

function clothes(look) {
  const top = look.top, long = !!look.coat || top === 'shirt' || top === 'cardigan' || top === 'longsleeve' || top === 'jacket' || top === 'jumpsuit';
  const pants = look.top === 'jumpsuit' ? look.topColor : look.bottomColor;
  return { long, pants, short: look.bottom === 'shorts', skirt: look.bottom === 'skirt' };
}

// Every part of the figure, keyed by name, in rest coordinates.
export function buildParts(look) {
  const L = { ...DEFAULT_LOOK, ...look, hands: { ...DEFAULT_LOOK.hands, ...(look && look.hands) } };
  const sk = skeletonFor(L), J = sk.J, R = sk.R, fem = sk.body === 'female', ST = sk.ST;
  if (sk.body === 'robot') return { sk, parts: robotParts(sk, L), look: L };
  if (sk.view === 'side') return { sk, parts: sideParts(sk, L), look: L };
  const skin = L.skin, cloth = L.topColor, C = clothes(L);
  const slv = L.coat ? (L.coatColor || '#8a7350') : cloth;   // the coat's sleeves cover the shirt's
  const parts = {};
  const H = headParts(sk, L);
  const hs = ST.head !== 1 ? [J.headBase, ST.head] : null;
  parts.hairBack = { bone: 'head', layer: 0, shapes: H.back, scaleAbout: hs };
  parts.head = { bone: 'head', layer: 60, shapes: H.front, scaleAbout: hs };
  // under a V-neck vest the neck stops at the collar, so the V shows the shirt,
  // not skin (owner: "the area between neck and shoulder needs fixing")
  parts.neck = { bone: 'neckB', layer: 40, shapes: [{ d: capsule([0, L.vest || L.top === 'shirt' || L.top === 'cardigan' ? -1.7 : -1.55], J.headBase, 0.09, 0.09), fill: skin }, { d: `M-0.09,-1.92Q0,-1.84 0.09,-1.92L0.09,-1.8Q0,-1.74 -0.09,-1.8Z`, fill: shade(skin, 0.86) }] };

  // torso (shirt): shoulders round into the sleeve caps; hem tucks under the pelvis
  const sw = Math.abs(J.shL[0]), w = (fem ? 0.34 : 0.4) * ST.torso, hw = (fem ? 0.4 : 0.38) * ST.torso;
  const torso = blob(sym([[0.1, -1.76], [sw - 0.1, -1.73], [sw + 0.02, -1.6], [sw - 0.02, -1.38], [fem ? sw - 0.08 : sw - 0.06, -1.05], [w, -0.55], [hw, -0.12], [0.2, -0.06]]));
  const ts = [{ d: torso, fill: cloth, shade: true }];
  if (fem) ts.push({ d: `M-0.3,-1.06Q-0.17,-0.98 -0.06,-1.07M0.06,-1.07Q0.17,-0.98 0.3,-1.06`, stroke: shade(cloth, 0.86), width: 0.03, seam: true });
  // neckline
  if (L.top === 'polo') ts.push({ d: `M-0.03,-1.76L-0.22,-1.79L-0.13,-1.6Z M0.03,-1.76L0.22,-1.79L0.13,-1.6Z`, fill: L.collar }, { d: `M0,-1.74L0,-1.5`, stroke: shade(cloth, 0.8), width: 0.02 });
  else if (L.top === 'jacket') ts.push({ d: `M-0.1,-1.76L0.1,-1.76L0.05,-0.1L-0.05,-0.1Z`, fill: L.collar }, { d: `M-0.1,-1.76L-0.22,-1.5L-0.05,-1.1Z M0.1,-1.76L0.22,-1.5L0.05,-1.1Z`, fill: shade(cloth, 0.78) });
  else if (L.top === 'jumpsuit') ts.push({ d: `M0,-1.7L0,-0.1`, stroke: shade(cloth, 0.75), width: 0.025 }, { d: ell(0.2, -1.32, 0.07, 0.05), fill: L.collar });
  else if (L.top === 'shirt') {
    // a collared shirt: button line, tie (loose: the knot hangs low, the blade sits off
    // centre), then the collar wings on top of the tie
    ts.push({ d: `M0,-1.7L0,-0.1`, stroke: shade(cloth, 0.86), width: 0.02 });
    if (L.tieColor) {
      const ky = L.tieLoose ? -1.5 : -1.68, off = L.tieLoose ? 0.05 : 0, tc = L.tieColor;
      if (L.tieLoose) ts.push({ d: `M-0.12,-1.74L0,${ky}L0.12,-1.74`, stroke: shade(tc, 0.8), width: 0.05 }, { d: `M-0.1,-1.78L0,-1.56L0.1,-1.78Z`, fill: skin });
      ts.push({ d: `M-0.05,${ky + 0.06}L0.05,${ky + 0.06}L${0.1 + off},-0.56L${off},-0.42L${-0.1 + off},-0.56Z`, fill: tc },
        { d: `M-0.065,${ky - 0.06}L0.065,${ky - 0.06}L0.045,${ky + 0.07}L-0.045,${ky + 0.07}Z`, fill: shade(tc, 0.78) });
    }
    ts.push({ d: `M-0.1,-1.8L-0.19,-1.75L-0.13,-1.54L-0.01,-1.66Z M0.1,-1.8L0.19,-1.75L0.13,-1.54L0.01,-1.66Z`, fill: shade(cloth, 0.92) });
  } else if (L.top === 'cardigan') {
    // a cardigan buttoned low over a blouse: the V shows the blouse and its collar
    ts.push({ d: `M-0.18,-1.77L0,-0.98L0.18,-1.77Z`, fill: L.collar }, { d: `M-0.03,-1.77L-0.2,-1.78L-0.12,-1.58Z M0.03,-1.77L0.2,-1.78L0.12,-1.58Z`, fill: shade(L.collar, 0.93) },
      { d: `M-0.2,-1.75L0,-0.96L0,-0.1M0.2,-1.75L0,-0.96`, stroke: shade(cloth, 0.76), width: 0.05 });
    for (const by of [-0.84, -0.6, -0.36]) ts.push({ d: ell(0, by, 0.028, 0.028), fill: L.collar });
  }
  else ts.push({ d: `M-0.13,-1.77Q0,-1.6 0.13,-1.77`, stroke: shade(cloth, 0.82), width: 0.035 });
  if (L.holster) {
    const lc = '#5a3a22';
    // both straps run from the shoulder all the way down to the belt; the holster hangs on one
    ts.push({ d: [-1, 1].map((k) => `M${f2(k * (sw - 0.25))},-1.73C${f2(k * (sw - 0.2))},-1.2 ${f2(k * (sw - 0.2))},-0.7 ${f2(k * (sw - 0.27))},-0.04`).join(''), stroke: lc, width: 0.07 },
      { d: `M${f2(sw - 0.29)},-1.08L${f2(sw - 0.12)},-1.1L${f2(sw - 0.14)},-0.7L${f2(sw - 0.26)},-0.72Z`, fill: shade(lc, 0.8) });
  }
  if (L.topPattern === 'hibiscus') {
    // a Hawaiian shirt: flowers scattered over the front (inside the torso outline)
    const pc = L.patternColor || '#f2c94c';
    for (const [x, y, r] of [[-0.24, -1.5, 0.08], [0.14, -1.42, 0.07], [-0.05, -1.12, 0.08], [0.26, -0.92, 0.08], [-0.26, -0.78, 0.07], [0.06, -0.55, 0.08], [-0.15, -0.3, 0.07], [0.27, -0.26, 0.06]]) ts.push(...flower(x, y * 1, r, pc));
  }
  if (L.vest) {
    // a sweater vest: the torso without the shoulders, a deep V neck, a ribbed hem;
    // argyle diamonds in the darker tone
    const vc = L.vestColor || '#8a3a3a';
    // straps hug the neck and run out under the sleeve cap, so the sleeve always
    // laps over the armhole, arms down or raised (owner: "the way the vest wraps
    // around his arm joint is better on the left" - raised arms showed the shirt
    // shoulder between strap and sleeve)
    const vestD = blob(sym([[0.0, -1.32], [0.11, -1.76], [sw - 0.17, -1.74], [sw - 0.17, -1.6], [sw - 0.14, -1.44], [sw - 0.09, -1.24], [fem ? sw - 0.07 : sw - 0.05, -1.05], [w + 0.015, -0.55], [hw + 0.015, -0.12], [0.2, -0.05]]));
    // flat: no shade crescent (it showed as a second shape down the side)
    ts.push({ d: vestD, fill: vc });
    if (L.vest === 'argyle') {
      // a real argyle: diamonds tip to tip in two tones, tiled over the WHOLE vest
      // front and clipped to it (owner: "its not filling his torso"). No crossing
      // lines: drawn once across the vest they read as a big X ("why does he have an ex")
      const dk = shade(vc, 0.72), lt = shade(vc, 1.18);
      // wrapped round the body (owner: "it needs to wrap around"): the flat field
      // is laid on a cylinder, so diamonds squeeze toward the sides and the rows
      // bow down a little at the front, like a knit seen from slightly above
      const A = Math.abs(J.shL[0]) - 0.04;          // the vest's widest point: the field reaches every edge
      const wrap = ([u, v]) => { const a = Math.max(-1.5, Math.min(1.5, u / A)); return [A * Math.sin(a), v + 0.035 * Math.cos(a)]; };
      const poly = (pts) => { let d = ''; pts.forEach((q, n) => { const [x, y] = wrap(q); d += `${n ? 'L' : 'M'}${f2(x)},${f2(y)}`; }); return d + 'Z'; };
      let d1 = '', d2 = '';
      for (let j = -2; j <= 12; j++) for (let i = -9; i <= 9; i++) {
        if ((i + j) & 1) continue;
        const x = i * 0.1, y = -1.85 + j * 0.15;
        // edges split in two so the squeeze bends them smoothly
        const dd = poly([[x, y - 0.15], [x + 0.05, y - 0.075], [x + 0.1, y], [x + 0.05, y + 0.075], [x, y + 0.15], [x - 0.05, y + 0.075], [x - 0.1, y], [x - 0.05, y - 0.075]]);
        if (i & 1) d2 += dd; else d1 += dd;
      }
      ts.push({ d: d1, fill: dk, clip: vestD }, { d: d2, fill: lt, clip: vestD });
    }
    ts.push({ d: `M-${f2(hw * 0.97)},-0.2Q0,${f2(-0.2 + 0.07)} ${f2(hw * 0.97)},-0.2`, stroke: shade(vc, 0.7), width: 0.06, clip: vestD });   // the hem bows with the wrap
    // a ribbed V-neck band
    ts.push({ d: `M-0.11,-1.76L0,-1.32L0.11,-1.76`, stroke: shade(vc, 0.62), width: 0.06 });
  }
  if (L.coat) {
    // the open coat over the shirt: two fronts from the shoulder to the hip. The outer edge
    // follows the torso outline so nothing shows beside it. Tailored as ONE garment (owner:
    // the folds "dont seem cohesive"): the collar wraps the neck, a notch, then the lapel,
    // whose inner edge IS the front's edge and which runs out into it at the waist.
    const cc = slv, dk = shade(cc, 0.8), seam = shade(cc, 0.66);
    const X = (k, d) => d.replace(/(-?[\d.]+),(-?[\d.]+)/g, (_, x, y) => `${f3(x * k)},${y}`);
    for (const k of [1, -1]) {
      const edge = 'C0.15,-1.45 0.21,-1.1 0.225,-0.66';      // the roll line, neck to waist
      ts.push({ d: X(k, `M0.1,-1.8${edge}L0.24,0.0L${f2(hw + 0.07)},0.0C${f2(w + 0.05)},-0.4 ${f2(w + 0.04)},-0.7 ${f2(sw - 0.03)},-1.05C${f2(sw)},-1.25 ${f2(sw + 0.02)},-1.45 ${f2(sw + 0.02)},-1.6C${f2(sw)},-1.72 ${f2(sw - 0.1)},-1.75 0.2,-1.8Z`), fill: cc });
      ts.push({ d: X(k, `M0.1,-1.8${edge}C0.27,-0.9 0.35,-1.15 0.375,-1.43L0.265,-1.5L0.14,-1.66Z`), fill: dk });      // lapel
      ts.push({ d: X(k, `M0.1,-1.8L0.115,-1.9C0.17,-1.9 0.21,-1.88 0.235,-1.82L0.345,-1.55L0.265,-1.5L0.14,-1.66Z`), fill: dk });   // collar
      ts.push({ d: X(k, `M0.125,-1.7L0.265,-1.5L0.345,-1.55`), stroke: seam, width: 0.018 });                       // the gorge seam and notch
    }
  }
  parts.torso = { bone: 'spine', layer: 30, shapes: ts };

  // pelvis (trouser top / skirt): one piece over the thigh tops
  const pw = (fem ? 0.44 : 0.4) * ST.torso;
  const pelvisD = C.skirt
    ? blob(sym([[0.2, -0.12], [pw - 0.02, -0.08], [pw + 0.1, 0.5], [pw + 0.14, 0.95], [0.2, 0.98]]))
    : blob(sym([[0.2, -0.12], [pw - 0.03, -0.1], [pw, 0.15], [pw - 0.02, 0.4], [0.06, 0.42], [0.0, 0.3]]));
  parts.pelvis = { bone: 'root', layer: 25, shapes: [{ d: pelvisD, fill: C.pants, shade: true }, { d: `M${-pw + 0.02},-0.06L${pw - 0.02},-0.06`, stroke: shade(C.pants, 0.7), width: 0.04, seam: true }] };

  if (L.holster) parts.pelvis.shapes.push({ d: `M${f2(-pw + 0.02)},-0.06L${f2(pw - 0.02)},-0.06`, stroke: '#2e2018', width: 0.09 }, { d: ell(-0.2, -0.02, 0.07, 0.085), fill: '#e0b84a' });
  if (L.coat) {
    // the coat's skirts: two panels from the hip to the knee, open down the front
    const cc = slv, dk = shade(cc, 0.8);
    for (const k of [1, -1]) parts['coat' + (k > 0 ? 'L' : 'R')] = { bone: 'root', layer: 26, shapes: [
      { d: blob([[0.23, -0.2], [pw + 0.03, -0.2], [pw + 0.1, 0.3], [pw + 0.15, 0.95], [pw + 0.13, 1.28], [0.32, 1.32], [0.25, 0.9]].map(([x, y]) => [x * k, y])), fill: cc },
      { d: `M${f2((pw - 0.06) * k)},0.12L${f2((pw - 0.02) * k)},0.36`, stroke: dk, width: 0.04 }] };
  }
  for (const [s, k] of [['L', 1], ['R', -1]]) {
    // arms
    const up = [{ d: capsule(J['sh' + s], J['el' + s], R.sh, R.el), fill: C.long ? slv : skin, shade: true }];
    if (!C.long) up.push({ d: sleeve(J['sh' + s], J['el' + s], R.sh, R.el, 0.48), fill: cloth, shade: true });
    if (!C.long && L.topPattern === 'hibiscus') { const m = add(J['sh' + s], mul(sub(J['el' + s], J['sh' + s]), 0.22)); up.push(...flower(m[0], m[1], 0.07, L.patternColor || '#f2c94c')); }
    parts['upper' + s] = { bone: 'upper' + s, layer: 50, side: s, shapes: up };
    // flat looks: the hand stays its normal size and the forearm TAPERS to the
    // hand's wrist width (owner: ends of the forearms match the wrist; then "hands
    // are way too big" when the hand was scaled up to the forearm instead)
    const HS = L.flat ? ST.hand * 1.45 : ST.hand;   // flat: about half a head wrist to fingertip (guides: fingertips at mid-thigh)
    const RW = L.flat ? (HAND_WRIST * HU * HAND_SCALE * HS) / 2 : R.wr;
    const fore = [{ d: capsule(J['el' + s], J['wr' + s], R.el, RW), fill: C.long ? slv : skin, shade: true }];
    if (C.long) fore.push({ d: `M${P(add(J['wr' + s], [-R.wr * 1.15, -0.08]))}L${P(add(J['wr' + s], [R.wr * 1.15, -0.08]))}`, stroke: shade(slv, 0.78), width: 0.03, seam: true });
    if (L.coat || L.cuff) fore.push({ d: `M${P(add(J['wr' + s], [-RW * 0.8, -0.05]))}L${P(add(J['wr' + s], [RW * 0.8, -0.05]))}`, stroke: shade(slv, 0.76), width: 0.05 });
    parts['fore' + s] = { bone: 'fore' + s, layer: 51, side: s, shapes: fore };
    const hands = handShapes(L.hands[s], skin);
    const hk = L.hands[s], hp = typeof hk === 'object' ? hk : HAND_POSES[hk];
    parts['hand' + s] = { bone: 'hand' + s, layer: 52, side: s, mirror: k, flip: !!(hp && hp.flip), origin: J['wr' + s], handScale: HS, shapes: hands };
    // legs
    const thighFill = C.short || C.skirt ? skin : C.pants;
    const th = [{ d: capsule(J['hip' + s], J['kn' + s], R.hip, R.kn), fill: thighFill, shade: true }];
    if (C.short) th.push({ d: sleeve(J['hip' + s], J['kn' + s], R.hip, R.kn, 0.5, 1.08), fill: C.pants, shade: true });
    parts['thigh' + s] = { bone: 'thigh' + s, layer: 10, side: s, shapes: th };
    parts['shin' + s] = { bone: 'shin' + s, layer: 11, side: s, shapes: [{ d: capsule(J['kn' + s], J['an' + s], R.kn, R.an), fill: C.short || C.skirt ? skin : C.pants, shade: true }] };
    const a = J['an' + s];
    parts['foot' + s] = { bone: 'foot' + s, layer: 12, side: s, scaleAbout: ST.foot !== 1 ? [a, ST.foot] : null, shapes: [{ d: blob(mirror([[-0.12, -0.06], [0.1, -0.07], [0.25, 0.05], [0.27, 0.17], [0.02, 0.19], [-0.15, 0.17], [-0.16, 0.04]], k).map((p) => add(p, a))), fill: L.shoes, shade: true },
      { d: `M${P(add(a, [k * -0.15, 0.15]))}L${P(add(a, [k * 0.25, 0.165]))}`, stroke: '#f2f2f2', width: 0.035, seam: true }] };
  }
  if (L.view === 'back') backParts(parts, sk, L, slv, torso);
  return { sk, parts, look: L };
}

// ---- render ------------------------------------------------------------------------
function shapeSvg(sh, uid, i) {
  if (sh.tf) { const { tf, ...rest } = sh; return `<g transform="${tf}">${shapeSvg(rest, uid, i)}</g>`; }
  if (sh.unit) { const { unit, ...rest } = sh; return `<g transform="scale(${unit})">${shapeSvg(rest, uid, i)}</g>`; }
  if (sh.clip) {
    // clipped to an outline, and optionally to a band of y (a print that stops at a hem)
    const cid = `${uid}k${i}`, { clip, clipY, ...rest } = sh;
    let inner = shapeSvg(rest, uid, i);
    if (clipY) inner = `<clipPath id="${cid}y"><rect x="-5" y="${clipY[0]}" width="10" height="${clipY[1] - clipY[0]}"/></clipPath><g clip-path="url(#${cid}y)">${inner}</g>`;
    return `<clipPath id="${cid}"><path d="${clip}"/></clipPath><g clip-path="url(#${cid})">${inner}</g>`;
  }
  if (sh.stroke) return `<path d="${sh.d}" fill="none" stroke="${sh.stroke}" stroke-width="${sh.width}" stroke-linecap="round"/>`;
  const op = sh.opacity != null ? ` opacity="${sh.opacity}"` : '';
  if (sh.ds && sh.flat) return sh.ds.map((d) => `<path d="${d}" fill="${sh.fill}"/>`).join('');
  if (sh.outline) return `<path d="${sh.d}" fill="${sh.fill}" stroke="${sh.outline}" stroke-width="1.1"/>`;
  if (sh.ds) {
    // a union of pieces (a hand: palm + phalanges) shaded as ONE silhouette: the
    // dark tone peeks out on the shadow side, no clip (a many-piece clipPath
    // dropped pieces in Chromium and left a dark fingertip)
    const all = (fill, xf = '') => sh.ds.map((d) => `<path d="${d}" fill="${fill}"${xf}/>`).join('');
    return `${all(shade(sh.fill), ` transform="translate(${sh.so || 0.055},0.2)"`)}${all(sh.fill)}`;
  }
  if (!sh.shade) return `<path d="${sh.d}" fill="${sh.fill}"${op}/>`;
  const id = `${uid}c${i}`;
  // shade crescent: the shape in the dark tone, the lit tone offset toward the light on top
  return `<clipPath id="${id}"><path d="${sh.d}"/></clipPath><path d="${sh.d}" fill="${shade(sh.fill)}"/><g clip-path="url(#${id})"><path d="${sh.d}" fill="${sh.fill}" transform="translate(${-(sh.so || 0.055)},0.01)"/></g>`;
}
function partSvg(part, name, uid, xf) {
  let body = '';
  part.shapes.forEach((sh, i) => { body += shapeSvg(sh, `${uid}${name}`, i); });
  if (part.mirror) {
    // hand shapes are local to the wrist; mirror for the left hand
    const o = part.origin;
    const hsc = HAND_SCALE * (part.handScale || 1);
    body = `<g transform="translate(${f2(o[0])},${f2(o[1])}) scale(${f2((part.mirror === 1 ? -1 : 1) * (part.flip ? -1 : 1) * hsc)},${f2(hsc)})">${body}</g>`;
  }
  if (part.scaleAbout) {
    const [o, k] = part.scaleAbout;
    body = `<g transform="translate(${f2(o[0])},${f2(o[1])}) scale(${f2(k)}) translate(${f2(-o[0])},${f2(-o[1])})">${body}</g>`;
  }
  return `<g data-part="${name}" transform="${xf}">${body}</g>`;
}

// drawCutout({ id, look, pose, explode }) -> svg string (a <g>).
// explode > 0 pulls the parts apart (the kit's exploded view).
// only: a RegExp of part names to draw (split a figure round a prop: body, table, then the arms on it).
export function drawCutout({ id = 'cut', look = {}, pose, explode = 0, only = null }) {
  const { sk, parts } = buildParts(look);
  // look.flat: one colour per material, no shade crescents, no seam lines (the stock kits' look)
  if (look.flat) for (const part of Object.values(parts)) part.shapes = part.shapes.filter((sh) => !sh.seam).map((sh) => (sh.shade ? { ...sh, shade: false } : sh));
  pose = pose || restPose();
  const { joints, world } = fk(sk, pose);
  const behind = new Set(pose.armsBehind || []);
  const items = [];
  for (const [name, part] of Object.entries(parts)) {
    if (only && !only.test(name)) continue;
    const bone = part.bone, rs = bone === 'root' ? sk.J.pelvis : sk.J[BONES[bone][0]];
    const ps = bone === 'root' ? joints.pelvis : joints[BONES[bone][0]];
    const ang = world[bone] || 0;
    let off = [0, 0];
    if (explode) {
      const c = part.side ? sk.J[BONES[bone][1]] : rs;
      const mid = part.side ? mul(add(rs, c), 0.5) : (name === 'head' || name === 'hairBack' ? [0, -2.4] : name === 'neck' ? [0, -1.8] : name === 'torso' ? [0, -1.0] : [0, 0.1]);
      off = mul([mid[0] * 0.9, mid[1] * 0.42], explode * pose.scale);
    }
    const k = bone !== 'root' && pose.len && pose.len[bone];
    let squash = '';
    if (k && k !== 1) {
      const [a, c] = BONES[bone], d = sub(sk.J[c], sk.J[a]), deg = (Math.atan2(d[1], d[0]) * 180) / Math.PI;
      squash = ` rotate(${f2(deg)}) scale(${f2(k)},1) rotate(${f2(-deg)})`;
    }
    const xf = `translate(${f2(ps[0] + off[0])},${f2(ps[1] + off[1])}) rotate(${f2(ang)}) scale(${f2(pose.scale)})${squash} translate(${f2(-rs[0])},${f2(-rs[1])})`;
    let layer = part.layer;
    if (part.side && /^(upper|fore|hand)/.test(name) && behind.has(part.side)) layer -= 48;   // behind the legs / torso
    items.push([layer, partSvg(part, name, `${id}-`, xf)]);
  }
  items.sort((a, b) => a[0] - b[0]);
  return `<g id="${id}">${items.map((x) => x[1]).join('')}</g>`;
}

// A head alone (for the expressions row), centred at [x, y] with size px/head.
export function drawHead({ id = 'h', look = {}, x, y, size }) {
  const { sk, parts } = buildParts(look);
  // look.flat: one colour per material, no shade crescents, no seam lines (the stock kits' look)
  if (look.flat) for (const part of Object.values(parts)) part.shapes = part.shapes.filter((sh) => !sh.seam).map((sh) => (sh.shade ? { ...sh, shade: false } : sh));
  const c = [0, sk.J.headBase[1] - 0.47];
  const xf = `translate(${f2(x)},${f2(y)}) scale(${f2(size)}) translate(${f2(-c[0])},${f2(-c[1])})`;
  return `<g>${partSvg(parts.hairBack, 'hb', id, xf)}${partSvg(parts.head, 'hd', id, xf)}</g>`;
}
// A hand alone, wrist at [x, y], pointing down.
export function drawHand({ id = 'hand', kind, skin = DEFAULT_LOOK.skin, x, y, size, side = 'R' }) {
  const shapes = handShapes(kind, skin);
  let body = ''; shapes.forEach((s, i) => { body += shapeSvg(s, id, i); });
  const k = size * HAND_SCALE;
  return `<g transform="translate(${f2(x)},${f2(y)}) scale(${f2(side === 'L' ? -k : k)},${f2(k)})">${body}</g>`;
}

// Named poses (local bone degrees, positive = clockwise on screen).
export const POSES = {
  rest: {},
  wave: { upperR: 150, foreR: 30, handR: -10, upperL: -8 },
  point: { upperL: -80, foreL: -6, handL: 0 },
  hipsHands: { upperL: -38, foreL: 78, handL: 20, upperR: 38, foreR: -78, handR: -20 },
  cheer: { upperL: -150, foreL: -20, upperR: 150, foreR: 20 },
  think: { upperR: 12, foreR: 150, handR: 30, upperL: -14, foreL: 100, head: -8 },
  stride: { thighL: -16, shinL: 6, thighR: 8, upperL: 14, upperR: -6, foreR: 20, root: 2 },
  shrug: { upperL: -38, foreL: -95, upperR: 38, foreR: 95, head: 8 },
};

// Two-bone IK: the local angles that put side s's wrist (or ankle, limb 'leg') on
// `target` (card px), keeping the rest of the pose. bend: +1 / -1 picks which way
// the elbow / knee folds. Returns a new pose.
export function reach(sk, pose, s, target, { limb = 'arm', bend = 1 } = {}) {
  const [b1, b2, j0, j1, j2] = limb === 'arm' ? ['upper' + s, 'fore' + s, 'sh' + s, 'el' + s, 'wr' + s] : ['thigh' + s, 'shin' + s, 'hip' + s, 'kn' + s, 'an' + s];
  const { joints, world } = fk(sk, pose);
  const kl = (b) => (pose.len && pose.len[b]) || 1;
  const S = joints[j0], l1 = len(sub(sk.J[j1], sk.J[j0])) * pose.scale * kl(b1), l2 = len(sub(sk.J[j2], sk.J[j1])) * pose.scale * kl(b2);
  const d0 = sub(target, S), d = Math.max(Math.abs(l1 - l2) + 1e-3, Math.min(l1 + l2 - 1e-3, len(d0)));
  const base = Math.atan2(d0[1], d0[0]);
  const a = Math.acos((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d));
  const u = base + bend * a;                                   // posed upper direction
  const E = add(S, [Math.cos(u) * l1, Math.sin(u) * l1]);
  const T = add(S, mul(unit(d0), d));
  const v = Math.atan2(T[1] - E[1], T[0] - E[0]);
  const restA = (x, y) => Math.atan2(sk.J[y][1] - sk.J[x][1], sk.J[y][0] - sk.J[x][0]);
  const deg = (r) => (r * 180) / Math.PI;
  const w1 = deg(u - restA(j0, j1)), w2 = deg(v - restA(j1, j2));
  const norm = (x) => ((x + 540) % 360) - 180;
  return { ...pose, rot: { ...pose.rot, [b1]: norm(w1 - world[PARENT[b1]]), [b2]: norm(w2 - w1) } };
}

// ---- robot build ---------------------------------------------------------------------
// Same skeleton and joints as the people, so every pose and the app carry over.
// Plates in the top colour, joints and hands in the bottom colour, the visor
// dark with eye lights in the collar colour. Robots SHOW their round joints.
export const ROBOT_LOOK = { body: 'robot', topColor: '#e9edf2', bottomColor: '#3a4250', collar: '#6fe3ff', shoes: '#3a4250', hands: { L: 'relaxed', R: 'relaxed' } };
function robotParts(sk, L) {
  const J = sk.J, R = sk.R, plate = L.topColor, joint = L.bottomColor, glow = L.collar, visor = '#141821';
  const cy = J.headBase[1] - 0.47, parts = {};
  parts.hairBack = { bone: 'head', layer: 0, shapes: [] };
  parts.head = { bone: 'head', layer: 60, shapes: [
    { d: ell(0.42, cy + 0.02, 0.08, 0.12) + ell(-0.42, cy + 0.02, 0.08, 0.12), fill: joint },
    { d: blob([[0, cy - 0.5], [0.32, cy - 0.44], [0.43, cy - 0.12], [0.4, cy + 0.24], [0.26, cy + 0.42], [0, cy + 0.46], [-0.26, cy + 0.42], [-0.4, cy + 0.24], [-0.43, cy - 0.12], [-0.32, cy - 0.44]]), fill: plate, shade: true },
    { d: blob([[0, cy - 0.2], [0.3, cy - 0.16], [0.34, cy + 0.06], [0.26, cy + 0.26], [0, cy + 0.3], [-0.26, cy + 0.26], [-0.34, cy + 0.06], [-0.3, cy - 0.16]]), fill: visor },
    { d: ell(-0.13, cy + 0.04, 0.06, 0.07) + ell(0.13, cy + 0.04, 0.06, 0.07), fill: glow },
    { d: `M-0.2,${f2(cy - 0.33)}Q0,${f2(cy - 0.4)} 0.2,${f2(cy - 0.33)}`, stroke: shade(plate, 0.8), width: 0.03 },
  ] };
  parts.neck = { bone: 'neckB', layer: 40, shapes: [{ d: capsule([0, -1.55], J.headBase, 0.08, 0.08), fill: joint }] };
  const sw = Math.abs(J.shL[0]);
  parts.torso = { bone: 'spine', layer: 30, shapes: [
    { d: blob(sym([[0.1, -1.76], [sw - 0.12, -1.74], [sw - 0.02, -1.58], [sw - 0.06, -1.1], [0.36, -0.55], [0.3, -0.12], [0.15, -0.08]])), fill: plate, shade: true },
    { d: blob(sym([[0.0, -1.5], [0.22, -1.46], [0.24, -1.1], [0.0, -1.0]])), fill: shade(plate, 0.9) },
    { d: ell(0, -1.24, 0.07, 0.07), fill: glow },
    { d: `M-0.22,-0.75L0.22,-0.75M-0.2,-0.55L0.2,-0.55`, stroke: shade(plate, 0.75), width: 0.03 },
  ] };
  parts.pelvis = { bone: 'root', layer: 25, shapes: [{ d: blob(sym([[0.18, -0.14], [0.34, -0.1], [0.36, 0.14], [0.26, 0.32], [0.0, 0.3]])), fill: plate, shade: true },
    { d: ell(0.22, 0.14, 0.13, 0.13) + ell(-0.22, 0.14, 0.13, 0.13), fill: joint }] };
  const limb = (a, b, ra, rb) => [{ d: ell(a[0], a[1], ra * 1.05, ra * 1.05), fill: joint }, { d: capsule(a, b, ra * 0.86, rb * 0.86), fill: plate, shade: true }];
  for (const [s, k] of [['L', 1], ['R', -1]]) {
    parts['upper' + s] = { bone: 'upper' + s, layer: 50, side: s, shapes: [{ d: ell(J['sh' + s][0], J['sh' + s][1], R.sh * 1.25, R.sh * 1.25), fill: plate, shade: true }, ...limb(J['sh' + s], J['el' + s], R.sh, R.el).slice(1)] };
    parts['fore' + s] = { bone: 'fore' + s, layer: 51, side: s, shapes: limb(J['el' + s], J['wr' + s], R.el, R.wr) };
    parts['hand' + s] = { bone: 'hand' + s, layer: 52, side: s, mirror: k, origin: J['wr' + s], shapes: handShapes(L.hands[s], joint) };
    parts['thigh' + s] = { bone: 'thigh' + s, layer: 10, side: s, shapes: limb(J['hip' + s], J['kn' + s], R.hip * 0.85, R.kn) };
    parts['shin' + s] = { bone: 'shin' + s, layer: 11, side: s, shapes: limb(J['kn' + s], J['an' + s], R.kn, R.an * 1.1) };
    const a = J['an' + s];
    parts['foot' + s] = { bone: 'foot' + s, layer: 12, side: s, shapes: [{ d: blob(mirror([[-0.12, -0.04], [0.12, -0.05], [0.24, 0.06], [0.24, 0.17], [-0.14, 0.17], [-0.15, 0.05]], k).map((p) => add(p, a))), fill: plate, shade: true },
      { d: `M${P(add(a, [k * -0.14, 0.17]))}L${P(add(a, [k * 0.24, 0.17]))}`, stroke: joint, width: 0.05 }] };
  }
  return parts;
}

// The skeleton a look is drawn on (body + style, with the kit defaults).
export const skeletonFor = (look = {}) => (look.view === 'side' ? sideSkeleton : skeleton)(look.body || DEFAULT_LOOK.body, look.style || DEFAULT_LOOK.style);

// ---- the back of a figure (look.view: 'back') ----------------------------------------
// The front skeleton with nothing on the front: hair over the skull, a nape, a plain
// back. For the foreground of an over-the-shoulder shot.
function backParts(parts, sk, L, cloth, torso) {
  const cy = sk.J.headBase[1] - 0.47, Y = (v) => cy + v, hair = L.hair, H = hairShapes(L.hairStyle, cy, L.body);
  parts.head.shapes = [
    { d: ell(0.39, Y(0.02), 0.07, 0.1) + ell(-0.39, Y(0.02), 0.07, 0.1), fill: L.skin },
    { d: blob([[0, Y(-0.5)], [0.3, Y(-0.44)], [0.4, Y(-0.12)], [0.36, Y(0.2)], [0.2, Y(0.42)], [0, Y(0.45)], [-0.2, Y(0.42)], [-0.36, Y(0.2)], [-0.4, Y(-0.12)], [-0.3, Y(-0.44)]]), fill: L.skin }];
  if (L.hairStyle !== 'bald') parts.head.shapes.push({ d: blob([[0, Y(-0.58)], [0.3, Y(-0.5)], [0.44, Y(-0.2)], [0.41, Y(0.08)], [0.28, Y(0.27)], [0, Y(0.31)], [-0.28, Y(0.27)], [-0.41, Y(0.08)], [-0.44, Y(-0.2)], [-0.3, Y(-0.5)]]), fill: hair });
  if (H.extra) parts.head.shapes.push(...H.extra.map((d) => ({ d, fill: shade(hair, 0.82) })));
  parts.torso.shapes = [{ d: torso, fill: cloth }, { d: 'M-0.2,-1.76Q0,-1.62 0.2,-1.76L0.17,-1.86Q0,-1.76 -0.17,-1.86Z', fill: shade(cloth, 0.82) }];
}

// ---- side view (look.view: 'side') ----------------------------------------------------
// A second set of parts on its own rest skeleton, drawn facing screen RIGHT; mirror the
// whole figure to face left. The joint names are the front rig's, so poses, reach() and
// lip sync carry over. R is the near arm and leg, L the far one (drawn behind, a tone
// darker). Positive degrees still turn clockwise: a hanging arm swings FORWARD with
// NEGATIVE degrees. Bend the near and far limbs with the same sign.
// Drawn so far: hair receding / topbun / buzz / bald (others get a plain cap), shirt + tie,
// cardigan, trench coat, round glasses, moustache, stubble, every face, every mouth.
export function sideSkeleton(body = 'female', style = 'slim') {
  const f = skeleton(body, style), J = { ...f.J, chest: [0, -1.2], neck: [0, -1.74], headBase: [0.05, -1.92], headTop: [0.05, -2.92] };
  for (const [s, k] of [['L', 0.05], ['R', -0.03]]) {
    J['sh' + s] = [k, -1.54]; J['el' + s] = [k, -0.46]; J['wr' + s] = [k, 0.56]; J['tip' + s] = [k, 1.06];
    J['hip' + s] = [k, 0.1]; J['kn' + s] = [k, 1.76]; J['an' + s] = [k, 3.32]; J['toe' + s] = [k + 0.36, 3.5];
  }
  return { ...f, J, view: 'side' };
}
const SIDE_MOUTH = { AI: [0.1, 0.075], E: [0.11, 0.045], O: [0.065, 0.065], U: [0.045, 0.036], etc: [0.085, 0.03], L: [0.085, 0.048] };
SIDE_MOUTH.open = SIDE_MOUTH.AI; SIDE_MOUTH.mid = SIDE_MOUTH.etc;
function sideHead(sk, L) {
  const cx = sk.J.headBase[0], cy = sk.J.headBase[1] - 0.47, skin = L.skin, hair = L.hair, ink = '#2a1f1c', mouth = '#9b3f3f';
  // a path in face units (centre 0,0) moved to the head: every pair of numbers is a point
  const at = (d) => d.replace(/(-?[\d.]+),(-?[\d.]+)/g, (_, x, y) => `${f3(+x + cx)},${f3(+y + cy)}`);
  const el = (x, y, a, b) => ell(x + cx, y + cy, a, b);
  const line = (d, width = 0.032, stroke = ink) => ({ d: at(d), stroke, width });
  const face = at('M0.02,-0.5C0.2,-0.5 0.32,-0.4 0.34,-0.2C0.35,-0.1 0.325,-0.06 0.33,0C0.35,0.05 0.44,0.095 0.45,0.13C0.45,0.17 0.4,0.18 0.355,0.182C0.36,0.2 0.385,0.215 0.38,0.24C0.375,0.255 0.36,0.258 0.35,0.264C0.365,0.272 0.375,0.295 0.36,0.315C0.345,0.33 0.35,0.36 0.345,0.4C0.33,0.47 0.22,0.49 0.12,0.465C0,0.43 -0.1,0.36 -0.14,0.27L-0.26,0.22C-0.42,0.12 -0.45,-0.06 -0.42,-0.22C-0.38,-0.42 -0.2,-0.5 0.02,-0.5Z');
  const out = [{ d: face, fill: skin }];
  if (L.stubble) out.push({ d: at('M0.4,0.13L0.2,0.16L-0.1,0.1L-0.2,0.3L0.1,0.5L0.4,0.5Z'), fill: '#3a3a44', opacity: 0.13, clip: face });
  if (L.blush) out.push({ d: el(0.15, 0.15, 0.06, 0.04), fill: '#ee8f88', opacity: 0.5 });
  const F = L.face, ex = 0.215, ey = 0.02;
  // eye
  if (F === 'cry' || F === 'shout') out.push(line(`M${ex - 0.05},${ey}Q${ex},${ey + 0.045} ${ex + 0.05},${ey}`));
  else if (F === 'grin') out.push(line(`M${ex - 0.05},${ey + 0.02}Q${ex},${ey - 0.04} ${ex + 0.05},${ey + 0.02}`));
  else if (F === 'deadpan' || F === 'sleepy') out.push({ d: at(`M${ex - 0.035},${ey}L${ex + 0.035},${ey}L${ex + 0.025},${ey + 0.035}L${ex - 0.02},${ey + 0.035}Z`), fill: ink }, line(`M${ex - 0.06},${ey - 0.004}L${ex + 0.055},${ey - 0.004}`, 0.026));
  else { const w = F === 'surprised' || F === 'hopeful'; out.push({ d: el(ex, ey, w ? 0.04 : 0.032, w ? 0.058 : 0.043), fill: ink }); }
  if (F === 'cry') out.push({ d: at(`M${ex - 0.03},${ey + 0.05}L${ex + 0.02},${ey + 0.05}L${ex - 0.01},${ey + 0.36}L${ex - 0.07},${ey + 0.35}Z`), fill: '#8fd0f2', opacity: 0.9 });
  // brow: the front end is the inner end (sad lifts it, a frown drops it)
  const [dy, tilt] = { sad: [-0.015, -0.032], cry: [-0.02, -0.04], hopeful: [-0.05, -0.025], frown: [0.01, 0.035], shout: [0, 0.045], surprised: [-0.05, 0], deadpan: [0.02, 0] }[F] || [0, 0];
  out.push(line(`M${ex - 0.08},${f3(-0.115 + dy - tilt)}Q${ex + 0.01},${f3(-0.16 + dy)} ${ex + 0.09},${f3(-0.115 + dy + tilt)}`, 0.03));
  if (L.eyebags) out.push(line(`M${ex - 0.05},0.1Q${ex},0.13 ${ex + 0.05},0.1`, 0.022, shade(skin, 0.76)));
  // mouth: an opening cut in from the lips, clipped to the face
  const my = 0.264, sw = L.mouth && SIDE_MOUTH[L.mouth], m = sw || (!L.mouth && { surprised: [0.05, 0.055], shout: [0.11, 0.09], cry: [0.1, 0.06], grin: [0.12, 0.05] }[F]);
  if (m) out.push({ d: el(0.36, my + m[1] * 0.45, m[0], m[1]), fill: mouth, clip: face }, ...(m[1] > 0.04 && m[0] > 0.08 ? [{ d: el(0.36, my - m[1] * 0.3, m[0] * 0.8, 0.018), fill: '#fff', clip: face }] : []));
  else out.push(line(`M0.35,${my}Q0.31,${f3(my + ({ smile: 0.012, hopeful: 0.012, sad: -0.012, frown: -0.012 }[F] || 0))} 0.26,${f3(my + ({ smile: -0.03, hopeful: -0.03, smirk: -0.03, sad: 0.035, frown: 0.03 }[F] || 0))}`, 0.028, mouth));
  if (L.moustache) out.push({ d: at('M0.34,0.15C0.4,0.155 0.435,0.19 0.425,0.245C0.35,0.225 0.27,0.25 0.19,0.32C0.185,0.22 0.25,0.15 0.34,0.15Z'), fill: L.moustacheColor || hair });
  const HAIR = {
    receding: 'M0.14,-0.49C0,-0.62 -0.3,-0.6 -0.44,-0.37C-0.53,-0.2 -0.5,0.08 -0.36,0.24L-0.2,0.24C-0.17,0.14 -0.17,0.04 -0.12,-0.04L-0.03,0.05L0.03,0.03C0.05,-0.1 0.0,-0.18 0.05,-0.27C0.1,-0.34 0.14,-0.4 0.14,-0.49Z',
    buzz: 'M0.31,-0.37C0.2,-0.54 -0.2,-0.56 -0.38,-0.38C-0.48,-0.2 -0.46,0.05 -0.34,0.16L-0.2,0.14C-0.16,0.06 -0.1,0.0 0.02,-0.04C0.06,-0.16 0.1,-0.26 0.31,-0.3Z',
    topbun: 'M0.33,-0.36C0.22,-0.61 -0.2,-0.63 -0.4,-0.42C-0.53,-0.2 -0.48,0.1 -0.34,0.22L-0.2,0.2C-0.17,0.08 -0.12,0.02 -0.01,0.06C0.05,-0.08 0.12,-0.2 0.31,-0.26C0.35,-0.28 0.35,-0.32 0.33,-0.36Z',
  };
  if (L.hairStyle !== 'bald') out.push({ d: at(HAIR[L.hairStyle] || HAIR.topbun), fill: hair });
  if (L.hairStyle === 'topbun' || L.hairStyle === 'bun') out.unshift({ d: el(-0.2, -0.63, 0.17, 0.15), fill: shade(hair, 0.82) });
  out.push({ d: el(-0.09, 0.04, 0.06, 0.095), fill: skin }, { d: el(-0.095, 0.05, 0.026, 0.05), fill: shade(skin, 0.84) });
  if (L.glasses) out.push({ d: el(0.235, 0.025, 0.082, 0.105), fill: '#dfeefa', opacity: 0.22 }, { d: el(0.235, 0.025, 0.082, 0.105) + at('M0.155,0L-0.06,-0.02M0.315,0.0L0.35,-0.01'), stroke: L.glassesColor || '#2a2a30', width: 0.03 });
  return out;
}
function sideParts(sk, L) {
  const J = sk.J, R = sk.R, ST = sk.ST, fem = sk.body === 'female', C = clothes(L), cloth = L.topColor, slv = L.coat ? (L.coatColor || '#8a7350') : cloth, parts = {};
  parts.head = { bone: 'head', layer: 60, shapes: sideHead(sk, L), scaleAbout: ST.head !== 1 ? [J.headBase, ST.head] : null };
  parts.neck = { bone: 'neckB', layer: 28, shapes: [{ d: capsule([-0.03, -1.6], [J.headBase[0] - 0.02, J.headBase[1] - 0.06], 0.135, 0.12), fill: L.skin }] };
  const k = ST.torso, P0 = (pts) => pts.map(([x, y]) => [x * k, y]);
  const torso = blob(P0(fem ? [[-0.1, -1.76], [-0.24, -1.55], [-0.27, -1.15], [-0.19, -0.6], [-0.25, -0.1], [0.24, -0.08], [0.2, -0.55], [0.3, -1.05], [0.22, -1.5], [0.09, -1.72]] : [[-0.1, -1.76], [-0.27, -1.55], [-0.31, -1.1], [-0.26, -0.55], [-0.26, -0.1], [0.27, -0.08], [0.31, -0.5], [0.3, -1.1], [0.23, -1.5], [0.09, -1.72]]));
  const ts = [{ d: torso, fill: cloth }];
  if (L.top === 'shirt') {
    if (L.tieColor) ts.push({ d: `M${f2(0.1 * k)},-1.66C${f2(0.24 * k)},-1.5 ${f2(0.31 * k)},-1.2 ${f2(0.31 * k)},-0.52L${f2(0.2 * k)},-0.62C${f2(0.21 * k)},-1.1 ${f2(0.16 * k)},-1.4 ${f2(0.05 * k)},-1.58Z`, fill: L.tieColor, clip: torso });
    ts.push({ d: `M-0.13,-1.8L0.16,-1.72L0.2,-1.54L0.02,-1.62L-0.16,-1.66Z`, fill: shade(cloth, 0.92) });
  }
  if (L.top === 'cardigan') ts.push({ d: `M-0.05,-1.8L0.16,-1.74L${f2(0.33 * k)},-1.0L0.1,-1.5Z`, fill: L.collar, clip: torso }, { d: `M-0.04,-1.74C0.08,-1.5 0.2,-1.2 ${f2(0.27 * k)},-0.98L${f2(0.17 * k)},-0.55L${f2(0.21 * k)},-0.1`, stroke: shade(cloth, 0.76), width: 0.05, clip: torso });
  if (L.coat) {
    const K = (d) => d.replace(/(-?[\d.]+),(-?[\d.]+)/g, (_, x, y) => `${f3(x * k)},${y}`), dk = shade(slv, 0.8), edge = 'C0.12,-1.5 0.18,-1.1 0.18,-0.66';
    ts.push({ d: K(`M0.05,-1.78${edge}L0.18,0.02L-0.32,0.02C-0.29,-0.4 -0.33,-0.8 -0.34,-1.1C-0.34,-1.4 -0.3,-1.62 -0.12,-1.8Z`), fill: slv },
      { d: K(`M0.05,-1.78${edge}C0.12,-0.9 0.03,-1.15 0.0,-1.42L0.05,-1.52Z`), fill: dk },
      { d: K(`M0.06,-1.79L0.05,-1.86C-0.04,-1.93 -0.12,-1.9 -0.15,-1.84C-0.12,-1.7 -0.07,-1.6 -0.02,-1.5L0.05,-1.52Z`), fill: dk },
      { d: K(`M0.055,-1.7L0.05,-1.52L-0.02,-1.5`), stroke: shade(slv, 0.66), width: 0.018 });
  }
  parts.torso = { bone: 'spine', layer: 30, shapes: ts };
  parts.pelvis = { bone: 'root', layer: 25, shapes: [{ d: blob(P0([[-0.24, -0.14], [-0.3, 0.12], [-0.2, 0.34], [0.12, 0.34], [0.26, 0.12], [0.24, -0.14]])), fill: C.pants }] };
  const HS = L.flat ? ST.hand * 1.45 : ST.hand, RW = L.flat ? (HAND_WRIST * HU * HAND_SCALE * HS) / 2 : R.wr;
  for (const [s, near] of [['L', false], ['R', true]]) {
    const dim = (c) => (near ? c : shade(c, 0.84)), sleeveC = dim(C.long ? slv : L.skin), pant = dim(C.pants);
    parts['upper' + s] = { bone: 'upper' + s, layer: near ? 50 : 4, side: s, shapes: [{ d: capsule(J['sh' + s], J['el' + s], R.sh * 1.05, R.el), fill: sleeveC }] };
    const fore = [{ d: capsule(J['el' + s], J['wr' + s], R.el, RW), fill: sleeveC }];
    if (L.coat || L.cuff) fore.push({ d: `M${P(add(J['wr' + s], [-RW * 0.8, -0.05]))}L${P(add(J['wr' + s], [RW * 0.8, -0.05]))}`, stroke: shade(sleeveC, 0.76), width: 0.05 });
    parts['fore' + s] = { bone: 'fore' + s, layer: near ? 51 : 5, side: s, shapes: fore };
    const hk = L.hands[s], hp = typeof hk === 'object' ? hk : HAND_POSES[hk];
    parts['hand' + s] = { bone: 'hand' + s, layer: near ? 52 : 6, side: s, mirror: -1, flip: !!(hp && hp.flip), origin: J['wr' + s], handScale: HS, shapes: handShapes(hk, dim(L.skin)) };
    parts['thigh' + s] = { bone: 'thigh' + s, layer: near ? 14 : 1, side: s, shapes: [{ d: capsule(J['hip' + s], J['kn' + s], R.hip * 0.95, R.kn), fill: pant }] };
    parts['shin' + s] = { bone: 'shin' + s, layer: near ? 13 : 0, side: s, shapes: [{ d: capsule(J['kn' + s], J['an' + s], R.kn, R.an), fill: pant }] };
    const a = J['an' + s];
    parts['foot' + s] = { bone: 'foot' + s, layer: near ? 15 : 2, side: s, shapes: [{ d: blob([[-0.17, -0.06], [0.1, -0.09], [0.3, 0.04], [0.5, 0.1], [0.54, 0.2], [0.1, 0.23], [-0.17, 0.22], [-0.21, 0.08]].map((p) => add(p, a))), fill: dim(L.shoes) }] };
    // the coat falls over the thigh
    if (L.coat) parts['coat' + s] = { bone: 'thigh' + s, layer: near ? 26 : 3, shapes: [{ d: sleeve([J['hip' + s][0], 0], J['kn' + s], R.hip * 1.1, R.kn * 1.2, 0.62, 1.12), fill: dim(slv) }] };
  }
  return parts;
}
