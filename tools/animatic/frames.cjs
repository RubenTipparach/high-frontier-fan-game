const { chromium } = require('playwright');
const fs = require('fs');
(async () => {
  const [, , url, out, fps, from, to, only] = process.argv;
  fs.mkdirSync(out, { recursive: true });
  const b = await chromium.launch(); const p = await b.newPage({ viewport: process.env.VERT ? { width: 1080, height: 1920 } : { width: 1280, height: 720 } });
  p.on('pageerror', e => { console.log('ERR', e.stack); process.exit(1); });
  await p.goto(url); await p.waitForFunction(() => window.ready === true, null, { timeout: 25000 });
  await p.evaluate(() => Promise.all([...document.images, ...document.querySelectorAll('image')].map(i => i.decode ? i.decode().catch(() => {}) : 0)));
  const list = only ? only.split(',').map(Number) : [...Array(+to - +from).keys()].map(i => i + +from);
  for (const i of list) {
    await p.evaluate((t) => window.renderFrame(t), i / +fps);
    await p.screenshot({ path: `${out}/${String(i).padStart(5, '0')}.jpg`, type: 'jpeg', quality: 90 });
  }
  await b.close();
})();
