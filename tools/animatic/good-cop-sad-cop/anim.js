// "Good Cop, Sad Cop": window.renderFrame(t) draws the frame at t seconds.
// Storyboard stage: the paper puppets on FLAT SVG sets drawn here (owner: "no 3d
// renders yet"). A Blender plate can later replace a set function one for one;
// every prop and puppet is placed in the same 320 x 180 scene units.
import { drawCutout, restPose, fk, reach, skeletonFor, buildParts } from '../../../scripts/rig2d/cutout.mjs';
import * as CAST from './cast.js';

const S = await (await fetch('schedule.json')).json();
const ENDS = await fetch('ends.json').then((r) => (r.ok ? r.json() : null)).catch(() => null) || { end: S.end + 5 };
const P = Object.fromEntries(S.panels.map((p) => [p.n, p]));
const C = Object.fromEntries(S.cues.map((c) => [c.name, c.t]));
const V = new URLSearchParams(location.search).has('v');
const f = (n) => Math.round(n * 100) / 100;
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const ease = (x) => { x = clamp(x); return x * x * (3 - 2 * x); };
const lerp = (a, b, u) => a + (b - a) * u;
const rnd = (i) => { const x = Math.sin(i * 127.1 + 11.7) * 43758.5453; return x - Math.floor(x); };
const line = (sub, who) => S.lines.find((l) => l.sub.includes(sub) && (!who || l.who === who));

// ---- voice timing (lipsync.py): only the mouth follows the voice ----
const von = (l) => l.t + (l.on ?? 0), voff = (l) => l.t + (l.off ?? l.d);
const talking = (who, t) => S.lines.some((l) => l.who === who && t >= von(l) - 0.1 && t <= voff(l) + 0.15);
function mouthAt(who, t) {
  const l = S.lines.find((x) => x.who === who && t >= x.t && t < x.t + x.d);
  return l && l.vis ? l.vis[Math.floor((t - l.t) * 24)] || undefined : undefined;
}

// ---- a puppet. o: { x, root (pelvis y) | foot, h, face, rot, hands, to:{L,R} wrist targets, bend:{L,R} }
// Returns the figure in two halves so a table can sit between them: body, arms.
const ARMS = /^(upper|fore|hand)/, BODY = /^(?!upper|fore|hand)/;
function person(who, t, o = {}) {
  const look = { ...CAST[who], face: o.face || CAST[who].face, hands: { L: 'relaxed', R: 'relaxed', ...(o.hands || {}) }, ...(o.turn ? { turn: o.turn } : {}), ...(o.look || {}) };
  const m = mouthAt(who, t); if (m) look.mouth = m;
  const sk = skeletonFor(look), h = o.h || 26;
  let p = { ...restPose(o.x, o.foot || 0, h), rot: { upperL: -4, foreL: 10, upperR: 4, foreR: -10, ...(o.rot || {}) } };
  // breathing: the only idle motion, on the body, never on the brows or eyes
  if (o.root !== undefined) p.root = [o.x, o.root + Math.sin(t * 1.7 + who.length) * 0.18];
  if (o.len) p.len = o.len;
  if (o.behind) p.armsBehind = o.behind;
  for (const s of ['L', 'R']) if (o.to && o.to[s]) p = reach(sk, p, s, o.to[s], { bend: (o.bend && o.bend[s]) ?? (s === 'L' ? -1 : 1) });
  if (o.handRot) p.rot = { ...p.rot, ...o.handRot };
  // handAbs: the way the hand points on screen (0 down, 180 up), whatever the arm does
  for (const s of ['L', 'R']) if (o.handAbs && o.handAbs[s] !== undefined) p.rot = { ...p.rot, ['hand' + s]: o.handAbs[s] - fk(sk, p).world['fore' + s] };
  const id = who + (o.id || ''), wrap = (g) => `<g filter="url(#figshade)" data-who="${who}">${g}</g>`;
  return { J: fk(sk, p).joints, h, all: wrap(drawCutout({ id, look, pose: p })), body: wrap(drawCutout({ id: id + 'b', look, pose: p, only: BODY })), arms: wrap(drawCutout({ id: id + 'a', look, pose: p, only: ARMS })) };
}
// The same puppet in profile (the kit's side view, drawn facing right). dir -1 faces left.
// R is the near arm, L the far one; targets are given in scene units either way.
const SITTING = { thighR: -88, thighL: -85, shinR: 90, shinL: 80 };
function profile(who, t, o) {
  const look = { ...CAST[who], view: 'side', face: o.face || CAST[who].face, hands: { L: 'relaxed', R: 'relaxed', ...(o.hands || {}) } };
  const m = mouthAt(who, t); if (m) look.mouth = m;
  const sk = skeletonFor(look), h = o.h, dir = o.dir || 1, mx = (x) => (dir < 0 ? 2 * o.x - x : x);
  let p = { ...restPose(o.x, 0, h), root: [o.x, o.root + (o.stand ? 0 : Math.sin(t * 1.7 + who.length) * 0.18)], rot: { ...(o.stand ? {} : SITTING), ...(o.rot || {}) } };
  for (const s of ['L', 'R']) if (o.to && o.to[s]) p = reach(sk, p, s, [mx(o.to[s][0]), o.to[s][1]], { bend: (o.bend && o.bend[s]) ?? 1 });
  for (const s of ['L', 'R']) if (o.handAbs && o.handAbs[s] !== undefined) p.rot = { ...p.rot, ['hand' + s]: o.handAbs[s] - fk(sk, p).world['fore' + s] };
  const J = Object.fromEntries(Object.entries(fk(sk, p).joints).map(([k, v]) => [k, [mx(v[0]), v[1]]]));
  const g = drawCutout({ id: who + 'sd' + (o.id || ''), look, pose: p });
  return { J, h, all: `<g filter="url(#figshade)">${dir < 0 ? `<g transform="translate(${f(2 * o.x)} 0) scale(-1 1)">${g}</g>` : g}</g>` };
}
// Depth of field: whatever is not at the speaker's distance goes soft. The near layer
// (a listener's shoulder) is also dark: it is outside the lamp's pool.
const far = (svg, big) => `<g filter="url(#${big ? 'farB' : 'farA'})">${svg}</g>`;
const near = (svg) => `<g filter="url(#nearF)">${svg}</g>`;
// A thumb over the near edge of something shown to us (the photo, a box in profile). When we
// see the BACK of what someone holds, their fingers are on our side: use the 'grip' hand on top.
const thumb = (who, x, y, dx, dy, h) => `<path d="M${f(x)} ${f(y)}l${f(dx)} ${f(dy)}" stroke="${CAST[who].skin}" stroke-width="${f(h * 0.125)}" stroke-linecap="round"/>`;
const headOf = (r) => [r.J.headBase[0], r.J.headBase[1] - 0.47 * r.h];
const rect = (x, y, w, h, fill, x2 = '') => `<rect x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}" fill="${fill}" ${x2}/>`;
const path = (d, fill, x2 = '') => `<path d="${d}" fill="${fill}" ${x2}/>`;
const ell = (x, y, rx, ry, fill, x2 = '') => `<ellipse cx="${f(x)}" cy="${f(y)}" rx="${f(rx)}" ry="${f(ry)}" fill="${fill}" ${x2}/>`;
const G = (x, y, s, rot, body) => `<g transform="translate(${f(x)} ${f(y)}) rotate(${f(rot)}) scale(${f(s)})">${body}</g>`;

// ---- light: the scene goes dark, a warm pool stays (a radial hole in a blue-black sheet)
function light(x, y, r, dark = 0.8, warm = 0.2, sq = 0.85) {
  return `<defs><radialGradient id="pool" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="${f(r)}" gradientTransform="translate(${f(x)} ${f(y)}) scale(1 ${sq})"><stop offset="0" stop-color="#ffcf7a" stop-opacity="${warm}"/><stop offset=".42" stop-color="#c98a4a" stop-opacity="${warm * 0.5}"/><stop offset=".6" stop-color="#0a1026" stop-opacity="${dark * 0.35}"/><stop offset="1" stop-color="#060b1c" stop-opacity="${dark}"/></radialGradient></defs>`
    + rect(-400, -400, 1500, 1200, 'url(#pool)');
}

