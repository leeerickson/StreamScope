// Renders a small preview picture of every theme for the theme picker (web/preview-<theme>.jpg).
// Run after changing a theme's look:  (cd web && python3 -m http.server 8077) & node tools/make-theme-previews.js
// Needs Node with Playwright, and Python 3 with Pillow (to shrink the pictures).
const { chromium } = require('playwright');
const { execFileSync } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os');
(async () => {
  const web = path.join(__dirname, '..', 'web'), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ssprev-'));
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
  await p.addInitScript(() => { const L = []; window.chrome = { webview: { addEventListener: (n, f) => L.push(f), postMessage: m => {
    if (m.type === 'ready') setTimeout(() => L.forEach(f => f({ data: { type: 'init', settings: { layout: 'data' } } })), 0); } } }; });
  await p.goto('http://127.0.0.1:8077/index.html'); await p.waitForTimeout(1500);
  const ids = await p.evaluate(() => {
    // sample figures and graph lines, so the preview isn't empty
    for (let i = 0; i < 120; i++) { const t = i / 9; charts.net.push([5.2 + Math.sin(t) * .6, 4.7 + Math.sin(t) * .6]); charts.fps.push([59.9, 0]);
      charts.rtt.push([160 + 25 * Math.sin(t * 2), 12]); charts.loud.push([-23 + 3 * Math.sin(t * 1.5), -23.5]); charts.health.push([94, null]); }
    const set = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
    set('kBitrate', '5.24 Mbps'); set('kFps', '59.9'); set('kRtt', '162 ms'); set('kLoss', '0.00%'); set('kDrop', '0.01%');
    set('score', '94'); set('scoreLabel', 'Healthy'); set('scoreState', 'Playing'); set('picqNum', '88'); set('picqLabel', 'Good');
    const arc = document.getElementById('gaugeArc'); if (arc) { arc.style.strokeDashoffset = 169.6 * .06; arc.style.stroke = 'var(--good)'; }
    return [...document.getElementById('themeSel').options].map(o => o.value);
  });
  for (const t of ids) {
    await p.evaluate(t => { applyTheme(t, false); document.querySelectorAll('.tip-pop, .pal-overlay').forEach(e => e.hidden = true); }, t);
    await p.waitForTimeout(700);
    await p.screenshot({ path: path.join(tmp, t + '.png') });
  }
  await b.close();
  execFileSync('python3', ['-I', '-c', `
import sys, glob, os
from PIL import Image
src, dst = sys.argv[1], sys.argv[2]
for f in glob.glob(os.path.join(src, '*.png')):
    im = Image.open(f).convert('RGB').resize((400, 225), Image.LANCZOS)
    im.save(os.path.join(dst, 'preview-' + os.path.basename(f)[:-4] + '.jpg'), quality=78, optimize=True, progressive=True)
`, tmp, web], { stdio: 'inherit' });
  console.log('Wrote', ids.length, 'previews to web/');
})();
