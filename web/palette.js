// Command palette (Ctrl+K, or the search button in the top bar): type to find any action, view, setting or theme and
// run it with Enter. Commands work by pressing the same buttons and menus the page already has, so they behave exactly
// like clicking them.
(function () {
  const $id = id => document.getElementById(id);
  const click = id => () => { const b = $id(id); if (b) b.click(); };
  const visible = id => { const b = $id(id); return !!b && !b.hidden && b.offsetParent !== null; };
  const tab = name => () => {
    if (!document.body.classList.contains('dash')) { const t = document.querySelector(`.tab[data-tab="${name}"]`); if (t) t.click(); return; }
    const b = $id(name === 'log' ? 'btnLog' : 'btnOptions'); if (b) b.click();
  };
  const setSel = (id, v) => { const s = $id(id); if (!s) return; s.value = v; s.dispatchEvent(new Event('change', { bubbles: true })); };

  function commands() {
    const dash = document.body.classList.contains('dash'), playing = typeof st !== 'undefined' && st.mode && !st.userStopped;
    const C = [
      ['Actions', 'play', 'Play', 'Play the address in the URL box', 'Enter', click('btnPlay'), true],
      ['Actions', 'square', 'Stop', 'Stop the stream', '', click('btnStop'), playing],
      ['Actions', 'search', 'Edit the stream URL', 'Jump to the address box', 'Ctrl L', () => { const u = $id('url'); u.focus(); u.select(); }, true],
      ['Actions', 'folder-open', 'Open a local file…', 'Play a video file from this computer', '', click('btnOpen'), visible('btnOpen')],
      ['Actions', 'pause', 'Pause / resume', 'Freeze or continue the picture', 'Space', click('btnPause'), playing],
      ['Actions', 'volume-x', 'Mute / unmute', 'Toggle the sound', '', click('btnMute'), true],
      ['Actions', 'camera', 'Take a snapshot', 'Save the current frame as a PNG', 'Ctrl S', click('btnSnap'), true],
      ['Actions', 'copy', 'Copy screen', 'Copy the window below the URL bar to the clipboard as a picture', '', click('btnShot'), !document.documentElement.classList.contains('mobile')],
      ['Actions', 'video', 'Start / stop recording', 'Save the incoming stream to disk', '', click('btnRecVid'), !!$id('btnRecVid')],
      ['Actions', 'file-spreadsheet', 'Record stats to CSV', 'One row of figures per second', '', click('btnRec'), true],
      ['Actions', 'file-text', 'Session report', 'Save an HTML report of this session and open it', '', click('btnCopy'), true],
      ['Actions', 'activity', 'Show captions on the video', 'Turn closed captions on or off', '', click('btnCC'), true],
      ['Views', dash ? 'video' : 'gauge', dash ? 'Switch to Video view' : 'Switch to Data view', dash ? 'Big picture, figures alongside' : 'Every figure and graph on one screen', '', click('btnLayout'), true],
      ['Views', 'monitor-up', 'Wall display', 'Big figures and graphs, on a second monitor if you have one', 'W', click('btnWall'), !!$id('btnWall')],
      ['Views', 'layout-grid', 'Multiview', 'Watch up to 9 streams side by side', '', click('btnMulti'), !!$id('btnMulti')],
      ['Views', 'maximize', 'Full screen', 'Fill the screen with the video', 'F11', click('btnFs'), true],
      ['Views', 'expand', 'Kiosk mode', 'Hide the controls until the mouse moves', 'F10', click('btnKiosk'), !!$id('btnKiosk')],
      ['Views', 'scroll-text', 'Event log', 'Everything that happened, with times', '', tab('log'), true],
      ['Views', 'sliders-horizontal', 'Options', 'Playback, audio, engines and appearance', '', tab('options'), true],
      ['Views', 'info', 'Help: the StreamScope guide', 'How to use it and what every number means', 'F1', () => window.openHelp && window.openHelp(), !!window.openHelp],
      ['Settings', 'palette', 'Browse themes…', 'See every theme before you switch', '', () => window.openThemePicker && window.openThemePicker(), !!window.openThemePicker],
      ['Settings', 'rows-3', 'Density: comfortable', 'More space around figures and panels', '', () => window.setDensity && window.setDensity(false), !!window.setDensity],
      ['Settings', 'rows-2', 'Density: compact', 'More figures on screen', '', () => window.setDensity && window.setDensity(true), !!window.setDensity],
      ['Settings', 'info', 'Metric tooltips on / off', 'Explanations when you hover a figure', '', () => { const c = $id('optMetricTips'); if (c) { c.checked = !c.checked; c.dispatchEvent(new Event('change', { bubbles: true })); } }, !!$id('optMetricTips')],
    ];
    const sel = $id('themeSel');
    if (sel) [...sel.options].forEach(o => C.push(['Themes', 'palette', 'Theme: ' + o.textContent.replace(/\s*\(.*\)$/, ''), o.textContent.includes('(') ? o.textContent.match(/\((.*)\)/)[1] : (o.value === sel.value ? 'Current theme' : ''), '', () => setSel('themeSel', o.value), true]));
    const rec = (typeof st !== 'undefined' && st.settings.recentUrls) || [];
    rec.slice(0, 5).forEach(u => C.push(['Recent streams', 'play', u, 'Play this stream again', '', () => { $id('url').value = u; if (typeof updateBadge === 'function') updateBadge(); click('btnPlay')(); }, true]));
    return C.filter(c => c[6]).map(([group, ico, label, hint, key, run]) => ({ group, ico, label, hint, key, run }));
  }

  const ov = document.createElement('div');
  ov.id = 'paletteOverlay'; ov.className = 'pal-overlay'; ov.hidden = true;
  ov.innerHTML = `<div class="pal" role="dialog" aria-modal="true" aria-label="Command palette">
      <label class="pal-in">${icon('search')}<span class="sr">Search commands</span>
        <input id="palInput" type="text" spellcheck="false" autocomplete="off" placeholder="Type a command, setting, theme or recent stream…" role="combobox" aria-expanded="true" aria-controls="palList">
        <kbd>Esc</kbd></label>
      <div class="pal-list" id="palList" role="listbox"></div>
      <div class="pal-foot"><span><kbd>↑</kbd> <kbd>↓</kbd> move</span><span><kbd>Enter</kbd> run</span><span class="pal-count"></span></div>
    </div>`;
  document.body.appendChild(ov);
  const inp = ov.querySelector('#palInput'), list = ov.querySelector('#palList'), count = ov.querySelector('.pal-count');
  let items = [], hits = [], sel = 0, lastFocus = null;
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  function score(c, q) {
    if (!q) return 1;
    const t = (c.label + ' ' + c.hint + ' ' + c.group).toLowerCase(), l = c.label.toLowerCase();
    if (l.startsWith(q)) return 4;
    if (l.split(/[\s:/]+/).some(w => w.startsWith(q))) return 3;
    if (t.includes(q)) return 2;
    return q.split(/\s+/).every(w => t.includes(w)) ? 1 : 0;      // every word somewhere
  }
  function render() {
    const q = inp.value.trim().toLowerCase();
    hits = items.map((c, i) => ({ c, s: score(c, q), i })).filter(x => x.s > 0);
    if (q) hits.sort((a, b) => b.s - a.s || a.i - b.i);
    hits = hits.map(x => x.c).slice(0, 60);
    sel = Math.min(sel, Math.max(0, hits.length - 1));
    let html = '', g = '';
    hits.forEach((c, i) => {
      if (!q && c.group !== g) { g = c.group; html += `<div class="pal-g">${esc(g)}</div>`; }
      html += `<button type="button" class="pal-it${i === sel ? ' sel' : ''}" role="option" aria-selected="${i === sel}" data-i="${i}">
        <span class="pal-ic">${icon(c.ico)}</span><span class="pal-tx"><span class="pal-l">${esc(c.label)}</span>${c.hint ? `<span class="pal-h">${esc(c.hint)}</span>` : ''}</span>${c.key ? `<kbd>${esc(c.key)}</kbd>` : ''}</button>`;
    });
    list.innerHTML = html || '<p class="pal-none">No matches. Try “record”, “wall”, “theme” or “compact”.</p>';
    count.textContent = hits.length + (hits.length === 1 ? ' result' : ' results');
    const s = list.querySelector('.pal-it.sel'); if (s) s.scrollIntoView({ block: 'nearest' });
  }
  function open() {
    if (!ov.hidden) return;
    lastFocus = document.activeElement;
    items = commands(); inp.value = ''; sel = 0;
    ov.hidden = false; document.body.classList.add('menu-open');
    if (typeof layoutVideo === 'function') layoutVideo();      // hide the native VLC picture, which would sit on top
    render(); inp.focus();
  }
  function close() {
    if (ov.hidden) return;
    ov.hidden = true; document.body.classList.remove('menu-open');
    if (typeof layoutVideo === 'function') layoutVideo();
    if (lastFocus && lastFocus.focus) try { lastFocus.focus(); } catch { }
  }
  function run(i) { const c = hits[i]; if (!c) return; close(); setTimeout(() => { try { c.run(); } catch (e) { console.error(e); } }, 0); }

  inp.addEventListener('input', () => { sel = 0; render(); });
  list.addEventListener('click', e => { const b = e.target.closest('.pal-it'); if (b) run(+b.dataset.i); });
  list.addEventListener('mousemove', e => { const b = e.target.closest('.pal-it'); if (b && +b.dataset.i !== sel) { sel = +b.dataset.i; list.querySelectorAll('.pal-it').forEach(x => { const on = +x.dataset.i === sel; x.classList.toggle('sel', on); x.setAttribute('aria-selected', on); }); } });
  ov.addEventListener('mousedown', e => { if (e.target === ov) close(); });
  // capture on window: runs before the page's own shortcuts (Escape would otherwise leave full screen / kiosk too)
  window.addEventListener('keydown', e => {
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && k === 'k') { e.preventDefault(); e.stopPropagation(); ov.hidden ? open() : close(); return; }
    if (ov.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); if (hits.length) { sel = (sel + (e.key === 'ArrowDown' ? 1 : hits.length - 1)) % hits.length; render(); } }
    else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); run(sel); }
    else if (e.key === 'Tab') { e.preventDefault(); inp.focus(); }
    else e.stopPropagation();       // typing here must not trigger page shortcuts (Space, W…)
  }, true);
  const btn = $id('btnPalette'); if (btn) btn.addEventListener('click', open);
  window.openPalette = open;
})();