// ---- set: interrogation room 2. Wall, one-way mirror, clock, door (x 330 to 384).
const TY = 126;                 // the table's back edge
const RX = 96, DX = 224;        // Ray's side, Denise's side
const SIT = 140;                // seated pelvis (behind the table)
function clock(x, y, r, t) {
  const min = 130 + 50 * clamp((t - P[3].start) / (P[9].start - P[3].start)), m = min * 6, s = Math.floor(t) * 6;   // 2:10 to 3:00, a fifty-minute hour
  const hand = (a, l, w, c) => `<line x1="${x}" y1="${y}" x2="${f(x + Math.sin(a * Math.PI / 180) * l)}" y2="${f(y - Math.cos(a * Math.PI / 180) * l)}" stroke="${c}" stroke-width="${w}" stroke-linecap="round"/>`;
  let ticks = ''; for (let i = 0; i < 12; i++) { const a = i * Math.PI / 6; ticks += `<line x1="${f(x + Math.sin(a) * r * 0.78)}" y1="${f(y - Math.cos(a) * r * 0.78)}" x2="${f(x + Math.sin(a) * r * 0.9)}" y2="${f(y - Math.cos(a) * r * 0.9)}" stroke="#2a2f36" stroke-width="${r * 0.07}"/>`; }
  return ell(x, y, r * 1.14, r * 1.14, '#1a222c') + ell(x, y, r, r, '#e8e4d4') + ticks + hand(min / 2, r * 0.5, r * 0.12, '#22272e') + hand(m, r * 0.74, r * 0.08, '#22272e') + hand(s, r * 0.8, r * 0.04, '#b8303a') + ell(x, y, r * 0.08, r * 0.08, '#22272e');
}
function room(t, o = {}) {
  let s = rect(-300, -260, 1000, 420, 'url(#wall)');
  // painted cinder blocks: joints only, two tones apart
  for (let y = -132; y < 120; y += 14) { s += `<line x1="-300" x2="700" y1="${y}" y2="${y}" stroke="#1f2e40" stroke-width=".5" opacity=".7"/>`; const off = (y / 14) % 2 ? 0 : 15; for (let x = -290 + off; x < 700; x += 30) s += `<line x1="${x}" x2="${x}" y1="${y}" y2="${y + 14}" stroke="#1f2e40" stroke-width=".5" opacity=".6"/>`; }
  s += rect(-300, 92, 1000, 70, '#22303f') + rect(-300, 91, 1000, 1.6, '#51677a') + rect(-300, 160, 1000, 300, '#161d27');
  // the one-way mirror (on one wall only)
  if (o.mirror !== false) s += rect(121, 14, 78, 48, '#121a24') + rect(124, 17, 72, 42, 'url(#glass)') + path('M130 59 L150 17 H160 L140 59Z M166 59 L186 17 H190 L170 59Z', '#8fb0cc', 'opacity=".12"');
  if (o.clock !== false) s += clock(262, 30, 9, t);
  // the door
  const dx = 330, open = o.door || 0;
  s += rect(dx - 4, 12, 62, 150, '#141c26');
  if (open > 0) {
    s += rect(dx, 16, 54, 146, '#e9cf97') + rect(dx, 16, 54, 30, '#d8bb82') + rect(dx + 6, 100, 42, 62, '#b99b68');
    s += path(`M${dx} 16 L${f(dx - 26 * open)} 10 L${f(dx - 26 * open)} 172 L${dx} 162Z`, '#33475a');
  } else {
    s += rect(dx, 16, 54, 146, '#3b5166') + rect(dx + 14, 28, 26, 30, '#0f1822') + rect(dx + 14, 28, 26, 30, '#e9cf97', 'opacity=".28"') + ell(dx + 47, 94, 2.4, 2.4, '#c8ced4') + `<text x="${dx + 27}" y="70" text-anchor="middle" font-family="Special Elite" font-size="6" fill="#9db2c4">ROOM 2</text>`;
  }
  return s;
}
const chair = (x) => rect(x - 17, 84, 34, 50, '#1a232d', 'rx="3"') + rect(x - 14, 88, 28, 40, '#263340', 'rx="2"');
function table(a = 52, b = 268) {
  return path(`M${a} ${TY} H${b} L${b + 16} ${TY + 13} H${a - 16}Z`, '#7d8d99') + path(`M${a} ${TY} H${b} L${b + 1.5} ${TY + 1.2} H${a - 1.5}Z`, '#a4b3bd') + rect(a - 16, TY + 13, b - a + 32, 4, '#56646f') + rect(a - 12, TY + 17, b - a + 24, 260, 'url(#metal)');
}
// the desk lamp: base on the table, gooseneck, a shade that turns. dir -1 aims at Ray, +1 at Denise.
function lamp(dir, t) {
  const bx = 160, by = TY + 6, hx = bx - dir * 7, hy = by - 40;
  const a = -dir * 46;
  const cone = G(hx, hy, 1, a, path('M-6 5 L-34 92 H34 L6 5Z', 'url(#beam)'));
  return cone + ell(bx, by, 11, 3.2, '#1b1f25') + ell(bx, by - 1, 11, 3.2, '#2f3640')
    + `<path d="M${bx} ${by - 2} C${f(bx + dir * 9)} ${by - 18} ${f(bx + dir * 6)} ${f(hy - 6)} ${f(hx)} ${f(hy - 3)}" fill="none" stroke="#2f3640" stroke-width="2" stroke-linecap="round"/>`
    + G(hx, hy, 1, a, path('M-3 -6 Q0 -8 3 -6 L9 5 H-9Z', '#4d7a5e') + path('M0 -7.2 Q2 -7.4 3 -6 L9 5 H3Z', '#3a6049') + ell(0, 5, 9, 1.9, '#fff1c4'));
}

