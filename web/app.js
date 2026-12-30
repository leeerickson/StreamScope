'use strict';
/* StreamScope UI. Runs inside WebView2; talks to the C# host through chrome.webview.
   Two engines: 'vlc' (native LibVLC surface positioned over #stage by the host) and
   'whep' (WebRTC in this page). Both feed the same Metrics engine. */

const $ = s => document.querySelector(s);
const host = window.chrome && window.chrome.webview ? window.chrome.webview : null;
const send = m => { if (host) host.postMessage(m); };

// ============================================================ formatting
const fmt = {
  bps(b) {
    if (b == null || !isFinite(b)) return '—';
    if (b >= 1e6) return (b / 1e6).toFixed(b >= 1e8 ? 0 : 2) + ' Mbps';
    return Math.round(b / 1e3) + ' kbps';
  },
  bytes(n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return n.toFixed(i >= 2 ? 1 : 0) + ' ' + u[i];
  },
  dur(s) {
    s = Math.max(0, Math.floor(s || 0));
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(ss).padStart(2, '0');
  },
  ms(v, d = 0) { return v == null || v < 0 || !isFinite(v) ? '—' : v.toFixed(d) + ' ms'; },
  pct(v, d = 1) { return v == null || !isFinite(v) ? '—' : v.toFixed(d) + '%'; },
  num(v) { return v == null ? '—' : Math.round(v).toLocaleString('en-US'); },
  time() { return new Date().toLocaleTimeString('en-GB'); }
};
const level = (v, good, warn) => v == null ? '' : v <= good ? 'good' : v <= warn ? 'warn' : 'bad';

// Theme colors, cached. Reading a CSS variable with getComputedStyle forces a full style recalculation of the
// page whenever anything changed since the last read; charts and meters asked many times per frame, which
// cost a large share of the UI thread and made playback uneven. The cache is cleared when the theme changes.
const _cssv = new Map();
// ============================================================ UI pause
// Drawing (meters, scopes, video scopes, graphs, CSS animations) stops while nobody can see it: the page hidden, the
// window minimised or in the tray (the host tells us), or Multiview covering the main page. Monitoring, metrics,
// graph data and alerts carry on; the graphs redraw on return.
const ui = { winHidden: false, wasPaused: false };
function uiPaused() { return document.hidden || ui.winHidden || document.body.classList.contains('mv'); }
function updateUiPaused() {
  // animations freeze only when nothing can be seen (Multiview is on this page and keeps its own animations)
  document.documentElement.classList.toggle('ui-paused', document.hidden || ui.winHidden);
  const p = uiPaused();
  if (p === ui.wasPaused) return;
  ui.wasPaused = p;
  if (!p && typeof charts !== 'undefined') Object.values(charts).forEach(c => { try { c.draw(); } catch { } });
}
document.addEventListener('visibilitychange', updateUiPaused);
setInterval(updateUiPaused, 1000);   // also catches Multiview opening/closing

