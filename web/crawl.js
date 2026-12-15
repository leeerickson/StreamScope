'use strict';
// Crawl along the bottom of the wall display (second-monitor window and the in-window wall mode). Active alerts first
// (red before amber, then the longest-running), each with how long it has lasted; then the key figures. It scrolls
// continuously (copies side by side, so it loops without a gap); the content is only rebuilt when the alerts or figures
// change, and the timers tick in place. With reduced motion it stands still.
// ssCrawl(root, d): root is a .w-crawl element; d has alerts [{sev, t, cat, since}], playing, health, picq, tiles,
// avail, outages, log, url (the wall display's data).
(function () {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches, roots = new Set();
  const e = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const clock = s => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`; };
  // The crawl as a list of items: k identifies an item, head is its fixed part, v its changing value. Values are
  // updated in place and never get narrower (each keeps the widest width it has had), so changing numbers don't shift
  // the text that follows; only a different set of items (an alert raised or cleared) rebuilds it.
  function model(D) {
    const al = (D.alerts || []).slice().sort((a, b) => (a.sev === 'bad' ? 0 : 1) - (b.sev === 'bad' ? 0 : 1) || (a.since || 0) - (b.since || 0));
    const out = al.map(a => ({ k: 'a:' + (a.id || a.t), cls: 'cr-a' + (a.sev === 'bad' ? '' : ' warn'),
      head: `<i></i><em>${a.sev === 'bad' ? 'ALERT' : 'WARNING'}</em>${a.cat ? e(a.cat) + ' · ' : ''}`, v: a.t, vcls: 'cr-t', since: a.since }));
    if (!al.length) out.push({ k: 'ok', cls: 'cr-ok', head: D.playing ? '✓ All clear · no active alerts' : 'Nothing playing' });
    const v = (k, val, lvl) => out.push({ k: 'v:' + k, cls: '', head: `<b class="cr-k">${e(k)}</b>`, v: val, vcls: 'cr-v ' + (lvl || '') });
    if (D.playing && D.health) {
      v('Stream health', `${D.health.v} ${D.health.label}`.trim(), D.health.score < 50 ? 'bad' : D.health.score < 75 ? 'warn' : '');
      if (D.picq && D.picq.score != null) v('Picture quality', `${D.picq.v} ${D.picq.label}`.trim());
      (D.tiles || []).forEach(t => v(t.l, t.v, t.lvl));
    }
    if (D.avail && D.avail !== '—') v('Availability today', `${D.avail} · ${D.outages} outage${D.outages === 1 ? '' : 's'}`);
    const ev = D.log && D.log.find(l => l.sev !== 'info');
    if (ev) v('Last event', `${ev.t} · ${ev.text}`, ev.sev === 'bad' ? 'bad' : ev.sev === 'warn' ? 'warn' : '');
    if (D.url) v('Watching', D.url);
    return { list: out, red: al.some(a => a.sev === 'bad'), n: al.length };
  }
  const itemHtml = it => `<span class="${it.cls}">${it.head}${it.v != null ? `<b class="${it.vcls}" data-k="${e(it.k)}"></b>` : ''}${it.since ? ` <b class="cr-age" data-k="${e(it.k)}:age" data-s="${it.since}"></b>` : ''}</span>`;
  window.ssCrawl = function (root, D) {
    if (!root || !D) return;
    const lab = root.querySelector('.w-crawl-lab'), win = root.querySelector('.w-crawl-win'), tr = root.querySelector('.w-crawl-track');
    const S = root.__cr || (root.__cr = { x: 0, half: 0, key: '', w: 0, min: new Map() }); roots.add(root);
    const { list, red, n } = model(D), now = Date.now();
    lab.className = 'w-crawl-lab' + (red ? ' bad' : n ? ' warn' : '');
    lab.textContent = n ? `${n} ACTIVE ALERT${n > 1 ? 'S' : ''}` : 'ALL CLEAR';
    const key = list.map(it => it.k + '|' + it.cls + '|' + it.head).join('\n');
    const vals = new Map(); list.forEach(it => { if (it.v != null) vals.set(it.k, [String(it.v), it.vcls]); if (it.since) vals.set(it.k + ':age', [clock((now - it.since) / 1000), 'cr-age']); });
    const fill = () => {
      // values in place; each value's width only grows (measured on the first copy, applied to all copies)
      const first = tr.firstElementChild;
      tr.querySelectorAll('[data-k]').forEach(b => { const [t, c] = vals.get(b.dataset.k) || ['', b.className]; if (b.textContent !== t) b.textContent = t; if (b.className !== c) b.className = c; });
      if (first) first.querySelectorAll('[data-k]').forEach(b => { const k = b.dataset.k, w = Math.ceil(b.getBoundingClientRect().width), m = S.min.get(k) || 0; if (w > m) S.min.set(k, w); });
      tr.querySelectorAll('[data-k]').forEach(b => { const m = S.min.get(b.dataset.k); if (m && b.style.minWidth !== m + 'px') b.style.minWidth = m + 'px'; });
    };
    if (key !== S.key || win.clientWidth !== S.w) {
      // keep whatever is at the left edge where it is: find that item (and which copy it's in) before rebuilding
      let anchor = null;
      const wl = win.getBoundingClientRect().left;
      [...tr.children].some((cp, ci) => [...cp.children].some(sp => { const r = sp.getBoundingClientRect(); if (r.right > wl) { const b = sp.querySelector('[data-k]'); anchor = { ci, k: b ? b.dataset.k : sp.className, dx: r.left - wl }; return true; } return false; }));
      S.key = key; S.w = win.clientWidth;
      const html = list.map(itemHtml).join('');
      tr.innerHTML = `<div class="cr-copy">${html}</div>`; fill();
      const one = tr.firstElementChild.offsetWidth || 1, reps = still ? 1 : Math.max(1, Math.ceil(win.clientWidth / one)) * 2;
      tr.innerHTML = `<div class="cr-copy">${html}</div>`.repeat(reps); fill();
      const cp = anchor && tr.children[anchor.ci], hit = cp && [...cp.children].find(sp => { const b = sp.querySelector('[data-k]'); return (b ? b.dataset.k : sp.className) === anchor.k; });
      if (hit && !still) { S.x = -(hit.offsetLeft + cp.offsetLeft) + anchor.dx; tr.style.transform = `translate3d(${S.x.toFixed(1)}px,0,0)`; }
    } else fill();
    const copy = tr.firstElementChild, one = copy ? copy.offsetWidth : 0, reps = tr.children.length;
    S.half = still || !win.clientWidth || !one ? 0 : one * reps / 2;
    if (S.half) S.x = -((-S.x) % S.half); else { S.x = 0; tr.style.transform = ''; }
  };
  let last = 0;
  function frame(t) {
    const dt = last ? Math.min(100, t - last) : 0; last = t;
    roots.forEach(root => {
      const S = root.__cr; if (!S || !S.half || !root.offsetParent) return;
      S.x -= dt * Math.max(70, innerWidth / 18) / 1000;   // about 18 s to cross the screen
      if (-S.x >= S.half) S.x += S.half;
      root.querySelector('.w-crawl-track').style.transform = `translate3d(${S.x.toFixed(1)}px,0,0)`;
    });
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
