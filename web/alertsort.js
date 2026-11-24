'use strict';
// Panels with alerts move to the top: Events always first, then every panel showing an amber or red row, newest alert
// first, then the rest in their usual order (the user's drag order in the Data view). A panel moves back 10 s after its
// last alert clears, so a value flickering at a threshold doesn't make panels jump. Works in the Data view's panel area
// and on the Video view's Stats tab. Options → Appearance → "Move panels with alerts to the top".

const asort = {
  on: (() => { try { return localStorage.getItem('ss-alertsort') !== '0'; } catch { return true; } })(),
  since: new Map(),      // card -> time its alert started (kept while promoted)
  clearT: new Map(),     // card -> time its rows last went back to normal
  home: new Map(),       // card -> original position (base order when no drag order is saved)
  last: ''
};
const ASORT_HOLD = 10000;

// Video view only (the Stats tab): the Data view keeps the panel order the user arranged.
function asortContainer() { return document.body.classList.contains('dash') ? null : document.getElementById('pane-stats'); }
const asortPanels = box => [...box.children].filter(c => c.classList && c.classList.contains('card'));
const asortIsEvents = c => c.dataset.sec === 'Events';
const asortHasIssue = c => !c.hidden && !!c.querySelector('dd.warn, dd.bad');

/** Cards currently promoted because of an alert (with the hold time after clearing). */
function asortPromoted(box) {
  const now = Date.now(), out = [];
  for (const c of asortPanels(box)) {
    if (asortIsEvents(c)) continue;
    if (asortHasIssue(c)) {
      if (!asort.since.has(c)) asort.since.set(c, now);
      asort.clearT.delete(c);
    } else if (asort.since.has(c)) {
      if (!asort.clearT.has(c)) asort.clearT.set(c, now);
      if (now - asort.clearT.get(c) > ASORT_HOLD) { asort.since.delete(c); asort.clearT.delete(c); }
    }
    if (asort.since.has(c)) out.push(c);
  }
  return out.sort((a, b) => asort.since.get(b) - asort.since.get(a));   // newest alert first
}

/** The usual order: the saved drag order in the Data view, otherwise the order the panels were created in. */
function asortBase(box, cards) {
  cards.forEach((c, i) => { if (!asort.home.has(c)) asort.home.set(c, asort.home.size + i / 1000); });
  const rank = document.body.classList.contains('dash') && typeof arrange !== 'undefined' && arrange.order.length
    ? new Map(arrange.order.map((k, i) => [k, i])) : null;
  return cards.slice().sort((a, b) => {
    if (rank) { const ra = rank.get(foldKey(a)), rb = rank.get(foldKey(b)); if (ra != null && rb != null) return ra - rb; }
    return asort.home.get(a) - asort.home.get(b);
  });
}

function asortTick() {
  const box = asortContainer();
  if (!box || (typeof arrange !== 'undefined' && arrange.dragging)) return;
  const cards = asortPanels(box);
  if (!cards.length) return;
  const events = cards.find(asortIsEvents);
  const promoted = asort.on ? asortPromoted(box) : [];
  const rest = asortBase(box, cards.filter(c => c !== events && !promoted.includes(c)));
  const want = [events, ...promoted, ...rest].filter(Boolean);
  const key = want.map(c => c.dataset.sec || foldKey(c)).join('|');
  const cur = cards.map(c => c.dataset.sec || foldKey(c)).join('|');
  if (key === cur) return;
  // keep non-panel items (graphs in the Data view area) after the panels, as arrange.js does
  const tail = [...box.children].filter(c => !cards.includes(c));
  want.forEach(c => box.appendChild(c));
  tail.forEach(c => box.appendChild(c));
}
setInterval(asortTick, 1000);

// A drag saves the panel order: save the user's arrangement, not the temporary alert positions.
if (typeof saveOrder === 'function') {
  const _save = saveOrder;
  saveOrder = function () {
    const box = cardsSlot(); if (!box) return _save();
    const promoted = asort.on ? [...asort.since.keys()].filter(c => c !== arrange.dragging && c.parentElement === box) : [];
    if (!promoted.length) return _save();
    const prev = arrange.order.slice();
    const keys = [...box.children].filter(isPanel).filter(c => !promoted.includes(c)).map(foldKey);
    for (const c of promoted) {   // back to where they were in the saved order
      const k = foldKey(c), i = prev.indexOf(k);
      const after = i > 0 ? prev.slice(0, i).reverse().find(x => keys.includes(x)) : null;
      keys.splice(after ? keys.indexOf(after) + 1 : (i === 0 ? 0 : keys.length), 0, k);
    }
    arrange.order = keys;
    try { localStorage.setItem('ss-order', JSON.stringify(keys)); } catch { }
  };
}

// Option: Appearance → "Move panels with alerts to the top"
(() => {
  const anchor = document.getElementById('optIssueHl');
  const row = anchor && anchor.closest('label.opt');
  if (!row) return;
  const lbl = document.createElement('label');
  lbl.className = 'opt';
  lbl.innerHTML = '<span>Video view: move panels with alerts to the top (newest first, below Events)</span><input type="checkbox" id="optAlertSort">';
  row.after(lbl);
  const cb = lbl.querySelector('input');
  cb.checked = asort.on;
  cb.onchange = () => {
    asort.on = cb.checked; try { localStorage.setItem('ss-alertsort', cb.checked ? '1' : '0'); } catch { }
    if (!asort.on) { asort.since.clear(); asort.clearT.clear(); }
    asortTick();
  };
})();

// Option: Appearance → "Show alerts over the video"
(() => {
  const anchor = document.getElementById('optAlertSort');
  const row = anchor && anchor.closest('label.opt');
  if (!row || typeof flash === 'undefined') return;
  const lbl = document.createElement('label');
  lbl.className = 'opt';
  lbl.innerHTML = '<span>Show alerts over the video (for 6 s)</span><select id="optFlash" class="optsel"><option value="always">Always</option><option value="hidden">Only when Events is hidden</option><option value="off">Never</option></select>';
  row.after(lbl);
  const sel = lbl.querySelector('select');
  sel.value = flash.mode;
  sel.onchange = () => { flash.mode = sel.value; try { localStorage.setItem('ss-flash', sel.value); } catch { } };
})();
