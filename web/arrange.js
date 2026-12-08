'use strict';
// Data view: rearrange the panels in the bottom-right area by dragging them by their title bar.
// (Graphs stay where they are.) The order is remembered; Options → Appearance → "Reset panel order" restores it.

const arrange = { order: (() => { try { return JSON.parse(localStorage.getItem('ss-order') || '[]'); } catch { return []; } })(), dragging: null, moved: false };
const cardsSlot = () => document.getElementById('slotCards');
const isPanel = el => el && el.classList && el.classList.contains('card') && el.parentElement === cardsSlot();

function saveOrder() {
  arrange.order = [...cardsSlot().children].filter(isPanel).map(foldKey);
  try { localStorage.setItem('ss-order', JSON.stringify(arrange.order)); } catch { }
}
function applyOrder() {
  const slot = cardsSlot(); if (!slot || !arrange.order.length) return;
  const panels = [...slot.children].filter(isPanel);
  const rank = new Map(arrange.order.map((k, i) => [k, i]));
  // panels the saved order doesn't know (new in an update) keep their place relative to their neighbours
  panels.map((el, i) => ({ el, r: rank.has(foldKey(el)) ? rank.get(foldKey(el)) : null, i }))
    .sort((a, b) => (a.r ?? a.i - 0.5) - (b.r ?? b.i - 0.5))
    .forEach(({ el }) => slot.appendChild(el));
  // graphs that live in this area (e.g. Health & buffer) stay at the end
  [...slot.children].filter(c => !isPanel(c)).forEach(c => slot.appendChild(c));
}

// Drag starts only from a panel's title bar, so selecting text in the rows still works.
document.addEventListener('pointerdown', e => {
  const head = e.target.closest('#slotCards > .card > h3');
  if (!head || e.target.closest('button, select, input, a, label')) return;
  head.parentElement.draggable = true;
});
document.addEventListener('pointerup', () => { document.querySelectorAll('#slotCards > .card[draggable="true"]').forEach(c => { if (c !== arrange.dragging) c.draggable = false; }); });

document.addEventListener('dragstart', e => {
  const card = e.target.closest && e.target.closest('#slotCards > .card');
  if (!card || !card.draggable) return;
  arrange.dragging = card; arrange.moved = false;
  e.dataTransfer.effectAllowed = 'move';
  try { e.dataTransfer.setData('text/plain', foldKey(card)); } catch { }
  requestAnimationFrame(() => card.classList.add('dragging'));
  document.body.classList.add('arranging');
});
document.addEventListener('dragover', e => {
  const d = arrange.dragging; if (!d) return;
  const slot = cardsSlot();
  if (!e.target.closest || !e.target.closest('#slotCards')) return;
  e.preventDefault(); e.dataTransfer.dropEffect = 'move';
  const t = e.target.closest('#slotCards > .card');
  if (t && t !== d) {
    const r = t.getBoundingClientRect(), before = e.clientY < r.top + r.height / 2;
    const ref = before ? t : t.nextElementSibling;
    if (ref !== d && d.nextElementSibling !== ref) { slot.insertBefore(d, ref); arrange.moved = true; }
  } else if (!t) {
    // empty space below the last panel: move to the end (before any graphs in this area)
    const panels = [...slot.children].filter(c => isPanel(c) && c !== d && !c.hidden);
    const last = panels[panels.length - 1];
    if (last && e.clientY > last.getBoundingClientRect().bottom && last.nextElementSibling !== d) { last.after(d); arrange.moved = true; }
  }
});
document.addEventListener('drop', e => { if (arrange.dragging) e.preventDefault(); });
document.addEventListener('dragend', () => {
  const d = arrange.dragging; if (!d) return;
  d.classList.remove('dragging'); d.draggable = false;
  document.body.classList.remove('arranging');
  arrange.dragging = null;
  if (arrange.moved) { saveOrder(); arrange.suppressClick = true; setTimeout(() => arrange.suppressClick = false, 0); }
});
// a drag must not also count as a click on the title (which would collapse the panel)
document.addEventListener('click', e => { if (arrange.suppressClick) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);

// "Reset panel order" next to Expand all
(() => {
  const tools = document.querySelector('#pane-options .card:not(#updCard) .fold-tools');
  if (!tools) return;
  const b = document.createElement('button');
  b.className = 'btn ghost small'; b.textContent = 'Reset panel order';
  b.title = 'Put the Data view panels back in their original order';
  b.onclick = () => { arrange.order = []; try { localStorage.removeItem('ss-order'); } catch { } if (document.body.classList.contains('dash')) applyLayout(); };
  tools.insertBefore(b, tools.querySelector('.hint'));
  const hint = tools.querySelector('.hint');
  if (hint) hint.textContent = 'Click a panel\'s or graph\'s title to collapse or expand it; settings sections open and close the same way. In the Data view, drag a panel by its title to move it.';
})();

const _applyLayoutA = applyLayout;
applyLayout = function () { _applyLayoutA(); if (document.body.classList.contains('dash')) applyOrder(); };
if (document.body.classList.contains('dash')) applyOrder();
