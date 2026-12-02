'use strict';
// Full-screen view: the window fills the screen and the top bar hides. Moving the mouse to the top edge slides the bar
// back down (it stays while the mouse is over it, a menu is open or a field in it has focus). F10 or the ⛶ button
// toggles it; Esc leaves. Separate from F11, which shows the video alone.

const kiosk = { on: false, hideT: null };

(function buildKioskButton() {
  const b = document.createElement('button');
  b.id = 'btnKiosk'; b.className = 'btn ghost'; setIcon(b, 'expand'); b.setAttribute('aria-label', 'Kiosk mode');
  b.title = 'Full-screen view: hides the top bar (F10). Move the mouse to the top edge to bring it back; Esc to leave.';
  const help = document.getElementById('btnHelp');
  (help || document.getElementById('btnLayout')).after(b);
  b.onclick = () => setKiosk(!kiosk.on);
})();

function setKiosk(on) {
  if (on === kiosk.on) return;
  kiosk.on = on;
  document.body.classList.toggle('kiosk', on);
  document.body.classList.remove('kiosk-reveal');
  if (!st.fs) send({ type: 'fullscreen', on });   // the host makes the window borderless and maximised
  const b = document.getElementById('btnKiosk'); if (b) b.classList.toggle('on', on);
  if (on && typeof toast === 'function') toast('Full-screen view: move the mouse to the top edge for the menu · Esc or F10 to leave');
  requestAnimationFrame(() => { try { sizeDashVideo(); layoutVideo(); Object.values(charts).forEach(c => c.draw()); } catch { } });
}

function kioskReveal(show) {
  clearTimeout(kiosk.hideT);
  if (show) { document.body.classList.add('kiosk-reveal'); return; }
  kiosk.hideT = setTimeout(() => {
    const bar = document.querySelector('.topbar');
    const busy = bar && (bar.matches(':hover') || bar.contains(document.activeElement)) || document.body.classList.contains('menu-open');
    if (!busy) document.body.classList.remove('kiosk-reveal');
  }, 600);
}

document.addEventListener('mousemove', e => {
  if (!kiosk.on) return;
  const bar = document.querySelector('.topbar'), h = bar ? bar.offsetHeight : 50;
  if (e.clientY <= 6) kioskReveal(true);
  else if (document.body.classList.contains('kiosk-reveal') && e.clientY > h + 30) kioskReveal(false);
}, { passive: true });
document.addEventListener('focusout', () => { if (kiosk.on) kioskReveal(false); });

document.addEventListener('keydown', e => {
  if (e.key === 'F10') { e.preventDefault(); setKiosk(!kiosk.on); }
  else if (e.key === 'Escape' && kiosk.on && !st.fs) setKiosk(false);
}, true);

// ============================================================ issue counts on panel title bars
// Each panel's title shows how many of its rows are red and amber right now (also while the panel is folded).
// Rows only; the colour outline of the whole panel stays as before. Updated once a second, only when a count changes.
function issueBadges() {
  if (typeof uiPaused === 'function' && uiPaused()) return;
  for (const c of document.querySelectorAll('.card')) {
    const h = c.querySelector(':scope > h3'); if (!h) continue;
    const bad = c.hidden ? 0 : c.querySelectorAll('dd.bad').length, warn = c.hidden ? 0 : c.querySelectorAll('dd.warn').length;
    const key = bad + '/' + warn;
    if (h.dataset.ic === key) continue;
    h.dataset.ic = key;
    let b = h.querySelector(':scope > .ic');
    if (!bad && !warn) { if (b) b.remove(); continue; }
    if (!b) { b = document.createElement('span'); b.className = 'ic'; const t = h.firstChild; t && t.nodeType === 3 ? t.after(b) : h.prepend(b); }   // right after the title
    b.innerHTML = (bad ? `<span class="ic-n bad" title="${bad} red">${bad}</span>` : '') + (warn ? `<span class="ic-n warn" title="${warn} amber">${warn}</span>` : '');
  }
}
setInterval(issueBadges, 1000);