// ---- props ----
function dadPhoto(x, y, s, rot) {
  // the "suspect": Ray's own dad, same moustache, at a barbecue
  const look = { ...CAST.RAY, hair: '#d9d6d0', moustacheColor: '#e6e3dc', stubble: false, eyebags: false, face: 'smile', top: 'tee', topColor: '#b5533c', coat: '', tieLoose: false, skin: '#d9a283' };
  const d = drawCutout({ id: 'dad', look, pose: { ...restPose(0, 0, 9), root: [0, 24], rot: { upperL: -4, upperR: 4 } } });
  return G(x, y, s, rot, rect(-14, -17, 28, 36, '#f2eee2', 'rx=".6"') + rect(-12, -15, 24, 26, '#8fc0dc') + rect(-12, 3, 24, 8, '#7ea35a')
    + `<svg x="-12" y="-15" width="24" height="26" viewBox="-12 -15 24 26">${path('M4 1 h9 l-2 6 h-5z', '#33363b')}${path('M6 -3 q2 -3 0 -6 q3 2 2 6z', '#dfe5ea', 'opacity=".7"')}${d}</svg>`
    + `<text x="0" y="16.6" text-anchor="middle" font-family="Special Elite" font-size="3.6" fill="#40434a">Dad, 1994</text>`);
}
const tissueBox = (x, y, s) => G(x, y, s, 0, path('M-4 -7 Q-6 -12 -1 -11 Q1 -15 4 -11 Q7 -11 4 -7Z', '#f6f6f2') + path('M0 -7 Q0 -11 1 -12.6 Q4 -11 4 -7Z', '#d9dde0') + rect(-9, -7, 18, 9, '#7fb0c9', 'rx=".8"') + rect(-9, -1.5, 18, 3.5, '#5e90aa', 'rx=".8"') + ell(0, -7, 5, 1.1, '#3e6980'));
const mug = (x, y, s) => G(x, y, s, 0, path('M4 -5 q4.5 0 4.5 3.4 q0 3.4 -4.5 3.4', 'none', 'stroke="#d8d4c8" stroke-width="1.5"') + path('M-5 -7 h10 v10 q0 2 -2 2 h-6 q-2 0 -2 -2z', '#efebdf') + path('M1.5 -7 h3.5 v10 q0 2 -2 2 h-1.5z', '#cbc6b8') + ell(0, -7, 5, 1.3, '#3b2416'));
function steam(x, y, t) { return [0, 1].map((k) => `<path d="M${x - 1.5 + k * 3} ${y} q${f(-2 + Math.sin(t * 2 + k))} -4 0 -7 q${f(2 + Math.sin(t * 1.6 + k))} -3 0 -6" fill="none" stroke="#dfe8f0" stroke-width=".7" opacity=".35"/>`).join(''); }
function page(x, y, s, rot, lines, text = '') {
  let b = rect(-12, -16, 24, 32, '#f4efdf', 'rx=".5"') + rect(-12, -16, 24, 4, '#e4dcc4');
  for (let i = 0; i < Math.min(lines, 9); i++) b += `<path d="M-9.5 ${f(-9 + i * 2.7)} q2 -1 4 0 t4 0 t4 0 t${i % 3 === 2 ? 2 : 5} 0" fill="none" stroke="#2d3f7a" stroke-width=".55"/>`;
  return G(x, y, s, rot, b + (text ? `<text x="0" y="-13" text-anchor="middle" font-family="Special Elite" font-size="2.6" fill="#333">${text}</text>` : ''));
}
const pen = (x, y, s, rot) => G(x, y, s, rot, path('M0 0 L-1 -3 V-14 H1 V-3Z', '#1f2b52') + path('M0 0 L-1 -3 H1Z', '#d8c9a0'));

// ---- set: the alley ----
function alley(t) {
  let s = rect(-300, -260, 1000, 380, 'url(#sky)');
  // the street beyond: a lit city, soft
  s += `<g filter="url(#soft)">` + rect(96, 10, 26, 100, '#1a2748') + rect(124, 34, 34, 80, '#22325a') + rect(160, 0, 28, 110, '#182443') + rect(190, 26, 34, 90, '#22325a');
  for (let i = 0; i < 46; i++) s += rect(98 + (i * 17) % 122, 14 + (i * 29) % 78, 2.2, 3, rnd(i) > 0.45 ? '#f0c878' : '#6d86b8', `opacity="${f(0.35 + rnd(i + 9) * 0.5)}"`);
  s += '</g>';
  // the police car across the mouth of the alley, light bar alternating
  const beat = Math.floor(t * 3.2) % 2, red = beat ? 1 : 0.15, blu = beat ? 0.15 : 1;
  s += rect(-300, 112, 1000, 200, '#1b2434') + path('M112 116 V104 Q112 100 117 99 L128 97 L135 87 Q136 85 140 85 H172 Q176 85 178 87 L188 97 L204 100 Q208 101 208 105 V116Z', '#e4e8ec') + path('M112 116 V107 H208 V116Z', '#1f2a40') + path('M132 97 L138 88 H154 V97Z M157 88 H172 Q174 88 175 89 L182 97 H157Z', '#16202e') + ell(130, 116, 7.4, 7.4, '#0d1118') + ell(130, 116, 3.4, 3.4, '#8a939c') + ell(190, 116, 7.4, 7.4, '#0d1118') + ell(190, 116, 3.4, 3.4, '#8a939c');
  s += `<text x="160" y="113.4" text-anchor="middle" font-family="Anton" font-size="6.6" letter-spacing="1" fill="#e4e8ec">POLICE</text>`;
  s += rect(146, 81, 10, 4, '#ff3040', `opacity="${red}" rx="1"`) + rect(157, 81, 10, 4, '#3a7bff', `opacity="${blu}" rx="1"`);
  s += ell(150, 82, 46, 30, '#ff3040', `opacity="${f(red * 0.24)}" filter="url(#soft)"`) + ell(163, 82, 46, 30, '#3a7bff', `opacity="${f(blu * 0.28)}" filter="url(#soft)"`);
  // the two brick walls, stepping toward us
  const wall = (x0, x1, y0, y1, c, m) => { const [lo, hi] = x0 < x1 ? [x0, x1] : [x1, x0]; let w = path(`M${x0} -260 H${x1} V${y1} L${x0} ${y0}Z`, c); for (let y = -120; y < Math.min(y0, y1) - 4; y += 7) for (let x = lo + 3 + ((y / 7) % 2 ? 6 : 0); x < hi - 10; x += 14) if (rnd(x * 3 + y) > 0.72) w += rect(x, y, 11, 4.4, m, 'rx=".4"'); return w; };
  s += wall(-300, 96, 220, 122, '#2b2532', '#3a313d') + wall(620, 224, 220, 122, '#251f2b', '#332a36');
  s += rect(96, -260, 2, 382, '#141019') + rect(222, -260, 2, 382, '#141019');
  // a door lamp on the left wall: the warm light
  s += rect(56, 18, 20, 3, '#15161c') + path('M58 21 h16 l4 7 h-24z', '#20232c') + ell(66, 28.6, 11, 1.8, '#ffe7ae') + path('M55 29 L4 210 H132 L77 29Z', 'url(#beam)', 'opacity=".55"');
  s += rect(50, 60, 32, 76, '#1b1a24') + rect(53, 63, 26, 70, '#3a4a52') + ell(74, 100, 1.4, 1.4, '#cfd5da');
  // dumpster and fire escape on the right
  s += path('M238 92 H304 V136 L300 142 H242 L238 136Z', '#2f5147') + path('M234 86 H308 V93 H234Z', '#21403a') + rect(244, 100, 54, 3, '#274840') + rect(244, 112, 54, 3, '#274840');
  s += `<g stroke="#12101a" stroke-width="1.6" fill="none"><path d="M236 40 H300 M236 24 H300 M236 24 V40 M252 24 V40 M268 24 V40 M284 24 V40 M300 24 V40 M246 40 L276 82 M256 40 L286 82"/></g>`;
  // wet ground: a flat plane with the lights smeared in it
  s += path('M-300 210 L96 122 H224 L620 210 V500 H-300Z', '#1a2030') + ell(150, 140, 26, 6, '#ff3040', `opacity="${f(red * 0.3)}" filter="url(#soft)"`) + ell(178, 146, 30, 6, '#3a7bff', `opacity="${f(blu * 0.35)}" filter="url(#soft)"`) + ell(64, 158, 54, 12, '#ffcf7a', 'opacity=".22" filter="url(#soft)"');
  // chalk outline and an evidence marker
  // (one stroke drawn fat in chalk, then thinner in wet ground: the outline of the union)
  const body = 'M-46 0 h.1 M-34 0 H4 M-30 -3 L-18 -24 L-2 -30 M-30 4 L-24 26 L-40 38 M4 -4 L30 -14 L50 -8 M4 5 L26 18 L46 32', st = (w, c) => `<path d="${body}" fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/><circle cx="-48" cy="0" r="${w * 0.62}" fill="${c}"/><path d="M-32 0 H2" stroke="${c}" stroke-width="${w * 1.45}" stroke-linecap="round"/>`;
  s += `<g transform="translate(161 146) scale(.82 .42)">${st(13, '#f1f1ea')}${st(9.4, '#1b2232')}</g>`;
  s += path('M116 168 l4 -10 h5 l4 10z', '#f2c230') + `<text x="122.6" y="166.4" text-anchor="middle" font-family="Anton" font-size="6" fill="#1a1a1a">4</text>`;
  return s;
}
function tape() {   // crime tape across the alley mouth, sagging, behind the cast
  let s = path('M97 118 Q160 129 223 116 V121 Q160 134 97 123Z', '#f0c52c');
  for (let i = 0; i < 4; i++) s += rect(104 + i * 31, 121 + [0, 2.4, 2.6, 0.4][i], 17, 1.6, '#2a2410');
  return s;
}
function rain(t, n = 120, a = 0.4) {
  let d = '';
  for (let i = 0; i < n; i++) { const sp = 260 + rnd(i) * 160, y = ((rnd(i + 50) * 260 + t * sp) % 260) - 40, x = rnd(i + 99) * 420 - 50 - y * 0.12, l = 7 + rnd(i + 3) * 8; d += `M${f(x)} ${f(y)} l${f(-l * 0.12)} ${f(l)}`; }
  return `<path d="${d}" stroke="#c6d6ee" stroke-width=".5" opacity="${a}"/>`;
}

