// Animatic frame renderer: window.renderFrame(t) draws the frame at t seconds.
import { drawCutout, drawHead, restPose, fk, reach, skeletonFor } from '../../../scripts/rig2d/cutout.mjs';

const S = await (await fetch('schedule.json')).json();
const ENDS = await (await fetch('ends.json')).json();
const P = Object.fromEntries(S.panels.map((p) => [p.n, p]));
const INK = '#1f2023', RED = '#c8202b';
// Vertical (9:16, TikTok) mode: ?v. The camera window follows the speaker.
const V = new URLSearchParams(location.search).has('v');
const VW = 180 * 9 / 16;   // window width in scene units (full scene height)
let CX = 160;              // this frame's window centre (vertical mode)
const f = (n) => Math.round(n * 100) / 100;
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const ease = (x) => { x = clamp(x); return x * x * (3 - 2 * x); };
const lerp = (a, b, u) => a + (b - a) * u;

// ---- puppets (looks from the colonist cards: VR Simulcasters, Malcolm) ----
const VEE = { body: 'female', style: 'classic', skin: '#c8906a', hair: '#3a2418', hairStyle: 'long', face: 'grin', top: 'tee', topColor: '#8a2a6a', bottom: 'skirt', bottomColor: '#2a2a3a', shoes: '#2a2a2e', blush: false };
const MAL = { body: 'male', style: 'classic', skin: '#e2b48e', hair: '#5a3a22', hairStyle: 'tuft', face: 'sleepy', top: 'longsleeve', topColor: '#3a4a6a', bottomColor: '#2a2e36', shoes: '#2a2a2e', blush: false };
const at = (x, foot, h, rot = {}) => ({ ...restPose(x, foot, h), rot: { ...rot } });
// ---- flat props (kit style: flat colour, one darker shade, no outlines) ----
function drone(x, y, s, t, live = true) {
  const tilt = Math.sin(t * 1.7) * 4, bob = Math.sin(t * 2.3) * 1.5;
  const rotor = (dx) => `<ellipse cx="${dx}" cy="-5.5" rx="${f(5 + Math.sin(t * 60 + dx) * 0.6)}" ry="0.9" fill="#c9ced8" opacity=".7"/><rect x="${dx - 0.6}" y="-5" width="1.2" height="3" fill="#3a4050"/>`;
  return `<g transform="translate(${f(x)} ${f(y + bob)}) rotate(${f(tilt)}) scale(${s})">${rotor(-8)}${rotor(8)}`
    + `<rect x="-9" y="-3" width="18" height="2" rx="1" fill="#3a4050"/><rect x="-5" y="-2" width="10" height="7" rx="2.5" fill="#e9edf2"/><rect x="-5" y="2.5" width="10" height="2.5" rx="1.2" fill="#c3c9d3"/>`
    + `<circle cx="0" cy="1.6" r="2.2" fill="#1e2430"/><circle cx="-0.6" cy="1" r="0.7" fill="#7fb8ff"/>`
    + (live ? `<circle cx="3.6" cy="-0.6" r="0.9" fill="#ff3b3b" opacity="${Math.floor(t * 2) % 2 ? 1 : 0.35}"/>` : '') + `</g>`;
}
function giftBox(x, y, s, open = 0) {
  const lid = open > 0 ? `<g transform="translate(${f(-6 - 10 * open)} ${f(-9 - 14 * open)}) rotate(${f(-40 * open)})"><rect x="-1" y="0" width="14" height="3.5" fill="#b3202a"/><rect x="5" y="0" width="2.4" height="3.5" fill="#f2c94c"/></g>`
    : `<rect x="-7" y="-9" width="14" height="3.5" fill="#b3202a"/><rect x="-1.2" y="-9" width="2.4" height="3.5" fill="#f2c94c"/><path d="M0 -9 q-4 -5 -6 -1 q3 2 6 1 q4 -5 6 -1 q-3 2 -6 1z" fill="#f2c94c"/>`;
  return `<g transform="translate(${f(x)} ${f(y)}) scale(${s})"><rect x="-6" y="-6" width="12" height="11" fill="#d63a3a"/><rect x="2" y="-6" width="4" height="11" fill="#b3202a"/><rect x="-1.2" y="-6" width="2.4" height="11" fill="#f2c94c"/>${lid}</g>`;
}
function waterBag(x, y, s, t, rot = 0) {
  const w = 1 + Math.sin(t * 5) * 0.04;
  return `<g transform="translate(${f(x)} ${f(y)}) rotate(${f(rot)}) scale(${f(s * w)} ${f(s / w)})"><path d="M0 -9 C7 -8 8 2 6 6 C3 9 -3 9 -6 6 C-8 2 -7 -8 0 -9z" fill="#6fb8f0" opacity=".85"/><path d="M-4 -4 C-5 0 -4 3 -2 5" fill="none" stroke="#e8f6ff" stroke-width="1.2" stroke-linecap="round" opacity=".8"/><path d="M0 -8 q-4 -5 -6 -1 q3 2 6 1 q4 -5 6 -1 q-3 2 -6 1z" fill="#d63a3a"/></g>`;
}
function parcel(x, y, s) {
  return `<g transform="translate(${f(x)} ${f(y)}) scale(${s})"><path d="M-8 -5 Q-9 -8 -4 -8 Q0 -10 4 -8 Q9 -8 8 -4 Q10 0 8 4 Q9 8 3 8 Q0 9 -4 8 Q-9 8 -8 3 Q-10 -1 -8 -5z" fill="#3fa36a"/><path d="M-7 -1 Q0 1 7 -1 M-6 3 Q0 5 6 3 M-6 -4 Q0 -2 6 -4" fill="none" stroke="#2c7a4e" stroke-width="1"/><path d="M0 -8 L0 8" stroke="#f2c94c" stroke-width="1.6"/></g>`;
}
function wire(x, y, t) {
  const a = t * 140;
  return `<g transform="translate(${f(x)} ${f(y)}) rotate(${f(a)})"><path d="M-9 0 C-5 -5 -2 5 2 0 S7 -4 9 1" fill="none" stroke="#e05a2a" stroke-width="1.3" stroke-linecap="round"/><circle cx="-9" cy="0" r="1.1" fill="#c9ced8"/></g>`;
}
function tinsel(t) {   // nothing drifts in the ring's spin gravity: the hall's garlands do the tinsel
  return '';
  const x = (t * 9) % 380 - 30, y = 40 + Math.sin(t * 0.8) * 10;
  return `<g transform="translate(${f(x)} ${f(y)}) rotate(${f(Math.sin(t) * 25)})"><path d="M-14 0 Q-7 -4 0 0 T14 0" fill="none" stroke="#f2c94c" stroke-width="2.2" stroke-dasharray="1.4 1" opacity=".9"/></g>`;
}
// LIVE overlay for the drone's-eye inserts
function liveUI(t, comments, start, viewers) {
  // screen space: the frame (16:9) or the vertical window
  const x0 = V ? CX - VW / 2 : 0;
  let o = `<g transform="translate(${f(x0)} 0)">` + `<rect x="8" y="8" width="26" height="10" rx="2" fill="#ff3b3b"/>${txt(21, 15.5, 'LIVE', 6.5, '#fff', 700, 'middle')}`
    + `<rect x="37" y="8" width="34" height="10" rx="2" fill="#000" opacity=".45"/>${txt(54, 15.5, '👁 ' + viewers, 6, '#fff', 700, 'middle')}`;
  comments.forEach((c, i) => {
    const show = t - start - i * 0.35;
    if (show < 0) return;
    const k = Math.min(1, show / 0.25);
    const y = (V ? 112 : 150) - (comments.length - 1 - i) * 13 - (1 - k) * 6;
    o += `<g opacity="${f(k)}"><rect x="10" y="${f(y - 8)}" width="${f(c.length * 3.6 + 10)}" height="11" rx="5.5" fill="#000" opacity=".45"/>${txt(15, y, c, 6.4, '#fff', 700)}</g>`;
  });
  return o + '</g>';
}
const sh = (x, y, w = 26, o = 0.35) => `<ellipse cx="${x}" cy="${y}" rx="${w}" ry="${w * 0.18}" fill="#000" opacity="${o}"/>`;

