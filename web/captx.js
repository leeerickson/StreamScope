'use strict';
// Data view, Captions panel: a "Transcript" bar right above the live transcript folds just the transcript away
// (the live caption and the caption figures stay). Starts folded; remembered between sessions. In the Video view the transcript has
// its own panel, which folds the usual way.
(function capTranscriptFold() {
  const tx = document.getElementById('capTranscript'); if (!tx) return;
  const bar = document.createElement('button');
  bar.type = 'button'; bar.id = 'capTxBar'; bar.className = 'captx-bar';
  bar.innerHTML = '<span class="captx-chev" aria-hidden="true"></span><span>Transcript</span><span class="captx-n"></span>';
  let off = true; try { off = localStorage.getItem('ss-captx') !== 'on'; } catch { }   // folded unless the viewer opened it
  const show = () => {
    document.body.classList.toggle('captx-off', off);
    bar.setAttribute('aria-expanded', String(!off));
    bar.title = off ? 'Show the caption transcript' : 'Hide the caption transcript';
  };
  bar.onclick = () => { off = !off; try { localStorage.setItem('ss-captx', off ? 'off' : 'on'); } catch { } show(); };
  const place = () => {   // keep the bar right above the transcript wherever the layout put it
    const inCard = !!tx.parentElement && tx.parentElement.classList.contains('caption-card');
    if (inCard && bar.nextElementSibling !== tx) tx.before(bar);
    bar.hidden = !inCard;
  };
  const count = () => { const n = tx.children.length, t = n ? `${n} line${n > 1 ? 's' : ''}` : ''; const el = bar.querySelector('.captx-n'); if (el.textContent !== t) el.textContent = t; };
  new MutationObserver(count).observe(tx, { childList: true });
  if (typeof applyLayout === 'function') { const _al = applyLayout; applyLayout = function () { _al.apply(this, arguments); place(); }; }
  show(); place(); count();
})();
