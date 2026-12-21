// Builds the storyboard's puppet figures with the project's cut-out kit
// (scripts/rig2d/cutout.mjs) and writes figs.json: { key: svg <g> string }.
import { writeFileSync } from 'node:fs';
import { drawCutout, drawHead, restPose, fk, reach, skeletonFor, POSES } from '../../../scripts/rig2d/cutout.mjs';

// The two colonists, from the game's own card looks (colonist-art-traced.mjs).
const DUKE = { body: 'male', style: 'classic', skin: '#8a5a3a', hair: '#1e1a18', hairStyle: 'buzz', face: 'grin', top: 'jumpsuit', topColor: '#e8792a', bottomColor: '#e8792a', shoes: '#2a2a2e', hands: { L: 'hold', R: 'relaxed' }, blush: false };
const ANSELM = { body: 'male', style: 'classic', skin: '#e8c0a0', hair: '#bcbcbc', hairStyle: 'buzz', face: 'neutral', top: 'jacket', topColor: '#1e1e24', collar: '#ffffff', bottomColor: '#1a1a1e', shoes: '#4a4d55', hands: { L: 'relaxed', R: 'hold' }, blush: false };

const at = (x, foot, h, rot = {}) => ({ ...restPose(x, foot, h), rot: { ...rot } });
const f = (n) => Math.round(n * 100) / 100;

// Props hung off posed joints.
function chain(J, h) {
  // a broken chain trailing from the left ankle shackle, drifting up in zero g
  const a = J.anL;
  let o = `<rect x="${f(a[0] - h * 0.16)}" y="${f(a[1] - h * 0.12)}" width="${f(h * 0.32)}" height="${f(h * 0.16)}" rx="${f(h * 0.04)}" fill="#8b8f98"/>`;
  for (let i = 0; i < 6; i++) {
    const x = a[0] - h * (0.25 + i * 0.22), y = a[1] - h * (0.05 + Math.sin(i * 0.9) * 0.12 + i * 0.05);
    o += `<ellipse cx="${f(x)}" cy="${f(y)}" rx="${f(h * 0.11)}" ry="${f(h * 0.07)}" fill="none" stroke="#8b8f98" stroke-width="${f(h * 0.05)}" transform="rotate(${i % 2 ? 30 : -20} ${f(x)} ${f(y)})"/>`;
  }
  return o;
}
function tablet(J, side, h, glow = true) {
  const w = J['wr' + side], t = J['tip' + side];
  const ang = Math.atan2(t[1] - w[1], t[0] - w[0]) * 180 / Math.PI - 90;
  const W = h * 0.95, H = h * 0.66;
  return `<g transform="translate(${f(t[0])} ${f(t[1])}) rotate(${f(ang * 0.25)})"><rect x="${f(-W / 2)}" y="${f(-H / 2)}" width="${f(W)}" height="${f(H)}" rx="${f(h * 0.06)}" fill="#2b2f38"/><rect x="${f(-W / 2 + h * 0.06)}" y="${f(-H / 2 + h * 0.06)}" width="${f(W - h * 0.12)}" height="${f(H - h * 0.12)}" fill="${glow ? '#9fd0ff' : '#5b6170'}"/></g>`;
}
function pouch(J, side, h) {
  const t = J['tip' + side];
  return `<g transform="translate(${f(t[0])} ${f(t[1] - h * 0.05)})"><rect x="${f(-h * 0.16)}" y="${f(-h * 0.26)}" width="${f(h * 0.32)}" height="${f(h * 0.44)}" rx="${f(h * 0.1)}" fill="#6fae6a"/><rect x="${f(-h * 0.16)}" y="${f(-h * 0.06)}" width="${f(h * 0.32)}" height="${f(h * 0.1)}" fill="#f6f1e2"/><rect x="${f(-h * 0.03)}" y="${f(-h * 0.42)}" width="${f(h * 0.06)}" height="${f(h * 0.18)}" fill="#3d6b3a"/></g>`;
}

