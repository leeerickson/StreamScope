'use strict';
// ============================================================================================================
// At-a-glance displays, all drawn from data StreamScope already collects:
//  health timeline strip (30 min) · sparklines in the tiles · quality ladder · signal-path diagram · picture radar ·
//  loudness ribbon (10 min) · lip-sync dial · alert heat map (7 days × 24 h) · today's uptime bar · wall mode ·
//  day summary card.
// CPU: one tick a second; each drawing is redrawn only when it is on screen and its data changed (no animation loops).
// ============================================================================================================

const V = {
  strip: new Uint8Array(1800), stripT: new Float64Array(1800), stripI: 0,   // 30 min, one level per second
  spark: {},          // tile id -> number[] (last 120 s)
  loud: [],           // short-term loudness, last 600 s
  keys: {},           // drawing -> last data key
  min: { key: '', mon: 0, down: 0 }, lastDay: null
};
const vizVisible = el => !!el && el.offsetParent !== null && !el.closest('.collapsed') && !uiPaused();
const vizCss = () => cssColors();
const vizLvlColor = (l, c) => l === 3 ? c.critical : l === 2 ? c.warning : l === 1 ? c.good : c.grid;

// ------------------------------------------------------------ elements
(function vizBuild() {
  // 1. health timeline strip (under the tiles)
  const strip = document.createElement('div');
  strip.className = 'viz-strip'; strip.id = 'vizStrip';
  strip.innerHTML = '<span class="viz-strip-l">30 min</span><canvas></canvas><span class="viz-strip-r">now</span>';
  // home: under the tiles in the Video view (the tiles may already sit in the Data view when this runs)
  const kp = document.querySelector('.kpis'), ph = typeof homes !== 'undefined' && homes.get(kp);
  if (ph) ph.after(strip); else kp.after(strip);
  strip.querySelector('canvas').addEventListener('mousemove', e => {
    const c = e.currentTarget, r = c.getBoundingClientRect(), f = (e.clientX - r.left) / r.width;
    const ago = Math.round((1 - f) * 1800), i = (V.stripI - 1 - ago + 3600) % 1800, l = V.strip[i];
    const evs = pro.events.filter(ev => ev.sev !== 'info' && Math.abs((Date.now() - ev.t) / 1000 - ago) < 1800 / r.width * 2).map(ev => ev.text);
    c.title = `${ago < 60 ? ago + ' s' : Math.round(ago / 60) + ' min'} ago: ${['not playing', 'OK', 'warning', 'problem'][l]}${evs.length ? '\n' + evs.join('\n') : ''}`;
  });
  // 2. sparklines behind the tile numbers
  for (const id of ['kBitrate', 'kFps', 'kRtt', 'kLoss', 'kDrop']) {
    const k = document.getElementById(id); if (!k) continue;
    const c = document.createElement('canvas'); c.className = 'kpi-spark'; c.dataset.for = id;
    k.closest('.kpi').appendChild(c);
  }
  // 3. quality ladder (Delivery panel)
  const dl = document.querySelector('.card[data-sec="Delivery"] > h3');
  if (dl) dl.insertAdjacentHTML('afterend', '<div class="viz-ladder" id="vizLadder" hidden></div>');
  // 4. signal path (its own panel, near the top)
  const sp = document.createElement('section');
  sp.className = 'card viz-path-card'; sp.dataset.sec = 'Signal path';
  sp.innerHTML = '<h3>Signal path</h3><div class="viz-path" id="vizPath"></div>';
  const ev = document.querySelector('.card[data-sec="Events"]');
  (ev && ev.parentElement ? ev : document.getElementById('pane-stats').firstElementChild).after(sp);
  // 5. picture radar, 6. loudness ribbon, 7. lip-sync dial
  const add = (sec, html) => { const h = document.querySelector(`.card[data-sec="${sec}"] > h3`); if (h) h.insertAdjacentHTML('afterend', html); };
  add('Picture', '<canvas class="viz-radar" id="vizRadar" title="Picture radar: the further out, the better (sharpness, noise, blocking, levels, combing)"></canvas>');
  add('Audio compliance', '<canvas class="viz-ribbon" id="vizRibbon" title="Short-term loudness over the last 10 minutes; the band is the target ± tolerance"></canvas>');
  add('Encoding', '<canvas class="viz-dial" id="vizDial" title="A/V timing drift since the stream started (lip sync): green within ±40 ms, red beyond ±120 ms"></canvas>');
  // 8. heat map, 9. uptime bar, 12. day summary (Service panel)
  const svc = document.querySelector('.card[data-sec="Service"]');
  if (svc) svc.insertAdjacentHTML('beforeend', `
    <div class="viz-sub">Today (each minute)</div><canvas class="viz-uptime" id="vizUptime" title="Today, minute by minute: green playing, amber brief trouble, red down, grey not monitored"></canvas>
    <div class="viz-sub">Alerts per hour, last 7 days</div><canvas class="viz-heat" id="vizHeat"></canvas>
    <div class="viz-actions"><button class="btn ghost small" id="btnDaySum">Day summary</button></div>`);
  // 10. wall mode button
  const wb = document.createElement('button');
  wb.id = 'btnWall'; wb.className = 'btn ghost'; setIcon(wb, 'monitor-up'); wb.setAttribute('aria-label', 'Wall display');
  wb.title = 'Wall display: the figures, graphs and charts full screen on your second monitor (W). With one monitor, or on the Mac, the key figures fill this window instead.';
  (document.getElementById('btnKiosk') || document.getElementById('btnLayout')).after(wb);
  wb.onclick = () => vizWallToggle();
  const wall = document.createElement('div'); wall.id = 'vizWall'; wall.hidden = true;
  wall.innerHTML = '<div class="vw-body" id="vwBody"></div><div class="w-crawl" id="vwCrawl"><span class="w-crawl-lab">LIVE</span><div class="w-crawl-win"><div class="w-crawl-track"></div></div></div>';
  document.body.appendChild(wall);
  document.getElementById('btnDaySum') && (document.getElementById('btnDaySum').onclick = () => vizSummary(qDay(), true));
})();