// who is talking at t: lip flap swaps the mouth
// Voice timing (lipsync.py): on / off = the voiced span inside the clip;
// words = word times on the same clock. All absolute times below add l.t.
const von = (l) => l.t + (l.on ?? 0), voff = (l) => l.t + (l.off ?? l.d);
function wordT(sub, re, edge = 's') {
  const l = S.lines.find((x) => x.sub.includes(sub));
  const w = (l.words || []).find((x) => new RegExp(re, 'i').test(x.w));
  return w ? l.t + w[edge] : von(l);
}
// 1 while `who` speaks, easing to 0 over 0.5 s either side of a line.
function talkNear(who, t) {
  let k = 0;
  for (const l of S.lines) if (l.who === who) {
    const d = t < von(l) ? von(l) - t : (t > voff(l) ? t - voff(l) : 0);
    k = Math.max(k, clamp(1 - d / 0.5));
  }
  return ease(k);
}
// Lip sync: a mouth-only swap per frame (the face keeps its eyes and brows).
function mouthAt(who, t) {
  const l = S.lines.find((x) => x.who === who && t >= x.t && t < x.t + x.d);
  if (!l || !l.vis) return undefined;
  return l.vis[Math.floor((t - l.t) * 24)] || undefined;
}

const txt = (x, y, s, size, fill = INK, w = 400, anchor = 'start', fam = 'Inter, DejaVu Sans, sans-serif') => `<text x="${x}" y="${y}" font-family="${fam}" font-weight="${w}" font-size="${size}" fill="${fill}" text-anchor="${anchor}">${s}</text>`;