function cssv(name) {
  let v = _cssv.get(name);
  if (v === undefined) { v = getComputedStyle(document.documentElement).getPropertyValue(name).trim(); _cssv.set(name, v); }
  return v;
}
new MutationObserver(() => { _cssv.clear(); _cssColors = null; }).observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
// Element sizes, cached and kept current by a ResizeObserver: measuring with getBoundingClientRect every
// animation frame forces a layout of the whole page each time.
const _sizes = new WeakMap();
const _sizeObs = new ResizeObserver(es => es.forEach(e => {
  const b = e.borderBoxSize && e.borderBoxSize[0];
  _sizes.set(e.target, b ? { w: b.inlineSize, h: b.blockSize } : { w: e.contentRect.width, h: e.contentRect.height });
}));
// Setting ctx.font makes Chromium bring the page's styles up to date first; only set it when it changes
// (the context forgets it when the canvas is resized).
function setFont(x, f) { if (x.__font !== f || x.canvas.__w !== x.canvas.width) { x.font = f; x.__font = f; x.canvas.__w = x.canvas.width; } }
// Static parts of a meter (scale labels, grid) drawn once into an offscreen canvas and reused every frame:
// drawing text is the most expensive canvas operation.
const _layers = new Map();
function layer(id, w, h, key, draw) {
  const dpr = window.devicePixelRatio || 1, k = `${w}x${h}@${dpr}|${key}|${_cssColors ? 1 : 0}`;
  let L = _layers.get(id);
  if (!L || L.k !== k || !_cssColors) {
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * dpr)); c.height = Math.max(1, Math.round(h * dpr));
    const x = c.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); draw(x);
    L = { k, c }; _layers.set(id, L);
  }
  return L.c;
}
function sizeOf(el) {
  let s = _sizes.get(el);
  if (!s) { const r = el.getBoundingClientRect(); s = { w: r.width, h: r.height }; _sizes.set(el, s); _sizeObs.observe(el); }
  return s;
}
// ============================================================ chart
// Resizing redraws each graph once per frame, all together (not once per size change per graph).
const _chartDirty = new Set(); let _chartRaf = 0;
function chartDrawSoon(c) {
  _chartDirty.add(c);
  if (!_chartRaf) _chartRaf = requestAnimationFrame(() => { _chartRaf = 0; const l = [..._chartDirty]; _chartDirty.clear(); l.forEach(x => x.draw()); });
}
// Graph time spans: every graph keeps 30 min of 1-second points; each shows the span chosen in its title bar.
const CHART_SPANS = [120, 300, 600, 900, 1800];
const chartSpans = (() => { try { return JSON.parse(localStorage.getItem('ss-chartspan') || '{}'); } catch { return {}; } })();
const fmtAgo = s => s < 60 ? `${s} s` : s % 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s / 60}m`;

// Hovering one graph shows the same moment on all the others (a synced crosshair); drag across a graph to zoom into
// that stretch of time on every graph, double-click (or pick a time span) to go back to live.
const chartView = { ago: -1, src: null, zoom: null };      // zoom: { t0, t1 } in absolute sample numbers
function chartsAll() { return typeof charts !== 'undefined' ? Object.values(charts) : []; }
function chartsRedraw(except) { chartsAll().forEach(c => { if (c !== except) { c.renderLegend(); c.draw(); } }); }

class Chart {
  constructor(el, { title, unit, series, decimals = 1, fixedMax = 0, fixedMin = 0, minMax = 1, fmtVal }) {
    Object.assign(this, { el, title, unit, series, decimals, fixedMax, fixedMin, minMax });
    this.cap = 1800;                                           // 30 minutes at one point per second
    this.total = 0;                                            // points ever pushed (absolute sample number of the newest + 1)
    this.span = CHART_SPANS.includes(chartSpans[title]) ? chartSpans[title] : 120;
    this.data = series.map(() => []);
    this.fmtVal = fmtVal || (v => v.toFixed(decimals) + unit);
    el.innerHTML = `<div class="chart-head"><span class="chart-title">${title}</span><span class="legend"></span>
      <button type="button" class="chart-live" hidden title="Zoomed in: back to live (or double-click the graph)">${icon('refresh-cw')}Live</button>
      <select class="chart-span" title="Time span shown">${CHART_SPANS.map(v => `<option value="${v}"${v === this.span ? ' selected' : ''}>${v / 60} min</option>`).join('')}</select></div>
      <canvas></canvas><div class="tip"></div>`;
    this.canvas = el.querySelector('canvas');
    this.legend = el.querySelector('.legend');
    this.tip = el.querySelector('.tip');
    this.liveBtn = el.querySelector('.chart-live');
    const sel = this.sel = el.querySelector('.chart-span');
    [sel, this.liveBtn].forEach(x => ['click', 'mousedown', 'pointerdown'].forEach(t => x.addEventListener(t, e => e.stopPropagation())));   // the title bar collapses the graph
    sel.addEventListener('change', () => { this.setSpan(+sel.value); chartZoom(null); });
    this.liveBtn.addEventListener('click', () => chartZoom(null));
    this.hover = -1; this.drag = null;
    this.canvas.addEventListener('mousemove', e => this.onMove(e));
    this.canvas.addEventListener('mouseleave', () => { this.hover = -1; this.tip.style.display = 'none'; if (!this.drag) chartSyncAgo(-1, this); this.draw(); });
    this.canvas.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      const i = this.indexAt(e.clientX); if (i < 0) return;
      this.drag = { a: i, b: i };
      const up = () => { removeEventListener('mouseup', up); this.endDrag(); };
      addEventListener('mouseup', up);
    });
    this.canvas.addEventListener('dblclick', () => chartZoom(null));
    new ResizeObserver(() => chartDrawSoon(this)).observe(this.canvas);
    this.renderLegend();
  }
  setSpan(v) {
    this.span = v; this.sel.value = String(v); chartSpans[this.title] = v;
    try { localStorage.setItem('ss-chartspan', JSON.stringify(chartSpans)); } catch { }
    this.hover = -1; this.tip.style.display = 'none'; this.draw();
  }
  color(i) { return cssv(this.series[i].color); }
  push(values) {
    values.forEach((v, i) => {
      const d = this.data[i];
      d.push(v == null || !isFinite(v) ? null : v);
      if (d.length > this.cap) d.shift();
    });
    this.total++;
    this.renderLegend();
    if (sizeOf(this.canvas).w > 0 && !uiPaused()) this.draw();   // data keeps coming; drawing waits until visible
  }
  clear() { this.data = this.series.map(() => []); this.total = 0; chartView.zoom = null; this.renderLegend(); this.draw(); }
  /** The stretch shown: last index L and the number of points cnt (live: the newest `span` points). */
  view(n) {
    const z = chartView.zoom;
    if (z) {
      const base = this.total - n, i0 = Math.max(0, z.t0 - base), i1 = Math.min(n - 1, z.t1 - base);
      if (i1 - i0 >= 2) return { L: i1, cnt: i1 - i0 + 1 };
    }
    return { L: n - 1, cnt: this.span };
  }
  /** Index shown at the synced moment (the graph being hovered, or another one). */
  syncIndex(n) {
    if (chartView.ago < 0) return -1;
    const i = n - 1 - chartView.ago, { L, cnt } = this.view(n);
    return i >= L - cnt + 1 && i <= L && i >= 0 ? i : -1;
  }
  renderLegend() {
    const n = this.data[0].length, si = chartView.src && chartView.src !== this ? this.syncIndex(n) : -1;
    const html = this.series.map((s, i) => {
      const d = this.data[i], v = si >= 0 ? d[si] : d.length ? d[d.length - 1] : null;
      return `<span><i style="background:${this.color(i)}"></i>${s.name} ${v == null ? '—' : this.fmtVal(v)}</span>`;
    }).join('');
    if (html !== this._legend) { this._legend = html; this.legend.innerHTML = html; }
    const z = !!chartView.zoom;
    if (this.liveBtn.hidden === z) this.liveBtn.hidden = !z;
  }
  /** Index of the first point inside the chosen span. */
  first(n) { return Math.max(0, n - this.span); }
  scaleMax() {
    if (this.fixedMax || this.fixedMin) return this.fixedMax;
    let m = this.minMax;
    for (const d of this.data) { const { L, cnt } = this.view(d.length); for (let i = Math.max(0, L - cnt + 1); i <= L; i++) { const v = d[i]; if (v != null && v > m) m = v; } }
    m *= 1.1;
    const e = Math.pow(10, Math.floor(Math.log10(m))), f = m / e;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * e;
  }
  geom() {
    const r = sizeOf(this.canvas);
    return { w: r.w, h: r.h, l: 34, rt: 4, t: 6, b: 16 };
  }
  draw() {
    const c = this.canvas, dpr = window.devicePixelRatio || 1, g = this.geom();
    if (g.w < 10) return;
    if (c.width !== Math.round(g.w * dpr) || c.height !== Math.round(g.h * dpr)) {
      c.width = Math.round(g.w * dpr); c.height = Math.round(g.h * dpr);
    }
    const x = c.getContext('2d');
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    x.clearRect(0, 0, g.w, g.h);
    const pw = g.w - g.l - g.rt, ph = g.h - g.t - g.b, max = this.scaleMax(), min = this.fixedMin;
    // grid + y labels
    setFont(x, '10px ' + cssv('--font'));
    x.fillStyle = cssv('--text-muted');
    x.strokeStyle = cssv('--grid');
    x.lineWidth = 1;
    x.textAlign = 'right'; x.textBaseline = 'middle';
    for (let i = 0; i <= 2; i++) {
      const y = Math.round(g.t + ph * i / 2) + .5;
      x.beginPath(); x.moveTo(g.l, y); x.lineTo(g.w - g.rt, y); x.stroke();
      const v = max - (max - min) * i / 2;
      x.fillText(Number.isInteger(v) ? v : +v.toFixed(v >= 100 ? 0 : 1), g.l - 6, y);
    }
    const n = this.data[0].length, { L, cnt } = this.view(n), F = L - cnt + 1;
    x.textAlign = 'center'; x.textBaseline = 'alphabetic';
    const agoL = n - 1 - F, agoR = Math.max(0, n - 1 - L), lab = a => a <= 0 ? 'now' : '−' + fmtAgo(Math.round(a));
    if (chartView.zoom) [[lab(agoL), 0], [lab((agoL + agoR) / 2), .5], [lab(agoR), 1]].forEach(([t, f]) =>
      x.fillText(t, Math.min(g.w - 18, Math.max(g.l + 18, g.l + pw * f)), g.h - 3));
    else [['−' + fmtAgo(cnt), 0], ['−' + fmtAgo(cnt / 2), .5], ['now', 1]].forEach(([t, f]) =>
      x.fillText(t, Math.min(g.w - 14, Math.max(g.l + 14, g.l + pw * f)), g.h - 3));
    const step = pw / (cnt - 1);
    const px = i => g.l + pw - (L - i) * step;
    const py = v => g.t + ph - (Math.max(min, Math.min(v, max)) - min) / (max - min) * ph;
    // drag selection
    if (this.drag && this.drag.a !== this.drag.b) {
      const a = px(Math.min(this.drag.a, this.drag.b)), b = px(Math.max(this.drag.a, this.drag.b));
      x.fillStyle = cssv('--accent'); x.globalAlpha = .18; x.fillRect(a, g.t, b - a, ph); x.globalAlpha = 1;
    }
    this.data.forEach((d, si) => {
      if (d.length < 2) return;
      const col = this.color(si);
      x.strokeStyle = col; x.lineWidth = cnt > 300 ? 1.5 : 2; x.lineJoin = 'round';
      x.beginPath(); let pen = false;
      const f0 = Math.max(0, F);
      if (step >= 1) {
        for (let i = f0; i <= L; i++) {
          const v = d[i];
          if (v == null) { pen = false; continue; }
          pen ? x.lineTo(px(i), py(v)) : x.moveTo(px(i), py(v)); pen = true;
        }
      } else {
        // more points than pixels: one column per pixel, drawn from its highest to its lowest value, so spikes and dips stay visible
        const per = 1 / step;
        for (let b = 0; b * per < L + 1 - f0; b++) {
          const a = L - Math.floor((b + 1) * per) + 1, z = L - Math.floor(b * per);
          let lo = Infinity, hi = -Infinity;
          for (let i = Math.max(f0, a); i <= z; i++) { const v = d[i]; if (v != null) { if (v < lo) lo = v; if (v > hi) hi = v; } }
          if (hi === -Infinity) { pen = false; continue; }
          const xx = g.l + pw - b;
          if (!pen) { x.moveTo(xx, py(hi)); pen = true; } else x.lineTo(xx, py(hi));
          if (lo !== hi) x.lineTo(xx, py(lo));
        }
      }
      x.stroke();
    });
    // crosshair: this graph's own hover, or the moment hovered on another graph
    const hi = this.hover >= F && this.hover <= L ? this.hover : this.syncIndex(n);
    if (hi >= 0 && hi < n) {
      const hx = px(hi), mine = hi === this.hover;
      x.strokeStyle = cssv('--text-muted'); x.lineWidth = 1;
      if (!mine) x.setLineDash([3, 3]);
      x.beginPath(); x.moveTo(hx + .5, g.t); x.lineTo(hx + .5, g.t + ph); x.stroke();
      x.setLineDash([]);
      this.data.forEach((d, si) => {
        const v = d[hi]; if (v == null) return;
        x.fillStyle = this.color(si);
        x.strokeStyle = cssv('--surface-2'); x.lineWidth = 2;
        x.beginPath(); x.arc(hx, py(v), mine ? 4 : 3, 0, Math.PI * 2); x.fill(); x.stroke();
      });
    }
  }
  indexAt(clientX) {
    const n = this.data[0].length; if (!n) return -1;
    const g = this.geom(), r = this.canvas.getBoundingClientRect(), { L, cnt } = this.view(n);
    const step = (g.w - g.l - g.rt) / (cnt - 1);
    const i = Math.round(L - (g.w - g.rt - (clientX - r.left)) / step);
    return i < Math.max(0, L - cnt + 1) || i > L ? -1 : i;
  }
  endDrag() {
    const d = this.drag; this.drag = null;
    if (!d) return;
    const a = Math.min(d.a, d.b), b = Math.max(d.a, d.b), n = this.data[0].length, base = this.total - n;
    if (b - a >= 4) chartZoom({ t0: base + a, t1: base + b }); else this.draw();
  }
  onMove(e) {
    const n = this.data[0].length; if (!n) return;
    const i = this.indexAt(e.clientX);
    if (this.drag && i >= 0) this.drag.b = i;
    if (i < 0) { this.hover = -1; this.tip.style.display = 'none'; chartSyncAgo(-1, this); this.draw(); return; }
    this.hover = i;
    const ago = n - 1 - i;
    chartSyncAgo(ago, this);
    this.tip.innerHTML = `<div style="color:var(--text-muted);margin-bottom:2px">${ago ? fmtAgo(ago) + ' ago' : 'now'}</div>` +
      this.series.map((s, si) => {
        const v = this.data[si][i];
        return `<div><i style="background:${this.color(si)}"></i>${s.name}: <b>${v == null ? '—' : this.fmtVal(v)}</b></div>`;
      }).join('');
    this.tip.style.display = 'block';
    const box = this.el.getBoundingClientRect(), tw = this.tip.offsetWidth;
    let left = e.clientX - box.left + 12;
    if (left + tw > box.width - 4) left = e.clientX - box.left - tw - 12;
    this.tip.style.left = left + 'px';
    this.tip.style.top = (e.clientY - box.top - 10) + 'px';
    this.draw();
  }
}
function chartSyncAgo(ago, src) {
  if (chartView.ago === ago && chartView.src === src) return;
  chartView.ago = ago; chartView.src = ago < 0 ? null : src;
  chartsRedraw(src);
}
function chartZoom(z) {
  chartView.zoom = z;
  chartsAll().forEach(c => { c.hover = -1; c.tip.style.display = 'none'; });
  chartsRedraw();
}
/** Data view: one time span for every graph. */
function chartsSetSpan(v) { chartView.zoom = null; chartsAll().forEach(c => c.setSpan(v)); chartsRedraw(); }

// ============================================================ metrics engine
class Metrics {
  constructor() { this.reconnects = 0; this.reset(); }
  /** True if a running total went up in the last 60 s. Rows showing session totals colour by recent activity only,
      so a problem that is over doesn't keep its panel amber/red for the rest of the session. */
  recent(key, total) {
    const c = this._chg || (this._chg = {}), now = performance.now(), e = c[key] || (c[key] = { v: total, t: -1e9 });
    if (total > e.v) e.t = now;
    e.v = total;
    return now - e.t < 60000;
  }
  reset() {
    this._chg = {};
    Object.assign(this, {
      sessionSec: 0, totalBytes: 0, totalPayload: 0, peakBps: 0,
      shown: 0, decoded: 0, dropped: 0, audioPlayed: 0, audioLost: 0,
      corrupt: 0, disc: 0, pktsRecv: 0, pktsLost: 0,
      stallCount: 0, stallSec: 0, inStall: false, noFrame: 0,
      startup: null, win: [], lossWin: [], last: null, score: null, reconnects: 0
    });
  }
  push(s) {
    this.last = s;
    const dt = s.dt || 1;
    this.totalBytes += s.netBytes || 0;
    this.totalPayload += s.payloadBytes || 0;
    this.shown += s.shown || 0; this.decoded += s.decoded || 0; this.dropped += s.dropped || 0;
    this.audioPlayed += s.audioPlayed || 0; this.audioLost += s.audioLost || 0;
    this.corrupt += s.corrupt || 0; this.disc += s.disc || 0;
    this.pktsRecv += s.pktsRecv || 0; this.pktsLost += s.pktsLost || 0;
    if (!s.connected) { this.computeScore(); return; }

    this.sessionSec += dt;
    this.peakBps = Math.max(this.peakBps, s.netBps || 0);
    // HLS fills its buffer in a burst at startup; leave that out of the stability window.
    if (!(s.engine === 'hls' && this.sessionSec < 8)) { this.win.push(s.netBps || 0); if (this.win.length > 60) this.win.shift(); }
    if (s.lossPct != null) { this.lossWin.push(s.lossPct); if (this.lossWin.length > 60) this.lossWin.shift(); }

    // stall: no new frames for 2 consecutive seconds (audio for audio-only), a WebRTC freeze, or VLC buffering
    const hasVideo = !!s.video;
    let frameStall = false;
    if (hasVideo && this.shown > 0) { this.noFrame = (s.shown || 0) === 0 ? this.noFrame + 1 : 0; frameStall = this.noFrame >= 2; }
    else if (!hasVideo && this.audioPlayed > 0) { this.noFrame = (s.audioPlayed || 0) === 0 ? this.noFrame + 1 : 0; frameStall = this.noFrame >= 2; }
    const bufStall = s.bufferPct != null && s.bufferPct < 100 && (this.shown > 0 || this.audioPlayed > 0);
    const stall = !st.paused && (frameStall || bufStall || (s.freezeDelta || 0) > 0);   // a paused player isn't stalled
    if (stall && !this.inStall) this.stallCount++;
    this.inStall = stall;
    if (stall) this.stallSec += (s.freezeSecDelta > 0 ? Math.max(dt, s.freezeSecDelta) : dt);
    this.computeScore();
  }
  get avg60() { return this.win.length ? this.win.reduce((a, b) => a + b, 0) / this.win.length : null; }
  get std60() { const m = this.avg60; return this.win.length ? Math.sqrt(this.win.reduce((a, v) => a + (v - m) ** 2, 0) / this.win.length) : 0; }
  get cv() { const m = this.avg60; return m > 1000 ? this.std60 / m : 0; }
  get min60() { return this.win.length ? Math.min(...this.win) : null; }
  get max60() { return this.win.length ? Math.max(...this.win) : null; }
  get sessionAvg() { return this.sessionSec ? this.totalBytes * 8 / this.sessionSec : 0; }
  get dropPct() { const t = this.shown + this.dropped; return t ? 100 * this.dropped / t : 0; }
  get audioLossPct() { const t = this.audioPlayed + this.audioLost; return t ? 100 * this.audioLost / t : 0; }
  get rebufferPct() { return this.sessionSec ? 100 * this.stallSec / this.sessionSec : 0; }
  get loss60() {
    const s = this.last;
    if (s && s.lossWindowPct != null) return s.lossWindowPct;           // probe already windowed
    return this.lossWin.length ? this.lossWin.reduce((a, b) => a + b, 0) / this.lossWin.length : null;
  }
  get totalLossPct() { const t = this.pktsRecv + this.pktsLost; return t ? 100 * this.pktsLost / t : null; }
  computeScore() {
    const s = this.last;
    if (!s || this.sessionSec < 1) { this.score = null; return; }
    let sc = 100;
    if (s.video) sc -= Math.min(30, this.dropPct * 3);
    sc -= Math.min(30, this.rebufferPct * 3);
    if (this.win.length >= 5) sc -= Math.min(15, Math.max(0, this.cv - 0.25) * 20);
    const l = this.loss60; if (l != null) sc -= Math.min(20, l * 2);
    if (s.jitterMs != null && s.jitterSource === 'rtp') sc -= Math.min(10, Math.max(0, s.jitterMs - 30) / 5);
    sc -= Math.min(10, (this.corrupt + this.disc) / Math.max(1, this.sessionSec / 60));
    sc -= Math.min(10, this.audioLossPct * 2);
    if (this.inStall) sc -= 10;
    if (audioStats.silentSec >= 5) sc -= 15;                         // audio dropped out
    if (performance.now() - audioStats.lastClipT < 10000) sc -= 5;   // recent clipping
    if (captions.gapAlert()) sc -= 10;                                // captions dropped out while audio present
    if (s.vlcWarn) {                                                  // VLC timing trouble (choppy playback)
      if (s.vlcWarn.pcrLate + s.vlcWarn.deadlock > 0) sc -= 15;
      if (s.vlcWarn.late > 30) sc -= 5;
    }
    if (isSrt(st.url) && s.rttMs != null && ((st.settings.srt && st.settings.srt.latency) || SRT_DEFAULT_LATENCY) < 4 * s.rttMs) sc -= 10;
    this.score = Math.round(Math.max(0, Math.min(100, sc)));
  }
  get label() {
    const s = this.score;
    return s == null ? '—' : s >= 90 ? 'Excellent' : s >= 75 ? 'Good' : s >= 55 ? 'Fair' : s >= 35 ? 'Poor' : 'Bad';
  }
}

// ============================================================ app state
const st = {
  mode: null, url: null, userStopped: true, playT0: 0, paused: false, fs: false,
  settings: { recentUrls: [], networkCachingMs: 1000, autoReconnect: true, showOsd: false, hardwareDecoding: true, volume: 80, muted: false, stun: 'stun:stun.l.google.com:19302',
    engine: 'auto', hlsEngine: 'ffmpeg', loudTarget: -23, silenceDb: -60, vlcAudioMeters: true,
    hlsLowLatency: false, srtEngine: 'ffmpeg', ffTranscode: false, hwDecoder: 'auto', vlcSmooth: false, vlcDeinterlace: false, showCaptions: false, captionGapS: 30, layout: 'data', browserMeters: true, srt: { latency: null, passphrase: '', keyLength: 0, streamId: '' } },
  recording: false, reconnectTimer: null, reconnectAttempt: 0, vlcState: 'Idle', logUnread: 0
};
const metrics = new Metrics();
const charts = {};
const rtc = { pc: null, prev: null, timer: null, discTimer: null, answerWait: null, stream: null, gen: 0 };
const ffS = { active: false, player: null, timer: null, gen: 0, host: null, prevQ: null, framesSeen: false, info: null, waiting: 0, t: 0, prevHost: null, win: [] };
const hlsS = { hls: null, timer: null, acc: null, prevQ: null, waiting: 0, gen: 0, fatalRetries: 0, framesSeen: false, last: {} };
const video = $('#rtcVideo');          // HLS and FFmpeg (MSE) element: the audio meters capture this one
const rtcVideo = $('#webrtcVideo');    // WebRTC only: never captured, never shared with another engine
const curVideo = () => st.mode === 'whep' ? rtcVideo : video;

// ============================================================ stats panel definition
const SECTIONS = [
  ['Connection', ['Engine', 'State', 'Protocol', 'Host', 'Uptime', 'Startup time', 'Reconnects', 'Buffer']],
  ['Bandwidth', ['Throughput now', 'Average (60 s)', 'Min / max (60 s)', 'Peak (session)', 'Session average', 'Stability', 'Downloaded', 'Available (est.)']],
  ['Network path', ['Round-trip time', 'Network jitter', 'Packet loss (60 s)', 'Packets lost (total)', 'NACK / PLI / FIR', 'Route']],
  ['FFmpeg', ['Input speed', 'Player buffer', 'TS continuity errors', 'Corrupt packets', 'Timestamp warnings', 'Audio processing', 'Video processing', 'FFmpeg build']],
  ['HLS', ['Playlist', 'Live latency', 'Buffer ahead', 'Segment duration', 'Segment load time', 'Download speed', 'Quality level', 'Quality switches', 'Segment errors']],
  ['Stream', ['Payload bitrate', 'Video codec', 'Resolution', 'Frame rate', 'Decoder', 'Audio codec', 'Audio format', 'Overhead']],
  ['Audio levels', ['Loudness (M / S / I)', 'Audio peak', 'Audio alerts']],
  ['Playback health', ['Diagnosis', 'VLC timing warnings', 'Rendered FPS', 'Decoded FPS', 'Dropped frames', 'Audio loss', 'Corrupted packets', 'Discontinuities', 'Stalls / freezes', 'Stall time', 'Rebuffer ratio']]
];
const rowEls = {};
function buildStats() {
  const pane = $('#pane-stats');
  pane.innerHTML = SECTIONS.map(([t, rows]) =>
    `<section class="card" data-sec="${t}"${t === 'HLS' ? ' hidden' : ''}><h3>${t}</h3><dl class="rows">${rows.map(r =>
      `<dt data-k="${r}">${r}</dt><dd data-k="${r}"><span class="dot"></span><span class="v">—</span></dd>`).join('')}</dl></section>`).join('');
  pane.querySelectorAll('dd').forEach(dd => rowEls[dd.dataset.k] = dd);
}
function kpiLevel(sel, lvl) {
  const box = $(sel) && $(sel).closest('.kpi, .health'); if (!box) return;
  if (box.dataset.lvl !== lvl) { box.dataset.lvl = lvl; box.classList.toggle('issue-warn', lvl === 'warn'); box.classList.toggle('issue-bad', lvl === 'bad'); }
}
// Red is kept for what degrades what the viewer sees or hears: the picture (stalls, freezes, black, blocking, dropped
// frames, judder, a low quality score, no picture at all) and sound that is missing or distorted (silence, a silent
// channel, dropouts, clipping). Everything else (network, transport errors, loudness, compliance, captions, encoding,
// this PC, delivery) tops out at amber. Percentages only go red from 10%.
const RED_ROWS = new Set(['State', 'Dropped frames', 'Rebuffer ratio', 'Black picture', 'Frozen picture', 'Blockiness', 'Frame cadence',
  'Bars / no signal', 'Picture quality (est.)', 'PSNR (est.)', 'Silence', 'Audio alerts', 'Clipping', 'Channels', 'Audio loss', 'Clicks / dropouts']);
function setRow(k, text, lvl = '', title) {
  const dd = rowEls[k]; if (!dd) return;
  if (lvl === 'bad' && !RED_ROWS.has(k)) lvl = 'warn';
  const v = dd.lastElementChild;
  if (v.textContent !== text) v.textContent = text;
  // only touch the DOM when something changed (about 60 rows are refreshed every second)
  // "nax" (n/a rows, which the Data view can hide) is set here too, so the class isn't rewritten twice every second
  const cls = (lvl || '') + (text === '—' || text.startsWith('n/a') ? ' na' : '') + (/^n\/a/i.test(text) ? ' nax' : ''), tip = title || text;
  if (dd.className !== cls) dd.className = cls;
  if (dd.title !== tip) dd.title = tip;
}

// ============================================================ logging
const logAll = [];   // every line since start (or since Clear), for "Copy all logs"; the list on screen keeps the last 600
function log(msg, kind = '', fromHost = false) {
  if (!fromHost) send({ type: 'logLine', msg: (kind ? kind + ': ' : '') + msg });   // host lines are already in its log
  logAll.push(`${fmt.time()}  ${kind ? kind + ': ' : ''}${msg}`); if (logAll.length > 20000) logAll.shift();
  const li = document.createElement('li');
  if (kind) li.className = kind;
  li.innerHTML = `<time>${fmt.time()}</time>`;
  li.appendChild(document.createTextNode(msg));
  const ol = $('#log');
  ol.appendChild(li);
  while (ol.children.length > 600) ol.firstChild.remove();
  const pane = $('#pane-log');
  if (pane.classList.contains('active')) pane.scrollTop = pane.scrollHeight;
  else if (kind === 'err') { st.logUnread++; ['#logCount', '#logCount2'].forEach(id => { const c = $(id); if (c) { c.textContent = st.logUnread; c.hidden = false; } }); }
}

// ============================================================ engine selection
function isWhep(url) {
  if (/^wheps?:\/\//i.test(url)) return true;
  try { const u = new URL(url); return /\.whep$/i.test(u.pathname) || /\/whep(\/|$)/i.test(u.pathname); } catch { return false; }
}
const normalizeWhep = url => url.replace(/^whep:\/\//i, 'http://').replace(/^wheps:\/\//i, 'https://');
const isLocal = url => /^[a-z]:[\\/]/i.test(url) || url.startsWith('\\\\') || /^file:/i.test(url);
function protocolOf(url) {
  if (!url) return '—';
  if (isLocal(url)) return 'Local file';
  if (isWhep(url)) return 'WebRTC (WHEP)';
  try {
    const u = new URL(url), p = u.protocol.replace(':', '').toUpperCase();
    if (/\.m3u8$/i.test(u.pathname)) return 'HLS over ' + p + (st.mode === 'hls' ? ' (hls.js)' : st.mode === 'vlc' ? ' (VLC)' : '');
    if (/\.mpd$/i.test(u.pathname)) return 'DASH over ' + p;
    return p;
  } catch { return '—'; }
}
function hostOf(url) { try { const u = new URL(normalizeWhep(url)); return u.host || '—'; } catch { return '—'; } }
function isHls(url) { try { const u = new URL(url); return /^https?:$/.test(u.protocol) && /\.m3u8$/i.test(u.pathname); } catch { return false; } }
const isSrt = url => /^srt:\/\//i.test(url || '');
/** Decide which engine plays a URL: 'whep' (WebRTC), 'hls' (hls.js in the browser) or 'vlc'. */
function resolveEngine(url) {
  const e = resolveEngine0(url);
  return e === 'vlc' && window.SS_MAC ? 'ffmpeg' : e;
}
function resolveEngine0(url) {
  if (isWhep(url)) return 'whep';
  const pref = st.settings.engine || 'auto';
  if (pref === 'vlc') return 'vlc';
  if (pref === 'ffmpeg' && !isLocal(url)) return 'ffmpeg';
  if (isSrt(url) && st.settings.srtEngine !== 'vlc' && st.ffAvailable !== false) return 'ffmpeg';
  if (isHls(url)) {
    if (pref === 'browser' || st.settings.hlsEngine === 'browser' || st.hlsBrowserForUrl === url) return 'hls';
    if (st.settings.hlsEngine === 'vlc') return 'vlc';
    if (window.SS_MOBILE) return 'vlc';   // phones: VLC decodes straight to the screen; the app relays and analyses the stream
    return st.ffAvailable !== false ? 'ffmpeg' : 'hls';   // default: FFmpeg (reliable audio, captions, steady pacing)
  }
  return 'vlc';
}
function updateBadge() {
  const b = $('#engineBadge'), url = $('#url').value.trim();
  const m = st.mode && !st.userStopped ? st.mode : (url ? resolveEngine(url) : null);
  b.className = 'badge' + (m ? ' ' + m : '');
  b.textContent = m === 'whep' ? 'WEBRTC' : m === 'hls' ? 'HLS.JS' : m === 'ffmpeg' ? 'FFMPEG' : m === 'vlc' ? 'VLC' : 'AUTO';
  $('#srtBar').hidden = !isSrt(url);
}

// ============================================================ playback control
function play(isReconnect = false, forceEngine = null) {
  const url = $('#url').value.trim().replace(/^"(.*)"$/, '$1');
  if (!url) { $('#url').focus(); return; }
  teardown();
  clearTimeout(st.reconnectTimer);
  if (!isReconnect) {
    metrics.reset();
    audioStats.reset();
    captions.reset();
    Object.values(charts).forEach(c => c.clear());
    st.reconnectAttempt = 0;
    addRecent(url);
    log('Opening ' + url);
  } else {
    metrics.reconnects++;
    log(`Reconnecting (attempt ${st.reconnectAttempt})…`, 'warn');
  }
  st.url = url; st.userStopped = false; st.paused = false; st.playT0 = performance.now(); st.session = (st.session || 0) + 1;
  // a stream whose audio needed FFmpeg keeps using it (reconnects, replays) while Auto is selected
  st.mode = forceEngine || (st.udpNicUrl === url && st.ffAvailable !== false ? 'ffmpeg' : st.ffForUrl === url && (st.settings.engine || 'auto') === 'auto' ? 'ffmpeg' : resolveEngine(url));
  if (st.mode === 'vlc' && window.SS_MAC) st.mode = 'ffmpeg';   // the Mac version has no VLC engine: FFmpeg plays everything VLC would
  st.vlcState = 'Opening'; st.udpHelp = false;
  $('#stage').classList.toggle('web', st.mode !== 'vlc');
  $('#stage').classList.toggle('rtc', st.mode === 'whep');
  $('#stageEmpty').hidden = true;
  showStageMsg('Connecting…');
  updateBadge();
  log(`Engine: ${st.mode === 'whep' ? 'WebRTC' : st.mode === 'hls' ? 'hls.js (browser)' : st.mode === 'ffmpeg' ? 'FFmpeg → browser' : 'VLC'}`);
  if (st.mode !== 'vlc') send({ type: 'state', action: `${st.mode} playing ${url}`, engine: st.mode, tap: false });
  if (st.mode !== 'vlc') ensureAudioGraph();
  if (st.mode === 'whep') startWhep(normalizeWhep(url));
  else if (st.mode === 'hls') { startHls(url); ensureAudioGraph().then(attachAudioSource); }
  else if (st.mode === 'ffmpeg') { startFfmpeg(url); ensureAudioGraph(); }
  else send({ type: 'vlcPlay', url, caching: st.settings.networkCachingMs, hw: st.settings.hwDecoder || (st.settings.hardwareDecoding === false ? 'none' : 'auto'), srt: isSrt(url) ? srtOptions() : null,
              audioTap: st.settings.vlcAudioMeters !== false, captions: !!st.settings.showCaptions,
              smooth: !!st.settings.vlcSmooth, deinterlace: !!st.settings.vlcDeinterlace, hls: isHls(url) });
  vlcDiag.reset();
  layoutVideo();
  render();
}

function stop() {
  const wasPlaying = !!st.mode && !st.userStopped;
  st.userStopped = true;
  clearTimeout(st.reconnectTimer);
  teardown();
  st.mode = null;
  st.vlcState = 'Stopped';
  $('#stage').classList.remove('web', 'rtc');
  $('#stageEmpty').hidden = false;
  showStageMsg(null);
  $('#osd').hidden = true;
  layoutVideo();
  updateBadge();
  if (wasPlaying) log('Stopped');
  send({ type: 'state', action: 'idle', engine: '', tap: false });
  render();
}

function teardown() {
  if (st.mode === 'vlc') send({ type: 'vlcStop' });
  if (rtc.pc) {
    rtc.gen++;
    clearInterval(rtc.timer); clearTimeout(rtc.discTimer);
    try { rtc.pc.close(); } catch { }
    rtc.pc = null; rtc.prev = null;
    if (rtc.answerWait) { rtc.answerWait.reject(new Error('cancelled')); rtc.answerWait = null; }
    send({ type: 'whepStop' });
  }
  if (ffS.active) {
    ffS.gen++; ffS.active = false;
    clearInterval(ffS.timer);
    if (ffS.player) { try { ffS.player.pause(); ffS.player.unload(); ffS.player.detachMediaElement(); ffS.player.destroy(); } catch { } ffS.player = null; }
    send({ type: 'ffStop' });
  }
  if (hlsS.hls) {
    hlsS.gen++;
    clearInterval(hlsS.timer);
    try { hlsS.hls.destroy(); } catch { }
    hlsS.hls = null;
  }
  if (aud.cur) { try { aud.cur.disconnect(); } catch { } aud.cur = null; aud.curId = ''; }
  video.srcObject = null;
  video.removeAttribute('src');
  try { video.load(); } catch { }
  if (rtcVideo.srcObject) { rtcVideo.srcObject = null; try { rtcVideo.load(); } catch { } }
}

/** Called when playback (re)starts: the reconnect back-off resets only after 30 s of stable playing, so a stream
    that plays for a second and drops again backs off (1, 2, 3 … 10 s) instead of restarting every second. */
function markPlaying() {
  clearTimeout(st.stableTimer);
  const s0 = st.session;
  st.stableTimer = setTimeout(() => { if (st.session === s0 && !st.userStopped) st.reconnectAttempt = 0; }, 30000);
}
function maybeReconnect(reason) {
  if (st.userStopped || !st.settings.autoReconnect || !st.url || isLocal(st.url)) return;
  st.reconnectAttempt++;
  const delay = Math.min(10, st.reconnectAttempt) * 1000;
  log(`Stream lost (${reason}); reconnecting in ${delay / 1000} s`, 'warn');
  showStageMsg(`Stream lost — reconnecting in ${delay / 1000} s…`);
  clearTimeout(st.reconnectTimer);
  st.reconnectTimer = setTimeout(() => { if (!st.userStopped) play(true); }, delay);
}

function togglePause() {
  if (!st.mode || st.userStopped) return;
  st.paused = !st.paused;
  log(st.paused ? 'Paused (alerts are suspended while paused)' : 'Resumed');
  metrics.noFrame = 0;
  if (st.mode !== 'vlc') st.paused ? curVideo().pause() : curVideo().play().catch(() => { });
  else send({ type: 'vlcPause' });
  setIcon($('#btnPause'), st.paused ? 'play' : 'pause');
}

function showStageMsg(text) {
  const el = $('#stageMsg');
  el.hidden = !text;
  if (text) el.textContent = text;
}
/** Windows: a UDP stream sent nothing. Says why, with a button when Windows Firewall is the cause. */
function showUdpHelp(m) {
  const fw = m.firewall, blocked = fw === 'Blocked' || fw === 'NoRule';
  const text = blocked
    ? 'No data is arriving. Windows Firewall ' + (fw === 'Blocked' ? 'is set to block UDP streams to StreamScope.' : 'has no rule that lets StreamScope receive UDP streams.')
      + (m.managed ? ' Your organisation manages the firewall, so you may need to ask your IT team.' : '')
    : 'No data is arriving. ' + (fw === 'Unknown' ? 'Windows Firewall couldn\'t be checked.' : 'Windows Firewall isn\'t blocking it.')
      + ' Check that the stream is being sent to this network. Other security software on this PC may also be blocking StreamScope.';
  log(text, 'err');
  st.udpHelp = true;   // VLC's window is drawn above the page: layoutVideo hides it while this shows
  showStageMsg(text);
  if (blocked) {
    const b = document.createElement('button');
    b.className = 'btn primary'; b.textContent = 'Allow in firewall'; b.title = 'Windows asks for an administrator';
    b.onclick = () => { b.disabled = true; send({ type: 'firewallAllow' }); };
    $('#stageMsg').append(document.createElement('br'), b);
  }
  layoutVideo();
}

// Counts frames the WebRTC element actually paints (not just decodes), so "decoded but not displayed"
// can be detected and repaired by re-attaching the stream.
function watchRendering() {
  if (!rtcVideo.requestVideoFrameCallback) return;
  const tok = rtc.paintTok = {};   // a repair starts a new chain; older chains stop (they used to double the count)
  const cb = () => { if (tok !== rtc.paintTok) return; rtc.painted = (rtc.painted || 0) + 1; rtcVideo.requestVideoFrameCallback(cb); };
  rtcVideo.requestVideoFrameCallback(cb);
}

// play() rejects with AbortError whenever a new load interrupts it (routine with hls.js). Only a real
// autoplay block (NotAllowedError) justifies starting muted, and then the first click unmutes.
let autoMuted = false;
function safePlay(el = curVideo()) {
  el.play().catch(e => {
    if (e && e.name === 'NotAllowedError') {
      autoMuted = true; el.muted = true;
      el.play().catch(() => { });
      log('Autoplay with sound was blocked: click anywhere to unmute', 'warn');
    }
  });
}
document.addEventListener('pointerdown', () => { if (autoMuted) { autoMuted = false; applyVolume(); } }, true);
video.addEventListener('playing', () => { if (!autoMuted) applyVolume(); });
rtcVideo.addEventListener('playing', () => { if (!autoMuted) applyVolume(); if (st.mode === 'whep') showStageMsg(null); });

// ============================================================ WHEP / WebRTC
async function startWhep(url) {
  const gen = ++rtc.gen;
  const ice = st.settings.stun ? [{ urls: st.settings.stun.split(',').map(s => s.trim()).filter(Boolean) }] : [];
  const pc = new RTCPeerConnection({ iceServers: ice, bundlePolicy: 'max-bundle' });
  rtc.pc = pc; rtc.prev = null;
  Object.assign(rtc, { painted: 0, paintedPrev: 0, noPaint: 0, repairs: 0, codecLogged: false, decodedNoPaint: false, decLogged: null, displayChecked: false });
  const stream = new MediaStream();
  rtc.stream = stream;
  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.addTransceiver('audio', { direction: 'recvonly' });
  pc.ontrack = e => {
    stream.addTrack(e.track);
    if (e.track.kind === 'audio') ensureAudioGraph().then(attachAudioSource);
    if (rtcVideo.srcObject !== stream) { rtcVideo.srcObject = stream; watchRendering(); }
    safePlay(rtcVideo);
  };
  pc.onconnectionstatechange = () => {
    if (gen !== rtc.gen) return;
    const s = pc.connectionState;
    log('WebRTC ' + s, s === 'failed' ? 'err' : s === 'disconnected' ? 'warn' : '');
    clearTimeout(rtc.discTimer);
    if (s === 'connected') { markPlaying(); showStageMsg(null); }
    if (s === 'failed') maybeReconnect('WebRTC connection failed');
    if (s === 'disconnected') rtc.discTimer = setTimeout(() => {
      if (gen === rtc.gen && pc.connectionState === 'disconnected') maybeReconnect('WebRTC disconnected');
    }, 5000);
    render();
  };
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIceGathering(pc, 2500);
    if (gen !== rtc.gen) return;
    log('Sending WHEP offer…');
    const answer = await whepExchange(url, pc.localDescription.sdp);
    if (gen !== rtc.gen) return;
    await pc.setRemoteDescription({ type: 'answer', sdp: answer });
    log('WHEP answer received; connecting media…');
    rtc.timer = setInterval(() => pollRtc(gen), 1000);
  } catch (e) {
    if (gen !== rtc.gen || e.message === 'cancelled') return;
    log('WHEP error: ' + e.message, 'err');
    showStageMsg('Could not connect: ' + e.message);
    maybeReconnect('WHEP error');
  }
}

function waitIceGathering(pc, timeout) {
  return new Promise(res => {
    if (pc.iceGatheringState === 'complete') return res();
    const t = setTimeout(res, timeout);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
  });
}

// The host performs the HTTP POST (no CORS restrictions). Without a host (browser testing) use fetch.
function whepExchange(url, sdp) {
  if (!host) {
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: sdp })
      .then(async r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); });
  }
  return new Promise((resolve, reject) => {
    rtc.answerWait = { resolve, reject };
    send({ type: 'whepOffer', url, sdp });
  });
}

async function pollRtc(gen) {
  const pc = rtc.pc;
  if (!pc || gen !== rtc.gen) return;
  let rep;
  try { rep = await pc.getStats(); } catch { return; }
  const byId = new Map(); let v = null, a = null, transport = null, pair = null;
  rep.forEach(r => {
    byId.set(r.id, r);
    if (r.type === 'inbound-rtp') { if (r.kind === 'video') v = r; else if (r.kind === 'audio') a = r; }
    else if (r.type === 'transport') transport = r;
  });
  if (transport && transport.selectedCandidatePairId) pair = byId.get(transport.selectedCandidatePairId);
  if (!pair) rep.forEach(r => { if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated) pair = r; });

  const n = x => x || 0;
  const cur = {
    t: performance.now(),
    payload: n(v && v.bytesReceived) + n(a && a.bytesReceived),
    hdr: n(v && v.headerBytesReceived) + n(a && a.headerBytesReceived),
    recv: n(v && v.packetsReceived) + n(a && a.packetsReceived),
    lost: n(v && v.packetsLost) + n(a && a.packetsLost),
    dec: n(v && v.framesDecoded), drop: n(v && v.framesDropped),
    jbd: n(v && v.jitterBufferDelay), jbc: n(v && v.jitterBufferEmittedCount),
    conc: n(a && a.concealedSamples), samples: n(a && a.totalSamplesReceived),
    frz: n(v && v.freezeCount), frzDur: n(v && v.totalFreezesDuration)
  };
  const p = rtc.prev; rtc.prev = cur;
  if (!p) return;
  const dt = (cur.t - p.t) / 1000 || 1, d = k => Math.max(0, cur[k] - p[k]);
  const dRecv = d('recv'), dLost = Math.max(0, cur.lost - p.lost);
  const local = pair && byId.get(pair.localCandidateId), remote = pair && byId.get(pair.remoteCandidateId);
  const codecOf = r => { const c = r && byId.get(r.codecId); return c ? c.mimeType.split('/')[1] : null; };
  // painted frames (what is really on screen) vs decoded frames
  const painted = (rtc.painted || 0) - (rtc.paintedPrev || 0); rtc.paintedPrev = rtc.painted || 0;
  const canCount = !!rtcVideo.requestVideoFrameCallback;
  const fps = canCount ? painted / dt : (v && v.framesPerSecond != null ? v.framesPerSecond : d('dec') / dt);
  if (v && !rtc.codecLogged && v.codecId && byId.get(v.codecId)) {
    rtc.codecLogged = true;
    const c = byId.get(v.codecId);
    log(`WebRTC video: ${c.mimeType}${c.sdpFmtpLine ? ' (' + c.sdpFmtpLine + ')' : ''}${v.decoderImplementation ? ' · decoder ' + v.decoderImplementation : ''}`);
  }
  // the decoder name often arrives a few seconds after the codec: log it once known, plus a one-off display check
  if (v && v.decoderImplementation && rtc.decLogged !== v.decoderImplementation) {
    rtc.decLogged = v.decoderImplementation;
    log(`WebRTC decoder: ${v.decoderImplementation}${v.powerEfficientDecoder ? ' (hardware)' : v.powerEfficientDecoder === false ? ' (software)' : ''}`);
  }
  if (!rtc.displayChecked && metrics.startup != null && performance.now() - st.playT0 > metrics.startup * 1000 + 6000) {
    rtc.displayChecked = true;
    const r = rtcVideo.getBoundingClientRect(), cs = getComputedStyle(rtcVideo);
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const name = el => !el ? 'nothing' : el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).join('.') : '');
    log(`WebRTC display check: element ${rtcVideo.videoWidth}×${rtcVideo.videoHeight} shown at ${Math.round(r.width)}×${Math.round(r.height)}, ` +
        `display ${cs.display}, painted ${fps.toFixed(0)} fps, ready ${rtcVideo.readyState}, paused ${rtcVideo.paused}, on top: ${name(top)}`);
  }
  // Decoder producing frames but nothing painted for 3 s: re-attach the stream (up to 3 times).
  if (canCount && d('dec') > 0 && painted === 0) rtc.noPaint = (rtc.noPaint || 0) + 1; else rtc.noPaint = 0;
  if (rtc.noPaint === 3) {
    rtc.repairs = (rtc.repairs || 0) + 1;
    if (rtc.repairs <= 3) {
      log(`WebRTC video is decoding (${(d('dec') / dt).toFixed(0)} fps) but not being displayed: re-attaching (attempt ${rtc.repairs})`, 'warn');
      rtcVideo.srcObject = null; rtcVideo.srcObject = rtc.stream; watchRendering(); safePlay(rtcVideo);
    } else if (rtc.repairs === 4) {
      log(`WebRTC video still not displayed (decoder ${v && v.decoderImplementation || '?'}, element ${rtcVideo.videoWidth}×${rtcVideo.videoHeight}, readyState ${rtcVideo.readyState})`, 'err');
    }
    rtc.noPaint = 0;
  }
  rtc.decodedNoPaint = canCount && d('dec') > 0 && painted === 0;
  rtc.vStats = v; rtc.vCodec = v && byId.get(v.codecId);
  const connected = pc.connectionState === 'connected';
  const sample = {
    engine: 'whep', dt, connected, state: pc.connectionState,
    netBytes: d('payload') + d('hdr'), payloadBytes: d('payload'),
    netBps: (d('payload') + d('hdr')) * 8 / dt, payloadBps: d('payload') * 8 / dt,
    shown: canCount ? painted : Math.max(0, d('dec') - d('drop')), decoded: d('dec'), dropped: d('drop'),
    fpsShown: fps, fpsDecoded: d('dec') / dt, fpsDropped: d('drop') / dt,
    audioPlayed: Math.max(0, d('samples') - d('conc')), audioLost: d('conc'),
    pktsRecv: dRecv, pktsLost: dLost, lossPct: dRecv + dLost ? 100 * dLost / (dRecv + dLost) : 0,
    rttMs: pair && pair.currentRoundTripTime != null ? pair.currentRoundTripTime * 1000 : null,
    rttSource: 'ICE',
    jitterMs: v && v.jitter != null ? v.jitter * 1000 : a && a.jitter != null ? a.jitter * 1000 : null, jitterSource: 'rtp',
    jbMs: d('jbc') ? d('jbd') / d('jbc') * 1000 : null,
    freezeDelta: d('frz'), freezeSecDelta: d('frzDur'), freezes: cur.frz,
    nack: n(v && v.nackCount), pli: n(v && v.pliCount), fir: n(v && v.firCount),
    availBps: pair && pair.availableIncomingBitrate,
    route: local ? `${local.candidateType}/${local.protocol}${local.relayProtocol ? ' via TURN-' + local.relayProtocol : ''} → ${remote ? remote.candidateType : '?'}` : null,
    video: v && v.frameWidth ? {
      codec: codecOf(v), w: v.frameWidth, h: v.frameHeight, fps: v.framesPerSecond,
      decoder: v.decoderImplementation ? v.decoderImplementation + (v.powerEfficientDecoder ? ' (hardware)' : v.powerEfficientDecoder === false ? ' (software)' : '') : null
    } : null,
    audio: a && (a.bytesReceived || 0) > 0 ? { codec: codecOf(a), rate: (byId.get(a.codecId) || {}).clockRate, ch: (byId.get(a.codecId) || {}).channels } : null
  };
  if (metrics.startup == null && sample.shown > 0) metrics.startup = (performance.now() - st.playT0) / 1000;
  ingest(sample);
}

rtcVideo.addEventListener('loadeddata', () => {
  if (st.mode === 'whep' && metrics.startup == null) {
    metrics.startup = (performance.now() - st.playT0) / 1000;
    log(`First frame after ${metrics.startup.toFixed(2)} s`);
  }
});
video.addEventListener('loadeddata', () => {
  if (st.mode !== 'vlc' && metrics.startup == null) {
    metrics.startup = (performance.now() - st.playT0) / 1000;
    log(`First frame after ${metrics.startup.toFixed(2)} s`);
  }
});

// ============================================================ HLS (hls.js in the browser)
function tokenParam(url) { try { return new URL(url).searchParams.get('token'); } catch { return null; } }

// Audio the browser's media pipeline can't decode (Dolby AC-3 / E-AC-3 / AC-4, DTS…). hls.js then plays the picture
// with no sound. The FFmpeg engine re-encodes audio to AAC, so StreamScope switches to it.
function audioCodecUnsupported(codec) {
  if (!codec) return false;
  const c = String(codec).split(',').map(x => x.trim()).find(x => /^(ac-3|ec-3|ac-4|mp4a\.a[56]|dts|dtsc|dtse|dtsh|dtsl|opus|flac|mp4a\.40\.34)/i.test(x) || /^(ac-3|ec-3)$/i.test(x));
  if (!c) return false;
  try { return !(window.MediaSource && MediaSource.isTypeSupported(`audio/mp4; codecs="${c}"`)); } catch { return true; }
}
const dolbyName = c => /ec-3|mp4a\.a6/i.test(c) ? 'Dolby Digital Plus (E-AC-3)' : /ac-3|mp4a\.a5/i.test(c) ? 'Dolby Digital (AC-3)' : /ac-4/i.test(c) ? 'Dolby AC-4' : /dts/i.test(c) ? 'DTS' : c;
function hlsAudioFallback(gen, codec, why) {
  if (gen !== hlsS.gen || hlsS.audioFallback || st.userStopped) return;
  hlsS.audioFallback = true;
  const name = codec ? dolbyName(codec) : 'not playable by the browser engine';
  if ((st.settings.engine || 'auto') !== 'auto') {
    log(`This stream's audio is ${name}, which the browser engine can't decode, so there is no sound. Choose FFmpeg (or VLC) in the engine menu to hear it.`, 'err');
    showStageMsg(null);
    return;
  }
  if (st.ffAvailable === false) { log(`Audio is ${name}: the browser engine can't decode it; switching to VLC`, 'warn'); play(true, 'vlc'); return; }
  log(codec ? `Audio is ${name}${why ? ' (' + why + ')' : ''}: the browser engine can't decode it, so switching to the FFmpeg engine (converts the audio to AAC)`
            : `No usable audio from the browser engine (${why}): switching to the FFmpeg engine (converts the audio to AAC)`, 'warn');
  hlsS.dead = true;
  st.ffForUrl = st.url;
  play(true, 'ffmpeg');
}