// place the strip and the Signal path panel in the Data view
const _vizApply = applyLayout;
applyLayout = function () {
  _vizApply();
  vizPlace();
};
function vizPlace() {
  const strip = document.getElementById('vizStrip');
  if (document.body.classList.contains('dash')) {
    moveTo(strip, document.getElementById('dashTop'));
    document.getElementById('dashTop').insertBefore(strip, document.querySelector('#dashTop .dash-mid'));
    const cards = document.getElementById('slotCards'), sp = document.querySelector('.card[data-sec="Signal path"]'), ev = document.querySelector('.card[data-sec="Events"]');
    moveTo(sp, cards);
    if (!(typeof arrange !== 'undefined' && arrange.order.includes('card:Signal path'))) { if (ev && ev.parentElement === cards) ev.after(sp); }
    if (typeof applyOrder === 'function') applyOrder();
  }
}
if (document.body.classList.contains('dash')) vizPlace();

// ------------------------------------------------------------ data: once a second
function vizLevel() {
  if (!st.mode || st.userStopped) return 0;
  if (metrics.inStall) return 3;
  let w = 0;
  for (const r of RULES) { const a = pro.active[r.id]; if (a && a.on) { if (r.sev === 'bad') return 3; w = 2; } }
  if (metrics.score != null && metrics.score < 55) return 3;
  if (w || (metrics.score != null && metrics.score < 75)) return 2;
  return 1;
}
function vizParse(id) {
  const el = document.getElementById(id); if (!el) return null;
  const t = el.textContent, v = parseFloat(t.replace(/[^0-9.\-]/g, ''));
  if (!isFinite(v)) return null;
  return /Gbps/.test(t) ? v * 1000 : /kbps/.test(t) ? v / 1000 : /bps/.test(t) && !/Mbps/.test(t) ? v / 1e6 : v;
}
function vizDayStats(lvl) {
  const day = qToday();
  if (lvl && metrics.score != null) {
    day.hSum = (day.hSum || 0) + metrics.score; day.hN = (day.hN || 0) + 1;
    if (day.hMin == null || metrics.score < day.hMin) { day.hMin = metrics.score; day.hMinT = Date.now(); }
  }
  const pq = typeof qPicScore === 'function' && pic.enabled ? qPicScore() : null;
  if (lvl && pq && pq.v != null) { day.pqSum = (day.pqSum || 0) + pq.v; day.pqN = (day.pqN || 0) + 1; }
  if (lvl) day.host = (() => { try { return new URL(st.url).host || st.url; } catch { return st.url; } })();
  // uptime by minute: '.' not monitored, '1' playing, '2' brief trouble, '3' down for 5 s or more
  const now = new Date(), mk = qDay() + now.getHours() * 60 + now.getMinutes();
  if (V.min.key && V.min.key !== mk) vizMinuteDone();
  V.min.key = mk;
  if (lvl) { V.min.mon++; if (lvl === 3 && (metrics.inStall || !(metrics.last && metrics.last.connected))) V.min.down++; }
}
function vizMinuteDone() {
  const k = V.min.key, day = QS.days[k.slice(0, 10)];
  if (day && V.min.mon) {
    const idx = +k.slice(10); let m = day.m || '.'.repeat(1440);
    m = m.slice(0, idx) + (V.min.down >= 5 ? '3' : V.min.down ? '2' : '1') + m.slice(idx + 1);
    day.m = m;
  }
  V.min.mon = 0; V.min.down = 0;
}
// alerts per hour (heat map) and per category (day summary)
const VH = { map: (() => { try { return JSON.parse(localStorage.getItem('ss-alertmap') || '{}'); } catch { return {}; } })() };
const _vizRaise = raiseAlert;
raiseAlert = function (r) {
  try {
    const k = qDay(), h = new Date().getHours();
    (VH.map[k] || (VH.map[k] = Array(24).fill(0)))[h]++;
    const keys = Object.keys(VH.map).sort(); while (keys.length > 8) delete VH.map[keys.shift()];
    try { localStorage.setItem('ss-alertmap', JSON.stringify(VH.map)); } catch { }
    const day = qToday(); day.alerts = (day.alerts || 0) + 1; (day.cats || (day.cats = {}))[r.cat] = (day.cats[r.cat] || 0) + 1;
  } catch { }
  return _vizRaise.apply(this, arguments);
};

function vizTick() {
  const lvl = vizLevel();
  V.strip[V.stripI] = lvl; V.stripT[V.stripI] = Date.now(); V.stripI = (V.stripI + 1) % 1800;
  for (const id of Object.keys(V.spark).length ? Object.keys(V.spark) : ['kBitrate', 'kFps', 'kRtt', 'kLoss', 'kDrop']) {
    const a = V.spark[id] || (V.spark[id] = []);
    a.push(lvl ? vizParse(id) : null); if (a.length > 120) a.shift();
    a.seq = (a.seq || 0) + 1;   // the key below: once full, the length stays 120 while the line moves on
  }
  V.loud.push(lvl && audioStats.active() && isFinite(audioStats.shortTerm) && audioStats.shortTerm > -70 ? audioStats.shortTerm : null); if (V.loud.length > 600) V.loud.shift();
  vizDayStats(lvl);
  // a new day: the summary of the day that ended is saved by itself (when it was monitored for 10 minutes or more)
  const today = qDay();
  if (V.lastDay && V.lastDay !== today) { const d = QS.days[V.lastDay]; if (d && d.mon >= 600) vizSummary(V.lastDay, false); }
  V.lastDay = today;
  vizDraw();
}
setInterval(vizTick, 1000);

