// Theme picker: every theme as a preview card, grouped, click to apply (the window behind changes at once, so you can
// compare before closing). Opened from Options › Appearance, the palette button in the top bar menu, or Ctrl+K.
// The preview pictures are made by tools/make-theme-previews.js.
(function () {
  const THEMES = [
    ['Professional', 'standard', 'Standard', 'The default, in the look of the SI plugins: purple-navy, glass displays and knob gauges.'],
    ['Professional', 'cleardark', 'Clear dark', 'Pure black, strong contrast, bigger bold figures: readable from across the room.'],
    ['Professional', 'clearlight', 'Clear light', 'The same high visibility on white.'],
    ['Professional', 'glass', 'Glass', 'Translucent panels with a bevelled edge over a softly lit background.'],
    ['Professional', 'rack', 'Broadcast rack', 'Old studio equipment: rack faceplates, glowing readouts, square lit keys.'],
    ['Professional', 'launch', 'Launch control', 'Pure black, white hairlines, square corners and thin telemetry figures.'],
    ['Professional', 'decoder', 'Decoder console', 'Hardware-decoder dashboard look: charcoal panels, teal highlights, round numbered chips, blue-teal side panel.'],
    ['Sci-fi', 'orbital', 'Orbital', 'Very clean, light sci-fi: hairlines and one ice-blue accent.'],
    ['Sci-fi', 'orbitaldark', 'Orbital dark', 'Orbital on a deep night-blue background.'],
    ['Sci-fi', 'mission', 'Mission control', 'Red, blue and white; the empty video area shows the Astronomy Picture of the Day.'],
    ['Sci-fi', 'starship', 'Starship console', 'Black panels, rounded elbow frames and coloured pill buttons.'],
    ['Sci-fi', 'cockpit', 'Hyperspace cockpit', 'A starfield, amber targeting readouts and chamfered steel buttons.'],
    ['Sci-fi', 'rain', 'Digital rain', 'Phosphor-green terminal with code columns in the background.'],
    ['Fun', 'crimson', 'Crimson houndstooth', 'Game-day crimson and white with bold block lettering.'],
    ['Fun', 'retro', 'Woodgrain retro', 'Late-70s console: ribbed plastic, walnut panel, chrome switches.'],
    ['Fun', 'cinema', 'Cinema red', 'Bold streaming-service style in black and red.'],
    ['Fun', 'cartoon', 'Cartoon', 'Sky blue, sunny yellow and thick ink outlines.'],
    ['Fun', 'fairytale', 'Fairytale', 'A starry violet sky, gold trim and serif type.'],
    ['Fun', 'christmas', 'Christmas', 'Evergreen panels, gold trim, snow and candy-cane stripes.'],
    ['Fun', 'crayon', 'Crayon box', 'A child\'s drawing on paper.'],
    ['Fun', 'broken', 'Broken', 'Deliberately sloppy: crooked panels and clashing fonts (everything still works).'],
  ];
  const GROUPS = ['All', 'Professional', 'Sci-fi', 'Fun'];
  let filter = 'All', lastFocus = null;

  const ov = document.createElement('div');
  ov.id = 'themePicker'; ov.className = 'tp-overlay'; ov.hidden = true;
  ov.innerHTML = `<div class="tpk" role="dialog" aria-modal="true" aria-labelledby="tpkTitle">
      <div class="tpk-head"><h2 id="tpkTitle">Themes</h2><span class="tpk-sub">Click a theme to try it; the window behind changes straight away</span>
        <div class="tpk-filter" role="group" aria-label="Show">${GROUPS.map(g => `<button type="button" data-g="${g}">${g}</button>`).join('')}</div>
        <button type="button" class="btn ghost small tpk-close" aria-label="Close">${icon('x')}Done</button></div>
      <div class="tpk-body"></div></div>`;
  document.body.appendChild(ov);
  const body = ov.querySelector('.tpk-body');
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  function render() {
    const cur = st.settings.theme || 'standard';
    ov.querySelectorAll('.tpk-filter button').forEach(b => { const on = b.dataset.g === filter; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
    body.innerHTML = GROUPS.slice(1).filter(g => filter === 'All' || filter === g).map(g => `<h3>${g}</h3><div class="tpk-grid">${
      THEMES.filter(t => t[0] === g).map(([, id, name, desc]) => `<button type="button" class="tpk-card${id === cur ? ' on' : ''}" data-t="${id}" aria-pressed="${id === cur}">
        <img src="preview-${id}.jpg" alt="" loading="lazy" width="400" height="225">
        <span class="tpk-name">${esc(name)}${id === cur ? icon('check') : ''}</span><span class="tpk-desc">${esc(desc)}</span></button>`).join('')}</div>`).join('');
  }
  function open() {
    if (!ov.hidden) return;
    lastFocus = document.activeElement;
    render(); ov.hidden = false; document.body.classList.add('menu-open');
    if (typeof layoutVideo === 'function') layoutVideo();      // hide the native VLC picture, which would sit on top
    const on = body.querySelector('.tpk-card.on') || body.querySelector('.tpk-card'); if (on) { on.focus(); on.scrollIntoView({ block: 'nearest' }); }
  }
  function close() {
    if (ov.hidden) return;
    ov.hidden = true; document.body.classList.remove('menu-open');
    if (typeof layoutVideo === 'function') layoutVideo();
    if (lastFocus && lastFocus.focus) try { lastFocus.focus(); } catch { }
  }
  ov.addEventListener('click', e => {
    const c = e.target.closest('.tpk-card'); if (c) { applyTheme(c.dataset.t); const y = body.scrollTop; render(); body.scrollTop = y; const n = body.querySelector(`.tpk-card[data-t="${c.dataset.t}"]`); if (n) n.focus(); return; }
    const f = e.target.closest('.tpk-filter button'); if (f) { filter = f.dataset.g; render(); return; }
    if (e.target.closest('.tpk-close') || e.target === ov) close();
  });
  window.addEventListener('keydown', e => { if (!ov.hidden && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }, true);

  // Options › Appearance: a Browse button next to the theme menu
  const sel = document.getElementById('themeSel');
  if (sel) {
    const b = document.createElement('button');
    b.type = 'button'; b.id = 'btnThemes'; b.className = 'btn ghost small'; b.textContent = 'Browse…'; b.title = 'See every theme before you switch';
    setIcon(b, 'palette');
    sel.after(b);
    b.addEventListener('click', e => { e.preventDefault(); open(); });
  }
  window.openThemePicker = open;
})();
