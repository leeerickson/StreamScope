'use strict';
// Data view density: video size (S / M / L), graph layout (column / 2×2 / hidden), compact panels, and hiding rows that
// don't apply to the current engine ("n/a …"). All remembered per viewer.

const dv = { cfg: (() => { try { return { video: 'm', graphs: 'column', compact: true, hideNa: true, ...JSON.parse(localStorage.getItem('ss-dv') || '{}') }; } catch { return { video: 'm', graphs: 'column', compact: true, hideNa: true }; } })() };
const dvSave = () => { try { localStorage.setItem('ss-dv', JSON.stringify(dv.cfg)); } catch { } };

function dvApply() {
  const b = document.body, c = dv.cfg;
  b.dataset.dvVideo = c.video; b.dataset.dvGraphs = c.graphs;
  b.classList.toggle('dv-compact', !!c.compact);
  b.classList.toggle('dv-hidena', !!c.hideNa);
  document.querySelectorAll('#dvSize button').forEach(x => x.classList.toggle('on', x.dataset.v === c.video));
  ['#dvGraphs', '#dvCompact', '#dvHideNa'].forEach(id => { const el = $(id); if (!el) return; if (el.type === 'checkbox') el.checked = id === '#dvCompact' ? !!c.compact : !!c.hideNa; else el.value = c.graphs; });
  if (typeof fitChartRows === 'function') fitChartRows();
  requestAnimationFrame(() => { sizeDashVideo(); layoutVideo(); Object.values(charts).forEach(ch => ch.draw()); });
}

