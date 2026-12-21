// "That's All, Fricks!": window.renderFrame(t) draws the frame at t seconds.
// Paper puppets (character kit) over pre-rendered Blender sets; the studio
// audience gets an APPLAUSE / LAUGH sign that lights on every cue (the laugh
// track is the villain, so it is on screen).
import { drawCutout, restPose, fk, reach, skeletonFor, ROOT_TO_SOLE } from '../../../scripts/rig2d/cutout.mjs';
import { GARY, LINDA, KYLE, DOUG } from './cast.js';

const S = await (await fetch('schedule.json')).json();
const ENDS = await (await fetch('ends.json')).json();
const MK = await (await fetch('sets/marks.json')).json();
const P = Object.fromEntries(S.panels.map((p) => [p.n, p]));
const BEAT = Object.fromEntries(P[1].beats.map((b) => [b.name, b]));
const V = new URLSearchParams(location.search).has('v');
const VW = 180 * 9 / 16;
let CX = 160;
const f = (n) => Math.round(n * 100) / 100;
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const ease = (x) => { x = clamp(x); return x * x * (3 - 2 * x); };
const lerp = (a, b, u) => a + (b - a) * u;
const at = (x, foot, h, rot = {}) => ({ ...restPose(x, foot, h), rot: { ...rot } });

// ---- the room's floor: depth d (metres from the back of the rug) to plate y and puppet size.
// Fitted to the set's marks (render_sets.py): y = A + B / (d + 3.3); a 1.8 m person
// standing 2.5 m in is 77 plate units tall.
const A = 84.4, B = 344;
const footAt = (d) => A + B / (d + 3.3);
const hAt = (d, m = 1.8) => (77 * 5.8 / (d + 3.3)) / 6.57 * (m / 1.8);
const HT = { GARY: 1.82, LINDA: 1.68, KYLE: 1.74, DOUG: 1.8 };
const LOOK = { GARY, LINDA, KYLE, DOUG };
const SB = +(new URLSearchParams(location.search).get('sb') || -1);
const SEAT = MK.living.couch_seat[1], SEAT_D = 2.9, COUCH_FLOOR = MK.living.couch_floor[1];
const CC = MK.living.couch_seat[0];   // the couch centre: the family is staged from it

// ---- voice timing (lipsync.py) ----
const von = (l) => l.t + (l.on ?? 0), voff = (l) => l.t + (l.off ?? l.d);
function talkNear(who, t) {
  let k = 0;
  for (const l of S.lines) if (l.who === who) {
    const d = t < von(l) ? von(l) - t : (t > voff(l) ? t - voff(l) : 0);
    k = Math.max(k, clamp(1 - d / 0.4));
  }
  return ease(k);
}
function mouthAt(who, t) {
  const l = S.lines.find((x) => x.who === who && t >= x.t && t < x.t + x.d);
  if (!l || !l.vis) return undefined;
  return l.vis[Math.floor((t - l.t) * 24)] || undefined;
}
const lineT = (sub, who) => S.lines.find((l) => l.sub.includes(sub) && (!who || l.who === who));

// ---- a puppet. o: { x, d (depth) | foot + h, face, rot, hands, sit, len, lean, arms(sk, p) }
function person(who, t, o = {}) {
  const look = { ...LOOK[who], face: o.face || LOOK[who].face, hands: { L: 'relaxed', R: 'relaxed', ...(o.hands || {}) } };
  if (!o.still) look.mouth = mouthAt(who, t);
  const sk = skeletonFor(look);
  const h = o.h ?? hAt(o.d ?? 2.8, HT[who]) * (o.grow || 1);
  let p;
  if (o.sit) {
    // sitting on the couch, facing us: thighs come toward the camera (foreshortened),
    // shins down to the floor in front of the seat
    p = { ...restPose(o.x, 0, h), rot: { ...(o.rot || {}) } };
    p.root = [o.x, o.seat ?? SEAT - 0.1 * h];
    // knees forward and apart (the thighs point at us, so they are short), shins down
    // and in to the feet, hands resting on the knees
    p.len = { thighL: 0.5, thighR: 0.5 };
    p.rot = { thighL: -38, thighR: 38, ...p.rot };
    const J0 = fk(sk, p).joints, fy = p.root[1] + 1.6 * h;
    p = reach(sk, p, 'L', [o.x + 0.22 * h, fy], { limb: 'leg', bend: SB });
    p = reach(sk, p, 'R', [o.x - 0.22 * h, fy], { limb: 'leg', bend: -SB });
    if (!o.rot || o.rot.upperL === undefined) p = reach(sk, p, 'L', [J0.knL[0], J0.knL[1] - 0.05 * h], { bend: -1 });
    if (!o.rot || o.rot.upperR === undefined) p = reach(sk, p, 'R', [J0.knR[0], J0.knR[1] - 0.05 * h], { bend: 1 });
  } else {
    const foot = o.foot ?? footAt(o.d ?? 2.8);
    // relaxed arms: elbows soft, hands in at the thighs (owner: straight arms looked stiff)
    p = at(o.x, foot + (o.bob || 0), h, { root: o.lean || 0, upperL: -1, foreL: 9, handL: 4, upperR: 1, foreR: -9, handR: -4, ...(o.rot || {}) });
  }
  if (o.len) p.len = { ...(p.len || {}), ...o.len };
  if (o.arms) p = o.arms(sk, p, h);
  const J = fk(sk, p).joints;
  // shading is a shader over the whole figure (owner), never per piece
  return { svg: `<g filter="url(#figshade)">${drawCutout({ id: who + (o.id || ''), look, pose: p })}</g>`, J, h };
}
// gestures (positive degrees turn clockwise; ...L is the arm on screen right)
const G = {
  armsOut: { upperL: -60, foreL: -30, upperR: 60, foreR: 30 },
  cheer: { upperL: -150, foreL: -15, upperR: 150, foreR: 15 },
  hips: { upperL: -38, foreL: 78, upperR: 38, foreR: -78 },
  shrug: { upperL: -38, foreL: -95, upperR: 38, foreR: 95, head: 6 },
  pointL: { upperR: 84, foreR: 4 },            // points to screen left with the screen-left arm
  pointR: { upperL: -84, foreL: -4 },          // points to screen right
  thumb: { upperL: -30, foreL: -120 },
  guns: { upperL: -35, foreL: -95, upperR: 35, foreR: 95 },
  wave: { upperR: 150, foreR: 30, upperL: -8 },
  waveBoth: { upperR: 140, foreR: 30, upperL: -140, foreL: -30 },
  hold: { upperL: -20, foreL: -90, upperR: 20, foreR: 90 },
  cross: { upperL: -18, foreL: 120, upperR: 18, foreR: -120 },
};
const talkArms = (t, k, base = {}) => ({ ...base, upperL: (base.upperL ?? -4) - k * (14 + 10 * Math.sin(t * 5.3)), foreL: (base.foreL ?? 0) - k * (25 + 15 * Math.sin(t * 4.1)) });
const sh = (x, y, w, o = 0.28) => `<ellipse cx="${f(x)}" cy="${f(y)}" rx="${f(w)}" ry="${f(w * 0.2)}" fill="#000" opacity="${o}"/>`;
const shadowOf = (r, d) => sh(r.J.pelvis[0], footAt(d) + 0.3, r.h * 0.9);