// ---- set: behind the glass ----
function obsRoom() {
  let s = rect(-300, -260, 1000, 800, '#111a27') + rect(-300, -260, 1000, 392, '#182436') + rect(-300, 96, 1000, 2, '#263850');
  s += rect(18, 24, 66, 46, '#2a3548', 'rx="1"');   // a cork board of old cases
  for (const [x, y, c, r] of [[24, 30, '#c9c2ae', -3], [46, 28, '#b7c2c9', 2], [62, 34, '#c9c2ae', 4], [28, 50, '#b7c2c9', 3], [52, 50, '#c9b2a2', -4]]) s += rect(x, y, 13, 15, c, `transform="rotate(${r} ${x} ${y})" opacity=".55"`);
  s += path('M30 38 L54 34 L68 42 L36 58 L58 58', 'none', 'stroke="#b8303a" stroke-width=".7" opacity=".8"');
  s += rect(252, 30, 40, 150, '#1f2c3f') + rect(256, 36, 32, 12, '#0f1826') + [0, 1, 2, 3].map((i) => ell(261 + i * 7.4, 42, 1.2, 1.2, ['#5fd38a', '#e0b84a', '#5fd38a', '#b8303a'][i])).join('') + rect(256, 54, 32, 30, '#0f1826') + [0, 1, 2, 3, 4].map((i) => `<line x1="259" x2="285" y1="${59 + i * 5}" y2="${59 + i * 5}" stroke="#2f4460"/>`).join('');
  return s;
}

// ---- panels. Each returns { cam:[scale, cx, cy], v:[scale, cx, cy] for 9:16, svg, fx }
const wide = [1, 160, 90];
// ---- the interview: the two of them face EACH OTHER, never the camera side by side.
// Ray always looks screen right, Denise screen left (the camera stays on one side).
// sideShot: both in profile across the table. over: one of them three-quarter on, over the
// other one's dark, soft shoulder. Same options as before (r / d); null leaves one out.
const SR = V ? 112 : 92, SD = V ? 208 : 228, SY = 118, SROOT = 133, FLOOR = 180.5, SH = 25;
const STAND = FLOOR - 3.55 * SH;
function sideChair(x, dir) { return `<g transform="translate(${x} 0) scale(${dir} 1)">` + rect(-19, 92, 4, 50, '#1d2732', 'rx="1.6"') + rect(-18, 140.5, 33, 4, '#2b3846', 'rx="1.4"') + rect(-17, 144, 2.6, 37, '#1d2732') + rect(10, 144, 2.6, 37, '#1d2732') + '</g>'; }
function sideLamp(dir, t, x = 160) { return `<g transform="translate(${x} ${SY + 2}) scale(.8) translate(-160 ${-(TY + 6)})">${lamp(dir, t)}</g>`; }
function sideShot(t, r, d, o = {}) {
  const pr = r && profile('RAY', t, { x: SR, root: r.stand ? STAND : SROOT, h: SH, ...r });
  const pd = d && profile('DENISE', t, { x: SD, root: d.stand ? STAND : SROOT, h: SH * 0.97, dir: -1, ...d });
  const a = SR + 20, b = SD - 20;
  let s = far(room(t, o)) + ell(160, 181, 92, 5, '#05070d', 'opacity=".45" filter="url(#soft)"');
  s += rect(a + 9, SY + 5, 4, 57, '#2a3440') + rect(b - 13, SY + 5, 4, 57, '#2a3440') + path(`M${a + 3} ${SY} H${b - 3} L${b} ${SY + 3.4} H${a}Z`, '#93a3af') + rect(a, SY + 3.4, b - a, 3.4, '#56646f');
  s += (r ? sideChair(SR, 1) : '') + (o.empty || d ? sideChair(SD, -1) : '');
  const dir = o.lamp ?? 1;
  s += (o.props || '') + sideLamp(dir, t, o.lampX) + (pr ? pr.all : '') + (pd ? pd.all : '') + (o.top ? o.top(pr, pd) : '');
  s += o.light || light(160 + dir * 44, 88, 190, 0.74, 0.18);
  // something close to the camera on each side, far out of focus
  s += near(path('M-60 142 H22 V260 H-60Z', '#3a4756') + path('M-60 133 H12 L14 142 H-60Z', '#8d7f5f') + path('M-60 127 H7 L8 133 H-60Z', '#a3977a') + path('M306 96 q2 -6 8 -6 h50 v170 h-58z', '#33404f'));
  return { svg: s, pr, pd };
}
const sideRest = (x, dir) => ({ to: { R: [x + dir * (V ? 25 : 33), SY - 1], L: [x + dir * (V ? 28 : 36), SY - 2] }, handAbs: { R: -84, L: -80 } });
const sRay = sideRest(SR, 1), sDen = sideRest(SD, -1);
const sideCam = [1.22, 160, 92], sideV = [0.74, 160, 96];
function ots(t, who, me, o = {}) {
  const isR = who === 'RAY', x = isR ? RX : DX, dir = isR ? 1 : -1;
  const pm = person(who, t, { x, root: SIT, h: isR ? 26 : 25, turn: 0.85 * dir, ...me });
  const bg = isR ? `<g transform="translate(-205 0)">${room(t, { mirror: false, clock: false, ...o })}</g>` : `<g transform="translate(-6 20)">${room(t, { mirror: false, ...o })}</g>`;
  let s = far(bg, true) + (me.stand ? '' : chair(pm.J.pelvis[0])) + pm.body + table(-60, 380) + (o.props || '') + pm.arms + (o.top ? o.top(pm) : '');
  const ld = o.lamp ?? 1; s += lamp(ld, t);
  s += o.light || light(x + dir * 8, 84, 170, ld * dir < 0 ? 0.62 : 0.76, ld * dir < 0 ? 0.3 : 0.16);
  // the listener's back, near the camera
  const L = o.listener || {}, other = isR ? 'DENISE' : 'RAY', h = 44, lx = x + dir * (V ? 64 : 92) + (L.dx || 0);
  if (o.shoulder !== false) s += near(person(other, 0, { id: 'bk', x: lx, root: (L.y ?? 88) + 2.39 * h, h, look: { view: 'back' }, rot: { head: L.head || 0 } }).all);
  return { svg: s, pm };
}
const oRay = (u = 0) => ({ cam: [lerp(1.75, 2.7, u), lerp(RX + 28, RX + 8, u), lerp(84, 76, u)], v: [lerp(1.12, 1.6, u), lerp(RX + 16, RX + 4, u), lerp(88, 80, u)] });
const oDen = (u = 0) => ({ cam: [lerp(1.75, 2.7, u), lerp(DX - 28, DX - 8, u), lerp(84, 76, u)], v: [lerp(1.12, 1.6, u), lerp(DX - 16, DX - 4, u), lerp(88, 80, u)] });
const flatPhoto = (x, y) => dadPhoto(x, y, 0.42, 0).replace('scale(0.42)', 'scale(0.62 0.24)');
const onTable = (x, w = 8, y = TY + 4) => ({ L: [x + w, y], R: [x - w, y] });
const FLAT = { handL: 60, handR: -60 };
const rayRest = { to: onTable(RX, 9), hands: { L: 'relaxed', R: 'relaxed' } };
const denRest = { to: onTable(DX, 6), hands: { L: 'relaxed', R: 'relaxed' } };