/** Audio formats announced in an MPEG-TS segment's PMT that browsers can't decode (null if none). */
function tsUndecodableAudio(buf) {
  try {
    const b = new Uint8Array(buf);
    let pmtPid = -1;
    for (let o = 0; o + 188 <= b.length && o < 188 * 400; o += 188) {
      if (b[o] !== 0x47) { const n = b.indexOf(0x47, o + 1); if (n < 0) break; o = n - 188; continue; }
      const pid = ((b[o + 1] & 0x1f) << 8) | b[o + 2], pusi = b[o + 1] & 0x40, afc = (b[o + 3] >> 4) & 3;
      if (!pusi || !(afc & 1)) continue;
      let p = o + 4 + (afc & 2 ? b[o + 4] + 1 : 0);
      p += b[p] + 1;                                   // pointer field
      if (pid === 0 && b[p] === 0x00) { pmtPid = ((b[p + 10] & 0x1f) << 8) | b[p + 11]; continue; }
      if (pid === pmtPid && b[p] === 0x02) {
        const end = p + 3 + (((b[p + 1] & 0x0f) << 8) | b[p + 2]) - 4;
        let q = p + 12 + (((b[p + 10] & 0x0f) << 8) | b[p + 11]);
        while (q + 5 <= end) {
          const type = b[q], esLen = ((b[q + 3] & 0x0f) << 8) | b[q + 4];
          if (type === 0x81) return 'ac-3';
          if (type === 0x87) return 'ec-3';
          if (type === 0x82 || type === 0x85 || type === 0x86 || type === 0x8a) return 'dts';
          if (type === 0x06) {                          // DVB: private data, identified by descriptor
            for (let d = q + 5; d + 2 <= q + 5 + esLen; d += 2 + b[d + 1]) {
              if (b[d] === 0x6a) return 'ac-3';
              if (b[d] === 0x7a) return 'ec-3';
              if (b[d] === 0x7b) return 'dts';
              if (b[d] === 0x7f && b[d + 2] === 0x15) return 'ac-4';
            }
          }
          q += 5 + esLen;
        }
        return null;
      }
    }
  } catch { }
  return null;
}

function startHls(url, viaRelay = false) {
  if (!window.Hls || !Hls.isSupported()) { log('hls.js not supported here; using VLC', 'warn'); play(true, 'vlc'); return; }
  // phone app: a stream that needed the relay (no CORS headers) goes straight through it on reconnects and replays
  if (!viaRelay && window.SS_MOBILE && st.hlsRelayFor === url) { hlsS.relayWanted = url; send({ type: 'hlsRelay', url }); return; }
  hlsS.viaRelay = viaRelay;
  const gen = ++hlsS.gen;
  const origin = (() => { try { return new URL(url).host; } catch { return ''; } })();
  const token = tokenParam(url);
  hlsS.acc = { fragBytes: 0, plBytes: 0, frags: 0, loadMs: 0, ttfbMs: 0, segDur: 0 };
  hlsS.prevQ = null; hlsS.waiting = 0; hlsS.ring = []; hlsS.fatalRetries = 0; hlsS.framesSeen = false;
  hlsS.last = { switches: 0, errors: 0, segDur: null, loadMs: null, ttfbMs: null };
  hlsS.dead = false; hlsS.audioFallback = false; hlsS.tsChecked = false; hlsS.declaredAudio = null; hlsS.bufAudio = null; clearTimeout(hlsS.audioCheck);
  hlsS.url = url; hlsS.lastCT = -1; hlsS.frozen = 0; hlsS.playlist = null; hlsS.recoveries = 0;
  // Segment loader that peeks at the first media segment's program table before hls.js consumes it
  // (hls.js silently drops audio it can't play, e.g. Dolby AC-3 in TS with no CODECS in the playlist).
  const BaseLoader = Hls.DefaultConfig.loader;
  class SniffLoader extends BaseLoader {
    load(context, config, callbacks) {
      const ok = callbacks.onSuccess;
      callbacks.onSuccess = (resp, stats, ctx, nd) => {
        if (!hlsS.tsChecked && gen === hlsS.gen && resp && resp.data instanceof ArrayBuffer && resp.data.byteLength > 188) {
          hlsS.tsChecked = true;
          const bad = tsUndecodableAudio(resp.data);
          if (bad && audioCodecUnsupported(bad)) setTimeout(() => hlsAudioFallback(gen, bad, 'found in the stream'), 0);
        }
        // keyframes, timestamps and CDN headers of every segment (quality.js); before hls.js hands the data to its worker
        if (gen === hlsS.gen && typeof qSegment === 'function' && resp && resp.data instanceof ArrayBuffer) try { qSegment(resp.data, context, this.loader); } catch { }
        ok(resp, stats, ctx, nd);
      };
      super.load(context, config, callbacks);
    }
  }
  const hls = new Hls({
    fLoader: SniffLoader,
    lowLatencyMode: !!st.settings.hlsLowLatency,   // LL-HLS at the live edge stalls on some servers; opt-in
    liveSyncDurationCount: 3,
    backBufferLength: 30,
    enableWorker: true,
    enableCEA708Captions: true,
    enableWebVTT: true,
    renderTextTracksNatively: true,
    // Many tokenised CDNs (incl. some cloud video services) need the playlist's ?token= on every
    // child playlist and segment request. Add it when a same-host URL lacks it.
    xhrSetup(xhr, reqUrl) {
      if (!token) return;
      try {
        const u = new URL(reqUrl);
        if (u.host === origin && !u.searchParams.has('token')) { u.searchParams.set('token', token); xhr.open('GET', u.toString(), true); }
      } catch { }
    }
  });
  hlsS.hls = hls;
  const E = Hls.Events;
  hls.on(E.MANIFEST_PARSED, (_, d) => {
    if (gen !== hlsS.gen) return;
    const ac = [...d.levels.map(l => l.audioCodec), ...((d.audioTracks || []).map(t => t.audioCodec || (t.attrs && t.attrs.CODECS)))].filter(Boolean);
    hlsS.declaredAudio = ac[0] || ((d.audioTracks || []).length ? 'declared' : null);
    const bad = ac.find(audioCodecUnsupported);
    if (bad) { hlsAudioFallback(gen, bad, 'from the playlist'); return; }
    log(`HLS manifest: ${d.levels.length} quality level(s)${d.levels.some(l => l.height || l.bitrate) ? ' — ' + d.levels.map(l => (l.height ? l.height + 'p' : '') + (l.bitrate ? ' ' + fmt.bps(l.bitrate) : '')).join(', ') : ''}`);
    safePlay();
  });
  hls.on(E.FRAG_LOADED, (_, d) => {
    if (gen !== hlsS.gen) return;
    const s = d.frag.stats || d.stats, L = s.loading || {};
    const a = hlsS.acc;
    a.fragBytes += s.loaded || 0; a.frags++;
    if (L.end && L.start) a.loadMs += L.end - L.start;
    if (L.first && L.start) a.ttfbMs += L.first - L.start;
    a.segDur += d.frag.duration || 0;
    hlsS.last.segDur = d.frag.duration;
    if (L.end && L.start) hlsS.last.loadMs = L.end - L.start;
    if (L.first && L.start) hlsS.last.ttfbMs = L.first - L.start;
  });
  const plLoaded = (_, d) => { if (gen === hlsS.gen && d.stats) hlsS.acc.plBytes += d.stats.loaded || 0; };
  hls.on(E.LEVEL_LOADED, plLoaded);
  hls.on(E.LEVEL_LOADED, (_, d) => {
    if (gen !== hlsS.gen || hlsS.playlist) return;
    const det = d.details, f = det.fragments && det.fragments[0];
    const fmt4 = f && /\.(m4s|mp4|cmf[va]?)(\?|$)/i.test(f.url) ? 'fMP4' : 'MPEG-TS';
    hlsS.playlist = `${det.live ? 'Live' : 'VOD'} · ${fmt4} · target ${det.targetduration} s${det.partList && det.partList.length ? ' · LL-HLS parts' : ''}`;
    log(`Playlist: ${hlsS.playlist}${det.partList && det.partList.length && !st.settings.hlsLowLatency ? ' (low-latency mode off; see Options)' : ''}`);
  });
  hls.on(E.SUBTITLE_TRACKS_UPDATED, (_, d) => {
    if (gen !== hlsS.gen || !d.subtitleTracks.length) return;
    log(`Subtitle tracks: ${d.subtitleTracks.map(t => t.name || t.lang).join(', ')}`);
    hls.subtitleDisplay = !!st.settings.showCaptions;
    if (hls.subtitleTrack < 0) hls.subtitleTrack = 0;
  });
  hls.on(E.CUES_PARSED, (_, d) => { if (gen === hlsS.gen) captions.parsed(d.type, d.cues ? d.cues.length : 0); });
  hls.on(E.AUDIO_TRACK_LOADED, plLoaded);
  hls.on(E.LEVEL_SWITCHED, (_, d) => {
    if (gen !== hlsS.gen) return;
    hlsS.last.switches++;
    const l = hls.levels[d.level];
    if (hlsS.last.switches > 1) log(`Quality switch → ${l ? (l.height ? l.height + 'p ' : '') + fmt.bps(l.bitrate) : 'level ' + d.level}`);
  });
  hls.on(E.BUFFER_CODECS, (_, d) => {
    if (gen !== hlsS.gen) return;
    if (d.audio) { hlsS.bufAudio = d.audio.codec; if (audioCodecUnsupported(d.audio.codec)) hlsAudioFallback(gen, d.audio.codec, 'found in the segments'); }
  });
  hls.on(E.ERROR, (_, d) => {
    if (gen !== hlsS.gen) return;
    if ((d.details === 'bufferAddCodecError' || d.details === 'bufferIncompatibleCodecsError') && (!d.sourceBufferName || d.sourceBufferName === 'audio' || d.sourceBufferName === 'audiovideo')) {
      hlsAudioFallback(gen, (d.mimeType || '').replace(/.*codecs="?([^"]+)"?.*/, '$1') || hlsS.bufAudio || hlsS.declaredAudio, 'the browser rejected the audio');
      if (!d.fatal) return;
    }
    hlsS.last.errors++;
    const code = d.response && d.response.code ? ` (HTTP ${d.response.code})` : '';
    if (!d.fatal) { if (hlsS.last.errors <= 20) log(`HLS ${d.details}${code}`, 'warn'); return; }
    if (hlsS.dead) return;                       // this session is already being recovered
    if (d.details === 'manifestIncompatibleCodecsError') {
      // hls.js refused every quality level: see whether the playlist's audio codec is the reason
      hlsS.dead = true;
      fetch(url).then(r => r.text()).then(txt => {
        if (gen !== hlsS.gen || st.userStopped) return;   // the user moved on meanwhile
        const codecs = [...txt.matchAll(/CODECS="([^"]+)"/gi)].flatMap(m => m[1].split(','));
        const bad = codecs.find(audioCodecUnsupported);
        if (bad) hlsAudioFallback(gen, bad, 'from the playlist');
        else { log('Browser HLS could not play this stream (unsupported codecs); trying VLC…', 'warn'); play(true, 'vlc'); }
      }).catch(() => { if (gen === hlsS.gen && !st.userStopped) play(true, 'vlc'); });
      return;
    }
    log(`HLS fatal: ${d.type} / ${d.details}${code}`, 'err');
    if (d.type === Hls.ErrorTypes.MEDIA_ERROR && hlsS.fatalRetries++ < 2) { log('Recovering media error…', 'warn'); hls.recoverMediaError(); return; }
    if (d.type === Hls.ErrorTypes.NETWORK_ERROR && hlsS.fatalRetries++ < 2 && hlsS.framesSeen) { hls.startLoad(); return; }
    hlsS.dead = true;
    // Phone app: most HLS servers send no CORS headers, which stops the browser engine before anything plays. The
    // app relays the stream with the headers added (hlsRelay), so it plays here with every measurement; VLC after that.
    if (window.SS_MOBILE && !hlsS.framesSeen && !hlsS.viaRelay && st.url === url) {
      log('Browser HLS could not load this stream directly (often missing CORS headers); trying through the app\'s relay…', 'warn');
      hlsS.relayWanted = url;
      send({ type: 'hlsRelay', url });
      return;
    }
    // The stream has never played in Auto mode (not a mid-session drop): try VLC once.
    if (!hlsS.framesSeen && metrics.startup == null && metrics.reconnects === 0 && (st.settings.engine || 'auto') === 'auto') {
      log('Browser HLS could not play this stream; trying VLC…', 'warn');
      play(true, 'vlc');
      return;
    }
    showStageMsg('HLS error: ' + d.details + code);
    // the server refused the playlist itself (no permission / gone): retrying won't help, so say why and stop
    const http = d.response && d.response.code;
    if (d.details === 'manifestLoadError' && [401, 403, 404, 410].includes(http)) {
      log(`The server refused this link (HTTP ${http}${http === 403 || http === 401 ? ': the link needs a valid token or isn\'t allowed from here' : ': the stream doesn\'t exist (any more)'}). Not retrying.`, 'err');
      showStageMsg(`Server refused the link (HTTP ${http})`);
      return;
    }
    maybeReconnect('HLS ' + d.details);
  });
  // Safety net while the picture plays: the stream has audio, but the browser either decodes none of it, or decodes it to
  // pure digital silence (seen with WebView2 / Windows' AAC decoder on some AAC streams). Then use the FFmpeg engine.
  hlsS.checkT = 0;
  hlsS.audioCheck = setTimeout(function check() {
    if (gen !== hlsS.gen || hlsS.audioFallback || st.userStopped) return;
    if (!hlsS.framesSeen || video.paused) { hlsS.audioCheck = setTimeout(check, 2000); return; }
    hlsS.checkT += 2;
    const decoded = video.webkitAudioDecodedByteCount;
    const hasAudio = hlsS.bufAudio || (hlsS.declaredAudio && hlsS.declaredAudio !== 'declared') || (hls.audioTracks && hls.audioTracks.length);
    const metering = audioStats.active() && audioStats.blocks > 40;
    const allZero = metering && audioStats.maxPeak.length > 0 && audioStats.maxPeak.every(v => !(v > 0));
    if (hlsS.checkT === 6) log(`Audio check: ${hasAudio ? 'stream has audio (' + (hlsS.bufAudio || hlsS.declaredAudio) + ')' : 'no audio track found'}, ` +
      `${decoded == null ? '?' : Math.round(decoded / 1024) + ' KB'} decoded, level ${metering ? (allZero ? 'digital silence' : Math.round(dB(Math.max(...audioStats.maxPeak))) + ' dBFS peak') : 'not metered'}` +
      `${video.muted ? ', player MUTED' : ''}, volume ${Math.round(video.volume * 100)}%`);
    if (hasAudio && hlsS.checkT >= 8) {
      if (decoded === 0) { hlsAudioFallback(gen, hlsS.bufAudio || hlsS.declaredAudio, 'no audio decoded'); return; }
      if (allZero && hlsS.checkT >= 10) { hlsAudioFallback(gen, null, 'the browser engine decodes it to silence'); return; }
    }
    if (hlsS.checkT < 30) hlsS.audioCheck = setTimeout(check, 2000);
  }, 2000);
  hls.loadSource(url);
  hls.attachMedia(video);
  hlsS.timer = setInterval(() => pollHls(gen), 1000);
  hlsS.t = performance.now();
}
video.addEventListener('waiting', () => { if (st.mode === 'hls' && hlsS.framesSeen) hlsS.waiting++; });
video.addEventListener('playing', () => { if (st.mode === 'hls') { showStageMsg(null); markPlaying(); } });

