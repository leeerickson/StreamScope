'use strict';
// Data view "Monitoring" layout (the default; Options → Appearance → Data view → Layout → Classic brings back the
// panel wall). Under the video: scopes, picture quality, lip sync, loudness and the audio meters. To the right of the
// video, from the top: the KPI tiles, one row of graphs, then three columns down to the bottom of the window:
//   Signal, captions & service  ·  Alerts (active alerts worst first, then the other panels; all folded)  ·  Events
// The media column, Signal path, Captions, Service and Events always stay open. A panel that raises an alert opens and moves into
// Active alerts; 10 s after its alert clears it folds back into No alerts. L (large video) hides the No alerts column.

const MON_FIXED = ['Signal path', 'Service'];           // with Captions: column 2, in this order
const MON_HOLD = 10000;
// how critical a panel's alert is, most first: losing the picture or the connection beats a loudness or PC warning
const MON_CRIT = ['Playback health', 'Connection', 'Stream', 'HLS', 'SRT link', 'Transport stream', 'Delivery', 'Bandwidth',
  'Network path', 'Audio levels', 'Picture', 'Encoding', 'Audio compliance', 'FFmpeg', 'This PC', 'Ad markers & metadata'];
const monCrit = c => { const i = MON_CRIT.indexOf(c.dataset.sec); return i < 0 ? MON_CRIT.length : i; };
const monReduce = () => window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
const mon = {
  on: false, built: false,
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
  mon.el.sig = col('monSignal', 'Signal, captions &amp; service');
  mon.el.alerts = col('monAlerts', 'Alerts');
  mon.el.events = col('monEvents', 'Events');
  mon.el.asub = document.createElement('div'); mon.el.asub.className = 'mon-sub'; mon.el.asub.textContent = 'Active alerts';
  mon.el.qsub = document.createElement('button'); mon.el.qsub.type = 'button'; mon.el.qsub.className = 'mon-sub mon-qsub';
  mon.el.qsub.title = 'Show or hide the panels without alerts';
  mon.el.qsub.onclick = () => { mon.qopen = !mon.qopen; try { localStorage.setItem('ss-mon-quiet', mon.qopen ? '1' : '0'); } catch { } monQuiet(); };
  monQuiet();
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
    const card = h.parentElement, where = card.closest('#monMedia, #monSignal, #monEvents, #monAlerts');
    if (!where) return;
    e.stopImmediatePropagation();
    if (where === mon.el.alerts) {
      const open = card.classList.contains('collapsed');
      mon.user.set(card, open ? 'open' : 'closed');
      applyFold(card, !open);
    }
  }, true);
}

const monBody = col => col.querySelector('.mon-body');
// the panels without alerts sit under one line ("No alerts · 11 OK"), closed unless the viewer opened it
mon.qopen = (() => { try { return localStorage.getItem('ss-mon-quiet') === '1'; } catch { return false; } })();
function monQuiet() { if (mon.el.alerts) mon.el.alerts.classList.toggle('mon-qclosed', !mon.qopen); if (mon.el.qsub) mon.el.qsub.setAttribute('aria-expanded', String(mon.qopen)); }
const monCanvas = id => document.getElementById(id);
const monCards = () => {   // every panel that goes into the alert columns
  const pool = [...document.querySelectorAll('#slotCards > .card, #monAlerts .mon-body > .card')];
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
  // column 2: Signal path, Captions, Service; last column: Events
  const sig = monBody(mon.el.sig);
  [document.querySelector('.card[data-sec="Signal path"]'), document.querySelector('.caption-card'), document.querySelector('.card[data-sec="Service"]')]
    .forEach(c => { if (c && c.parentElement !== sig) sig.appendChild(c); });
  const ev = document.querySelector('.card[data-sec="Events"]'); if (ev && ev.parentElement !== monBody(mon.el.events)) monBody(mon.el.events).appendChild(ev);
  monEvBar();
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
  document.querySelectorAll('#monAlerts .mon-body > .card').forEach(c => { c.querySelector('.mon-rank')?.remove(); cards.appendChild(c); });
  (mon.classic || []).forEach(c => { if (c.parentElement === cards) cards.appendChild(c); });
  mon.since.clear(); mon.clearT.clear(); mon.user.clear();
}