// Vee: always performing for the drone. wave: 0..1 how high the drone arm goes.
function vee(t, { x = 110, foot = 160, h = 17, base = 'grin', wave = 1, flap = 0, rot = {} } = {}) {
  const look = { ...VEE, face: base, mouth: mouthAt('VEE', t), hands: { L: 'open', R: wave > 0.2 ? 'wave' : 'open' } };
  const sk = skeletonFor(look);
  let p = at(x, foot, h, { upperL: -18, foreL: -24, ...rot });
  if (flap) {   // what do I do with my hands
    const a = Math.sin(t * 17), b = Math.sin(t * 17 + 1.3);
    p.rot = { ...p.rot, upperL: -60 + a * 45, foreL: -40 + b * 50, upperR: 60 - b * 45, foreR: 40 - a * 50, head: Math.sin(t * 9) * 4 };
  } else if (wave > 0) {
    const wob = Math.sin(t * 7) * 0.25 * h;
    p = reach(sk, p, 'R', [x - h * lerp(0.9, 1.5, wave) + wob, foot - h * lerp(4.2, 6.1, wave)], { bend: -1 });
  }
  return drawCutout({ id: 'v', look, pose: p });
}
// Malcolm: half asleep on his feet (the ring has gravity). hold: 'bag' | 'gift' | 'parcel' | null
function malcolm(t, { x = 215, foot = 161, h = 17, base = 'sleepy', hold = null, open = 0, float = false } = {}) {
  const bob = float ? Math.sin(t * 1.6) * 1.4 : 0;
  const look = { ...MAL, face: base, mouth: mouthAt('MALCOLM', t), hands: { L: 'relaxed', R: hold ? 'hold' : 'relaxed' } };
  const sk = skeletonFor(look);
  let p = at(x, foot + bob, h, float ? { root: 4 + Math.sin(t * 1.1) * 2, upperL: -8, thighL: -6, shinL: 10, thighR: 4 } : { root: Math.sin(t * 0.9) * 1.2, upperL: -8, head: 6 + Math.sin(t * 0.7) * 2 });
  if (hold) { p.len = { upperR: 0.6, foreR: 0.9 }; p = reach(sk, p, 'R', [x - h * 0.75, foot + bob - h * 3.7], { bend: 1 }); }
  const J = fk(sk, p).joints, hp = J.tipR;
  let prop = '';
  if (hold === 'gift') prop = giftBox(hp[0] - 2, hp[1] - 2, h / 26, open);
  if (hold === 'bag') prop = waterBag(hp[0] - 2, hp[1] - 6, h / 24, t);
  if (hold === 'parcel') prop = parcel(hp[0] - 2, hp[1] - 3, h / 24);
  return drawCutout({ id: 'm', look, pose: p }) + prop;
}
function stars(n, seed) { let r = seed, o = ''; for (let i = 0; i < n; i++) { r = r * 16807 % 2147483647; const x = r % 320; r = r * 16807 % 2147483647; const y = r % 180; o += `<circle cx="${x}" cy="${y}" r="${(r % 3) / 2 + 0.4}" fill="#fff"/>`; } return o; }
const vignette = `<radialGradient id="vg" cx="50%" cy="50%" r="70%"><stop offset="60%" stop-color="#000" stop-opacity="0"/><stop offset="100%" stop-color="#000" stop-opacity=".55"/></radialGradient><rect x="-400" y="-400" width="1120" height="980" fill="url(#vg)"/>`;