// ---- props: flat colour, one darker shade ----
function briefcase(x, y, s, rot = 0) {
  return `<g transform="translate(${f(x)} ${f(y)}) rotate(${f(rot)}) scale(${f(s)})"><path d="M-2.5 -7 v-1.6 q0 -1 1 -1 h3 q1 0 1 1 v1.6" fill="none" stroke="#3a2416" stroke-width="1.1"/><rect x="-6" y="-7" width="12" height="8.5" rx="1" fill="#6a3f22"/><rect x="-6" y="-2" width="12" height="3.5" rx="1" fill="#55321b"/><rect x="-1" y="-4" width="2" height="1.6" fill="#d9b04a"/></g>`;
}
function casserole(x, y, s) {
  return `<g transform="translate(${f(x)} ${f(y)}) scale(${f(s)})"><ellipse cx="0" cy="-2" rx="8" ry="2.4" fill="#e0e4ea"/><path d="M-8 -2 h16 l-1.4 5 q-6.6 1.6 -13.2 0z" fill="#c9d0da"/><ellipse cx="0" cy="-2.2" rx="6.6" ry="1.7" fill="#d9883a"/>`
    + `<ellipse cx="-2" cy="-2.6" rx="1.6" ry="0.6" fill="#f0b45a"/><ellipse cx="2.4" cy="-2" rx="1.4" ry="0.5" fill="#f0b45a"/>`
    + `<path d="M-7 1 q-3 -4 -1 -6 l2 1z M7 1 q3 -4 1 -6 l-2 1z" fill="#d8443a"/>`
    + [0, 1, 2].map((k) => `<path d="M${-3 + k * 3} -5 q-1 -2 0 -3.5 q1 -1.5 0 -3" fill="none" stroke="#fff" stroke-width=".5" opacity="${0.5 - k * 0.1}"/>`).join('') + `</g>`;
}
function suitcase(x, y, s) {
  return `<g transform="translate(${f(x)} ${f(y)}) scale(${f(s)})"><path d="M-3 -10 v-2 h6 v2" fill="none" stroke="#2c1a10" stroke-width="1.2"/><rect x="-9" y="-10" width="18" height="13" rx="1.6" fill="#8a5a2e"/><rect x="-9" y="-4" width="18" height="1.4" fill="#6a421f"/>`
    + `<circle cx="-4" cy="-6.5" r="2" fill="#f7a6c0"/><circle cx="4.5" cy="0" r="1.6" fill="#f2c94c"/><rect x="-1" y="-8" width="6" height="3" fill="#e9e2cf"/></g>`;
}
// the open front door: daylight in the doorway, the door swung in on its hinge
const DOOR = MK.living.door, DOOR_TOP = MK.living.door_top[1], DOOR_W = 30;
function openDoor(k = 1) {
  const x0 = DOOR[0] - DOOR_W / 2, x1 = DOOR[0] + DOOR_W / 2, y0 = DOOR_TOP + 1, y1 = DOOR[1];
  const sw = x0 - 9 * k;
  return `<rect x="${f(x0)}" y="${f(y0)}" width="${DOOR_W}" height="${f(y1 - y0)}" fill="#bfe0f4"/><rect x="${f(x0)}" y="${f(y0 + (y1 - y0) * 0.62)}" width="${DOOR_W}" height="${f((y1 - y0) * 0.38)}" fill="#6fae58"/>`
    + `<rect x="${f(x0 + 4)}" y="${f(y0 + (y1 - y0) * 0.52)}" width="9" height="5" fill="#f4f4ef"/>`
    + `<path d="M${f(x0)} ${f(y0)} L${f(sw)} ${f(y0 - 3)} L${f(sw)} ${f(y1 + 3)} L${f(x0)} ${f(y1)}Z" fill="#b8704a"/><path d="M${f(sw)} ${f(y0 - 3)} L${f(sw + 1.4)} ${f(y0 - 2.6)} L${f(sw + 1.4)} ${f(y1 + 2.6)} L${f(sw)} ${f(y1 + 3)}Z" fill="#8a5235"/>`;
}