function pollHls(gen) {
  const hls = hlsS.hls;
  if (!hls || gen !== hlsS.gen) return;
  const now = performance.now(), dt = (now - hlsS.t) / 1000 || 1; hlsS.t = now;
  const a = hlsS.acc; hlsS.acc = { fragBytes: 0, plBytes: 0, frags: 0, loadMs: 0, ttfbMs: 0, segDur: 0 };
  const q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : { totalVideoFrames: 0, droppedVideoFrames: 0 };
  const p = hlsS.prevQ || q; hlsS.prevQ = q;
  const dTotal = Math.max(0, q.totalVideoFrames - p.totalVideoFrames), dDrop = Math.max(0, q.droppedVideoFrames - p.droppedVideoFrames);
  if (q.totalVideoFrames > 0) hlsS.framesSeen = true;
  const waits = hlsS.waiting; hlsS.waiting = 0;
  hlsWatchdog(hls);
  let ahead = 0;
  for (let i = 0; i < video.buffered.length; i++)
    if (video.buffered.start(i) <= video.currentTime + 0.1 && video.buffered.end(i) >= video.currentTime) ahead = video.buffered.end(i) - video.currentTime;
  // HLS arrives in per-segment bursts: report throughput over a 5 s window so it reflects the real rate.
  hlsS.ring = (hlsS.ring || []).concat([{ b: a.fragBytes + a.plBytes, p: a.fragBytes, dt }]).slice(-5);
  const rb = hlsS.ring.reduce((x, r) => x + r.b, 0), rp = hlsS.ring.reduce((x, r) => x + r.p, 0), rt = hlsS.ring.reduce((x, r) => x + r.dt, 0);
  const lvl = hls.levels && hls.levels[hls.currentLevel];
  const playing = !video.paused && video.readyState >= 2;
  const lat = hls.latency, tgt = hls.targetLatency;
  const sample = {
    engine: 'hls', dt, connected: hlsS.framesSeen || playing, state: playing ? 'Playing' : hlsS.framesSeen ? (video.paused ? 'Paused' : 'Buffering') : 'Loading',
    netBytes: a.fragBytes + a.plBytes, payloadBytes: a.fragBytes,
    netBps: rb * 8 / rt, payloadBps: rp * 8 / rt,
    shown: Math.max(0, dTotal - dDrop), decoded: dTotal, dropped: dDrop,
    fpsShown: Math.max(0, dTotal - dDrop) / dt, fpsDecoded: dTotal / dt, fpsDropped: dDrop / dt,
    rttMs: a.frags ? a.ttfbMs / a.frags : hlsS.last.ttfbMs, rttSource: 'segment TTFB',
    jitterMs: null, lossPct: null,
    freezeDelta: waits,
    availBps: hls.bandwidthEstimate || null,
    route: 'HTTP(S) · hls.js',
    hls: {
      latency: isFinite(lat) && lat > 0 ? lat : null, target: isFinite(tgt) && tgt > 0 ? tgt : null, ahead,
      segDur: hlsS.last.segDur, loadMs: a.frags ? a.loadMs / a.frags : hlsS.last.loadMs,
      speed: a.frags && a.loadMs ? (a.segDur * 1000) / a.loadMs : null,
      level: hls.currentLevel, levels: hls.levels ? hls.levels.length : 0, auto: hls.autoLevelEnabled,
      switches: Math.max(0, hlsS.last.switches - 1), errors: hlsS.last.errors, live: !!(hls.levels && hls.levels[0] && hls.levels[0].details && hls.levels[0].details.live)
    },
    video: video.videoWidth ? {
      codec: lvl && lvl.videoCodec ? lvl.videoCodec : null, w: video.videoWidth, h: video.videoHeight,
      fps: lvl && lvl.frameRate ? lvl.frameRate : null, decoder: 'Browser media pipeline (hardware when available)', bitrate: lvl && lvl.bitrate
    } : null,
    audio: lvl && lvl.audioCodec ? { codec: lvl.audioCodec } : null
  };
  ingest(sample);
}

/** Detects frozen HLS playback and tries, in order: skip a buffer gap, resume, restart loading, reload. */
function hlsWatchdog(hls) {
  const ct = video.currentTime;
  const stuck = hlsS.framesSeen && !st.paused && ct === hlsS.lastCT;
  hlsS.lastCT = ct;
  if (!stuck) { if (hlsS.frozen >= 2) log(`Playback resumed after ${hlsS.frozen} s`); hlsS.frozen = 0; return; }
  hlsS.frozen++;
  const b = video.buffered;
  let ahead = 0, next = null;
  for (let i = 0; i < b.length; i++) {
    if (b.start(i) <= ct + 0.1 && b.end(i) > ct) ahead = b.end(i) - ct;
    else if (b.start(i) > ct && next == null) next = b.start(i);
  }
  if (hlsS.frozen === 2) {
    if (next != null && next - ct < 10) { log(`Frozen: skipping a ${(next - ct).toFixed(2)} s gap in the buffer`, 'warn'); video.currentTime = next + 0.05; }
    else if (ahead > 0.5) { log(`Frozen with ${ahead.toFixed(1)} s buffered: forcing resume`, 'warn'); video.play().catch(() => { }); }
    else { log('Frozen: buffer empty (segments not arriving in time); restarting load', 'warn'); hls.startLoad(); }
  } else if (hlsS.frozen === 5 && hls.liveSyncPosition) {
    log('Still frozen: jumping to the live edge', 'warn'); video.currentTime = hls.liveSyncPosition;
  } else if (hlsS.frozen === 9) {
    hlsS.recoveries++;
    log('Playback frozen 9 s: reloading the stream', 'err');
    maybeReconnect('playback frozen');   // through the back-off like every other reconnect
  }
}

// VLC's built-in SRT default (125 ms) is too low for internet links: lost packets can't be re-sent in
// time and playback turns choppy. SRT guidance is >= 4x the round-trip time; 1000 ms suits most WANs.
const SRT_DEFAULT_LATENCY = 1000;
function srtOptions() {
  const o = st.settings.srt || {};
  return { latency: o.latency || SRT_DEFAULT_LATENCY, passphrase: o.passphrase || null, keyLength: +o.keyLength || 0, streamId: o.streamId || null };
}

// ============================================================ FFmpeg engine (FFmpeg -> local relay -> mpegts.js)
function startFfmpeg(url) {
  const gen = ++ffS.gen;
  Object.assign(ffS, { active: true, host: null, prevHost: null, prevQ: null, framesSeen: false, info: null, waiting: 0, win: [] });
  ffCaptionsReset();
  setTimeout(() => { captions.renderTrackList(); captions.applyDisplay(); }, 0);
  if (!window.mpegts || !mpegts.isSupported()) { log('MPEG-TS playback is not supported here; using VLC', 'warn'); play(true, 'vlc'); return; }
  send({ type: 'ffPlay', url, srt: isSrt(url) ? srtOptions() : null, transcodeVideo: !!st.settings.ffTranscode });
  ffS.gen = gen;
}
// CEA-608 captions decoded by the host from FFmpeg's output (mpegts.js doesn't read captions embedded in the video).
// They go on a caption track of the <video>, so the CC button, the Captions panel and caption alerts work as with HLS.
function ffCaptions(m) {
  if (!m.captions || !m.captions.length || m.capBase == null || m.capBase < 0) return;
  let t = ffS.ccTrack;
  if (!t) { t = ffS.ccTrack = video.addTextTrack('captions', 'CC1', 'en'); }
  for (const c of m.captions) {
    let d = c.pts - m.capBase;
    if (d < -4294967296) d += 8589934592; else if (d > 4294967296) d -= 8589934592;   // 33-bit timestamp wrap
    const start = Math.max(0, d / 90000);
    if (ffS.ccLast) { try { ffS.ccLast.endTime = Math.max(ffS.ccLast.startTime + 0.05, start); } catch { } ffS.ccLast = null; }
    if (c.text) {
      const cue = new VTTCue(start, start + 30, c.text);
      cue.line = -3; cue.align = 'center';
      try { t.addCue(cue); ffS.ccLast = cue; } catch { }
    }
    captions.parsedCount++;
    if (!captions.present) { captions.present = true; captions.firstT = performance.now(); log('Captions detected: CEA-608 embedded in the video (decoded by StreamScope for the FFmpeg engine)'); }
  }
  // keep the track small
  const old = [...(t.cues || [])].filter(c => c.endTime < video.currentTime - 300);
  old.forEach(c => { try { t.removeCue(c); } catch { } });
}
function ffCaptionsReset() {
  const t = ffS.ccTrack; ffS.ccLast = null;
  if (t) [...(t.cues || [])].forEach(c => { try { t.removeCue(c); } catch { } });
}

/** An HLS link that never played through FFmpeg (e.g. tokenised links that need the token on every request):
 *  switch to the browser engine for this URL. Returns true if it switched. */
function hlsViaBrowserInstead(why) {
  if (!isHls(st.url) || ffS.framesSeen || metrics.startup != null || (st.settings.engine || 'auto') === 'ffmpeg') return false;
  if (st.ffForUrl === st.url) return false;      // FFmpeg was chosen because the browser engine had no audio
  log(`HLS through FFmpeg didn't start (${why}); playing it with the browser engine instead`, 'warn');
  st.hlsBrowserForUrl = st.url;
  ffS.active = false;
  play(true, 'hls');
  return true;
}

function ffAttach(streamUrl) {
  if (!ffS.active) return;
  const gen = ffS.gen;
  // HLS / HTTP sources reach FFmpeg as whole segments and are re-paced by it with a few seconds of cushion:
  // don't chase the live edge for those (chasing drains the cushion and stalls at every segment).
  const pulled = /^https?:\/\//i.test(st.url || '') || isLocal(st.url || '');
  const player = mpegts.createPlayer({ type: 'mpegts', isLive: true, url: streamUrl }, {
    enableWorker: false, enableStashBuffer: false, stashInitialSize: 128 * 1024, lazyLoad: false,
    liveBufferLatencyChasing: !pulled, liveBufferLatencyMaxLatency: pulled ? 12 : 2.0, liveBufferLatencyMinRemain: pulled ? 3 : 0.6,
    autoCleanupSourceBuffer: true, autoCleanupMaxBackwardDuration: 30, autoCleanupMinBackwardDuration: 15
  });
  if (ffS.player && ffS.player !== player) { try { ffS.player.pause(); ffS.player.unload(); ffS.player.detachMediaElement(); ffS.player.destroy(); } catch { } }   // a duplicate ffReady must not leave a second player running
  ffS.player = player;
  player.on(mpegts.Events.MEDIA_INFO, info => {
    if (gen !== ffS.gen) return;
    ffS.info = info;
    log(`FFmpeg stream: ${info.videoCodec || 'no video'} ${info.width ? info.width + '×' + info.height : ''} ${info.fps ? info.fps.toFixed(2) + ' fps' : ''} · ${info.audioCodec || 'no audio'}`);
  });
  player.on(mpegts.Events.ERROR, (type, detail, info) => {
    if (gen !== ffS.gen) return;
    if (hlsViaBrowserInstead('the player could not read FFmpeg\'s output')) return;
    log(`Player error: ${type} / ${detail}${info && info.msg ? ' — ' + info.msg : ''}`, 'err');
    showStageMsg('Stream interrupted');
    maybeReconnect('player ' + detail);
  });
  player.attachMediaElement(video);
  player.load();
  safePlay();
  ffS.t = performance.now();
  clearInterval(ffS.timer);
  ffS.timer = setInterval(() => pollFfmpeg(gen), 1000);
}
video.addEventListener('waiting', () => { if (st.mode === 'ffmpeg' && ffS.framesSeen) ffS.waiting++; });
video.addEventListener('playing', () => { if (st.mode === 'ffmpeg') { showStageMsg(null); markPlaying(); } });

function pollFfmpeg(gen) {
  if (gen !== ffS.gen || !ffS.active) return;
  const now = performance.now(), dt = (now - ffS.t) / 1000 || 1; ffS.t = now;
  const q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : { totalVideoFrames: 0, droppedVideoFrames: 0 };
  const p = ffS.prevQ || q; ffS.prevQ = q;
  const dTotal = Math.max(0, q.totalVideoFrames - p.totalVideoFrames), dDrop = Math.max(0, q.droppedVideoFrames - p.droppedVideoFrames);
  if (q.totalVideoFrames > 0) ffS.framesSeen = true;
  const waits = ffS.waiting; ffS.waiting = 0;
  let ahead = 0;
  for (let i = 0; i < video.buffered.length; i++)
    if (video.buffered.start(i) <= video.currentTime + 0.1 && video.buffered.end(i) >= video.currentTime) ahead = video.buffered.end(i) - video.currentTime;
  const h = ffS.host || {}, ph = ffS.prevHost || h;
  ffS.prevHost = h;
  const d = k => Math.max(0, (h[k] || 0) - (ph[k] || 0));
  const bytes = d('bytes');
  const info = ffS.info || {};
  const playing = !video.paused && video.readyState >= 2;
  const probe = h.probe, srt = h.srt;
  const errs = { cc: d('cc'), corrupt: d('corrupt'), dts: d('dts') };
  ffS.win.push(errs); if (ffS.win.length > 60) ffS.win.shift();
  ingest({
    engine: 'ffmpeg', dt, connected: ffS.framesSeen || playing, state: playing ? 'Playing' : ffS.framesSeen ? (video.paused ? 'Paused' : 'Buffering') : 'Connecting',
    netBytes: bytes, payloadBytes: bytes, netBps: bytes * 8 / dt, payloadBps: bytes * 8 / dt,
    shown: Math.max(0, dTotal - dDrop), decoded: dTotal, dropped: dDrop,
    fpsShown: Math.max(0, dTotal - dDrop) / dt, fpsDecoded: dTotal / dt, fpsDropped: dDrop / dt,
    corrupt: errs.corrupt, disc: errs.cc,
    rttMs: srt ? srt.rttMs : probe && probe.last >= 0 ? probe.last : null, rttSource: srt ? 'SRT' : probe ? probe.method : null,
    jitterMs: probe && probe.jitter >= 0 ? probe.jitter : null, jitterSource: 'probe',
    lossWindowPct: srt ? null : probe && probe.samples > 0 ? probe.loss : null, probeSamples: probe ? probe.samples : 0,
    pktsRecv: srt ? srt.pktRecv : 0, pktsLost: srt ? srt.pktDrop : 0,
    lossPct: srt ? (srt.pktRecv + srt.pktDrop ? 100 * srt.pktDrop / (srt.pktRecv + srt.pktDrop) : 0) : null,   // unrecoverable (after retransmission)
    availBps: srt && srt.bandwidthMbps > 0 ? srt.bandwidthMbps * 1e6 : null,
    srt, ts: h.ts || null, qp: h.qp || null, ffInfo: h.info || null,
    freezeDelta: waits,
    ff: {
      speed: h.speed != null ? h.speed : null, ahead, latency: ahead, version: h.version || '',
      cc60: ffS.win.reduce((a, e) => a + e.cc, 0), corrupt60: ffS.win.reduce((a, e) => a + e.corrupt, 0), dts60: ffS.win.reduce((a, e) => a + e.dts, 0),
      ccTotal: h.cc || 0, transcode: !!st.settings.ffTranscode, running: h.running !== false
    },
    route: srt ? 'SRT (libsrt) → FFmpeg → browser' : 'SRT/IP → FFmpeg → browser',
    video: video.videoWidth ? { codec: info.videoCodec || null, w: video.videoWidth, h: video.videoHeight, fps: info.fps || null,
      decoder: 'Browser media pipeline (hardware when available)' } : null,
    audio: info.audioCodec ? { codec: info.audioCodec + ' (re-encoded by FFmpeg)', rate: info.audioSampleRate, ch: info.audioChannelCount } : null
  });
}

// ============================================================ VLC timing diagnostics
// The host counts VLC's timing warnings; keep per-second deltas for the last 60 s.
const vlcDiag = {
  prev: null, win: [],
  reset() { this.prev = null; this.win = []; },
  push(w) {
    if (!w) return null;
    const p = this.prev || w, d = {};
    for (const k of Object.keys(w)) d[k] = Math.max(0, w[k] - (p[k] || 0));
    this.prev = w;
    this.win.push(d); if (this.win.length > 60) this.win.shift();
    return this.sum();
  },
  sum() {
    const t = { late: 0, pcrLate: 0, deadlock: 0, disc: 0, hwSurfaces: 0 };
    for (const d of this.win) for (const k in t) t[k] += d[k] || 0;
    return t;
  }
};

