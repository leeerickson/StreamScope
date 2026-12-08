'use strict';
// Data view panel area: a stable column layout. Each panel is given a column once (balanced by height, in the panel
// order) and keeps it while the stream plays. A panel that grows or shrinks (new events, a longer diagnosis, folding)
// only moves the panels below it in the same column. (CSS columns re-flowed every panel into other columns whenever
// one changed height, so panels seemed to jump around with every alert.) Columns are worked out again only when the
// width, the panel order (a drag) or the set of visible panels changes.

const dvl = { key: '', assign: new Map(), styled: new Set(), raf: 0, ro: null, mo: null };
const DVL_GAP = 10;

function dvlItems(box) { return [...box.children].filter(c => (c.classList.contains('card') || c.classList.contains('chart')) && !c.hidden); }
function dvlClear(el) { el.style.position = el.style.left = el.style.top = el.style.width = ''; dvl.styled.delete(el); }

function dvlLayout() {
  dvl.raf = 0;
  const box = document.getElementById('slotCards');
  const on = !!box && document.body.classList.contains('dash') && box.clientWidth > 0;
  if (!on) {   // Video view (or hidden): give the panels back their normal flow
    for (const el of [...dvl.styled]) dvlClear(el);
    if (box) { box.classList.remove('dvl'); box.style.height = ''; }
    dvl.key = '';
    return;
  }
  if (!box.classList.contains('dvl')) box.classList.add('dvl');
  const items = dvlItems(box);
  for (const el of [...dvl.styled]) if (!items.includes(el)) dvlClear(el);   // moved away or hidden
  const W = box.clientWidth, minW = window.innerWidth <= 1500 ? 250 : 290;   // same column widths as before
  const n = Math.max(1, Math.floor((W + DVL_GAP) / (minW + DVL_GAP)));
  const colW = Math.floor((W - DVL_GAP * (n - 1)) / n);
  const key = n + '|' + colW + '|' + items.map(c => c.dataset.sec || c.id || foldKey(c)).join(',');
  const wpx = colW + 'px';
  for (const el of items) { if (el.style.position !== 'absolute') el.style.position = 'absolute'; if (el.style.width !== wpx) el.style.width = wpx; dvl.styled.add(el); }
  const heights = items.map(el => el.offsetHeight);   // one layout for all of them
  if (key !== dvl.key) {
    dvl.key = key; dvl.assign.clear();
    const h = Array(n).fill(0);
    items.forEach((el, i) => { const k = h.indexOf(Math.min(...h)); dvl.assign.set(el, k); h[k] += heights[i] + DVL_GAP; });
  }
  const tops = Array(n).fill(0);
  items.forEach((el, i) => {
    const k = dvl.assign.get(el) ?? 0;
    const left = k * (colW + DVL_GAP) + 'px', top = tops[k] + 'px';
    if (el.style.left !== left) el.style.left = left;
    if (el.style.top !== top) el.style.top = top;
    tops[k] += heights[i] + DVL_GAP;
  });
  const hh = Math.max(0, ...tops) + 'px';
  if (box.style.height !== hh) box.style.height = hh;
}
const dvlSoon = () => { if (!dvl.raf) dvl.raf = requestAnimationFrame(dvlLayout); };

(function dvlInit() {
  const box = document.getElementById('slotCards'); if (!box) return;
  dvl.ro = new ResizeObserver(dvlSoon);
  dvl.ro.observe(box);
  const watch = () => { for (const el of box.children) dvl.ro.observe(el); };
  // only panels added, removed or hidden matter (the ResizeObserver sees size changes); figures changing text inside
  // the panels every second also produce records, and must not re-run the layout each time
  dvl.mo = new MutationObserver(recs => {
    if (!recs.some(r => r.type === 'childList' ? r.target === box : r.target.parentElement === box)) return;
    watch(); dvlSoon();
  });
  dvl.mo.observe(box, { childList: true, attributes: true, attributeFilter: ['hidden'], subtree: true });
  watch();
  window.addEventListener('resize', dvlSoon);
  const _al = applyLayout;
  applyLayout = function () { _al(); dvl.key = ''; dvlSoon(); };
  dvlSoon();
})();