// ---- titles: the logo, the starring cards ----
let TW = { that: 0, ap: 0 };
function measure() {
  const ns = 'http://www.w3.org/2000/svg', s = document.querySelector('#main');
  const el = document.createElementNS(ns, 'text');
  el.setAttribute('font-family', 'Luckiest Guy'); el.setAttribute('font-size', '100');
  s.appendChild(el);
  el.textContent = 'THAT'; TW.that = el.getComputedTextLength();
  el.textContent = "THAT'"; TW.ap = el.getComputedTextLength() - TW.that;
  el.textContent = "THAT'S ALL,"; TW.l1 = el.getComputedTextLength();
  el.remove();
}
function rocket(x, y, s, t) {
  const fl = 1 + 0.25 * Math.sin(t * 40);
  return `<g transform="translate(${f(x)} ${f(y)}) rotate(35) scale(${f(s)})"><path d="M0 4 q-2 ${f(5 * fl)} 0 ${f(8 * fl)} q2 ${f(-3 * fl)} 0 ${f(-8 * fl)}z" fill="#ff8a2a"/>`
    + `<path d="M-3 2 l-2.5 3 v-4z M3 2 l2.5 3 v-4z" fill="#d6283a"/><path d="M0 -9 q3.6 3 3.2 11 h-6.4 q-0.4 -8 3.2 -11z" fill="#f4f4f0"/><path d="M0 -9 q3.6 3 3.2 11 h-1.6 q0.2 -7 -1.6 -11z" fill="#c9cdd6"/>`
    + `<circle cx="0" cy="-2" r="1.3" fill="#3a8ee0"/></g>`;
}
// the show logo centred at (x, y), size = cap height in units
function logo(x, y, size, t, k = 1) {
  const fs = size, sc = fs / 100, w1 = TW.l1 * sc;
  const st = `font-family="Luckiest Guy, Impact, sans-serif" font-size="${f(fs)}" fill="#ffd23f" stroke="#5a1a8a" stroke-width="${f(fs * 0.12)}" paint-order="stroke" stroke-linejoin="round"`;
  const sh2 = `font-family="Luckiest Guy, Impact, sans-serif" font-size="${f(fs)}" fill="#1a0a2a"`;
  const x0 = x - w1 / 2, ax = x0 + (TW.that + TW.ap / 2) * sc;
  const l1 = `THAT<tspan fill-opacity="0" stroke-opacity="0">'</tspan>S ALL,`;
  return `<g transform="translate(${f(x)} ${f(y)}) scale(${f(k)}) translate(${f(-x)} ${f(-y)})">`
    + `<text x="${f(x0 + fs * 0.06)}" y="${f(y + fs * 0.06)}" ${sh2}>${l1}</text><text x="${f(x0)}" y="${f(y)}" ${st}>${l1}</text>`
    + rocket(ax, y - fs * 0.62, fs * 0.05, t)
    + `<text x="${f(x + fs * 0.08)}" y="${f(y + fs * 1.0 + fs * 0.06)}" text-anchor="middle" ${sh2} font-size="${f(fs * 1.25)}">FRICKS!</text>`
    + `<text x="${f(x)}" y="${f(y + fs * 1.0)}" text-anchor="middle" ${st} font-size="${f(fs * 1.25)}" fill="#ff5fa2">FRICKS!</text></g>`;
}
const script = (x, y, s, size, fill = '#ffd23f', anchor = 'start', rot = -6) => `<text x="${f(x)}" y="${f(y)}" transform="rotate(${rot} ${f(x)} ${f(y)})" text-anchor="${anchor}" font-family="Pacifico, cursive" font-size="${f(size)}" fill="${fill}" stroke="#2a0d3a" stroke-width="${f(size * 0.16)}" paint-order="stroke" stroke-linejoin="round">${s}</text>`;
function nameCard(name, k, sub) {
  if (k <= 0) return '';
  const e = ease(k / 0.25), y = V ? 0 : 0;
  if (V) return '';
  return `<g opacity="${f(e)}" transform="translate(${f((1 - e) * -20)} ${y})">${sub ? script(22, 140, sub, 9, '#fff', 'start') : ''}${script(22, 158, name, 16)}</g>`;
}
function nameCardV(name, k, sub) {
  if (k <= 0) return '';
  const e = ease(k / 0.25);
  return `<g opacity="${f(e)}">${sub ? script(90, 1270, sub, 54, '#fff') : ''}${script(90, 1380, name, 96)}</g>`;
}

// ---- the APPLAUSE sign: lights on every audience cue ----
const SIGN = { laugh: 'LAUGH', lone: 'LAUGH', hysteria: 'LAUGH', roar: 'LAUGH', applause: 'APPLAUSE', ovation: 'APPLAUSE', whoop: 'APPLAUSE', ooh: 'OOOH', aww: 'AWWW' };
function cueAt(t) {
  let best = null;
  for (const a of S.aud) if (t >= a.t - 0.05 && t < a.t + a.d * 0.85) best = a;
  return best;
}
function sign(t, x, y, s) {
  const a = cueAt(t);
  if (!a) return '';
  const k = clamp((t - a.t) / 0.08) * clamp((a.t + a.d * 0.85 - t) / 0.25);
  const word = SIGN[a.kind] || 'LAUGH', w = word.length * 6.4 + 10, flick = 0.85 + 0.15 * Math.sin(t * 60);
  return `<g opacity="${f(k * flick)}" transform="translate(${f(x)} ${f(y)}) scale(${f(s)})"><rect x="${f(-w / 2 - 2)}" y="-9" width="${f(w + 4)}" height="15" rx="2" fill="#2a0a0a"/>`
    + `<rect x="${f(-w / 2)}" y="-7" width="${f(w)}" height="11" rx="1.4" fill="#e0242c"/><text x="0" y="1.8" text-anchor="middle" font-family="Inter, DejaVu Sans, sans-serif" font-weight="700" font-size="8" fill="#fff4d6" letter-spacing=".6">${word}</text></g>`;
}

