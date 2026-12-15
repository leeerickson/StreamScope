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
  function items(D) {
    const al = (D.alerts || []).slice().sort((a, b) => (a.sev === 'bad' ? 0 : 1) - (b.sev === 'bad' ? 0 : 1) || (a.since || 0) - (b.since || 0));
    const out = al.map(a => `<span class="cr-a ${a.sev === 'bad' ? '' : 'warn'}"><i></i><em>${a.sev === 'bad' ? 'ALERT' : 'WARNING'}</em>${a.cat ? e(a.cat) + ' · ' : ''}${e(a.t)}${a.since ? ` <b class="cr-age" data-s="${a.since}"></b>` : ''}</span>`);
    if (!al.length) out.push(`<span class="cr-ok">${D.playing ? '✓ All clear · no active alerts' : 'Nothing playing'}</span>`);
    const v = (k, val, lvl) => `<span><b class="cr-k">${e(k)}</b><b class="cr-v ${lvl || ''}">${e(val)}</b></span>`;
    if (D.playing && D.health) {
      out.push(v('Stream health', `${D.health.v} ${D.health.label}`.trim(), D.health.score < 50 ? 'bad' : D.health.score < 75 ? 'warn' : ''));
      if (D.picq && D.picq.score != null) out.push(v('Picture quality', `${D.picq.v} ${D.picq.label}`.trim()));
      (D.tiles || []).forEach(t => out.push(v(t.l, t.v, t.lvl)));
    }
    if (D.avail && D.avail !== '—') out.push(v('Availability today', `${D.avail} · ${D.outages} outage${D.outages === 1 ? '' : 's'}`));
    const ev = D.log && D.log.find(l => l.sev !== 'info');
    if (ev) out.push(v('Last event ' + ev.t, ev.text, ev.sev === 'bad' ? 'bad' : ev.sev === 'warn' ? 'warn' : ''));
    if (D.url) out.push(v('Watching', D.url));
    return { html: out.join(''), red: al.some(a => a.sev === 'bad'), n: al.length };
  }
  window.ssCrawl = function (root, D) {
    if (!root || !D) return;
    const lab = root.querySelector('.w-crawl-lab'), win = root.querySelector('.w-crawl-win'), tr = root.querySelector('.w-crawl-track');
    const S = root.__cr || (root.__cr = { x: 0, half: 0, key: '', w: 0 }); roots.add(root);
    const { html, red, n } = items(D);
    lab.className = 'w-crawl-lab' + (red ? ' bad' : n ? ' warn' : '');
    lab.textContent = n ? `${n} ACTIVE ALERT${n > 1 ? 'S' : ''}` : 'ALL CLEAR';
    if (html !== S.key || win.clientWidth !== S.w) {
      S.key = html; S.w = win.clientWidth;
      tr.innerHTML = `<div style="display:flex">${html}</div>`;
      const one = tr.firstElementChild.offsetWidth || 1, reps = Math.max(1, Math.ceil(win.clientWidth / one)), unit = html.repeat(reps);
      tr.innerHTML = still ? html : unit + unit;
      S.half = still || !win.clientWidth ? 0 : one * reps;
      if (S.half) S.x = -((-S.x) % S.half); else { S.x = 0; tr.style.transform = ''; }
    }
    const now = Date.now();
    tr.querySelectorAll('.cr-age').forEach(b => { b.textContent = clock((now - +b.dataset.s) / 1000); });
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