/** Plain-language explanation of the most likely playback problem, with what to change. */
function diagnose(s, m) {
  if (!s) return ['—', ''];
  const rtt = s.rttMs, out = [];
  if (s.engine === 'vlc') {
    const w = s.vlcWarn || { late: 0, pcrLate: 0, deadlock: 0, disc: 0, hwSurfaces: 0 };
    const srtLat = (st.settings.srt && st.settings.srt.latency) || SRT_DEFAULT_LATENCY;
    if (isSrt(st.url) && rtt != null && srtLat < 4 * rtt)
      out.push([`SRT latency ${srtLat} ms is below 4× RTT (${Math.round(rtt)} ms): set SRT latency to ≥ ${Math.ceil(4 * rtt / 50) * 50} ms`, 'bad']);
    if (w.hwSurfaces > 0)
      out.push(['Hardware decoder (D3D11VA) ran out of decode surfaces: set Options → Hardware decoder to DXVA2 or Off, or use the FFmpeg engine', 'bad']);
    if (w.pcrLate > 0 || w.deadlock > 0)
      out.push([`Input arriving late${isSrt(st.url) ? '' : ''}: raise Network cache (Options, now ${st.settings.networkCachingMs} ms) to ${Math.max(2000, st.settings.networkCachingMs * 2)} ms or turn on Smooth live playback`, 'bad']);
    if ((w.disc > 0 || m.corrupt > 0) && isSrt(st.url))
      out.push([`Packet loss / stream discontinuities: raise SRT latency (now ${srtLat} ms)`, 'warn']);
    if (w.late > 30 && m.dropPct > 1)
      out.push([`Frames decoded too late to show: try toggling Hardware decoding${s.video && s.video.h >= 1080 ? '' : ''}`, 'warn']);
  } else if (s.engine === 'ffmpeg' && s.ff) {
    const srtLat = (st.settings.srt && st.settings.srt.latency) || SRT_DEFAULT_LATENCY;
    if (isSrt(st.url) && rtt != null && srtLat < 4 * rtt)
      out.push([`SRT latency ${srtLat} ms is below 4× RTT (${Math.round(rtt)} ms): set SRT latency to ≥ ${Math.ceil(4 * rtt / 50) * 50} ms`, 'bad']);
    if (s.ff.cc60 > 0) out.push([isSrt(st.url) ? `Packet loss on the link (${s.ff.cc60} TS errors in 60 s): raise SRT latency (now ${srtLat} ms)` : `Packets missing in the stream (${s.ff.cc60} TS errors in 60 s): the source or the network is losing data`, 'bad']);
    if (s.ff.speed != null && s.ff.speed < 0.95 && metrics.sessionSec > 10) out.push(['Stream arriving slower than real-time: the network can\'t sustain this bitrate', 'bad']);
    if (s.video && /hev|hvc|h265/i.test(s.video.codec || '') && !s.ff.transcode && metrics.shown === 0 && metrics.sessionSec > 8)
      out.push(['HEVC video isn\'t decoding: turn on Options → FFmpeg → Re-encode video to H.264', 'bad']);
  } else if (s.engine === 'hls' && s.hls) {
    if (s.hls.speed != null && s.hls.speed < 1.1) out.push(['Segments download barely faster than real-time: connection too slow for this bitrate', 'bad']);
    if (s.hls.ahead < 1 && metrics.stallCount) out.push(['Buffer running dry: network or CDN delivering segments late', 'warn']);
  } else if (s.engine === 'whep') {
    if (rtc.decodedNoPaint) out.push(['WebRTC video is decoding but not being displayed (see Log for codec/decoder)', 'bad']);
    const l = metrics.loss60;
    if (l != null && l > 2) out.push([`Packet loss ${l.toFixed(1)}%: network congestion or Wi-Fi interference`, 'bad']);
    if (s.jitterMs != null && s.jitterMs > 40) out.push([`High network jitter (${Math.round(s.jitterMs)} ms)`, 'warn']);
  }
  if (!out.length && metrics.inStall) out.push([s.engine === 'vlc' ? 'Stalled: raise Network cache' : 'Stalled: waiting for data', 'bad']);
  if (!out.length && m.dropPct > 3) out.push(['Many dropped frames: the decoder or display can\'t keep up', 'warn']);
  return out.length ? out[0] : ['No problems detected', 'good'];
}

// ============================================================ VLC samples from host
function vlcSample(m) {
  const dt = m.dt || 1;
  const connected = m.state === 'Playing' || m.state === 'Buffering';
  st.vlcState = m.state;
  const probe = m.probe, srt = m.srt || null;   // srt: link statistics when the host receives SRT with libsrt (phones)
  ingest({
    engine: 'vlc', dt, connected, state: m.state,
    netBytes: m.readBytes, payloadBytes: m.demuxBytes,
    netBps: m.readBytes * 8 / dt, payloadBps: m.demuxBytes * 8 / dt,
    shown: m.displayed, decoded: m.decoded, dropped: m.lostPictures,
    fpsShown: m.displayed / dt, fpsDecoded: m.decoded / dt, fpsDropped: m.lostPictures / dt,
    audioPlayed: m.playedAudio, audioLost: m.lostAudio,
    corrupt: m.corrupted, disc: m.discontinuity, bufferPct: m.bufferPct,
    rttMs: srt ? srt.rttMs : probe && probe.last >= 0 ? probe.last : null, rttSource: srt ? 'SRT' : probe ? probe.method : null,
    jitterMs: probe && probe.jitter >= 0 ? probe.jitter : null, jitterSource: 'probe',
    lossWindowPct: srt ? null : probe && probe.samples > 0 ? probe.loss : null, probeSamples: probe ? probe.samples : 0,
    ...(srt ? {
      pktsRecv: srt.pktRecv, pktsLost: srt.pktDrop,
      lossPct: srt.pktRecv + srt.pktDrop ? 100 * srt.pktDrop / (srt.pktRecv + srt.pktDrop) : 0,   // unrecoverable (after retransmission)
      availBps: srt.bandwidthMbps > 0 ? srt.bandwidthMbps * 1e6 : null, srt, route: 'SRT (libsrt) → VLC'
    } : {}),
    video: m.video, audio: m.audio, decoderHw: st.settings.hardwareDecoding, textTracks: m.text || [],
    ...(m.ts ? { ts: m.ts, tsSource: 'input' } : {}), qp: m.qp || null,   // phones: the app analyses the TS it relays (HLS) or receives (SRT)
    vlcWarn: vlcDiag.push(m.warnings)
  });
  if (metrics.startup == null && (m.displayed > 0 || (!m.video && m.playedAudio > 0))) {
    metrics.startup = (performance.now() - st.playT0) / 1000;
    log(`First frame after ${metrics.startup.toFixed(2)} s`);
  }
}

function ingest(s) {
  metrics.push(s);
  captions.tick(s);
  const l = metrics.last;
  charts.net.push([s.netBps / 1e6, s.payloadBps / 1e6]);
  charts.fps.push([s.fpsShown, s.fpsDropped]);
  charts.rtt.push([s.rttMs, s.jitterMs]);
  charts.loud.push([finiteOr(audioStats.momentary), finiteOr(audioStats.shortTerm)]);
  charts.health.push([metrics.score, s.engine === 'vlc' ? s.bufferPct : null]);
  if (st.recording) send({ type: 'csvRow', header: CSV_HEADER, row: csvRow(l) });
  render();
}

