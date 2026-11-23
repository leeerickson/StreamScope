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
  seg.addEventListener('click', e => { const v = e.target.dataset && e.target.dataset.v; if (!v) return; dv.cfg.video = v; dvSave(); dvApply(); });

  // Options → Appearance
  const app = $('#pane-options .card');
  const box = document.createElement('div');
  box.innerHTML = `<div class="subhead">Data view</div>
    <label class="opt"><span>Video size</span><select id="dvVideoSel" class="optsel"><option value="s">Small (most data)</option><option value="m">Medium</option><option value="l">Large</option></select></label>
    <label class="opt"><span>Graphs</span><select id="dvGraphs" class="optsel"><option value="column">Narrow column</option><option value="grid">2 × 2</option><option value="off">Hidden</option></select></label>
    <label class="opt"><span>Compact panels (more rows on screen)</span><input type="checkbox" id="dvCompact"></label>
    <label class="opt"><span>Hide rows that don't apply (n/a)</span><input type="checkbox" id="dvHideNa"></label>`;
  app.insertBefore(box, app.querySelector('.fold-tools'));
  $('#dvVideoSel').onchange = () => { dv.cfg.video = $('#dvVideoSel').value; dvSave(); dvApply(); };
  $('#dvGraphs').onchange = () => { dv.cfg.graphs = $('#dvGraphs').value; dvSave(); dvApply(); };
  $('#dvCompact').onchange = () => { dv.cfg.compact = $('#dvCompact').checked; dvSave(); dvApply(); };
  $('#dvHideNa').onchange = () => { dv.cfg.hideNa = $('#dvHideNa').checked; dvSave(); dvApply(); };
  const sync = () => { $('#dvVideoSel').value = dv.cfg.video; };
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
dvApply();
