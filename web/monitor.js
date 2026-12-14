'use strict';
// Data view "Monitoring" layout (the default; Options → Appearance → Data view → Layout → Classic brings back the
// panel wall). Under the video: scopes, picture quality, lip sync, loudness and the audio meters. To the right of the
// video, from the top: the KPI tiles, one row of graphs, then three columns down to the bottom of the window:
//   Signal, captions & alerts (Signal path, Captions, Service, then the alert panels, open, worst first)
//   ·  No alerts (collapsed)  ·  Events
// The media column, Signal path, Captions, Service and Events always stay open. A panel that raises an alert opens and moves into
// Active alerts; 10 s after its alert clears it folds back into No alerts. L (large video) hides the No alerts column.

const MON_FIXED = ['Signal path', 'Service'];           // with Captions: the top of the alerts column, in this order
const MON_HOLD = 10000;
const mon = {
  on: false, built: false, merged: false,
  since: new Map(),   // card -> when its alert started (while it is in Active alerts)
  clearT: new Map(),  // card -> when its rows last went back to normal
  user: new Map(),    // card -> 'open' | 'closed': the viewer folded/unfolded it by hand in its current column
  canv: new Map(),    // canvas -> [parent, next sibling] in Classic
  el: {}
};
const monLayout = () => (dv.cfg.layout || 'monitor');

function monBuild() {
  if (mon.built) return;
  mon.built = true;
  const bottom = document.getElementById('dashBottom');
  mon.el.cols = document.createElement('div'); mon.el.cols.id = 'monCols'; mon.el.cols.className = 'mon-cols';
  document.getElementById('dashTop').appendChild(mon.el.cols);
  const mk = (id, cls, html, into) => { const d = document.createElement('div'); d.id = id; d.className = cls; if (html) d.innerHTML = html; (into || mon.el.cols).appendChild(d); return d; };
  mon.el.media = mk('monMedia', 'mon-media', '', bottom);
  mon.el.mini = document.createElement('div'); mon.el.mini.className = 'mon-minis';
  const col = (id, title) => mk(id, 'mon-col', `<div class="mon-h"><span>${title}</span><span class="mon-n"></span></div><div class="mon-body"></div>`);
  mon.el.alerts = col('monAlerts', 'Signal, captions &amp; alerts');
  mon.el.sig = document.createElement('div'); mon.el.sig.id = 'monSignal'; mon.el.sig.className = 'mon-fixed';
  mon.el.asub = document.createElement('div'); mon.el.asub.className = 'mon-sub'; mon.el.asub.textContent = 'Active alerts';
  mon.el.quiet = col('monQuiet', 'No alerts');
  mon.el.events = col('monEvents', 'Events');
  mon.el.qsub = document.createElement('div'); mon.el.qsub.className = 'mon-sub'; mon.el.qsub.textContent = 'No alerts';
  // three small graphs taken from their panels (viz.js keeps drawing them by id)
  for (const [id, title, cap] of [['vizRadar', 'Picture quality', 'further out = better'], ['vizDial', 'Lip sync (A/V drift)', 'green within ±40 ms'],
    ['vizRibbon', 'Loudness vs target', 'last 10 min']]) {
    const c = document.createElement('section'); c.className = 'card mon-mini'; c.dataset.mini = id;
    c.innerHTML = `<h3>${title}</h3><div class="mon-cv"></div><div class="mon-cap">${cap}</div>`;
    mon.el.mini.appendChild(c);
  }
  // clicks on titles: the fixed columns never fold; the alert columns fold here without touching the saved folds
  document.addEventListener('click', e => {
    if (!mon.on) return;
    const h = e.target.closest && e.target.closest('.card > h3');
    if (!h || e.target.closest('button, select, input, a, label, .legend')) return;
    const card = h.parentElement, where = card.closest('#monMedia, #monSignal, #monEvents, #monAlerts, #monQuiet');
    if (!where) return;
    e.stopImmediatePropagation();
    if (where === mon.el.alerts || where === mon.el.quiet) {
      const open = card.classList.contains('collapsed');
      mon.user.set(card, open ? 'open' : 'closed');
      applyFold(card, !open);
    }
  }, true);
}

const monBody = col => col.querySelector('.mon-body');
const monCanvas = id => document.getElementById(id);
const monCards = () => {   // every panel that goes into the alert columns
  const pool = [...document.querySelectorAll('#slotCards > .card, #monAlerts .mon-body > .card, #monQuiet .mon-body > .card')];
  return pool.filter(c => !['Events', ...MON_FIXED].includes(c.dataset.sec) && !c.classList.contains('caption-card'));
};
const monSev = c => c.hidden ? { bad: 0, warn: 0 } : { bad: c.querySelectorAll('dd.bad').length, warn: c.querySelectorAll('dd.warn').length };