// ============================================================ render
function render() {
  const m = metrics, s = m.last && !st.userStopped ? m.last : null;
  const active = !!st.mode && !st.userStopped;
  const stateText = !active ? (st.userStopped && st.url ? 'Stopped' : 'Idle')
    : st.mode === 'whep' ? (rtc.pc ? cap(rtc.pc.connectionState) : 'Connecting')
    : (st.mode === 'hls' || st.mode === 'ffmpeg') ? (m.last && m.last.engine === st.mode ? m.last.state : 'Loading') : st.vlcState;

  // health
  const arc = $('#gaugeArc');
  if (m.score == null || !active) {
    setText($('#score'), '—'); arc.style.strokeDashoffset = 169.6; arc.style.stroke = '';
    setText($('#scoreLabel'), active ? 'Measuring…' : 'Idle');
  } else {
    setText($('#score'), m.score);
    arc.style.strokeDashoffset = 169.6 * (1 - m.score / 100);
    arc.style.stroke = m.score >= 75 ? 'var(--good)' : m.score >= 55 ? 'var(--warning)' : 'var(--critical)';
    setText($('#scoreLabel'), m.label);
  }
  setText($('#scoreState'), active && m.inStall ? 'Stalled / buffering' : (active ? stateText : 'Not connected'));

  // KPIs
  const v = s && s.video;
  setText($('#kBitrate'), s ? fmt.bps(s.netBps) : '—');
  setText($('#kBitrateSub'), s ? `avg ${fmt.bps(m.avg60)} · peak ${fmt.bps(m.peakBps)}` : ' ');
  setText($('#kFps'), s && v ? s.fpsShown.toFixed(1) : s && s.audio ? 'audio' : '—');
  setText($('#kFpsSub'), v ? `${v.w}×${v.h}${v.fps ? ' · ' + (+v.fps).toFixed(v.fps % 1 ? 2 : 0) + ' nominal' : ''}` : ' ');
  setText($('#kRtt'), s ? fmt.ms(s.rttMs) : '—');
  setText($('#kRttSub'), s && s.engine === 'hls' ? (s.hls.loadMs != null ? `segment load ${fmt.ms(s.hls.loadMs)}` : ' ') : s ? (s.jitterMs != null ? `jitter ${fmt.ms(s.jitterMs, 1)}` : s.engine === 'vlc' && s.probeSamples === 0 ? (hostOf(st.url) === '—' ? 'no remote host' : 'probing…') : ' ') : ' ');
  const loss = m.loss60;
  setText($('#kLoss').previousElementSibling, s && s.engine === 'hls' ? 'Live latency' : 'Packet loss');
  setText($('#kRtt').previousElementSibling, s && s.engine === 'hls' ? 'Segment TTFB' : 'Latency (RTT)');
  if (s && s.engine === 'ffmpeg') {
    setText($('#kLoss').previousElementSibling, 'TS errors (60 s)');
    setText($('#kLoss'), String(s.ff.cc60));
    setText($('#kLossSub'), `input ${s.ff.speed != null ? s.ff.speed.toFixed(2) + '×' : '—'} · ${s.lossWindowPct != null ? 'probe loss ' + s.lossWindowPct.toFixed(1) + '%' : 'buffer ' + s.ff.ahead.toFixed(1) + ' s'}`);
  } else if (s && s.engine === 'hls') {
    setText($('#kLoss'), s.hls.latency != null ? s.hls.latency.toFixed(1) + ' s' : '—');
    setText($('#kLossSub'), `buffer ${s.hls.ahead.toFixed(1)} s · ${s.hls.errors} seg. errors`);
  } else {
  setText($('#kLoss'), s && loss != null ? fmt.pct(loss, loss < 10 ? 2 : 1) : '—');
  setText($('#kLossSub'), s ? (s.engine === 'whep' ? `RTP · ${fmt.num(m.pktsLost)} lost total` : s.lossWindowPct != null ? `probe to server · ${s.rttSource || ''}` : ' ') : ' ');
  }
  setText($('#kDrop'), s && v ? fmt.pct(m.dropPct, 2) : '—');
  setText($('#kDropSub'), s && v ? `${fmt.num(m.dropped)} frames` : ' ');
  // issue levels for the tiles (outlined in amber/red when "Highlight panels with an issue" is on)
  const lv = (x, w, b) => x == null || !isFinite(x) ? '' : x >= b ? 'bad' : x >= w ? 'warn' : '';
  const nomFps = v && +v.fps;
  kpiLevel('#kBitrate', active && m.inStall ? 'bad' : '');
  kpiLevel('#kFps', s && v && nomFps && s.fpsShown > 0 ? lv(1 - s.fpsShown / nomFps, .15, .4) : '');
  kpiLevel('#kRtt', !s ? '' : (s.engine === 'hls' ? s.hls.loadMs > 1500 : s.rttMs > 300) ? 'warn' : '');   // latency alone doesn't hurt the picture: amber at most
  kpiLevel('#kLoss', !s ? '' : s.engine === 'ffmpeg' ? (s.ff.cc60 ? 'warn' : '') : s.engine === 'hls' ? (s.hls.errors ? 'warn' : '') : lv(loss, 1, 10));
  kpiLevel('#kDrop', s && v ? lv(m.dropPct, 1, 10) : '');
  kpiLevel('#scoreLabel', !active ? '' : m.inStall ? 'bad' : m.score < 55 ? 'bad' : m.score < 75 ? 'warn' : '');

  // HLS-specific
  const h = s && s.hls;
  setHidden(document.querySelector('[data-sec="HLS"]'), !(st.mode === 'hls' && !st.userStopped));
  setHidden(document.querySelector('[data-sec="FFmpeg"]'), !(st.mode === 'ffmpeg' && !st.userStopped));
  const f = s && s.ff;
  if (f) {
    setRow('Input speed', f.speed != null ? `${f.speed.toFixed(2)}× real-time` : '—', f.speed == null ? '' : f.speed >= 0.98 ? 'good' : f.speed >= 0.9 ? 'warn' : 'bad',
      'FFmpeg processing speed. Below 1× means the stream arrives slower than real-time (network can\'t keep up).');
    setRow('Player buffer', `${f.ahead.toFixed(2)} s`, f.ahead < 0.2 ? 'bad' : f.ahead < 0.4 ? 'warn' : 'good');
    setRow('TS continuity errors', `${f.cc60} (60 s) · ${f.ccTotal} total`, f.cc60 ? 'bad' : 'good', 'MPEG-TS packets missing: packet loss the SRT link could not recover');
    setRow('Corrupt packets', `${f.corrupt60} (60 s)`, f.corrupt60 ? 'bad' : 'good');
    setRow('Timestamp warnings', `${f.dts60} (60 s)`, f.dts60 > 5 ? 'warn' : 'good');
    setRow('Audio processing', 'AAC 48 kHz, gap-corrected (aresample async)');
    setRow('Video processing', f.transcode ? 'Re-encoded to H.264 (x264 veryfast)' : 'Passed through untouched');
    setRow('FFmpeg build', (f.version || '—').replace(/^ffmpeg version /, '').split(' ')[0] || '—');
  }
  if (h) {
    setRow('Live latency', h.latency != null ? `${h.latency.toFixed(1)} s${h.target ? ` (target ${h.target.toFixed(1)} s)` : ''}` : h.live ? '—' : 'n/a (VOD)', h.latency == null ? '' : level(h.latency, 6, 15), 'Delay behind the live edge of the playlist');
    setRow('Buffer ahead', `${h.ahead.toFixed(1)} s`, h.ahead < 0.5 ? 'bad' : h.ahead < 2 ? 'warn' : 'good');
    setRow('Segment duration', h.segDur ? `${h.segDur.toFixed(2)} s` : '—');
    setRow('Segment load time', h.loadMs != null ? fmt.ms(h.loadMs) : '—', h.loadMs != null && h.segDur ? (h.loadMs / 1000 < h.segDur * 0.5 ? 'good' : h.loadMs / 1000 < h.segDur ? 'warn' : 'bad') : '');
    setRow('Download speed', h.speed ? `${h.speed.toFixed(1)}× real-time` : '—', h.speed ? (h.speed >= 2 ? 'good' : h.speed >= 1.1 ? 'warn' : 'bad') : '', 'Segment duration ÷ download time. Below 1× means the connection cannot keep up.');
    setRow('Quality level', h.levels ? `${h.level + 1} of ${h.levels}${h.auto ? ' (auto)' : ''}` : '—');
    setRow('Quality switches', String(h.switches), m.recent('qsw', h.switches) && h.switches > 5 ? 'warn' : '');
    setRow('Segment errors', String(h.errors), h.errors ? 'warn' : 'good');
    setRow('Playlist', hlsS.playlist || '—');
  }

  // rows: connection
  setRow('Engine', active ? (st.mode === 'whep' ? 'WebRTC (Edge WebView2)' : st.mode === 'hls' ? 'hls.js (Edge WebView2)' : st.mode === 'ffmpeg' ? 'FFmpeg → mpegts.js (Edge WebView2)' : 'LibVLC 3') : '—');
  setRow('State', active ? stateText : (st.userStopped && st.url ? 'Stopped' : '—'),
    !active ? '' : /playing|connected/i.test(stateText) ? 'good' : /error|failed/i.test(stateText) ? 'bad' : 'warn');
  setRow('Protocol', protocolOf(st.url));
  setRow('Host', st.url ? hostOf(st.url) : '—');
  setRow('Uptime', active ? fmt.dur(m.sessionSec) : '—');
  // a one-off figure: coloured for the first 30 s of the stream only, so a slow start doesn't keep the panel red all session
  setRow('Startup time', m.startup != null ? m.startup.toFixed(2) + ' s' : '—',
    m.startup == null || performance.now() - st.playT0 > (m.startup + 30) * 1000 ? '' : level(m.startup, 3, 8),
    'Time from pressing Play to the first picture. FFmpeg and SRT streams usually take 3–6 s (FFmpeg waits for a full picture).');
  setRow('Reconnects', active || m.reconnects ? String(m.reconnects) : '—', m.recent('reconn', m.reconnects) ? 'warn' : '', 'Amber for 60 s after a reconnect; the count is for the whole session.');
  if (s && s.engine === 'vlc') setRow('Buffer', `${Math.round(s.bufferPct)}% · cache ${st.settings.networkCachingMs} ms${isSrt(st.url) ? ` · SRT ${(st.settings.srt && st.settings.srt.latency) || SRT_DEFAULT_LATENCY} ms` : ''}`, s.bufferPct < 100 ? 'warn' : '');
  else if (h) setRow('Buffer', `${h.ahead.toFixed(1)} s ahead`, h.ahead < 0.5 ? 'bad' : h.ahead < 2 ? 'warn' : 'good');
  else if (f) setRow('Buffer', `${f.ahead.toFixed(2)} s player${isSrt(st.url) ? ` · SRT ${(st.settings.srt && st.settings.srt.latency) || SRT_DEFAULT_LATENCY} ms` : ''}`, f.ahead < 0.2 ? 'bad' : 'good');
  else if (s && s.engine === 'whep') setRow('Buffer', s.jbMs != null ? `jitter buffer ${fmt.ms(s.jbMs)}` : '—', s.jbMs == null ? '' : level(s.jbMs, 150, 400));
  else setRow('Buffer', '—');

  // bandwidth
  setRow('Throughput now', s ? fmt.bps(s.netBps) : '—');
  setRow('Average (60 s)', s ? fmt.bps(m.avg60) : '—');
  setRow('Min / max (60 s)', s && m.win.length ? `${fmt.bps(m.min60)} / ${fmt.bps(m.max60)}` : '—');
  setRow('Peak (session)', s ? fmt.bps(m.peakBps) : '—');
  setRow('Session average', s ? fmt.bps(m.sessionAvg) : '—');
  const cv = m.cv;
  setRow('Stability', s && m.win.length >= 5 ? `${cv < .25 ? 'Stable' : cv < .6 ? 'Variable' : 'Erratic'} · CV ${Math.round(cv * 100)}%` : '—',
    s && m.win.length >= 5 ? (cv < .25 ? 'good' : cv < .6 ? 'warn' : 'bad') : '', `Throughput variation over the last 60 s: σ ${fmt.bps(m.std60)}, coefficient of variation ${Math.round(cv * 100)}%`);
  setRow('Downloaded', s ? fmt.bytes(m.totalBytes) : '—');
  setRow('Available (est.)', s && s.availBps ? fmt.bps(s.availBps) : s && s.engine !== 'whep' ? `n/a (${engName(s.engine)})` : '—');

  // network path
  setRow('Round-trip time', s && s.rttMs != null ? `${fmt.ms(s.rttMs)} · ${s.rttSource || ''}` : s && s.engine === 'vlc' && hostOf(st.url) === '—' ? 'n/a (no remote host)' : '—',
    s && s.rttMs != null ? level(s.rttMs, 300, 800) : '');   // same limits as the Latency tile and the Network path alert
  setRow('Network jitter', s && s.jitterMs != null ? `${fmt.ms(s.jitterMs, 1)} · ${s.jitterSource === 'rtp' ? 'RTP' : 'probe'}` : '—', s && s.jitterMs != null ? level(s.jitterMs, 15, 40) : '');
  setRow('Packet loss (60 s)', s && loss != null ? `${fmt.pct(loss, 2)} · ${s.engine === 'whep' ? 'RTP' : 'probe'}` : '—', s && loss != null ? level(loss, 0.1, 2) : '');
  setRow('Packets lost (total)', s && s.engine === 'whep' ? `${fmt.num(m.pktsLost)} of ${fmt.num(m.pktsRecv + m.pktsLost)}` : s ? `n/a (${engName(s.engine)})` : '—', s && s.engine === 'whep' ? (m.recent('rtploss', m.pktsLost) ? 'warn' : 'good') : '');
  setRow('NACK / PLI / FIR', s && s.engine === 'whep' ? `${fmt.num(s.nack)} / ${fmt.num(s.pli)} / ${fmt.num(s.fir)}` : s ? `n/a (${engName(s.engine)})` : '—', '', 'Retransmission requests / keyframe requests');
  setRow('Route', s && s.route ? s.route : s && s.engine !== 'whep' ? `n/a (${engName(s.engine)})` : '—', s && s.route ? (/relay/.test(s.route) ? 'warn' : 'good') : '', 'Selected ICE candidate pair (local → remote)');

  // stream
  setRow('Payload bitrate', s ? fmt.bps(s.payloadBps) : '—');
  setRow('Video codec', v && v.codec ? v.codec : s && s.audio && !v ? 'none (audio only)' : '—');
  setRow('Resolution', v ? `${v.w}×${v.h}${resTag(v.h)}` : '—');
  setRow('Frame rate', v && v.fps ? `${(+v.fps).toFixed(2)} fps` : v ? 'variable' : '—');
  setRow('Decoder', s && s.engine !== 'vlc' ? (v && v.decoder) || '—' : s ? ({ auto: 'Hardware (auto)', d3d11va: 'Hardware (D3D11VA)', dxva2: 'Hardware (DXVA2)', none: 'Software' })[st.settings.hwDecoder || 'auto'] : '—');
  const au = s && s.audio;
  setRow('Audio codec', au && au.codec ? au.codec + (au.lang ? ` [${au.lang}]` : '') : s ? (s.engine === 'hls' ? '—' : 'none') : '—');
  setRow('Audio format', au && au.rate ? `${(au.rate / 1000).toFixed(1)} kHz · ${chName(au.ch)}` : '—');
  setRow('Overhead', s && m.totalPayload > 0 ? `${Math.max(0, (m.totalBytes - m.totalPayload) / m.totalPayload * 100).toFixed(1)}%` : '—', '', 'Transport/header bytes relative to audio/video payload');

  // playback health
  const dg = diagnose(s, m);
  setRow('Diagnosis', dg[0], dg[1], dg[0]);
  const vw = s && s.vlcWarn;
  setRow('VLC timing warnings', s && s.engine === 'vlc' ? (vw ? `late frames ${vw.late} · late input ${vw.pcrLate + vw.deadlock} (60 s)` : '—') : s ? 'n/a' : '—',
    vw ? (vw.pcrLate + vw.deadlock > 0 ? 'bad' : vw.late > 30 ? 'warn' : 'good') : '', 'From VLC\'s log: pictures too late to display / input (PCR) arriving too late');
  setRow('Rendered FPS', s && v ? s.fpsShown.toFixed(1) : '—');
  setRow('Decoded FPS', s && v ? s.fpsDecoded.toFixed(1) : '—');
  setRow('Dropped frames', s && v ? `${fmt.num(m.dropped)} (${fmt.pct(m.dropPct, 2)})` : '—', s && v ? level(m.dropPct, 0.5, 10) : '');
  setRow('Audio loss', s && au ? `${fmt.pct(m.audioLossPct, 2)}${s.engine === 'whep' ? ' concealed' : ' buffers lost'}` : '—', s && au ? level(m.audioLossPct, 0.1, 10) : '');
  setRow('Corrupted packets', s && (s.engine === 'vlc' || s.engine === 'ffmpeg') ? fmt.num(m.corrupt) : s ? `n/a (${engName(s.engine)})` : '—', s && (s.engine === 'vlc' || s.engine === 'ffmpeg') ? (m.recent('corrupt', m.corrupt) ? 'bad' : 'good') : '');
  setRow('Discontinuities', s && (s.engine === 'vlc' || s.engine === 'ffmpeg') ? fmt.num(m.disc) : s ? `n/a (${engName(s.engine)})` : '—', s && (s.engine === 'vlc' || s.engine === 'ffmpeg') ? (m.recent('disc', m.disc) ? 'warn' : 'good') : '');
  setRow('Stalls / freezes', s ? String(m.stallCount) : '—', s ? (m.stallCount ? 'warn' : 'good') : '');
  setRow('Stall time', s ? fmt.dur(m.stallSec) : '—');
  setRow('Rebuffer ratio', s ? fmt.pct(m.rebufferPct, 2) : '—', s ? level(m.rebufferPct, 1, 10) : '');

  // overlay (WebRTC only; VLC uses its native marquee)
  const osdOn = st.settings.showOsd && active && s;
  if (st.mode !== 'vlc') {
    setHidden($('#osd'), !osdOn);
    if (osdOn) setText($('#osd'), osdText(s));
  } else {
    // VLC draws in a native window over the page: alerts flash in its own on-screen text instead
    const fl = typeof flashVlcText === 'function' ? flashVlcText() : '';
    if (fl || osdOn) send({ type: 'osd', text: [fl, osdOn ? osdText(s).replace(/\n/g, '  |  ') : ''].filter(Boolean).join('\n') });
    else if (flash.vlcShown) send({ type: 'osd', text: null });
    flash.vlcShown = !!fl;
  }

  setText($('#status'), active ? `${stateText} · ${st.url}` : st.url && st.userStopped ? 'Stopped' : 'Idle — paste a stream URL and press Enter');
  setText($('#statusRight'), s ? `${fmt.bps(s.netBps)} · ${v ? s.fpsShown.toFixed(0) + ' fps · ' : ''}health ${m.score ?? '—'}` : '');
  setIcon($('#btnPause'), st.paused ? 'play' : 'pause');
}
const engName = e => ({ hls: 'HLS', vlc: 'VLC', whep: 'WebRTC', ffmpeg: 'FFmpeg' })[e] || e;
const cap = t => t ? t[0].toUpperCase() + t.slice(1) : t;
const resTag = h => h >= 2160 ? ' (4K)' : h >= 1440 ? ' (1440p)' : h >= 1080 ? ' (1080p)' : h >= 720 ? ' (720p)' : h >= 576 ? ' (576p)' : h >= 480 ? ' (480p)' : '';
const chName = c => ({ 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' })[c] || (c ? c + ' ch' : '?');
function osdText(s) {
  const l = metrics.loss60;
  return `${fmt.bps(s.netBps)}  ${s.video ? s.fpsShown.toFixed(0) + ' fps' : ''}\n` +
    `RTT ${fmt.ms(s.rttMs)}  loss ${l == null ? '—' : l.toFixed(2) + '%'}\n` +
    `drop ${metrics.dropPct.toFixed(1)}%  health ${metrics.score ?? '—'}` +
    (audioStats.active() ? `\nLUFS M ${fmtLufs(audioStats.momentary)}  I ${fmtLufs(audioStats.integrated)}${audioStats.silentSec >= 2 ? '  SILENT' : ''}` : '');
}

// ============================================================ CSV / report
const CSV_HEADER = ['timestamp', 'engine', 'state', 'net_mbps', 'payload_mbps', 'avg60_mbps', 'std60_mbps', 'rtt_ms', 'jitter_ms',
  'loss60_pct', 'packets_lost_total', 'fps_rendered', 'fps_decoded', 'fps_dropped', 'dropped_total', 'drop_pct', 'audio_loss_pct',
  'jitter_buffer_ms', 'buffer_pct', 'corrupted_total', 'discontinuities_total', 'in_stall', 'stalls', 'stall_s', 'rebuffer_pct',
  'health', 'resolution', 'video_codec', 'lufs_momentary', 'lufs_short', 'lufs_integrated', 'peak_l_dbfs', 'peak_r_dbfs',
  'clipped_samples', 'silent_s', 'captions_present', 'caption_age_s', 'captions_per_min', 'caption_coverage_pct', 'url'];
function csvRow(s) {
  const m = metrics, r = (x, d = 3) => x == null || !isFinite(x) ? '' : (+x).toFixed(d);
  return [new Date().toISOString(), s.engine, s.state, r(s.netBps / 1e6), r(s.payloadBps / 1e6), r(m.avg60 / 1e6), r(m.std60 / 1e6),
    r(s.rttMs, 1), r(s.jitterMs, 1), r(m.loss60, 3), m.pktsLost, r(s.fpsShown, 2), r(s.fpsDecoded, 2), r(s.fpsDropped, 2),
    m.dropped, r(m.dropPct, 3), r(m.audioLossPct, 3), r(s.jbMs, 1), r(s.bufferPct, 0), m.corrupt, m.disc, m.inStall ? 1 : 0,
    m.stallCount, r(m.stallSec, 0), r(m.rebufferPct, 3), m.score ?? '', s.video ? `${s.video.w}x${s.video.h}` : '',
    s.video && s.video.codec || '', r(finiteOr(audioStats.momentary), 1), r(finiteOr(audioStats.shortTerm), 1),
    r(finiteOr(audioStats.integrated), 1), r(finiteOr(audioStats.blockPeakDb(0)), 1), r(finiteOr(audioStats.blockPeakDb(1)), 1),
    audioStats.clipTotal, r(audioStats.silentSec, 1), captions.present ? 1 : 0, r(captions.ageSec(), 1), captions.perMin(),
    r(captions.coverage(), 1), st.url || ''];
}
function report() {
  const lines = [`StreamScope report — ${new Date().toLocaleString()}`, `URL: ${st.url || '—'}`,
    `Health: ${metrics.score ?? '—'} (${metrics.label})`, ''];
  SECTIONS.forEach(([t, rows]) => {
    lines.push(t.toUpperCase());
    rows.forEach(r => lines.push(`  ${r.padEnd(22)} ${rowEls[r].lastElementChild.textContent}`));
    lines.push('');
  });
  return lines.join('\r\n');
}

// ============================================================ video placement (VLC native surface)
// writing the same text again still replaces the text node and makes the page redo style and layout
function setText(el, t) { t = String(t ?? ''); if (el && el.textContent !== t) el.textContent = t; }
function setHidden(el, h) { h = !!h; if (el && el.hidden !== h) el.hidden = h; }

function layoutVideo(fromScroll) {
  const stage = $('#stage'), b = stage.getBoundingClientRect();
  // inner box (inside any border the theme draws), so the native VLC surface doesn't cover the frame
  const r = { left: b.left + stage.clientLeft, top: b.top + stage.clientTop, width: stage.clientWidth, height: stage.clientHeight };
  // phones scroll: the native surface can't be clipped, so hide it while the video is partly under the sticky top bar or off screen
  let onScreen = true;
  if (window.SS_MOBILE) {
    const tb = $('.topbar'), barBottom = tb ? tb.getBoundingClientRect().bottom : 0;
    onScreen = r.top >= barBottom - 1 && r.top + r.height <= window.innerHeight + 1;
  }
  const visible = onScreen && !document.body.classList.contains('mv') && !document.body.classList.contains('help') && !document.body.classList.contains('menu-open') && st.mode === 'vlc' && !st.userStopped && st.vlcState !== 'Stopped' && st.vlcState !== 'Error' && !st.udpHelp;
  if (window.SS_MOBILE) placeNativeOverlays(st.mode === 'vlc' && !st.userStopped);
  const msg = { type: 'videoRect', x: r.left, y: r.top, w: r.width, h: r.height, dpr: window.devicePixelRatio || 1, visible };
  // phones: scrolling calls this every frame; while the video is pinned nothing changes, so don't resend it.
  // (Every other call always sends: the host hides the view on Stop and relies on the next rectangle to show it.)
  const key = JSON.stringify(msg);
  if (fromScroll === true && key === layoutVideo.last) return;
  layoutVideo.last = key;
  send(msg);
}

// Phones: VLC's picture is a native layer drawn ABOVE the page, so anything the page draws over the video (alert cards,
// ongoing alerts, "Connecting…") would be hidden under it. While VLC plays they move into a holder just below the video.
function placeNativeOverlays(on) {
  const stage = $('#stage');
  let holder = $('#nativeOverlays');
  if (!holder) { holder = document.createElement('div'); holder.id = 'nativeOverlays'; holder.className = 'native-ov'; stage.after(holder); }
  const els = ['#alertFlash', '#alertDock', '#stageMsg'].map(q => $(q)).filter(Boolean);   // this order (the CSS relies on it)
  const target = on ? holder : stage;
  if (els.some(el => el.parentElement !== target) || (on && els.some((el, i) => holder.children[i] !== el)))
    for (const el of els) target.appendChild(el);
  document.body.classList.toggle('native-video', on);
}
// while the window is being resized, the video position is worked out and sent to the app once per frame
let _lvRaf = 0;
const layoutVideoSoon = () => { if (!_lvRaf) _lvRaf = requestAnimationFrame(() => { _lvRaf = 0; layoutVideo(); }); };
new ResizeObserver(layoutVideoSoon).observe($('#stage'));
window.addEventListener('resize', layoutVideoSoon);
if (window.SS_MOBILE) { let q = 0; window.addEventListener('scroll', () => { if (!q) q = requestAnimationFrame(() => { q = 0; layoutVideo(true); }); }, { passive: true }); }

function setFullscreen(on) {
  st.fs = on;
  document.body.classList.toggle('fs', on);
  send({ type: 'fullscreen', on: on || (typeof kiosk !== 'undefined' && kiosk.on) });   // the full-screen view keeps the window full screen
  requestAnimationFrame(layoutVideo);
}

// ============================================================ settings / recent
function applySettingsToUi() {
  const s = st.settings;
  try {
    if (!localStorage.getItem('ss-hls-ffmpeg') ) {
      localStorage.setItem('ss-hls-ffmpeg', '1');
      if (s.hlsEngine !== 'vlc') { s.hlsEngine = 'ffmpeg'; setTimeout(saveSettings, 0); }
    }
  } catch { }
  $('#optReconnect').checked = s.autoReconnect;
  $('#optOsd').checked = s.showOsd;
  $('#optCache').value = s.networkCachingMs;
  $('#optHw').checked = s.hardwareDecoding;
  $('#optStun').value = s.stun || '';
  if ($('#optRtcSw')) $('#optRtcSw').checked = s.webRtcSoftwareDecode !== false;
  $('#engineSel').value = s.engine || 'auto';
  $('#optLoudTarget').value = String(s.loudTarget ?? -23);
  $('#optSilence').value = s.silenceDb ?? -60;
  $('#optVlcMeters').checked = s.vlcAudioMeters !== false;
  let savedTheme = s.theme; try { savedTheme = localStorage.getItem('ss-theme') || s.theme; } catch { }
  savedTheme = ({ lcars: 'starship', nasa: 'mission' })[savedTheme] || savedTheme;
  applyTheme(savedTheme, false);
  $('#optLowLat').checked = !!s.hlsLowLatency;
  $('#optBrowserMeters').checked = s.browserMeters !== false;
  $('#optSmooth').checked = !!s.vlcSmooth;
  $('#optSrtEngine').value = s.srtEngine || 'ffmpeg';
  $('#optFfTranscode').checked = !!s.ffTranscode;
  $('#optHwDec').value = s.hwDecoder || (s.hardwareDecoding === false ? 'none' : 'auto');
  $('#optDeint').checked = !!s.vlcDeinterlace;
  $('#optCapGap').value = s.captionGapS || 30;
  $('#btnCC').classList.toggle('on-cc', !!s.showCaptions);
  applyLayout();
  $('#optHlsEngine').value = s.hlsEngine || 'ffmpeg';
  const srt = s.srt || (s.srt = { latency: null, passphrase: '', keyLength: 0, streamId: '' });
  $('#srtLatency').value = srt.latency || '';
  $('#srtPass').value = srt.passphrase || '';
  $('#srtKey').value = String(srt.keyLength || 0);
  $('#srtStreamId').value = srt.streamId || '';
  $('#volume').value = s.volume;
  setIcon($('#btnMute'), s.muted ? 'volume-x' : 'volume-2');
  renderRecent();
  if (!$('#url').value && s.recentUrls.length) $('#url').value = s.recentUrls[0];
  updateBadge();
}
function saveSettings() { send({ type: 'saveSettings', settings: st.settings }); }
function addRecent(url) {
  const r = st.settings.recentUrls.filter(u => u.toLowerCase() !== url.toLowerCase());
  r.unshift(url); st.settings.recentUrls = r.slice(0, 20);
  renderRecent(); saveSettings();
}
function renderRecent() {
  $('#recent').innerHTML = st.settings.recentUrls.slice(0, 5).map(u => `<option value="${u.replace(/"/g, '&quot;')}"></option>`).join('');
}
function applyVolume() {
  const vol = st.settings.muted ? 0 : st.settings.volume;
  for (const el of [video, rtcVideo]) { el.volume = Math.min(1, vol / 100); el.muted = !!st.settings.muted; }
  send({ type: 'volume', v: vol });
}

// ============================================================ host messages
function onHost(m) {
  if (m.id && m.id !== 'main') return;   // multiview tiles (multiview.js)
  switch (m.type) {
    case 'init':
      st.appVersion = m.appVersion || '';
      Object.assign(st.settings, m.settings || {});
      if (!st.settings.stun) st.settings.stun = 'stun:stun.l.google.com:19302';
      if (m.platform === 'mobile') {     // phones: no FFmpeg engine; VLC and the browser engines play everything
        st.ffAvailable = false;
        const o = document.querySelector('#engineSel option[value="ffmpeg"]'); if (o) o.remove();
      }
      applySettingsToUi(); applyVolume();
      if (m.url) { $('#url').value = m.url; play(); }
      break;
    case 'vlcSample': if (st.mode === 'vlc' && !st.userStopped) vlcSample(m); break;
    case 'httpFetchResult': if (typeof qHostResult === 'function') qHostResult(m); break;
    case 'hlsRelayUrl':
      if (st.mode !== 'hls' || st.userStopped || hlsS.relayWanted !== m.url || st.url !== m.url) break;
      hlsS.relayWanted = null;
      if (!m.local) { log('Relay unavailable: ' + (m.error || '?') + '; trying VLC…', 'warn'); st.hlsRelayFor = null; play(true, 'vlc'); break; }
      st.hlsRelayFor = m.url;
      hlsS.gen++; clearInterval(hlsS.timer);
      try { hlsS.hls && hlsS.hls.destroy(); } catch { }
      hlsS.hls = null;
      startHls(m.local, true);
      break;
    case 'vlcFrame': if (st.mode === 'vlc' && !st.userStopped) { pic.vlcFrame = m; pic.vlcThumb = m.small; } break;
    case 'vlcEvent':
      if (st.mode !== 'vlc' || st.userStopped) break;
      if (m.ev === 'playing') { st.udpHelp = false; st.vlcState = 'Playing'; markPlaying(); showStageMsg(null); log('Playing'); }
      else if (m.ev === 'error') { st.vlcState = 'Error'; log('Playback error', 'err'); showStageMsg('Playback error'); maybeReconnect('playback error'); }
      else if (m.ev === 'end') { st.vlcState = 'Ended'; log('End of stream', 'warn'); showStageMsg('End of stream'); maybeReconnect('end of stream'); }
      else if (m.ev === 'restart') { play(true); return; }
      else if (m.ev === 'vout' && metrics.startup == null) { metrics.startup = (performance.now() - st.playT0) / 1000; log(`First frame after ${metrics.startup.toFixed(2)} s`); }
      layoutVideo(); render();
      break;
    case 'audioBlock': if (st.mode === 'vlc' && !st.userStopped) audioStats.push(m); break;
    case 'udpRetry':
      if (st.url !== m.url || st.userStopped) break;
      log(`The stream is on ${m.nic}, not the connection Windows chose: switching to it` + (st.mode === 'vlc' ? ' (with the FFmpeg engine, as VLC can\'t choose a connection)' : ''), 'warn');
      st.udpNicUrl = m.url;
      play(true);
      break;
    case 'udpHelp': if (st.url === m.url && !st.userStopped) showUdpHelp(m); break;
    case 'firewallDone': {
      const b = $('#stageMsg button'); if (b) b.disabled = false;
      if (m.ok && st.udpHelp && !st.userStopped) play(true);
      break;
    }
    case 'ffReady': if (st.mode === 'ffmpeg' && ffS.active) { log(`FFmpeg relay ready (${m.version || 'ffmpeg'})`); ffAttach(m.streamUrl); } break;
    case 'ffStats': if (st.mode === 'ffmpeg' && ffS.active) { ffS.host = m; ffCaptions(m); } break;
    case 'ffExit':
      if (st.mode === 'ffmpeg' && ffS.active && !st.userStopped && hlsViaBrowserInstead('FFmpeg could not open it')) break;
      if (st.mode === 'ffmpeg' && ffS.active && !st.userStopped) { log(`FFmpeg stopped (exit code ${m.code})`, 'err'); showStageMsg('Stream lost'); maybeReconnect('FFmpeg exited'); }
      break;
    case 'ffUnavailable':
      st.ffAvailable = false;
      if (st.mode === 'ffmpeg' && !st.userStopped && isHls(st.url)) { log('FFmpeg engine unavailable: ' + (m.reason || '') + ' — using the browser engine', 'warn'); play(true, 'hls'); updateBadge(); break; }
      log('FFmpeg engine unavailable: ' + (m.reason || '') + ' — using VLC', 'warn');
      if (st.mode === 'ffmpeg' && !st.userStopped) play(true, 'vlc');
      updateBadge();
      break;
    case 'whepAnswer': if (rtc.answerWait) { rtc.answerWait.resolve(m.sdp); rtc.answerWait = null; } break;
    case 'whepError': if (rtc.answerWait) { rtc.answerWait.reject(new Error(m.message)); rtc.answerWait = null; } break;
    case 'log': log(m.msg, m.kind || '', true); break;
    case 'winState': ui.winHidden = !!m.hidden; updateUiPaused(); break;
    case 'fileChosen': $('#url').value = m.path; updateBadge(); play(); break;
    case 'csvStatus':
      st.recording = !!m.on;
      $('#btnRec').querySelector('.l').textContent = st.recording ? 'Stop CSV' : 'Record CSV';
      $('#btnRec').querySelector('.s').textContent = st.recording ? 'Stop' : 'CSV';
      $('#btnRec').classList.toggle('on', st.recording);
      $('#recBadge').hidden = !st.recording;
      if (m.file) log((st.recording ? 'Recording stats to ' : 'Saved ') + m.file);
      break;
    case 'key': handleKey(m.key); break;
  }
}
if (host) host.addEventListener('message', e => onHost(e.data));

// ============================================================ UI wiring
function handleKey(k) {
  if (k === 'F11' || k === 'dblclick') setFullscreen(!st.fs);
  else if (k === 'Escape' && st.fs) setFullscreen(false);
  else if (k === 'Space') togglePause();
  else if (k === 'Snapshot') snapshot();
}
function snapshot() {
  const el = curVideo();
  if (st.mode !== 'vlc' && st.mode && el.videoWidth) {
    const c = document.createElement('canvas');
    c.width = el.videoWidth; c.height = el.videoHeight;
    c.getContext('2d').drawImage(el, 0, 0);
    send({ type: 'snapshot', dataUrl: c.toDataURL('image/png') });
  } else if (st.mode === 'vlc') send({ type: 'snapshot' });
  else log('Nothing playing to snapshot', 'warn');
}

$('#btnPlay').onclick = () => {
  const url = $('#url').value.trim();
  // Play on the stream that's already playing used to pause it silently (it then looked like a stall in the log).
  // It now only resumes a paused stream; pausing is the Pause button's job.
  if (st.mode && !st.userStopped && url === st.url) { if (st.paused) togglePause(); } else play();
};
$('#btnStop').onclick = stop;
$('#btnOpen').onclick = () => send({ type: 'openFile' });
$('#btnPause').onclick = togglePause;
$('#btnSnap').onclick = snapshot;
// Copy screen: the app copies its own window below the URL bar (video, graphs and stats) to the clipboard as a picture.
$('#btnShot').onclick = () => {
  if (!host) { log('Copy screen works in the StreamScope app', 'warn'); return; }
  const bar = document.querySelector('.topbar'), r = bar && bar.offsetParent !== null ? bar.getBoundingClientRect() : null;
  const top = r && r.height ? Math.max(0, r.bottom) : 0;
  // and the status line at the bottom ("Playing …")
  const sb = document.querySelector('.statusbar'), sr = sb && sb.offsetParent !== null ? sb.getBoundingClientRect() : null;
  const bottom = sr && sr.height ? Math.max(0, window.innerHeight - sr.top) : 0;
  document.activeElement && document.activeElement.blur && document.activeElement.blur();   // no focus ring in the picture
  send({ type: 'copyScreen', top, bottom, dpr: window.devicePixelRatio || 1, innerHeight: window.innerHeight, innerWidth: window.innerWidth });
};
$('#btnRec').onclick = () => send({ type: st.recording ? 'csvStop' : 'csvStart' });
$('#btnCopy').onclick = () => { send({ type: 'clipboard', text: report() }); log('Report copied to clipboard'); };
$('#btnFs').onclick = () => setFullscreen(!st.fs);
$('#btnMute').onclick = () => { st.settings.muted = !st.settings.muted; setIcon($('#btnMute'), st.settings.muted ? 'volume-x' : 'volume-2'); applyVolume(); saveSettings(); };
$('#volume').oninput = e => { st.settings.volume = +e.target.value; st.settings.muted = false; setIcon($('#btnMute'), 'volume-2'); applyVolume(); };
$('#volume').onchange = saveSettings;
$('#url').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); play(); } });
$('#url').addEventListener('input', updateBadge);
$('#stage').addEventListener('dblclick', () => setFullscreen(!st.fs));
$('#btnClearLog').onclick = () => { $('#log').innerHTML = ''; logAll.length = 0; };
$('#btnCopyLog').onclick = () => {
  const text = `StreamScope ${st.appVersion || ''} log · copied ${new Date().toLocaleString()}\n` + logAll.join('\n') + '\n';
  if (host) send({ type: 'clipboard', text });
  else if (navigator.clipboard) navigator.clipboard.writeText(text).catch(() => { });
  const b = $('#btnCopyLog'); b.textContent = `Copied ${logAll.length} lines`; setTimeout(() => { b.textContent = 'Copy all logs'; }, 2000);
};
$('#optReconnect').onchange = e => { st.settings.autoReconnect = e.target.checked; saveSettings(); };
{ let on = true; try { on = localStorage.getItem('ss-issue-hl') !== '0'; } catch { }
  $('#optIssueHl').checked = on; document.body.classList.toggle('no-issue-hl', !on);
  $('#optIssueHl').onchange = e => { document.body.classList.toggle('no-issue-hl', !e.target.checked); try { localStorage.setItem('ss-issue-hl', e.target.checked ? '1' : '0'); } catch { } }; }
