'use strict';
// Clock in the top bar, synced to atomic time: the app asks internet time servers (NIST's first) how far this computer's
// clock is off, and the clock shows local time corrected by that. Re-syncs every 30 minutes; click it to sync now.
// Options › Appearance: show / hide, 24-hour. Desktop apps only (phones show the system clock anyway).
(function () {
  if (window.SS_MOBILE || !host) return;
  const KEY = 'ss-clock';
  const cfg = { show: true, h24: null };
  try { Object.assign(cfg, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch { }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch { } };
  const clk = { offset: 0, synced: false, at: 0, server: '', delay: 0, err: '', busy: false, warned: false, retry: 0 };

  const el = document.createElement('button');
  el.id = 'clock'; el.type = 'button'; el.className = 'clock';
  el.innerHTML = '<span class="clock-dot"></span><span class="clock-t">--:--:--</span>';
  document.querySelector('.brand').after(el);
  const t = el.querySelector('.clock-t');
  let fmt;
  const makeFmt = () => { fmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit', ...(cfg.h24 == null ? {} : { hour12: !cfg.h24 }) }); };
  makeFmt();

  // tick on the (corrected) second
  function tick() {
    const now = Date.now() + clk.offset;
    if (cfg.show) setText(t, fmt.format(now));
    setTimeout(tick, 1000 - (now % 1000) + 2);
  }
  tick();

  const span = ms => { const a = Math.abs(ms); return a < 1000 ? (a / 1000).toFixed(2) + ' s' : a < 60000 ? (a / 1000).toFixed(1) + ' s' : (a / 60000).toFixed(1) + ' min'; };
  const hm = d => new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  function render() {
    el.classList.toggle('ok', clk.synced);
    el.classList.toggle('bad', !clk.synced && !!clk.err);
    el.classList.toggle('syncing', clk.busy);
    el.hidden = !cfg.show;
    el.title = clk.synced
      ? `Atomic time from ${clk.server}${clk.server === 'time.nist.gov' ? ' (NIST)' : ''}\n` +
        `This computer's clock is ${span(clk.offset)} ${clk.offset > 0 ? 'slow' : 'fast'}${Math.abs(clk.offset) < 50 ? ' (fine)' : ''}\n` +
        `Synced at ${hm(clk.at)} · network round trip ${Math.round(clk.delay)} ms\nClick to sync again`
      : clk.err ? `Showing this computer's clock: the time servers couldn't be reached (${clk.err}).\nClick to try again`
      : 'Syncing with atomic time…';
  }
  function sync() {
    if (clk.busy) return;
    clk.busy = true; render();
    send({ type: 'timeSync' });
    clearTimeout(clk.guard);
    clk.guard = setTimeout(() => { if (!clk.busy) return; clk.busy = false; if (!clk.synced) { clk.err = 'no answer from the app'; clk.retry = setTimeout(sync, 120000); } render(); }, 30000);
  }
  host.addEventListener('message', e => {
    const m = e.data;
    if (!m || m.type !== 'timeSync') return;
    clk.busy = false; clearTimeout(clk.guard);
    if (m.ok) {
      Object.assign(clk, { offset: m.offsetMs, delay: m.delayMs, server: m.server, synced: true, at: Date.now(), err: '' });
      if (Math.abs(m.offsetMs) >= 2000 && !clk.warned) { clk.warned = true; log(`This computer's clock is ${span(m.offsetMs)} ${m.offsetMs > 0 ? 'behind' : 'ahead of'} atomic time; the StreamScope clock shows the corrected time`, 'warn'); }
      clearTimeout(clk.retry);
    } else {
      clk.err = m.error || 'no answer';
      if (!clk.synced) { clearTimeout(clk.retry); clk.retry = setTimeout(sync, 120000); }   // try again in 2 minutes
    }
    render();
  });
  el.onclick = sync;
  render();
  setTimeout(sync, 1500);
  setInterval(sync, 30 * 60 * 1000);

  // Options › Appearance
  const app = document.querySelector('#pane-options .card:not(#updCard)');
  if (app) {
    const box = document.createElement('div');
    box.innerHTML = `<div class="subhead">Clock</div>
      <label class="opt"><span>Show the clock (synced to atomic time)</span><input type="checkbox" id="clkShow"></label>
      <label class="opt"><span>24-hour clock</span><input type="checkbox" id="clkH24"></label>`;
    const tools = app.querySelector('.fold-tools');
    tools ? app.insertBefore(box, tools) : app.appendChild(box);
    const s = $('#clkShow'), h = $('#clkH24');
    s.checked = cfg.show;
    h.checked = cfg.h24 == null ? !/AM|PM/i.test(new Date(2000, 0, 1, 13).toLocaleTimeString()) : cfg.h24;
    s.onchange = () => { cfg.show = s.checked; save(); render(); if (cfg.show) setText(t, fmt.format(Date.now() + clk.offset)); };
    h.onchange = () => { cfg.h24 = h.checked; save(); makeFmt(); setText(t, fmt.format(Date.now() + clk.offset)); };
  }
})();