// ---- panels: { plate, cam:[scale, cx, cy], svg, hud, freeze } ----
const D = { GARY: 2.1, LINDA: 2.2, KYLE: 2.3 };
const X = { GARY: CC - 62, LINDA: MK.living.couch_l[0] + 5, KYLE: MK.living.couch_r[0] - 5, DOUG: 72 };
const LX = CC - 26;   // Linda standing
function couchKyle(t, o = {}) {
  return person('KYLE', t, { x: X.KYLE, sit: true, h: hAt(SEAT_D, HT.KYLE), face: o.face || 'smirk', rot: { head: o.head ?? 4, ...(o.rot || {}) }, hands: o.hands });
}
function couchLinda(t, o = {}) {
  const k = talkNear('LINDA', t);
  return person('LINDA', t, { x: X.LINDA, sit: true, h: hAt(SEAT_D, HT.LINDA), face: o.face || 'neutral', rot: k > 0.3 ? talkArms(t, k * 0.6, { upperL: -12, upperR: 12, ...(o.rot || {}) }) : { ...(o.rot || {}) } });
}
function intro(t) {
  // which beat, and the local time; each beat animates 0.75 s then freezes on a name card
  const b = P[1].beats.find((x) => t >= x.t && t < x.t + x.d) || P[1].beats[P[1].beats.length - 1];
  const lt = t - b.t, FZ = { GARY: 0.75, LINDA: 0.7, KYLE: 0.8, DOUG: 0.42 }[b.name];
  const tf = FZ ? Math.min(lt, FZ) : lt, frozen = FZ && lt > FZ, card = FZ ? lt - FZ : 0;
  const T = b.t + tf;   // the frozen clock for this beat
  if (b.name === 'logo' || b.name === 'logo2') {
    const k = b.name === 'logo' ? ease((lt - 0.15) / 0.35) : 1;
    const pop = b.name === 'logo' ? 1 + 0.12 * Math.sin(clamp((lt - 0.15) / 0.5) * Math.PI) : 1;
    return { plate: 'exterior', cam: [lerp(1, 1.12, clamp(t / 9.4)), 145, 95], svg: '',
      hud: V ? '' : (k > 0 ? logo(160, 48, 24, t, k * pop) + (lt > 0.8 || b.name === 'logo2' ? script(160, 112, 'Starring The Fricks', 12, '#fff', 'middle', -4) : '') : '') };
  }
  if (b.name === 'GARY') {
    // Gary comes in the front door, fumbles the briefcase, then a thumbs-up
    const drop = clamp((tf - 0.15) / 0.3);
    const g = person('GARY', T, { x: DOOR[0] + 12, d: 3.6, face: tf > 0.5 ? 'grin' : 'surprised', still: true, hands: { L: tf > 0.5 ? 'thumb' : 'open', R: 'open' },
      rot: tf > 0.5 ? { ...G.thumb, upperR: 30 } : { upperL: -50 + drop * 30, foreL: -60, upperR: 40, foreR: 40, root: -drop * 6 } });
    const bc = briefcase(DOOR[0] + 26 + drop * 4, lerp(100, footAt(3.6) - 1, drop * drop), 0.75, drop * 80);
    return { plate: 'living', cam: [2.1, DOOR[0] + 18, 100], svg: openDoor(0.8) + shadowOf(g, 3.6) + g.svg + bc, hud: nameCard('Gary Frick', card), frozen };
  }
  if (b.name === 'LINDA') {
    // Linda at the kitchen hatch with a casserole, then a wink
    const x = MK.living.hatch[0], d = 3.9;
    const l = person('LINDA', T, { x, d, face: tf > 0.45 ? 'wink' : 'smile', still: true, hands: { L: 'hold', R: 'hold' }, rot: { ...G.hold, head: tf > 0.45 ? -6 : 0 } });
    const hy = (l.J.wrL[1] + l.J.wrR[1]) / 2;
    return { plate: 'living', cam: [2.3, x, 98], svg: shadowOf(l, d) + l.svg + casserole(x, hy, l.h / 10), hud: nameCard('Linda Frick', card), frozen };
  }
  if (b.name === 'KYLE') {
    // Kyle slides down the banister, lands, finger-guns
    const r0 = MK.living.rail_top, r1 = MK.living.rail_bottom;
    const u = clamp(0.45 + tf / 0.45 * 0.55), h = hAt(3.88, HT.KYLE);
    let k;
    if (tf < 0.45) {
      const px = lerp(r0[0], r1[0], u), py = lerp(r0[1], r1[1], u);
      k = person('KYLE', T, { x: px, foot: py + ROOT_TO_SOLE * h + 0.1 * h, h, face: 'grin', still: true, lean: 34, rot: { ...G.cheer, thighL: 20, shinL: -50, thighR: 30, shinR: -40 } });
    } else {
      const land = clamp((tf - 0.45) / 0.15);
      k = person('KYLE', T, { x: r1[0] + 14 * land, d: 2.7, face: 'smirk', still: true, hands: { L: 'point', R: 'point' }, rot: land > 0.6 ? G.guns : G.cheer, bob: (1 - land) * -3 });
    }
    return { plate: 'living', cam: [1.7, r1[0] + 30, 82], svg: k.svg, hud: nameCard('Kyle Frick', card), frozen };
  }
  if (b.name === 'DOUG') {
    // Doug leans in through the front door, uninvited, mid HEY-OOO
    const k = ease(tf / 0.3);
    const dg = person('DOUG', T, { x: DOOR[0] + 8 - (1 - k) * 14, d: 4.55, face: 'shout', still: false, lean: -18 * k, hands: { L: 'open', R: 'open' }, rot: { upperL: -120, foreL: -30, upperR: 70, foreR: 40 } });
    return { plate: 'living', cam: [2.3, DOOR[0] + 4, 98], svg: openDoor(1) + dg.svg, hud: nameCard('Doug', card, 'and DOUG as'), frozen };
  }
  // all four on the couch, waving
  const hs = (w) => hAt(SEAT_D, HT[w]);
  const xs = { LINDA: CC - 36, GARY: CC - 12, KYLE: CC + 12, DOUG: CC + 36 };
  let svg = '';
  for (const w of ['LINDA', 'GARY', 'KYLE', 'DOUG']) {
    const ph = { LINDA: 0, GARY: 0.7, KYLE: 1.3, DOUG: 2 }[w];
    svg += person(w, t, { x: xs[w], sit: true, h: hs(w), face: w === 'KYLE' ? 'smirk' : 'grin', still: true, hands: { R: 'wave' }, rot: { ...G.wave, foreR: 30 + 18 * Math.sin(t * 9 + ph) } }).svg;
  }
  return { plate: 'living', cam: [1.6, CC, 104], svg };
}