function monOn() {
  monBuild();
  if (!mon.on) mon.classic = [...document.querySelectorAll('#slotCards > *')];   // the wall's order, for switching back
  mon.on = true;
  document.body.classList.add('mon');
  const top = document.getElementById('dashTop'), charts = document.getElementById('slotCharts'), span = document.getElementById('dvSpan');
  if (charts.parentElement !== top || charts.nextElementSibling !== mon.el.cols) top.insertBefore(charts, mon.el.cols);
  // media column: time span, scopes, three small graphs, audio meters
  const m = mon.el.media;
  if (span && span.parentElement !== m) m.appendChild(span);
  const vs = document.querySelector('.vscope-card'); if (vs) m.appendChild(vs);
  m.appendChild(mon.el.mini);
  const mc = document.querySelector('.meters-card'); if (mc) m.appendChild(mc);
  for (const box of mon.el.mini.children) {
    const cv = monCanvas(box.dataset.mini);
    if (!cv || cv.parentElement === box.querySelector('.mon-cv')) continue;
    if (!mon.canv.has(cv)) mon.canv.set(cv, [cv.parentElement, cv.nextSibling]);
    box.querySelector('.mon-cv').appendChild(cv);
  }
  // top of the alerts column: Signal path, Captions, Service; last column: Events
  const sig = mon.el.sig;
  [document.querySelector('.card[data-sec="Signal path"]'), document.querySelector('.caption-card'), document.querySelector('.card[data-sec="Service"]')]
    .forEach(c => { if (c && c.parentElement !== sig) sig.appendChild(c); });
  const ev = document.querySelector('.card[data-sec="Events"]'); if (ev && ev.parentElement !== monBody(mon.el.events)) monBody(mon.el.events).appendChild(ev);
  monRefold(); monTick(true);
}

function monOff() {
  if (!mon.on) return;
  mon.on = false;
  document.body.classList.remove('mon');
  const bottom = document.getElementById('dashBottom'), charts = document.getElementById('slotCharts'), span = document.getElementById('dvSpan');
  bottom.insertBefore(charts, bottom.firstChild);
  if (span) charts.before(span);
  mon.canv.forEach(([parent, next], cv) => parent.insertBefore(cv, next && next.parentElement === parent ? next : null));
  mon.canv.clear();
  // panels in the alert columns go back to the wall (the next layout pass puts every other panel back too)
  const cards = document.getElementById('slotCards');
  document.querySelectorAll('#monAlerts .mon-body > .card, #monQuiet .mon-body > .card').forEach(c => { c.querySelector('.mon-rank')?.remove(); cards.appendChild(c); });
  (mon.classic || []).forEach(c => { if (c.parentElement === cards) cards.appendChild(c); });
  mon.since.clear(); mon.clearT.clear(); mon.user.clear();
}

/** Fold state in this layout: fixed columns open; alert panels open, quiet panels folded, unless the viewer changed one. */
function monRefold() {
  if (!mon.on) return;
  document.querySelectorAll('#monMedia > .card, #monSignal > .card, #monEvents .mon-body > .card').forEach(c => { if (c.classList.contains('collapsed')) applyFold(c, false); });
  document.querySelectorAll('#monAlerts .mon-body > .card, #monQuiet .mon-body > .card').forEach(c => {
    const u = mon.user.get(c), want = u ? u === 'closed' : !mon.since.has(c);
    if (c.classList.contains('collapsed') !== want) applyFold(c, want);
  });
}

