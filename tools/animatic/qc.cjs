// Director QC page for an episode: node qc.cjs <ep> [port]
// Renders every key frame (keys/keys.json panels + extras) at 16:9 and 9:16, records
// where each character's body parts sit on screen (the kit tags every part with
// data-part, anim.js tags every puppet with data-who), and writes <ep>/qc/: the frames,
// the cut videos, and index.html (qc-template.html with the episode's data inlined).
// Publish <ep>/qc/index.html as an artifact (db + user + downloads) with the frames and
// videos as its files; the director zooms in, ticks the checklist and signs off.
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
const ep = process.argv[2], port = process.argv[3] || 8137;
if (!ep) { console.error('usage: node qc.cjs <ep> [port]'); process.exit(1); }
const HERE = __dirname, EP = path.join(HERE, ep), OUT = path.join(EP, 'qc');
const FPS = 24;
const keys = JSON.parse(fs.readFileSync(path.join(EP, 'keys/keys.json')));
const sb = JSON.parse(fs.readFileSync(path.join(EP, 'storyboard.json')));
// body regions, each a union of kit parts
const REGIONS = {
  head: ['head', 'hairBack'], handL: ['handL'], handR: ['handR'], arms: ['upperL', 'upperR', 'foreL', 'foreR', 'handL', 'handR'],
  outfit: ['torso', 'pelvis', 'upperL', 'upperR', 'neck'], legs: ['thighL', 'thighR', 'shinL', 'shinR'], feet: ['footL', 'footR'],
};
(async () => {
  fs.mkdirSync(path.join(OUT, 'frames'), { recursive: true });
  const panels = Object.keys(keys).filter((k) => k !== 'extra').map(Number).sort((a, b) => a - b);
  const frameList = [];
  for (const n of panels) for (const f of [keys[n], ...((keys.extra || {})[n] || [])]) frameList.push({ n, f });
  const shots = {};
  const b = await chromium.launch();
  for (const [asp, vp, q] of [['wide', { width: 1280, height: 720 }, ''], ['vertical', { width: 1080, height: 1920 }, '?v']]) {
    const p = await b.newPage({ viewport: vp, deviceScaleFactor: 2 });   // double resolution: sharp when the director zooms in
    p.on('pageerror', (e) => console.log('ERR', e.message));
    await p.goto(`http://localhost:${port}/tools/animatic/${ep}/index.html${q}`);
    await p.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
    await p.evaluate(() => Promise.all([...document.images, ...document.querySelectorAll('image')].map((i) => (i.decode ? i.decode().catch(() => {}) : 0))));
    for (const { f } of frameList) {
      await p.evaluate((t) => window.renderFrame(t), f / FPS);
      const file = `frames/${asp[0]}-${String(f).padStart(5, '0')}.jpg`;
      await p.screenshot({ path: path.join(OUT, file), type: 'jpeg', quality: 88 });
      const who = await p.evaluate((R) => {
        const out = {};
        for (const g of document.querySelectorAll('[data-who]')) {
          const name = g.dataset.who, box = {};
          for (const [k, parts] of Object.entries(R)) {
            let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
            for (const el of g.querySelectorAll(parts.map((s) => `[data-part="${s}"]`).join(','))) {
              const r = el.getBoundingClientRect(); if (!r.width && !r.height) continue;
              x0 = Math.min(x0, r.left); y0 = Math.min(y0, r.top); x1 = Math.max(x1, r.right); y1 = Math.max(y1, r.bottom);
            }
            if (x1 > x0 && x1 > 0 && y1 > 0 && x0 < innerWidth && y0 < innerHeight) box[k] = [x0, y0, x1 - x0, y1 - y0].map(Math.round);
          }
          // the hands by screen side (a character's own left is screen right)
          const hs = [box.handL, box.handR].filter(Boolean).sort((a, b) => a[0] - b[0]);
          delete box.handL; delete box.handR;
          if (hs[0]) box.handA = hs[0]; if (hs[1]) box.handB = hs[1];
          const all = Object.values(box);
          if (!all.length) continue;
          const xs = all.flatMap((a) => [a[0], a[0] + a[2]]), ys = all.flatMap((a) => [a[1], a[1] + a[3]]);
          box.full = [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
          // the same puppet drawn twice in a frame (a mirror, a cutaway) keeps the larger
          if (!out[name] || out[name].full[2] * out[name].full[3] < box.full[2] * box.full[3]) out[name] = box;
        }
        return out;
      }, REGIONS);
      shots[`${asp}:${f}`] = { file, who };
    }
    await p.close();
    console.log(`rendered ${frameList.length} ${asp} frames`);
  }
  await b.close();
  // the cut videos, so the director can watch with sound
  const vids = {};
  for (const asp of ['wide', 'vertical']) {
    const src = path.join(EP, 'out', `${ep}-${asp}.mp4`);
    if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(OUT, `${asp}.mp4`)); vids[asp] = `${asp}.mp4`; }
  }
  const P = sb.panels || {};
  const data = {
    ep, title: sb.title || ep, episode: sb.episode || '', logline: sb.logline || '', fps: FPS, videos: vids,
    size: { wide: [1280, 720], vertical: [1080, 1920] },
    panels: panels.map((n) => {
      const pp = P[n] || P[String(n)] || {};
      const frames = [keys[n], ...((keys.extra || {})[n] || [])].map((f) => ({
        f, t: +(f / FPS).toFixed(2),
        wide: shots[`wide:${f}`], vertical: shots[`vertical:${f}`],
      }));
      const cast = [...new Set(frames.flatMap((fr) => [...Object.keys(fr.wide.who), ...Object.keys(fr.vertical.who)]))];
      return { n, shot: pp.shot || '', action: pp.action || '', voice: pp.voice || '', sound: pp.sound || '', cast, frames };
    }),
  };
  const tpl = fs.readFileSync(path.join(HERE, 'qc-template.html'), 'utf8');
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  fs.writeFileSync(path.join(OUT, 'index.html'), tpl.replace('/*QC_DATA*/null', json).replace(/\{\{TITLE\}\}/g, data.title.replace(/[<>&"]/g, '')));
  console.log(`wrote ${path.relative(process.cwd(), path.join(OUT, 'index.html'))} (${data.panels.length} panels)`);
})();
