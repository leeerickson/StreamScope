'use strict';
// Wall display on a second monitor. The main StreamScope window sends a snapshot of everything once a second
// ({type:'wallData', d}); this page only draws it (no stream, no analysis), so it costs very little.
const host = window.chrome && window.chrome.webview ? window.chrome.webview : null;
const $ = s => document.querySelector(s);
const send = m => { try { host && host.postMessage(m); } catch { } };
const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
let D = null, lastAt = 0;

function css() {
  const g = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  return { good: g('--good'), warning: g('--warning'), critical: g('--critical'), muted: g('--text-muted'), grid: g('--grid'), text: g('--text-secondary'), fg: g('--text'), font: g('--font') || 'sans-serif', s3: g('--surface-3') };
}
// theme colours are read once per theme (each read forces a style recalculation)
let cssCache = null, cssKey;
function cssC() { if (!cssCache || cssKey !== render.theme) { cssCache = css(); cssKey = render.theme; } return cssCache; }
// only touch the page when the content changed (most of it is the same from one second to the next)
function setHtml(el, html) { if (el && el.__html !== html) { el.innerHTML = html; el.__html = html; } }
const lvlColor = (l, c) => l === 3 ? c.critical : l === 2 ? c.warning : l === 1 ? c.good : c.grid;
function fit(cv) {
  const r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  if (r.width < 2 || r.height < 2) return null;
  const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const x = cv.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, r.width, r.height);
  return { x, w: r.width, h: r.height };
}
function line(x, data, w, h, top, bottom, color, lw, mn, mx) {
  x.beginPath(); let on = false; const n = data.length;
  data.forEach((v, i) => { if (v == null || !isFinite(v)) { on = false; return; } const px = n > 1 ? w * i / (n - 1) : 0, py = top + (h - top - bottom) * (1 - (v - mn) / (mx - mn || 1)); on ? x.lineTo(px, py) : x.moveTo(px, py); on = true; });
  x.strokeStyle = color; x.lineWidth = lw; x.stroke();
}

// ------------------------------------------------------------ build once
function buildTiles() {
  const g = (id, label) => `<div class="card w-tile w-gauge" id="${id}"><svg viewBox="0 0 64 64"><circle class="gt" cx="32" cy="32" r="27"/><circle class="ga" cx="32" cy="32" r="27" style="stroke-dashoffset:169.6"/></svg><div class="num">—</div><div class="txt"><div class="l">${label}</div><div class="v">—</div><div class="s">&nbsp;</div><span class="w-noise" hidden></span></div></div>`;
  $('#wTiles').innerHTML = g('wHealth', 'Stream health') + g('wPicq', 'Picture quality') +
    [0, 1, 2, 3, 4].map(i => `<div class="card w-tile" id="wT${i}"><div class="l">—</div><div class="v">—</div><div class="s">&nbsp;</div><canvas></canvas></div>`).join('');
}
buildTiles();
$('#wClose').onclick = () => send({ type: 'wallClose' });
$('#wNext').onclick = () => send({ type: 'wallNext' });
document.addEventListener('keydown', e => { if (e.key === 'Escape' || e.key === 'w' || e.key === 'W') send({ type: 'wallClose' }); });