// ------------------------------------------------------------ drawing
function vizDraw() {
  const c = vizCss();
  // 1. strip
  const sc = document.querySelector('#vizStrip canvas');
  if (vizVisible(sc)) {
    const g = fitCanvas(sc);
    if (g) {
      const { x, w, h } = g, per = 1800 / w;
      for (let px = 0; px < w; px++) {
        let worst = 0;
        for (let s = Math.floor(px * per); s < Math.floor((px + 1) * per); s++) { const l = V.strip[(V.stripI + s) % 1800]; if (l > worst) worst = l; }
        if (!worst) continue;
        x.fillStyle = vizLvlColor(worst, c); x.globalAlpha = worst === 1 ? 0.55 : 0.95; x.fillRect(px, 2, 1, h - 4);
      }
      x.globalAlpha = 1; x.fillStyle = c.text;
      const now = Date.now();
      for (const ev of pro.events) {
        if (ev.sev === 'info') continue;
        const ago = (now - ev.t) / 1000; if (ago > 1800) continue;
        const px = Math.round(w - ago / per); x.fillRect(px, 0, 1.5, 4);
      }
    }
  }
  // 2. sparklines
  for (const cv of document.querySelectorAll('.kpi-spark')) {
    const a = V.spark[cv.dataset.for]; if (!a || !vizVisible(cv)) continue;
    const vals = a.filter(v => v != null);
    const key = a.seq + '|' + c.text;
    if (V.keys[cv.dataset.for] === key && cv.width) continue; V.keys[cv.dataset.for] = key;
    const g = fitCanvas(cv); if (!g || vals.length < 2) continue;
    const { x, w, h } = g, mn = Math.min(...vals), mx = Math.max(...vals), span = mx - mn || Math.abs(mx) || 1;
    x.beginPath();
    a.forEach((v, i) => { if (v == null) return; const px = w * (i + 120 - a.length) / 119, py = h - 2 - (h - 4) * (v - mn) / span; i && a[i - 1] != null ? x.lineTo(px, py) : x.moveTo(px, py); });
    x.strokeStyle = c.text; x.globalAlpha = 0.35; x.lineWidth = 1.2; x.stroke(); x.globalAlpha = 1;
  }
  vizLadder(); vizPath(); vizRadar(c); vizRibbon(c); vizDial(c); vizUptime(c); vizHeat(c);
  if (document.body.classList.contains('wall')) vizWallUpdate();
}

// 3. quality ladder
/** Quality levels for the ladder: [{n, bw, cur, bad, why}], plus switches; null without several levels. */
function vizLadderData() {
  if (typeof Q === 'undefined') return null;
  const d = Q.d, vs = [...(d.variants || [])].sort((a, b) => b.bw - a.bw);
  if (vs.length < 2) return null;
  let cur = d.mediaUrl;
  try { const h = hlsS.hls; if (st.mode === 'hls' && h && h.levels[h.currentLevel]) { const u = h.levels[h.currentLevel].url; cur = Array.isArray(u) ? u[0] : u; } } catch { }
  const res = (d.varRound && d.varRound.results) || [], top = vs[0].bw || 1;
  const name = v => v.res ? v.res.split('x')[1] + 'p' : fmt.bps(v.bw);
  const rows = vs.map(v => { const r = res.find(x => x.name === name(v)); return { n: name(v), bw: v.bw, cur: v.url === cur, bad: r && !r.ok, why: r && !r.ok ? r.why : '' }; });
  const sw = st.mode === 'hls' ? Math.max(0, (hlsS.last.switches || 1) - 1) : null;
  return { rows, sw, top };
}
function vizLadder() {
  const el = document.getElementById('vizLadder'); if (!el) return;
  const L = vizLadderData();
  if (!L) { if (!el.hidden) el.hidden = true; return; }
  const { rows, sw, top } = L;
  const key = JSON.stringify(rows) + sw;
  if (V.keys.ladder === key) return; V.keys.ladder = key;
  el.hidden = false;
  el.innerHTML = rows.map(r => `<div class="vl-row${r.cur ? ' cur' : ''}${r.bad ? ' bad' : ''}" title="${esc(r.n)} · ${fmt.bps(r.bw)}${r.bad ? ' · ' + esc(r.why) : ''}${r.cur ? ' · playing now' : ''}">
    <span class="vl-name">${r.cur ? '▶ ' : ''}${esc(r.n)}</span><span class="vl-bar"><i style="width:${Math.max(6, Math.round(100 * r.bw / top))}%"></i></span><span class="vl-bw">${fmt.bps(r.bw)}</span></div>`).join('')
    + (sw != null ? `<div class="vl-foot">${sw} quality switch${sw === 1 ? '' : 'es'} this session</div>` : '');
}

// 4. signal path
const VIZ_PATH = [
  ['Source', 'What the camera / encoder input sends: picture and sound content', ['black', 'frozen', 'bars', 'silence', 'tone', 'chan', 'phase', 'flash']],
  ['Encoder', 'How it is encoded: keyframes, timestamps, levels, compression', ['keyframes', 'tspts', 'avdrift', 'combing', 'levels', 'hdr', 'noise', 'loud', 'tp', 'clip']],
  ['CDN', 'CDN / server: where it is served from: playlist, segments, keys, certificate', ['stale', 'variants', 'httperr', 'keyfail', 'cert', 'adover', 'lang']],
  ['Network', 'The path to this PC: round trip, jitter, loss, transport errors', ['rtt', 'jitter', 'loss', 'srtdrop', 'tscc', 'tssync', 'tspat', 'tspcr', 'tstei']],
  ['PC', 'This PC: CPU, memory and Wi-Fi', ['cpu', 'mem', 'wifi']],
  ['Player', 'Playback: stalls, dropped frames, viewer experience', ['stall', 'health', 'qoe', 'captions']]
];
function vizPathNodes() {
  const playing = !!st.mode && !st.userStopped, http = /^https?:/i.test(st.url || '');
  return VIZ_PATH.map(([name, tip, ids]) => {
    let lvl = playing ? 1 : 0, text = playing ? 'OK' : '—';
    if (name === 'CDN' && playing && !http) { lvl = -1; text = 'n/a'; }
    for (const id of ids) {
      const a = pro.active[id], r = RULES.find(x => x.id === id);
      if (a && a.on && r) { const l = r.sev === 'bad' ? 3 : 2; if (l > lvl) { lvl = l; try { text = r.text(); } catch { text = 'alert'; } } }
    }
    if (name === 'Player' && playing && lvl < 2 && metrics.dropPct > 1) { lvl = metrics.dropPct > 5 ? 3 : 2; text = `dropped frames ${metrics.dropPct.toFixed(1)}%`; }
    if (name === 'Encoder' && playing && lvl < 2 && typeof qPicScore === 'function') { const q = qPicScore(); if (q && q.v != null && q.v < 55) { lvl = 2; text = `picture quality ${q.v}`; } }
    return { name, tip, lvl, text };
  });
}
function vizPath() {
  const el = document.getElementById('vizPath'); if (!el || !vizVisible(el)) return;
  const nodes = vizPathNodes();
  const key = JSON.stringify(nodes);
  if (V.keys.path === key) return; V.keys.path = key;
  el.innerHTML = nodes.map((n, i) => `${i ? '<span class="vp-link"></span>' : ''}<div class="vp-node" data-lvl="${n.lvl}" title="${esc(n.tip)}${n.lvl > 1 ? '\n' + esc(n.text) : ''}"><span class="vp-dot"></span><span class="vp-name">${esc(n.name)}</span><span class="vp-text">${esc(n.text)}</span></div>`).join('');
}