$('#optOsd').onchange = e => { st.settings.showOsd = e.target.checked; if (!e.target.checked) { $('#osd').hidden = true; send({ type: 'osd', text: null }); } saveSettings(); render(); };
$('#optCache').onchange = e => { st.settings.networkCachingMs = Math.max(0, Math.min(60000, +e.target.value || 0)); saveSettings(); };
$('#optHw').onchange = e => { st.settings.hardwareDecoding = e.target.checked; saveSettings(); };
$('#optStun').onchange = e => { st.settings.stun = e.target.value.trim(); saveSettings(); };
$('#optRtcSw').onchange = e => { st.settings.webRtcSoftwareDecode = e.target.checked; saveSettings(); log(`WebRTC video will be decoded in ${e.target.checked ? 'software' : 'hardware (GPU)'} after StreamScope restarts`); };
$('#optLoudTarget').onchange = e => { st.settings.loudTarget = +e.target.value; saveSettings(); };
$('#optSilence').onchange = e => { st.settings.silenceDb = Math.max(-90, Math.min(-20, +e.target.value || -60)); saveSettings(); };
$('#optSrtEngine').onchange = e => { st.settings.srtEngine = e.target.value; updateBadge(); saveSettings(); };
$('#optFfTranscode').onchange = e => { st.settings.ffTranscode = e.target.checked; saveSettings(); };
$('#optHwDec').onchange = e => { st.settings.hwDecoder = e.target.value; st.settings.hardwareDecoding = e.target.value !== 'none'; saveSettings(); };
$('#optSmooth').onchange = e => { st.settings.vlcSmooth = e.target.checked; saveSettings(); };
$('#optDeint').onchange = e => { st.settings.vlcDeinterlace = e.target.checked; saveSettings(); };
$('#optBrowserMeters').onchange = e => { st.settings.browserMeters = e.target.checked; saveSettings();
  if (!e.target.checked && aud.cur) { try { aud.cur.disconnect(); } catch { } aud.cur = null; aud.curId = ''; } else attachAudioSource(); };
$('#optLowLat').onchange = e => { st.settings.hlsLowLatency = e.target.checked; saveSettings(); };
$('#optCapGap').onchange = e => { st.settings.captionGapS = Math.max(5, Math.min(600, +e.target.value || 30)); saveSettings(); };
$('#btnCC').onclick = () => { st.settings.showCaptions = !st.settings.showCaptions; captions.applyDisplay(); saveSettings(); };
$('#capTrackSel').onchange = e => { st.settings.captionTrack = e.target.value; captions.current = ''; captions.applyDisplay(); saveSettings(); };
$('#btnSaveTranscript2').onclick = () => $('#btnSaveTranscript').click();
$('#btnSaveTranscript').onclick = () => {
  const text = captions.transcript.map(x => `[${x.time.toLocaleTimeString('en-GB')}] ${x.text.replace(/\n/g, ' / ')}`).join('\r\n');
  if (!text) { log('No captions to save yet', 'warn'); return; }
  send({ type: 'saveText', prefix: 'captions', text });
};
// ---- theme (remembered locally, so it works even with an exe that doesn't store it) ----
function applyTheme(name, save = true) {
  const RENAMED = { lcars: 'starship', nasa: 'mission' };       // 1.14 renames; saved settings keep working
  if (RENAMED[name]) name = RENAMED[name];
  const THEMES = ['starship', 'cockpit', 'mission', 'cartoon', 'retro', 'rain', 'fairytale', 'orbital', 'christmas', 'cinema', 'crayon', 'broken', 'cleardark', 'clearlight', 'glass', 'rack', 'crimson', 'launch', 'orbitaldark', 'decoder'];
  const theme = THEMES.includes(name) ? name : 'standard';
  THEMES.forEach(t => document.documentElement.classList.toggle('theme-' + t, theme === t));
  const sel = document.getElementById('themeSel'); if (sel) sel.value = theme;
  st.settings.theme = theme;
  document.querySelectorAll('.theme-pick .btn').forEach(b => {
    const on = b.dataset.theme === st.settings.theme;
    b.classList.toggle('sel', on); b.classList.toggle('primary', on); b.setAttribute('aria-checked', on);
  });
  if (save) { try { localStorage.setItem('ss-theme', st.settings.theme); } catch { } saveSettings(); }
  requestAnimationFrame(() => { sizeDashVideo(); layoutVideo(); Object.values(charts).forEach(c => { c.renderLegend(); c.draw(); }); });
}
document.querySelectorAll('.theme-pick .btn').forEach(b => b.onclick = () => applyTheme(b.dataset.theme));
if (document.getElementById('themeSel')) document.getElementById('themeSel').onchange = e => applyTheme(e.target.value);
$('#btnLog').onclick = () => openDrawer('log');
$('#btnOptions').onclick = () => openDrawer('options');
$('#drawerClose').onclick = () => { document.body.classList.remove('drawer'); $('#btnLog').classList.remove('on'); $('#btnOptions').classList.remove('on'); };
$('#btnLayout').onclick = () => { st.settings.layout = st.settings.layout === 'data' ? 'video' : 'data'; applyLayout(); saveSettings(); };
$('#optVlcMeters').onchange = e => { st.settings.vlcAudioMeters = e.target.checked; saveSettings(); };
$('#miniMeter').onclick = () => document.querySelector('.tab[data-tab="audio"]').click();
$('#engineSel').onchange = e => { st.settings.engine = e.target.value; updateBadge(); saveSettings(); };
$('#optHlsEngine').onchange = e => { st.settings.hlsEngine = e.target.value; updateBadge(); saveSettings(); };
const srtSave = () => {
  st.settings.srt = {
    latency: +$('#srtLatency').value || null, passphrase: $('#srtPass').value,
    keyLength: +$('#srtKey').value || 0, streamId: $('#srtStreamId').value.trim()
  };
  const pl = st.settings.srt.passphrase.length;
  if (pl && (pl < 10 || pl > 79)) log('SRT passphrase must be 10–79 characters', 'warn');
  saveSettings();
};
['#srtLatency', '#srtPass', '#srtKey', '#srtStreamId'].forEach(id => $(id).addEventListener('change', srtSave));
$('#srtShow').onclick = () => { const p = $('#srtPass'); p.type = p.type === 'password' ? 'text' : 'password'; $('#srtShow').textContent = p.type === 'password' ? 'Show' : 'Hide'; };
['#srtLatency', '#srtPass', '#srtStreamId'].forEach(id => $(id).addEventListener('keydown', e => { if (e.key === 'Enter') { srtSave(); play(); } }));

document.querySelectorAll('.tab').forEach(t => t.onclick = () => {
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === t));
  document.querySelectorAll('.pane').forEach(p => p.classList.toggle('active', p.id === 'pane-' + t.dataset.tab));
  if (t.dataset.tab === 'graphs' || t.dataset.tab === 'audio' || t.dataset.tab === 'captions') Object.values(charts).forEach(c => c.draw());
  if (t.dataset.tab === 'log') { st.logUnread = 0; $('#logCount').hidden = true; if ($('#logCount2')) $('#logCount2').hidden = true; const p = $('#pane-log'); p.scrollTop = p.scrollHeight; }
});

document.addEventListener('keydown', e => {
  const inInput = e.target.tagName === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox';
  if (e.key === 'F11') { e.preventDefault(); handleKey('F11'); }
  else if (e.key === 'Escape') handleKey('Escape');
  else if (e.key === ' ' && !inInput) { e.preventDefault(); handleKey('Space'); }
  else if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); snapshot(); }
  else if (e.ctrlKey && e.key.toLowerCase() === 'l') { e.preventDefault(); $('#url').focus(); $('#url').select(); }
});
document.addEventListener('contextmenu', e => { if (e.target.tagName !== 'INPUT') e.preventDefault(); });

// ============================================================ audio monitoring
const dB = v => v > 0 ? 20 * Math.log10(v) : -Infinity;
const lufsOf = p => p > 0 ? -0.691 + 10 * Math.log10(p) : -Infinity;
const finiteOr = v => isFinite(v) ? v : null;
const fmtLufs = v => isFinite(v) ? v.toFixed(1) : '—';
const fmtDb = v => isFinite(v) ? v.toFixed(1) + ' dBFS' : '−∞ dBFS';

/** Turns 100 ms measurement blocks (from the AudioWorklet or the C# VLC tap) into meters and BS.1770 loudness. */
class AudioStats {
  constructor() { this.reset(); }
  reset() {
    Object.assign(this, {
      ch: 0, rate: 0, src: '', recent: [], gate: [], stPow: [], blocks: 0, lastT: 0,
      momentary: -Infinity, shortTerm: -Infinity, integrated: -Infinity, lra: null,
      peak: [], disp: [], hold: [], holdT: [], maxPeak: [], rms: [], corr: null, corrWin: [],
      clipTotal: 0, lastClipT: -1e9, clipEvents: 0, silentBlocks: 0, silenceEvents: 0, silentTotal: 0, lastLogClip: -1e9
    });
  }
  get silentSec() { return this.silentBlocks / 10; }
  active() { return performance.now() - this.lastT < 1500; }
  blockPeakDb(c) { return this.peak[c] != null ? dB(this.peak[c]) : -Infinity; }
  push(b) {
    if (st.paused) return;   // no silence or level alarms while the user has paused
    const now = performance.now();
    this.lastT = now; this.blocks++;
    this.ch = b.ch; this.rate = b.rate; this.sync = b.sync || null; this.src = b.src || (st.mode === 'vlc' ? 'VLC tap (48 kHz stereo)' : 'Web Audio');
    // BS.1770 channel weights: L R C = 1, LFE = 0, surrounds = 1.41 (order L R C LFE Ls Rs, then the rear pair of 7.1)
    let ksum = 0;
    b.kms.forEach((v, i) => { ksum += v * (b.ch >= 6 ? (i === 3 ? 0 : i >= 4 ? 1.41 : 1) : 1); });
    this.recent.push({ ksum, ms: b.ms }); if (this.recent.length > 30) this.recent.shift();
    const avg = n => { const a = this.recent.slice(-n); return a.reduce((x, r) => x + r.ksum, 0) / a.length; };
    if (this.recent.length >= 4) {
      const pm = avg(4);
      this.momentary = lufsOf(pm);
      this.gate.push(pm); if (this.gate.length > 72000) this.gate.shift();   // up to 2 h of gating blocks
    }
    if (this.recent.length >= 10) this.shortTerm = lufsOf(avg(30));
    if (this.blocks % 10 === 0) {
      if (this.recent.length >= 30) { this.stPow.push(avg(30)); if (this.stPow.length > 7200) this.stPow.shift(); }
      this.computeIntegrated();
    }
    // meters
    this.peak = b.peak.slice();
    b.peak.forEach((p, c) => {
      this.maxPeak[c] = Math.max(this.maxPeak[c] || 0, p);
      if (!(this.hold[c] > p) || now - (this.holdT[c] || 0) > 1500) { this.hold[c] = p; this.holdT[c] = now; }
      if (!(this.disp[c] > p)) this.disp[c] = p;
    });
    const last3 = this.recent.slice(-3);
    this.rms = b.ms.map((_, c) => Math.sqrt(last3.reduce((x, r) => x + (r.ms[c] || 0), 0) / last3.length));
    if (b.corr != null) { this.corrWin.push(b.corr); if (this.corrWin.length > 5) this.corrWin.shift(); this.corr = this.corrWin.reduce((a, v) => a + v, 0) / this.corrWin.length; }
    // clipping
    if (b.clip > 0) {
      this.clipTotal += b.clip;
      if (now - this.lastClipT > 1000) this.clipEvents++;
      this.lastClipT = now;
      if (now - this.lastLogClip > 10000) { this.lastLogClip = now; log(`Audio clipping (${b.clip} samples at full scale)`, 'warn'); }
    }
    // silence
    const loudest = Math.max(...b.peak.map(dB));
    if (loudest < (st.settings.silenceDb ?? -60)) {
      this.silentBlocks++; this.silentTotal += 0.1;
      if (this.silentBlocks === 50) { this.silenceEvents++; log(`Audio silent for 5 s (below ${st.settings.silenceDb ?? -60} dBFS)`, 'warn'); }
    } else {
      if (this.silentBlocks >= 50) log(`Audio back after ${(this.silentBlocks / 10).toFixed(1)} s of silence`);
      this.silentBlocks = 0;
    }
  }
  computeIntegrated() {
    const absP = Math.pow(10, (-70 + 0.691) / 10);
    const g1 = this.gate.filter(p => p >= absP);
    if (!g1.length) { this.integrated = -Infinity; }
    else {
      const rel = g1.reduce((a, v) => a + v, 0) / g1.length * 0.1;      // −10 LU relative gate
      const g2 = g1.filter(p => p >= rel);
      this.integrated = lufsOf(g2.reduce((a, v) => a + v, 0) / g2.length);
    }
    const s1 = this.stPow.filter(p => p >= absP);
    if (s1.length >= 5) {
      const rel = s1.reduce((a, v) => a + v, 0) / s1.length * 0.01;     // −20 LU relative gate
      const v = s1.filter(p => p >= rel).map(lufsOf).sort((a, b) => a - b);
      const q = f => v[Math.min(v.length - 1, Math.max(0, Math.round(f * (v.length - 1))))];
      this.lra = v.length >= 2 ? q(0.95) - q(0.10) : null;
    }
  }
}
const audioStats = new AudioStats();

// Web Audio graph for the browser engines (WebRTC and HLS): the <video> element feeds the meter
// worklet and a gain node (volume) to the speakers, so meters read the signal before the volume control.
const aud = { ctx: null, gain: null, node: null, ready: null, failed: false };
function ensureAudioGraph() {
  if (aud.ready) { if (aud.ctx && aud.ctx.state !== 'running') aud.ctx.resume().catch(() => { }); return aud.ready; }
  aud.ready = (async () => {
    const ctx = new AudioContext({ latencyHint: 'playback' });
    await ctx.audioWorklet.addModule('audio-meter-worklet.js');
    const node = new AudioWorkletNode(ctx, 'meter-processor', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCountMode: 'max' });
    node.port.onmessage = e => { if (st.mode && st.mode !== 'vlc' && !st.userStopped) audioStats.push(e.data); };
    const sink = ctx.createGain(); sink.gain.value = 0;
    node.connect(sink).connect(ctx.destination);
    Object.assign(aud, { ctx, node });
    attachAudioSource();
    if (ctx.state !== 'running') await ctx.resume().catch(() => { });
  })().catch(e => { aud.failed = true; log('Audio meters unavailable: ' + e.message, 'warn'); });
  return aud.ready;
}

// The meters read a *copy* of the audio and are never in the playback path, so an audio-graph
// problem can't stall video. HLS: captureStream() of the <video>; WebRTC: the received MediaStream.
function attachAudioSource() {
  if (!aud.ctx) return;
  if (st.settings.browserMeters === false) return;
  let tracks = [];
  if ((st.mode === 'hls' || st.mode === 'ffmpeg') && video.captureStream) {
    // Never stop() a captured track: a stopped capture track makes Chromium stop rendering video for the
    // element's next source (WebRTC/HLS showed no picture). The video track is only disabled.
    if (!aud.cs || aud.csGen !== st.session) {
      try {
        // A fresh capture per stream (tracks of an old capture end when the source changes; reusing one capture
        // left the meters dead on most later streams). The previous capture is let go: its listener is removed
        // and its tracks disabled (never stopped, see above), so it doesn't pile up over hours of reconnects.
        if (aud.cs) { try { aud.cs.removeEventListener('addtrack', aud.csOnAdd); aud.cs.getTracks().forEach(t => { t.enabled = false; }); } catch { } }
        aud.cs = video.captureStream(); aud.csGen = st.session;
        aud.cs.getVideoTracks().forEach(t => { t.enabled = false; });
        aud.csOnAdd = e => { if (e.track.kind === 'video') e.track.enabled = false; else attachAudioSource(); };
        aud.cs.addEventListener('addtrack', aud.csOnAdd);
      } catch { aud.cs = null; }
    }
    tracks = aud.cs ? aud.cs.getAudioTracks() : [];
  } else if (st.mode === 'whep' && rtc.stream) tracks = rtc.stream.getAudioTracks();
  const live = tracks.filter(t => t.readyState === 'live');
  const id = live.map(t => t.id).join(',');
  if (id && id === aud.curId) return;                       // already metering these tracks
  if (aud.cur) { try { aud.cur.disconnect(); } catch { } aud.cur = null; aud.curId = ''; }
  if (!live.length) return;
  aud.cur = aud.ctx.createMediaStreamSource(new MediaStream(live));
  aud.cur.connect(aud.node);
  aud.curId = id;
  if (aud.ctx.state !== 'running') aud.ctx.resume().catch(() => { });
}
// HLS audio tracks appear (and change) as media loads: re-attach when playback (re)starts.
video.addEventListener('playing', () => { if (st.mode !== 'vlc' && aud.ctx) attachAudioSource(); });

function meterColor(db, css) {
  return db > -6 ? css.critical : db > -18 ? css.warning : css.good;
}
let _cssColors = null;
function cssColors() {
  if (_cssColors) return _cssColors;
  const g = cssv;
  return _cssColors = { good: g('--good'), warning: g('--warning'), critical: g('--critical'), muted: g('--text-muted'), grid: g('--grid'), bg: g('--bg'), text: g('--text-secondary'), font: g('--font') };
}
const DB_MIN = -60;
const pos = db => Math.max(0, Math.min(1, (Math.max(DB_MIN, db) - DB_MIN) / -DB_MIN));

// Draws one channel bar in zones (green / yellow / red) up to level `lv` (0..1), along x or y.
function drawBar(x, horizontal, X, Y, W, H, lv, holdLv, css) {
  const zones = [[0, pos(-18), css.good], [pos(-18), pos(-6), css.warning], [pos(-6), 1, css.critical]];
  x.fillStyle = css.bg; x.fillRect(X, Y, W, H);
  for (const [a, b, col] of zones) {
    const e = Math.min(b, lv); if (e <= a) continue;
    x.fillStyle = col;
    if (horizontal) x.fillRect(X + a * W, Y, (e - a) * W, H);
    else x.fillRect(X, Y + H - e * H, W, (e - a) * H);
  }
  if (holdLv > 0.001) {
    x.fillStyle = '#ffffff';
    if (horizontal) x.fillRect(X + holdLv * W - 1, Y, 2, H); else x.fillRect(X, Y + H - holdLv * H, W, 2);
  }
}

function fitCanvas(c) {
  const s = sizeOf(c), r = { width: s.w, height: s.h }, dpr = window.devicePixelRatio || 1;
  if (r.width < 2) return null;
  if (c.width !== Math.round(r.width * dpr) || c.height !== Math.round(r.height * dpr)) { c.width = Math.round(r.width * dpr); c.height = Math.round(r.height * dpr); }
  const x = c.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, r.width, r.height);
  return { x, w: r.width, h: r.height };
}

// Drawing loops: every display frame while there is something to draw; while idle, look 4 times a second instead
// (an idle monitor shouldn't wake the page 60+ times a second). They pick up full speed on the next check.
function nextFrame(fn, idle) { if (idle) setTimeout(() => requestAnimationFrame(fn), 250); else requestAnimationFrame(fn); }