const PANELS = {
  1: intro,
  2: (t, u) => {
    // Gary steps in from the front door: "Frick yeah, I'm home!"
    const p = P[2], lt = t - p.start, walk = ease(lt / 0.8), k = talkNear('GARY', t);
    const d = lerp(4.6, 3.4, walk), x = lerp(DOOR[0] + 2, DOOR[0] + 22, walk);
    const g = person('GARY', t, { x, d, face: 'grin', bob: Math.abs(Math.sin(lt * 9)) * -1.2 * (1 - walk), hands: { L: 'open', R: 'hold' },
      rot: lt > 0.9 ? { ...G.armsOut, upperR: 30, foreR: 40 } : { upperL: -8, upperR: 18, foreR: 10 } });
    const bc = briefcase(g.J.wrR[0], g.J.wrR[1] + 5, g.h / 13);
    return { plate: 'living', cam: [1.9, DOOR[0] + 18, 100], svg: (lt < 1.6 ? openDoor(1 - ease((lt - 1.2) / 0.4)) : '') + shadowOf(g, d) + g.svg + bc };
  },
  3: (t, u) => {
    // Linda and Kyle on the couch; Gary stands. Then Gary glances at us.
    const p = P[3], lt = t - p.start, glance = t > p.start + p.dur - 1.15;
    const g = person('GARY', t, { x: X.GARY, d: D.GARY, face: glance ? 'neutral' : (t > lineT('For shoplifting').t ? 'surprised' : 'grin'), rot: glance ? { head: -4 } : {} });
    const svg = couchLinda(t, { face: 'neutral' }).svg + couchKyle(t, { rot: t > lineT('For shoplifting').t ? G.shrug : {} }).svg + shadowOf(g, D.GARY) + g.svg + briefcase(X.GARY + 12, footAt(D.GARY) - 2, 0.75);
    return { plate: 'living', cam: glance ? [3.0, X.GARY, 88] : [1.5, CC - 20, 102], svg };
  },
  4: (t, u) => {
    // "Kyle! What did you steal?" ... "A sweater vest." Gary looks down at his own vest.
    const look = t > lineT('sweater vest').t + 1.2;
    const g = person('GARY', t, { x: X.GARY, d: D.GARY, face: look ? 'surprised' : 'frown', hands: { L: look ? 'open' : 'point' },
      rot: look ? { head: 14, upperL: -20, foreL: -110, upperR: 20, foreR: 110 } : (talkNear('GARY', t) > 0.3 ? G.pointR : {}) });
    const svg = couchLinda(t).svg + couchKyle(t, { face: talkNear('KYLE', t) > 0.2 ? 'neutral' : 'smirk', rot: { head: -6 } }).svg + shadowOf(g, D.GARY) + g.svg + briefcase(X.GARY + 12, footAt(D.GARY) - 2, 0.75);
    return { plate: 'living', cam: look ? [lerp(2.2, 2.6, clamp((t - lineT('sweater vest').t - 1.2) / 2)), X.GARY + 2, 92] : [1.5, CC - 20, 102], svg };
  },
  5: (t, u) => {
    // "That's not funny, son." Laugh. To us: "It's NOT!"
    const not = lineT("It's NOT"), close = t > not.t - 0.35;
    const g = person('GARY', t, { x: X.GARY, d: D.GARY, face: close ? 'shout' : 'frown', hands: { L: close ? 'fist' : 'point' },
      rot: close ? { upperL: -30, foreL: -70, upperR: 25, foreR: 40 } : talkArms(t, talkNear('GARY', t), {}) });
    const svg = couchLinda(t).svg + couchKyle(t, { face: 'grin' }).svg + shadowOf(g, D.GARY) + g.svg + briefcase(X.GARY + 12, footAt(D.GARY) - 2, 0.75);
    return { plate: 'living', cam: close ? [3.2, X.GARY, 84] : [1.5, CC - 20, 102], svg };
  },
  6: (t, u) => {
    // Linda up off the couch: "This is your fault." "I'm home right now!" "Barely."
    const p = P[6], up = ease((t - p.start) / 0.4);
    const l = person('LINDA', t, { x: lerp(X.LINDA, LX, up), d: D.LINDA, face: t > lineT('Barely').t - 0.2 ? 'smirk' : 'frown', rot: talkNear('LINDA', t) > 0.3 ? talkArms(t, 1, G.hips) : G.cross });
    const g = person('GARY', t, { x: X.GARY, d: D.GARY, face: talkNear('GARY', t) > 0.3 ? 'grin' : 'frown', rot: talkNear('GARY', t) > 0.3 ? G.armsOut : {} });
    const svg = couchKyle(t, { face: 'neutral' }).svg + shadowOf(l, D.LINDA) + l.svg + shadowOf(g, D.GARY) + g.svg + briefcase(X.GARY + 12, footAt(D.GARY) - 2, 0.75);
    return { plate: 'living', cam: [1.65, CC - 41, 100], svg };
  },
  7: (t, u) => {
    // "You know what, Linda?" "I want a divorce." The ovation; she turns to us, slowly.
    const dv = lineT('divorce'), push = clamp((t - dv.t - dv.d) / 3.5);
    const l = person('LINDA', t, { x: LX, d: D.LINDA, face: push > 0.25 ? 'neutral' : 'frown', rot: G.cross });
    const g = person('GARY', t, { x: X.GARY, d: D.GARY, face: t > dv.t ? 'surprised' : 'frown', hands: { L: 'point' }, rot: t < dv.t ? G.pointR : { upperL: -10, upperR: 10 } });
    const svg = couchKyle(t, { face: t > dv.t ? 'surprised' : 'neutral' }).svg + shadowOf(g, D.GARY) + g.svg + shadowOf(l, D.LINDA) + l.svg + briefcase(X.GARY + 12, footAt(D.GARY) - 2, 0.75);
    return { plate: 'living', cam: [lerp(1.65, 3.4, ease(push)), lerp(CC - 41, LX, ease(push)), lerp(100, 84, ease(push))], svg };
  },
  8: (t, u) => {
    // Kyle, small: "So... who gets me?" A long pause. Both: "...Doug."
    const doug = lineT('Doug', 'GARY'), two = t > doug.t - 0.5;
    const k = couchKyle(t, { face: two ? 'surprised' : 'frown', rot: { head: 10 } });
    const l = person('LINDA', t, { x: LX, d: D.LINDA, face: 'neutral', hands: { R: 'point' }, rot: t > doug.t ? G.pointL : G.cross });
    const g = person('GARY', t, { x: X.GARY, d: D.GARY, face: 'neutral', hands: { R: 'point' }, rot: t > doug.t ? G.pointL : {} });
    const svg = k.svg + shadowOf(g, D.GARY) + g.svg + shadowOf(l, D.LINDA) + l.svg + briefcase(X.GARY + 12, footAt(D.GARY) - 2, 0.75);
    return { plate: 'living', cam: two ? [1.65, CC - 36, 100] : [2.7, X.KYLE, 98], svg };
  },
  9: (t, u) => {
    // Linda walks down to the camera: "What is WRONG with you people?"
    const p = P[9], lt = t - p.start, walk = ease(lt / 1.1), d = lerp(D.LINDA, 0.2, walk);
    const lone = S.aud.find((a) => a.panel === 9 && a.kind === 'lone');
    const face = t < lineT('falling apart').t + 2 ? 'shout' : t < lone.t ? 'frown' : t < lone.t + 0.9 ? 'surprised' : 'frown';
    const l = person('LINDA', t, { x: lerp(LX, CC - 8, walk), d, face, bob: Math.abs(Math.sin(lt * 8)) * -1.5 * (1 - walk), hands: { L: 'open', R: 'open' },
      rot: talkNear('LINDA', t) > 0.3 ? talkArms(t, 1, { upperL: -40, foreL: -60, upperR: 40, foreR: 60 }) : { upperL: -12, upperR: 12 } });
    const g = person('GARY', t, { x: X.GARY, d: D.GARY, face: 'neutral' });
    const svg = couchKyle(t, { face: 'neutral' }).svg + shadowOf(g, D.GARY) + g.svg + briefcase(X.GARY + 12, footAt(D.GARY) - 2, 0.75) + shadowOf(l, d) + l.svg;
    return { plate: 'living', cam: [lerp(1.0, 1.25, walk), 165, 96], svg };
  },
  10: (t, u) => {
    // tyres, the crash, silence, Doug climbs out of the wagon with a suitcase
    const p = P[10], hit = p.start + 1.5, after = t >= hit, dt = t - hit;
    const hey = lineT('I heard I got a kid'), brakes = lineT('Brakes');
    const turn = clamp((t - p.start - 0.3) / 0.3), scared = t > p.start + 0.3;
    const kf = scared ? 'surprised' : 'neutral';
    const g = person('GARY', t, { x: X.GARY + (after ? 14 : 0), d: D.GARY + (after ? 0.4 : 0), face: kf, rot: after ? G.shrug : { head: -8 * turn } });
    const l = person('LINDA', t, { x: 178, d: 1.8, face: kf, rot: after ? { upperL: -60, foreL: -80, upperR: 60, foreR: 80 } : { head: -8 * turn, ...G.cross } });
    const ky = after ? person('KYLE', t, { x: 268, d: 1.9, face: 'surprised', rot: G.cheer }) : couchKyle(t, { face: kf });
    let svg = ky.svg + shadowOf(g, D.GARY) + g.svg + shadowOf(l, 1.8) + l.svg;
    if (after && t > hey.t - 1.0) {
      const k = ease((t - (hey.t - 1.0)) / 0.8), d = 2.4;
      const dg = person('DOUG', t, { x: lerp(92, 74, k), d: lerp(3.6, d, k), face: t > brakes.t - 0.2 ? 'smile' : 'grin', hands: { L: 'open', R: 'hold' },
        rot: t > brakes.t ? G.shrug : (t > hey.t ? { upperL: -150, foreL: -15, upperR: 20, foreR: 20 } : { upperR: 20 }) });
      svg += shadowOf(dg, d) + dg.svg + suitcase(dg.J.wrR[0] - 1, dg.J.wrR[1] + 8, dg.h / 10);
    }
    const sk = after ? Math.exp(-dt * 4) * 4 : (t > p.start + 0.2 ? 0.6 : 0);
    const shake = [Math.sin(t * 61) * sk, Math.cos(t * 53) * sk * 0.7];
    let fx = '';
    if (after && dt < 0.12) fx += `<rect width="320" height="180" fill="#fff" opacity="${f(1 - dt / 0.12)}"/>`;
    if (after) fx += `<rect width="320" height="180" fill="#e8dcc6" opacity="${f(0.55 * Math.exp(-dt / 2.2))}"/>`;
    return { plate: after ? 'wreck' : 'living', cam: [1.0, 160, 90], shake, svg, fx };
  },
  11: (t, u) => {
    // Gary in the rubble, to us: "...Are you happy now?" The roar. Freeze.
    const p = P[11], roar = S.aud.find((a) => a.panel === 11), wide = t > roar.t + 0.4;
    const tf = Math.min(t, ENDS.freeze);
    const g = person('GARY', tf, { x: X.GARY + 14, d: D.GARY + 0.4, face: wide ? 'grin' : 'neutral', hands: { L: wide ? 'wave' : 'relaxed' }, rot: wide ? { upperL: -140, foreL: -20 } : {} });
    if (!wide) return { plate: 'wreck', cam: [3.0, X.GARY + 14, 86], svg: g.svg };
    const l = person('LINDA', tf, { x: 178, d: 1.8, face: 'grin', hands: { R: 'wave' }, rot: G.wave });
    const ky = person('KYLE', tf, { x: 236, d: 2.4, face: 'grin', hands: { L: 'point', R: 'point' }, rot: G.guns });
    const dg = person('DOUG', tf, { x: 74, d: 2.4, face: 'grin', hands: { L: 'thumb', R: 'hold' }, rot: { ...G.thumb, upperR: 20, foreR: 20 } });
    const svg = ky.svg + shadowOf(g, D.GARY + 0.4) + g.svg + shadowOf(dg, 2.4) + dg.svg + suitcase(dg.J.wrR[0] - 1, dg.J.wrR[1] + 8, dg.h / 10) + shadowOf(l, 1.8) + l.svg;
    return { plate: 'wreck', cam: [1.0, 160, 90], svg, frozen: t >= ENDS.freeze };
  },
};