const PANELS = {
  1: (t) => {
    const a = line("Wallet's").t, close = t >= C.sad1 && t < C.beat, last = t >= C.beat;
    const down = t > C.look - 0.2;
    const ok = person('OKAFOR', t, { x: 222, foot: 158, h: 16.5, face: last ? 'deadpan' : 'neutral', turn: last ? -0.85 : 0, hands: { L: 'grip', R: 'relaxed' }, to: { L: [235, 110] }, handAbs: { L: 112 }, rot: { head: last ? -3 : (t < a + 2 ? 8 : 0) } });
    const ray = person('RAY', t, { x: 100, foot: 160, h: 17, face: 'sad', rot: { head: down ? -8 : 0, upperL: -4, foreL: 8, upperR: 4, foreR: -8 } });
    const pad = G(231, 107, 0.7, -8, rect(-5, -7, 10, 13, '#c9b48a', 'rx=".8"') + rect(-5, -7, 10, 1.6, '#e9e2cf'));
    const svg = (close || last ? far(alley(t) + tape(), true) : alley(t) + tape()) + ell(100, 160.5, 17, 3, '#05070d', 'opacity=".5"') + ell(222, 158.5, 17, 3, '#05070d', 'opacity=".5"') + ray.all + ok.body + pad + ok.arms;
    const push = ease((t - C.sad1) / 3);
    if (close) return { cam: [lerp(2.7, 3.1, push), 100, 68], v: [lerp(1.7, 1.9, push), 100, 76], svg: svg + light(92, 64, 150, 0.7, 0.16), fx: rain(t, 90, 0.35) };
    if (last) return { cam: [2.7, 222, 68], v: [1.7, 222, 76], svg: svg + light(222, 70, 150, 0.6, 0.06), fx: rain(t, 90, 0.35) };
    const z = lerp(1.02, 1.1, clamp(t / 6));
    return { cam: [z, 160, 92], v: [0.66, 160, 84], svg: svg + light(140, 100, 260, 0.55, 0.06), fx: rain(t) };
  },
  2: (t) => title(t),
  3: (t) => {
    const q = line('You recognize'), dad = line("That's my dad"), ins = t >= C.slap + 0.1 && t < q.t + 0.65;
    if (ins) return { cam: [1.1, 160, 90], v: [0.62, 160, 90], svg: insertPhoto(t) };
    if (t < C.slap + 0.1) {   // side on: he winds up over her and slaps it down
      const k = ease((t - C.slap + 0.22) / 0.2), lean = lerp(6, 36, k), px = SR + 58;
      const r = { stand: true, x: SR + 6, face: 'frown', rot: { root: lean, thighR: -lean - 4, thighL: -lean + 16, shinR: 4, shinL: 4, head: -lean * 0.5 }, bend: { R: 1, L: 1 },
        to: { R: [lerp(SR + 42, px, k), lerp(28, SY - 11, k)], L: [SR + 30, SY - 11] }, handAbs: { R: lerp(-150, -20, k), L: -10 }, hands: { R: k > 0.5 ? 'flat' : 'relaxed', L: 'relaxed' } };
      const ph = (pr) => (k > 0.9 ? '' : dadPhoto(pr.J.wrR[0] + 5, pr.J.wrR[1] - 13, 0.55, 14) + thumb('RAY', pr.J.wrR[0] + 1, pr.J.wrR[1] - 4, 3.4, -4, SH));
      const s = sideShot(t, r, { ...sDen, face: k > 0.5 ? 'surprised' : 'deadpan', rot: { head: -8 } }, { props: k > 0.9 ? flatPhoto(px, SY + 1.6) : '', top: ph });
      return { cam: [1.12, 160, 84], v: [0.7, 160, 88], svg: s.svg };
    }
    if (t > C.beat3 - 0.05 && t < dad.t - 0.35) return { ...oDen(0.1), svg: ots(t, 'DENISE', { ...denRest, face: 'neutral', rot: { head: 5 } }, { props: flatPhoto(DX - 26, TY + 6), listener: { y: 74 } }).svg };
    const cu = t >= dad.t - 0.35, u = cu ? clamp((t - dad.t) / 4) : 0;
    const s = ots(t, 'RAY', { stand: true, root: 126, face: cu ? 'sad' : 'frown', rot: { head: cu ? 5 : 0 }, to: { L: [RX + 17, TY + 3], R: [RX - 17, TY + 3] } }, { props: flatPhoto(RX + 34, TY + 6) });
    return { cam: [lerp(1.8, 2.5, u), lerp(RX + 28, RX + 10, u), lerp(72, 62, u)], v: [lerp(1.15, 1.5, u), lerp(RX + 16, RX + 5, u), 74], svg: s.svg };
  },
  4: (t) => {
    const k = ease((t - C.sit) / 0.8), dog = t >= C.dog, al = line('Alone.', 'RAY').t - 0.1;
    if (dog) return { ...oDen(0.35), svg: ots(t, 'DENISE', { ...denRest, face: 'surprised', rot: { head: 5 } }, { props: flatPhoto(DX - 26, TY + 6), listener: { head: 6 } }).svg };
    if (t >= al) { const u = clamp((t - C.sad3 + 0.6) / 9); return { ...oRay(u), svg: ots(t, 'RAY', { ...rayRest, face: 'sad', rot: { head: t > line('Then the dog').t ? 8 : 0 } }, { props: flatPhoto(RX + 34, TY + 6) }).svg }; }
    const lean = lerp(24, 0, k);
    const r = { stand: k < 0.5, x: lerp(SR + 4, SR, k), root: lerp(STAND, SROOT, k), face: k > 0.3 ? 'sad' : 'frown', rot: { root: lean, thighR: lerp(-28, -88, k), thighL: lerp(-10, -85, k), shinR: lerp(4, 90, k), shinL: lerp(4, 80, k), head: -lean * 0.4 },
      to: { R: [SR + 33, lerp(SY - 11, SY - 1, k)], L: [SR + 38, lerp(SY - 11, SY - 2, k)] }, handAbs: { R: lerp(-20, -84, k), L: lerp(-20, -80, k) } };
    const s = sideShot(t, r, { ...sDen, face: 'neutral', rot: { head: lerp(-9, 0, k) } }, { props: flatPhoto(184, SY + 1.6) });
    return { cam: [1.14, 160, 88], v: [0.72, 160, 90], svg: s.svg };
  },
  5: (t) => {
    const sip = clamp((t - C.sip + 0.15) / 0.3) * (1 - ease((t - C.sip - 0.45) / 0.3)), h = 27;
    const rk = person('ROOKIE', t, { x: V ? 120 : 112, root: 150, h, face: talking('ROOKIE', t) || t < C.sip ? 'surprised' : 'neutral', rot: { head: 5, upperL: -4, foreL: 8 }, turn: talking('ROOKIE', t) || t > C.sip ? 0.85 : 0 });
    const ok = person('OKAFOR', t, { x: V ? 193 : 200, root: 148, h, face: 'deadpan', hands: { R: 'relaxed', L: 'hold' }, rot: { upperL: -16, foreL: lerp(118, 170, sip), handL: lerp(20, -24, sip) }, len: { upperL: 0.8, foreL: 0.85 } });
    // the mug rides the hand: a hand's length on from the wrist, along the forearm
    const w = ok.J.wrL, e = ok.J.elL, L = Math.hypot(w[0] - e[0], w[1] - e[1]), mx = w[0] + (w[0] - e[0]) / L * 7 - 4, my = w[1] + (w[1] - e[1]) / L * 7 + 2;
    let s = far(obsRoom()) + rk.all + ok.all + mug(mx, my, 1.15) + (sip < 0.1 ? steam(mx, my - 9, t) : '');
    // the glass between us and them: the room they watch, faint and reversed
    const g = sideShot(t, { ...sRay, id: 'g', face: 'sad' }, { ...sDen, id: 'g' });
    s += light(160, 60, 190, 0.7, 0.05);
    s += `<g opacity=".13" transform="translate(236 26) scale(-.8 .8)">${g.svg}</g>` + path('M40 260 L130 -60 H156 L66 260Z M230 260 L300 -20 H308 L238 260Z', '#cfe3f5', 'opacity=".07"');
    return { cam: [1.18, 158, 84], v: [0.82, 157, 84], svg: s };
  },
  6: (t) => {
    const c1 = line('Okay. I did it'), up = ease((t - c1.t - 1.9) / 0.35), w = line('With a wrench'), m = line('I killed a marriage'), si = line('With silence');
    const swing = t >= w.t - 0.1 && t < C.beat6b;
    const r = { ...rayRest, face: 'sad', rot: { head: t > si.t ? 8 : 3 } };
    if (t < m.t - 0.15) {   // over Ray's shoulder: she rises into frame, hands up
      const d = { stand: up > 0.5, root: lerp(SIT, 124, up), face: up > 0.4 ? 'shout' : 'frown', hands: up > 0.4 ? { L: 'palm', R: 'palm' } : {}, to: up > 0.4 ? { L: [DX + 23, 78], R: [DX - 23, 78] } : onTable(DX, 6), bend: up > 0.4 ? { L: 1, R: -1 } : {}, handAbs: up > 0.4 ? { L: -170, R: 170 } : {} };
      const s = ots(t, 'DENISE', d);
      return { cam: [lerp(1.75, 2.05, up), DX - 22, lerp(84, 70, up)], v: [lerp(1.12, 1.25, up), DX - 10, lerp(88, 74, up)], svg: s.svg };
    }
    if (t < w.t - 0.1) return { ...oRay(0.35), svg: ots(t, 'RAY', r, { listener: { y: 78 } }).svg };
    if (t < C.beat6b + 0.1) {
      const hit = ease((t - w.t - 0.2) / 0.14);
      const s = sideShot(t, { ...sRay, face: 'sad', rot: { head: -6 } }, { stand: true, x: SD - 2, face: 'shout', rot: { root: lerp(-4, 8, hit), thighR: -8, thighL: 10 }, hands: { R: 'fist', L: 'fist' }, bend: { R: 1, L: 1 }, to: { R: [SD - lerp(8, 44, hit), lerp(12, 66, hit)], L: [SD - lerp(14, 46, hit), lerp(16, 62, hit)] } });
      return { cam: [1.14, 160, 86], v: [0.72, 160, 88], svg: s.svg };
    }
    const u = clamp((t - si.t) / 3); return { ...oRay(lerp(0.5, 1.15, u)), svg: ots(t, 'RAY', r).svg };
  },
  7: (t) => {
    const c = line("That's what Carol"), rf = { face: t >= c.t - 0.3 ? 'hopeful' : 'sad', rot: { head: t > c.t ? 6 : 0 } }, df = { face: t > c.t + 0.8 ? 'deadpan' : 'frown' };
    if (V) return t < C.beat7 + 0.2 ? { ...oDen(0), svg: ots(t, 'DENISE', { ...denRest, ...df }).svg } : { ...oRay(0), svg: ots(t, 'RAY', { ...rayRest, ...rf }).svg };
    return { cam: sideCam, v: sideV, svg: sideShot(t, { ...sRay, ...rf }, { ...sDen, ...df }).svg };
  },
  8: (t) => {
    const ask = line('And you never');
    if (t < C.slide) {   // insert: the confession being written
      const n = clamp((t - C.write) / 2.5) * 9, y = -9 + Math.floor(n) * 2.7, x = -9 + (n % 1) * 17;
      let s = rect(-300, -260, 1000, 800, '#6b7b87') + rect(-300, 40, 1000, 1, '#7d8d99') + page(166, 96, 4.2, 4, 0) + page(160, 92, 4.2, -3, n, 'STATEMENT');
      const a = -3 * Math.PI / 180, wx = 160 + (x * Math.cos(a) - y * Math.sin(a)) * 4.2, wy = 92 + (x * Math.sin(a) + y * Math.cos(a)) * 4.2;
      s += pen(wx, wy, 3, 28) + denHand(wx, wy);
      return { cam: [1, 160, 90], v: [0.75, 160, 92], svg: s + light(150, 70, 230, 0.75, 0.22) };
    }
    if (t < C.read) {
      const k = ease((t - C.slide) / 0.6), px = lerp(188, 142, k);
      const s = sideShot(t, { ...sRay, face: 'sad', rot: { head: 6 } }, { ...sDen, face: 'neutral', to: { R: [px + 12, SY - 1], L: sDen.to.L } }, { props: page(px, SY + 1.4, 1, 0, 9).replace('scale(1)', 'scale(.8 .1)') + page(px + 2, SY + 0.6, 1, 0, 9).replace('scale(1)', 'scale(.8 .1)') });
      return { cam: sideCam, v: sideV, svg: s.svg };
    }
    if (t > ask.t + 2.45) return { ...oDen(0.3), svg: ots(t, 'DENISE', { ...denRest, face: 'surprised' }).svg };
    // he reads it: a hand down each side, fingers behind the pages, thumbs over the front
    const u = clamp((t - C.read) / 5), py = 107, hw = 11.4;
    const me = { face: t > C.beat8 ? 'cry' : 'sad', rot: { head: t > C.beat8 ? 0 : 6 }, hands: { L: 'grip', R: 'grip' }, to: { L: [RX + hw + 7.5, py + 7], R: [RX - hw - 7.5, py + 7] }, handAbs: { L: 118, R: -118 }, len: { upperL: 0.72, upperR: 0.72, foreL: 0.72, foreR: 0.72 } };
    const pages = G(RX, py, 0.86, 1, rect(-12.6, -16, 25, 32, '#cfc7b0', 'transform="rotate(3)"') + rect(-12.5, -16, 25, 32, '#e2dac4', 'transform="rotate(-1.5)"') + rect(-12.5, -16, 25, 32, '#f4efdf'));
    const s = ots(t, 'RAY', me, { props: pages });
    return { cam: [lerp(1.75, 2.4, u), lerp(RX + 26, RX + 8, u), lerp(92, 90, u)], v: [lerp(1.12, 1.45, u), RX + 10, 92], svg: s.svg };
  },
  9: (t) => {
    const turn = ease((t - C.lamp - 0.35) / 0.6), dir = lerp(1, -1, turn), how = line('How are you doing'), end = line("And that's our time");
    const sob = t >= C.sob && t < end.t + 0.6, sh = sob ? Math.sin(t * 13) * 0.6 : 0;
    const reachL = clamp((t - C.lamp) / 0.3) * (1 - ease((t - C.lamp - 1.05) / 0.35));
    const look = t > C.clock - 0.1;
    if (t >= C.sob && t < C.clock - 0.1) {
      const r = { face: 'cry', turn: 0.4, root: SIT + 2 + sh, rot: { head: 5 + sh * 2, upperL: -20, foreL: 176, upperR: 20, foreR: -176, handL: 10, handR: -10 }, len: { upperL: 0.62, upperR: 0.62, foreL: 0.92, foreR: 0.92 } };
      return { ...oRay(lerp(0.35, 0.8, clamp((t - C.sob) / 4))), svg: ots(t, 'RAY', r, { lamp: -1 }).svg };
    }
    const pad = page(DX - 4, TY + 6, 1, 0, 6).replace('scale(1)', 'scale(.8 .26)') + pen(DX + 12, TY + 9, 0.7, 70);
    if (look && t < end.t - 0.05) return { cam: [1.9, 218, 66], v: [1.2, 226, 74], svg: ots(t, 'DENISE', { ...denRest, turn: 0.5, face: 'neutral', rot: { head: 10 } }, { lamp: -1, props: pad, light: light(236, 56, 170, 0.62, 0.08), listener: { head: 8, y: 98, dx: -8 } }).svg };
    const r = { ...sRay, face: t > how.t + 1 ? 'cry' : 'sad', rot: { head: look ? 10 : 0 } };
    const d = { ...sDen, face: t > how.t ? 'smile' : 'deadpan', ...(reachL > 0.05 ? { to: { ...sDen.to, R: [lerp(SD - 33, V ? 170 : 176, reachL), lerp(SY - 1, 92, reachL)] }, handAbs: { L: -80, R: lerp(-84, -100, reachL) } } : {}) };
    const s = sideShot(t, r, d, { lamp: dir, props: turn > 0.5 ? page(SD - 40, SY + 1.6, 1, 0, 6).replace('scale(1)', 'scale(.7 .1)') : '' });
    if (V && t >= end.t - 0.05) return { ...oDen(0), svg: ots(t, 'DENISE', { ...denRest, face: 'smile' }, { lamp: -1, props: pad }).svg };
    return { cam: sideCam, v: sideV, svg: s.svg };
  },
  10: (t) => {
    const life = line("She's getting life"), hope = t >= C.hope, l2 = line("Someone who'll stay");
    const rx = 236;
    const de = person('DENISE', t, { turn: -0.85, x: 316, foot: 179, h: 20.8, face: t > life.t ? 'deadpan' : 'smile', behind: ['L', 'R'], rot: { upperL: -16, foreL: 58, upperR: 16, foreR: -58, head: -4 } });
    const ok = person('OKAFOR', t, { turn: t >= life.t - 0.1 && !hope ? -0.85 : 0, x: 378, foot: 178, h: 21.6, face: 'deadpan', to: { R: [lerp(de.J.shL[0], de.J.elL[0], 0.7) + 6, lerp(de.J.shL[1], de.J.elL[1], 0.7)] }, bend: { R: -1 }, handAbs: { R: 105 } });
    // an escort's hold: he stands a forearm away, upper arm hanging, only the forearm reaches,
    // and the hand goes round BEHIND her arm (he is drawn first)
    const face = hope || t < life.t ? 'hopeful' : 'sad', by = 109;
    const box = (x) => tissueBox(x, by, 1);
    const ra = hope ? person('RAY', t, { x: rx, foot: 180, h: 21.6, turn: 0.85, face, hands: { L: 'grip', R: 'grip' }, to: { L: [rx + 14, by + 1], R: [rx - 14, by + 1] }, handAbs: { L: 96, R: -96 }, rot: { head: 4 } })
      : profile('RAY', t, { x: rx, root: 180 - 3.55 * 21.6, h: 21.6, stand: true, face, rot: { thighR: -3, thighL: 5 }, to: { R: [rx + 15, by + 3.6], L: [rx + 17, by + 3.4] }, handAbs: { R: -94, L: -94 } });
    const svg = far(room(t, { door: 1 }), hope) + [ra, de, ok].map((q) => ell(q.J.pelvis[0], 180, 22, 3, '#05070d', 'opacity=".45"')).join('') + (hope ? '' : ok.all + de.all) + (hope ? ra.body + box(rx) + ra.arms : box(rx + 24) + ra.all) + (hope ? '' : thumb('RAY', rx + 18, by + 2.6, 2.6, -3.6, 21.6)) + light(300, 86, 230, 0.72, 0.14);
    if (hope) { const u = clamp((t - C.hope) / 5); return { cam: [lerp(2.5, 3.3, u), rx, lerp(68, 62, u)], v: [lerp(1.5, 1.9, u), rx, lerp(84, 78, u)], svg }; }
    if (t >= life.t - 0.1) return { cam: [2.0, 345, 80], v: [1.0, 348, 94], svg };
    return { cam: [1.25, 300, 100], v: [0.58, 311, 96], svg };
  },
  11: (t) => {
    const inn = ease((t - C.door) / 0.9), tis = t > C.tissues, say = line('I did it.', 'SUSPECT');
    const bx = tis ? SR + 56 : SR + 40;
    const s = sideShot(t, { ...sRay, face: tis ? 'hopeful' : 'sad', to: { ...sRay.to, R: [tis ? SR + 41 : SR + 25, SY - 3] }, handAbs: { R: -95, L: -80 } }, null, { empty: true, door: clamp((t - C.door + 0.1) / 0.3), lamp: -1, lampX: 188, light: light(t > say.t - 0.3 ? 330 : lerp(150, 215, inn * (tis ? 0 : 1)), 88, 235, 0.72, 0.15), props: tissueBox(bx, SY + 1, 0.8) });
    const su = person('SUSPECT', t, { turn: -0.8, x: lerp(372, 338, inn), foot: 184, h: 22.5, face: t > C.tissues + 0.4 ? 'surprised' : 'frown', hands: { L: 'palm', R: 'palm' }, to: t > say.t - 0.1 ? { L: [364, 66], R: [312, 66] } : {}, bend: { L: 1, R: -1 } });
    const svg = s.svg + su.all + (t > say.t - 0.3 ? '' : '');
    if (t > say.t - 0.3) return { cam: [2.0, 338, 66], v: [1.2, 338, 76], svg };
    if (tis) return { cam: [1.7, SR + 26, 92], v: [1.1, SR + 26, 94], svg };
    return { cam: [0.96, 206, 90], v: [0.92, 334, 92], svg };
  },
};
// Denise's writing hand, large, for the insert
function denHand(x, y) {
  const look = { ...CAST.DENISE, hands: { R: 'pinch', L: 'relaxed' } }, sk = skeletonFor(look), h = 62;
  let p = { ...restPose(x + 90, 0, h), root: [x + 96, y + 190], rot: {} };
  p = reach(sk, p, 'R', [x + 21, y + 12], { bend: 1 }); p.rot.handR = 60;
  return `<g filter="url(#figshade)">${drawCutout({ id: 'dh', look, pose: p, only: /^(foreR|handR|upperR)/ })}</g>`;
}
function insertPhoto(t) {
  const k = 1 - Math.exp(-(t - C.slap) * 16) * Math.cos((t - C.slap) * 40) * 0.05;
  return rect(-300, -260, 1000, 800, '#6b7b87') + ell(168, 104, 74, 66, '#0b1220', 'opacity=".28" filter="url(#soft)"') + dadPhoto(160, 88, 3.9 * k, -5) + light(170, 74, 230, 0.75, 0.2);
}

