// Renders marketing/src/*.html → marketing/*.png at their exact canvas size.
// Needs puppeteer-core (not a dependency of the website):  npm i -D puppeteer-core
// Usage:  node marketing/render.js marketing
// Uses the installed Google Chrome; change executablePath below if Chrome is elsewhere.
const puppeteer = require('puppeteer-core');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const root = process.argv[2];
const src = path.join(root, 'src');
(async () => {
  const b = await puppeteer.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
  const p = await b.newPage();
  p.on('pageerror', (e) => console.log('PAGEERROR', e.message));
  for (const f of fs.readdirSync(src).filter((x) => x.endsWith('.html')).sort()) {
    await p.setViewport({ width: 1700, height: 2000, deviceScaleFactor: 1 });
    await p.goto(pathToFileURL(path.join(src, f)).href, { waitUntil: 'networkidle0' });
    await p.evaluate(() => document.fonts.ready);
    const el = await p.$('.canvas');
    const box = await el.boundingBox();
    // any text spilling outside its canvas?
    const overflow = await p.evaluate(() => {
      const c = document.querySelector('.canvas').getBoundingClientRect();
      return [...document.querySelectorAll('.canvas *')].filter((n) => {
        const r = n.getBoundingClientRect();
        return r.width && !n.closest('.court-lines, .shuttle') && (r.right > c.right + 1 || r.bottom > c.bottom + 1 || r.left < c.left - 1);
      }).map((n) => n.className || n.tagName).slice(0, 5);
    });
    const out = path.join(root, f.replace('.html', '.png'));
    await el.screenshot({ path: out });
    const font = await p.evaluate(() => getComputedStyle(document.body).fontFamily + ' loaded=' + document.fonts.check('700 20px "Be Vietnam Pro"'));
    console.log(`${f.replace('.html', '.png')}  ${box.width}x${box.height}  ${Math.round(fs.statSync(out).size / 1024)}KB  ${overflow.length ? 'OVERFLOW: ' + overflow.join(',') : 'ok'}  ${font.split(' loaded=')[1] === 'true' ? '' : '(font fallback!)'}`);
  }
  await b.close();
})();