/** Fold state in this layout: fixed columns open; every panel in the Alerts column folded unless the viewer opened it. */
function monRefold() {
  if (!mon.on) return;
  document.querySelectorAll('#monMedia > .card, #monSignal .mon-body > .card, #monEvents .mon-body > .card').forEach(c => { if (c.classList.contains('collapsed')) applyFold(c, false); });
  document.querySelectorAll('#monAlerts .mon-body > .card').forEach(c => {
    const u = mon.user.get(c), want = u ? u === 'closed' : true;
    if (c.classList.contains('collapsed') !== want) applyFold(c, want);
  });
}

/** Once a second: alert panels to the top of the Alerts column, most critical first (red before amber, then how critical
 *  the panel is, then how many rows are red / amber, then newest); the rest below, folded. Moves are animated. */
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
    const lv = s => s.bad ? 2 : s.warn ? 1 : 0;
    return (lv(y) - lv(x)) || (monCrit(a) - monCrit(b))
      || (y.bad - x.bad) || (y.warn - x.warn) || (mon.since.get(b) - mon.since.get(a));
  });
  const order = typeof arrange !== 'undefined' && arrange.order.length ? new Map(arrange.order.map((k, i) => [k, i])) : null;
  const base = c => order && order.has(foldKey(c)) ? order.get(foldKey(c)) : 1000 + (mon.base.get(c) ?? (mon.base.set(c, mon.base.size), mon.base.size));
  const quiet = cards.filter(c => !mon.since.has(c)).sort((a, b) => base(a) - base(b));
  const aBody = monBody(mon.el.alerts);
  const want = [...(alerting.length ? [mon.el.asub, ...alerting] : []), mon.el.qsub, ...quiet];
  const same = (box, list) => box.children.length === list.length && list.every((c, i) => box.children[i] === c);
  if (force || !same(aBody, want)) {
    const anim = !force && !monReduce(), first = new Map();
    if (anim) for (const el of aBody.children) if (el.offsetParent) first.set(el, el.getBoundingClientRect().top);
    want.forEach(c => aBody.appendChild(c));
    monRefold();
    if (anim) for (const el of want) {   // slide every row from where it was to where it is now; new alerts slide in
      if (!el.offsetParent) continue;
      const was = first.get(el), top = el.getBoundingClientRect().top;
      if (mon.since.has(el) && !mon.seen.has(el)) el.animate([{ opacity: 0, transform: 'translateX(24px) scale(.97)' }, { opacity: 1, transform: 'none' }],
        { duration: 420, easing: 'cubic-bezier(.2,.8,.2,1)' });
      else if (was != null && Math.abs(was - top) > 1) el.animate([{ transform: `translateY(${was - top}px)` }, { transform: 'none' }],
        { duration: 380, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
  }
  // a panel that has just raised an alert glows for a few seconds
  for (const c of alerting) if (!mon.seen.has(c)) { mon.seen.add(c); c.classList.remove('mon-new'); void c.offsetWidth; c.classList.add('mon-new'); setTimeout(() => c.classList.remove('mon-new'), 4000); }
  for (const c of [...mon.seen]) if (!mon.since.has(c)) mon.seen.delete(c);
  // rank badges and column counts
  alerting.forEach((c, i) => {
    const h = c.querySelector(':scope > h3'); if (!h) return;
    let r = h.querySelector('.mon-rank');
    if (!r) { r = document.createElement('span'); h.insertBefore(r, h.firstChild); }
    const cls = 'mon-rank ' + (sev.get(c).bad ? 'bad' : sev.get(c).warn ? 'warn' : 'clear'), txt = String(i + 1);
    if (r.className !== cls) r.className = cls;
    if (r.textContent !== txt) { r.textContent = txt; if (!monReduce()) r.animate([{ transform: 'scale(1.5)' }, { transform: 'none' }], { duration: 300, easing: 'ease-out' }); }
  });
  quiet.forEach(c => c.querySelector(':scope > h3 > .mon-rank')?.remove());
  const n = (col, text, cls) => { const el = col.querySelector('.mon-n'); if (el.textContent !== text) el.textContent = text; if (el.className !== 'mon-n ' + cls) el.className = 'mon-n ' + cls; };
  const issues = alerting.reduce((t, c) => t + sev.get(c).bad + sev.get(c).warn, 0);
  n(mon.el.alerts, alerting.length ? `${alerting.length} panel${alerting.length > 1 ? 's' : ''} · ${issues}` : 'none', alerting.length ? (alerting.some(c => sev.get(c).bad) ? 'bad' : 'warn') : 'good');
  const qt = `No alerts · ${quiet.filter(c => !c.hidden).length} OK`; if (mon.el.qsub.textContent !== qt) mon.el.qsub.textContent = qt;
  const sigSev = [...monBody(mon.el.sig).children].reduce((t, c) => { const s = monSev(c); return { bad: t.bad + s.bad, warn: t.warn + s.warn }; }, { bad: 0, warn: 0 });
  const sigN = sigSev.bad + sigSev.warn;
  n(mon.el.sig, sigN ? `${sigN} issue${sigN > 1 ? 's' : ''}` : 'OK', sigSev.bad ? 'bad' : sigN ? 'warn' : 'good');
}
mon.base = new Map(); mon.seen = new Set();

// ---------------------------------------------------------------- Events column extras (Monitoring layout only)
// a 30-minute activity strip (one bar per minute, coloured by the worst event in it), filter chips with counts, and
// "x min ago" next to each event's time
const EVF = [['all', 'All'], ['bad', 'Alerts'], ['warn', 'Warnings'], ['clip', 'Clips']];
mon.evf = 'all';
function monEvBar() {
  const card = document.querySelector('.card[data-sec="Events"]'), list = document.getElementById('evList');
  if (!card || !list || document.getElementById('monEvBar')) return;
  const bar = document.createElement('div'); bar.id = 'monEvBar'; bar.className = 'mon-evbar';
  bar.innerHTML = `<div class="mon-evact" title="Events in the last 30 minutes, one bar per minute"><div class="mon-evbars">${'<i></i>'.repeat(30)}</div><div class="mon-evaxis"><span>30 min</span><span>now</span></div></div>
    <div class="mon-evf" role="tablist">${EVF.map(([k, t]) => `<button type="button" data-f="${k}" class="${k === mon.evf ? 'on' : ''}">${t}<b>0</b></button>`).join('')}</div>`;
  list.before(bar);
  bar.querySelector('.mon-evf').onclick = e => {
    const b = e.target.closest('button[data-f]'); if (!b) return;
    mon.evf = b.dataset.f; bar.querySelectorAll('.mon-evf button').forEach(x => x.classList.toggle('on', x === b));
    list.dataset.filter = mon.evf;
  };
  list.dataset.filter = mon.evf;
  monEvTick();
}
const agoText = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 10 ? 'now' : s < 60 ? `${s} s ago` : s < 3600 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ${Math.floor(s % 3600 / 60)} min ago`; };
function monEvTick() {
  if (!mon.on || typeof pro === 'undefined') return;
  const now = Date.now(), evs = pro.events.slice(-100);
  document.querySelectorAll('#monEvents .evlist time[data-t]').forEach(t => {
    const a = t.nextElementSibling, txt = agoText(now - +t.dataset.t);
    if (a && a.textContent !== txt) a.textContent = txt;
  });
  const bar = document.getElementById('monEvBar'); if (!bar) return;
  const n = { all: evs.length, bad: 0, warn: 0, clip: 0 };
  evs.forEach(e => { if (e.sev === 'bad') n.bad++; else if (e.sev === 'warn') n.warn++; if (e.clip || /\.ts$/i.test(e.file || '')) n.clip++; });
  bar.querySelectorAll('.mon-evf button').forEach(b => { const v = String(n[b.dataset.f]); const el = b.querySelector('b'); if (el.textContent !== v) el.textContent = v; });
  const mins = Array.from({ length: 30 }, () => ({ c: 0, s: '' })), rank = { bad: 3, warn: 2, good: 1, info: 1 };
  pro.events.forEach(e => { const m = Math.floor((now - e.t) / 60000); if (m < 0 || m >= 30) return; const x = mins[29 - m]; x.c++; if ((rank[e.sev] || 0) > (rank[x.s] || 0)) x.s = e.sev; });
  const max = Math.max(3, ...mins.map(x => x.c));
  [...bar.querySelectorAll('.mon-evbars > i')].forEach((el, i) => {
    const x = mins[i], h = x.c ? Math.max(18, Math.round(100 * x.c / max)) + '%' : '';
    if (el.style.height !== h) el.style.height = h;
    const cls = x.c ? x.s || 'info' : ''; if (el.className !== cls) el.className = cls;
    el.title = x.c ? `${x.c} event${x.c > 1 ? 's' : ''}, ${29 - i} min ago` : '';
  });
}
setInterval(monEvTick, 5000);
setInterval(() => monTick(false), 1000);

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
