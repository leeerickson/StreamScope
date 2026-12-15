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
const monClock = ms => { const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`; };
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
  mon.pin.forEach(c => c.querySelector(':scope > h3 > .mon-pin')?.remove()); mon.pin.clear();
  document.querySelectorAll('.card > h3 > .mon-age').forEach(a => a.remove());
  if (typeof monPeekHide === 'function') monPeekHide(0);
  mon.since.clear(); mon.clearT.clear(); mon.user.clear();
}

/** Fold state in this layout: fixed columns open; every panel in the Alerts column folded unless the viewer opened it. */
function monRefold() {
  if (!mon.on) return;
  document.querySelectorAll('#monMedia > .card, #monSignal .mon-body > .card, #monEvents .mon-body > .card').forEach(c => { if (c.classList.contains('collapsed')) applyFold(c, false); });
  document.querySelectorAll('#monAlerts .mon-body > .card').forEach(c => {
    const u = mon.user.get(c), want = mon.pin.has(c) ? false : u ? u === 'closed' : true;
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
      else if (mon.clearT.has(c)) mon.since.set(c, now);   // it had cleared and is back: a new alert, so its timer starts again
      mon.clearT.delete(c);
    } else if (mon.since.has(c)) {
      if (!mon.clearT.has(c)) mon.clearT.set(c, now);
      if (now - mon.clearT.get(c) > MON_HOLD && !mon.pin.has(c)) { mon.since.delete(c); mon.clearT.delete(c); mon.user.delete(c); }   // a kept-open panel stays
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
  // how long each alert has been going (resets when an alert clears and comes back); "cleared" while it is held
  alerting.forEach(c => {
    const h = c.querySelector(':scope > h3'); if (!h) return;
    let a = h.querySelector(':scope > .mon-age');
    if (!a) { a = document.createElement('span'); a.className = 'mon-age'; h.appendChild(a); }
    const cleared = !(sev.get(c).bad + sev.get(c).warn), txt = cleared ? 'cleared' : monClock(now - mon.since.get(c));
    if (a.textContent !== txt) a.textContent = txt;
    const cls = 'mon-age' + (cleared ? ' clear' : ''); if (a.className !== cls) a.className = cls;
    a.title = cleared ? 'The alert has cleared' : 'Alert active for ' + txt + ' (since ' + new Date(mon.since.get(c)).toLocaleTimeString('en-GB') + ')';
  });
  quiet.forEach(c => c.querySelector(':scope > h3 > .mon-age')?.remove());
  const n = (col, text, cls) => { const el = col.querySelector('.mon-n'); if (el.textContent !== text) el.textContent = text; if (el.className !== 'mon-n ' + cls) el.className = 'mon-n ' + cls; };
  const issues = alerting.reduce((t, c) => t + sev.get(c).bad + sev.get(c).warn, 0);
  n(mon.el.alerts, alerting.length ? `${alerting.length} panel${alerting.length > 1 ? 's' : ''} · ${issues}` : 'none', alerting.length ? (alerting.some(c => sev.get(c).bad) ? 'bad' : 'warn') : 'good');
  const qt = `No alerts · ${quiet.filter(c => !c.hidden).length} OK`; if (mon.el.qsub.textContent !== qt) mon.el.qsub.textContent = qt;
  const sigSev = [...monBody(mon.el.sig).children].reduce((t, c) => { const s = monSev(c); return { bad: t.bad + s.bad, warn: t.warn + s.warn }; }, { bad: 0, warn: 0 });
  const sigN = sigSev.bad + sigSev.warn;
  n(mon.el.sig, sigN ? `${sigN} issue${sigN > 1 ? 's' : ''}` : 'OK', sigSev.bad ? 'bad' : sigN ? 'warn' : 'good');
}
mon.base = new Map(); mon.seen = new Set(); mon.pin = new Set();

// ---------------------------------------------------------------- hover details for an active alert
// Hovering a folded alert shows its readings in a card beside the column, problems first with the reason, updated
// live. "Keep open" opens the panel in place and keeps it in Active alerts, open, even after the alert clears, so it
// can be watched; the pin in its title (or "Stop watching") lets it go again.
const peek = { el: null, card: null, showT: 0, hideT: 0, live: 0 };
function monPeekEl() {
  if (peek.el) return peek.el;
  const el = document.createElement('div'); el.id = 'monPeek'; el.className = 'mon-peek'; el.hidden = true; el.setAttribute('role', 'tooltip');
  el.addEventListener('mouseenter', () => clearTimeout(peek.hideT));
  el.addEventListener('mouseleave', () => monPeekHide(200));
  el.addEventListener('click', e => {
    const b = e.target.closest('[data-act]'); if (!b || !peek.card) return;
    if (b.dataset.act === 'pin') monPin(peek.card, true); else monPin(peek.card, false);
    monPeekHide(0);
  });
  document.body.appendChild(el);
  return (peek.el = el);
}
function monPin(card, on) {
  if (on) { mon.pin.add(card); mon.user.set(card, 'open'); applyFold(card, false); }
  else { mon.pin.delete(card); mon.user.delete(card); }
  monPinMark(card); monRefold(); monTick(true);
}
function monPinMark(card) {
  const h = card.querySelector(':scope > h3'); if (!h) return;
  let b = h.querySelector(':scope > .mon-pin');
  if (mon.pin.has(card) && !b) {
    b = document.createElement('button'); b.type = 'button'; b.className = 'mon-pin'; b.title = 'Watching: stays open until you click here';
    b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 3h6l-1 6 4 4H6l4-4z"/></svg>';
    b.onclick = e => { e.stopPropagation(); monPin(card, false); };
    const r = h.querySelector('.mon-rank'); (r ? r.nextSibling : h.firstChild) ? h.insertBefore(b, r ? r.nextSibling : h.firstChild) : h.appendChild(b);
  } else if (!mon.pin.has(card) && b) b.remove();
}
function monPeekFill() {
  const c = peek.card, el = peek.el; if (!c || !el) return;
  const title = c.dataset.sec || (c.querySelector(':scope > h3')?.childNodes[0]?.textContent || '').trim();
  const rows = [...c.querySelectorAll('dl.rows > dt')].map(dt => {
    const dd = dt.nextElementSibling; if (!dd || dd.tagName !== 'DD' || dd.closest('[hidden]')) return null;
    const v = (dd.lastElementChild || dd).textContent.trim(), why = dd.title && dd.title !== v ? dd.title : (dt.title || '');
    return { k: dt.textContent.trim(), v, lvl: dd.classList.contains('bad') ? 'bad' : dd.classList.contains('warn') ? 'warn' : '', why, na: dd.classList.contains('na') };
  }).filter(Boolean);
  const bad = rows.filter(r => r.lvl), ok = rows.filter(r => !r.lvl && !r.na);
  const since = mon.since.get(c), dur = since ? agoText(Date.now() - since).replace(' ago', '') : '';
  const sevCls = bad.some(r => r.lvl === 'bad') ? 'bad' : bad.length ? 'warn' : 'clear';
  const pinned = mon.pin.has(c);
  const html = `<div class="mp-h ${sevCls}"><span class="mp-t">${esc(title)}</span><span class="mp-d">${bad.length ? `${bad.length} issue${bad.length > 1 ? 's' : ''}` : 'cleared'}${dur && dur !== 'now' ? ' · ' + esc(dur) : ''}</span></div>
    <div class="mp-c1">${bad.length ? `<ul class="mp-bad">${bad.map(r => `<li class="${r.lvl}"><div class="mp-row"><span>${esc(r.k)}</span><b>${esc(r.v)}</b></div>${r.why && r.why !== r.v ? `<div class="mp-why">${esc(r.why)}</div>` : ''}</li>`).join('')}</ul>` : '<div class="mp-none">Nothing amber or red now.</div>'}</div>
    ${ok.length ? `<div class="mp-c2"><div class="mp-sub">Other readings</div><dl class="mp-ok">${ok.slice(0, 12).map(r => `<dt>${esc(r.k)}</dt><dd>${esc(r.v)}</dd>`).join('')}</dl></div>` : '<div class="mp-c2"></div>'}
    <div class="mp-act">${pinned ? '<button type="button" data-act="unpin" class="btn ghost small">Stop watching</button>' : '<button type="button" data-act="pin" class="btn primary small">Keep open</button><span class="mp-hint">stays open here after the alert clears</span>'}</div>`;
  if (el.innerHTML !== html) el.innerHTML = html;
}
// Over the chart strip at the top of the Monitoring view when it's on screen (the card takes the strip's exact area,
// laid out in columns); otherwise beside the Alerts column.
function monPeekArea() {
  const ch = document.getElementById('slotCharts'); if (!ch || !ch.offsetParent) return null;
  const r = ch.getBoundingClientRect(), top = Math.max(r.top, 0), bottom = Math.min(r.bottom, innerHeight);   // the part on screen
  return r.width >= 480 && bottom - top >= 90 ? { left: r.left, top, width: r.width, height: bottom - top } : null;
}
function monPeekPlace() {
  const c = peek.card, el = peek.el; if (!c || !el) return;
  const a = monPeekArea();
  el.classList.toggle('wide', !!a);
  if (a) {
    Object.assign(el.style, { left: Math.round(a.left) + 'px', top: Math.round(a.top) + 'px', width: Math.round(a.width) + 'px', height: Math.round(a.height) + 'px', maxHeight: 'none' });
    return;
  }
  Object.assign(el.style, { width: '', height: '', maxHeight: '' });
  const r = c.getBoundingClientRect(), col = mon.el.alerts.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight, gap = 10;
  let x = col.left - w - gap; if (x < 8) x = Math.min(col.right + gap, innerWidth - w - 8);
  const y = Math.max(8, Math.min(r.top - 6, innerHeight - h - 8));
  el.style.left = Math.round(x) + 'px'; el.style.top = Math.round(y) + 'px';
}
function monPeekShow(card) {
  clearTimeout(peek.hideT); clearTimeout(peek.showT);
  peek.showT = setTimeout(() => {
    const el = monPeekEl(); peek.card = card; el.hidden = false; monPeekFill(); monPeekPlace();
    el.classList.remove('in'); void el.offsetWidth; el.classList.add('in');
    clearInterval(peek.live); peek.live = setInterval(() => { if (!peek.card || !peek.card.isConnected || !mon.on) return monPeekHide(0); monPeekFill(); monPeekPlace(); }, 1000);
  }, peek.el && !peek.el.hidden ? 60 : 250);
}
function monPeekHide(ms) {
  clearTimeout(peek.showT); clearTimeout(peek.hideT);
  peek.hideT = setTimeout(() => { if (peek.el) peek.el.hidden = true; peek.card = null; clearInterval(peek.live); }, ms);
}
document.addEventListener('mouseover', e => {
  if (!mon.on) return;
  const card = e.target.closest && e.target.closest('#monAlerts .mon-body > .card');
  if (card && mon.since.has(card) && card.classList.contains('collapsed')) { if (peek.card !== card || peek.el.hidden) monPeekShow(card); else clearTimeout(peek.hideT); }
});
document.addEventListener('mouseout', e => {
  if (!peek.card && !peek.showT) return;
  const card = e.target.closest && e.target.closest('#monAlerts .mon-body > .card');
  if (card && !(e.relatedTarget && (card.contains(e.relatedTarget) || (peek.el && peek.el.contains(e.relatedTarget))))) monPeekHide(peek.el && peek.el.classList.contains('wide') ? 900 : 200);
});
document.addEventListener('mousedown', e => { if (peek.card && peek.el && !peek.el.contains(e.target)) monPeekHide(0); }, true);

// ---------------------------------------------------------------- Events column, "Incidents" (Monitoring layout only)
// From the top: what is going wrong right now (ongoing alerts, with how long), a 30-minute activity strip (one bar per
// minute, coloured by the worst event in it), filter chips with counts, then the events as incident cards: repeats of
// the same message (numbers ignored) within 10 minutes become one card with a count, a tick for each time it happened
// and a filmstrip of its pictures; clips have a play button and open on click. The Video view keeps the plain list.
const EVF = [['all', 'All'], ['bad', 'Alerts'], ['warn', 'Warnings'], ['clip', 'Clips']];
mon.evf = 'all';
function monEvBar() {
  const card = document.querySelector('.card[data-sec="Events"]'), list = document.getElementById('evList');
  if (!card || !list || document.getElementById('monEvBar')) return;
  const bar = document.createElement('div'); bar.id = 'monEvBar'; bar.className = 'mon-evbar';
  bar.innerHTML = `<div class="mon-evact" title="Events in the last 30 minutes, one bar per minute"><div class="mon-evbars">${'<i></i>'.repeat(30)}</div><div class="mon-evaxis"><span>30 min</span><span>now</span></div></div>
    <div class="mon-evf" role="tablist">${EVF.map(([k, t]) => `<button type="button" data-f="${k}" class="${k === mon.evf ? 'on' : ''}">${t}<b>0</b></button>`).join('')}</div>`;
  list.before(bar);
  const now = document.createElement('div'); now.id = 'monNow'; now.className = 'mon-now'; bar.before(now);
  const inc = document.createElement('div'); inc.id = 'monEvList'; inc.className = 'mon-inc'; bar.after(inc);
  inc.addEventListener('click', e => { const b = e.target.closest('[data-path]'); if (b) send({ type: 'openPath', path: b.dataset.path }); });
  bar.querySelector('.mon-evf').onclick = e => {
    const b = e.target.closest('button[data-f]'); if (!b) return;
    mon.evf = b.dataset.f; bar.querySelectorAll('.mon-evf button').forEach(x => x.classList.toggle('on', x === b));
    list.dataset.filter = mon.evf; monEvList();
  };
  list.dataset.filter = mon.evf;
  monEvTick();
}
const agoText = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 10 ? 'now' : s < 60 ? `${s} s ago` : s < 3600 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ${Math.floor(s % 3600 / 60)} min ago`; };
const evClip = e => e.clip || (/\.ts$/i.test(e.file || '') ? e.file : null);
const evKey = e => e.sev + '|' + (e.rule || '') + '|' + String(e.text).replace(/[−-]?\d+([.,]\d+)?/g, '#');
function evGroups(evs) {   // newest first; a repeat within 10 minutes of the group's latest joins it
  const out = [], open = new Map();
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i], k = evKey(e), g = open.get(k);
    if (g && g.items[g.items.length - 1].t - e.t <= 600000) g.items.push(e);
    else { const ng = { key: k, items: [e] }; out.push(ng); open.set(k, ng); }
  }
  return out;
}
const spanText = ms => { const s = Math.round(ms / 1000); return s < 60 ? `${Math.max(1, s)} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round(s % 3600 / 60)} min`; };
function monEvList() {
  const box = document.getElementById('monEvList'); if (!box || typeof pro === 'undefined') return;
  const f = mon.evf, gs = evGroups(pro.events.slice(-100)).filter(g => {
    const e = g.items[0]; return f === 'all' || (f === 'clip' ? g.items.some(evClip) : e.sev === f);
  });
  const html = gs.length ? gs.map(g => {
    const e = g.items[0], n = g.items.length, last = g.items[n - 1], clip = g.items.find(evClip), isClipEv = !!evClip(e) && e.sev === 'info';
    const span = e.t - last.t, frames = g.items.filter(x => x.thumb || evClip(x)).slice(0, 4);
    const ticks = n > 1 ? `<div class="ia-ticks" title="When it happened">${g.items.slice(0, 40).map(x => `<i style="left:${span ? (100 * (x.t - last.t) / span).toFixed(1) : 100}%"></i>`).join('')}</div>` : '';
    return `<div class="ia-card ${e.sev}${clip ? ' has-clip' : ''}" data-k="${esc(g.key)}">
      <div class="ia-ic">${EV_ICON[isClipEv ? 'clip' : e.sev] || EV_ICON.info}</div>
      <div class="ia-main">
        <div class="ia-meta"><span class="ia-cat">${esc(evCategory(e, isClipEv))}</span>${n > 1 ? `<span class="ia-x">×${n}</span>` : ''}<time class="ia-t" title="${esc(e.t.toLocaleString())}">${e.t.toLocaleTimeString('en-GB')}</time></div>
        <div class="ia-text">${esc(e.text)}</div>
        ${ticks}<div class="ia-span">${n > 1 ? `${n}× in ${spanText(span)} · last ` : ''}<span class="ia-ago" data-t="${+e.t}"></span></div>
        ${frames.length ? `<div class="ia-film">${frames.map(x => { const c = evClip(x); return `<${c ? 'button type="button"' : 'div'} class="ia-fr${c ? ' clip' : ''}"${c ? ` data-path="${esc(c)}" title="Open the clip (30 s before + 10 s after)"` : ` title="${esc(x.t.toLocaleTimeString('en-GB'))}"`}>${x.thumb ? `<img src="${x.thumb}" alt="">` : '<span class="ia-blank"></span>'}${c ? '<span class="ia-play"></span>' : ''}</${c ? 'button' : 'div'}>`; }).join('')}</div>` : ''}
        ${e.file && !evClip(e) ? `<button type="button" class="btn ghost small ia-open" data-path="${esc(e.file)}">Open</button>` : ''}
      </div></div>`;
  }).join('') : `<div class="ia-empty">${f === 'all' ? 'No events yet. Alerts, format changes and clips appear here.' : 'Nothing here yet.'}</div>`;
  if (box.innerHTML !== html) {
    const top = gs[0] ? gs[0].key + '#' + gs[0].items.length : '';
    box.innerHTML = html;
    if (top && mon.evTop && top !== mon.evTop && !monReduce()) box.firstElementChild?.classList.add('ia-new');
    mon.evTop = top;
  }
  monEvAgo();
}
function monEvAgo() {
  const now = Date.now();
  document.querySelectorAll('#monEvList .ia-ago[data-t]').forEach(a => { const t = agoText(now - +a.dataset.t); if (a.textContent !== t) a.textContent = t; });
  const box = document.getElementById('monNow'); if (!box || typeof RULES === 'undefined') return;
  const on = RULES.filter(r => pro.active[r.id] && pro.active[r.id].on).sort((a, b) => (b.sev === 'bad') - (a.sev === 'bad') || pro.active[a.id].since - pro.active[b.id].since);
  const row = r => { let t = ''; try { t = r.text().split(' (')[0]; } catch { } return `<div class="ia-now ${r.sev}"><span class="ia-live"></span><b>${esc(t)}</b><span>ongoing · ${spanText(now - pro.active[r.id].since)}</span></div>`; };
  const html = on.slice(0, 2).map(row).join('') + (on.length > 2 ? `<div class="ia-more">+${on.length - 2} more ongoing</div>` : '');
  if (box.innerHTML !== html) box.innerHTML = html;
}
function monEvTick() {
  if (!mon.on || typeof pro === 'undefined') return;
  const now = Date.now(), evs = pro.events.slice(-100);
  monEvList();
  const bar = document.getElementById('monEvBar'); if (!bar) return;
  const n = { all: evs.length, bad: 0, warn: 0, clip: 0 };
  evs.forEach(e => { if (e.sev === 'bad') n.bad++; else if (e.sev === 'warn') n.warn++; if (e.clip || /\.ts$/i.test(e.file || '')) n.clip++; });
  bar.querySelectorAll('.mon-evf button').forEach(b => { const v = String(n[b.dataset.f]); const el = b.querySelector('b'); if (el.textContent !== v) el.textContent = v; });
  const mins = Array.from({ length: 30 }, () => ({ c: 0, s: '' })), rank = { bad: 3, warn: 2, good: 1, info: 1 };
  pro.events.forEach(e => { const m = Math.floor((now - e.t) / 60000); if (m < 0 || m >= 30) return; const x = mins[29 - m]; x.c++; if ((rank[e.sev] || 0) > (rank[x.s] || 0)) x.s = e.sev; });
  const max = Math.max(3, ...mins.map(x => x.c));
  [...bar.querySelectorAll('.mon-evbars > i')].forEach((el, i) => {
    // scaled rather than resized, so the change animates without a layout pass
    const x = mins[i], h = x.c ? `scaleY(${Math.max(18, Math.round(100 * x.c / max)) / 100})` : '';
    if (el.style.transform !== h) el.style.transform = h;
    const cls = x.c ? x.s || 'info' : ''; if (el.className !== cls) el.className = cls;
    el.title = x.c ? `${x.c} event${x.c > 1 ? 's' : ''}, ${29 - i} min ago` : '';
  });
}
setInterval(monEvTick, 5000);
setInterval(() => { if (mon.on) monEvAgo(); }, 1000);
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