const line = (sub) => S.lines.find((l) => l.sub.includes(sub));
const DRONE = [62, 62];
// Malcolm lets go of the bag: it falls (g = 618 units/s^2, a 1.7 m puppet is ~107 units),
// squashes on the deck and wobbles to rest by his feet. dt: seconds since he let go.
const BAG0 = [200, 92], BAG_FLOOR = 156;
function droppedBag(dt) {
  if (dt < 0) return '';
  const fall = Math.sqrt(2 * (BAG_FLOOR - BAG0[1]) / 618);
  if (dt < fall) return waterBag(BAG0[0] - dt * 6, BAG0[1] + 0.5 * 618 * dt * dt, 0.71, dt, dt * 40);
  const k = dt - fall, sq = Math.exp(-k * 9) * Math.cos(k * 38) * 0.35;   // squash, then a damped wobble
  const x = BAG0[0] - fall * 6;
  return `<g transform="translate(${f(x)} ${f(BAG_FLOOR + 6)}) scale(${f(1 + sq)} ${f(1 - sq)}) translate(${f(-x)} ${f(-BAG_FLOOR - 6)})">${waterBag(x, BAG_FLOOR, 0.71, 0, 0)}</g>`;
}
// ---- panels: return { plate, cam:[scale,cx,cy], svg } ----
const PANELS = {
  1: (t, u) => ({ plate: 'exterior', cam: [lerp(1, 1.18, ease(u)), 122, 70],
    svg: !V && t > 0.9 ? `<g transform="translate(160 140) scale(${f(Math.min(1, (t - 0.9) / 0.25) * (1 + 0.15 * Math.sin(Math.min(1, (t - 0.9) / 0.4) * Math.PI)))})">${txt(0, 0, 'BERNAL FAMILY', 22, '#fff', 400, 'middle', 'Permanent Marker, cursive')}${t > 1.6 ? txt(0, 18, 'Secret Santa', 12, '#f2c94c', 400, 'middle', 'Permanent Marker, cursive') : ''}</g>` : '' }),
  2: (t, u) => ({ plate: 'interior', cam: [1, 160, 90],
    svg: tinsel(t) + sh(110, 161) + sh(215, 162) + drone(...DRONE, 1.35, t) + vee(t, { wave: ease(u * 3) }) + malcolm(t) }),
  3: (t, u) => ({ plate: 'interior', cam: [lerp(1.25, 1.32, u), 215, 110],
    svg: tinsel(t) + sh(110, 161) + sh(215, 162) + drone(...DRONE, 1.35, t) + vee(t, { wave: 0.7 }) + malcolm(t) }),
  4: (t, u) => ({ plate: 'interior', cam: [1.7, 120, 95],   // the drone's eye: LIVE
    svg: vee(t, { x: 120, foot: 186, h: 19, wave: 0.15 }) + `<g transform="translate(120 95) scale(${f(1 / 1.7)}) translate(-160 -90)">${vignette}</g>`,
    hud: liveUI(t, ['open it!!', '🎁🎁🎁', 'OPEN IT 😭'], P[4].start + 0.2, '12.4k') }),
  5: (t, u) => {
    const pop = clamp((t - P[5].start - 0.5) / 0.4);
    return { plate: 'interior', cam: [1.3, 200, 112], svg: tinsel(t) + sh(215, 162) + vee(t, { wave: 0.3 })
      + malcolm(t, { hold: pop < 1 ? 'gift' : 'bag', open: pop }) };
  },
  6: (t, u) => ({ plate: 'interior', cam: [1, 160, 90],
    svg: tinsel(t) + sh(110, 161) + sh(215, 162) + drone(...DRONE, 1.35, t) + vee(t, { wave: 0.5 }) + malcolm(t, { hold: 'bag' }) }),
  7: (t, u) => ({ plate: 'interior', cam: [1.7, 120, 95],
    svg: vee(t, { x: 120, foot: 186, h: 19, wave: 0.15 }) + `<g transform="translate(120 95) scale(${f(1 / 1.7)}) translate(-160 -90)">${vignette}</g>`,
    hud: liveUI(t, ['sustainable ♻️', 'so eco 💧', '♻️♻️♻️'], P[7].start + 0.2, '12.9k') }),
  8: (t, u) => {
    const out = t > P[8].start + 0.5;
    return { plate: 'interior', cam: [1, 160, 90], svg: tinsel(t) + sh(110, 161) + sh(215, 162) + drone(...DRONE, 1.35, t)
      + vee(t, { wave: 0.4 }) + malcolm(t, { hold: out ? 'parcel' : 'bag' }) + (out ? droppedBag(t - P[8].start - 0.5) : '') };
  },
  9: (t, u) => ({ plate: 'interior', cam: [lerp(1.3, 1.4, u), 215, 110],
    svg: tinsel(t) + sh(215, 162) + droppedBag(9) + malcolm(t, { hold: 'parcel' }) }),
  10: (t, u) => {
    const turn = ease((t - P[10].start - 0.2) / 0.5);
    return { plate: 'interior', cam: [1.15, 95, 100], svg: sh(110, 161) + wire(DRONE[0], DRONE[1], t)
      + vee(t, { base: turn > 0.5 ? 'surprised' : 'grin', wave: 0, rot: { head: -12 * turn } }) };
  },
  11: (t, u) => ({ plate: 'interior', cam: [1.3, 215, 110],
    svg: tinsel(t) + sh(215, 162) + droppedBag(9) + malcolm(t, { hold: 'parcel' }) }),
  12: (t, u) => ({ plate: 'interior', cam: [lerp(1.35, 1.5, u), 110, 105],
    svg: sh(110, 161) + vee(t, { base: 'surprised', wave: 0, flap: 1 }) }),
};