function fig(id, look, pose, props = () => '') {
  const sk = skeletonFor(look);
  const p = typeof pose === 'function' ? pose(sk) : pose;
  const J = fk(sk, p).joints;
  return `<g>${drawCutout({ id, look, pose: p })}${props(J, p.scale)}</g>`;
}
const duke = (id, face, pose, opts = {}) => fig(id, { ...DUKE, face, hands: { L: opts.tablet ? 'hold' : 'relaxed', R: 'relaxed' } }, pose,
  (J, h) => chain(J, h) + (opts.tablet ? tablet(J, 'L', h, opts.glow !== false) : ''));
const anselm = (id, face, pose, opts = {}) => fig(id, { ...ANSELM, face, hands: { L: 'relaxed', R: opts.pouch === false ? (opts.open ? 'open' : 'relaxed') : 'hold' } }, pose,
  (J, h) => (opts.pouch === false ? '' : pouch(J, 'R', h)));

// Anselm holds his tea at chest height (the right arm folded up).
const tea = (x, foot, h, extra = {}) => (sk) => reach(sk, at(x, foot, h, extra), 'R', [x - h * 0.55, foot - h * 4.3], { bend: 1 });
// Duke raises the tablet (left arm up) while floating at a tilt.
const raise = (x, foot, h, tilt, rot = {}) => (sk) => reach(sk, at(x, foot, h, { root: tilt, thighL: -14, shinL: 18, thighR: 10, shinR: -6, upperR: 30, foreR: 20, ...rot }), 'L', [x + h * 1.5, foot - h * 6.0], { bend: 1 });
const show = (x, foot, h, tilt = 0) => (sk) => reach(sk, at(x, foot, h, { root: tilt, upperR: 16, foreR: 10, thighL: -6, thighR: 6 }), 'L', [x + h * 1.2, foot - h * 4.2], { bend: -1 });

const H = 17;   // px per head in the 320 x 180 frames: about 107 px tall
const out = {
  p2_duke: duke('p2d', 'grin', raise(92, 142, H, -16), { tablet: true }),
  p2_anselm: anselm('p2a', 'neutral', tea(206, 160, H)),
  p3_duke: duke('p3d', 'surprised', show(100, 150, H, -5), { tablet: true }),
  p3_anselm: anselm('p3a', 'frown', tea(206, 160, H)),
  p5_anselm: anselm('p5a', 'frown', tea(262, 178, 13)),
  p6_duke: duke('p6d', 'surprised', at(76, 160, H, { upperL: -30, foreL: -40, upperR: 30, foreR: 40 })),
  p6_anselm: anselm('p6a', 'neutral', tea(246, 160, H)),
  p7_duke: duke('p7d', 'grin', raise(92, 142, H, -10), { tablet: true }),
  p7_anselm: anselm('p7a', 'frown', tea(210, 160, H)),
  p8_anselm: anselm('p8a', 'frown', at(160, 176, 20, { upperR: 40, foreR: -30, upperL: -10 }), { pouch: false, open: true }),
  p10_anselm: anselm('p10a', 'frown', at(160, 200, 26), { pouch: false }),
  p12_duke: duke('p12d', 'neutral', show(108, 160, H), { tablet: true, glow: true }),
  p12_anselm: anselm('p12a', 'neutral', tea(200, 160, H)),
  brent: drawHead({ id: 'br', look: { body: 'male', style: 'classic', skin: '#f0c8a8', hair: '#d8b060', hairStyle: 'tuft', face: 'smirk', blush: false }, x: 62, y: 60, size: 15 }),
  cast_duke: duke('cd', 'grin', raise(150, 300, 38, -8), { tablet: true }),
  cast_anselm: anselm('ca', 'neutral', tea(150, 300, 38)),
};
writeFileSync(new URL('./figs.json', import.meta.url), JSON.stringify(out));
console.log('figures', Object.keys(out).length);