// ------------------------------------------------------------ render
function setGauge(el, g, score) {
  el.querySelector('.num').textContent = g.v;
  el.querySelector('.v').textContent = g.label || '—';
  el.querySelector('.s').textContent = g.state || ' ';
  const c = cssC(), a = el.querySelector('.ga'), n = score == null || isNaN(score) ? null : +score;
  a.style.strokeDashoffset = n == null ? 169.6 : 169.6 * (1 - n / 100);
  a.style.stroke = n == null ? c.muted : n >= 75 ? c.good : n >= 55 ? c.warning : c.critical;
}
function render() {
  if (!D) return;
  if (D.theme !== render.theme) {
    [...document.documentElement.classList].filter(k => k.startsWith('theme-')).forEach(k => document.documentElement.classList.remove(k));
    if (D.theme) document.documentElement.classList.add(D.theme);
    render.theme = D.theme;
  }
  const c = cssC();
  $('#wUrl').textContent = D.url || 'Nothing playing';
  // gauges and tiles
  setGauge($('#wHealth'), D.health, D.health.score);
  setGauge($('#wPicq'), D.picq, D.picq.score);
  const nb = $('#wPicq .w-noise');
  if (D.picq.noise != null) { nb.hidden = false; nb.textContent = 'Noise ' + D.picq.noise.toFixed(1); nb.dataset.lvl = D.picq.noise > 10 ? 'bad' : D.picq.noise > 6 ? 'warn' : 'good'; } else nb.hidden = true;
  D.tiles.forEach((t, i) => {
    const el = $('#wT' + i); if (!el) return;
    el.querySelector('.l').textContent = t.l; el.querySelector('.v').textContent = t.v; el.querySelector('.v').classList.toggle('long', t.v.length > 6); el.querySelector('.s').textContent = t.s || ' '; el.dataset.lvl = t.lvl;
    const g = fit(el.querySelector('canvas')), vals = (t.spark || []).filter(v => v != null);
    if (g && vals.length > 1) { const mn = Math.min(...vals), mx = Math.max(...vals); g.x.globalAlpha = 0.3; line(g.x, t.spark, g.w, g.h, 4, 2, c.text, 1.4, mn, mx === mn ? mn + 1 : mx); g.x.globalAlpha = 1; }
  });
  // timeline
  const st = fit($('#wStrip'));
  if (st) {
    const { x, w, h } = st, per = 1800 / w;
    for (let px = 0; px < w; px++) {
      let worst = 0; for (let s = Math.floor(px * per); s < Math.floor((px + 1) * per); s++) { const l = +D.strip[s] || 0; if (l > worst) worst = l; }
      if (worst) { x.fillStyle = lvlColor(worst, c); x.globalAlpha = worst === 1 ? 0.55 : 1; x.fillRect(px, 2, 1, h - 4); }
    }
    x.globalAlpha = 1; x.fillStyle = c.fg;
    for (const ago of D.events) x.fillRect(Math.round(w - ago / per), 0, 2, 5);
  }
  renderCharts(c); renderPath(); renderRadar(c); renderDial(c); renderAlerts(); renderCrawl(); renderUptime(c); renderHeat(c); renderLoud(c); renderLadder();
}
function renderCharts(c) {
  const box = $('#wCharts');
  if (box.children.length !== D.charts.length) box.innerHTML = D.charts.map((_, i) => `<div class="card w-card w-chart"><h3><span class="t"></span><span class="w-legend"></span><span class="w-now"></span></h3><canvas class="w-cv" id="wC${i}"></canvas></div>`).join('');
  D.charts.forEach((ch, i) => {
    const card = box.children[i];
    card.querySelector('.t').textContent = ch.title;
    setHtml(card.querySelector('.w-legend'), ch.series.map(s => `<span><i style="background:${s.color}"></i>${esc(s.name)}</span>`).join(''));
    const lastV = ch.series[0].data.filter(v => v != null).pop();
    card.querySelector('.w-now').textContent = lastV == null ? '' : lastV.toFixed(ch.decimals || 0) + (ch.unit || '');
    const g = fit(card.querySelector('canvas')); if (!g) return;
    const all = ch.series.flatMap(s => s.data).filter(v => v != null && isFinite(v));
    const fixed = !!(ch.fixedMin || ch.fixedMax);   // e.g. loudness −60…0, health 0…100
    let mn = fixed ? (ch.fixedMin || 0) : Math.min(0, ...all), mx = fixed ? (ch.fixedMax || 0) : Math.max(ch.minMax || 1, ...all) * 1.1;
    if (!all.length) { mn = ch.fixedMin || 0; mx = ch.fixedMax || 1; }
    const { x, w, h } = g;
    x.strokeStyle = c.grid; x.lineWidth = 1; x.fillStyle = c.muted; x.font = '11px ' + c.font;
    for (let k = 0; k <= 4; k++) { const y = 4 + (h - 22) * k / 4; x.beginPath(); x.moveTo(36, y); x.lineTo(w, y); x.stroke(); x.fillText((mx - (mx - mn) * k / 4).toFixed(mx - mn < 10 ? 1 : 0), 0, y + 4); }
    x.fillText('−10 min', 36, h - 4); x.textAlign = 'right'; x.fillText('now', w, h - 4); x.textAlign = 'left';
    x.save(); x.translate(36, 0);
    ch.series.forEach((s, j) => line(x, s.data, w - 36, h, 4, 18, s.color || (j ? '#d95926' : '#3987e5'), j ? 1.4 : 2.2, mn, mx));
    x.restore();
  });
}
function renderPath() {
  setHtml($('#wPath'), D.path.map((n, i) => `${i ? '<span class="k"></span>' : ''}<div class="n" data-lvl="${n.lvl}" title="${esc(n.text)}"><span class="d"></span><span class="nm">${esc(n.name)}</span><span class="tx">${esc(n.text)}</span></div>`).join(''));
}
function renderRadar(c) {
  const g = fit($('#wRadar')); if (!g) return;
  const { x, w, h } = g, cx = w / 2, cy = h / 2 + 4, R = Math.min(w / 2 - 44, h / 2 - 16), n = 5;
  const pt = (i, r) => [cx + Math.sin(i / n * 2 * Math.PI) * R * r, cy - Math.cos(i / n * 2 * Math.PI) * R * r];
  x.strokeStyle = c.grid; x.lineWidth = 1;
  for (const r of [0.33, 0.66, 1]) { x.beginPath(); for (let i = 0; i <= n; i++) { const [px, py] = pt(i % n, r); i ? x.lineTo(px, py) : x.moveTo(px, py); } x.stroke(); }
  x.fillStyle = c.muted; x.font = '11px ' + c.font; x.textAlign = 'center'; x.textBaseline = 'middle';
  ['Sharpness', 'Noise', 'Blocking', 'Levels', 'Combing'].forEach((nm, i) => { const [px, py] = pt(i, 1.25); x.fillText(nm, px, py); });
  if (!D.radar) { x.fillText('picture checks not running', cx, cy); return; }
  const worst = Math.min(...D.radar.map(a => a[1])), col = worst < 0.4 ? c.critical : worst < 0.65 ? c.warning : c.good;
  x.beginPath(); D.radar.forEach((a, i) => { const [px, py] = pt(i, Math.max(0.04, a[1])); i ? x.lineTo(px, py) : x.moveTo(px, py); }); x.closePath();
  x.fillStyle = col; x.globalAlpha = 0.25; x.fill(); x.globalAlpha = 1; x.strokeStyle = col; x.lineWidth = 2; x.stroke();
}
function renderDial(c) {
  const g = fit($('#wDial')); if (!g) return;
  const { x, w, h } = g, v = D.drift, cx = w / 2, cy = h - 22, R = Math.min(w / 2 - 14, h - 34), MAX = 200;
  const ang = ms => Math.PI + (Math.max(-MAX, Math.min(MAX, ms)) + MAX) / (2 * MAX) * Math.PI;
  const arc = (a, b, col) => { x.beginPath(); x.arc(cx, cy, R, ang(a), ang(b)); x.strokeStyle = col; x.lineWidth = 10; x.stroke(); };
  arc(-200, -120, c.critical); arc(-120, -40, c.warning); arc(-40, 40, c.good); arc(40, 120, c.warning); arc(120, 200, c.critical);
  x.fillStyle = c.fg; x.font = '600 14px ' + c.font; x.textAlign = 'center';
  x.fillText(v == null ? 'measuring' : `${v >= 0 ? '+' : ''}${Math.round(v)} ms`, cx, h - 4);
  if (v == null) return;
  const a = ang(v); x.beginPath(); x.moveTo(cx, cy); x.lineTo(cx + Math.cos(a) * (R - 6), cy + Math.sin(a) * (R - 6)); x.strokeStyle = c.fg; x.lineWidth = 3; x.stroke();
  x.beginPath(); x.arc(cx, cy, 5, 0, 2 * Math.PI); x.fillStyle = c.fg; x.fill();
}
function renderAlerts() {
  setHtml($('#wAlerts'), D.alerts.length ? D.alerts.map(a => `<div class="a ${a.sev}">${a.cat ? esc(a.cat) + ' · ' : ''}${esc(a.t)}</div>`).join('') : `<div class="ok">${D.playing ? 'No active alerts' : 'Nothing playing'}</div>`);
  setHtml($('#wLog'), D.log.map(l => `<li class="${l.sev}"><time>${esc(l.t)}</time>${esc(l.text)}</li>`).join(''));
}
function renderUptime(c) {
  $('#wUpH').textContent = `Today · availability ${D.avail} · ${D.outages} outage${D.outages === 1 ? '' : 's'}`;
  const g = fit($('#wUptime')); if (!g) return;
  const { x, w, h } = g, per = 1440 / w, m = D.uptime;
  x.fillStyle = c.grid; x.fillRect(0, 4, w, h - 22);
  for (let px = 0; px < w; px++) { let worst = 0; for (let i = Math.floor(px * per); i < Math.floor((px + 1) * per) && i < m.length; i++) { const l = +m[i] || 0; if (l > worst) worst = l; } if (worst) { x.fillStyle = lvlColor(worst, c); x.fillRect(px, 4, 1, h - 22); } }
  x.fillStyle = c.muted; x.font = '11px ' + c.font; x.textAlign = 'center';
  for (const hr of [0, 6, 12, 18, 24]) x.fillText(String(hr).padStart(2, '0') + ':00', Math.min(w - 18, Math.max(18, w * hr / 24)), h - 3);
  x.fillStyle = c.fg; x.fillRect(w * D.cur / 1440, 0, 2, h - 18);
}
function renderHeat(c) {
  const g = fit($('#wHeat')); if (!g) return;
  const { x, w, h } = g, L = 40, cw = (w - L) / 24, ch = (h - 16) / 7, max = Math.max(1, ...D.heat.flatMap(d => d.hrs));
  x.font = '11px ' + c.font; x.textBaseline = 'middle';
  D.heat.forEach((d, r) => {
    x.fillStyle = c.muted; x.textAlign = 'left'; x.fillText(d.label, 0, r * ch + ch / 2);
    d.hrs.forEach((n, hr) => { x.fillStyle = n ? c.critical : c.grid; x.globalAlpha = n ? 0.25 + 0.75 * n / max : 1; x.fillRect(L + hr * cw + 1, r * ch + 1, cw - 2, ch - 2); x.globalAlpha = 1; });
  });
  x.fillStyle = c.muted; x.textAlign = 'center';
  for (const hr of [0, 6, 12, 18]) x.fillText(String(hr).padStart(2, '0'), L + hr * cw + cw / 2, h - 6);
}
function renderLoud(c) {
  const L = D.loud; $('#wLoudH').textContent = `Loudness · 10 min · ${L.name} ${L.target} LUFS`;
  const g = fit($('#wLoud')); if (!g) return;
  const { x, w, h } = g, lo = L.target - 25, hi = L.target + 6, Y = v => 4 + (h - 22) * (1 - (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo));
  x.fillStyle = c.good; x.globalAlpha = 0.1; x.fillRect(0, Y(L.target + 3), w, Y(L.target - 3) - Y(L.target + 3));
  x.globalAlpha = 0.25; x.fillRect(0, Y(L.target + L.tol), w, Y(L.target - L.tol) - Y(L.target + L.tol)); x.globalAlpha = 1;
  line(x, L.data.map(v => v == null ? null : Math.max(lo, Math.min(hi, v))), w, h, 4, 18, c.fg, 2, lo, hi);
  const last = L.data.filter(v => v != null).pop();
  x.fillStyle = c.muted; x.font = '11px ' + c.font; x.textAlign = 'left'; x.fillText(last != null ? `${last.toFixed(1)} LUFS now` : 'no programme sound', 0, h - 3);
}
function renderLadder() {
  const card = $('#wLadderCard'), L = D.ladder;
  if (!L) { setHtml($('#wLadder'), '<div class="f">Single quality level (or not HLS)</div>'); return; }
  const top = L.top || 1, bps = b => b >= 1e6 ? (b / 1e6).toFixed(2) + ' Mbps' : Math.round(b / 1e3) + ' kbps';
  setHtml($('#wLadder'), L.rows.map(r => `<div class="r${r.cur ? ' cur' : ''}${r.bad ? ' bad' : ''}" title="${esc(r.why || '')}"><span>${r.cur ? '▶ ' : ''}${esc(r.n)}</span><span class="b"><i style="width:${Math.max(6, Math.round(100 * r.bw / top))}%"></i></span><span class="bw">${bps(r.bw)}</span></div>`).join('')
    + (L.sw != null ? `<div class="f">${L.sw} quality switch${L.sw === 1 ? '' : 'es'} this session</div>` : ''));
  card.hidden = false;
}