(function buildDvUi() {
  // S / M / L switch under the video (Data view only)
  const seg = document.createElement('div');
  seg.id = 'dvSize'; seg.className = 'dvseg dash-only'; seg.title = 'Video size in the Data view: smaller video, more room for data';
  seg.innerHTML = ['s', 'm', 'l'].map(v => `<button type="button" data-v="${v}" aria-label="Video size ${v.toUpperCase()}">${v.toUpperCase()}</button>`).join('');
  $('#btnFs').after(seg);
  // The bar under the video fits itself: when its contents don't fit (narrow window, medium/small video, more buttons)
  // the buttons drop their words and keep their icons, then the volume slider and the CLIP light give way.
  const cb = document.querySelector('.controlbar'), LEVELS = ['cb-icons', 'cb-tight', 'cb-novol', 'cb-min', 'cb-wrap'];
  let fitRaf = 0;
  const over = () => cb.scrollWidth > cb.clientWidth + 1;
  const fit = () => { fitRaf = 0; if (!cb.clientWidth) return; cb.classList.remove(...LEVELS); for (const l of LEVELS) { if (!over()) break; cb.classList.add(l); } };
  const fitSoon = () => { if (!fitRaf) fitRaf = requestAnimationFrame(fit); };
  new ResizeObserver(fitSoon).observe(cb);
  // buttons appearing or changing text (REC timer, …): re-fit only if that made it overflow, or room may have freed up
  new MutationObserver(recs => { if (recs.every(r => r.target === cb)) return; if (!fitRaf) fitRaf = requestAnimationFrame(() => { fitRaf = 0; if (over() || LEVELS.some(l => cb.classList.contains(l))) fit(); }); })
    .observe(cb, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'class'] });
  seg.addEventListener('click', e => { const v = e.target.dataset && e.target.dataset.v; if (!v) return; dv.cfg.video = v; dvSave(); dvApply(); });

  // one time span for every graph (each graph's own menu still works)
  const ts = document.createElement('div');
  ts.id = 'dvSpan'; ts.className = 'dvseg'; ts.title = 'Time shown on every graph'; ts.setAttribute('role', 'group'); ts.setAttribute('aria-label', 'Time shown on every graph');
  ts.innerHTML = '<span class="dvseg-l">Time</span>' + CHART_SPANS.map(v => `<button type="button" data-s="${v}" aria-label="Show ${v / 60} minutes">${v / 60}m</button>`).join('');
  $('#slotCharts').before(ts);
  const mark = () => { const sp = Object.values(charts).map(c => c.span); ts.querySelectorAll('button').forEach(b => b.classList.toggle('on', sp.every(x => x === +b.dataset.s))); };
  ts.addEventListener('click', e => { const v = e.target.dataset && +e.target.dataset.s; if (!v) return; chartsSetSpan(v); mark(); });
  document.addEventListener('change', e => { if (e.target.classList && e.target.classList.contains('chart-span')) mark(); });
  setTimeout(mark, 0);

  // Options → Appearance
  const app = $('#pane-options .card:not(#updCard)');
  const box = document.createElement('div');
  box.innerHTML = `<div class="subhead">Data view</div>
    <label class="opt"><span>Video size</span><select id="dvVideoSel" class="optsel"><option value="s">Small (most data)</option><option value="m">Medium</option><option value="l">Large</option></select></label>
    <label class="opt"><span>Graphs</span><select id="dvGraphs" class="optsel"><option value="column">Narrow column</option><option value="grid">2 × 2</option><option value="off">Hidden</option></select></label>
    <input type="checkbox" id="dvCompact" hidden>
    <label class="opt"><span>Hide rows that don't apply (n/a)</span><input type="checkbox" id="dvHideNa"></label>`;
  app.insertBefore(box, app.querySelector('.fold-tools'));
  // Density (both views): Compact is the classic look, Comfortable adds room around figures and panels
  const den = document.createElement('label');
  den.className = 'opt'; den.innerHTML = '<span>Density</span><select id="optDensity" class="optsel"><option value="compact">Compact (more on screen)</option><option value="comfortable">Comfortable (more room)</option></select>';
  const themeRow = $('#themeSel') && $('#themeSel').closest('.opt');
  if (themeRow) themeRow.after(den); else app.appendChild(den);
  $('#optDensity').onchange = () => { dv.cfg.compact = $('#optDensity').value === 'compact'; dvSave(); dvApply(); };
  // metric tooltips on/off
  const tips = document.createElement('label');
  tips.className = 'opt'; tips.innerHTML = '<span>Explain figures on hover</span><input type="checkbox" id="optMetricTips">';
  den.after(tips);
  // remembered in this interface (like the theme), so it also works with an older app
  try { $('#optMetricTips').checked = localStorage.getItem('ss-tips') !== '0'; } catch { $('#optMetricTips').checked = true; }
  $('#optMetricTips').onchange = e => { try { localStorage.setItem('ss-tips', e.target.checked ? '1' : '0'); } catch { } };
  $('#dvVideoSel').onchange = () => { dv.cfg.video = $('#dvVideoSel').value; dvSave(); dvApply(); };
  $('#dvGraphs').onchange = () => { dv.cfg.graphs = $('#dvGraphs').value; dvSave(); dvApply(); };
  $('#dvCompact').onchange = () => { dv.cfg.compact = $('#dvCompact').checked; dvSave(); dvApply(); };
  $('#dvHideNa').onchange = () => { dv.cfg.hideNa = $('#dvHideNa').checked; dvSave(); dvApply(); };
  const sync = () => { $('#dvVideoSel').value = dv.cfg.video; $('#optDensity').value = dv.cfg.compact ? 'compact' : 'comfortable'; };
  const _apply = dvApply; dvApply = function () { _apply(); sync(); };
})();

// rows whose value starts with "n/a" get their own class so they can be hidden (the "na" class also covers "—", which stays)
const _setRowDv = setRow;
setRow = function (k, text, lvl = '', title) {
  _setRowDv(k, text, lvl, title);
  const dd = rowEls[k]; if (dd) dd.classList.toggle('nax', typeof text === 'string' && /^n\/a/i.test(text));
};

const _applyLayoutDv = applyLayout;
applyLayout = function () { _applyLayoutDv(); dvApply(); };
window.setDensity = compact => { dv.cfg.compact = !!compact; dvSave(); dvApply(); };
dvApply();