// ---- the title card: a blind's light on a wall, Ray in it, the words ----
const LET = 'font-family="Anton, Impact, sans-serif"';
function blinds(x0, y0, n, w, h, gap, op) { let s = ''; for (let i = 0; i < n; i++) s += path(`M${x0} ${f(y0 + i * gap)} l${w} ${f(-w * 0.16)} v${h} l${-w} ${f(w * 0.16)}Z`, '#ffc870', `opacity="${op}"`); return s; }
function title(t) {
  const k = t - C.title;
  const ray = person('RAY', t, { id: 'sil', x: 84, root: 206, h: 46, face: 'sad', rot: { head: -6 * ease((k - 1) / 2) } });
  const bg = rect(-300, -260, 1000, 800, '#0d1526') + blinds(-160, -60, 24, 620, 7.4, 15, 0.34);
  // the figure: the same puppet as a flat silhouette, one lit edge
  const sil = `<defs><filter id="silh" color-interpolation-filters="sRGB" x="-20%" y="-10%" width="140%" height="120%"><feColorMatrix type="matrix" values=".2 0 0 0 .01  0 .22 0 0 .02  0 0 .34 0 .06  0 0 0 1 0"/></filter></defs><g filter="url(#silh)">${ray.all.replace('filter="url(#figshade)"', '')}</g>`;
  // the blind's light falls across him in the same slats
  const lit = `<defs><clipPath id="slats">${Array.from({ length: 26 }, (_, i) => `<path d="M-160 ${f(-60 + i * 15)} l620 -99.2 v7.4 l-620 99.2Z"/>`).join('')}</clipPath></defs><g clip-path="url(#slats)" opacity=".92">${ray.all.replaceAll('id="RAYsil', 'id="RAYlit').replaceAll('#RAYsil', '#RAYlit')}</g>`;
  const tear = clamp((k - 3.4) / 1.6), hd = headOf(ray);
  const drop = k > 3.4 && tear < 1 ? G(hd[0] + 16, hd[1] + 2 + tear * tear * 60, 1.6, 0, path('M0 -3 Q2.6 1 0 2.6 Q-2.6 1 0 -3Z', '#9fd4ff')) : '';
  return { cam: [lerp(1, 1.05, clamp(k / 6.4)), 160, 90], v: [1, 84, 100], svg: bg + sil + lit + drop, titleK: k };
}
function titleHud(k) {
  if (V) return '';
  const a = clamp((k - 0.35) / 0.12), b = clamp((k - 1.15) / 0.12), c = 'You have the right to remain silent. He doesn\'t.', n = Math.floor(clamp((k - 2.4) / 2.2) * c.length);
  return (a > 0 ? `<text x="156" y="76" ${LET} font-size="41" fill="#f3ead2" opacity="${a}">GOOD COP</text>` : '') + (b > 0 ? `<text x="156" y="120" ${LET} font-size="41" fill="#6ea8e8" opacity="${b}">SAD COP</text>` : '')
    + (n > 0 ? `<text x="157" y="137" font-family="Special Elite, monospace" font-size="6.2" fill="#f3ead2">${c.slice(0, n)}</text>` : '');
}
function titleHudV(k) {
  const a = clamp((k - 0.35) / 0.12), b = clamp((k - 1.15) / 0.12), c = ['You have the right', 'to remain silent.', "He doesn't."], n = Math.floor(clamp((k - 2.4) / 2.2) * 47);
  let used = 0; const rows = c.map((r, i) => { const m = clamp(n - used, 0, r.length); used += r.length; return m > 0 ? `<text x="540" y="${1330 + i * 70}" text-anchor="middle" font-family="Special Elite, monospace" font-size="56" fill="#f3ead2" stroke="#0d1526" stroke-width="12" paint-order="stroke">${r.slice(0, m)}</text>` : ''; }).join('');
  const st = 'stroke="#0d1526" stroke-width="20" paint-order="stroke" text-anchor="middle"';
  return (a > 0 ? `<text x="540" y="350" ${LET} font-size="230" ${st} fill="#f3ead2" opacity="${a}">GOOD COP</text>` : '') + (b > 0 ? `<text x="540" y="590" ${LET} font-size="230" ${st} fill="#6ea8e8" opacity="${b}">SAD COP</text>` : '') + rows;
}

