'use strict';
// Collapsible panels: click a panel's title (or a graph's title) to fold it down to just its title bar.
// The choice is remembered per panel. Options → Appearance has "Expand all".

const fold = { set: new Set((() => { try { return JSON.parse(localStorage.getItem('ss-fold') || '[]'); } catch { return []; } })()) };
const foldSave = () => { try { localStorage.setItem('ss-fold', JSON.stringify([...fold.set])); } catch { } };

// Options sections start collapsed: for them the stored set lists the ones the user opened.
const isOpt = el => !!el.closest('#pane-options');
function isFolded(el) { const k = foldKey(el); return isOpt(el) ? !fold.set.has(k) : fold.set.has(k); }
function foldKey(el) {
  if (isOpt(el)) { const h = el.querySelector(':scope > h3'); return 'opt:' + (h ? h.textContent.trim() : ''); }
  if (el.classList.contains('chart')) return 'chart:' + (el.id || (el.querySelector('.chart-title') || {}).textContent || '');
  if (el.dataset.sec) return 'card:' + el.dataset.sec;
  const h = el.querySelector(':scope > h3');
  return 'card:' + (h ? (h.firstChild && h.firstChild.nodeType === 3 ? h.firstChild.textContent : h.textContent).trim() : '');
}
function foldable(el) {
  return el && !el.classList.contains('meters-card') && !el.classList.contains('vscope-card') &&   // always open
    (el.classList.contains('chart') ? !!el.querySelector('.chart-head') : !!el.querySelector(':scope > h3'));
}
function applyFold(el, on) {
  el.classList.toggle('collapsed', on);
  const head = el.classList.contains('chart') ? el.querySelector('.chart-head') : el.querySelector(':scope > h3');
  if (head) { head.setAttribute('aria-expanded', String(!on)); head.title = on ? 'Click to expand' : 'Click to collapse'; }
  fitChartRows();
}
// Data view graph grid: a row whose graphs are all collapsed shrinks to its title bars.
function fitChartRows() {
  const g = document.getElementById('slotCharts'); if (!g) return;
  const charts = [...g.children].filter(c => c.classList.contains('chart'));
  const cols = document.body.dataset.dvGraphs === 'column' ? 1 : 2, rows = Math.ceil(charts.length / cols) || 1, tpl = [];
  for (let r = 0; r < rows; r++) tpl.push(charts.slice(r * cols, r * cols + cols).every(c => c.classList.contains('collapsed')) ? 'auto' : 'minmax(0, 1fr)');
  g.style.gridTemplateRows = tpl.join(' ');
  requestAnimationFrame(() => Object.values(charts).forEach(() => { }));
}
function foldAll() { document.querySelectorAll('.card, .chart').forEach(el => { if (foldable(el)) applyFold(el, isFolded(el)); }); }

document.addEventListener('click', e => {
  const head = e.target.closest('.card > h3, .chart > .chart-head');
  if (!head || e.target.closest('button, select, input, a, label, .legend')) return;
  const el = head.parentElement;
  if (!foldable(el)) return;
  const k = foldKey(el), on = !isFolded(el);          // on = collapse it now
  if (isOpt(el) ? !on : on) fold.set.add(k); else fold.set.delete(k);
  foldSave(); applyFold(el, on);
  if (!on && el.classList.contains('chart') && window.charts) Object.values(charts).forEach(c => { if (c.el === el) requestAnimationFrame(() => c.draw()); });
});

// "Expand all" in Options → Appearance
(() => {
  const card = document.querySelector('#pane-options .card:not(#updCard)');
  if (!card) return;
  const p = document.createElement('div');
  p.className = 'fold-tools';
  p.innerHTML = `<button id="btnExpandAll" class="btn small">Expand all panels</button><button id="btnCollapseAll" class="btn ghost small">Collapse all</button>
    <p class="hint">Click any panel's or graph's title to collapse or expand it.</p>`;
  card.appendChild(p);
  $('#btnExpandAll').onclick = () => { [...fold.set].filter(k => !k.startsWith('opt:')).forEach(k => fold.set.delete(k)); foldSave(); foldAll(); Object.values(charts).forEach(c => requestAnimationFrame(() => c.draw())); };
  $('#btnCollapseAll').onclick = () => { document.querySelectorAll('.card, .chart').forEach(el => { if (foldable(el) && !isOpt(el)) fold.set.add(foldKey(el)); }); foldSave(); foldAll(); };
})();

foldAll();
// panels move between the side panel and the data wall when the layout changes; re-apply after each switch
const _applyLayoutF = applyLayout;
applyLayout = function () { _applyLayoutF(); foldAll(); };
