// Export rooms of Pale-Blue-Dot's station-interiors mockup to .glb (with the
// mockup's own camera as a node), via a patched copy served by request interception.
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
const [, , base, out, ...jobs] = process.argv;   // jobs: ring:dining module:lab station:all
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const src = fs.readFileSync(path.join(base, 'station-interiors.html'), 'utf8')
    .replace('const built = {};', 'const built = {}; window.__pbd = {built, show, cam: () => cam, placeCam, get cur() { return cur; }};')
    .replace('</script>\n', '</script>\n<script src="https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/exporters/GLTFExporter.js"></script>\n');
  const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const p = await b.newPage({ viewport: { width: 1280, height: 800 } });
  p.on('pageerror', e => console.log('ERR', e.message));
  await p.route('**/station-interiors.html', r => r.fulfill({ body: src, contentType: 'text/html' }));
  await p.goto('http://localhost:8140/station-interiors.html#station'); await p.waitForTimeout(3000);
  for (const job of jobs) {
    const [view, room] = job.split(':');
    const sel = { ring: '#rroom', module: '#fit', station: '#look' }[view];
    await p.evaluate(v => window.__pbd.show(v), view); await p.waitForTimeout(1500);
    await p.selectOption(sel, room); await p.waitForTimeout(3000);
    const b64 = await p.evaluate(() => new Promise((ok, no) => {
      const P = window.__pbd, scene = P.cur.scene; P.placeCam();
      const c = P.cam().clone(); c.name = 'pbd_cam'; c.aspect = 16 / 9; c.updateProjectionMatrix();
      scene.add(c); scene.updateMatrixWorld(true);
      new THREE.GLTFExporter().parse(scene, buf => {
        scene.remove(c);
        const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
        ok(btoa(s));
      }, { binary: true, embedImages: true, onlyVisible: true, maxTextureSize: 1024 });
    }));
    const f = path.join(out, `${view}-${room}.glb`); fs.writeFileSync(f, Buffer.from(b64, 'base64'));
    console.log(f, (fs.statSync(f).size / 1e6).toFixed(1), 'MB');
  }
  await b.close();
})();