// ---- overlays: location cards (typed on), subtitles, credits ----
const CARDS = [
  { t: 0.5, d: 2.0, a: 'ALLEY BEHIND 5TH AND MAIN', b: 'TUESDAY, 11:58 P.M.' },
  { t: P[3].start + 0.1, d: 1.35, low: true, a: 'INTERROGATION ROOM 2', b: 'WEDNESDAY, 2:10 A.M.' },
  { t: P[5].start + 0.05, d: 1.0, a: 'BEHIND THE GLASS', b: '2:32 A.M.' },
];
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
function card(t) {
  const c = CARDS.find((x) => t >= x.t && t < x.t + x.d); if (!c) return '';
  const n = Math.floor((t - c.t) * 48), a = c.a.slice(0, n), b = c.b.slice(0, Math.max(0, n - c.a.length));
  const st = 'font-family="Special Elite, monospace" fill="#f3ead2" stroke="#060b1c" paint-order="stroke"';
  if (V) return `<text x="80" y="300" ${st} font-size="58" stroke-width="12">${a}</text><text x="80" y="372" ${st} font-size="48" stroke-width="12">${b}</text>`;
  const y = c.low ? 157 : 24;
  return `<text x="16" y="${y}" ${st} font-size="9" stroke-width="2">${a}</text><text x="16" y="${y + 11}" ${st} font-size="7.4" stroke-width="2">${b}</text>`;
}
const curLine = (t) => S.lines.find((x) => t >= von(x) - 0.04 && t <= voff(x) + 0.3);
function subs(t) {
  const l = curLine(t); if (!l) return '';
  const max = V ? 22 : 46, rows = [''];
  for (const w of l.sub.split(' ')) { if ((rows[rows.length - 1] + ' ' + w).length > max) rows.push(w); else rows[rows.length - 1] += (rows[rows.length - 1] ? ' ' : '') + w; }
  const st = 'text-anchor="middle" font-family="Inter, DejaVu Sans, sans-serif" font-weight="700" fill="#fff" stroke="#000" paint-order="stroke" stroke-linejoin="round"';
  return rows.map((r, i) => (V ? `<text x="540" y="${1500 + i * 72}" ${st} font-size="60" stroke-width="14">${esc(r)}</text>` : `<text x="160" y="${f(170 - (rows.length - 1 - i) * 9.5)}" ${st} font-size="8.2" stroke-width="2.2">${esc(r)}</text>`)).join('');
}
function credits(t) {
  const k = t - S.end, rows = [['GOOD COP, SAD COP', 1.6], ['Carol kept the dog.', 1]];
  const cx = V ? 540 : 160, u = V ? 6.6 : 1;
  return rows.map(([r, s], i) => (k > 0.3 + i * 1.5 ? `<text x="${cx}" y="${(V ? 900 : 84) + i * 20 * u}" text-anchor="middle" ${i ? 'font-family="Special Elite, monospace"' : LET} font-size="${f((i ? 8 : 13) * s * u * (i || !V ? 1 : 0.8))}" fill="${i ? '#6ea8e8' : '#f3ead2'}">${r}</text>` : '')).join('');
}