/** Once a second: alert panels into Active alerts (red first, then amber, then newest), the rest into No alerts. */
function monTick(force) {
  if (!mon.on || (typeof arrange !== 'undefined' && arrange.dragging)) return;
  const now = Date.now(), cards = monCards();
  for (const c of cards) {
    const s = monSev(c);
    if (s.bad + s.warn) {
      if (!mon.since.has(c)) { mon.since.set(c, now); mon.user.delete(c); }
      mon.clearT.delete(c);
    } else if (mon.since.has(c)) {
      if (!mon.clearT.has(c)) mon.clearT.set(c, now);
      if (now - mon.clearT.get(c) > MON_HOLD) { mon.since.delete(c); mon.clearT.delete(c); mon.user.delete(c); }
    }
  }
  const sev = new Map(cards.map(c => [c, monSev(c)]));
  const alerting = cards.filter(c => mon.since.has(c)).sort((a, b) => {
    const x = sev.get(a), y = sev.get(b);
    return (y.bad - x.bad) || (y.warn - x.warn) || (mon.since.get(b) - mon.since.get(a));
  });
  const order = typeof arrange !== 'undefined' && arrange.order.length ? new Map(arrange.order.map((k, i) => [k, i])) : null;
  const base = c => order && order.has(foldKey(c)) ? order.get(foldKey(c)) : 1000 + (mon.base.get(c) ?? (mon.base.set(c, mon.base.size), mon.base.size));
  const quiet = cards.filter(c => !mon.since.has(c)).sort((a, b) => base(a) - base(b));
  // narrower windows: No alerts goes under Active alerts in one column
  const merged = window.innerWidth < 1500;
  if (merged !== mon.merged) { mon.merged = merged; document.body.classList.toggle('mon-merged', merged); force = true; }
  const aBody = monBody(mon.el.alerts), qBody = merged ? aBody : monBody(mon.el.quiet);
  const head = [mon.el.sig, ...(alerting.length ? [mon.el.asub] : [])];
  const want = merged ? [...head, ...alerting, mon.el.qsub, ...quiet] : [...head, ...alerting];
  const same = (box, list) => box.children.length === list.length && list.every((c, i) => box.children[i] === c);
  if (force || !same(aBody, want) || (!merged && !same(qBody, quiet))) {
    want.forEach(c => aBody.appendChild(c));
    if (!merged) { quiet.forEach(c => qBody.appendChild(c)); if (mon.el.qsub.parentElement) mon.el.qsub.remove(); }
    monRefold();
  }
  // rank badges and column counts
  alerting.forEach((c, i) => {
    const h = c.querySelector(':scope > h3'); if (!h) return;
    let r = h.querySelector('.mon-rank');
    if (!r) { r = document.createElement('span'); h.insertBefore(r, h.firstChild); }
    const cls = 'mon-rank ' + (sev.get(c).bad ? 'bad' : sev.get(c).warn ? 'warn' : 'clear'), txt = String(i + 1);
    if (r.className !== cls) r.className = cls;
    if (r.textContent !== txt) r.textContent = txt;
  });
  quiet.forEach(c => c.querySelector(':scope > h3 > .mon-rank')?.remove());
  const n = (col, text, cls) => { const el = col.querySelector('.mon-n'); if (el.textContent !== text) el.textContent = text; if (el.className !== 'mon-n ' + cls) el.className = 'mon-n ' + cls; };
  const issues = alerting.reduce((t, c) => t + sev.get(c).bad + sev.get(c).warn, 0);
  const sigSev = [...mon.el.sig.children].reduce((t, c) => { const s = monSev(c); return { bad: t.bad + s.bad, warn: t.warn + s.warn }; }, { bad: 0, warn: 0 });
  const total = issues + sigSev.bad + sigSev.warn, anyBad = sigSev.bad || alerting.some(c => sev.get(c).bad);
  n(mon.el.alerts, alerting.length ? `${alerting.length} panel${alerting.length > 1 ? 's' : ''} · ${total}` : total ? `${total} issue${total > 1 ? 's' : ''}` : 'OK',
    total ? (anyBad ? 'bad' : 'warn') : 'good');
  n(mon.el.quiet, `${quiet.filter(c => !c.hidden).length} OK`, 'good');
}
mon.base = new Map();
setInterval(() => monTick(false), 1000);
window.addEventListener('resize', () => { if (mon.on && (window.innerWidth < 1500) !== mon.merged) monTick(true); });

function monApply() {
  const want = document.body.classList.contains('dash') && monLayout() === 'monitor';
  if (want) monOn();
  else if (mon.on) { monOff(); applyLayout(); return; }   // run the layout again so Classic gets its usual panel order
  if (typeof fitChartRows === 'function') fitChartRows();
  if (typeof dvlSoon === 'function') { dvl.key = ''; dvlSoon(); }
  document.querySelectorAll('.dv-graphs-row').forEach(r => r.hidden = want);
  requestAnimationFrame(() => { if (typeof sizeDashVideo === 'function') sizeDashVideo(); layoutVideo(); Object.values(charts).forEach(c => c.draw()); });
}

// runs after every other layout step (they put the panels on the wall; this sorts them into the columns)
const _applyLayoutMon = applyLayout;
applyLayout = function () { _applyLayoutMon(); monApply(); };
const _foldAllMon = foldAll;
foldAll = function () { _foldAllMon(); monRefold(); };

// Options → Appearance → Data view: Layout
(function monOption() {
  const sel = document.getElementById('dvVideoSel'); if (!sel) return;
  const row = document.createElement('label');
  row.className = 'opt';
  row.innerHTML = '<span>Layout</span><select id="dvLayoutSel" class="optsel"><option value="monitor">Monitoring (alerts first)</option><option value="classic">Classic (panel wall)</option></select>';
  sel.closest('.opt').before(row);
  const g = document.getElementById('dvGraphs'); if (g) g.closest('.opt').classList.add('dv-graphs-row');
  const ls = document.getElementById('dvLayoutSel');
  ls.value = monLayout();
  ls.onchange = () => { dv.cfg.layout = ls.value; dvSave(); applyLayout(); };
})();

if (document.body.classList.contains('dash')) monApply();