// 5. picture radar
function vizRadarAxes() {
  const on = pic.enabled && pic.blocky != null && typeof Q !== 'undefined';
  const clamp = v => Math.max(0, Math.min(1, v));
  const ax = on ? [
    ['Sharpness', clamp((pic.sharp || 0) / 120)],
    ['Noise', 1 - clamp((Q.p.noise || 0) / 15)],
    ['Blocking', pic.blocky > 4 ? 1 : 1 - clamp((pic.blocky - 1) / 0.8)],
    ['Levels', 1 - clamp(Math.max(Q.p.lvlClip || 0, Q.p.lvlCrush || 0) / 40)],
    ['Combing', 1 - clamp((Q.p.comb || 0) / 6)]
  ] : null;
  return ax;
}
function vizRadar(c) {
  const cv = document.getElementById('vizRadar'); if (!vizVisible(cv)) return;
  const ax = vizRadarAxes();
  const key = (ax ? ax.map(a => a[1].toFixed(2)).join(',') : 'off') + c.text + cv.clientWidth + 'x' + cv.clientHeight;
  if (V.keys.radar === key && cv.width) return; V.keys.radar = key;
  const g = fitCanvas(cv); if (!g) return;
  const { x, w, h } = g, small = w < 220;   // a small box: short labels, closer in
  const cx = w / 2, cy = h / 2 + 4, R = Math.min(w / 2 - (small ? 22 : 50), h / 2 - 14), n = 5;
  if (R < 6) return;   // too small to draw
  const pt = (i, r) => [cx + Math.sin(i / n * 2 * Math.PI) * R * r, cy - Math.cos(i / n * 2 * Math.PI) * R * r];
  x.strokeStyle = c.grid; x.lineWidth = 1;
  for (const r of [0.33, 0.66, 1]) { x.beginPath(); for (let i = 0; i <= n; i++) { const [px, py] = pt(i % n, r); i ? x.lineTo(px, py) : x.moveTo(px, py); } x.stroke(); }
  for (let i = 0; i < n; i++) { const [px, py] = pt(i, 1); x.beginPath(); x.moveTo(cx, cy); x.lineTo(px, py); x.stroke(); }
  x.fillStyle = c.muted; x.font = '10px ' + c.font; x.textAlign = 'center'; x.textBaseline = 'middle';
  const names = small ? ['Sharp', 'Noise', 'Block', 'Levels', 'Comb'] : ['Sharpness', 'Noise', 'Blocking', 'Levels', 'Combing'];
  if (small) x.font = '9px ' + c.font;
  names.forEach((nm, i) => { const [px, py] = pt(i, 1.22); x.fillText(nm, px, py); });
  if (!ax) { x.fillText(small ? 'checks off' : 'picture checks not running', cx, cy); return; }
  const worst = Math.min(...ax.map(a => a[1])), col = worst < 0.4 ? c.critical : worst < 0.65 ? c.warning : c.good;
  x.beginPath(); ax.forEach((a, i) => { const [px, py] = pt(i, Math.max(0.04, a[1])); i ? x.lineTo(px, py) : x.moveTo(px, py); }); x.closePath();
  x.fillStyle = col; x.globalAlpha = 0.25; x.fill(); x.globalAlpha = 1; x.strokeStyle = col; x.lineWidth = 1.6; x.stroke();
}

// 6. loudness ribbon
function vizRibbon(c) {
  const cv = document.getElementById('vizRibbon'); if (!vizVisible(cv)) return;
  const spec = complianceSpec(), last = V.loud[V.loud.length - 1];
  const key = V.loud.length + '|' + last + '|' + spec.target + c.text + cv.clientWidth + 'x' + cv.clientHeight;
  if (V.keys.ribbon === key && cv.width) return; V.keys.ribbon = key;
  const g = fitCanvas(cv); if (!g) return;
  const { x, w, h } = g, lo = spec.target - 25, hi = spec.target + 6, Y = v => h - 12 - (h - 16) * (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo);
  x.fillStyle = c.good; x.globalAlpha = 0.08; x.fillRect(0, Y(spec.target + 3), w, Y(spec.target - 3) - Y(spec.target + 3));
  x.globalAlpha = 0.2; x.fillRect(0, Y(spec.target + spec.tol), w, Y(spec.target - spec.tol) - Y(spec.target + spec.tol)); x.globalAlpha = 1;
  x.beginPath(); let started = false;
  V.loud.forEach((v, i) => { const px = w * (i + 600 - V.loud.length) / 599; if (v == null) { started = false; return; } const py = Y(v); started ? x.lineTo(px, py) : x.moveTo(px, py); started = true; });
  x.strokeStyle = c.text; x.lineWidth = 1.4; x.stroke();
  x.fillStyle = c.muted; x.font = '9px ' + c.font; x.textAlign = 'left'; x.fillText(`target ${spec.target} LUFS`, 3, Y(spec.target) - 3);
  x.textAlign = 'right'; x.fillText('10 min', w - 2, h - 2); x.textAlign = 'left'; x.fillText(isFinite(last) && last != null ? `${last.toFixed(1)} now` : '', 3, h - 2);
}