// ---- render ----
const svgEl = document.getElementById('main'), over = document.getElementById('over'), cam = document.getElementById('cam'), fx = document.getElementById('fx'), hud = document.getElementById('hud');
const VW = 180 * 9 / 16;
if (V) { svgEl.style.width = '1080px'; svgEl.style.height = '1920px'; svgEl.setAttribute('viewBox', `${f(160 - VW / 2)} 0 ${f(VW)} 180`); }
const VIG = `<rect x="${V ? 160 - VW / 2 : 0}" y="0" width="${V ? VW : 320}" height="180" fill="url(#vg)"/>`;
window.renderFrame = (t) => {
  if (t >= S.end) { cam.innerHTML = rect(-400, -400, 1200, 1000, '#070b16'); cam.removeAttribute('transform'); fx.innerHTML = ''; hud.innerHTML = V ? '' : credits(t); over.innerHTML = V ? credits(t) : ''; return; }
  const p = S.panels.find((x) => t >= x.start && t < x.start + x.dur) || S.panels[S.panels.length - 1];
  const r = PANELS[p.n](t), [s, cx, cy] = V ? r.v : r.cam;
  cam.setAttribute('transform', `translate(160 90) scale(${f(s)}) translate(${f(-cx)} ${f(-cy)})`);
  cam.innerHTML = r.svg; fx.innerHTML = (r.fx || '') + VIG;
  const text = card(t) + subs(t);
  hud.innerHTML = V ? '' : (r.titleK !== undefined ? titleHud(r.titleK) : '') + text;
  over.innerHTML = V ? (r.titleK !== undefined ? titleHudV(r.titleK) : '') + text : '';
};
await document.fonts.ready;
await Promise.all(['Anton', 'Special Elite', 'Inter'].map((n) => document.fonts.load(`20px "${n}"`).catch(() => 0)));
window.ready = true;