// ---- subtitles ----
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
function curLine(t) {
  const ls = S.lines.filter((x) => t >= von(x) - 0.04 && t <= voff(x) + 0.3);
  return ls[0];
}
function subs(t) {
  const l = curLine(t);
  if (!l || l.panel === 1) return '';
  const rows = ['']; for (const w of l.sub.split(' ')) { if ((rows[rows.length - 1] + ' ' + w).length > 46) rows.push(w); else rows[rows.length - 1] += (rows[rows.length - 1] ? ' ' : '') + w; }
  return rows.map((r, i) => `<text x="160" y="${f(172 - (rows.length - 1 - i) * 9.5)}" text-anchor="middle" font-family="Inter, DejaVu Sans, sans-serif" font-weight="700" font-size="8.2" fill="#fff" stroke="#000" stroke-width="2.2" paint-order="stroke" stroke-linejoin="round">${esc(r)}</text>`).join('');
}
function subsV(t) {
  const l = curLine(t);
  if (!l || l.panel === 1) return '';
  const rows = ['']; for (const w of l.sub.split(' ')) { if ((rows[rows.length - 1] + ' ' + w).length > 22) rows.push(w); else rows[rows.length - 1] += (rows[rows.length - 1] ? ' ' : '') + w; }
  return rows.map((r, i) => `<text x="540" y="${1500 + i * 72}" text-anchor="middle" font-family="Inter, DejaVu Sans, sans-serif" font-weight="700" font-size="60" fill="#fff" stroke="#000" stroke-width="14" paint-order="stroke" stroke-linejoin="round">${esc(r)}</text>`).join('');
}