// 7. lip-sync dial
function vizDial(c) {
  const cv = document.getElementById('vizDial'); if (!vizVisible(cv)) return;
  const v = typeof Q !== 'undefined' ? Q.a.avDrift : null;
  const key = (v == null ? 'x' : Math.round(v)) + c.text + cv.clientWidth + 'x' + cv.clientHeight;
  if (V.keys.dial === key && cv.width) return; V.keys.dial = key;
  const g = fitCanvas(cv); if (!g) return;
  const { x, w, h } = g, cx = w / 2, cy = h - 14, R = Math.min(w / 2 - 10, h - 22), MAX = 200;
  if (R < 6) return;   // too small to draw (a panel being resized)
  const ang = ms => Math.PI + (Math.max(-MAX, Math.min(MAX, ms)) + MAX) / (2 * MAX) * Math.PI;
  const arc = (a, b, col) => { x.beginPath(); x.arc(cx, cy, R, ang(a), ang(b)); x.strokeStyle = col; x.lineWidth = 7; x.stroke(); };
  arc(-200, -120, c.critical); arc(-120, -40, c.warning); arc(-40, 40, c.good); arc(40, 120, c.warning); arc(120, 200, c.critical);
  x.fillStyle = c.muted; x.font = '9px ' + c.font; x.textAlign = 'center';
  x.fillText('−200', cx - R, cy + 11); x.fillText('0', cx, cy - R - 6); x.fillText('+200 ms', cx + R - 6, cy + 11);
  x.fillStyle = c.text; x.font = '600 11px ' + c.font; x.fillText(v == null ? 'A/V drift: measuring' : `A/V drift ${v >= 0 ? '+' : ''}${Math.round(v)} ms`, cx, cy + 11);
  if (v == null) return;
  const a = ang(v); x.beginPath(); x.moveTo(cx, cy); x.lineTo(cx + Math.cos(a) * (R - 4), cy + Math.sin(a) * (R - 4)); x.strokeStyle = c.text; x.lineWidth = 2.2; x.stroke();
  x.beginPath(); x.arc(cx, cy, 3.5, 0, 2 * Math.PI); x.fillStyle = c.text; x.fill();
}

// 9. today's uptime bar
function vizUptime(c) {
  const cv = document.getElementById('vizUptime'); if (!vizVisible(cv)) return;
  const day = qToday(), now = new Date(), cur = now.getHours() * 60 + now.getMinutes();
  const m = (day.m || '.'.repeat(1440)).slice(0, cur) + (V.min.mon ? (V.min.down >= 5 ? '3' : V.min.down ? '2' : '1') : '.');
  const key = m + c.text + cv.clientWidth + 'x' + cv.clientHeight;
  if (V.keys.uptime === key && cv.width) return; V.keys.uptime = key;
  const g = fitCanvas(cv); if (!g) return;
  const { x, w, h } = g, per = 1440 / w;
  x.fillStyle = c.grid; x.fillRect(0, 3, w, h - 12);
  for (let px = 0; px < w; px++) {
    let worst = 0; for (let i = Math.floor(px * per); i < Math.floor((px + 1) * per) && i < m.length; i++) { const l = +m[i] || 0; if (l > worst) worst = l; }
    if (worst) { x.fillStyle = vizLvlColor(worst, c); x.fillRect(px, 3, 1, h - 12); }
  }
  x.fillStyle = c.muted; x.font = '9px ' + c.font; x.textAlign = 'center';
  for (const hr of [0, 6, 12, 18, 24]) x.fillText(String(hr).padStart(2, '0'), Math.min(w - 8, Math.max(8, w * hr / 24)), h - 1);
  x.fillStyle = c.text; x.fillRect(w * cur / 1440, 0, 1, h - 9);
}