// ------------------------------------------------------------ crawl along the bottom
// Active alerts first (red before amber, then the longest-running), each with how long it has lasted; then the key
// figures. It scrolls continuously (two copies side by side, so it loops without a gap); the content is only rebuilt
// when the alerts or figures change, and the timers tick in place. With reduced motion it stands still.
const CR = { x: 0, half: 0, key: '', last: 0, still: matchMedia('(prefers-reduced-motion: reduce)').matches };
const crClock = s => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`; };
function crawlItems() {
  const al = D.alerts.slice().sort((a, b) => (a.sev === 'bad' ? 0 : 1) - (b.sev === 'bad' ? 0 : 1) || (a.since || 0) - (b.since || 0));
  const items = al.map(a => `<span class="cr-a ${a.sev === 'bad' ? '' : 'warn'}"><i></i><em>${a.sev === 'bad' ? 'ALERT' : 'WARNING'}</em>${a.cat ? esc(a.cat) + ' · ' : ''}${esc(a.t)}${a.since ? ` <b class="cr-age" data-s="${a.since}"></b>` : ''}</span>`);
  if (!al.length) items.push(`<span class="cr-ok">${D.playing ? '✓ All clear · no active alerts' : 'Nothing playing'}</span>`);
  const v = (k, val, lvl) => `<span><b class="cr-k">${esc(k)}</b><b class="cr-v ${lvl || ''}">${esc(val)}</b></span>`;
  if (D.playing) {
    items.push(v('Stream health', `${D.health.v} ${D.health.label}`.trim(), D.health.score < 50 ? 'bad' : D.health.score < 75 ? 'warn' : ''));
    if (D.picq && D.picq.score != null) items.push(v('Picture quality', `${D.picq.v} ${D.picq.label}`.trim()));
    D.tiles.forEach(t => items.push(v(t.l, t.v, t.lvl)));
  }
  if (D.avail && D.avail !== '—') items.push(v('Availability today', `${D.avail} · ${D.outages} outage${D.outages === 1 ? '' : 's'}`));
  const ev = D.log && D.log.find(l => l.sev !== 'info');
  if (ev) items.push(v('Last event ' + ev.t, ev.text, ev.sev === 'bad' ? 'bad' : ev.sev === 'warn' ? 'warn' : ''));
  if (D.url) items.push(v('Watching', D.url));
  return { html: items.join(''), red: al.some(a => a.sev === 'bad'), n: al.length };
}
function renderCrawl() {
  const { html, red, n } = crawlItems(), lab = $('#wCrawlLab'), tr = $('#wCrawlTrack'), win = $('#wCrawlWin');
  lab.className = 'w-crawl-lab' + (red ? ' bad' : n ? ' warn' : '');
  lab.textContent = n ? `${n} ACTIVE ALERT${n > 1 ? 'S' : ''}` : 'ALL CLEAR';
  if (html !== CR.key) {
    CR.key = html;
    tr.innerHTML = `<div style="display:flex">${html}</div>`;
    const one = tr.firstElementChild.offsetWidth || 1, reps = Math.max(1, Math.ceil(win.clientWidth / one));
    const unit = html.repeat(reps);
    tr.innerHTML = CR.still ? html : unit + unit;
    CR.half = CR.still ? 0 : one * reps;
    if (CR.half) CR.x = -((-CR.x) % CR.half);
    else { CR.x = 0; tr.style.transform = ''; }
  }
  const now = Date.now();
  tr.querySelectorAll('.cr-age').forEach(b => { b.textContent = crClock((now - +b.dataset.s) / 1000); });
}
function crawlFrame(t) {
  const dt = CR.last ? Math.min(100, t - CR.last) : 0; CR.last = t;
  if (CR.half) {
    CR.x -= dt * Math.max(70, innerWidth / 18) / 1000;   // about 18 s to cross the screen
    if (-CR.x >= CR.half) CR.x += CR.half;
    $('#wCrawlTrack').style.transform = `translate3d(${CR.x.toFixed(1)}px,0,0)`;
  }
  requestAnimationFrame(crawlFrame);
}
requestAnimationFrame(crawlFrame);
window.addEventListener('resize', () => { CR.key = ''; });

// ------------------------------------------------------------ messages, clock, staleness
if (host) host.addEventListener('message', e => {
  const m = e.data; if (!m || m.type !== 'wallData') return;
  D = m.d; lastAt = Date.now(); $('#wWait').hidden = true;
  renderSoon();
});
// one pending frame at most: while the window is minimised, frames don't run and one data message arrives every second
let renderPending = 0;
function renderSoon() { if (!renderPending) renderPending = requestAnimationFrame(() => { renderPending = 0; render(); }); }
setInterval(() => {
  $('#wClock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  if (D && Date.now() - lastAt > 5000) { $('#wWait').hidden = false; $('#wWait').textContent = 'Waiting for StreamScope…'; }
}, 1000);
window.addEventListener('resize', renderSoon);
send({ type: 'wallReady' });