// ---- vertical window: where the 9:16 frame looks ----
const SPOT = {
  2: () => 82, 9: (t) => clamp(lerp(LX, CC - 8, ease((t - P[9].start) / 1.1)), VW / 2, 320 - VW / 2), 10: (t) => (t > lineT('I heard I got a kid').t - 1 ? 80 : 160),
};
function windowX(n, t) {
  if (n === 1) {
    const b = P[1].beats.find((x) => t >= x.t && t < x.t + x.d) || P[1].beats[0];
    return { logo: 145, logo2: 145, GARY: DOOR[0] + 16, LINDA: MK.living.hatch[0], KYLE: MK.living.rail_bottom[0] + 30, DOUG: DOOR[0] + 6, couch: CC }[b.name];
  }
  if (SPOT[n]) return SPOT[n](t);
  if (n === 11) return t > S.aud.find((a) => a.panel === 11).t + 0.4 ? 150 : X.GARY + 14;
  // follow the speaker, eased across 0.45 s
  const pos = { GARY: X.GARY, LINDA: n >= 6 ? LX : X.LINDA, KYLE: X.KYLE, DOUG: 74 };
  const ls = S.lines.filter((l) => l.panel === n);
  let cur = ls[0] ? ls[0].who : 'GARY', prev = cur, since = 99;
  for (const l of ls) if (t >= l.t - 0.15 && l.who !== cur) { prev = cur; cur = l.who; since = t - (l.t - 0.15); }
  if (n === 4 && t > lineT('sweater vest').t + 1.2) return X.GARY;
  if (n === 7 && t > lineT('divorce').t + 0.6) return LX;
  return lerp(pos[prev], pos[cur], ease(since / 0.45));
}