// 8. alert heat map
function vizHeat(c) {
  const cv = document.getElementById('vizHeat'); if (!vizVisible(cv)) return;
  const days = []; for (let i = 6; i >= 0; i--) { const d = new Date(Date.now() - i * 86400000); days.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`); }
  const key = days.map(d => (VH.map[d] || []).join(',')).join('|') + new Date().getHours() + c.text + cv.clientWidth + 'x' + cv.clientHeight;
  if (V.keys.heat === key && cv.width) return; V.keys.heat = key;
  const g = fitCanvas(cv); if (!g) return;
  const { x, w, h } = g, L = 30, cw = (w - L) / 24, ch = (h - 12) / 7;
  const max = Math.max(1, ...days.flatMap(d => VH.map[d] || [0]));
  x.font = '9px ' + c.font; x.textBaseline = 'middle';
  days.forEach((d, r) => {
    x.fillStyle = c.muted; x.textAlign = 'left';
    x.fillText(r === 6 ? 'today' : new Date(d + 'T12:00').toLocaleDateString([], { weekday: 'short' }), 0, r * ch + ch / 2);
    for (let hr = 0; hr < 24; hr++) {
      const n = (VH.map[d] || [])[hr] || 0;
      x.fillStyle = n ? c.critical : c.grid; x.globalAlpha = n ? 0.25 + 0.75 * n / max : 1;
      x.fillRect(L + hr * cw + 1, r * ch + 1, cw - 2, ch - 2); x.globalAlpha = 1;
    }
  });
  x.fillStyle = c.muted; x.textAlign = 'center';
  for (const hr of [0, 6, 12, 18]) x.fillText(String(hr).padStart(2, '0'), L + hr * cw + cw / 2, h - 5);
  cv.title = 'Alerts per hour (darker = more). ' + days.map(d => `${d}: ${(VH.map[d] || []).reduce((a, b) => a + b, 0)}`).join(' · ');
}

// ------------------------------------------------------------ 10. wall mode
function vizWall(on) {
  document.body.classList.toggle('wall', on);
  const el = document.getElementById('vizWall'); el.hidden = !on;
  document.getElementById('btnWall').classList.toggle('on', on);
  if (on) { el.style.top = document.querySelector('.topbar').getBoundingClientRect().bottom + 'px'; V.keys.wall = ''; vizWallUpdate(); }
}
function vizWallUpdate() {
  const el = document.getElementById('vizWall'); if (!el || el.hidden) return;
  const tile = (id) => { const v = document.getElementById(id), k = v && v.closest('.kpi'); return k ? { l: k.querySelector('.kpi-label').textContent, v: v.textContent, s: k.querySelector('.kpi-sub').textContent, lvl: k.classList.contains('issue-bad') ? 'bad' : k.classList.contains('issue-warn') ? 'warn' : '' } : null; };
  const lv = n => n == null || isNaN(n) ? '' : n < 55 ? 'bad' : n < 75 ? 'warn' : 'good';
  const cells = [
    { l: 'Stream health', v: $('#score').textContent, s: $('#scoreLabel').textContent, lvl: lv(+$('#score').textContent) },
    { l: 'Picture quality', v: $('#picqNum') ? $('#picqNum').textContent : '—', s: $('#picqLabel') ? $('#picqLabel').textContent : '', lvl: lv(+($('#picqNum') || {}).textContent) },
    tile('kBitrate'), tile('kFps'), tile('kRtt'), tile('kDrop')
  ].filter(Boolean);
  const alerts = RULES.filter(r => pro.active[r.id] && pro.active[r.id].on).map(r => { try { return { sev: r.sev, t: r.text() }; } catch { return null; } }).filter(Boolean);
  if (typeof ssCrawl === 'function') ssCrawl(document.getElementById('vwCrawl'), vizCrawlData());
  const key = JSON.stringify([cells, alerts]);
  if (V.keys.wall === key) return; V.keys.wall = key;
  document.getElementById('vwBody').innerHTML = `<div class="vw-grid">${cells.map(c => `<div class="vw-cell" data-lvl="${c.lvl}"><div class="vw-l">${esc(c.l)}</div><div class="vw-v${c.v.length > 7 ? ' long' : c.v.length > 5 ? ' mid' : ''}">${esc(c.v)}</div><div class="vw-s">${esc(c.s)}</div></div>`).join('')}</div>
    <div class="vw-alerts">${alerts.length ? alerts.map(a => `<span class="vw-a ${a.sev}">${esc(a.t)}</span>`).join('') : '<span class="vw-ok">No active alerts</span>'}</div>
    <div class="vw-hint">${esc(st.url || '')} · W or Esc to leave</div>`;
}
document.addEventListener('keydown', e => {
  if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable]')) return;
  if ((e.key === 'w' || e.key === 'W') && !e.ctrlKey && !e.metaKey && !e.altKey) vizWallToggle();
  else if (e.key === 'Escape' && document.body.classList.contains('wall')) vizWall(false);
});

// ------------------------------------------------------------ 12. day summary card
function vizSummary(dayKey, show) {
  const d = QS.days[dayKey]; if (!d) { if (show) toast('Nothing monitored today yet'); return; }
  const c = vizCss(), W = 900, H = 500, cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const x = cv.getContext('2d'), css = getComputedStyle(document.documentElement);
  const bg = css.getPropertyValue('--surface-1').trim() || '#16181d', fg = css.getPropertyValue('--text-primary').trim() || '#fff';
  x.fillStyle = bg; x.fillRect(0, 0, W, H);
  x.fillStyle = c.good; x.fillRect(0, 0, W, 6);
  x.fillStyle = fg; x.font = '600 26px ' + c.font; x.textBaseline = 'top';
  x.fillText('StreamScope · day summary', 36, 30);
  x.fillStyle = c.muted; x.font = '15px ' + c.font;
  x.fillText(`${new Date(dayKey + 'T12:00').toLocaleDateString([], { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}${d.host ? ' · ' + d.host : ''}`, 36, 66);
  const avail = d.mon ? 100 * d.up / d.mon : null, col = v => v == null ? c.muted : v >= 99.9 ? c.good : v >= 99 ? c.warning : c.critical;
  const big = (label, value, sub, x0, color) => {
    x.fillStyle = c.muted; x.font = '13px ' + c.font; x.fillText(label.toUpperCase(), x0, 112);
    x.fillStyle = color || fg; x.font = '600 40px ' + c.font; x.fillText(value, x0, 132);
    x.fillStyle = c.muted; x.font = '13px ' + c.font; x.fillText(sub, x0, 182);
  };
  big('Availability', avail == null ? '—' : avail.toFixed(2) + '%', `${qDur(d.mon || 0)} monitored`, 36, col(avail));
  big('Outages', String(d.outages || 0), d.outages ? `longest ${qDur(d.longest)}` : 'none', 260);
  big('Alerts', String(d.alerts || 0), Object.entries(d.cats || {}).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k, n]) => `${AF_CAT[k] || k} ${n}`).join(' · ') || 'none', 440);
  const ah = d.hN ? Math.round(d.hSum / d.hN) : null, ap = d.pqN ? Math.round(d.pqSum / d.pqN) : null;
  big('Avg health', ah == null ? '—' : String(ah), d.hMin != null ? `lowest ${d.hMin} at ${new Date(d.hMinT).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '', 620, ah == null ? null : ah >= 75 ? c.good : ah >= 55 ? c.warning : c.critical);
  big('Picture', ap == null ? '—' : String(ap), 'average quality', 800 - 20, ap == null ? null : ap >= 75 ? c.good : ap >= 55 ? c.warning : c.critical);
  // uptime by minute
  x.fillStyle = c.muted; x.font = '13px ' + c.font; x.fillText('MINUTE BY MINUTE', 36, 230);
  let m = d.m || '.'.repeat(1440); const bw = W - 72;
  if (dayKey === qDay() && V.min.mon) { const now = new Date(), i = now.getHours() * 60 + now.getMinutes(); m = m.slice(0, i) + (V.min.down >= 5 ? '3' : V.min.down ? '2' : '1') + m.slice(i + 1); }
  x.fillStyle = c.grid; x.fillRect(36, 252, bw, 36);
  for (let i = 0; i < 1440; i++) { const l = +m[i] || 0; if (l) { x.fillStyle = vizLvlColor(l, c); x.fillRect(36 + bw * i / 1440, 252, Math.max(1, bw / 1440 + 0.5), 36); } }
  x.fillStyle = c.muted; x.font = '11px ' + c.font; x.textAlign = 'center';
  for (const hr of [0, 3, 6, 9, 12, 15, 18, 21, 24]) x.fillText(String(hr).padStart(2, '0') + ':00', 36 + bw * hr / 24, 294);
  // alerts per hour
  x.textAlign = 'left'; x.font = '13px ' + c.font; x.fillText('ALERTS PER HOUR', 36, 336);
  const hrs = VH.map[dayKey] || Array(24).fill(0), mx = Math.max(1, ...hrs), cw = bw / 24;
  hrs.forEach((n, i) => { x.fillStyle = n ? c.critical : c.grid; x.globalAlpha = n ? 0.3 + 0.7 * n / mx : 1; x.fillRect(36 + i * cw + 2, 358, cw - 4, 40); x.globalAlpha = 1;
    if (n) { x.fillStyle = fg; x.font = '600 12px ' + c.font; x.textAlign = 'center'; x.fillText(String(n), 36 + i * cw + cw / 2, 372); } });
  x.fillStyle = c.muted; x.font = '11px ' + c.font; x.textAlign = 'center';
  for (const hr of [0, 6, 12, 18]) x.fillText(String(hr).padStart(2, '0'), 36 + hr * cw + cw / 2, 404);
  x.textAlign = 'right'; x.fillText(`made ${new Date().toLocaleString()}`, W - 36, H - 30);
  const url = cv.toDataURL('image/png');
  if (!show) { send({ type: 'snapshot', dataUrl: url }); log(`Day summary for ${dayKey} saved (snapshots folder)`); return; }
  // on request: show it, with Save and Copy
  let box = document.getElementById('vizSumBox');
  if (!box) { box = document.createElement('div'); box.id = 'vizSumBox'; document.body.appendChild(box); }
  box.innerHTML = `<div class="vs-panel"><img alt="Day summary" src="${url}"><div class="vs-btns"><button class="btn primary" id="vsSave">Save image</button><button class="btn" id="vsCopy">Copy image</button><button class="btn ghost" id="vsClose">Close</button></div></div>`;
  box.hidden = false;
  box.onclick = e => { if (e.target === box) box.hidden = true; };
  box.querySelector('#vsClose').onclick = () => box.hidden = true;
  box.querySelector('#vsSave').onclick = () => { send({ type: 'snapshot', dataUrl: url }); toast('Day summary saved in the snapshots folder'); };
  box.querySelector('#vsCopy').onclick = async () => {
    try { const blob = await (await fetch(url)).blob(); await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); toast('Day summary copied: paste it into a chat or e-mail'); }
    catch { toast('Copying images isn\'t available here; use Save image'); }
  };
}
document.addEventListener('keydown', e => { const b = document.getElementById('vizSumBox'); if (e.key === 'Escape' && b && !b.hidden) b.hidden = true; });

// ------------------------------------------------------------ wall display on a second monitor (Windows app 1.13+)
// The app opens a second window (wall.html) on the other screen; this page sends it a snapshot of everything once a
// second. Without that support (Mac, older app), the wall button shows wall mode inside this window instead.
const VW = { open: false, asked: 0, timer: null, screen: '' };
function vizWallToggle() {
  if (document.body.classList.contains('wall')) { vizWall(false); return; }
  if (VW.open) { send({ type: 'wallWindow', on: false }); return; }
  if (window.SS_MAC) { vizWall(true); return; }
  VW.asked = Date.now();
  send({ type: 'wallWindow', on: true, screen: pro.cfg.wallScreen || 'auto' });
  setTimeout(() => { if (!VW.open && VW.asked && Date.now() - VW.asked >= 2900) { VW.asked = 0; vizWall(true); toast('Second-screen wall display needs StreamScope 1.13: showing wall mode in this window'); } }, 3000);
}
if (host) host.addEventListener('message', e => {
  const m = e.data; if (!m || m.type !== 'wallState') return;
  if (m.single) { VW.asked = 0; vizWall(true); return; }   // only one monitor: wall mode in this window
  if (m.opening) { VW.asked = 0; return; }
  VW.open = !!m.open; VW.asked = 0; VW.screen = m.screen || '';
  const b = document.getElementById('btnWall'); if (b) b.classList.toggle('on', VW.open);
  clearInterval(VW.timer);
  if (VW.open) { vizWallSend(); VW.timer = setInterval(vizWallSend, 1000); if (m.screen) toast('Wall display on ' + m.screen); }
});
const vizDown = (a, n) => { if (a.length <= n) return a.slice(); const out = [], step = a.length / n; for (let i = 0; i < n; i++) { const seg = a.slice(Math.floor(i * step), Math.floor((i + 1) * step)).filter(v => v != null); out.push(seg.length ? seg.reduce((x, y) => x + y, 0) / seg.length : null); } return out; };
// what the crawl along the bottom of the wall display shows (crawl.js); also part of the second-monitor data
function vizCrawlData() {
  const tile = id => { const v = document.getElementById(id), k = v && v.closest('.kpi'); return k ? { l: k.querySelector('.kpi-label').textContent, v: v.textContent, lvl: k.classList.contains('issue-bad') ? 'bad' : k.classList.contains('issue-warn') ? 'warn' : '' } : null; };
  const day = qToday(), pq = typeof qPicScore === 'function' && pic.enabled ? qPicScore() : null;
  return {
    url: st.url || '', playing: !!st.mode && !st.userStopped,
    health: { v: $('#score').textContent, label: $('#scoreLabel').textContent, score: metrics.score },
    picq: { v: $('#picqNum') ? $('#picqNum').textContent : '—', label: $('#picqLabel') ? $('#picqLabel').textContent : '', score: pq && pq.v },
    tiles: ['kBitrate', 'kFps', 'kRtt', 'kLoss', 'kDrop'].map(tile).filter(Boolean),
    avail: day.mon >= 30 ? (100 * day.up / day.mon).toFixed(2) + '%' : '—', outages: day.outages || 0,
    alerts: RULES.filter(r => pro.active[r.id] && pro.active[r.id].on).map(r => { try { return { id: r.id, sev: r.sev, t: r.text(), cat: AF_CAT[r.cat] || '', since: pro.active[r.id].since || 0 }; } catch { return null; } }).filter(Boolean),
    log: pro.events.slice(-8).reverse().map(ev => ({ t: new Date(ev.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }), sev: ev.sev, text: ev.text }))
  };
}
function vizWallSend() {
  if (!VW.open) return;
  const tile = id => { const v = document.getElementById(id), k = v && v.closest('.kpi'); return k ? { l: k.querySelector('.kpi-label').textContent, v: v.textContent, s: k.querySelector('.kpi-sub').textContent, lvl: k.classList.contains('issue-bad') ? 'bad' : k.classList.contains('issue-warn') ? 'warn' : '', spark: (V.spark[id] || []).slice(-120) } : null; };
  const css = getComputedStyle(document.documentElement);
  const chart = (c, n) => c ? { title: c.title, unit: c.unit, fixedMin: c.fixedMin, fixedMax: c.fixedMax, minMax: c.minMax, decimals: c.decimals,
    series: c.series.map((sr, i) => ({ name: sr.name, color: css.getPropertyValue(sr.color).trim(), data: vizDown(c.data[i].slice(-600), n) })) } : null;
  const order = []; for (let k = 0; k < 1800; k++) order.push(V.strip[(V.stripI + k) % 1800]);
  const now = Date.now(), day = qToday(), cur = new Date().getHours() * 60 + new Date().getMinutes();
  const days = []; for (let i = 6; i >= 0; i--) { const d = new Date(now - i * 86400000), k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; days.push({ label: i ? d.toLocaleDateString([], { weekday: 'short' }) : 'today', hrs: VH.map[k] || Array(24).fill(0) }); }
  const theme = [...document.documentElement.classList].find(c => c.startsWith('theme-')) || '';
  const pq = typeof qPicScore === 'function' && pic.enabled ? qPicScore() : null, spec = complianceSpec();
  send({ type: 'wallData', d: {
    theme, url: st.url || '', playing: !!st.mode && !st.userStopped, clock: now,
    health: { v: $('#score').textContent, label: $('#scoreLabel').textContent, state: $('#scoreState').textContent, score: metrics.score },
    picq: { v: $('#picqNum') ? $('#picqNum').textContent : '—', label: $('#picqLabel') ? $('#picqLabel').textContent : '', state: $('#picqState') ? $('#picqState').textContent : '', score: pq && pq.v, noise: typeof Q !== 'undefined' && pic.enabled ? Q.p.noise : null },
    tiles: ['kBitrate', 'kFps', 'kRtt', 'kLoss', 'kDrop'].map(tile).filter(Boolean),
    strip: order.join(''), events: pro.events.filter(ev => ev.sev !== 'info' && now - ev.t < 1800000).map(ev => Math.round((now - ev.t) / 1000)),
    charts: [chart(charts.net, 300), chart(charts.fps, 300), chart(charts.rtt, 300), chart(charts.loud, 300)].filter(Boolean),
    path: vizPathNodes(), radar: vizRadarAxes(), drift: typeof Q !== 'undefined' ? Q.a.avDrift : null, ladder: vizLadderData(),
    uptime: (day.m || '.'.repeat(1440)).slice(0, cur) + (V.min.mon ? (V.min.down >= 5 ? '3' : V.min.down ? '2' : '1') : '.'), cur,
    avail: day.mon >= 30 ? (100 * day.up / day.mon).toFixed(2) + '%' : '—', outages: day.outages || 0,
    heat: days, loud: { data: vizDown(V.loud, 300), target: spec.target, tol: spec.tol, name: spec.name },
    alerts: RULES.filter(r => pro.active[r.id] && pro.active[r.id].on).map(r => { try { return { id: r.id, sev: r.sev, t: r.text(), cat: AF_CAT[r.cat] || '', since: pro.active[r.id].since || 0 }; } catch { return null; } }).filter(Boolean),
    log: pro.events.slice(-8).reverse().map(ev => ({ t: new Date(ev.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }), sev: ev.sev, text: ev.text }))
  } });
}

