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

// ---- puppets (looks from the colonist cards) ----
const DUKE = { body: 'male', style: 'classic', skin: '#8a5a3a', hair: '#1e1a18', hairStyle: 'buzz', face: 'grin', top: 'jumpsuit', topColor: '#e8792a', bottomColor: '#e8792a', shoes: '#2a2a2e', blush: false };
const ANS = { body: 'male', style: 'classic', skin: '#e8c0a0', hair: '#bcbcbc', hairStyle: 'buzz', face: 'neutral', top: 'jacket', topColor: '#1e1e24', collar: '#ffffff', bottomColor: '#1a1a1e', shoes: '#4a4d55', blush: false };
const at = (x, foot, h, rot = {}) => ({ ...restPose(x, foot, h), rot: { ...rot } });
function chain(J, h, t) {
  const a = J.anL;
  let o = `<rect x="${f(a[0] - h * 0.16)}" y="${f(a[1] - h * 0.12)}" width="${f(h * 0.32)}" height="${f(h * 0.16)}" rx="${f(h * 0.04)}" fill="#8b8f98"/>`;
  for (let i = 0; i < 6; i++) {
    const x = a[0] - h * (0.25 + i * 0.22), y = a[1] - h * (0.05 + Math.sin(i * 0.9 + t * 2.2) * 0.12 + i * 0.05);
    o += `<ellipse cx="${f(x)}" cy="${f(y)}" rx="${f(h * 0.11)}" ry="${f(h * 0.07)}" fill="none" stroke="#8b8f98" stroke-width="${f(h * 0.05)}" transform="rotate(${i % 2 ? 30 : -20} ${f(x)} ${f(y)})"/>`;
  }
  return o;
}
function tablet(J, side, h) {
  const t = J['tip' + side], W = h * 0.95, Hh = h * 0.66;
  return `<g transform="translate(${f(t[0])} ${f(t[1])})"><rect x="${f(-W / 2)}" y="${f(-Hh / 2)}" width="${f(W)}" height="${f(Hh)}" rx="${f(h * 0.06)}" fill="#2b2f38"/><rect x="${f(-W / 2 + h * 0.06)}" y="${f(-Hh / 2 + h * 0.06)}" width="${f(W - h * 0.12)}" height="${f(Hh - h * 0.12)}" fill="#9fd0ff"/></g>`;
}
function pouch(x, y, h, rot = 0) {
  return `<g transform="translate(${f(x)} ${f(y)}) rotate(${f(rot)})"><rect x="${f(-h * 0.16)}" y="${f(-h * 0.26)}" width="${f(h * 0.32)}" height="${f(h * 0.44)}" rx="${f(h * 0.1)}" fill="#6fae6a"/><rect x="${f(-h * 0.16)}" y="${f(-h * 0.06)}" width="${f(h * 0.32)}" height="${f(h * 0.1)}" fill="#f6f1e2"/><rect x="${f(-h * 0.03)}" y="${f(-h * 0.42)}" width="${f(h * 0.06)}" height="${f(h * 0.18)}" fill="#3d6b3a"/></g>`;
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

function duke(t, { x, foot, h = 17, tilt = 0, raise = 0, base = 'grin', tab = true, rot = {} }) {
  const bob = Math.sin(t * 2.1) * 1.6;
  const look = { ...DUKE, face: base, mouth: mouthAt('DUKE', t), hands: { L: tab ? 'hold' : 'relaxed', R: 'relaxed' } };
  const sk = skeletonFor(look);
  let p = at(x, foot + bob, h, { root: tilt + Math.sin(t * 1.3) * 2, upperR: 26, foreR: 18, thighL: -10, shinL: 14, thighR: 8, shinR: -4, ...rot });
  if (tab) p = reach(sk, p, 'L', [x + h * lerp(1.2, 1.5, raise), foot + bob - h * lerp(4.2, 6.0, raise)], { bend: raise > 0.5 ? 1 : -1 });
  const J = fk(sk, p).joints;
  return drawCutout({ id: 'd', look, pose: p }) + chain(J, h, t) + (tab ? tablet(J, 'L', h) : '');
}
function anselm(t, { x, foot, h = 17, base = 'neutral', sip = 0, tea = true, rot = {}, open = false }) {
  const look = { ...ANS, face: base, mouth: mouthAt('ANSELM', t), hands: { L: 'relaxed', R: tea ? 'hold' : (open ? 'open' : 'relaxed') } };
  const sk = skeletonFor(look);
  let p = at(x, foot, h, rot);
  if (tea) {
    // Hand to the face: the upper arm points toward the camera (foreshortened),
    // or the elbow flies up beside the head (kit pose cookbook).
    // never mid-line: the cup comes down before he speaks
    const up = sip * (1 - talkNear('ANSELM', t));   // 0 chest, 1 at the mouth
    p.len = { upperR: 0.55, foreR: 0.85 };
    p = reach(sk, p, 'R', [x - h * lerp(0.3, 0.3, up), foot - h * lerp(4.15, 4.95, up)], { bend: 1 });
  }
  const J = fk(sk, p).joints;
  return drawCutout({ id: 'a', look, pose: p }) + (tea ? pouch(J.tipR[0], J.tipR[1] - h * 0.05, h) : '');
}
const sipCycle = (t, period = 4.2) => { const u = (t % period) / period; return u < 0.15 ? ease(u / 0.15) : u < 0.4 ? 1 : u < 0.55 ? 1 - ease((u - 0.4) / 0.15) : 0; };

// ---- inserts ----
const screen = (inner) => `<rect width="320" height="180" fill="#e9e5dc"/><g transform="translate(0 -8)"><rect x="40" y="18" width="240" height="144" rx="10" fill="#2b2f38"/><rect x="50" y="28" width="220" height="124" rx="3" fill="#fff"/>${inner}</g>`;
const phone = (inner) => `<rect x="-400" y="-400" width="1120" height="980" fill="#e9e5dc"/><g transform="translate(${f(CX - 34)} 6) scale(0.81)"><rect width="84" height="150" rx="9" fill="#2b2f38"/><rect x="5" y="9" width="74" height="132" rx="3" fill="#fff"/>${inner}</g>`;
const txt = (x, y, s, size, fill = INK, w = 400, anchor = 'start', fam = 'Inter, DejaVu Sans, sans-serif') => `<text x="${x}" y="${y}" font-family="${fam}" font-weight="${w}" font-size="${size}" fill="${fill}" text-anchor="${anchor}">${s}</text>`;
function stars(n, seed) { let r = seed, o = ''; for (let i = 0; i < n; i++) { r = r * 16807 % 2147483647; const x = r % 320; r = r * 16807 % 2147483647; const y = r % 180; o += `<circle cx="${x}" cy="${y}" r="${(r % 3) / 2 + 0.4}" fill="#fff"/>`; } return o; }

// ---- panels: return { plate, cam:[scale,cx,cy], svg } ----
const line = (sub) => S.lines.find((l) => l.sub.includes(sub));
const PANELS = {
  1: (t, u) => ({ plate: 'exterior', cam: [lerp(1, 1.18, ease(u)), 122, 70],
    svg: !V && t > 1.4 ? `<g transform="translate(160 150) scale(${f(Math.min(1, (t - 1.4) / 0.25) * (1 + 0.15 * Math.sin(Math.min(1, (t - 1.4) / 0.4) * Math.PI)))})">${txt(0, 0, 'BERNAL FAMILY', 22, '#fff', 400, 'middle', 'Permanent Marker, cursive')}</g>` : '' }),
  2: (t, u) => ({ plate: 'interior', cam: [1, 160, 90],
    svg: sh(206, 161) + sh(lerp(-20, 110, ease(u * 2.2)), 162, 18, 0.18) + anselm(t, { x: 206, foot: 160, sip: sipCycle(t) })
      + duke(t, { x: lerp(-40, 92, ease(u * 2.2)), foot: 142, tilt: lerp(-35, -16, ease(u * 2.2)), raise: 1 }) }),
  3: (t, u) => ({ plate: 'interior', cam: [lerp(1, 1.08, ease(u)), 206, 100],
    svg: sh(206, 161) + sh(100, 159, 20, 0.25) + anselm(t, { x: 206, foot: 160, base: 'frown' }) + duke(t, { x: 100, foot: 150, tilt: -5, raise: 0, base: 'surprised' }) }),
  4: (t, u) => V ? ({ plate: null, cam: [lerp(1, 1.06, ease(u)), 160, 90],
    svg: phone(txt(10, 24, 'From: Corporate (LEO HQ)', 4.6, '#888') + txt(10, 36, 'Exciting news! 🎉', 7, INK, 700)
      + ['To boost', 'collaboration, all', 'colonists will', 'return to the', 'office'].map((r, i) => txt(10, 52 + i * 9, r, 6.4)).join('')
      + txt(10, 100, 'three days', 7, RED, 700) + txt(10, 109, 'a week.', 7, RED, 700) + txt(10, 128, 'We value your flexibility.', 4.4, '#888')) })
    : ({ plate: null, cam: [lerp(1, 1.14, ease(u)), 160, 90],
    svg: screen(txt(60, 46, 'From: Corporate (LEO HQ)', 9, '#888') + txt(60, 62, 'Subject: Exciting news! 🎉', 12, INK, 700)
      + txt(60, 82, 'To boost collaboration, all colonists', 10) + txt(60, 96, 'will return to the office', 10) + txt(60, 110, 'three days a week.', 10, RED, 700)
      + txt(60, 136, 'We value your flexibility.', 9, '#888')) }),
  5: (t, u) => {
    const a0 = wordT('thirty-year', '^that', 's'), a1 = wordT('thirty-year', 'year', 'e'); const arc = clamp((t - a0) / Math.max(0.3, a1 - a0));
    return { plate: 'space', cam: [1, 160, 90], svg: `<rect width="320" height="180" fill="#000" opacity=".35"/><circle cx="44" cy="90" r="9" fill="#f2c94c"/><circle cx="44" cy="90" r="22" fill="none" stroke="#9fb3e0" stroke-dasharray="2 3"/><circle cx="66" cy="90" r="5" fill="#4aa3ff"/><circle cx="44" cy="90" r="120" fill="none" stroke="#9fb3e0" stroke-dasharray="2 3"/><circle cx="164" cy="90" r="7" fill="#3d7be0"/>`
      + `<path d="M66 90 C82 28 148 26 164 84" fill="none" stroke="#ff6a6f" stroke-width="2.5" pathLength="100" stroke-dasharray="${f(arc * 100)} 100"/>`
      + (arc >= 1 ? txt(96, 58, '30 yrs', 15, '#fff', 400, 'start', 'Permanent Marker, cursive') : '')
      + txt(V ? 70 : 60, 108, 'office', 9, '#cfe0f7') + txt(V ? 148 : 158, 108, 'us', 9, '#cfe0f7')
      + `<g transform="translate(0 0)">${anselm(t, { x: 262, foot: 178, h: 13, base: 'frown', tea: true })}</g>` };
  },
  6: (t, u) => {
    const y0 = wordT('Tuesday', 'tuesday', 's'), y1 = wordT('Tuesday', '2056', 's'), z1 = wordT('Of 2086', '2086', 's');
    const year = t < y1 ? 2026 + Math.floor(clamp((t - y0) / Math.max(0.2, y1 - y0)) * 30) : t < z1 - 0.35 ? 2056 : 2056 + Math.floor(clamp((t - z1 + 0.35) / 0.35) * 30);
    const flipping = (t > y0 && t < y1) || (t > z1 - 0.35 && t < z1);
    const pages = [3, 2, 1, 0].map((i) => `<g transform="translate(${i * 4 - 8} ${-i * 4}) rotate(${i * 6 - 6 + (flipping && i === 0 ? Math.sin(t * 40) * 6 : 0)})"><rect x="-24" y="-24" width="48" height="52" rx="3" fill="#fff" stroke="${INK}" stroke-width="1"/><rect x="-24" y="-24" width="48" height="13" fill="${RED}"/>${i === 0 ? txt(0, -14, 'TUESDAY', 8, '#fff', 400, 'middle', 'Permanent Marker, cursive') + txt(0, 12, year, 15, INK, 400, 'middle', 'Permanent Marker, cursive') : ''}</g>`).join('');
    return { plate: 'interior', cam: [1, 160, 90], svg: sh(76, 161) + sh(246, 161) + duke(t, { x: 76, foot: 160, tab: false, rot: { upperL: -30, foreL: -40, upperR: 30, foreR: 40 }, base: 'surprised' })
      + anselm(t, { x: 246, foot: 160, sip: sipCycle(t + 1) }) + `<g transform="translate(${V ? f(CX - 26) : 160} ${f((V ? 32 : 70) + Math.sin(t * 1.5) * 2)}) scale(${V ? 0.68 : 1})">${pages}</g>` };
  },
  7: (t, u) => {
    const aq = line('One aqua.'); const aqT = von(aq); const pop = clamp((t - aqT) / 0.2);
    return { plate: 'interior', cam: [1, 160, 90], svg: sh(210, 161) + sh(110, 162, 18, 0.18) + anselm(t, { x: 210, foot: 160, base: 'frown', sip: 0 })
      + duke(t, { x: 92, foot: 142, tilt: -10, raise: ease(u * 3) })
      + (t >= aqT ? `<g transform="translate(${V ? f(CX - 30) : 150} ${V ? 26 : 40}) scale(${f(pop * (1 + 0.3 * Math.sin(pop * Math.PI)))})"><path d="M0 -10 Q8 2 0 8 Q-8 2 0 -10Z" fill="#4aa3ff" stroke="${INK}" stroke-width="1.2"/>${txt(12, 4, '× 1', 12, INK, 400, 'start', 'Permanent Marker, cursive')}</g>` : '') };
  },
  8: (t, u) => {
    const br = line('Brent.'); const brT = von(br); const ins = ease((t - brT) / 0.3);
    const px = lerp(178, 238, ease(u)), py = lerp(110, 56, ease(u));
    const brent = drawHead({ id: 'br', look: { body: 'male', style: 'classic', skin: '#f0c8a8', hair: '#d8b060', hairStyle: 'tuft', face: 'smirk', blush: false }, x: 26, y: 30, size: 15 });
    return { plate: 'interior', cam: [lerp(1, 1.06, ease(u)), 160, 100], svg: sh(160, 177, 30) + anselm(t, { x: 160, foot: 176, h: 20, base: 'frown', tea: false, open: true, rot: { upperR: 40, foreR: -30, upperL: -10 } })
      + pouch(px, py, 17, t * 60)
      + (t >= brT ? `<g transform="translate(${V ? f(CX - 47) : 36} ${f(lerp(-60, V ? 6 : 30, ins))}) scale(${V ? 0.6 : 1})"><rect width="76" height="54" rx="5" fill="#2b2f38"/><rect x="4" y="4" width="68" height="46" fill="#cde9ff"/>${brent}<rect x="42" y="22" width="10" height="16" rx="2" fill="#fff" stroke="${INK}"/>${txt(38, 46, 'Brent · hybrid', 7, INK, 400, 'middle')}</g>` : '') };
  },
  9: (t, u) => ({ plate: 'space', cam: [1, 160, 90],
    svg: `<g transform="translate(${f(lerp(-60, 380, u))} ${f(lerp(40, 120, u))}) rotate(${f(-30 + u * 70)})"><rect x="-56" y="-36" width="112" height="72" rx="4" fill="#d8b07a" stroke="${INK}" stroke-width="2"/><path d="M-56 -36 L56 -36 L48 -50 L-48 -50Z" fill="#c69c62" stroke="${INK}" stroke-width="2"/>${txt(0, 6, 'PIZZA!', 16, RED, 400, 'middle', 'Permanent Marker, cursive')}<rect x="-56" y="-36" width="112" height="72" rx="4" fill="#e9f4ff" opacity="${f(u * 0.55)}"/></g>`
      + txt(V ? f(CX) : 160, 26, `ETA: 30 years`, V ? 9 : 12, '#cfe0f7', 400, 'middle', 'Permanent Marker, cursive') }),
  10: (t, u) => ({ plate: 'porthole', cam: [lerp(1, 1.12, ease(u)), 160, 90],
    svg: `<clipPath id="pc2"><circle cx="160" cy="90" r="118"/></clipPath><g clip-path="url(#pc2)" opacity="${f(0.2 + 0.25 * ease(u * 2))}">${anselm(t, { x: 160, foot: 200, h: 26, base: 'frown', tea: false })}</g>` }),
  11: (t, u) => {
    const l = line('Per my last'); const typed = 'Per my last email.'.slice(0, Math.floor(clamp((t - P[11].start - 0.15) / 1.3) * 18));
    const sent = t > voff(l); const prog = sent ? lerp(0.08, 0.11, clamp((t - voff(l)) / 4)) : 0;
    if (V) return { plate: null, cam: [1, 160, 90], svg: phone(txt(10, 26, 'Re: Exciting news! 🎉', 6.4, INK, 700) + txt(10, 44, typed.slice(0, 12), 7) + txt(10, 54, typed.slice(12) + (sent ? '' : (Math.floor(t * 3) % 2 ? '|' : '')), 7)
      + (sent ? `<rect x="10" y="80" width="64" height="7" rx="3.5" fill="#e5e7eb"/><rect x="10" y="80" width="${f(64 * prog)}" height="7" rx="3.5" fill="#3d7be0"/>${txt(10, 98, 'Delivered in', 5.6, '#666')}${txt(10, 106, '4 h 6 min', 5.6, '#666')}` : '')) };
    return { plate: null, cam: [1, 160, 90], svg: screen(txt(60, 50, 'Re: Exciting news! 🎉', 12, INK, 700) + txt(60, 72, typed + (sent ? '' : (Math.floor(t * 3) % 2 ? '|' : '')), 12)
      + (sent ? `<rect x="60" y="104" width="200" height="12" rx="6" fill="#e5e7eb"/><rect x="60" y="104" width="${f(200 * prog)}" height="12" rx="6" fill="#3d7be0"/>${txt(60, 134, 'Delivered in 4 h 6 min', 10, '#666')}` : '')) };
  },
  12: (t, u) => ({ plate: 'interior', cam: [1, 160, 90],
    svg: sh(108, 161) + sh(200, 161) + duke(t, { x: 108, foot: 160, tilt: 0, raise: 0, base: 'neutral' }) + anselm(t, { x: 200, foot: 160, sip: 0 }) }),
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
  1: () => 122, 4: () => 160, 5: () => 112, 8: () => 160, 10: () => 160, 11: () => 160,
  9: (t, u) => clamp(lerp(-60, 380, u), 50, 270),
};
const WHO = { 2: { DUKE: (t, u) => lerp(-40, 92, ease(u * 2.2)) + 16, ANSELM: () => 206 }, 3: { DUKE: () => 104, ANSELM: () => 206 },
  6: { DUKE: () => 76, ANSELM: () => 246 }, 7: { DUKE: () => 100, ANSELM: () => 210 }, 12: { DUKE: () => 110, ANSELM: () => 200 } };
function windowX(p, t, u) {
  if (SPOT[p.n]) return SPOT[p.n](t, u);
  const pos = WHO[p.n], ls = S.lines.filter((l) => l.panel === p.n);
  const xAt = (who) => pos[who](t, u);
  let cur = ls[0] ? ls[0].who : 'DUKE', prev = cur, since = 99;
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
      + (p0.n === 1 && t > 1.4 ? `<g transform="translate(540 1250) scale(${f(Math.min(1, (t - 1.4) / 0.25) * (1 + 0.15 * Math.sin(Math.min(1, (t - 1.4) / 0.4) * Math.PI)))}) translate(-540 -1250)">${title(1250, 120)}</g>` : '');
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
  hud.innerHTML = V ? '' : subs(t);
};
await document.fonts.ready;
window.ready = true;