// ---- render ----
const svgEl = document.getElementById('main'), over = document.getElementById('over');
if (V) { svgEl.style.width = '1080px'; svgEl.style.height = '1920px'; }
const shakeG = document.getElementById('shake'), cam = document.getElementById('cam'), dyn = document.getElementById('dyn'), fx = document.getElementById('fx'), hud = document.getElementById('hud');
const plates = Object.fromEntries([...document.querySelectorAll('[data-plate]')].map((e) => [e.dataset.plate, e]));
// no scanlines (owner: "i dont like the scan line"); the soft look is blur + vignette
const TV = `<rect x="-400" y="-400" width="1120" height="980" fill="url(#vg)"/>`;
function endCard(t) {
  // the logo card slams on, "Filmed before a live studio audience." Then black.
  if (t >= ENDS.black) return `<rect x="-400" y="-400" width="1120" height="980" fill="#000"/>`;
  const k = t - ENDS.cut, slam = 1 + 0.6 * Math.exp(-k * 9) * Math.cos(k * 20);
  const bg = `<defs><linearGradient id="endbg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3a1460"/><stop offset="1" stop-color="#0e6a78"/></linearGradient></defs><rect x="-400" y="-400" width="1120" height="980" fill="url(#endbg)"/>`;
  const conf = Array.from({ length: 26 }, (_, i) => { const x = (i * 53) % 340 - 10, y = (i * 37) % 180, c = ['#ffd23f', '#ff5fa2', '#5fd3ff', '#7cff8a'][i % 4]; return `<rect x="${x}" y="${y}" width="5" height="5" fill="${c}" opacity=".5" transform="rotate(${i * 23} ${x + 2.5} ${y + 2.5})"/>`; }).join('');
  if (V) return bg;
  return bg + conf + logo(160, 74, 26, t, slam) + (k > 0.8 ? `<text x="160" y="150" text-anchor="middle" font-family="Inter, DejaVu Sans, sans-serif" font-style="italic" font-size="8" fill="#fff" opacity="${f(clamp((k - 0.8) / 0.4))}">Filmed before a live studio audience.</text>` : '');
}
window.renderFrame = (t) => {
  const p = S.panels.find((x) => t >= x.start && t < x.start + x.dur) || S.panels[S.panels.length - 1];
  if (t >= ENDS.cut) {
    for (const k in plates) plates[k].style.display = 'none';
    cam.setAttribute('transform', ''); shakeG.setAttribute('transform', ''); cam.removeAttribute('filter');
    dyn.innerHTML = ''; fx.innerHTML = '';
    hud.innerHTML = endCard(t) + (t < ENDS.black ? TV : '');
    if (V) {
      svgEl.setAttribute('viewBox', `${f(160 - VW / 2)} 0 ${f(VW)} 180`);
      const k = t - ENDS.cut, slam = 1 + 0.6 * Math.exp(-k * 9) * Math.cos(k * 20);
      over.innerHTML = t >= ENDS.black ? '' : logo(540, 860, 120, t, slam) + (k > 0.8 ? `<text x="540" y="1280" text-anchor="middle" font-family="Inter, DejaVu Sans, sans-serif" font-style="italic" font-size="44" fill="#fff">Filmed before a live</text><text x="540" y="1340" text-anchor="middle" font-family="Inter, DejaVu Sans, sans-serif" font-style="italic" font-size="44" fill="#fff">studio audience.</text>` : '');
    }
    return;
  }
  const u = clamp((t - p.start) / p.dur);
  const fr = PANELS[p.n](t, u);
  for (const k in plates) plates[k].style.display = k === fr.plate ? '' : 'none';
  let [s, cx, cy] = fr.cam;
  if (V) s = 1 + (s - 1) * 0.45;   // the 9:16 window is already a crop: zoom in less
  cam.setAttribute('transform', `translate(${cx} ${cy}) scale(${f(s * 1000) / 1000}) translate(${-cx} ${-cy})`);
  const sk = fr.shake || [0, 0];
  shakeG.setAttribute('transform', `translate(${f(sk[0])} ${f(sk[1])})`);
  // freeze frames: the intro's name cards (a light tint), the ending (yellowed)
  if (p.n === 11 && fr.frozen) cam.setAttribute('filter', 'url(#yellow)'); else cam.removeAttribute('filter');
  dyn.innerHTML = fr.svg;
  fx.innerHTML = fr.fx || '';
  if (V) {
    // the window centres on the action; scaled to the cam zoom so the subject stays framed
    const wx = clamp(windowX(p.n, t), VW / 2, 320 - VW / 2);
    CX = cx + (wx - cx) / 1;
    const half = VW / 2;
    // the cam transform zooms about (cx, cy): map the window centre through it
    const sx = cx + (wx - cx) * s, x0 = clamp(sx - half, 0, 320 - VW);
    svgEl.setAttribute('viewBox', `${f(x0)} 0 ${f(VW)} 180`);
    hud.innerHTML = `<g transform="translate(${f(x0)} 0)">${sign(t, VW / 2, 16, 0.9)}</g>` + TV;
    let o = subsV(t);
    if (p.n === 1) {
      const b = P[1].beats.find((x) => t >= x.t && t < x.t + x.d) || P[1].beats[0], lt = t - b.t;
      if (b.name === 'logo' || b.name === 'logo2') {
        const k = b.name === 'logo' ? ease((lt - 0.15) / 0.35) : 1;
        const pop = b.name === 'logo' ? 1 + 0.12 * Math.sin(clamp((lt - 0.15) / 0.5) * Math.PI) : 1;
        if (k > 0) o += logo(540, 560, 110, t, k * pop) + (lt > 0.8 || b.name === 'logo2' ? script(540, 900, 'Starring The Fricks', 64, '#fff', 'middle', -4) : '');
      }
      const FZ = { GARY: 0.75, LINDA: 0.7, KYLE: 0.8, DOUG: 0.42 }[b.name];
      if (FZ) o += nameCardV({ GARY: 'Gary Frick', LINDA: 'Linda Frick', KYLE: 'Kyle Frick', DOUG: 'Doug' }[b.name], lt - FZ, b.name === 'DOUG' ? 'and DOUG as' : '');
    }
    over.innerHTML = o;
  } else {
    hud.innerHTML = (fr.hud || '') + sign(t, 290, 16, 1) + subs(t) + TV;
  }
};
await document.fonts.ready;
measure();
window.ready = true;
