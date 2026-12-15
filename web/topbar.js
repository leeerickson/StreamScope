'use strict';
// Top bar: keeps the URL box usable on narrower windows. When the URL field gets too narrow, the buttons show only
// their icon (Play and Stop too; the name stays as the tooltip); if it is still too narrow, the StreamScope name
// beside the logo goes too and the session box shrinks; last, the engine badge hides (the engine menu still shows it). Measured, so it works with every theme's fonts and paddings.
(function topbarFit() {
  const bar = document.querySelector('.topbar'), url = document.getElementById('url');
  if (!bar || !url || document.documentElement.classList.contains('mobile')) return;
  const MIN = 260;                                   // the URL field should keep at least this many pixels
  const steps = ['tb-icons', 'tb-tight', 'tb-min'];
  let busy = false;
  function fit() {
    if (busy) return; busy = true;
    try {
      bar.classList.remove(...steps);
      for (const s of steps) { if (url.getBoundingClientRect().width >= MIN || !url.offsetParent) break; bar.classList.add(s); }
    } finally { busy = false; }
  }
  let t = 0; const soon = () => { cancelAnimationFrame(t); t = requestAnimationFrame(fit); };
  window.addEventListener('resize', soon);
  new MutationObserver(soon).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });   // theme changes
  new MutationObserver(soon).observe(bar, { childList: true, subtree: true, characterData: true });                  // e.g. log count, session box
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(soon);
  soon(); setTimeout(soon, 500);
})();