let lastMeterT = performance.now();
function animateMeters(t) {
  nextFrame(animateMeters, animateMeters.idle);
  if (t - (animateMeters.last || 0) < 30) return;   // ~30 fps is smooth for meters and halves their cost
  animateMeters.last = t;
  const now = performance.now(), dt = (now - lastMeterT) / 1000; lastMeterT = now;
  const a = audioStats, live = a.active() && st.mode && !st.userStopped;
  if (uiPaused()) return;
  // nothing playing and the bars have fallen to zero: draw that once, then stop until audio comes back
  if (!live && (a.disp || []).every(v => !(v > 1e-4))) { if (animateMeters.idle) return; animateMeters.idle = true; } else animateMeters.idle = false;
  // ballistics: fall back 24 dB/s toward the latest block peak
  for (let c = 0; c < a.ch; c++) {
    const target = live ? (a.peak[c] || 0) : 0;
    const cur = a.disp[c] || 0;
    a.disp[c] = target >= cur ? target : Math.max(target, cur * Math.pow(10, -24 * dt / 20));
    if (!live) a.hold[c] = 0;
  }
  const css = cssColors();
  const chans = Math.max(2, Math.min(a.ch || 2, 8));

  // mini meter: L and R (first two channels)
  const m = fitCanvas($('#miniMeter'));
  if (m) {
    const bh = (m.h - 6) / 2;
    for (let c = 0; c < 2; c++) drawBar(m.x, true, 3, 2 + c * (bh + 2), m.w - 6, bh, pos(dB(a.disp[c] || 0)), pos(dB(a.hold[c] || 0)), css);
  }
  $('#clipLed').classList.toggle('on', now - a.lastClipT < 3000);

  // big meter (Audio tab): fine-grain LED segments, faint unlit segments, white peak line, live dB under each bar
  if (sizeOf($('#bigMeter')).w > 0) {
    const b = fitCanvas($('#bigMeter'));
    if (b) {
      const light = typeof pro !== 'undefined' && pro.cfg && pro.cfg.light;
      const left = 30, gap = 4, top = 8;
      const bw = Math.min(30, (b.w - left - 4 - gap * (chans - 1)) / chans);
      const readouts = bw >= 12 && b.h >= 150, wide = bw >= 18, bottom = readouts ? 32 : 20, H = b.h - top - bottom;
      const segs = Math.max(12, Math.floor(H / 3)), sh = H / segs, M = 6;   // M: room for the glow around a strip
      const names = chans === 2 ? ['L', 'R'] : chans === 6 ? ['L', 'R', 'C', 'LFE', 'Ls', 'Rs'] : Array.from({ length: chans }, (_, i) => String(i + 1));
      b.x.drawImage(layer('bigMeter', b.w, b.h, chans + '|' + bottom, x => {
        x.font = '10px ' + css.font; x.fillStyle = css.muted; x.textAlign = 'right'; x.textBaseline = 'middle';
        [0, -6, -12, -18, -24, -36, -48, -60].forEach(d => x.fillText(d === 0 ? '0' : '−' + (-d), left - 6, top + H - pos(d) * H));
        x.textAlign = 'center'; x.textBaseline = 'alphabetic';
        for (let c = 0; c < chans; c++) x.fillText(names[c] || '', left + c * (bw + gap) + bw / 2, top + H + 14);
      }), 0, 0, b.w, b.h);
      // one strip of every segment, unlit (faint) and lit (glowing), drawn once and cropped to the level every frame
      const strip = lit => layer('ledStrip' + lit, bw + 2 * M, H + 2 * M, segs + '|' + light + css.good + css.warning + css.critical, x => {
        for (let i = 0; i < segs; i++) {
          const f = (i + .5) / segs, db = f * -DB_MIN + DB_MIN, col = meterColor(db, css);
          x.globalAlpha = lit ? 1 : 0.1; x.fillStyle = col;
          if (lit && !light) { x.shadowColor = col; x.shadowBlur = 5; }
          x.fillRect(M, M + H - (i + 1) * sh + 0.5, bw, Math.max(1, sh - 1));
        }
      });
      const ghost = strip(0), lit = strip(1), dpr = window.devicePixelRatio || 1;
      for (let c = 0; c < chans; c++) {
        const X = left + c * (bw + gap), lv = pos(dB(a.disp[c] || 0)), hd = pos(dB(a.hold[c] || 0));
        b.x.drawImage(ghost, X - M, top - M, bw + 2 * M, H + 2 * M);
        const n = Math.round(lv * segs);
        if (n > 0) {
          const y0 = M + H - n * sh - M;   // from just above the top lit segment (its glow) to the bottom
          b.x.drawImage(lit, 0, y0 * dpr, lit.width, lit.height - y0 * dpr, X - M, top - M + y0, bw + 2 * M, H + 2 * M - y0);
        }
        if (hd > 0.001) {
          b.x.fillStyle = '#fff';
          if (!light) { b.x.shadowColor = '#fff'; b.x.shadowBlur = 6; }
          b.x.fillRect(X, Math.round(top + H - hd * H) - 1, bw, 2); b.x.shadowBlur = 0;
        }
        if (readouts) {
          const d = dB(a.disp[c] || 0);
          b.x.font = (wide ? '600 9.5px ' : '600 9px ') + cssv('--mono'); b.x.textAlign = 'center'; b.x.fillStyle = d > -6 ? css.critical : css.text;
          b.x.fillText(isFinite(d) && d > DB_MIN ? (wide ? d.toFixed(1) : String(Math.round(d))) : '—', X + bw / 2, b.h - 5);
        }
      }
    }
  }
}

const AUDIO_ROWS = ['VLC audio sync', 'Sample peak (max)', 'Peak now', 'RMS', 'Balance (L−R)', 'Phase correlation', 'Clipping', 'Silence', 'Format', 'Measured by'];
const CAPTION_ROWS = ['Caption status', 'Caption format', 'Caption tracks', 'Last caption', 'Captions / min', 'Words / min', 'Coverage (5 min)', 'Longest gap'];
function buildCaptionRows() {
  $('#capRows').innerHTML = CAPTION_ROWS.map(r => `<dt>${r}</dt><dd data-k="${r}"><span class="dot"></span><span class="v">—</span></dd>`).join('');
  $('#capRows').querySelectorAll('dd').forEach(dd => rowEls[dd.dataset.k] = dd);
}
// Layout switching moves panels (never the <video>, which would pause it) between their home in the
// tabbed side panel and the dashboard slots. A comment node marks each panel's home position.
const homes = new Map();
function moveTo(el, slot) {
  if (!el || !slot) return;
  if (!homes.has(el)) { const ph = document.createComment('home'); el.parentNode.insertBefore(ph, el); homes.set(el, ph); }
  slot.appendChild(el);
}
function restoreHomes() { homes.forEach((ph, el) => ph.parentNode.insertBefore(el, ph)); }

/** 'data' = monitoring wall with a small video; 'video' = large video + tabbed side panel. */
function applyLayout() {
  const data = !window.SS_MOBILE && st.settings.layout !== 'video';     // phones always use Video view
  document.body.classList.toggle('dash', data);
  document.body.classList.remove('drawer');
  $('#btnLayout').textContent = data ? 'Video view' : 'Data view'; setIcon($('#btnLayout'), data ? 'video' : 'gauge');
  $('#btnLayout').title = data ? 'Switch to a large video with a tabbed side panel' : 'Switch to a small video with all data visible';
  if (data) {
    moveTo(document.querySelector('.health-row'), $('#slotHealth'));   // Stream health + Picture quality
    moveTo(document.querySelector('.kpis'), $('#slotKpis'));
    moveTo(document.querySelector('.meters-card'), $('#slotAudio'));
    moveTo(document.querySelector('.caption-card'), $('#slotCaptions'));
    moveTo($('#capTranscript'), document.querySelector('.caption-card'));   // live transcript fills the caption panel
    ['#chNet', '#chFps', '#chRtt', '#chLoud', '#chHealth'].forEach(id => moveTo($(id), $('#slotCharts')));   // Health & buffer joins the graphs column
    const order = ['Connection', 'Bandwidth', 'Network path', 'Stream', 'HLS', 'FFmpeg', 'Playback health', 'Audio levels'];
    order.forEach(n => moveTo(document.querySelector(`#pane-stats .card[data-sec="${n}"], #slotCards .card[data-sec="${n}"]`), $('#slotCards')));
    moveTo($('#audioRows').closest('.card'), $('#slotCards'));
    if (typeof fitChartRows === 'function') fitChartRows();   // the graph grid now holds five graphs
  } else {
    restoreHomes();
    document.querySelector('.tab[data-tab="stats"]').click();
  }
  requestAnimationFrame(() => { sizeDashVideo(); layoutVideo(); Object.values(charts).forEach(c => c.draw()); });
}

/** Data view: make the video column exactly as wide as a 16:9 picture of the top band's height
 *  (capped at half the window), so the video fills its cell and the rest of the band gets the remainder. */
function sizeDashVideo() {
  const layout = document.querySelector('.layout');
  if (!document.body.classList.contains('dash')) { layout.style.removeProperty('--vidw'); return; }
  const col = document.querySelector('.stage-col'), bar = document.querySelector('.controlbar');
  const cs = getComputedStyle(col);
  const padV = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom), padH = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
  const videoH = col.clientHeight - padV - bar.offsetHeight - parseFloat(cs.rowGap || 8);
  const w = Math.round(Math.max(340, Math.min(layout.clientWidth * 0.5, videoH * 16 / 9 + padH)));
  if (layout.style.getPropertyValue('--vidw') !== w + 'px') layout.style.setProperty('--vidw', w + 'px');
}
new ResizeObserver(() => sizeDashVideo()).observe(document.querySelector('.layout'));

function openDrawer(tab) {
  const open = document.body.classList.contains('drawer') && document.querySelector('.tab.active').dataset.tab === tab;
  document.body.classList.toggle('drawer', !open);
  if (!open) document.querySelector(`.tab[data-tab="${tab}"]`).click();
  $('#btnLog').classList.toggle('on', !open && tab === 'log');
  $('#btnOptions').classList.toggle('on', !open && tab === 'options');
}
function buildAudioRows() {
  $('#audioRows').innerHTML = AUDIO_ROWS.map(r => `<dt>${r}</dt><dd data-k="${r}"><span class="dot"></span><span class="v">—</span></dd>`).join('');
  $('#audioRows').querySelectorAll('dd').forEach(dd => rowEls[dd.dataset.k] = dd);
}
function loudLevel(v) {
  if (!isFinite(v)) return '';
  const d = Math.abs(v - (st.settings.loudTarget ?? -23));
  return d <= 1 ? 'good' : 'warn';   // loudness off target is amber at most: the sound is there and undistorted
}
function setLoud(id, v, lvl) {
  const el = $(id), cls = 'loud-val ' + (lvl || ''), html = (lvl ? '<span class="dot"></span>' : '') + v;
  if (el.className !== cls) el.className = cls;
  if (el.__html !== html) { el.innerHTML = html; el.__html = html; }
}
function renderAudio() {
  const a = audioStats, live = a.active() && st.mode && !st.userStopped;
  const tgt = st.settings.loudTarget ?? -23;
  setLoud('#lM', live ? fmtLufs(a.momentary) + ' <small class="muted">LUFS</small>' : '—');
  setLoud('#lS', live ? fmtLufs(a.shortTerm) + ' <small class="muted">LUFS</small>' : '—');
  setText($('#lI').previousElementSibling, `Integrated · target ${tgt}`);
  setLoud('#lI', isFinite(a.integrated) ? fmtLufs(a.integrated) + ' <small class="muted">LUFS</small>' : '—', live ? loudLevel(a.integrated) : '');
  setLoud('#lR', a.lra != null ? a.lra.toFixed(1) + ' <small class="muted">LU</small>' : '—');
  const pk = a.maxPeak.length ? Math.max(...a.maxPeak) : 0;
  const offMsg = st.mode === 'vlc' && st.settings.vlcAudioMeters === false ? 'off for VLC (see Options)' : (st.mode && !st.userStopped ? 'no audio signal' : '—');
  setRow('Sample peak (max)', a.blocks ? fmtDb(dB(pk)) : '—', a.blocks ? (dB(pk) > -1 ? 'bad' : dB(pk) > -6 ? 'warn' : 'good') : '');
  setRow('Peak now', live ? a.peak.slice(0, 2).map(p => fmtDb(dB(p)).replace(' dBFS', '')).join(' / ') + ' dBFS' : offMsg);
  setRow('RMS', live ? a.rms.slice(0, 2).map(p => fmtDb(dB(p)).replace(' dBFS', '')).join(' / ') + ' dBFS' : '—');
  const bal = live && a.ch >= 2 ? dB(a.rms[0]) - dB(a.rms[1]) : null;
  setRow('Balance (L−R)', bal != null && isFinite(bal) ? `${bal > 0 ? '+' : ''}${bal.toFixed(1)} dB` : '—', bal != null && isFinite(bal) ? level(Math.abs(bal), 1.5, 4) : '');
  setRow('Phase correlation', live && a.corr != null ? `${a.corr >= 0 ? '+' : ''}${a.corr.toFixed(2)}${a.corr < 0 ? ' (out of phase)' : a.corr > 0.98 ? ' (mono)' : ''}` : '—',
    live && a.corr != null ? (a.corr < -0.2 ? 'bad' : a.corr < 0.1 ? 'warn' : 'good') : '', '+1 = mono, 0 = wide/unrelated, −1 = out of phase');
  setRow('Clipping', a.blocks ? `${fmt.num(a.clipTotal)} samples · ${a.clipEvents} events` : '—', a.blocks ? (performance.now() - a.lastClipT < 60000 ? 'bad' : 'good') : '', 'Red for 60 s after clipping; the counts are for the whole session.');
  setRow('Silence', a.blocks ? (a.silentSec >= 2 ? `SILENT for ${a.silentSec.toFixed(0)} s` : `${a.silenceEvents} dropouts · ${a.silentTotal.toFixed(0)} s total`) : '—',
    a.blocks ? (a.silentSec >= 2 ? 'bad' : a.silenceEvents ? 'warn' : 'good') : '');
  const sy = live && a.sync;
  setRow('VLC audio sync', sy ? `error ${sy.errMs} ms · speed ${sy.speedPct > 0 ? '+' : ''}${sy.speedPct}% · queued ${sy.queuedMs} ms · underruns ${sy.underruns}` : (st.mode === 'vlc' ? '—' : 'n/a'),
    sy ? (sy.underruns > 0 || sy.hard > 0 ? 'warn' : 'good') : '', 'How StreamScope keeps VLC audio in step with the picture. Underruns = audible gaps.');
  setRow('Format', a.blocks ? `${(a.rate / 1000).toFixed(1)} kHz · ${chName(a.ch)}` : '—');
  setRow('Measured by', a.blocks ? a.src : '—');
  // Stats-tab summary
  setRow('Loudness (M / S / I)', live ? `${fmtLufs(a.momentary)} / ${fmtLufs(a.shortTerm)} / ${fmtLufs(a.integrated)} LUFS` : (a.blocks ? '—' : offMsg), live ? loudLevel(a.integrated) : '');
  setRow('Audio peak', live ? fmtDb(dB(Math.max(...a.peak))) : '—', live ? (dB(Math.max(...a.peak)) > -1 ? 'bad' : 'good') : '');
  setRow('Audio alerts', a.blocks ? (a.silentSec >= 2 ? `Silent ${a.silentSec.toFixed(0)} s` : now3(a) ? 'Clipping' : 'None') : '—',
    a.blocks ? (a.silentSec >= 2 || now3(a) ? 'bad' : 'good') : '');
}
const now3 = a => performance.now() - a.lastClipT < 3000;

// ============================================================ captions
function capTracks() {
  return [...video.textTracks].filter(t => (t.kind === 'captions' || t.kind === 'subtitles') && (t === ffS.ccTrack) === (st.mode === 'ffmpeg'));
}
const captions = {
  reset() {
    Object.assign(this, {
      present: false, kinds: new Set(), parsedCount: 0, lastT: 0, firstT: 0, changes: [], words: [],
      current: '', transcript: [], cover: [], longestGap: 0, gapLogged: false, vlcTracks: [], gapEvents: 0
    });
    $('#capLive').textContent = '';
    $('#capTranscript').innerHTML = '';
  },
  parsed(type, n) {
    this.parsedCount += n;
    this.kinds.add(type === 'captions' ? 'CEA-608/708 (in video)' : 'WebVTT subtitles');
    if (!this.present && n) { this.present = true; this.firstT = performance.now(); log(`Captions detected: ${type === 'captions' ? 'CEA-608/708 embedded' : 'WebVTT'}`); }
  },
  ageSec() { return this.lastT ? (performance.now() - this.lastT) / 1000 : null; },
  perMin() { const t = performance.now() - 60000; return this.changes.filter(x => x > t).length; },
  wpm() { const t = performance.now() - 60000; return this.words.filter(w => w.t > t).reduce((a, w) => a + w.n, 0); },
  coverage() { return this.cover.length ? 100 * this.cover.filter(Boolean).length / this.cover.length : null; },
  // Captions were seen this session, but none for N seconds while the audio is not silent.
  gapAlert() {
    const age = this.ageSec();
    return this.present && age != null && age >= (st.settings.captionGapS || 30) && audioStats.active() && audioStats.silentSec < 2;
  },
  selectedTrack() {
    const list = capTracks();
    const want = st.settings.captionTrack;
    return list.find(t => (t.label || t.language) === want) || list[0] || null;
  },
  onCue(t) {
    if (t !== this.selectedTrack()) return;
    const text = [...(t.activeCues || [])].map(c => (c.text || '').replace(/<[^>]+>/g, '')).join('\n').trim();
    if (text === this.current) return;
    this.current = text;
    $('#capLive').textContent = text;
    $('#capLive').classList.toggle('empty', !text);
    if (!text) return;
    const now = performance.now();
    if (!this.present) { this.present = true; this.firstT = now; }
    const gap = this.lastT ? (now - this.lastT) / 1000 : 0;
    if (gap > this.longestGap) this.longestGap = gap;
    if (this.gapLogged) { log(`Captions back after ${gap.toFixed(0)} s`); this.gapLogged = false; }
    this.lastT = now;
    this.changes.push(now); if (this.changes.length > 2000) this.changes.shift();
    // count only new words (roll-up captions repeat earlier lines)
    const prevLast = this.transcript.length ? this.transcript[this.transcript.length - 1].text : '';
    const fresh = text.split('\n').filter(l => !prevLast.includes(l)).join(' ');
    this.words.push({ t: now, n: fresh.split(/\s+/).filter(Boolean).length }); if (this.words.length > 2000) this.words.shift();
    this.transcript.push({ time: new Date(), text });
    if (this.transcript.length > 5000) this.transcript.shift();
    const li = document.createElement('li');
    li.innerHTML = `<time>${fmt.time()}</time>`; li.appendChild(document.createTextNode(text.replace(/\n/g, ' ⏎ ')));
    const ol = $('#capTranscript'); ol.appendChild(li);
    while (ol.children.length > 300) ol.firstChild.remove();
    ol.scrollTop = ol.scrollHeight;
  },
  tick(s) {
    if (s.engine === 'vlc') this.vlcTracks = s.textTracks || [];
    if (s.engine !== 'vlc' && s.connected) {
      this.cover.push(!!this.current); if (this.cover.length > 300) this.cover.shift();   // 5-minute window
    }
    if (this.gapAlert() && !this.gapLogged) {
      this.gapLogged = true; this.gapEvents++;
      log(`No captions for ${st.settings.captionGapS || 30} s while audio is present`, 'warn');
    }
  },
  applyDisplay() {
    const show = !!st.settings.showCaptions, sel = this.selectedTrack();
    [...video.textTracks].forEach(t => { if (t.kind === 'captions' || t.kind === 'subtitles') t.mode = show && t === sel ? 'showing' : 'hidden'; });
    if (ffS.ccTrack && st.mode !== 'ffmpeg') ffS.ccTrack.mode = 'disabled';
    if (hlsS.hls) hlsS.hls.subtitleDisplay = show;
    $('#btnCC').classList.toggle('on-cc', show);
    if (st.mode === 'vlc') send({ type: 'vlcCaptions', on: show });
  },
  renderTrackList() {
    const list = capTracks();
    const sel = $('#capTrackSel'), cur = this.selectedTrack();
    sel.innerHTML = list.length ? list.map(t => { const n = t.label || t.language || t.kind; return `<option ${t === cur ? 'selected' : ''} value="${n}">${n}</option>`; }).join('') : '<option>—</option>';
    sel.disabled = list.length < 2;
  }
};
captions.reset();
video.textTracks.addEventListener('addtrack', e => {
  const t = e.track;
  if (t.kind !== 'captions' && t.kind !== 'subtitles') return;
  t.addEventListener('cuechange', () => captions.onCue(t));
  captions.kinds.add(t.kind === 'captions' ? 'CEA-608/708 (embedded)' : 'WebVTT subtitles');
  log(`Caption track: ${t.label || t.language || t.kind} (${t.kind})`);
  captions.renderTrackList();
  setTimeout(() => captions.applyDisplay(), 0);
});

function renderCaptions() {
  const c = captions, active = st.mode && !st.userStopped;
  const vlc = st.mode === 'vlc';
  let status = '—', lvl = '';
  if (active && st.mode === 'whep') status = 'n/a (WebRTC carries no captions)';
  else if (active && vlc) {
    status = c.vlcTracks.length ? `${c.vlcTracks.length} track(s) · display only` : 'none detected';
    lvl = c.vlcTracks.length ? 'good' : '';
  } else if (active) {
    status = c.present ? (c.gapAlert() ? 'MISSING' : 'Present') : (metrics.sessionSec > 20 ? 'None detected' : 'Looking…');
    lvl = c.present ? (c.gapAlert() ? 'bad' : 'good') : '';
  }
  const age = c.ageSec();
  setRow('Caption status', status, lvl);
  setRow('Caption format', vlc ? (c.vlcTracks.map(t => t.codec).join(', ') || '—') : (c.kinds.size ? [...c.kinds].join(', ') : '—'));
  setRow('Caption tracks', vlc ? (c.vlcTracks.map(t => t.name).join(', ') || '—') : (capTracks().map(t => t.label || t.language || t.kind).join(', ') || '—'));
  setRow('Last caption', vlc ? 'n/a (VLC)' : age == null ? '—' : `${age < 1 ? 'now' : age.toFixed(0) + ' s ago'}`, vlc || age == null ? '' : level(age, 10, st.settings.captionGapS || 30));
  setRow('Captions / min', vlc || !c.present ? '—' : String(c.perMin()));
  setRow('Words / min', vlc || !c.present ? '—' : String(c.wpm()));
  const cov = c.coverage();
  setRow('Coverage (5 min)', vlc || cov == null || !c.present ? '—' : `${cov.toFixed(0)}% of time on screen`);
  setRow('Longest gap', vlc || !c.present ? '—' : `${c.longestGap.toFixed(0)} s · ${c.gapEvents} alerts`, vlc || !c.present ? '' : (c.gapEvents ? 'warn' : 'good'));
  const box = $('#capLive');
  if (vlc) { setText(box, 'VLC renders captions into the video and does not expose the text.'); if (!box.classList.contains('empty')) box.classList.add('empty'); }
  else if (!c.current) { setText(box, active ? (c.present ? '' : 'No captions detected yet') : 'Captions appear here'); if (!box.classList.contains('empty')) box.classList.add('empty'); }
}

// ============================================================ init
buildStats();
buildAudioRows();
buildCaptionRows();
charts.net = new Chart($('#chNet'), { title: 'Bandwidth', unit: ' Mbps', decimals: 2, minMax: 1, series: [{ name: 'Network', color: '--series-1' }, { name: 'Payload', color: '--series-2' }] });
charts.fps = new Chart($('#chFps'), { title: 'Frames per second', unit: '', decimals: 1, minMax: 30, series: [{ name: 'Rendered', color: '--series-1' }, { name: 'Dropped', color: '--series-2' }] });
charts.rtt = new Chart($('#chRtt'), { title: 'Latency', unit: ' ms', decimals: 0, minMax: 20, series: [{ name: 'RTT', color: '--series-1' }, { name: 'Jitter', color: '--series-2' }] });
charts.health = new Chart($('#chHealth'), { title: 'Health & buffer', unit: '%', decimals: 0, fixedMax: 100, series: [{ name: 'Health', color: '--series-1' }, { name: 'Buffer', color: '--series-2' }] });
charts.loud = new Chart($('#chLoud'), { title: 'Loudness', unit: '', decimals: 1, fixedMin: -60, fixedMax: 0, series: [{ name: 'Momentary', color: '--series-1' }, { name: 'Short-term', color: '--series-2' }] });
render();
setInterval(() => { if (!st.mode || st.userStopped) render(); if (!uiPaused()) renderAudio(); renderCaptions(); }, 250);
requestAnimationFrame(animateMeters);
if (host) send({ type: 'ready' }); else applySettingsToUi();