// subtitles: two lines max, white bold with a hard black edge
function subs(t) {
  const l = S.lines.find((x) => t >= von(x) - 0.04 && t <= voff(x) + 0.3);
  if (!l) return '';
  const words = l.sub.split(' '), rows = ['']; for (const w of words) { if ((rows[rows.length - 1] + ' ' + w).length > 46) rows.push(w); else rows[rows.length - 1] += (rows[rows.length - 1] ? ' ' : '') + w; }
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return rows.map((r, i) => `<text x="160" y="${f(172 - (rows.length - 1 - i) * 9.5)}" text-anchor="middle" font-family="Inter, DejaVu Sans, sans-serif" font-weight="700" font-size="8.2" fill="#fff" stroke="#000" stroke-width="2.2" paint-order="stroke" stroke-linejoin="round">${esc(r)}</text>`).join('');
}

// Where the vertical window looks: the speaker, eased across a cut of 0.45 s.
const SPOT = {
  1: () => 122, 3: () => 215, 4: () => 120, 5: () => 200, 7: () => 120, 9: () => 215, 10: () => 92, 11: () => 215, 12: () => 110,
};
const WHO = { 2: { VEE: () => 104, MALCOLM: () => 212 }, 6: { VEE: () => 104, MALCOLM: () => 212 }, 8: { VEE: () => 104, MALCOLM: () => 212 } };
function windowX(p, t, u) {
  if (SPOT[p.n]) return SPOT[p.n](t, u);
  const pos = WHO[p.n], ls = S.lines.filter((l) => l.panel === p.n);
  const xAt = (who) => pos[who](t, u);
  let cur = ls[0] ? ls[0].who : 'VEE', prev = cur, since = 99;
  for (const l of ls) { if (t >= l.t - 0.15) { if (l.who !== cur) { prev = cur; cur = l.who; since = t - (l.t - 0.15); } } }
  const k = ease(since / 0.45);
  return clamp(lerp(xAt(prev), xAt(cur), k), VW / 2, 320 - VW / 2);
}
function subsV(t) {
  const l = S.lines.find((x) => t >= von(x) - 0.04 && t <= voff(x) + 0.3);
  if (!l) return '';
  const rows = ['']; for (const w of l.sub.split(' ')) { if ((rows[rows.length - 1] + ' ' + w).length > 22) rows.push(w); else rows[rows.length - 1] += (rows[rows.length - 1] ? ' ' : '') + w; }
  const esc = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return rows.map((r, i) => `<text x="540" y="${1440 + i * 72}" text-anchor="middle" font-family="Inter, DejaVu Sans, sans-serif" font-weight="700" font-size="60" fill="#fff" stroke="#000" stroke-width="14" paint-order="stroke" stroke-linejoin="round">${esc(r)}</text>`).join('');
}
const title = (y, size) => `<text x="540" y="${y}" text-anchor="middle" font-family="Permanent Marker, cursive" font-size="${size}" fill="#fff" stroke="#000" stroke-width="10" paint-order="stroke">BERNAL FAMILY</text>`;
const svgEl = document.querySelector('svg'), over = document.getElementById('over');
if (V) { svgEl.style.width = '1080px'; svgEl.style.height = '1920px'; }
const cam = document.getElementById('cam'), dyn = document.getElementById('dyn'), hud = document.getElementById('hud');
const plates = Object.fromEntries([...document.querySelectorAll('[data-plate]')].map((e) => [e.dataset.plate, e]));
window.renderFrame = (t) => {
  if (V) {
    const p0 = S.panels.find((x) => t >= x.start && t < x.start + x.dur) || S.panels[S.panels.length - 1];
    CX = t >= ENDS.cut ? 160 : windowX(p0, t, clamp((t - p0.start) / p0.dur));
    svgEl.setAttribute('viewBox', `${f(CX - VW / 2)} 0 ${f(VW)} 180`);
    over.innerHTML = t >= ENDS.cut ? (t > ENDS.cut + 0.9 ? title(980, 120) : '') : subsV(t)
      + (p0.n === 1 && t > 0.9 ? `<g transform="translate(540 1250) scale(${f(Math.min(1, (t - 0.9) / 0.25) * (1 + 0.15 * Math.sin(Math.min(1, (t - 0.9) / 0.4) * Math.PI)))}) translate(-540 -1250)">${title(1250, 120)}${t > 1.6 ? `<text x="540" y="1360" text-anchor="middle" font-family="Permanent Marker, cursive" font-size="72" fill="#f2c94c" stroke="#000" stroke-width="8" paint-order="stroke">Secret Santa</text>` : ''}</g>` : '');
  }
  if (t >= ENDS.cut) {
    for (const k in plates) plates[k].style.display = 'none';
    cam.setAttribute('transform', '');
    dyn.innerHTML = `<rect width="320" height="180" fill="#000"/>` + (t > ENDS.cut + 0.9 ? txt(160, 96, 'BERNAL FAMILY', 18, '#fff', 400, 'middle', 'Permanent Marker, cursive') : '');
    hud.innerHTML = '';
    if (V) dyn.innerHTML = `<rect x="-400" y="-400" width="1120" height="980" fill="#000"/>`;
    return;
  }
  const p = S.panels.find((x) => t >= x.start && t < x.start + x.dur) || S.panels[S.panels.length - 1];
  const u = clamp((t - p.start) / p.dur);
  const fr = PANELS[p.n](t, u);
  for (const k in plates) plates[k].style.display = k === fr.plate ? '' : 'none';
  const [s, cx, cy] = fr.cam;
  cam.setAttribute('transform', `translate(${cx} ${cy}) scale(${f(s * 1000) / 1000}) translate(${-cx} ${-cy})`);
  dyn.innerHTML = fr.svg;
  hud.innerHTML = (fr.hud || '') + (V ? '' : subs(t));
};
await document.fonts.ready;
window.ready = true;