// ------------------------------------------------------------ setting: which monitor the wall display opens on
(function vizWallSetting(tries = 0) {
  if (window.SS_MAC) return;   // the Mac shows wall mode in its own window
  const anchor = document.getElementById('optAlertSort'), row = anchor && anchor.closest('label.opt');
  if (!row) { if (tries < 40) setTimeout(() => vizWallSetting(tries + 1), 250); return; }   // the Appearance options are built a moment later
  row.insertAdjacentHTML('afterend', `<label class="opt" id="optWallRow"><span>Wall display monitor</span>
    <span class="opt-pair"><select class="optsel" id="optWallScreen" title="Which monitor the wall display (wall button / W) opens on"><option value="auto">Automatic (the other monitor)</option></select>
    <button class="btn ghost small" id="btnIdentify" title="Show each monitor's number on that monitor for 3 seconds">Identify</button></span></label>`);
  const sel = document.getElementById('optWallScreen');
  sel.onchange = () => { pro.cfg.wallScreen = sel.value; proSave(); if (VW.open) { send({ type: 'wallWindow', on: false }); setTimeout(() => send({ type: 'wallWindow', on: true, screen: sel.value }), 400); } };
  sel.onfocus = () => send({ type: 'screens' });
  document.getElementById('btnIdentify').onclick = e => { e.preventDefault(); send({ type: 'identifyScreens' }); };
  if (host) host.addEventListener('message', e => {
    const m = e.data; if (!m || m.type !== 'screenList') return;
    const want = pro.cfg.wallScreen || 'auto';
    const opts = [['auto', `Automatic (the other monitor)`]].concat(m.screens.map(sc => [sc.id,
      `Display ${sc.number} · ${sc.width}×${sc.height}${sc.primary ? ' · main' : ''}${sc.here ? ' · StreamScope is here' : sc.side ? ' · ' + sc.side : ''}`]));
    if (want !== 'auto' && !m.screens.some(sc => sc.id === want)) opts.push([want, 'Chosen monitor (not connected now)']);
    sel.innerHTML = opts.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('');
    sel.value = want;
  });
  send({ type: 'screens' });
  setInterval(() => { if (document.getElementById('pane-options') && document.getElementById('pane-options').classList.contains('active') && document.activeElement !== sel) send({ type: 'screens' }); }, 10000);   // monitors plugged in / out
})();
